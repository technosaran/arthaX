"""
Financial Calculation Engine - Investment Ingestion Package
Parses CAMS/KFintech CAS PDFs, NSDL/CDSL e-CAS PDFs, and Broker CSV exports.
"""

from .base_adapter import validate_isin, resolve_ingestion_status
from .models import (
    AssetClass,
    IngestionStatus,
    PanVerificationStatus,
    StatementSource,
    ParsedInvestmentHolding,
    ParsedInvestmentTransaction,
    InvestmentStatementParseResult,
    compute_investment_tx_dedup_hash,
)
from .parser_registry import InvestmentParserRegistry, investment_parser_registry

__all__ = [
    "AssetClass",
    "IngestionStatus",
    "PanVerificationStatus",
    "StatementSource",
    "ParsedInvestmentHolding",
    "ParsedInvestmentTransaction",
    "InvestmentStatementParseResult",
    "compute_investment_tx_dedup_hash",
    "validate_isin",
    "resolve_ingestion_status",
    "InvestmentParserRegistry",
    "investment_parser_registry",
]
