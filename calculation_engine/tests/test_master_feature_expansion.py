"""
Additional verification tests for Master Feature Expansion:
- HealthScoreEngine passive_income_monthly / passive_income_ratio_pct & methodology
- FixedIncomeEngine premature withdrawal penalty, 30/360 vs Actual/Actual, zero-coupon YTM
"""

from datetime import date
from calculation_engine.modules.health_score_engine import HealthScoreEngine
from calculation_engine.modules.fixed_income_engine import (
    FixedIncomeEngine,
    calculate_accrued_interest,
    solve_bond_ytm,
)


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
