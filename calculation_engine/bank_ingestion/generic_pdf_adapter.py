"""
Financial Calculation Engine - Universal Generic PDF Bank Statement Adapter
Provides universal fallback parsing for all Indian and international banks in PDF format
(e.g., Bank of Baroda, Punjab National Bank, Canara Bank, Union Bank, Standard Chartered,
IndusInd, Federal Bank, IDFC First Bank, etc.).
Uses fuzzy header detection, line clustering, multi-line narration continuation,
and strict mathematical balance validation.
"""

import re
from decimal import Decimal
from typing import Optional, List, Dict, Any

from .base_adapter import (
    BaseBankAdapter,
    detect_account_type_from_text,
    is_demat_or_broker_document,
    extract_pdf_reported_summary_totals,
    extract_pdf_text_with_ocr_fallback,
    extract_pdf_visual_lines,
    extract_pdf_table_transactions,
    extract_transaction_reference,
)
from .models import StatementParseResult, StatementMetadata, ParsedTransactionItem
from .pdf_decryptor import open_pdf_document, compute_file_hash
from .statement_validator import validate_statement_math
from .sbi_adapter import parse_date, parse_amount, InvalidAmountError
from ..core.validators import today_ist


def detect_bank_name_from_text(text: str) -> str:
    """
    Score statement text using header-first weighting and bank-brand phrases so
    counterparty IFSC/bank names inside NEFT/IMPS/UPI narrations (e.g. 'NEFT CR-HDFC0000123'
    on a Kotak statement) do not hijack the true issuing bank.
    """
    if not text:
        return "BANK"

    lines = [ln.strip().upper() for ln in text.splitlines() if ln.strip()]
    header_block = "\n".join(lines[:15])
    upper = text.upper()

    bank_signals = {
        "SBI": {
            "strong": ("STATE BANK OF INDIA", "ONLINESBI", "SBI YONO", "SBIN0"),
            "medium": ("SBIN", "STATE BANK"),
        },
        "HDFC": {
            "strong": ("HDFC BANK", "HDFCBANK.COM", "HDFC0"),
            "medium": ("HDFC",),
        },
        "ICICI": {
            "strong": ("ICICI BANK", "ICICIBANK.COM", "ICIC0"),
            "medium": ("ICICI",),
        },
        "AXIS": {
            "strong": ("AXIS BANK", "AXISBANK.COM", "UTIB0"),
            "medium": ("UTIB", "AXIS"),
        },
        "KOTAK": {
            "strong": ("KOTAK MAHINDRA BANK", "KOTAK.COM", "KKBK0"),
            "medium": ("KOTAK", "KKBK"),
        },
        "INDIAN_BANK": {
            "strong": ("INDIAN BANK", "INDIANBANK", "ALLAHABAD BANK", "INDOASIS", "IDIB0"),
            "medium": ("INDBANK", "IDIB"),
        },
        "PNB": {
            "strong": ("PUNJAB NATIONAL BANK", "PNBINDIA", "PUNB0"),
            "medium": ("PNB",),
        },
        "BANK_OF_BARODA": {
            "strong": ("BANK OF BARODA", "BOBWORLD", "BARB0"),
            "medium": ("BARB",),
        },
        "CANARA_BANK": {
            "strong": ("CANARA BANK", "CNRB0"),
            "medium": ("CNRB",),
        },
        "UNION_BANK": {
            "strong": ("UNION BANK", "UBIN0"),
            "medium": ("UBIN",),
        },
        "STANDARD_CHARTERED": {
            "strong": ("STANDARD CHARTERED", "SCBL0"),
            "medium": ("SCBL",),
        },
        "INDUSIND": {
            "strong": ("INDUSIND BANK", "INDB0"),
            "medium": ("INDUSIND", "INDB"),
        },
        "IDFC_FIRST": {
            "strong": ("IDFC FIRST", "IDFCBANK", "IDFB0"),
            "medium": ("IDFC",),
        },
        "FEDERAL_BANK": {
            "strong": ("FEDERAL BANK", "FDRL0"),
            "medium": ("FDRL",),
        },
    }

    best_bank = "BANK"
    best_score = 0
    for bank, pats in bank_signals.items():
        score = 0
        for p in pats["strong"]:
            if p in header_block:
                score += 120
            elif p in upper:
                # Counterparty IFSC strings (e.g. HDFC0000123 inside NEFT/IMPS/UPI body) get low weight
                is_ifsc_prefix = p.endswith("0") and len(p) == 5
                score += 15 if is_ifsc_prefix else 50
        for p in pats["medium"]:
            if p in header_block:
                score += 40
            elif p in upper:
                score += 10
        if score > best_score:
            best_score = score
            best_bank = bank

    return best_bank if best_score > 0 else "BANK"


class GenericPdfBankAdapter(BaseBankAdapter):
    BANK_NAME = "GENERIC_PDF"
    PARSER_VERSION = "2.0.0"

    def can_parse(self, content: bytes, filename: str) -> bool:
        fn = filename.lower()
        if not fn.endswith(".pdf"):
            return False
        # Can attempt to parse any PDF file
        return True

    def parse(
        self,
        content: bytes,
        filename: str,
        passwords: Optional[List[str]] = None,
    ) -> StatementParseResult:
        file_hash = compute_file_hash(content)
        doc, _ = open_pdf_document(content, passwords)

        is_ocr = False
        ocr_confidence = 0.0
        ocr_page_confidences: List[Dict[str, Any]] = []
        try:
            try:
                full_text, is_ocr, ocr_confidence = extract_pdf_text_with_ocr_fallback(
                    doc, page_confidences_out=ocr_page_confidences
                )
            except Exception as ocr_err:
                doc.close()
                return self._build_empty_failure(
                    filename=filename,
                    file_hash=file_hash,
                    error_msg=(
                        "Scanned document detected: PDF contains bitmap images with no embedded text layer. "
                        f"OCR extraction notice: {str(ocr_err)}"
                    ),
                    error_code="SCANNED_PDF_OCR_FAILED",
                )

            if len(full_text.strip()) < 30:
                doc.close()
                return self._build_empty_failure(
                    filename=filename,
                    file_hash=file_hash,
                    error_msg="Document contains no readable text or transaction data.",
                    error_code="EMPTY_DOCUMENT_TEXT",
                )

            if is_demat_or_broker_document(full_text, filename):
                doc.close()
                return self._build_empty_failure(
                    filename=filename,
                    file_hash=file_hash,
                    error_msg="Document appears to be a non-bank demat, depository, or broker statement.",
                    error_code="NON_BANK_INVESTMENT_DOCUMENT",
                )

            detected_bank = detect_bank_name_from_text(full_text)
            account_type = detect_account_type_from_text(full_text)

            account_number = None
            m_acc = re.search(
                r"(?i)(?:account\s*number|a/c\s*no\.?|account\s*no)[\s:]*([X*\d][X*\d\s\-]{4,24}\d{3,4})",
                full_text,
            ) or re.search(r"Account[_\s\-]*([X*]+\d{3,4})", filename, re.IGNORECASE)
            if m_acc:
                digits = re.sub(r"\D", "", m_acc.group(1))
                if len(digits) >= 3:
                    account_number = digits

            ifsc_code = None
            m_ifsc = re.search(r"\b([A-Z]{4}0[A-Z0-9]{6})\b", full_text)
            if m_ifsc:
                ifsc_code = m_ifsc.group(1)

            # 1. Try structured PDF table extraction first
            transactions: List[ParsedTransactionItem] = extract_pdf_table_transactions(
                doc, parse_date, parse_amount, InvalidAmountError
            )

            # 2. Fall back to visual-line extraction
            if not transactions:
                lines = extract_pdf_visual_lines(doc)
                date_re = re.compile(
                    r"^\s*(?:\d{1,4}\s+)?(\d{1,2}[/.\-]\d{1,2}[/.\-]\d{2,4}|\d{1,2}[\s/.\-][A-Za-z]{3,9},?[\s/.\-]\d{2,4}|\d{4}-\d{2}-\d{2})(?:\s+(.*))?$"
                )

                current_tx: Optional[Dict[str, Any]] = None

                for idx, line in enumerate(lines):
                    line_str = line.strip()
                    if not line_str:
                        continue

                    m_date = date_re.match(line_str)
                    if m_date:
                        d = parse_date(m_date.group(1))
                        if d:
                            if current_tx:
                                parsed = self._finalize_generic_tx(current_tx)
                                if parsed:
                                    transactions.append(parsed)
                                current_tx = None

                            trailing = (m_date.group(2) or "").strip()
                            current_tx = {
                                "date": d,
                                "raw_idx": idx,
                                "has_leading_date": not bool(trailing),
                                "lines": [trailing] if trailing else [line_str],
                            }
                            continue
                    if current_tx:
                        upper = line_str.upper()
                        if not any(k in upper for k in ["STATEMENT SUMMARY", "PAGE ", "TOTAL", "CLOSING BALANCE", "DISCLAIMER"]):
                            current_tx["lines"].append(line_str)
                        else:
                            parsed = self._finalize_generic_tx(current_tx)
                            if parsed:
                                transactions.append(parsed)
                            current_tx = None

                if current_tx:
                    parsed = self._finalize_generic_tx(current_tx)
                    if parsed:
                        transactions.append(parsed)
        finally:
            if not doc.is_closed:
                doc.close()

        if not transactions:
            return self._build_empty_failure(
                filename, file_hash, f"No statement transactions could be identified in PDF '{filename}'."
            )

        # Opening & closing balance detection (NEVER manufacture from closing - CR + DR)
        explicit_op_bal = None
        m_op = re.search(
            r"(?i)opening\s*balance[\s:]*(?:rs\.?|inr|₹)?\s*(\(?-?[0-9,]+\.[0-9]{2}\)?(?:\s*(?:CR|DR))?)",
            full_text,
        )
        if m_op:
            try:
                raw_op = m_op.group(1).strip()
                is_neg_op = (
                    (raw_op.startswith("(") and raw_op.endswith(")"))
                    or raw_op.upper().endswith("DR")
                )
                cleaned_op = re.sub(r"(?i)[\(\)\s]|(?:CR|DR)$", "", raw_op)
                parsed_op = parse_amount(cleaned_op)
                explicit_op_bal = -abs(parsed_op) if is_neg_op else parsed_op
            except InvalidAmountError:
                pass

        cl_bal = None
        m_cl = re.search(
            r"(?i)closing\s*balance[\s:]*(?:rs\.?|inr|₹)?\s*(\(?-?[0-9,]+\.[0-9]{2}\)?(?:\s*(?:CR|DR))?)",
            full_text,
        )
        if m_cl:
            try:
                raw_cl = m_cl.group(1).strip()
                is_neg_cl = (
                    (raw_cl.startswith("(") and raw_cl.endswith(")"))
                    or raw_cl.upper().endswith("DR")
                )
                cleaned_cl = re.sub(r"(?i)[\(\)\s]|(?:CR|DR)$", "", raw_cl)
                parsed_cl = parse_amount(cleaned_cl)
                cl_bal = -abs(parsed_cl) if is_neg_cl else parsed_cl
            except InvalidAmountError:
                pass

        raw_meta: Dict[str, Any] = {}
        if ocr_page_confidences:
            raw_meta["ocr_page_confidences"] = ocr_page_confidences
        if is_ocr:
            raw_meta["is_ocr"] = True
            raw_meta["ocr_applied"] = True
            raw_meta["ocr_confidence"] = ocr_confidence

        rep_credits, rep_debits = extract_pdf_reported_summary_totals(full_text)

        return self.finalize_statement_parse(
            filename=filename,
            file_hash=file_hash,
            bank_name=detected_bank,
            account_number_masked=f"******{account_number[-4:]}" if account_number else None,
            account_type=account_type,
            transactions=transactions,
            explicit_opening_balance=explicit_op_bal,
            explicit_closing_balance=cl_bal,
            reported_total_credits=rep_credits,
            reported_total_debits=rep_debits,
            ifsc_code=ifsc_code,
            raw_metadata=raw_meta,
        )

    def _finalize_generic_tx(self, tx_dict: Dict[str, Any]) -> Optional[ParsedTransactionItem]:
        combined = " ".join(tx_dict["lines"]).strip()
        tokens = combined.split()
        if len(tokens) < 2:
            return None

        amt_candidates, inline_dir = self.extract_trailing_pdf_amounts_and_dir(tokens)
        if not amt_candidates:
            return None

        bal = amt_candidates[0] if len(amt_candidates) >= 2 else None
        amt = amt_candidates[1] if len(amt_candidates) >= 2 else amt_candidates[0]

        body_input = tokens[1:] if tx_dict.get("has_leading_date") else tokens
        clean_narration = " ".join(self._strip_trailing_amount_tokens(body_input)).strip() or " ".join(body_input).strip()
        body_upper = clean_narration.upper()
        dir_ambiguous = False
        dir_confidence = 1.0
        dir_reason = "EXPLICIT"
        has_credit_cue = any(k in body_upper for k in ("DEPOSIT", "CREDITED", "SALARY", "DIVIDEND", "INTEREST", "REFUND"))
        has_debit_cue = any(k in body_upper for k in ("WITHDRAWAL", "DEBITED"))
        if inline_dir:
            direction = inline_dir
            dir_reason = "INLINE_CR_DR"
        elif re.search(r"\bCR\b", body_upper) and not re.search(r"\bDR\b", body_upper):
            direction = "CREDIT"
            dir_reason = "EXPLICIT_CR_MARKER"
        elif re.search(r"\bDR\b", body_upper):
            direction = "DEBIT"
            dir_reason = "EXPLICIT_DR_MARKER"
        elif has_debit_cue and has_credit_cue:
            direction = "DEBIT"
            dir_confidence = 0.50
            dir_reason = "CONFLICTING_DEBIT_CREDIT_CUES"
            dir_ambiguous = True
        elif has_debit_cue:
            direction = "DEBIT"
            dir_confidence = 0.85
            dir_reason = "NARRATION_DEBIT_CUE"
        elif has_credit_cue:
            direction = "CREDIT"
            dir_confidence = 0.85
            dir_reason = "NARRATION_CREDIT_CUE"
        else:
            direction = "DEBIT"
            dir_confidence = 0.0
            dir_reason = "AMBIGUOUS_VISUAL_LINE"
            dir_ambiguous = True

        ref_no = extract_transaction_reference(combined)

        return ParsedTransactionItem(
            transaction_date=tx_dict["date"],
            value_date=tx_dict["date"],
            amount=abs(amt),
            direction=direction,
            original_narration=combined,
            normalized_narration=clean_narration,
            transaction_reference=ref_no,
            balance_after_transaction=bal,
            raw_row_index=tx_dict["raw_idx"],
            direction_confidence=dir_confidence,
            direction_reason=dir_reason,
            requires_review=dir_ambiguous,
            raw_metadata={
                "raw_row_index": tx_dict["raw_idx"],
                "raw_line": combined,
                **({"direction_ambiguous": True} if dir_ambiguous else {}),
            },
        )

    def _build_empty_failure(
        self,
        filename: str,
        file_hash: str,
        error_msg: str,
        error_code: Optional[str] = None,
    ) -> StatementParseResult:
        empty_meta = StatementMetadata(
            bank_name=self.BANK_NAME,
            statement_period_start=today_ist(),
            statement_period_end=today_ist(),
            opening_balance=Decimal("0.00"),
            closing_balance=Decimal("0.00"),
        )
        empty_val = validate_statement_math(empty_meta, [])
        empty_val.is_valid = False
        err_list = [error_code, error_msg] if error_code else [error_msg]
        empty_val.errors.extend(err_list)
        return StatementParseResult(
            success=False,
            bank_name=self.BANK_NAME,
            metadata=empty_meta,
            transactions=[],
            validation=empty_val,
            parser_version=self.PARSER_VERSION,
            file_hash=file_hash,
            file_name=filename,
            errors=err_list,
        )
