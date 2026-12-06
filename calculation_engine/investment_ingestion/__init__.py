"""
Financial Calculation Engine - Investment Ingestion Package
Parses CAMS/KFintech CAS PDFs, NSDL/CDSL e-CAS PDFs, and Broker CSV exports.
"""

from .base_adapter import (
    parse_indian_decimal,
    parse_indian_decimal_strict,
    resolve_ingestion_status,
    resolve_lifecycle_statuses,
    sanitize_csv_text_cell,
    validate_isin,
)
from .models import (
    AssetClass,
    CompletenessStatus,
    DecimalParseResult,
    DecimalParseStatus,
    ImportStatus,
    IngestionStatus,
    PanVerificationStatus,
    ParsingStatus,
    ReconciliationStatus,
    StatementSource,
    ParsedInvestmentHolding,
    ParsedInvestmentTransaction,
    InvestmentStatementParseResult,
    compute_investment_tx_dedup_hash,
)
from .parser_registry import InvestmentParserRegistry, investment_parser_registry

__all__ = [
    "AssetClass",
    "CompletenessStatus",
    "DecimalParseResult",
    "DecimalParseStatus",
    "ImportStatus",
    "IngestionStatus",
    "PanVerificationStatus",
    "ParsingStatus",
    "ReconciliationStatus",
    "StatementSource",
    "ParsedInvestmentHolding",
    "ParsedInvestmentTransaction",
    "InvestmentStatementParseResult",
    "compute_investment_tx_dedup_hash",
    "parse_indian_decimal",
    "parse_indian_decimal_strict",
    "resolve_ingestion_status",
    "resolve_lifecycle_statuses",
    "sanitize_csv_text_cell",
    "validate_isin",
    "InvestmentParserRegistry",
    "investment_parser_registry",
]
