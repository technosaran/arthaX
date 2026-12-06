"""
Financial Calculation Engine - Base Investment Adapter & Shared Parsing Helpers
"""

import re
from abc import ABC, abstractmethod
from datetime import date, datetime
from decimal import Decimal, InvalidOperation
from typing import Dict, List, Optional, Tuple

from .models import (
    InvestmentStatementParseResult,
    ParsedInvestmentTransaction,
    compute_investment_tx_dedup_hash,
)

ISIN_REGEX = re.compile(r"\b(IN[A-Z0-9]{10})\b")
PAN_REGEX = re.compile(r"\b([A-Z]{5}\d{4}[A-Z])\b")
MASKED_PAN_REGEX = re.compile(r"\b([A-Z*X]{5}[\d*X]{4}[A-Z*X])\b")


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
