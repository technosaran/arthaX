"""
Financial Calculation Engine - Investment Statement Parser Registry & Orchestrator
Handles decryption, format detection, and routing across CAS PDF and Broker CSV adapters.
"""

from typing import List, Optional

from ..bank_ingestion.pdf_decryptor import (
    compute_file_hash,
    open_pdf_document,
    release_pdf_memory,
    PasswordRequiredError,
    PasswordIncorrectError,
    CorruptedPdfError,
    UnsupportedEncryptionError,
)
from .base_adapter import BaseInvestmentAdapter
from .models import (
    CompletenessStatus,
    ImportStatus,
    IngestionStatus,
    InvestmentStatementParseResult,
    ParsingStatus,
    ReconciliationStatus,
    StatementSource,
)


def get_cas_password_format_hint(filename: Optional[str] = None, source_hint: Optional[str] = None) -> str:
    combined = f"{filename or ''} {source_hint or ''}".upper()
    if "NSDL" in combined:
        return "NSDL e-CAS typically uses your 10-character PAN in UPPERCASE (or Client ID + DOB)."
    if "CDSL" in combined:
        return "CDSL e-CAS typically uses your 10-character PAN in UPPERCASE."
    if "CAMS" in combined or "KFIN" in combined or "MFCENTRAL" in combined:
        return "CAMS/KFintech CAS uses the password you chose when requesting the statement (often your PAN in UPPERCASE or lowercase)."
    return "NSDL/CDSL e-CAS typically uses your 10-character PAN in UPPERCASE; CAMS/KFintech CAS uses the custom password set during request."


class InvestmentParserRegistry:
    def __init__(self):
        from .cas_cams_adapter import CamsCasAdapter
        from .cas_depository_adapter import DepositoryCasAdapter
        from .broker_csv_adapter import BrokerCsvAdapter
        from .zerodha_pdf_adapter import ZerodhaPdfAdapter

        self.adapters: List[BaseInvestmentAdapter] = [
            CamsCasAdapter(),
            ZerodhaPdfAdapter(),
            DepositoryCasAdapter(),
            BrokerCsvAdapter(),
        ]

    def register_adapter(self, adapter: BaseInvestmentAdapter) -> None:
        self.adapters.append(adapter)

    def parse_statement(
        self,
        content: bytes,
        filename: str,
        passwords: Optional[List[str]] = None,
        source_hint: Optional[str] = None,
    ) -> InvestmentStatementParseResult:
        file_hash = compute_file_hash(content or b"")
        fn_lower = (filename or "").lower()
        is_pdf = fn_lower.endswith(".pdf") or (content or b"").startswith(b"%PDF")

        text = ""
        if is_pdf:
            try:
                doc, _ = open_pdf_document(content, passwords=passwords, bank_hint=source_hint or "CAS")
            except PasswordRequiredError:
                hint = get_cas_password_format_hint(filename, source_hint)
                return InvestmentStatementParseResult(
                    parsing_success=False,
                    status=IngestionStatus.FAILED,
                    parsing_status=ParsingStatus.FAILED,
                    completeness_status=CompletenessStatus.INCOMPLETE,
                    import_status=ImportStatus.BLOCKED,
                    reconciliation_status=ReconciliationStatus.PENDING_REVIEW,
                    source_type=StatementSource.UNKNOWN,
                    file_name=filename,
                    file_hash=file_hash,
                    error_code="PASSWORD_REQUIRED",
                    errors=[f"Statement is password-protected. {hint}"],
                    detected_source=source_hint or "CAS",
                )
            except PasswordIncorrectError:
                hint = get_cas_password_format_hint(filename, source_hint)
                return InvestmentStatementParseResult(
                    parsing_success=False,
                    status=IngestionStatus.FAILED,
                    parsing_status=ParsingStatus.FAILED,
                    completeness_status=CompletenessStatus.INCOMPLETE,
                    import_status=ImportStatus.BLOCKED,
                    reconciliation_status=ReconciliationStatus.PENDING_REVIEW,
                    source_type=StatementSource.UNKNOWN,
                    file_name=filename,
                    file_hash=file_hash,
                    error_code="PASSWORD_INCORRECT",
                    errors=[f"Decryption failed: supplied passwords did not unlock this PDF. {hint}"],
                    detected_source=source_hint or "CAS",
                )
            except (CorruptedPdfError, UnsupportedEncryptionError) as e:
                return InvestmentStatementParseResult(
                    parsing_success=False,
                    status=IngestionStatus.FAILED,
                    parsing_status=ParsingStatus.FAILED,
                    completeness_status=CompletenessStatus.INCOMPLETE,
                    import_status=ImportStatus.BLOCKED,
                    reconciliation_status=ReconciliationStatus.PENDING_REVIEW,
                    source_type=StatementSource.UNKNOWN,
                    file_name=filename,
                    file_hash=file_hash,
                    error_code=getattr(e, "code", "CORRUPTED_PDF"),
                    errors=[str(e)],
                )

            try:
                pages_text = [page.get_text("text") or "" for page in doc]
                text = "\n".join(pages_text)
            finally:
                doc.close()
                release_pdf_memory()

            if not text.strip():
                return InvestmentStatementParseResult(
                    parsing_success=False,
                    status=IngestionStatus.FAILED,
                    parsing_status=ParsingStatus.FAILED,
                    completeness_status=CompletenessStatus.INCOMPLETE,
                    import_status=ImportStatus.BLOCKED,
                    reconciliation_status=ReconciliationStatus.PENDING_REVIEW,
                    source_type=StatementSource.UNKNOWN,
                    file_name=filename,
                    file_hash=file_hash,
                    error_code="EMPTY_DOCUMENT_TEXT",
                    errors=["PDF contains no extractable text (scanned/image-only PDFs are not supported)."],
                )
        else:
            try:
                text = content.decode("utf-8-sig")
            except UnicodeDecodeError:
                text = content.decode("latin-1", errors="replace")

        for adapter in self.adapters:
            try:
                if adapter.can_parse(text, filename):
                    return adapter.parse_text(text, filename, file_hash, raw_bytes=content)
            except Exception as exc:
                return InvestmentStatementParseResult(
                    parsing_success=False,
                    status=IngestionStatus.FAILED,
                    parsing_status=ParsingStatus.FAILED,
                    completeness_status=CompletenessStatus.INCOMPLETE,
                    import_status=ImportStatus.BLOCKED,
                    reconciliation_status=ReconciliationStatus.PENDING_REVIEW,
                    source_type=StatementSource.UNKNOWN,
                    file_name=filename,
                    file_hash=file_hash,
                    error_code="PARSE_EXCEPTION",
                    errors=[f"{adapter.SOURCE_NAME} parser error: {str(exc)}"],
                    detected_source=adapter.SOURCE_NAME,
                )

        return InvestmentStatementParseResult(
            parsing_success=False,
            status=IngestionStatus.FAILED,
            parsing_status=ParsingStatus.FAILED,
            completeness_status=CompletenessStatus.INCOMPLETE,
            import_status=ImportStatus.BLOCKED,
            reconciliation_status=ReconciliationStatus.PENDING_REVIEW,
            source_type=StatementSource.UNKNOWN,
            file_name=filename,
            file_hash=file_hash,
            error_code="UNSUPPORTED_FORMAT",
            errors=["Could not recognize file as CAMS/KFintech CAS, NSDL/CDSL e-CAS, or supported Broker CSV."],
        )


investment_parser_registry = InvestmentParserRegistry()
