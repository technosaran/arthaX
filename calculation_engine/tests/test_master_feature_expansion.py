"""
Additional verification tests for Master Feature Expansion:
- HealthScoreEngine passive_income_monthly / passive_income_ratio_pct & methodology
- FixedIncomeEngine premature withdrawal penalty, 30/360 vs Actual/Actual, zero-coupon YTM
"""

from datetime import date
from decimal import Decimal
from calculation_engine.modules.health_score_engine import HealthScoreEngine
from calculation_engine.modules.fixed_income_engine import (
    FixedIncomeEngine,
    calculate_accrued_interest,
    calculate_fd_maturity,
    solve_bond_ytm,
)
from calculation_engine.modules.investment_engine import InvestmentEngine
from calculation_engine.modules.tax_engine import TaxEngine
from calculation_engine.modules.wealth_forecast_engine import simulate_what_if_scenario


def test_health_score_passive_income_ratio_and_methodology():
    res = HealthScoreEngine().calculate(
        {
            "monthly_income": 200000,
            "monthly_expense": 80000,
            "liquid_cash": 600000,
            "total_assets": 4000000,
            "total_liabilities": 200000,
            "passive_income_monthly": 20000,
        }
    )
    assert res["passive_income_ratio_pct"] == 25.0
    assert isinstance(res["methodology"], str) and len(res["methodology"]) > 10
    assert res["overall_score"] is not None and res["overall_score"] > 0


def test_fixed_income_accrued_and_zero_coupon_ytm():
    acc = calculate_accrued_interest(1000.0, 8.0, date(2026, 7, 1), date(2026, 10, 1), 2, "30_360")
    assert acc["days_accrued"] == 90
    assert acc["accrued_interest"] == 20.0

    ytm = solve_bond_ytm(clean_or_dirty_price=750.0, face_value=1000.0, coupon_rate_pct=0.0, years_to_maturity=4.0, frequency_per_year=1)
    assert ytm["ytm_pct"] is not None
    assert 7.3 < ytm["ytm_pct"] < 7.6

    fd_res = FixedIncomeEngine().calculate(
        {
            "as_of_date": "2026-10-01",
            "instruments": [
                {
                    "name": "Axis FD",
                    "instrument_type": "FD",
                    "quantity": 1,
                    "face_value": 250000,
                    "current_price": 250000,
                    "coupon_rate": 7.4,
                    "maturity_date": "2028-10-01",
                }
            ],
        }
    )
    assert fd_res["instruments_count"] == 1
    assert fd_res["instruments"][0]["fd_projection"]["maturity_value"] > 280000


def test_fd_payout_products_separate_from_cumulative_compounding():
    # Reference: Rs 12,00,000 @ 8% p.a. for 730 days (2 years)
    cum = calculate_fd_maturity(1200000, 8.0, 730, 4, payout_method="CUMULATIVE")
    monthly = calculate_fd_maturity(1200000, 8.0, 730, 4, payout_method="MONTHLY_PAYOUT")
    quarterly = calculate_fd_maturity(1200000, 8.0, 730, 4, payout_method="QUARTERLY_PAYOUT")
    annual = calculate_fd_maturity(1200000, 8.0, 730, 4, payout_method="ANNUAL_PAYOUT")

    # Cumulative compounds: 1200000 * (1 + 0.02)^8 = 1405991.26
    assert cum["compounding_applied"] is True
    assert cum["maturity_value"] == 1405991.26
    assert cum["interest_earned"] == 205991.26

    # Periodic payout FDs must NOT compound principal -> maturity_value == principal & simple interest_earned = 1,92,000
    for res, expected_periodic in ((monthly, 8000.0), (quarterly, 24000.0), (annual, 96000.0)):
        assert res["compounding_applied"] is False
        assert res["maturity_value"] == 1200000.0
        assert res["interest_earned"] == 192000.0
        assert res["periodic_payout_amount"] == expected_periodic


def test_what_if_decimal_precision_avoids_float_drift():
    # Non-binary-representable paise values (0.10, 0.20, 0.30) across 12 months (1 year)
    res = simulate_what_if_scenario(
        {
            "monthly_income": 100000.10,
            "monthly_expense": 40000.20,
            "liquid_cash": 250000.10,
            "invested_market_assets": 500000.20,
            "monthly_savings_delta": 5000.10,
            "horizon_years": 1,
            "base_annual_return_pct": 0.0,
        }
    )
    # Monthly baseline surplus = 100000.10 - 40000.20 = 59999.90 => 12mo = 719998.80
    # Simulated surplus = 59999.90 + 5000.10 = 65000.00 => 12mo = 780000.00 (delta = +60001.20)
    assert Decimal(str(res["baseline"]["projected_horizon_net_worth"])) == Decimal("750000.30") + Decimal("59999.90") * 12
    assert Decimal(str(res["simulated"]["projected_horizon_net_worth"])) == Decimal("750000.30") + Decimal("65000.00") * 12
    assert Decimal(str(res["delta"]["horizon_net_worth_delta"])) == Decimal("60001.20")


def test_corporate_actions_split_bonus_demerger_merger_out_reference_cases():
    # Sequence on XYZ:
    # 1. Buy 100 @ 200 (cost = 20,000) on 2023-01-10
    # 2. Split 2:1 on 2023-06-01 -> 200 units @ 100/unit (cost = 20,000)
    # 3. Bonus 50 units on 2024-01-15 -> 250 units total (200 @ 100 + 50 @ 0), total cost = 20,000
    # 4. Demerger Sec 49(2C) with cost_split_ratio=0.25 on 2024-06-01 -> parent retains 75% cost: 200 @ 75 + 50 @ 0 (total cost = 15,000)
    # 5. Sell 120 units @ 150 on 2025-02-10 -> proceeds 18,000; FIFO cost = 120 * 75 = 9,000 -> realized gain = +9,000
    #    Remaining lots: 80 @ 75 (6,000) + 50 @ 0 = 130 units
    # 6. Tax-neutral Merger_OUT of 30 units on 2026-06-01 (Sec 47(vii)) -> consumes 30 @ 75 with 0 realized P&L
    #    Remaining: 50 @ 75 (3,750) + 50 @ 0 = 100 units, remaining cost basis = 3,750
    txs = [
        {"symbol": "XYZ", "type": "BUY", "quantity": 100, "price": 200, "amount": 20000, "transaction_date": "2023-01-10"},
        {"symbol": "XYZ", "type": "SPLIT", "split_ratio": 2, "transaction_date": "2023-06-01"},
        {"symbol": "XYZ", "type": "BONUS", "quantity": 50, "transaction_date": "2024-01-15"},
        {"symbol": "XYZ", "type": "DEMERGER", "cost_split_ratio": 0.25, "transaction_date": "2024-06-01"},
        {"symbol": "XYZ", "type": "SELL", "quantity": 120, "price": 150, "amount": 18000, "transaction_date": "2025-02-10"},
        {"symbol": "XYZ", "type": "MERGER_OUT", "quantity": 30, "transaction_date": "2026-06-01"},
    ]
    inv = InvestmentEngine().calculate(
        {
            "holdings": [{"id": "h1", "symbol": "XYZ", "asset_class": "equity", "quantity": 100, "current_price": 150}],
            "transactions": txs,
        }
    )
    assert Decimal(str(inv["total_realized_pnl"])) == Decimal("9000.00")
    assert Decimal(str(inv["holdings"][0]["remaining_fifo_quantity"])) == Decimal("100.000000")
    assert Decimal(str(inv["holdings"][0]["remaining_fifo_cost_basis"])) == Decimal("3750.00")

    # Verify TaxEngine matches same reference FIFO sequence cleanly without treating MERGER_OUT as taxable sale
    tax_res = TaxEngine().calculate(
        {
            "assessment_year": "2025-26",
            "transactions": txs,
            "filter_by_fy": False,
        }
    )
    assert tax_res["realized"]["equityLtcgGain"] == 9000.0
    assert tax_res["realized"]["equityStcgGain"] == 0.0


def test_statutory_tax_capital_gains_dividend_surcharge_marginal_relief():
    # Case 1: Mixed LTCG (2,25,000 -> 1,00,000 taxable @12.5% = 12,500), STCG (1,00,000 @20% = 20,000)
    # Normal income includes salary 15,00,000 + dividend 50,000 + FD interest 50,000 = 16,00,000
    engine = TaxEngine()
    res = engine.calculate(
        {
            "assessment_year": "2025-26",
            "tax_regime": "new",
            "gross_salary": 1600000,
            "realized_trades": [
                {"symbol": "EQ1", "asset_class": "equity", "gain": 225000, "holding_days": 500, "sell_date": "2025-06-15"},
                {"symbol": "EQ2", "asset_class": "equity", "gain": 100000, "holding_days": 120, "sell_date": "2025-07-01"},
            ],
        }
    )
    assert res["realized"]["equityLtcgGain"] == 225000.0
    assert res["realized"]["equityLtcgTaxable"] == 100000.0
    assert res["realized"]["equityLtcgTax"] == 12500.0
    assert res["realized"]["equityStcgTax"] == 20000.0

    # Case 2: High-net-worth boundary just above Rs 50,00,000 (Rs 50,10,000 new regime) -> marginal relief applies
    sur_50_1l = engine.calculate_surcharge_with_marginal_relief(
        taxable_income=5010000,
        normal_income=5010000,
        is_new_regime=True,
        assessment_year="2025-26",
    )
    assert sur_50_1l["surchargeMarginalRelief"] > 0
    assert sur_50_1l["surcharge"] < sur_50_1l["nominalSurcharge"]

    # Case 3: Income above Rs 2Cr consisting of normal 1.5Cr + LTCG 1Cr -> equity surcharge MUST be capped at 15%, normal <= 15% because normal_income <= 2Cr
    sur_cap = engine.calculate_surcharge_with_marginal_relief(
        taxable_income=25000000,
        normal_income=15000000,
        equity_ltcg_taxable=10000000,
        is_new_regime=True,
        assessment_year="2025-26",
    )
    assert sur_cap["equitySurchargeRate"] == 0.15
    assert sur_cap["normalSurchargeRate"] == 0.15
    assert sur_cap["capApplied"] is True
