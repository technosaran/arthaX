"""
Financial Calculation Engine - Investment Ingestion Package
Parses CAMS/KFintech CAS PDFs, NSDL/CDSL e-CAS PDFs, and Broker CSV exports.
"""

from .models import (
    AssetClass,
    StatementSource,
    ParsedInvestmentHolding,
    ParsedInvestmentTransaction,
    InvestmentStatementParseResult,
    compute_investment_tx_dedup_hash,
)
from .parser_registry import InvestmentParserRegistry, investment_parser_registry

__all__ = [
    "AssetClass",
    "StatementSource",
    "ParsedInvestmentHolding",
    "ParsedInvestmentTransaction",
    "InvestmentStatementParseResult",
    "compute_investment_tx_dedup_hash",
    "InvestmentParserRegistry",
    "investment_parser_registry",
]
