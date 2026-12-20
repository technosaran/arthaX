"""
Financial Calculation Engine - Investment Ingestion Models
Canonical data models for CAS PDF and broker CSV holdings & transactions.
"""

import hashlib
from datetime import date
from decimal import Decimal
from enum import Enum
from typing import Any, Dict, List, Optional
from pydantic import BaseModel, Field


class AssetClass(str, Enum):
    STOCK = "STOCK"
    MUTUAL_FUND = "MUTUAL_FUND"
    BOND = "BOND"


class StatementSource(str, Enum):
    CAMS_CAS = "CAMS_CAS"
    KFINTECH_CAS = "KFINTECH_CAS"
    NSDL_CAS = "NSDL_CAS"
    CDSL_CAS = "CDSL_CAS"
    ZERODHA_CONTRACT_NOTE = "ZERODHA_CONTRACT_NOTE"
    ZERODHA_DEMAT_SOT = "ZERODHA_DEMAT_SOT"
    ZERODHA_CSV = "ZERODHA_CSV"
    GROWW_CSV = "GROWW_CSV"
    UPSTOX_CSV = "UPSTOX_CSV"
    ANGEL_ONE_CSV = "ANGEL_ONE_CSV"
    GENERIC_INVESTMENT_CSV = "GENERIC_INVESTMENT_CSV"
    UNKNOWN = "UNKNOWN"


class IngestionStatus(str, Enum):
    SUCCESS = "SUCCESS"
    PARTIAL_SUCCESS = "PARTIAL_SUCCESS"
    REVIEW_REQUIRED = "REVIEW_REQUIRED"
    FAILED = "FAILED"


class PanVerificationStatus(str, Enum):
    MATCHED = "MATCHED"
    MISMATCH = "MISMATCH"
    UNVERIFIED = "UNVERIFIED"


class ParsingStatus(str, Enum):
    SUCCESS = "SUCCESS"
    PARTIAL_SUCCESS = "PARTIAL_SUCCESS"
    FAILED = "FAILED"


class CompletenessStatus(str, Enum):
    COMPLETE = "COMPLETE"
    PARTIAL = "PARTIAL"
    INCOMPLETE = "INCOMPLETE"


class ImportStatus(str, Enum):
    IMPORTED = "IMPORTED"
    QUARANTINED = "QUARANTINED"
    APPROVED_IMPORTED = "APPROVED_IMPORTED"
    BLOCKED = "BLOCKED"
    SKIPPED_DUPLICATE = "SKIPPED_DUPLICATE"


class ReconciliationStatus(str, Enum):
    RECONCILED = "RECONCILED"
    PARTIAL_SNAPSHOT = "PARTIAL_SNAPSHOT"
    CONFLICT = "CONFLICT"
    PENDING_REVIEW = "PENDING_REVIEW"


class DecimalParseStatus(str, Enum):
    VALID = "VALID"
    MISSING = "MISSING"
    INVALID = "INVALID"
    UNSUPPORTED_FORMAT = "UNSUPPORTED_FORMAT"


class DecimalParseResult(BaseModel):
    status: DecimalParseStatus
    value: Optional[Decimal] = None
    raw_value: Optional[str] = None
    error: Optional[str] = None


def compute_investment_tx_dedup_hash(
    *,
    asset_class: str,
    identifier: str,
    demat_or_folio: str,
    tx_date: str,
    tx_type: str,
    units: str,
    price_or_nav: str,
    amount: str,
    occurrence_index: int = 0,
) -> str:
    """
    Deterministic SHA-256 hash for investment transactions across overlapping imports.
    """
    canonical = "|".join([
        (asset_class or "").strip().upper(),
        (identifier or "").strip().upper(),
        (demat_or_folio or "DEFAULT").strip().upper(),
        (tx_date or "").strip(),
        (tx_type or "").strip().upper(),
        f"{Decimal(str(units or '0')):.4f}",
        f"{Decimal(str(price_or_nav or '0')):.4f}",
        f"{Decimal(str(amount or '0')):.2f}",
        str(int(occurrence_index)),
    ])
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


class ParsedInvestmentHolding(BaseModel):
    asset_class: AssetClass
    isin: Optional[str] = None
    name: str
    quantity: Decimal = Field(default=Decimal("0"), ge=0)
    avg_cost: Decimal = Field(default=Decimal("0"), ge=0)
    invested_amount: Decimal = Field(default=Decimal("0"), ge=0)
    current_price: Decimal = Field(default=Decimal("0"), ge=0)
    current_value: Decimal = Field(default=Decimal("0"), ge=0)
    as_of_date: Optional[date] = None
    broker_or_rta: Optional[str] = None
    demat_account: str = "DEFAULT"
    folio_number: Optional[str] = None
    # Stock fields
    symbol: Optional[str] = None
    exchange: str = "NSE"
    # Mutual Fund fields
    scheme_code: Optional[str] = None
    fund_house: Optional[str] = None
    plan_type: str = "Direct"
    dividend_option: str = "Growth"
    # Bond fields
    bond_type: Optional[str] = None
    face_value: Optional[Decimal] = None
    maturity_date: Optional[date] = None
    coupon_rate: Optional[Decimal] = None
    raw_metadata: Dict[str, Any] = Field(default_factory=dict)


class ParsedInvestmentTransaction(BaseModel):
    asset_class: AssetClass
    isin: Optional[str] = None
    symbol_or_scheme: str
    demat_account: str = "DEFAULT"
    folio_number: Optional[str] = None
    tx_date: date
    tx_type: str
    units: Decimal = Field(default=Decimal("0"), ge=0)
    price_or_nav: Decimal = Field(default=Decimal("0"), ge=0)
    amount: Decimal = Field(default=Decimal("0"), ge=0)
    charges: Decimal = Field(default=Decimal("0"), ge=0)
    split_ratio: Optional[Decimal] = None
    notes: Optional[str] = None
    dedup_hash: Optional[str] = None
    raw_metadata: Dict[str, Any] = Field(default_factory=dict)


class InvestmentStatementParseResult(BaseModel):
    parsing_success: bool
    status: IngestionStatus = IngestionStatus.FAILED
    parsing_status: ParsingStatus = ParsingStatus.FAILED
    completeness_status: CompletenessStatus = CompletenessStatus.INCOMPLETE
    import_status: ImportStatus = ImportStatus.BLOCKED
    reconciliation_status: ReconciliationStatus = ReconciliationStatus.PENDING_REVIEW
    source_type: StatementSource = StatementSource.UNKNOWN
    file_name: str
    file_hash: str
    statement_date: Optional[date] = None
    period_start: Optional[date] = None
    period_end: Optional[date] = None
    pan_masked: Optional[str] = None
    pan_verification_status: PanVerificationStatus = PanVerificationStatus.UNVERIFIED
    holdings: List[ParsedInvestmentHolding] = Field(default_factory=list)
    transactions: List[ParsedInvestmentTransaction] = Field(default_factory=list)
    errors: List[str] = Field(default_factory=list)
    warnings: List[str] = Field(default_factory=list)
    status_reasons: List[str] = Field(default_factory=list)
    conflicts: List[Dict[str, Any]] = Field(default_factory=list)
    rejected_count: int = 0
    rejected_rows: List[Dict[str, Any]] = Field(default_factory=list)
    is_partial_snapshot: bool = False
    error_code: Optional[str] = None
    detected_source: Optional[str] = None
    raw_metadata: Dict[str, Any] = Field(default_factory=dict)
