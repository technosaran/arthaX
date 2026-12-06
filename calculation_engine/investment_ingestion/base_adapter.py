"""
Financial Calculation Engine - Base Investment Adapter & Shared Parsing Helpers
"""

import re
from abc import ABC, abstractmethod
from datetime import date, datetime
from decimal import Decimal, InvalidOperation
from typing import Dict, List, Optional, Tuple

from .models import (
    IngestionStatus,
    InvestmentStatementParseResult,
    ParsedInvestmentTransaction,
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
    """Computes explicit ingestion lifecycle status without silently masking failures."""
    if not parsing_success:
        return IngestionStatus.FAILED
    if rejected_count > 0:
        return IngestionStatus.PARTIAL_SUCCESS
    if review_reasons:
        return IngestionStatus.REVIEW_REQUIRED
    return IngestionStatus.SUCCESS


def parse_indian_decimal(raw: Optional[str], default: str = "0") -> Decimal:
    if raw is None:
        return Decimal(default)
    cleaned = str(raw).strip()
    if not cleaned or cleaned in ("-", "--", "N/A", "NA", "NIL", "nil"):
        return Decimal(default)
    # Handle parenthesized negative numbers like (1,234.56)
    neg = False
    if cleaned.startswith("(") and cleaned.endswith(")"):
        neg = True
        cleaned = cleaned[1:-1].strip()
    cleaned = cleaned.replace(",", "").replace("₹", "").replace("Rs.", "").replace("Rs", "").strip()
    if cleaned.endswith("-"):
        neg = True
        cleaned = cleaned[:-1].strip()
    try:
        val = Decimal(cleaned)
        return -val if neg else val
    except (InvalidOperation, ValueError):
        return Decimal(default)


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
