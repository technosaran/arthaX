"""
Financial Calculation Engine - Bank Parser Registry & Orchestrator
Coordinates bank adapter detection, password decryption, parsing, and balance validation.
Supports SBI, HDFC, ICICI, Axis, Kotak, Indian Bank, and universal PDF & CSV fallbacks.
"""

from typing import List, Optional
import shutil
from .base_adapter import BaseBankAdapter
from .sbi_adapter import SbiBankAdapter
from .hdfc_adapter import HdfcBankAdapter
from .icici_adapter import IciciBankAdapter
from .axis_adapter import AxisBankAdapter
from .kotak_adapter import KotakBankAdapter
from .indian_bank_adapter import IndianBankAdapter
from .generic_pdf_adapter import GenericPdfBankAdapter, detect_bank_name_from_text
from .generic_csv_adapter import GenericCsvBankAdapter
from .credit_card_adapter import CreditCardStatementAdapter
from .xlsx_reader import convert_xlsx_to_csv_bytes
from .models import StatementParseResult
from .pdf_decryptor import (
    compute_file_hash,
    open_pdf_document,
    prioritize_passwords_by_hint,
    release_pdf_memory,
    PasswordRequiredError,
    PasswordIncorrectError,
    CorruptedPdfError,
    UnsupportedEncryptionError,
)


class StatementParserRegistry:
    def __init__(self):
        # Ordered by specificity: dedicated bank adapters first, generic fallbacks last
        self.adapters: List[BaseBankAdapter] = [
            CreditCardStatementAdapter(),
            SbiBankAdapter(),
            HdfcBankAdapter(),
            IciciBankAdapter(),
            AxisBankAdapter(),
            KotakBankAdapter(),
            IndianBankAdapter(),
            GenericPdfBankAdapter(),
            GenericCsvBankAdapter(),
        ]

    def register_adapter(self, adapter: BaseBankAdapter):
        self.adapters.insert(0, adapter)

    def parse_statement(
        self,
        content: bytes,
        filename: str,
        passwords: Optional[List[str]] = None,
        bank_hint: Optional[str] = None,
        metadata: Optional[dict] = None,
        password_hints: Optional[dict] = None,
        **kwargs,
    ) -> StatementParseResult:
        """Parses a bank statement and reclaims MuPDF C-store memory when finished."""
        is_pdf = (filename or "").lower().endswith(".pdf") or (content or b"").startswith(b"%PDF")
        try:
            return self._parse_statement_impl(
                content=content,
                filename=filename,
                passwords=passwords,
                bank_hint=bank_hint,
                metadata=metadata,
                password_hints=password_hints,
                **kwargs,
            )
        finally:
            if is_pdf:
                release_pdf_memory()

    def _parse_statement_impl(
        self,
        content: bytes,
        filename: str,
        passwords: Optional[List[str]] = None,
        bank_hint: Optional[str] = None,
        metadata: Optional[dict] = None,
        password_hints: Optional[dict] = None,
        **kwargs,
    ) -> StatementParseResult:
        """
        Detects appropriate adapter and executes full parse with validation.
        Preserves and surfaces explicit security and decryption errors (e.g. PASSWORD_REQUIRED,
        PASSWORD_INCORRECT, CORRUPTED_PDF) without masking them as generic format failures.
        Uses bank_hint from email metadata and inspects decrypted PDF content headers
        to reliably route statements to dedicated bank adapters even when filenames are generic.
        Prioritizes decryption passwords if password_hints are provided from the email.
        """
        file_hash = compute_file_hash(content)
        fn_lower = filename.lower()
        is_xlsx = fn_lower.endswith(".xlsx")
        if is_xlsx:
            try:
                csv_bytes, xlsx_meta = convert_xlsx_to_csv_bytes(content)
                content = csv_bytes
                filename = filename[:-5] + ".csv"
                fn_lower = filename.lower()
                if metadata is None:
                    metadata = {}
                metadata = {**metadata, "xlsx_converted": True, **xlsx_meta}
            except Exception as xlsx_err:
                return GenericCsvBankAdapter()._build_empty_failure(
                    filename,
                    file_hash,
                    f"XLSX conversion failed: {xlsx_err}",
                    error_code="XLSX_PARSE_ERROR",
                )
        is_pdf = fn_lower.endswith(".pdf") or content.startswith(b"%PDF")
        best_candidate: Optional[StatementParseResult] = None
        diagnostic_failure: Optional[StatementParseResult] = None

        def _get_failure_adapter(hint: Optional[str]) -> BaseBankAdapter:
            if hint:
                norm = hint.strip().upper()
                for a in self.adapters:
                    a_name = getattr(a, "BANK_NAME", "").upper()
                    if a_name == norm or a_name in norm or norm in a_name:
                        return a
            if fn_lower.endswith(".csv"):
                return GenericCsvBankAdapter()
            return GenericPdfBankAdapter()

        def _build_failure(
            error_msg: str,
            error_code: Optional[str] = None,
            hint_override: Optional[str] = None,
            extra_raw: Optional[dict] = None,
        ) -> StatementParseResult:
            active_hint = hint_override or bank_hint
            adapter = _get_failure_adapter(active_hint)
            res = adapter._build_empty_failure(
                filename,
                file_hash,
                error_msg,
                error_code=error_code,
            )
            if active_hint and active_hint not in ("GENERIC", "BANK", "GENERIC_PDF", "GENERIC_CSV"):
                res.bank_name = active_hint
                if res.metadata:
                    res.metadata.bank_name = active_hint
            if extra_raw:
                res.raw_metadata.update(extra_raw)
            return _enrich_result(res)

        if password_hints and passwords:
            passwords = prioritize_passwords_by_hint(passwords, password_hints)

        effective_passwords = passwords
        tried_adapters = set()
        pdf_inspected = False
        pdf_minimal_embedded_text = False
        detected_pdf_bank: Optional[str] = None

        def _enrich_result(res: StatementParseResult) -> StatementParseResult:
            if metadata:
                res.raw_metadata["email_metadata"] = metadata
            if password_hints:
                res.raw_metadata["password_hints"] = password_hints
            return res

        def _score_candidate(cand: StatementParseResult) -> tuple:
            """
            Multi-factor candidate quality scorer prioritizing:
            1. Mathematical reconciliation (is_valid & import_eligible, lowest discrepancy)
            2. Bank-specific format & adapter alignment
            3. Transaction completeness & direction confidence
            4. Date coverage & period consistency
            5. Duplicate-row penalty (rejects inflated noisy parses)
            6. OCR confidence (when scanned)
            7. Transaction count ONLY as a final tie-breaker
            """
            txs = cand.transactions or []
            tx_count = len(txs)
            val = cand.validation
            is_reconciled = bool(cand.success and cand.import_eligible and val and val.is_valid)
            discrepancy = float(val.discrepancy_amount) if val else 999999.0
            ambiguous_rows = int(val.ambiguous_rows_count) if val else 0

            reconciliation_score = 1000.0 if is_reconciled else max(-500.0, -min(500.0, discrepancy) - (ambiguous_rows * 50.0))

            active_bank_target = (detected_pdf_bank if detected_pdf_bank and detected_pdf_bank != "BANK" else None) or bank_hint
            cand_bank = (cand.bank_name or "").upper()
            bank_match_score = 0.0
            if active_bank_target and cand_bank == active_bank_target.upper():
                bank_match_score += 80.0
            if cand_bank not in ("GENERIC_PDF", "GENERIC_CSV", "BANK", ""):
                bank_match_score += 20.0

            if tx_count > 0:
                avg_dir_conf = sum(float(getattr(t, "direction_confidence", 1.0)) for t in txs) / tx_count
                non_empty_narr = sum(1 for t in txs if (t.normalized_narration or t.original_narration or "").strip()) / tx_count
                with_bal_or_ref = sum(1 for t in txs if t.balance_after_transaction is not None or t.transaction_reference) / tx_count
                completeness_score = (avg_dir_conf * 100.0) + (non_empty_narr * 30.0) + (with_bal_or_ref * 20.0)

                seen_fps = set()
                dup_count = 0
                in_period = 0
                p_start = cand.metadata.statement_period_start if cand.metadata else None
                p_end = cand.metadata.statement_period_end if cand.metadata else None
                for t in txs:
                    fp = (
                        t.transaction_date.isoformat(),
                        str(t.amount),
                        t.direction,
                        (t.transaction_reference or t.normalized_narration or "").strip().upper(),
                    )
                    if fp in seen_fps:
                        dup_count += 1
                    else:
                        seen_fps.add(fp)
                    if p_start and p_end and p_start <= t.transaction_date <= p_end:
                        in_period += 1

                date_coverage_score = 25.0 * (in_period / tx_count)
                duplicate_penalty = dup_count * 40.0
            else:
                completeness_score = 0.0
                date_coverage_score = 0.0
                duplicate_penalty = 0.0

            ocr_conf = float(cand.raw_metadata.get("ocr_confidence") or 0.0)
            is_ocr_cand = bool(cand.raw_metadata.get("ocr_applied") or cand.raw_metadata.get("is_ocr"))
            ocr_score = ocr_conf * 30.0 if is_ocr_cand else 10.0

            total_score = (
                reconciliation_score
                + bank_match_score
                + completeness_score
                + date_coverage_score
                + ocr_score
                - duplicate_penalty
                + min(tx_count, 500) * 0.05
            )
            cand.raw_metadata["candidate_score"] = round(total_score, 4)
            cand.raw_metadata["candidate_score_breakdown"] = {
                "reconciliation": round(reconciliation_score, 2),
                "bank_match": round(bank_match_score, 2),
                "completeness": round(completeness_score, 2),
                "date_coverage": round(date_coverage_score, 2),
                "duplicate_penalty": round(duplicate_penalty, 2),
                "ocr_score": round(ocr_score, 2),
                "tx_count": tx_count,
            }
            return (1 if is_reconciled else 0, total_score, -discrepancy, tx_count)

        def _update_best_candidate(cand: Optional[StatementParseResult]):
            nonlocal best_candidate, diagnostic_failure
            if cand and cand.transactions:
                if best_candidate is None or _score_candidate(cand) > _score_candidate(best_candidate):
                    best_candidate = cand
            elif cand and cand.errors and diagnostic_failure is None:
                for err in cand.errors:
                    if err in (
                        "SCANNED_PDF_OCR_FAILED",
                        "EMPTY_DOCUMENT_TEXT",
                        "NON_FINANCIAL_DOCUMENT",
                        "NON_BANK_INVESTMENT_DOCUMENT",
                    ):
                        diagnostic_failure = cand
                        break

        # 1. If PDF, check if we can inspect decrypted text for high-confidence bank identification
        if is_pdf:
            try:
                doc, matched_pw = open_pdf_document(content, effective_passwords, bank_hint=bank_hint)
                pdf_inspected = True
                if matched_pw:
                    effective_passwords = [matched_pw] + [p for p in (effective_passwords or []) if p != matched_pw]
                try:
                    text_sample = ""
                    for i in range(min(2, doc.page_count)):
                        text_sample += doc[i].get_text() + "\n"
                    if doc.page_count > 0 and len(text_sample.strip()) < 30:
                        pdf_minimal_embedded_text = True
                finally:
                    doc.close()

                from .base_adapter import is_demat_or_broker_document
                if is_demat_or_broker_document(text_sample, filename):
                    return _build_failure(
                        "Document appears to be a non-bank demat, depository, or broker statement.",
                        error_code="NON_BANK_INVESTMENT_DOCUMENT",
                    )

                detected_bank = detect_bank_name_from_text(text_sample)
                detected_pdf_bank = detected_bank
                candidate_bank = detected_bank if detected_bank != "BANK" else bank_hint

                if candidate_bank:
                    target_adapter = next(
                        (a for a in self.adapters if getattr(a, "BANK_NAME", "") == candidate_bank),
                        None
                    )
                    if target_adapter:
                        tried_adapters.add(id(target_adapter))
                        try:
                            result = target_adapter.parse(content, filename, effective_passwords)
                            if result.success:
                                return _enrich_result(result)
                            _update_best_candidate(result)
                        except Exception:
                            pass
            except (PasswordRequiredError, PasswordIncorrectError, CorruptedPdfError, UnsupportedEncryptionError) as pe:
                pe_bank = getattr(pe, "bank_name", None) or bank_hint
                return _build_failure(str(pe), error_code=pe.code, hint_override=pe_bank)
            except Exception:
                pass

        # 2. If bank_hint provided (e.g. from email sender/subject) and not yet tried
        if bank_hint:
            hint_adapter = next(
                (a for a in self.adapters if getattr(a, "BANK_NAME", "") == bank_hint),
                None
            )
            if hint_adapter and id(hint_adapter) not in tried_adapters:
                tried_adapters.add(id(hint_adapter))
                try:
                    result = hint_adapter.parse(content, filename, effective_passwords)
                    if result.success:
                        return _enrich_result(result)
                    _update_best_candidate(result)
                except Exception:
                    pass

        # 3. Standard fallback iteration through registered adapters (skipping already-tried adapters & redundant PDF re-opens)
        last_error = None
        for adapter in self.adapters:
            if id(adapter) in tried_adapters:
                continue
            adapter_bank = getattr(adapter, "BANK_NAME", "")
            # When PDF text was already inspected and positively identified a specific bank or generic PDF,
            # skip irrelevant dedicated bank adapters so they don't re-open the PDF via can_parse().
            if (
                pdf_inspected
                and adapter_bank not in ("GENERIC_PDF", "GENERIC_CSV", "CREDIT_CARD")
                and detected_pdf_bank
                and detected_pdf_bank != "BANK"
                and adapter_bank != detected_pdf_bank
            ):
                continue
            if adapter_bank == "GENERIC_CSV" and is_pdf and not fn_lower.endswith(".csv"):
                continue

            if adapter.can_parse(content, filename):
                tried_adapters.add(id(adapter))
                try:
                    result = adapter.parse(content, filename, effective_passwords)
                    if result.success:
                        return _enrich_result(result)
                    _update_best_candidate(result)
                    if result.errors:
                        for err in result.errors:
                            if err in ("PASSWORD_REQUIRED", "PASSWORD_INCORRECT", "CORRUPTED_PDF", "UNSUPPORTED_ENCRYPTION"):
                                return _enrich_result(result)
                except (PasswordRequiredError, PasswordIncorrectError, CorruptedPdfError, UnsupportedEncryptionError) as pe:
                    pe_bank = getattr(pe, "bank_name", None) or bank_hint or adapter_bank
                    return _build_failure(str(pe), error_code=pe.code, hint_override=pe_bank)
                except Exception as e:
                    last_error = str(e)
                    continue

        # 4. If specific adapter didn't succeed, try generic fallbacks if not already tried
        if fn_lower.endswith(".csv"):
            if not any(getattr(a, "BANK_NAME", "") == "GENERIC_CSV" and id(a) in tried_adapters for a in self.adapters):
                try:
                    generic_csv = GenericCsvBankAdapter()
                    result = generic_csv.parse(content, filename, effective_passwords)
                    if result.success:
                        return _enrich_result(result)
                    _update_best_candidate(result)
                except Exception as e:
                    last_error = str(e)
        elif is_pdf:
            if not any(getattr(a, "BANK_NAME", "") == "GENERIC_PDF" and id(a) in tried_adapters for a in self.adapters):
                try:
                    generic_pdf = GenericPdfBankAdapter()
                    result = generic_pdf.parse(content, filename, effective_passwords)
                    if result.success:
                        return _enrich_result(result)
                    _update_best_candidate(result)
                except Exception as e:
                    last_error = str(e)

        # 5. Return best candidate immediately if it passed mathematical reconciliation cleanly
        if best_candidate is not None:
            if not best_candidate.errors and best_candidate.validation and best_candidate.validation.errors:
                best_candidate.errors = list(best_candidate.validation.errors)
            is_valid_candidate = bool(
                best_candidate.success
                and best_candidate.import_eligible
                and best_candidate.validation
                and best_candidate.validation.is_valid
            )
            if is_valid_candidate:
                return _enrich_result(best_candidate)

        # 5b. Optional Gemini Multimodal Vision fallback for scanned/unseen/discrepant PDFs (gated by validate_statement_math)
        is_non_financial_diag = bool(
            diagnostic_failure is not None
            and "NON_FINANCIAL_DOCUMENT" in (diagnostic_failure.errors or [])
        )
        if is_pdf and not is_non_financial_diag:
            try:
                from .gemini_pdf_fallback import try_gemini_pdf_fallback
                vision_res = try_gemini_pdf_fallback(
                    content=content,
                    filename=filename,
                    file_hash=file_hash,
                    passwords=effective_passwords,
                    bank_hint=bank_hint,
                )
                if vision_res is not None and vision_res.transactions:
                    if vision_res.success or best_candidate is None:
                        return _enrich_result(vision_res)
            except Exception:
                pass

        if best_candidate is not None:
            return _enrich_result(best_candidate)

        if diagnostic_failure is not None:
            ocr_available = shutil.which("tesseract") is not None
            if (
                not ocr_available
                and "SCANNED_PDF_OCR_FAILED" in (diagnostic_failure.errors or [])
                and "SCANNED_PDF_OCR_UNAVAILABLE" not in (diagnostic_failure.errors or [])
            ):
                diagnostic_failure.errors = ["SCANNED_PDF_OCR_UNAVAILABLE", *diagnostic_failure.errors]
                if diagnostic_failure.validation:
                    diagnostic_failure.validation.errors = list(diagnostic_failure.errors)
                diagnostic_failure.raw_metadata["ocr_available"] = False
                diagnostic_failure.raw_metadata["scanned_pdf_detected"] = True
            return _enrich_result(diagnostic_failure)

        if is_pdf and pdf_minimal_embedded_text:
            ocr_available = shutil.which("tesseract") is not None
            if not ocr_available:
                return _build_failure(
                    f"Statement '{filename}' appears to be a scanned/image-only PDF with no extractable text, "
                    "and server-side OCR (Tesseract) is unavailable in this environment (AI Vision fallback also did not yield verified transactions). "
                    "Please upload a digital/text PDF or CSV exported from your bank portal.",
                    error_code="SCANNED_PDF_OCR_UNAVAILABLE",
                    extra_raw={"ocr_available": False, "scanned_pdf_detected": True},
                )
            return _build_failure(
                f"Statement '{filename}' appears to be a scanned/image-only PDF and OCR extraction could not verify transactions.",
                error_code="SCANNED_PDF_UNREADABLE",
                extra_raw={"ocr_available": True, "scanned_pdf_detected": True},
            )

        # Standard failure response for unsupported or unparseable format
        err_msg = f"Unsupported or unparseable bank statement format for '{filename}'."
        if last_error:
            err_msg += f" Last error: {last_error}"

        return _build_failure(err_msg, error_code="UNSUPPORTED_FORMAT")


# Global Singleton Registry
parser_registry = StatementParserRegistry()
