"""
Financial Calculation Engine - Precision & Monetary Arithmetic
Strict Decimal arithmetic for financial correctness (Zero binary floating-point error).
"""

from decimal import Decimal, ROUND_HALF_UP, InvalidOperation
from typing import Any, Optional, Union, Dict
import math

from .exceptions import InvalidFinancialDataError


class CalculationStatus:
    """Explicit calculation validity statuses so unavailable/undefined metrics never masquerade as 0."""
    VALID = "VALID"
    MISSING_INPUT = "MISSING_INPUT"
    INVALID_INPUT = "INVALID_INPUT"
    ZERO_DENOMINATOR = "ZERO_DENOMINATOR"
    INCOMPLETE_COST_BASIS = "INCOMPLETE_COST_BASIS"
    STALE_MARKET_DATA = "STALE_MARKET_DATA"
    CALCULATION_ERROR = "CALCULATION_ERROR"

# Precision quantizers
CURRENCY_PLACES = Decimal("0.01")              # 2 decimal places (standard fiat: INR, USD, EUR)
UNIT_PLACES = Decimal("0.0001")                # 4 decimal places (stocks/mutual fund units)
RATE_PLACES = Decimal("0.0001")                # 4 decimal places (percentages/NAV rates)
HIGH_PRECISION_PLACES = Decimal("0.00000001")  # 8 decimal places (crypto / sub-units)

# Currency-specific precision mapping
CURRENCY_PRECISION_MAP: Dict[str, Decimal] = {
    "INR": Decimal("0.01"),
    "USD": Decimal("0.01"),
    "EUR": Decimal("0.01"),
    "GBP": Decimal("0.01"),
    "SGD": Decimal("0.01"),
    "AED": Decimal("0.01"),
    "JPY": Decimal("1"),
    "KRW": Decimal("1"),
    "KWD": Decimal("0.001"),
    "BHD": Decimal("0.001"),
    "OMR": Decimal("0.001"),
}

SUPPORTED_CURRENCIES = set(CURRENCY_PRECISION_MAP.keys())
DEFAULT_CURRENCY = "INR"


def get_currency_precision(currency_code: Optional[str]) -> Decimal:
    """Returns the ISO currency-specific decimal place precision."""
    if not currency_code:
        return CURRENCY_PLACES
    return CURRENCY_PRECISION_MAP.get(currency_code.strip().upper(), CURRENCY_PLACES)


def to_decimal(
    val: Any,
    default: Union[str, Decimal] = "0.00",
    strict: bool = True,
    allow_none: bool = True,
) -> Decimal:
    """
    Safely converts numeric, string, or Decimal input into a Python Decimal.
    Guarantees no binary floating-point string representations.
    Missing (None) values use the supplied default unless allow_none=False.
    Invalid supplied values raise by default; strict=False is an explicit opt-in
    for non-financial display/fallback use.
    """
    if val is None:
        if not allow_none and strict:
            raise InvalidFinancialDataError("Monetary input cannot be None")
        return Decimal(str(default))

    if isinstance(val, Decimal):
        if not val.is_finite():
            if strict:
                raise InvalidFinancialDataError("Monetary input cannot be NaN or Infinity")
            return Decimal(str(default))
        return val

    if isinstance(val, bool):
        if strict:
            raise InvalidFinancialDataError("Boolean values are not valid monetary inputs")
        return Decimal(str(default))

    if isinstance(val, int):
        return Decimal(val)

    if isinstance(val, float):
        if math.isnan(val) or math.isinf(val):
            if strict:
                raise InvalidFinancialDataError("Monetary floating-point input cannot be NaN or Infinity")
            return Decimal(str(default))
        return Decimal(str(val))

    if isinstance(val, str):
        cleaned = val.strip().replace(",", "").replace("₹", "").replace("$", "").replace("€", "").replace("£", "")
        if not cleaned:
            if strict:
                raise InvalidFinancialDataError("Monetary string input cannot be empty")
            return Decimal(str(default))
        if cleaned.lower() in ("nan", "none", "null", "undefined", "inf", "-inf"):
            if strict:
                raise InvalidFinancialDataError(f"Monetary numeric input contains invalid literal: '{val}'")
            return Decimal(str(default))
        try:
            return Decimal(cleaned)
        except InvalidOperation:
            if strict:
                raise InvalidFinancialDataError(f"Cannot parse monetary decimal from string: '{val}'")
            return Decimal(str(default))

    try:
        return Decimal(str(val))
    except (InvalidOperation, TypeError, ValueError):
        if strict:
            raise InvalidFinancialDataError(f"Invalid monetary numeric input type: {type(val)}")
        return Decimal(str(default))


def parse_monetary_decimal(val: Any) -> Decimal:
    """Strictly parses monetary inputs, rejecting None, NaN, Infinity, and invalid data."""
    return to_decimal(val, strict=True, allow_none=False)


def quantize_currency(
    val: Union[Decimal, float, int, str],
    places: Optional[Decimal] = None,
    currency: Optional[str] = None,
    rounding: str = ROUND_HALF_UP,
) -> Decimal:
    """
    Quantizes a monetary amount to standard currency places (or currency-specific precision).
    """
    dec = to_decimal(val)
    effective_places = places or get_currency_precision(currency)
    return dec.quantize(effective_places, rounding=rounding)


def quantize_units(
    val: Union[Decimal, float, int, str],
    places: Decimal = UNIT_PLACES,
    rounding: str = ROUND_HALF_UP,
) -> Decimal:
    """Quantizes asset quantities/units (e.g. mutual fund units, stock shares) to 4 decimal places."""
    dec = to_decimal(val)
    return dec.quantize(places, rounding=rounding)


def quantize_rate(
    val: Union[Decimal, float, int, str],
    places: Decimal = RATE_PLACES,
    rounding: str = ROUND_HALF_UP,
) -> Decimal:
    """Quantizes rates, ratios, and percentages to 4 decimal places."""
    dec = to_decimal(val)
    return dec.quantize(places, rounding=rounding)


def safe_divide(
    numerator: Union[Decimal, float, int, str],
    denominator: Union[Decimal, float, int, str],
    default: Union[Decimal, str] = Decimal("0.00"),
) -> Decimal:
    """Safe division returning Decimal default on division by zero."""
    num_dec = to_decimal(numerator)
    den_dec = to_decimal(denominator)
    if den_dec == Decimal("0"):
        return Decimal(str(default))
    return num_dec / den_dec


def safe_percentage(
    part: Union[Decimal, float, int, str],
    total: Union[Decimal, float, int, str],
    places: Decimal = Decimal("0.01"),
) -> Decimal:
    """Calculates percentage (part / total * 100) rounded to 2 decimal places."""
    tot_dec = to_decimal(total)
    if tot_dec == Decimal("0"):
        return Decimal("0.00")
    pct = (to_decimal(part) / tot_dec) * Decimal("100")
    return pct.quantize(places, rounding=ROUND_HALF_UP)


def require_decimal(val: Any) -> Decimal:
    """Strictly parses a required financial input, rejecting None/NaN/Inf/empty values."""
    return to_decimal(val, strict=True, allow_none=False)


def divide_with_status(
    numerator: Any,
    denominator: Any,
    places: Optional[Decimal] = None,
    rounding: str = ROUND_HALF_UP,
) -> Dict[str, Any]:
    """
    Divides numerator by denominator while preserving explicit unavailability status.
    Never converts None or division-by-zero into a misleading 0.00 result.
    """
    if numerator is None or denominator is None:
        return {
            "value": None,
            "status": CalculationStatus.MISSING_INPUT,
            "reason": "Numerator or denominator input is missing.",
        }
    try:
        num_dec = to_decimal(numerator, strict=True, allow_none=False)
        den_dec = to_decimal(denominator, strict=True, allow_none=False)
    except InvalidFinancialDataError as exc:
        return {
            "value": None,
            "status": CalculationStatus.INVALID_INPUT,
            "reason": str(exc),
        }
    if den_dec == Decimal("0"):
        return {
            "value": None,
            "status": CalculationStatus.ZERO_DENOMINATOR,
            "reason": "Denominator is zero; ratio is mathematically undefined.",
        }
    try:
        quotient = num_dec / den_dec
        if places is not None:
            quotient = quotient.quantize(places, rounding=rounding)
        return {
            "value": quotient,
            "status": CalculationStatus.VALID,
            "reason": None,
        }
    except (InvalidOperation, ArithmeticError) as exc:
        return {
            "value": None,
            "status": CalculationStatus.CALCULATION_ERROR,
            "reason": str(exc),
        }


def percentage_with_status(
    part: Any,
    total: Any,
    places: Decimal = Decimal("0.01"),
    rounding: str = ROUND_HALF_UP,
) -> Dict[str, Any]:
    """
    Computes (part / total) * 100 with explicit calculation status.
    Returns value=None and status=ZERO_DENOMINATOR/MISSING_INPUT when undefined.
    """
    if part is None or total is None:
        return {
            "value": None,
            "status": CalculationStatus.MISSING_INPUT,
            "reason": "Part or total input is missing.",
        }
    try:
        part_dec = to_decimal(part, strict=True, allow_none=False)
        tot_dec = to_decimal(total, strict=True, allow_none=False)
    except InvalidFinancialDataError as exc:
        return {
            "value": None,
            "status": CalculationStatus.INVALID_INPUT,
            "reason": str(exc),
        }
    if tot_dec == Decimal("0"):
        return {
            "value": None,
            "status": CalculationStatus.ZERO_DENOMINATOR,
            "reason": "Total capital/denominator is zero; percentage is mathematically undefined.",
        }
    try:
        from decimal import localcontext
        with localcontext() as ctx:
            ctx.prec = max(ctx.prec, 60)
            pct = ((part_dec / tot_dec) * Decimal("100")).quantize(places, rounding=rounding)
        return {
            "value": pct,
            "status": CalculationStatus.VALID,
            "reason": None,
        }
    except (InvalidOperation, ArithmeticError) as exc:
        return {
            "value": None,
            "status": CalculationStatus.CALCULATION_ERROR,
            "reason": str(exc),
        }


def format_inr(val: Union[Decimal, float, int, str]) -> str:
    """Formats a decimal amount using the Indian numbering format (Lakhs & Crores)."""
    dec = to_decimal(val)
    is_neg = dec < Decimal("0")
    abs_dec = abs(dec)
    quantized = abs_dec.quantize(CURRENCY_PLACES, rounding=ROUND_HALF_UP)
    s = f"{quantized:.2f}"
    parts = s.split(".")
    integer_part = parts[0]
    decimal_part = parts[1]

    if len(integer_part) <= 3:
        formatted_int = integer_part
    else:
        last3 = integer_part[-3:]
        remaining = integer_part[:-3]
        chunks = []
        while len(remaining) > 2:
            chunks.insert(0, remaining[-2:])
            remaining = remaining[:-2]
        if remaining:
            chunks.insert(0, remaining)
        chunks.append(last3)
        formatted_int = ",".join(chunks)

    formatted = f"₹{formatted_int}.{decimal_part}"
    return f"-{formatted}" if is_neg else formatted
