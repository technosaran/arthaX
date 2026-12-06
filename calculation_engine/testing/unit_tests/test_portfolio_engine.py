"""
Unit Tests: Portfolio Engine
Tests CAGR, XIRR with dated cash flows, and weighted average price calculations.
"""

from datetime import date
from decimal import Decimal
import pytest
from calculation_engine.modules.portfolio_engine import (
    PortfolioEngine,
    calculate_cagr,
    calculate_xirr,
    calculate_xirr_with_status,
)


@pytest.fixture
def engine():
    return PortfolioEngine()


def test_calculate_cagr():
    # 100,000 to 200,000 in 3 years
    # (200000 / 100000) ** (1/3) - 1 = 2 ** 0.3333333 - 1 = 0.25992 (25.99%)
    cagr = calculate_cagr(Decimal("100000.00"), Decimal("200000.00"), Decimal("3.0"))
    assert cagr is not None
    assert round(float(cagr) * 100, 2) == 25.99

    # Edge cases
    assert calculate_cagr(Decimal("0"), Decimal("100"), Decimal("1")) is None
    assert calculate_cagr(Decimal("100"), Decimal("0"), Decimal("1")) is None
    assert calculate_cagr(Decimal("100"), Decimal("200"), Decimal("0")) is None


def test_calculate_xirr():
    # Simple case: invest 100,000 on 2024-01-01, receive 110,000 on 2025-01-01 (exactly 366 leap year days or ~1 year)
    flows = [
        (date(2024, 1, 1), Decimal("-100000.00")),
        (date(2025, 1, 1), Decimal("110000.00")),
    ]
    rate = calculate_xirr(flows)
    assert rate is not None
    # Approx 9.97% - 10.0% annualized
    assert 9.9 <= float(rate) * 100 <= 10.1

    # Multi-period SIP flows
    sip_flows = [
        (date(2024, 1, 1), Decimal("-10000.00")),
        (date(2024, 2, 1), Decimal("-10000.00")),
        (date(2024, 3, 1), Decimal("-10000.00")),
        (date(2024, 12, 31), Decimal("35000.00")),  # Current terminal value
    ]
    sip_xirr = calculate_xirr(sip_flows)
    assert sip_xirr is not None
    assert float(sip_xirr) > 0.10  # Healthy positive IRR


def test_portfolio_engine_execution(engine):
    holdings = [
        {"symbol": "TCS", "quantity": "10", "avg_price": "3500.00", "current_price": "4200.00", "purchase_date": "2024-01-01"},
    ]
    transactions = [
        {"type": "BUY", "amount": "35000.00", "transaction_date": "2024-01-01"},
    ]
    res = engine.calculate({
        "holdings": holdings,
        "transactions": transactions,
        "current_valuation": "42000.00",
    })

    assert res["total_invested"] == "35000.00"
    assert res["current_valuation"] == "42000.00"
    assert res["total_pnl"] == "7000.00"
    assert res["absolute_return_percent"] == 20.00
    assert res["xirr_percent"] is not None
    assert res["xirr_status"] == "CONVERGED"
    assert res["cagr_applicable"] is True


def test_xirr_extreme_returns_same_day_invalid_and_cagr_guard(engine):
    # 1. Extreme short-term annualized return > 1000% (e.g., 100 -> 150 in 14 days)
    extreme = calculate_xirr_with_status([
        (date(2025, 1, 1), Decimal("-100.00")),
        (date(2025, 1, 15), Decimal("150.00")),
    ])
    assert extreme["status"] == "CONVERGED"
    assert extreme["rate"] is not None
    assert float(extreme["rate"]) > 10.0

    # 2. Same-day offsetting flows converge cleanly without distortion
    same_day = calculate_xirr_with_status([
        (date(2024, 1, 1), Decimal("-10000.00")),
        (date(2024, 1, 1), Decimal("2000.00")),
        (date(2025, 1, 1), Decimal("8800.00")),
    ])
    assert same_day["status"] == "CONVERGED"
    assert 0.095 <= float(same_day["rate"]) <= 0.105

    # 3. Invalid cash flows (no sign flip)
    invalid = calculate_xirr_with_status([
        (date(2024, 1, 1), Decimal("-1000.00")),
        (date(2025, 1, 1), Decimal("-500.00")),
    ])
    assert invalid["rate"] is None
    assert invalid["status"] == "INVALID_CASHFLOWS"

    # 4. Multiple roots detection (+1000 / -3000 / +2200 -> quadratic flips)
    multi = calculate_xirr_with_status([
        (date(2020, 1, 1), Decimal("1000.00")),
        (date(2021, 1, 1), Decimal("-3000.00")),
        (date(2022, 1, 1), Decimal("2200.00")),
    ])
    assert multi["multiple_roots"] is True
    assert multi["status"] == "MULTIPLE_ROOTS"

    # 5. CAGR inapplicable on irregular multi-date SIP cash flows + zero-qty exited holding ignored in invested
    sip_res = engine.calculate({
        "holdings": [
            {"symbol": "RELIANCE", "asset_class": "equity", "quantity": "10", "avg_price": "1000", "current_price": "1200", "purchase_date": "2024-01-01"},
            {"symbol": "EXITED", "asset_class": "equity", "quantity": "0", "avg_price": "500", "invested_amount": "5000", "current_price": "600"},
            {"symbol": "GOLD", "asset_class": "bullion", "quantity": "1", "avg_price": "5000", "current_price": "5500", "purchase_date": "2025-06-01"},
            {"symbol": "UNKNOWNMF", "asset_class": "mutual_fund", "quantity": "10", "avg_price": "100", "current_price": "110", "purchase_date": "2024-01-01", "classification_source": "USER_DECLARED"},
        ],
        "transactions": [
            {"type": "SIP", "amount": "5000", "transaction_date": "2024-01-01"},
            {"type": "SIP", "amount": "5000", "transaction_date": "2024-07-01"},
        ],
    })
    assert sip_res["cagr_applicable"] is False
    assert sip_res["cagr_percent"] is None
    assert sip_res["cagr_inapplicable_reason"] == "IRREGULAR_CASHFLOWS_USE_XIRR"
    # Zero-qty holding should contribute 0 invested cost
    assert sip_res["holdings"][1]["invested_amount"] == "0.00"
    # Unverified MF -> REVIEW_REQUIRED, Bullion -> uses bullion rules rather than equity 365
    assert sip_res["holdings"][2]["tax_holding_status"] in ("STCG_ACTIVE", "LTCG_QUALIFIED")
    assert sip_res["holdings"][3]["tax_holding_status"] == "REVIEW_REQUIRED"
