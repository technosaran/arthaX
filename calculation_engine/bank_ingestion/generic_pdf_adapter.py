"""
Financial Calculation Engine - Universal Generic PDF Bank Statement Adapter
Provides universal fallback parsing for all Indian and international banks in PDF format
(e.g., Bank of Baroda, Punjab National Bank, Canara Bank, Union Bank, Standard Chartered,
IndusInd, Federal Bank, IDFC First Bank, etc.).
Uses fuzzy header detection, line clustering, multi-line narration continuation,
and strict mathematical balance validation.
"""

import re
from datetime import date
from decimal import Decimal
from typing import Optional, List, Dict, Any

from .base_adapter import (
    BaseBankAdapter,
    detect_account_type_from_text,
    extract_pdf_visual_lines,
    extract_pdf_table_transactions,
    resolve_transaction_directions_and_balances,
)
from .models import StatementParseResult, StatementMetadata, ParsedTransactionItem
from .pdf_decryptor import open_pdf_document, compute_file_hash
from .statement_validator import validate_statement_math
from .sbi_adapter import parse_date, parse_amount, InvalidAmountError


def detect_bank_name_from_text(text: str) -> str:
    upper = text.upper()
    if "STATE BANK OF INDIA" in upper or "SBIN" in upper:
        return "SBI"
    if "HDFC" in upper:
        return "HDFC"
    if "ICICI" in upper:
        return "ICICI"
    if "AXIS" in upper or "UTIB" in upper:
        return "AXIS"
    if "KOTAK" in upper or "KKBK" in upper:
        return "KOTAK"
    if (
        "INDIAN BANK" in upper
        or "INDIANBANK" in upper
        or "INDBANK" in upper
        or "ALLAHABAD BANK" in upper
        or "INDOASIS" in upper
        or "IDIB" in upper
    ):
        return "INDIAN_BANK"
    if "PUNJAB NATIONAL BANK" in upper or "PNB" in upper:
        return "PNB"
    if "BANK OF BARODA" in upper or "BARB" in upper:
        return "BANK_OF_BARODA"
    if "CANARA BANK" in upper or "CNRB" in upper:
        return "CANARA_BANK"
    if "UNION BANK" in upper or "UBIN" in upper:
        return "UNION_BANK"
    if "STANDARD CHARTERED" in upper or "SCBL" in upper:
        return "STANDARD_CHARTERED"
    if "INDUSIND" in upper or "INDB" in upper:
        return "INDUSIND"
    if "IDFC" in upper:
        return "IDFC_FIRST"
    if "FEDERAL BANK" in upper:
        return "FEDERAL_BANK"
    return "BANK"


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
        try:
            full_text = ""
            for i in range(doc.page_count):
                full_text += doc[i].get_text() + "\n"

            # Check if document appears to be a scanned bitmap PDF with no text layer
            if len(full_text.strip()) < 30 and doc.page_count > 0:
                ocr_text = ""
                try:
                    for i in range(doc.page_count):
                        tp = doc[i].get_textpage_ocr(language="eng")
                        ocr_text += doc[i].get_text(textpage=tp) + "\n"
                    if len(ocr_text.strip()) > 30:
                        full_text = ocr_text
                        is_ocr = True
                        ocr_confidence = min(0.85, 0.5 + (len(ocr_text.splitlines()) * 0.02))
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
                return self._build_empty_failure(
                    filename=filename,
                    file_hash=file_hash,
                    error_msg="Document contains no readable text or transaction data.",
                    error_code="EMPTY_DOCUMENT_TEXT",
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

        # Opening balance detection (NEVER manufacture from closing - CR + DR)
        explicit_op_bal = None
        m_op = re.search(r"(?i)opening\s*balance[\s:]*(?:rs\.?|inr|₹)?\s*([0-9,]+\.[0-9]{2})", full_text)
        if m_op:
            try:
                explicit_op_bal = parse_amount(m_op.group(1))
            except InvalidAmountError:
                pass

        # Resolve directions using running balances first, and detect ambiguous/broken rows
        transactions, ambiguous_rows, chain_breaks, is_chain_complete = resolve_transaction_directions_and_balances(
            transactions, explicit_opening_balance=explicit_op_bal
        )

        first_d = transactions[0].transaction_date
        last_d = transactions[-1].transaction_date
        p_start = min(first_d, last_d)
        p_end = max(first_d, last_d)

        # Closing balance detection
        cl_bal = None
        m_cl = re.search(r"(?i)closing\s*balance[\s:]*(?:rs\.?|inr|₹)?\s*([0-9,]+\.[0-9]{2})", full_text)
        if m_cl:
            try:
                cl_bal = parse_amount(m_cl.group(1))
            except InvalidAmountError:
                pass

        if cl_bal is None:
            cl_bal = transactions[-1].balance_after_transaction or Decimal("0.00")

        opening_balance_source = "EXPLICIT"
        if explicit_op_bal is not None:
            op_bal = explicit_op_bal
        elif (
            is_chain_complete
            and len(transactions) >= 2
            and transactions[0].balance_after_transaction is not None
        ):
            first_bal = transactions[0].balance_after_transaction
            if transactions[0].direction == "CREDIT":
                op_bal = first_bal - transactions[0].amount
            else:
                op_bal = first_bal + transactions[0].amount
            opening_balance_source = "RUNNING_BALANCE_CHAIN"
        else:
            op_bal = Decimal("0.00")
            opening_balance_source = "UNVERIFIED"

        metadata = StatementMetadata(
            bank_name=detected_bank,
            account_type=account_type,
            account_number_masked=f"******{account_number[-4:]}" if account_number else None,
            statement_period_start=p_start,
            statement_period_end=p_end,
            opening_balance=op_bal,
            closing_balance=cl_bal,
            ifsc_code=ifsc_code,
        )

        validation = validate_statement_math(metadata, transactions)
        validation.opening_balance_source = opening_balance_source
        validation.ambiguous_rows_count = len(ambiguous_rows)

        if chain_breaks:
            validation.warnings.extend([f"Running-balance break: {b}" for b in chain_breaks[:5]])

        if ambiguous_rows:
            validation.is_valid = False
            validation.errors.append(
                f"AMBIGUOUS_TRANSACTION_DIRECTION: {len(ambiguous_rows)} row(s) lack clear DEBIT/CREDIT evidence and require manual review."
            )

        if opening_balance_source == "UNVERIFIED":
            validation.is_valid = False
            validation.errors.append(
                "OPENING_BALANCE_MISSING: Statement lacks an explicit opening balance and complete running-balance chain; manual review required."
            )
        elif opening_balance_source == "RUNNING_BALANCE_CHAIN":
            validation.warnings.append(
                "Opening balance was not printed explicitly; inferred from verified running-balance chain."
            )

        if not validation.is_valid:
            validation.reconciliation_tier = "REVIEW_REQUIRED" if (ambiguous_rows or opening_balance_source == "UNVERIFIED") else "DISCREPANCY"
            parse_status = "REVIEW_REQUIRED"
        elif opening_balance_source == "EXPLICIT" and not chain_breaks:
            validation.reconciliation_tier = "RECONCILED"
            parse_status = "RECONCILED"
        else:
            validation.reconciliation_tier = "VALIDATED_CHAIN"
            parse_status = "VALIDATED"

        raw_meta: Dict[str, Any] = {}
        if is_ocr:
            raw_meta["ocr_applied"] = True
            raw_meta["ocr_confidence"] = ocr_confidence
        if ambiguous_rows:
            raw_meta["ambiguous_rows"] = ambiguous_rows

        return StatementParseResult(
            success=validation.is_valid,
            status=parse_status,
            bank_name=detected_bank,
            metadata=metadata,
            transactions=transactions,
            validation=validation,
            parser_version=self.PARSER_VERSION,
            file_hash=file_hash,
            file_name=filename,
            errors=list(validation.errors),
            raw_metadata=raw_meta,
        )

    def _finalize_generic_tx(self, tx_dict: Dict[str, Any]) -> Optional[ParsedTransactionItem]:
        combined = " ".join(tx_dict["lines"]).strip()
        tokens = combined.split()
        if len(tokens) < 3:
            return None

        amt_candidates = []
        inline_dir = None
        for t in reversed(tokens):
            t_up = t.upper()
            if t_up in ("CR", "CR.", "(CR)", "(CR.)", "DR", "DR.", "(DR)", "(DR.)"):
                inline_dir = "CREDIT" if "CR" in t_up else "DEBIT"
                continue
            if t_up in ("INR", "RS", "RS.", "₹"):
                continue
            stripped = t.replace(",", "").replace("₹", "").strip()
            stripped = re.sub(r"(?i)^(?:₹|RS\.?|INR)\s*", "", stripped)
            stripped = re.sub(r"(?i)(?:CR\.?|DR\.?|\(CR\.?\)|\(DR\.?\)|₹|RS\.?|INR)$", "", stripped).strip("()")
            if re.match(r"^[+-]?\d+(?:\.\d{1,2})?$", stripped) and ("." in t or not amt_candidates):
                if re.search(r"(?i)CR\.?\)?$", t_up):
                    inline_dir = inline_dir or "CREDIT"
                elif re.search(r"(?i)DR\.?\)?$", t_up):
                    inline_dir = inline_dir or "DEBIT"
                try:
                    amt_candidates.append(parse_amount(stripped))
                except InvalidAmountError:
                    break
            elif amt_candidates:
                break

        if not amt_candidates:
            return None

        bal = amt_candidates[0] if len(amt_candidates) >= 2 else None
        amt = amt_candidates[1] if len(amt_candidates) >= 2 else amt_candidates[0]

        upper_c = combined.upper()
        dir_ambiguous = False
        dir_confidence = 1.0
        dir_reason = "EXPLICIT"
        if inline_dir:
            direction = inline_dir
            dir_reason = "INLINE_CR_DR"
        elif re.search(r"\bCR\b", upper_c) and not re.search(r"\bDR\b", upper_c):
            direction = "CREDIT"
            dir_reason = "EXPLICIT_CR_MARKER"
        elif re.search(r"\bDR\b", upper_c):
            direction = "DEBIT"
            dir_reason = "EXPLICIT_DR_MARKER"
        elif "DEPOSIT" in upper_c or "CREDITED" in upper_c:
            direction = "CREDIT"
            dir_confidence = 0.85
            dir_reason = "NARRATION_CREDIT_CUE"
        elif "WITHDRAWAL" in upper_c or "DEBITED" in upper_c:
            direction = "DEBIT"
            dir_confidence = 0.85
            dir_reason = "NARRATION_DEBIT_CUE"
        else:
            direction = "DEBIT"
            dir_confidence = 0.0
            dir_reason = "AMBIGUOUS_VISUAL_LINE"
            dir_ambiguous = True

        ref_no = None
        m_ref = re.search(r"\b(\d{12})\b", combined) or re.search(r"(UPI/\d+|NEFT[A-Z0-9]+|IMPS/\d+)", combined)
        if m_ref:
            ref_no = m_ref.group(1)

        clean_narration = " ".join([t for t in tokens[1:] if not re.match(r"^[\d,.]+$", t)])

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
            raw_metadata={"direction_ambiguous": dir_ambiguous} if dir_ambiguous else {},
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
            statement_period_start=date.today(),
            statement_period_end=date.today(),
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
