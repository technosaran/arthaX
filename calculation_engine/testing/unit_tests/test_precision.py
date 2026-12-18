"""
Unit Tests: Precision & Monetary Arithmetic
Tests Decimal operations, quantizing, zero-division safety, and property-based invariance with Hypothesis.
"""

from decimal import Decimal
from hypothesis import given, strategies as st
import pytest

from calculation_engine.core.precision import (
    CalculationStatus,
    to_decimal,
    require_decimal,
    quantize_currency,
    safe_divide,
    safe_percentage,
    divide_with_status,
    percentage_with_status,
    format_inr,
)
from calculation_engine.core.exceptions import InvalidFinancialDataError


def test_to_decimal_various_inputs():
    assert to_decimal(100) == Decimal("100")
    assert to_decimal(100.5) == Decimal("100.5")
    assert to_decimal("2,500.75") == Decimal("2500.75")
    assert to_decimal("₹1,234.50") == Decimal("1234.50")
    assert to_decimal(None) == Decimal("0.00")
    assert to_decimal(0.123456789) == Decimal("0.123456789")


@pytest.mark.parametrize("value", [True, False, float("nan"), float("inf"), "invalid", ""])
def test_to_decimal_rejects_invalid_supplied_values(value):
    with pytest.raises(InvalidFinancialDataError):
        to_decimal(value)


def test_to_decimal_lenient_fallback_is_explicit():
    assert to_decimal("invalid", strict=False) == Decimal("0.00")


def test_quantize_currency_half_up():
    # 0.005 rounds up to 0.01 in ROUND_HALF_UP
    assert quantize_currency("10.005") == Decimal("10.01")
    assert quantize_currency("10.004") == Decimal("10.00")
    assert quantize_currency("0.000") == Decimal("0.00")


def test_safe_divide():
    assert safe_divide(100, 2) == Decimal("50")
    assert safe_divide(100, 0) == Decimal("0.00")
    assert safe_divide(100, "0") == Decimal("0.00")
    assert safe_divide(0, 100) == Decimal("0")


def test_safe_percentage():
    assert safe_percentage(25, 100) == Decimal("25.00")
    assert safe_percentage(1, 3) == Decimal("33.33")
    assert safe_percentage(50, 0) == Decimal("0.00")


def test_format_inr():
    assert format_inr("1000") == "₹1,000.00"
    assert format_inr("100000") == "₹1,00,000.00"
    assert format_inr("10000000") == "₹1,00,00,000.00"
    assert format_inr("-5000.50") == "-₹5,000.50"


# Hypothesis Property-Based Testing
@given(
    num=st.decimals(min_value=-1e10, max_value=1e10, allow_nan=False, allow_infinity=False),
    den=st.decimals(min_value=-1e10, max_value=1e10, allow_nan=False, allow_infinity=False),
)
def test_safe_divide_never_raises(num, den):
    result = safe_divide(num, den)
    assert isinstance(result, Decimal)
    if den == Decimal("0"):
        assert result == Decimal("0.00")


@given(
    amt=st.decimals(min_value=0, max_value=1e10, places=4, allow_nan=False, allow_infinity=False)
)
def test_quantize_currency_preserves_two_decimal_places(amt):
    q = quantize_currency(amt)
    assert isinstance(q, Decimal)
    # Check exponent is at most -2
    assert q.as_tuple().exponent == -2


def test_explicit_calculation_statuses_never_mask_missing_or_zero_denominator():
    with pytest.raises(InvalidFinancialDataError):
        require_decimal(None)

    missing = divide_with_status(None, 100)
    assert missing["value"] is None
    assert missing["status"] == CalculationStatus.MISSING_INPUT

    zero_den = divide_with_status(100, 0)
    assert zero_den["value"] is None
    assert zero_den["status"] == CalculationStatus.ZERO_DENOMINATOR

    bad_inp = percentage_with_status("not-a-number", 100)
    assert bad_inp["value"] is None
    assert bad_inp["status"] == CalculationStatus.INVALID_INPUT

    zero_pct = percentage_with_status(50, "0.00")
    assert zero_pct["value"] is None
    assert zero_pct["status"] == CalculationStatus.ZERO_DENOMINATOR

    valid_pct = percentage_with_status(25, 200)
    assert valid_pct["status"] == CalculationStatus.VALID
    assert valid_pct["value"] == Decimal("12.50")


@given(
    part=st.decimals(min_value=-1e8, max_value=1e8, allow_nan=False, allow_infinity=False),
    total=st.decimals(min_value=-1e8, max_value=1e8, allow_nan=False, allow_infinity=False),
)
def test_percentage_with_status_invariant(part, total):
    res = percentage_with_status(part, total)
    if total == Decimal("0"):
        assert res["status"] == CalculationStatus.ZERO_DENOMINATOR
        assert res["value"] is None
    else:
        assert res["status"] in (CalculationStatus.VALID, CalculationStatus.CALCULATION_ERROR)
        if res["status"] == CalculationStatus.VALID:
            assert isinstance(res["value"], Decimal)
        else:
            assert res["value"] is None
