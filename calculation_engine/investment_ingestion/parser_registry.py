"""
Financial Calculation Engine - Investment Statement Parser Registry & Orchestrator
Handles decryption, format detection, and routing across CAS PDF and Broker CSV adapters.
"""

import shutil
from typing import List, Optional

from ..core.text_encoding import decode_csv_bytes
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
        if fn_lower.endswith(".xlsx"):
            try:
                from ..bank_ingestion.xlsx_reader import convert_xlsx_to_csv_bytes
                content, _xlsx_meta = convert_xlsx_to_csv_bytes(content)
                filename = filename[:-5] + ".csv"
                fn_lower = filename.lower()
            except Exception as xlsx_err:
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
                    error_code="XLSX_PARSE_ERROR",
                    errors=[f"Failed to parse Excel (.xlsx) investment statement: {xlsx_err}"],
                )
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
                ocr_available = shutil.which("tesseract") is not None
                err_code = "SCANNED_PDF_OCR_UNAVAILABLE" if not ocr_available else "EMPTY_DOCUMENT_TEXT"
                err_msg = (
                    "PDF appears to be a scanned/image-only document with no embedded text and server-side OCR is unavailable. Please export a digital PDF/CSV."
                    if not ocr_available
                    else "PDF contains no extractable text (scanned/image-only PDFs are not supported)."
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
                    error_code=err_code,
                    errors=[err_msg],
                )
        else:
            decoded_text, _enc_label, decode_meta = decode_csv_bytes(content)
            if decoded_text is None:
                decode_errors = decode_meta.get("decode_errors") or []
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
                    error_code="CSV_ENCODING_ERROR",
                    errors=[
                        f"File '{filename}' could not be cleanly decoded using UTF-8 or Windows-1252 "
                        f"({'; '.join(decode_errors[:2]) or 'invalid byte sequence'})."
                    ],
                )
            text = decoded_text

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
