"""
Financial Calculation Engine - Bank Ingestion Models
Canonical data models for statement ingestion, parsed transactions, and validation reports.
"""

from decimal import Decimal
from datetime import date
from typing import List, Optional, Dict, Any
from pydantic import BaseModel, Field, model_validator


class ParsedTransactionItem(BaseModel):
    transaction_date: date
    value_date: Optional[date] = None
    amount: Decimal = Field(..., decimal_places=2)
    direction: str = Field(..., pattern="^(DEBIT|CREDIT)$")
    original_narration: str
    normalized_narration: str
    transaction_reference: Optional[str] = None
    balance_after_transaction: Optional[Decimal] = None
    raw_row_index: int = 0
    direction_confidence: float = 1.0
    direction_reason: str = "EXPLICIT"
    requires_review: bool = False
    raw_metadata: Dict[str, Any] = Field(default_factory=dict)


class StatementMetadata(BaseModel):
    bank_name: str
    account_number_masked: Optional[str] = None
    account_type: Optional[str] = None  # SAVINGS, CURRENT, CREDIT_CARD, OVERDRAFT, LOAN, SALARY
    statement_period_start: date
    statement_period_end: date
    opening_balance: Decimal = Field(..., decimal_places=2)
    closing_balance: Decimal = Field(..., decimal_places=2)
    total_credits: Optional[Decimal] = Field(default=None, decimal_places=2)
    total_debits: Optional[Decimal] = Field(default=None, decimal_places=2)
    reported_total_credits: Optional[Decimal] = Field(default=None, decimal_places=2)
    reported_total_debits: Optional[Decimal] = Field(default=None, decimal_places=2)
    currency: str = "INR"
    ifsc_code: Optional[str] = None
    branch_name: Optional[str] = None
    account_holder_name: Optional[str] = None

    @model_validator(mode="after")
    def _sync_reported_totals(self) -> "StatementMetadata":
        if self.reported_total_credits is None and self.total_credits is not None:
            self.reported_total_credits = self.total_credits
        elif self.total_credits is None and self.reported_total_credits is not None:
            self.total_credits = self.reported_total_credits

        if self.reported_total_debits is None and self.total_debits is not None:
            self.reported_total_debits = self.total_debits
        elif self.total_debits is None and self.reported_total_debits is not None:
            self.total_debits = self.reported_total_debits
        return self


class ValidationResult(BaseModel):
    is_valid: bool
    opening_balance: Decimal
    total_credits: Decimal
    total_debits: Decimal
    reported_total_credits: Optional[Decimal] = None
    reported_total_debits: Optional[Decimal] = None
    calculated_closing_balance: Decimal
    reported_closing_balance: Decimal
    discrepancy_amount: Decimal
    transaction_count: int
    opening_balance_source: str = "EXPLICIT"  # EXPLICIT, RUNNING_BALANCE_CHAIN, UNVERIFIED
    reconciliation_tier: str = "RECONCILED"  # RECONCILED, VALIDATED_CHAIN, REVIEW_REQUIRED, DISCREPANCY
    ambiguous_rows_count: int = 0
    errors: List[str] = Field(default_factory=list)
    warnings: List[str] = Field(default_factory=list)


class StatementParseResult(BaseModel):
    success: bool
    status: str = "PARSED"  # PARSED, VALIDATED, RECONCILED, REVIEW_REQUIRED, DISCREPANCY, FAILED
    parsing_success: Optional[bool] = None
    validation_passed: Optional[bool] = None
    reconciliation_status: Optional[str] = None  # RECONCILED, VALIDATED_CHAIN, REVIEW_REQUIRED, DISCREPANCY, FAILED
    import_eligible: Optional[bool] = None
    bank_name: str
    metadata: StatementMetadata
    transactions: List[ParsedTransactionItem]
    validation: ValidationResult
    parser_version: str = "1.0.0"
    file_hash: str
    file_name: str
    errors: List[str] = Field(default_factory=list)
    raw_metadata: Dict[str, Any] = Field(default_factory=dict)

    @model_validator(mode="after")
    def _derive_lifecycle_flags(self) -> "StatementParseResult":
        has_txs = len(self.transactions) > 0
        if self.parsing_success is None:
            self.parsing_success = has_txs

        if not self.parsing_success or not has_txs:
            self.parsing_success = False
            self.validation_passed = False
            self.validation.is_valid = False
            self.reconciliation_status = "FAILED"
            self.validation.reconciliation_tier = "FAILED"
            if self.status in ("PARSED", "VALIDATED", "RECONCILED"):
                self.status = "FAILED"
            self.import_eligible = False
            self.success = False
            return self

        val_ok = bool(self.validation.is_valid)
        self.validation_passed = val_ok

        if not val_ok:
            if (
                self.validation.ambiguous_rows_count > 0
                or self.validation.opening_balance_source == "UNVERIFIED"
                or self.status == "REVIEW_REQUIRED"
                or self.validation.reconciliation_tier == "REVIEW_REQUIRED"
            ):
                tier = "REVIEW_REQUIRED"
            else:
                tier = "DISCREPANCY"
        else:
            if self.validation.reconciliation_tier in ("RECONCILED", "VALIDATED_CHAIN"):
                tier = self.validation.reconciliation_tier
            else:
                tier = "RECONCILED" if self.validation.opening_balance_source == "EXPLICIT" else "VALIDATED_CHAIN"

        self.reconciliation_status = tier
        self.validation.reconciliation_tier = tier

        if self.status == "PARSED":
            self.status = "VALIDATED" if tier == "VALIDATED_CHAIN" else tier

        eligible = bool(
            self.parsing_success
            and self.validation_passed
            and tier in ("RECONCILED", "VALIDATED_CHAIN")
            and self.validation.ambiguous_rows_count == 0
        )
        self.import_eligible = eligible
        self.success = eligible
        return self
