"""
Financial Calculation Engine - Validators & Data Models
Ensures strictly validated, sanitized, and typed inputs.
"""

from datetime import datetime, date, timezone, timedelta
from typing import Optional, Union
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
from .exceptions import InvalidFinancialDataError
from .precision import (
    DEFAULT_CURRENCY,
    SUPPORTED_CURRENCIES,
)

ISO_4217_CURRENCIES = SUPPORTED_CURRENCIES | {
    "AUD",
    "CAD",
    "CHF",
    "CNY",
    "HKD",
    "NZD",
    "SEK",
    "NOK",
    "DKK",
    "ZAR",
    "BRL",
    "MXN",
    "IDR",
    "MYR",
    "PHP",
    "THB",
    "VND",
    "SAR",
    "QAR",
    "TRY",
    "PLN",
    "CZK",
    "HUF",
    "ILS",
    "RUB",
    "TWD",
}

try:
    IST_TIMEZONE = ZoneInfo("Asia/Kolkata")
except (ZoneInfoNotFoundError, Exception):
    IST_TIMEZONE = timezone(timedelta(hours=5, minutes=30))


def now_ist() -> datetime:
    """Return current timezone-aware datetime in Asia/Kolkata (IST, UTC+05:30)."""
    return datetime.now(IST_TIMEZONE)


def today_ist() -> date:
    """Return current calendar date in Asia/Kolkata (IST, UTC+05:30)."""
    return now_ist().date()


def validate_currency_code(code: Optional[str], strict: bool = True) -> str:
    """Validates and normalizes 3-letter ISO 4217 currency code. Never silently converts unknown currencies to INR."""
    if code is None or (isinstance(code, str) and code.strip() == ""):
        return DEFAULT_CURRENCY
    if not isinstance(code, str):
        raise InvalidFinancialDataError(f"Currency code must be a 3-letter ISO 4217 string, got {type(code).__name__}")
    clean = code.strip().upper()
    if len(clean) != 3 or not clean.isalpha() or clean not in ISO_4217_CURRENCIES:
        if strict:
            raise InvalidFinancialDataError(f"Unsupported or invalid ISO 4217 currency code: '{code}'")
        return DEFAULT_CURRENCY
    return clean


def parse_iso_date(d_str: Union[str, date, datetime, None]) -> Optional[date]:
    """Parses date or datetime strings safely without crashing."""
    if not d_str:
        return None
    if isinstance(d_str, datetime):
        return d_str.date()
    if isinstance(d_str, date):
        return d_str

    raw = str(d_str).strip()
    if not raw:
        return None

    # Support full ISO-8601 timestamps with Z or ±HH:MM offsets
    try:
        iso_candidate = raw.replace("Z", "+00:00") if raw.endswith("Z") else raw
        if "T" in iso_candidate or len(iso_candidate) > 10:
            return datetime.fromisoformat(iso_candidate).date()
    except ValueError:
        pass

    for fmt in ("%Y-%m-%d", "%d-%m-%Y", "%d/%m/%Y", "%Y/%m/%d", "%d-%b-%Y", "%d %b %Y", "%d-%b-%y", "%d %B %Y"):
        try:
            return datetime.strptime(raw, fmt).date()
        except ValueError:
            continue

    clean = raw[:10]
    for fmt in ("%Y-%m-%d", "%d-%m-%Y", "%d/%m/%Y", "%Y/%m/%d"):
        try:
            return datetime.strptime(clean, fmt).date()
        except ValueError:
            continue
    return None
