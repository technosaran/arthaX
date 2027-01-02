"""
Financial Calculation Engine - Gmail CAS & Transaction Alert Ingestion Package
"""

from .gmail_service import (
    GmailStatementIngestor,
    GmailRateLimitError,
    extract_email_body,
    extract_password_hint_from_email,
    detect_bank_from_metadata,
    parse_transaction_alert_email,
    evaluate_pan_match,
    pan_matches_masked,
    detect_cas_source_label,
    is_investment_cas_email,
    is_non_statement_attachment,
    DEFAULT_GMAIL_CAS_QUERY,
    DEFAULT_GMAIL_ALERT_QUERY,
)

__all__ = [
    "GmailStatementIngestor",
    "GmailRateLimitError",
    "extract_email_body",
    "extract_password_hint_from_email",
    "detect_bank_from_metadata",
    "parse_transaction_alert_email",
    "evaluate_pan_match",
    "pan_matches_masked",
    "detect_cas_source_label",
    "is_investment_cas_email",
    "is_non_statement_attachment",
    "DEFAULT_GMAIL_CAS_QUERY",
    "DEFAULT_GMAIL_ALERT_QUERY",
]
