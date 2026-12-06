"""
Financial Calculation Engine - Base Investment Adapter & Shared Parsing Helpers
"""

import re
from abc import ABC, abstractmethod
from datetime import date, datetime
from decimal import Decimal, InvalidOperation
from typing import Dict, List, Optional, Tuple

from .models import (
    CompletenessStatus,
    DecimalParseResult,
    DecimalParseStatus,
    ImportStatus,
    IngestionStatus,
    InvestmentStatementParseResult,
    ParsedInvestmentTransaction,
    ParsingStatus,
    ReconciliationStatus,
    compute_investment_tx_dedup_hash,
)

ISIN_REGEX = re.compile(r"\b(IN[A-Z0-9]{9}[0-9])\b")
ISIN_STRICT_REGEX = re.compile(r"^IN[A-Z0-9]{9}[0-9]$")
PAN_REGEX = re.compile(r"\b([A-Z]{5}\d{4}[A-Z])\b")
MASKED_PAN_REGEX = re.compile(r"\b([A-Z*X]{5}[\d*X]{4}[A-Z*X])\b")


def validate_isin(isin: Optional[str]) -> Tuple[bool, bool, Optional[str]]:
    """
    Validates an Indian ISIN against structural format and ISO 6166 Luhn check digit.
    Returns (format_valid, check_digit_valid, normalized_isin_or_none).
    """
    if not isin:
        return False, False, None
    cleaned = re.sub(r"\s+", "", str(isin)).upper()
    if not ISIN_STRICT_REGEX.match(cleaned):
        return False, False, cleaned
    digits_str = "".join(str(ord(ch) - 55) if ch.isalpha() else ch for ch in cleaned[:-1])
    total = 0
    for idx, ch in enumerate(reversed(digits_str)):
        val = int(ch)
        if idx % 2 == 0:
            val *= 2
            if val > 9:
                val = (val // 10) + (val % 10)
        total += val
    expected_check = (10 - (total % 10)) % 10
    return True, expected_check == int(cleaned[-1]), cleaned


def resolve_ingestion_status(
    *,
    parsing_success: bool,
    rejected_count: int = 0,
    review_reasons: Optional[List[str]] = None,
) -> IngestionStatus:
    """
    Computes explicit ingestion lifecycle status without silently masking review gates:
    FAILED > REVIEW_REQUIRED > PARTIAL_SUCCESS > SUCCESS.
    """
    if not parsing_success:
        return IngestionStatus.FAILED
    if review_reasons:
        return IngestionStatus.REVIEW_REQUIRED
    if rejected_count > 0:
        return IngestionStatus.PARTIAL_SUCCESS
    return IngestionStatus.SUCCESS


def resolve_lifecycle_statuses(
    *,
    parsing_success: bool,
    rejected_count: int = 0,
    review_reasons: Optional[List[str]] = None,
    is_partial_snapshot: bool = False,
    has_missing_period: bool = False,
    has_missing_summary: bool = False,
) -> Dict[str, object]:
    """Computes separated parsing, completeness, import, and reconciliation statuses."""
    reasons = list(dict.fromkeys(review_reasons or []))
    overall = resolve_ingestion_status(
        parsing_success=parsing_success,
        rejected_count=rejected_count,
        review_reasons=reasons,
    )

    if not parsing_success:
        parsing_status = ParsingStatus.FAILED
    elif rejected_count > 0:
        parsing_status = ParsingStatus.PARTIAL_SUCCESS
    else:
        parsing_status = ParsingStatus.SUCCESS

    if not parsing_success or has_missing_summary:
        completeness_status = CompletenessStatus.INCOMPLETE
    elif is_partial_snapshot or rejected_count > 0 or has_missing_period:
        completeness_status = CompletenessStatus.PARTIAL
    else:
        completeness_status = CompletenessStatus.COMPLETE

    if overall == IngestionStatus.FAILED:
        import_status = ImportStatus.BLOCKED
        reconciliation_status = ReconciliationStatus.PENDING_REVIEW
    elif overall == IngestionStatus.REVIEW_REQUIRED:
        import_status = ImportStatus.QUARANTINED
        reconciliation_status = ReconciliationStatus.PENDING_REVIEW
    elif is_partial_snapshot or overall == IngestionStatus.PARTIAL_SUCCESS:
        import_status = ImportStatus.IMPORTED
        reconciliation_status = ReconciliationStatus.PARTIAL_SNAPSHOT
    else:
        import_status = ImportStatus.IMPORTED
        reconciliation_status = ReconciliationStatus.RECONCILED

    return {
        "status": overall,
        "parsing_status": parsing_status,
        "completeness_status": completeness_status,
        "import_status": import_status,
        "reconciliation_status": reconciliation_status,
        "status_reasons": reasons,
    }


_STRICT_NUM_BODY_RE = re.compile(r"^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$")
_MISSING_NUM_TOKENS = {"", "-", "--", "N/A", "NA", "NIL", "NULL", "NONE"}
_FORMULA_TRIGGER_PREFIXES = ("=", "@", "\t", "\r")
_DEFAULT_MAX_DECIMAL_BOUND = Decimal("1000000000000")


def parse_indian_decimal_strict(
    raw: Optional[str],
    *,
    allow_negative: bool = True,
    min_value: Optional[Decimal] = None,
    max_value: Optional[Decimal] = _DEFAULT_MAX_DECIMAL_BOUND,
    max_decimals: int = 6,
) -> DecimalParseResult:
    """
    Strictly parses Indian/standard formatted numeric strings without silently
    coercing malformed inputs into zero.
    Distinguishes VALID, MISSING, INVALID, and UNSUPPORTED_FORMAT while preserving raw_value.
    """
    raw_str = None if raw is None else str(raw)
    if raw_str is None:
        return DecimalParseResult(status=DecimalParseStatus.MISSING, raw_value=None)

    stripped = raw_str.strip()
    if stripped.upper() in _MISSING_NUM_TOKENS:
        return DecimalParseResult(status=DecimalParseStatus.MISSING, raw_value=raw_str)

    # Reject spreadsheet formula injection or leading control characters immediately
    if stripped.startswith(_FORMULA_TRIGGER_PREFIXES):
        return DecimalParseResult(
            status=DecimalParseStatus.UNSUPPORTED_FORMAT,
            raw_value=raw_str,
            error="Spreadsheet formula prefix detected in numeric field.",
        )

    # Reject scientific notation (e.g. 1e5), unknown non-INR currencies, or explicit NaN/Inf tokens
    if re.search(r"[$€£¥]", stripped) or stripped.lower() in ("nan", "inf", "-inf", "+inf", "infinity", "-infinity"):
        return DecimalParseResult(
            status=DecimalParseStatus.UNSUPPORTED_FORMAT,
            raw_value=raw_str,
            error=f"Unsupported numeric or non-INR format: '{stripped[:32]}'.",
        )
    if re.search(r"\d[eE][+-]?\d", stripped):
        return DecimalParseResult(
            status=DecimalParseStatus.UNSUPPORTED_FORMAT,
            raw_value=raw_str,
            error=f"Scientific notation is unsupported in statement fields: '{stripped[:32]}'.",
        )

    neg = False
    work = stripped
    if work.startswith("(") and work.endswith(")"):
        neg = True
        work = work[1:-1].strip()

    # Strip supported INR currency markers cleanly at start
    work = re.sub(r"^(?:INR|Rs\.?|₹)\s*", "", work, flags=re.IGNORECASE).strip()

    if work.endswith("-"):
        if neg:
            return DecimalParseResult(
                status=DecimalParseStatus.INVALID,
                raw_value=raw_str,
                error=f"Conflicting negative sign markers: '{stripped[:32]}'.",
            )
        neg = True
        work = work[:-1].strip()

    if work.startswith("-"):
        if neg:
            return DecimalParseResult(
                status=DecimalParseStatus.INVALID,
                raw_value=raw_str,
                error=f"Duplicate negative sign markers: '{stripped[:32]}'.",
            )
        neg = True
        work = work[1:].strip()
    elif work.startswith("+"):
        if neg:
            return DecimalParseResult(
                status=DecimalParseStatus.INVALID,
                raw_value=raw_str,
                error=f"Conflicting sign markers: '{stripped[:32]}'.",
            )
        work = work[1:].strip()

    # Reject non-numeric spreadsheet formulas starting with '+'/'-' like '+SUM(A1)'
    if not work:
        return DecimalParseResult(
            status=DecimalParseStatus.INVALID,
            raw_value=raw_str,
            error="Empty numeric value after sign/currency stripping.",
        )

    # Validate comma grouping patterns (either standard 3-digit or Indian 2,3-digit grouping, or ungrouped)
    if "," in work:
        int_part, _, frac_part = work.partition(".")
        if "," in frac_part:
            return DecimalParseResult(
                status=DecimalParseStatus.INVALID,
                raw_value=raw_str,
                error=f"Commas are not allowed in fractional part: '{stripped[:32]}'.",
            )
        if not re.fullmatch(r"(?:\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})*,\d{3})", int_part):
            return DecimalParseResult(
                status=DecimalParseStatus.INVALID,
                raw_value=raw_str,
                error=f"Malformed comma grouping in number: '{stripped[:32]}'.",
            )
        work_no_commas = work.replace(",", "")
    else:
        work_no_commas = work

    if not _STRICT_NUM_BODY_RE.fullmatch(work_no_commas):
        return DecimalParseResult(
            status=DecimalParseStatus.INVALID,
            raw_value=raw_str,
            error=f"Malformed numeric literal: '{stripped[:32]}'.",
        )

    try:
        val = Decimal(work_no_commas)
    except (InvalidOperation, ValueError):
        return DecimalParseResult(
            status=DecimalParseStatus.INVALID,
            raw_value=raw_str,
            error=f"Failed Decimal conversion for '{stripped[:32]}'.",
        )

    if not val.is_finite():
        return DecimalParseResult(
            status=DecimalParseStatus.INVALID,
            raw_value=raw_str,
            error="Non-finite numeric value is not permitted.",
        )

    if neg and val != Decimal("0"):
        val = -val

    if not allow_negative and val < Decimal("0"):
        return DecimalParseResult(
            status=DecimalParseStatus.INVALID,
            raw_value=raw_str,
            error=f"Negative value '{stripped[:32]}' is not allowed for this field.",
        )

    exponent = val.as_tuple().exponent
    if isinstance(exponent, int) and (-exponent) > max_decimals:
        return DecimalParseResult(
            status=DecimalParseStatus.INVALID,
            raw_value=raw_str,
            error=f"Decimal precision {-exponent} exceeds maximum {max_decimals} places.",
        )

    if min_value is not None and val < min_value:
        return DecimalParseResult(
            status=DecimalParseStatus.INVALID,
            raw_value=raw_str,
            error=f"Value {val} is below minimum allowed {min_value}.",
        )
    if max_value is not None and val > max_value:
        return DecimalParseResult(
            status=DecimalParseStatus.INVALID,
            raw_value=raw_str,
            error=f"Value {val} exceeds maximum allowed {max_value}.",
        )

    return DecimalParseResult(status=DecimalParseStatus.VALID, value=val, raw_value=raw_str)


def parse_indian_decimal(raw: Optional[str], default: Optional[str] = "0") -> Decimal:
    """
    Compatibility wrapper backed by parse_indian_decimal_strict().
    - Returns Decimal(default) strictly for MISSING inputs when default is provided.
    - Raises ValueError on INVALID or UNSUPPORTED_FORMAT so malformed numbers never silently become zero.
    """
    res = parse_indian_decimal_strict(raw, allow_negative=True)
    if res.status == DecimalParseStatus.VALID and res.value is not None:
        return res.value
    if res.status == DecimalParseStatus.MISSING and default is not None:
        return Decimal(default)
    raise ValueError(res.error or f"Invalid numeric input: {raw!r}")


def sanitize_csv_text_cell(val: Optional[str]) -> Tuple[str, bool]:
    """
    Sanitizes CSV text cells against spreadsheet formula injection on re-export
    without mutating legitimate numeric signs.
    Returns (sanitized_text, was_formula_disarmed).
    """
    if val is None:
        return "", False
    s = str(val).strip()
    if not s:
        return "", False
    if s.startswith(_FORMULA_TRIGGER_PREFIXES):
        return s.lstrip("=@\t\r").strip(), True
    if s.startswith(("+", "-")) and parse_indian_decimal_strict(s).status != DecimalParseStatus.VALID:
        return s.lstrip("+-").strip(), True
    return s, False


def parse_cas_date(raw: Optional[str]) -> Optional[date]:
    if not raw:
        return None
    s = str(raw).strip()
    for fmt in (
        "%d-%b-%Y",
        "%d-%B-%Y",
        "%d/%m/%Y",
        "%d-%m-%Y",
        "%Y-%m-%d",
        "%d %b %Y",
        "%d-%b-%y",
        "%d/%m/%y",
        "%d-%m-%y",
    ):
        try:
            return datetime.strptime(s, fmt).date()
        except ValueError:
            continue
    return None


def mask_pan(pan: Optional[str]) -> Optional[str]:
    if not pan:
        return None
    cleaned = re.sub(r"[^A-Za-z0-9*X]", "", pan.strip().upper())
    if len(cleaned) != 10:
        return None
    if PAN_REGEX.match(cleaned):
        return f"{cleaned[:2]}***{cleaned[5:9]}{cleaned[9]}"
    return cleaned


def extract_masked_pan_from_text(text: str) -> Optional[str]:
    if not text:
        return None
    for line in text.splitlines()[:80]:
        if "PAN" in line.upper():
            m_full = PAN_REGEX.search(line.upper())
            if m_full:
                return mask_pan(m_full.group(1))
            m_masked = re.search(r"PAN\s*[:\-]?\s*([A-Z*X]{2,5}[*X\d]{4,7}[A-Z*X]{1,2})", line.upper())
            if m_masked and len(m_masked.group(1)) == 10:
                return m_masked.group(1)
    m_any = PAN_REGEX.search(text[:4000].upper())
    if m_any:
        return mask_pan(m_any.group(1))
    return None


def assign_occurrence_dedup_hashes(transactions: List[ParsedInvestmentTransaction]) -> List[ParsedInvestmentTransaction]:
    """
    Assigns deterministic SHA-256 dedup_hash per transaction, incrementing
    occurrence_index when multiple identical transactions appear on the same date.
    """
    counts: Dict[Tuple[str, ...], int] = {}
    for tx in transactions:
        ident = (tx.isin or tx.symbol_or_scheme or "").strip().upper()
        dom = (tx.folio_number or tx.demat_account or "DEFAULT").strip().upper()
        base_key = (
            tx.asset_class.value,
            ident,
            dom,
            tx.tx_date.isoformat(),
            tx.tx_type.upper(),
            f"{tx.units:.4f}",
            f"{tx.price_or_nav:.4f}",
            f"{tx.amount:.2f}",
        )
        occ = counts.get(base_key, 0)
        counts[base_key] = occ + 1
        tx.dedup_hash = compute_investment_tx_dedup_hash(
            asset_class=tx.asset_class.value,
            identifier=ident,
            demat_or_folio=dom,
            tx_date=tx.tx_date.isoformat(),
            tx_type=tx.tx_type,
            units=str(tx.units),
            price_or_nav=str(tx.price_or_nav),
            amount=str(tx.amount),
            occurrence_index=occ,
        )
    return transactions


class BaseInvestmentAdapter(ABC):
    SOURCE_NAME: str = "UNKNOWN"

    @abstractmethod
    def can_parse(self, text: str, filename: str) -> bool:
        """Returns True if this adapter handles the given statement text/filename."""

    @abstractmethod
    def parse_text(
        self,
        text: str,
        filename: str,
        file_hash: str,
        raw_bytes: Optional[bytes] = None,
    ) -> InvestmentStatementParseResult:
        """Parses extracted document text or CSV bytes into holdings & transactions."""
