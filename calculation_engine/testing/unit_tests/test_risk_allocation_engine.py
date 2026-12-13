"""
Unit Tests: Risk & Asset Allocation Engine + Portfolio Engine Upgrades (TWR, Modified Dietz, Asset-Class Concentration)
"""

from datetime import date
from decimal import Decimal
import math
import pytest

from calculation_engine.core.exceptions import InvalidFinancialDataError
from calculation_engine.modules.portfolio_engine import (
    PortfolioEngine,
    asset_class_concentration,
    calculate_modified_dietz,
    calculate_twr,
)
from calculation_engine.modules.risk_allocation_engine import RiskAllocationEngine


@pytest.fixture
def risk_engine():
    return RiskAllocationEngine()


@pytest.fixture
def portfolio_engine():
    return PortfolioEngine()


def test_risk_allocation_metadata_and_empty_portfolio(risk_engine):
    out = risk_engine.execute({"holdings": []})
    assert out["metadata"]["calculation_type"] == "RISK_ALLOCATION"
    assert out["metadata"]["version"] == "1.0.0"
    assert out["metadata"]["status"] == "SUCCESS"

    data = out["data"]
    assert data["portfolio_value"] == "0.00"
    assert data["concentration_risk"]["diversification_grade"] == "NO_HOLDINGS"
    assert data["concentration_risk"]["hhi"] == 0.0
    assert data["risk_adjusted_metrics"]["metrics_available"] is False
    assert "NO_RETURN_OR_VALUATION_SERIES" in data["risk_adjusted_metrics"]["reason"]


def test_concentration_risk_diversified_moderate_and_concentrated(risk_engine):
    # 1. 10 equal holdings -> HHI = 1000, Effective N = 10, DIVERSIFIED, no warnings
    equal_holdings = [
        {"symbol": f"STK{i}", "asset_class": "equity", "current_value": "10000.00"}
        for i in range(10)
    ]
    res_div = risk_engine.calculate({"holdings": equal_holdings})
    conc_div = res_div["concentration_risk"]
    assert conc_div["hhi"] == 1000.0
    assert conc_div["effective_n"] == 10.0
    assert conc_div["top_1_concentration_pct"] == 10.0
    assert conc_div["top_3_concentration_pct"] == 30.0
    assert conc_div["diversification_grade"] == "DIVERSIFIED"
    assert conc_div["warnings"] == []

    # 2. Moderate concentration: 25%, 20%, 20%, 15%, 10%, 10%
    # HHI = (0.25^2 + 0.20^2 + 0.20^2 + 0.15^2 + 0.10^2 + 0.10^2) * 10000 = 1850
    moderate_holdings = [
        {"symbol": "A", "asset_class": "equity", "current_value": "25000"},
        {"symbol": "B", "asset_class": "equity", "current_value": "20000"},
        {"symbol": "C", "asset_class": "debt_bonds", "current_value": "20000"},
        {"symbol": "D", "asset_class": "bullion", "current_value": "15000"},
        {"symbol": "E", "asset_class": "cash", "current_value": "10000"},
        {"symbol": "F", "asset_class": "equity", "current_value": "10000"},
    ]
    res_mod = risk_engine.calculate({"holdings": moderate_holdings})
    conc_mod = res_mod["concentration_risk"]
    assert conc_mod["hhi"] == 1850.0
    assert conc_mod["diversification_grade"] == "MODERATE"
    assert conc_mod["top_1_concentration_pct"] == 25.0
    assert conc_mod["top_3_concentration_pct"] == 65.0
    codes = [w["code"] for w in conc_mod["warnings"]]
    assert "SINGLE_HOLDING_CONCENTRATION" in codes
    assert "TOP_3_CONCENTRATION" in codes
    # 15% exact should NOT trigger > 15%, while 25% and 20% DO trigger
    warned_syms = {w["symbol"] for w in conc_mod["warnings"] if w["code"] == "SINGLE_HOLDING_CONCENTRATION"}
    assert warned_syms == {"A", "B", "C"}

    # 3. Concentrated: 60% / 30% / 10% -> HHI = 4600
    res_conc = risk_engine.calculate({
        "holdings": [
            {"symbol": "TCS", "asset_class": "equity", "quantity": 10, "current_price": 6000},
            {"symbol": "HDFC", "asset_class": "equity", "quantity": 10, "current_price": 3000},
            {"symbol": "EXITED", "asset_class": "equity", "quantity": 0, "current_price": 5000},
            {"symbol": "GOLD", "asset_class": "gold", "current_value": 10000},
        ]
    })
    assert res_conc["active_holdings_count"] == 3
    assert res_conc["concentration_risk"]["hhi"] == 4600.0
    assert res_conc["concentration_risk"]["diversification_grade"] == "CONCENTRATED"


def test_asset_allocation_rebalancing_and_inflow_only_plan(risk_engine):
    # Portfolio ₹1,00,000: Equity 80,000 (80%), Debt 15,000 (15%), Bullion 5,000 (5%)
    # Default balanced targets: Equity 60%, Debt 25%, Bullion 10%, Crypto 0%, Cash 5%
    res = risk_engine.calculate({
        "holdings": [
            {"symbol": "NIFTY50", "asset_class": "stock", "current_value": "80000.00"},
            {"symbol": "GILT", "asset_class": "bond", "current_value": "15000.00"},
            {"symbol": "SGB", "asset_class": "gold", "current_value": "5000.00"},
        ],
        "monthly_investment_surplus": "20000.00",
    })
    aa = res["asset_allocation"]
    assert aa["target_source"] == "DEFAULT_BALANCED"
    assert aa["targets_normalized"] is False
    assert aa["rebalance_summary"]["total_buy_inr"] == "20000.00"
    assert aa["rebalance_summary"]["total_sell_inr"] == "20000.00"
    assert aa["rebalance_summary"]["net_cashflow_inr"] == "0.00"

    sleeves = {s["sleeve"]: s for s in aa["sleeves"]}
    assert sleeves["equity"]["drift_pct"] == 20.0
    assert sleeves["equity"]["rebalance_action"] == "SELL"
    assert sleeves["equity"]["rebalance_amount"] == "20000.00"
    assert sleeves["equity"]["tax_note"] is not None
    assert sleeves["debt_bonds"]["rebalance_action"] == "BUY"
    assert sleeves["debt_bonds"]["rebalance_amount"] == "10000.00"

    inflow = aa["inflow_only_rebalance"]
    assert inflow["applicable"] is True
    assert inflow["post_inflow_portfolio_value"] == "120000.00"
    # Equity is overweight even at 1,20,000 (80,000 > 72,000), so it gets 0 inflow
    deployed_sleeves = {a["sleeve"]: Decimal(a["deploy_amount"]) for a in inflow["allocations"]}
    assert "equity" not in deployed_sleeves
    assert sum(deployed_sleeves.values()) == Decimal("20000.00")
    assert inflow["post_inflow_total_drift_abs_pct"] < inflow["pre_inflow_total_drift_abs_pct"]
    assert inflow["drift_reduction_pct"] > 0


def test_user_supplied_targets_normalization_and_hamilton_paise_balance(risk_engine):
    # Unnormalized ratios 1:1:1 -> 33.33 / 33.33 / 33.34%
    res = risk_engine.calculate({
        "holdings": [
            {"symbol": "EQ", "asset_class": "equity", "current_value": "100.00"},
        ],
        "target_allocation": {"equity": 1, "debt_bonds": 1, "bullion": 1},
        "monthly_investment_surplus": "100.00",
    })
    aa = res["asset_allocation"]
    assert aa["target_source"] == "USER_SUPPLIED"
    assert aa["targets_normalized"] is True
    total_tgt_pct = round(sum(s["target_weight_pct"] for s in aa["sleeves"]), 2)
    assert total_tgt_pct == 100.0
    assert aa["rebalance_summary"]["net_cashflow_inr"] == "0.00"
    deployed_sum = sum(Decimal(a["deploy_amount"]) for a in aa["inflow_only_rebalance"]["allocations"])
    assert deployed_sum == Decimal("100.00")


def test_quantitative_risk_metrics_from_return_and_valuation_series(risk_engine):
    # Monthly returns with realistic positive drift and drawdown
    monthly_returns = [0.02, 0.03, -0.04, -0.02, 0.05, 0.01, -0.03, 0.04, 0.02, 0.015, -0.01, 0.025]
    res = risk_engine.calculate({
        "holdings": [{"symbol": "NIFTY", "asset_class": "equity", "current_value": "100000"}],
        "return_series": monthly_returns,
        "periods_per_year": 12,
    })
    m = res["risk_adjusted_metrics"]
    assert m["metrics_available"] is True
    assert m["observation_count"] == 12
    assert m["risk_free_rate"] == 0.065
    assert m["annualized_return_pct"] > 0
    assert m["annualized_volatility_pct"] > 0
    assert m["sharpe_ratio"] is not None
    assert m["sortino_ratio"] is not None
    assert m["max_drawdown_pct"] > 0
    assert m["calmar_ratio"] is not None
    assert m["cvar_95_pct"] <= m["historical_var_95_pct"]

    # Valuation series with explicit dates: peak at idx 1 (120000 on 2025-02-01), trough at idx 2 (90000 on 2025-03-01) -> 25% DD
    res_val = risk_engine.calculate({
        "holdings": [{"symbol": "NIFTY", "asset_class": "equity", "current_value": "110000"}],
        "valuation_series": [
            {"date": "2025-01-01", "value": 100000},
            {"date": "2025-02-01", "value": 120000},
            {"date": "2025-03-01", "value": 90000},
            {"date": "2025-04-01", "value": 110000},
        ],
    })
    mv = res_val["risk_adjusted_metrics"]
    assert mv["metrics_available"] is True
    assert mv["observation_count"] == 3
    assert mv["max_drawdown_pct"] == 25.0
    assert mv["max_drawdown_peak_index"] == 1
    assert mv["max_drawdown_trough_index"] == 2
    assert mv["max_drawdown_peak_date"] == "2025-02-01"
    assert mv["max_drawdown_trough_date"] == "2025-03-01"


def test_risk_metrics_insufficient_or_invalid_inputs(risk_engine):
    # Only 2 valuation points -> 1 return -> unavailable with explicit reason
    res_2pts = risk_engine.calculate({
        "holdings": [],
        "valuation_series": [100000, 110000],
    })
    assert res_2pts["risk_adjusted_metrics"]["metrics_available"] is False
    assert "INSUFFICIENT_OBSERVATIONS" in res_2pts["risk_adjusted_metrics"]["reason"]

    # Zero-drawdown strictly increasing returns -> calmar_ratio is None, sortino_ratio is None (no silent fake 0)
    res_mono = risk_engine.calculate({
        "holdings": [],
        "return_series": [0.02, 0.03, 0.04],
    })
    assert res_mono["risk_adjusted_metrics"]["metrics_available"] is True
    assert res_mono["risk_adjusted_metrics"]["max_drawdown_pct"] == 0.0
    assert res_mono["risk_adjusted_metrics"]["calmar_ratio"] is None
    assert res_mono["risk_adjusted_metrics"]["sortino_ratio"] is None

    with pytest.raises(InvalidFinancialDataError):
        risk_engine.calculate({"holdings": [], "monthly_investment_surplus": -500})


def test_portfolio_engine_twr_modified_dietz_and_asset_class_concentration(portfolio_engine):
    # 1. TWR chain-linking sub-periods with external cash flows
    twr = calculate_twr([
        {"start_value": "100000", "end_value": "110000", "cash_flow": "0"},                  # +10%
        {"start_value": "110000", "end_value": "143000", "cash_flow": "20000", "cash_flow_timing": "start"},  # (143k-130k)/130k = +10%
        {"start_value": "143000", "end_value": "138700", "cash_flow": "10000", "cash_flow_timing": "end"},    # (138.7k-10k-143k)/143k = -10%
    ], annualize=True, years=Decimal("1.5"))
    assert twr["status"] == "CONVERGED"
    assert twr["sub_periods_count"] == 3
    # (1.10 * 1.10 * 0.90) - 1 = 1.089 - 1 = 0.089 -> 8.90%
    assert twr["twr_percent"] == 8.9
    assert twr["annualized_twr_percent"] is not None

    # Invalid empty TWR
    assert calculate_twr([])["status"] == "INVALID_SUBPERIODS"

    # 2. Modified Dietz
    md = calculate_modified_dietz(
        start_value="100000.00",
        end_value="142000.00",
        cash_flows=[
            {"date": "2025-07-02", "amount": "20000.00"},  # ~halfway through 365 days
        ],
        start_date="2025-01-01",
        end_date="2026-01-01",
    )
    assert md["status"] == "CONVERGED"
    assert md["net_gain"] == "22000.00"
    assert 19.8 <= md["return_percent"] <= 20.2

    # Invalid period & negative denominator
    assert calculate_modified_dietz(100, 110, [], "2025-05-01", "2025-01-01")["status"] == "INVALID_PERIOD"
    assert calculate_modified_dietz(100, 110, [{"weight": 1.0, "amount": -200}])["status"] == "INVALID_DENOMINATOR"

    # 3. Asset class concentration helper & integration in PortfolioEngine
    ac_conc = asset_class_concentration([
        {"asset_class": "equity", "current_value": "60000"},
        {"asset_class": "debt_bonds", "current_value": "40000"},
    ])
    assert ac_conc["asset_class_count"] == 2
    assert ac_conc["herfindahl_index_hhi"] == 5200.0
    assert ac_conc["concentration_tier"] == "CONCENTRATED"
    assert ac_conc["dominant_asset_class"] == "equity"

    p_out = portfolio_engine.calculate({
        "holdings": [
            {"symbol": "INFY", "asset_class": "equity", "quantity": "10", "avg_price": "1500", "current_price": "1800", "purchase_date": "2024-01-01"},
            {"symbol": "GILT", "asset_class": "debt_bonds", "quantity": "10", "avg_price": "1200", "current_price": "1200", "purchase_date": "2024-01-01"},
        ],
        "sub_periods": [{"period_return": "0.10"}, {"period_return": "0.05"}],
    })
    assert "asset_class_concentration" in p_out
    assert p_out["asset_class_concentration"]["asset_class_count"] == 2
    assert p_out["twr"]["twr_percent"] == 15.5
