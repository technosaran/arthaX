"""
Phase 2 Engine Unit Tests:
- Calculation provenance & explainability (BaseCalculator metadata/provenance)
- Bullion purity valuation & Wealth Vault sleeves in NetWorthEngine
- 1/3/5/10y milestones & Monte Carlo fan bands in WealthForecastEngine
- Sector concentration, MF overlap & benchmark disclosure in RiskAllocationEngine
- F&O notional exposure & advisory SPAN/Exposure margin without fabricating broker margin
"""

from decimal import Decimal
from calculation_engine.modules.networth_engine import NetWorthEngine
from calculation_engine.modules.wealth_forecast_engine import WealthForecastEngine
from calculation_engine.modules.risk_allocation_engine import RiskAllocationEngine
from calculation_engine.modules.fno_engine import FnoQuantEngine


def test_networth_bullion_purity_and_wealth_vault_sleeves():
    engine = NetWorthEngine()
    res = engine.execute(
        {
            "currency": "INR",
            "accounts": [
                {"id": "acc-1", "name": "HDFC Savings", "type": "Bank", "classification": "asset", "balance": "100000.00"},
                {"id": "loan-acc", "name": "Home Loan Linked", "type": "Loan", "classification": "liability", "balance": "500000.00"},
            ],
            "bullion": [
                {
                    "metal": "GOLD",
                    "purity": "22K",
                    "purity_percentage": 91.67,
                    "weight_grams": "10.000",
                    "fine_rate_per_gram": "9990.00",
                }
            ],
            "real_estate": [
                {"current_valuation": "2000000.00", "outstanding_loan": "500000.00", "linked_loan_account_id": "loan-acc"},
                {"current_valuation": "500000.00", "outstanding_loan": "100000.00"},
            ],
            "retirement_accounts": [{"current_balance": "300000.00"}],
            "fixed_deposits": [
                {"principal_amount": "150000.00", "status": "ACTIVE"},
                {"principal_amount": "50000.00", "status": "ACTIVE", "linked_account_id": "acc-1"},
            ],
            "vehicles": [{"current_estimated_value": "250000.00"}],
            "loans": [
                {"outstanding_principal": "500000.00", "status": "ACTIVE", "linked_account_id": "loan-acc"},
                {"outstanding_principal": "75000.00", "status": "ACTIVE"},
            ],
        },
        user_id="phase2-test-user",
    )

    data = res["data"]
    meta = res["metadata"]
    # Bullion: 10g * (9990 * 91.67 / 99.9) = 91670.00
    assert data["assets_breakdown"]["gold"] == "91670.00"
    assert data["bullion_purity_summary"]["gold_pure_weight_grams"] == "9.167"
    # Wealth vault: real_estate=2,500,000 + retirement=300,000 + unlinked FD=150,000 + vehicles=250,000
    assert data["assets_breakdown"]["real_estate"] == "2500000.00"
    assert data["assets_breakdown"]["retirement"] == "300000.00"
    assert data["assets_breakdown"]["vehicles"] == "250000.00"
    # Total liabilities: linked loan-acc (500k) + unlinked property loan (100k) + unlinked loan (75k) = 675,000
    assert data["total_liabilities"] == "675000.00"
    # Provenance fields on BaseCalculator metadata
    assert meta["provenance"]["calculation_id"] == meta["calculation_id"]
    assert meta["provenance"]["rounding_policy"] == "ROUND_HALF_UP"
    assert meta["provenance"]["currency"] == "INR"
    assert meta["provenance"]["formula_version"] == meta["formula_version"]


def test_wealth_forecast_1_3_5_10y_milestones_and_monte_carlo_bands():
    engine = WealthForecastEngine()
    res = engine.calculate(
        {
            "mode": "wealth_forecast",
            "currency": "INR",
            "current_net_worth": 1500000,
            "current_investments": 1200000,
            "monthly_investment": 35000,
            "horizon_years": 12,
            "annual_volatility_pct": 14.0,
            "random_seed": 123,
            "num_simulations": 250,
        }
    )

    milestones = res["milestone_horizons"]
    assert set(milestones.keys()) == {"1y", "3y", "5y", "10y"}
    assert milestones["10y"]["base_nominal"] > milestones["5y"]["base_nominal"] > milestones["3y"]["base_nominal"] > milestones["1y"]["base_nominal"]
    assert milestones["10y"]["base_real_inflation_adjusted"] < milestones["10y"]["base_nominal"]

    bands = res["monte_carlo_bands"]
    years_present = [b["year"] for b in bands]
    assert years_present == [1, 3, 5, 10, 12]
    for b in bands:
        assert b["p10_nominal"] <= b["p25_nominal"] <= b["p50_median_nominal"] <= b["p75_nominal"] <= b["p90_nominal"]
    assert res["assumptions_vs_historical"]["is_assumption_driven"] is True
    assert res["assumptions_vs_historical"]["historical_backtest_used"] is False


def test_risk_allocation_sector_mf_overlap_and_benchmark():
    engine = RiskAllocationEngine()
    res = engine.calculate(
        {
            "currency": "INR",
            "holdings": [
                {"symbol": "TCS", "asset_class": "equity", "sector": "IT", "current_value": "400000"},
                {"symbol": "INFY", "asset_class": "equity", "sector": "IT", "current_value": "200000"},
                {"scheme_name": "HDFC Nifty 50 Index Direct Growth", "asset_class": "mutual_fund", "category": "Index", "amc_name": "HDFC", "current_value": "200000"},
                {"scheme_name": "UTI Nifty 50 Index Direct Growth", "asset_class": "mutual_fund", "category": "Index", "amc_name": "UTI", "current_value": "200000"},
            ],
            "return_series": [0.02, -0.01, 0.03, 0.015, -0.005, 0.025],
        }
    )

    sec = res["concentration_risk"]["sector_concentration"]
    assert sec["sectors"][0]["sector"] == "IT"
    assert sec["sectors"][0]["weight_pct"] == 60.0
    assert sec["sector_hhi"] > 0

    overlap = res["mutual_fund_overlap"]
    assert overlap["fund_count"] == 2
    assert overlap["redundant_pair_count"] == 1
    assert overlap["pairs"][0]["overlap_score_pct"] >= 95
    assert overlap["requires_constituent_holdings_for_exact_overlap"] is True

    bench = res["benchmark_comparison"]
    assert bench["available"] is True
    assert bench["source_disclosure"] == "STATIC_LONG_TERM_REFERENCE_BENCHMARKS_NOT_LIVE_TRI_FEED"


def test_fno_notional_exposure_preserves_unverified_margin_rule():
    engine = FnoQuantEngine()
    res = engine.calculate(
        {
            "positions": [
                {
                    "id": "p1",
                    "symbol": "NIFTY",
                    "instrument_type": "CE",
                    "strike_price": 24500,
                    "expiry_date": "2027-01-28",
                    "side": "SELL",
                    "quantity": 75,
                    "avg_price": 180.0,
                    "underlying_spot": 24400.0,
                }
            ]
        }
    )
    pos = res["portfolio_valuation"]["positions"][0]
    assert pos["margin_source"] == "UNAVAILABLE"
    assert pos["margin_verified"] is False
    assert Decimal(pos["notional_exposure"]) == Decimal("1830000.00")
    assert Decimal(pos["estimated_margin_advisory"]) > Decimal("0")
    assert res["portfolio_valuation"]["summary"]["margin_status"] == "UNAVAILABLE"
    assert Decimal(res["portfolio_valuation"]["summary"]["total_notional_exposure"]) == Decimal("1830000.00")
