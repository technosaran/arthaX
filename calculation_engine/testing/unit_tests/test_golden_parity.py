import json
from datetime import date
from decimal import Decimal
from pathlib import Path

from calculation_engine.modules.portfolio_engine import PortfolioEngine, calculate_xirr_with_status

FIXTURE_PATH = Path(__file__).resolve().parents[3] / "tests" / "fixtures" / "golden_financial_fixtures.json"


def _load_fixtures():
    return json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))


def test_python_portfolio_engine_matches_golden_fixtures():
    fixtures = _load_fixtures()
    engine = PortfolioEngine()

    for name, case in fixtures.items():
        res = engine.calculate(case["inputs"])
        exp = case["expected"]
        for key in (
            "total_invested",
            "total_contributions",
            "total_capital_invested",
            "current_valuation",
            "total_pnl",
            "unrealized_pnl",
            "realized_pnl",
            "dividends_interest",
            "total_charges",
            "total_withdrawals",
            "absolute_return_percent",
            "unpriced_holdings_count",
            "portfolio_holding_years",
            "cagr_applicable",
            "cagr_percent",
            "cagr_inapplicable_reason",
            "xirr_status",
            "xirr_percent",
        ):
            if key in exp:
                assert res[key] == exp[key], f"{name}.{key}: expected {exp[key]}, got {res[key]}"

        if "xirr_percent_approx" in exp:
            assert res["xirr_percent"] is not None, f"{name} expected non-null xirr_percent"
            assert abs(res["xirr_percent"] - exp["xirr_percent_approx"]) <= 0.15, (
                f"{name}: expected xirr ~{exp['xirr_percent_approx']}, got {res['xirr_percent']}"
            )


def test_xirr_detects_multiple_roots_cleanly():
    # Classic dual sign-change oil-well/project cash flow with two real roots (+25% and +400% per annum)
    # Using exact 365-day year offsets: [-100, +725, -750] has roots at r=0.25 and r=4.0?
    # Check: -100 + 625/(1+r) - 625/(1+r)^2? Let's verify quadratic roots cleanly:
    # (1+r)^2 * (-100) + 625(1+r) - 750 = 0 -> 100x^2 - 625x + 750 = 0 -> x^2 - 6.25x + 7.5 = 0 -> (x-1.5)(x-5.0)=0 => x=1.5 (r=0.50), x=5.0 (r=4.00)!
    diag = calculate_xirr_with_status([
        (date(2024, 1, 1), Decimal("-100.00")),
        (date(2024, 12, 31), Decimal("625.00")),  # 365 days in 2024 (leap year) -> (365/365) = 1.00 yr
        (date(2025, 12, 31), Decimal("-750.00")), # 730 days -> 2.00 yrs
    ])
    assert diag["status"] == "MULTIPLE_ROOTS"
    assert diag["multiple_roots"] is True
    assert diag["rate"] is not None
