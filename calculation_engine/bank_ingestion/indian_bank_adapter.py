"""
Financial Calculation Engine - Indian Bank Adapter
Parses Indian Bank statements in PDF and CSV format.
Supports standard Indian Bank layout:
Date | Particulars | Cheque No | Withdrawals(Dr) | Deposits(Cr) | Balance
"""

import re
import csv
from datetime import date
from decimal import Decimal
from typing import Optional, List, Dict, Any
import pymupdf

from .base_adapter import (
    BaseBankAdapter,
    MAX_CSV_ROWS,
    detect_account_type_from_text,
    is_demat_or_broker_document,
    is_non_financial_document,
    extract_pdf_reported_summary_totals,
    extract_pdf_text_with_ocr_fallback,
    extract_pdf_visual_lines,
    extract_pdf_table_transactions,
    extract_transaction_reference,
    is_malformed_date_token,
    parse_strict_pdf_money_token,
    sanitize_csv_cell,
)
from .models import StatementParseResult, StatementMetadata, ParsedTransactionItem
from .pdf_decryptor import open_pdf_document, compute_file_hash
from .statement_validator import validate_statement_math
from .sbi_adapter import parse_date, parse_amount, InvalidAmountError
from ..core.validators import today_ist


_ACCOUNT_MASKED_RE = re.compile(
    r"(?:Account|A/?c|SB\s*A/?c)\s*(?:No\.?|Number)?\s*[:\-]?\s*([X*\d][X*\d\s\-]{4,24}\d{3,4})",
    re.IGNORECASE,
)
_DATE_LINE_RE = re.compile(
    r"^\s*(?:\d{1,4}\s+)?(\d{1,2}[/.\-]\d{1,2}[/.\-]\d{2,4}|\d{1,2}[\s/.\-][A-Za-z]{3,9},?[\s/.\-]\d{2,4}|\d{4}-\d{2}-\d{2})(?:\s+(.*))?$"
)
_AMOUNT_TOKEN_RE = re.compile(
    r"^\(?[+-]?(?:₹|RS\.?|INR)?\s*\d+(?:,\d{2,3})*(?:\.\d{1,2})?\)?(?:CR\.?|DR\.?|\(CR\.?\)|\(DR\.?\))?$",
    re.IGNORECASE,
)


def _extract_account_masked(text: str, filename: str = "") -> Optional[str]:
    for source in (text, filename):
        if not source:
            continue
        m = _ACCOUNT_MASKED_RE.search(source)
        if not m:
            # Also match filename pattern like Statement_for_Account_XXXXXXX333
            m = re.search(r"Account[_\s\-]*([X*]+\d{3,4})", source, re.IGNORECASE)
        if m:
            digits = re.sub(r"\D", "", m.group(1))
            if len(digits) >= 4:
                return f"******{digits[-4:]}"
            if len(digits) == 3:
                return f"******{digits}"
    return None


def _extract_pdf_visual_lines(doc: pymupdf.Document) -> List[str]:
    return extract_pdf_visual_lines(doc)


class IndianBankAdapter(BaseBankAdapter):
    BANK_NAME = "INDIAN_BANK"
    PARSER_VERSION = "2.0.0"

    def can_parse(self, content: bytes, filename: str) -> bool:
        if is_demat_or_broker_document(None, filename):
            return False
        fn = filename.lower()
        if fn.endswith(".csv"):
            try:
                sample = content[:4096].decode("utf-8", errors="ignore").upper()
                if is_demat_or_broker_document(sample, filename):
                    return False
                if "INDIAN BANK" in sample or "IDIB" in sample or "WITHDRAWALS(DR)" in sample:
                    return True
            except Exception:
                pass
        elif fn.endswith(".pdf"):
            from .pdf_decryptor import safe_peek_pdf_text
            is_encrypted, text = safe_peek_pdf_text(content, max_pages=2)
            if is_encrypted:
                return "indian" in fn or "idib" in fn
            if text:
                if is_demat_or_broker_document(text, filename):
                    return False
                return (
                    "INDIAN BANK" in text
                    or "INDIANBANK" in text
                    or "INDBANK" in text
                    or "ALLAHABAD BANK" in text
                    or "INDOASIS" in text
                    or "IDIB" in text
                )
        return "indian" in fn or "idib" in fn or "indbank" in fn

    def parse(
        self,
        content: bytes,
        filename: str,
        passwords: Optional[List[str]] = None,
    ) -> StatementParseResult:
        file_hash = compute_file_hash(content)
        fn = filename.lower()

        if fn.endswith(".csv"):
            return self._parse_csv(content, filename, file_hash)
        else:
            return self._parse_pdf(content, filename, file_hash, passwords)

    def _parse_csv(self, content: bytes, filename: str, file_hash: str) -> StatementParseResult:
        text, decode_meta, decode_err = self._decode_text_bytes(content, filename, file_hash)
        if decode_err is not None or text is None:
            return decode_err
        lines = text.splitlines()

        account_masked = _extract_account_masked(text)
        account_type = detect_account_type_from_text(text)
        ifsc_code = None
        opening_balance = None
        header_index = -1

        for i, line in enumerate(lines[:30]):
            upper = line.upper()
            if "IDIB" in upper:
                m = re.search(r"(IDIB[A-Z0-9]{7})", upper)
                if m:
                    ifsc_code = m.group(1)
            if "OPENING BALANCE" in upper:
                m_op = re.search(r"(-?[\d,]+\.\d{2})", line)
                if m_op:
                    try:
                        opening_balance = parse_amount(m_op.group(1))
                    except InvalidAmountError:
                        pass
            if "DATE" in upper and ("PARTICULARS" in upper or "WITHDRAWAL" in upper):
                header_index = i
                break

        if header_index == -1:
            header_index = 0

        reader = csv.reader(lines[header_index:])
        header = None
        transactions: List[ParsedTransactionItem] = []
        raw_row_idx = 0
        parsing_errors: List[str] = []

        for row in reader:
            if not row or not any(row):
                continue
            if header is None:
                header = [h.strip().upper() for h in row]
                continue

            raw_row_idx += 1
            if raw_row_idx > MAX_CSV_ROWS:
                return self._build_empty_failure(
                    filename,
                    file_hash,
                    f"CSV statement exceeds maximum allowed limit of {MAX_CSV_ROWS} rows.",
                    error_code="ROW_LIMIT_EXCEEDED",
                )
            row_dict = {header[idx]: (row[idx].strip() if idx < len(row) else "") for idx in range(len(header))}

            txn_date_str = next(
                (row_dict[k] for k in ("DATE", "TXN DATE") if k in row_dict),
                row[0].strip() if len(row) > 0 else "",
            )
            parsed_d = parse_date(txn_date_str)
            if not parsed_d:
                if is_malformed_date_token(txn_date_str):
                    parsing_errors.append(f"Row {raw_row_idx}: Invalid transaction date '{txn_date_str}'.")
                continue

            narration = sanitize_csv_cell(next(
                (row_dict[k] for k in ("PARTICULARS", "DESCRIPTION") if k in row_dict),
                row[1].strip() if len(row) > 1 else "",
            ))
            chq_no = sanitize_csv_cell(next(
                (row_dict[k] for k in ("CHEQUE NO", "CHQ NO") if k in row_dict),
                row[2].strip() if len(row) > 2 else "",
            ))

            withdrawal_str = next(
                (row_dict[k] for k in ("WITHDRAWALS(DR)", "WITHDRAWALS", "DEBIT") if k in row_dict),
                row[3].strip() if len(row) > 3 else "",
            )
            deposit_str = next(
                (row_dict[k] for k in ("DEPOSITS(CR)", "DEPOSITS", "CREDIT") if k in row_dict),
                row[4].strip() if len(row) > 4 else "",
            )
            balance_str = next(
                (row_dict[k] for k in ("BALANCE",) if k in row_dict),
                row[5].strip() if len(row) > 5 else "",
            )

            try:
                debit_amt = parse_amount(withdrawal_str)
                credit_amt = parse_amount(deposit_str)
                bal_clean = balance_str.strip()
                bal_amt = (
                    parse_amount(bal_clean)
                    if (bal_clean and bal_clean.upper() not in ("-", "--", "NA", "N/A", "NIL", "NONE", "NULL"))
                    else None
                )
            except InvalidAmountError as ae:
                parsing_errors.append(f"Row {raw_row_idx}: {str(ae)}")
                continue

            dir_ambig = False
            dir_conf = 1.0
            dir_reason = "EXPLICIT"
            if debit_amt > Decimal("0.00") and credit_amt == Decimal("0.00"):
                direction = "DEBIT"
                amount = debit_amt
                dir_reason = "EXPLICIT_DEBIT_COLUMN"
            elif credit_amt > Decimal("0.00") and debit_amt == Decimal("0.00"):
                direction = "CREDIT"
                amount = credit_amt
                dir_reason = "EXPLICIT_CREDIT_COLUMN"
            elif debit_amt > Decimal("0.00") and credit_amt > Decimal("0.00"):
                direction = "DEBIT"
                amount = credit_amt if credit_amt >= debit_amt else debit_amt
                dir_ambig = True
                dir_conf = 0.0
                dir_reason = "BOTH_DEBIT_AND_CREDIT_POSITIVE"
            else:
                continue

            ref_no = chq_no if chq_no and chq_no != "-" else None
            if not ref_no and narration:
                ref_no = extract_transaction_reference(narration)

            clean_narration = " ".join(narration.split())
            sanitized_row = [sanitize_csv_cell(c) for c in row]
            transactions.append(
                ParsedTransactionItem(
                    transaction_date=parsed_d,
                    value_date=parsed_d,
                    amount=amount,
                    direction=direction,
                    original_narration=clean_narration,
                    normalized_narration=clean_narration,
                    transaction_reference=ref_no,
                    balance_after_transaction=bal_amt,
                    raw_row_index=raw_row_idx,
                    direction_confidence=dir_conf,
                    direction_reason=dir_reason,
                    requires_review=dir_ambig,
                    raw_metadata={
                        "raw_row": sanitized_row,
                        "raw_row_index": raw_row_idx,
                        **({"direction_ambiguous": True} if dir_ambig else {}),
                    },
                )
            )

        if not transactions:
            err_msg = "No valid transactions parsed from Indian Bank CSV."
            if parsing_errors:
                err_msg += f" Encountered {len(parsing_errors)} malformed amount error(s)."
            return self._build_empty_failure(filename, file_hash, err_msg)

        return self.finalize_statement_parse(
            filename=filename,
            file_hash=file_hash,
            bank_name=self.BANK_NAME,
            account_number_masked=account_masked,
            account_type=account_type,
            transactions=transactions,
            explicit_opening_balance=opening_balance,
            explicit_closing_balance=None,
            ifsc_code=ifsc_code,
            parsing_errors=parsing_errors,
            raw_metadata=decode_meta,
        )

    def _parse_pdf(
        self,
        content: bytes,
        filename: str,
        file_hash: str,
        passwords: Optional[List[str]] = None,
    ) -> StatementParseResult:
        doc, _ = open_pdf_document(content, passwords, bank_hint=self.BANK_NAME)

        try:
            try:
                full_text, _, _ = extract_pdf_text_with_ocr_fallback(doc)
            except Exception as ocr_err:
                return self._build_empty_failure(
                    filename,
                    file_hash,
                    f"Scanned Indian Bank PDF contains no text layer and OCR failed: {str(ocr_err)}",
                    error_code="SCANNED_PDF_OCR_FAILED",
                )

            if len(full_text.strip()) < 30:
                return self._build_empty_failure(
                    filename,
                    file_hash,
                    "Indian Bank PDF contains no readable text or transaction data.",
                    error_code="EMPTY_DOCUMENT_TEXT",
                )

            if is_demat_or_broker_document(full_text, filename):
                return self._build_empty_failure(
                    filename,
                    file_hash,
                    "Document appears to be a non-bank demat, depository, or broker statement.",
                    error_code="NON_BANK_INVESTMENT_DOCUMENT",
                )

            if is_non_financial_document(full_text):
                return self._build_empty_failure(
                    filename,
                    file_hash,
                    "Document appears to be a non-financial notice or informational brochure.",
                    error_code="NON_FINANCIAL_DOCUMENT",
                )

            account_masked = _extract_account_masked(full_text, filename)
            account_type = detect_account_type_from_text(full_text)

            ifsc = None
            m_ifsc = re.search(r"(IDIB[A-Z0-9]{7}|ALLA[A-Z0-9]{7})", full_text, re.IGNORECASE)
            if m_ifsc:
                ifsc = m_ifsc.group(1).upper()

            # 1. Try structured PDF table extraction first (handles bordered/grid Indian Bank statements)
            transactions: List[ParsedTransactionItem] = extract_pdf_table_transactions(
                doc, parse_date, parse_amount, InvalidAmountError
            )

            # 2. Fall back to visual-line parser for borderless or unlined PDFs
            if not transactions:
                lines = _extract_pdf_visual_lines(doc)
                current_tx: Optional[Dict[str, Any]] = None
                raw_idx = 0

                for s_line in lines:
                    if not s_line:
                        continue

                    m = _DATE_LINE_RE.match(s_line)
                    if m:
                        date_val = parse_date(m.group(1))
                        if date_val:
                            if current_tx:
                                tx_item = self._finalize_pdf_tx(current_tx)
                                if tx_item:
                                    transactions.append(tx_item)
                                current_tx = None

                            raw_idx += 1
                            trailing = (m.group(2) or "").strip()
                            current_tx = {
                                "date": date_val,
                                "narration_parts": [trailing] if trailing else [],
                                "raw_idx": raw_idx,
                                "full_line": s_line,
                            }
                            continue

                    if current_tx:
                        upper_s = s_line.upper()
                        if any(
                            stop in upper_s
                            for stop in (
                                "STATEMENT SUMMARY",
                                "CLOSING BALANCE",
                                "TOTAL DEBIT",
                                "TOTAL CREDIT",
                                "END OF STATEMENT",
                                "PAGE ",
                            )
                        ):
                            tx_item = self._finalize_pdf_tx(current_tx)
                            if tx_item:
                                transactions.append(tx_item)
                            current_tx = None
                        else:
                            current_tx["narration_parts"].append(s_line)

                if current_tx:
                    tx_item = self._finalize_pdf_tx(current_tx)
                    if tx_item:
                        transactions.append(tx_item)

            if not transactions:
                return self._build_empty_failure(filename, file_hash, "No valid transactions parsed from Indian Bank PDF.")

            # Parse explicit header/footer Opening and Closing Balance if present
            explicit_open = None
            m_open = re.search(
                r"(?:Opening\s*Balance|Brought\s*Forward|B/F)\s*[:\-]?\s*(?:Rs\.?|INR|₹)?\s*([0-9,]+\.\d{2})",
                full_text,
                re.IGNORECASE,
            )
            if m_open:
                try:
                    explicit_open = parse_amount(m_open.group(1))
                except InvalidAmountError:
                    pass

            explicit_close = None
            m_close = re.search(
                r"(?:Closing\s*Balance|Carried\s*Forward|C/F)\s*[:\-]?\s*(?:Rs\.?|INR|₹)?\s*([0-9,]+\.\d{2})",
                full_text,
                re.IGNORECASE,
            )
            if m_close:
                try:
                    explicit_close = parse_amount(m_close.group(1))
                except InvalidAmountError:
                    pass

            rep_credits, rep_debits = extract_pdf_reported_summary_totals(full_text)

            # Sort chronologically, infer ambiguous rows from running balance, and detect breaks
            return self.finalize_statement_parse(
                filename=filename,
                file_hash=file_hash,
                bank_name=self.BANK_NAME,
                account_number_masked=account_masked,
                account_type=account_type,
                transactions=transactions,
                explicit_opening_balance=explicit_open,
                explicit_closing_balance=explicit_close,
                reported_total_credits=rep_credits,
                reported_total_debits=rep_debits,
                ifsc_code=ifsc,
            )
        finally:
            doc.close()

    def _finalize_pdf_tx(self, tx_dict: Dict[str, Any]) -> Optional[ParsedTransactionItem]:
        combined_text = " ".join(tx_dict["narration_parts"]).strip()
        if not combined_text:
            return None
        tokens = combined_text.split()

        numeric_tokens: List[Decimal] = []
        trail_dir: Optional[str] = None
        amt_dir_marker: Optional[str] = None
        saw_dash_slot = False
        amt_token_idx: Optional[int] = None

        for i in range(len(tokens) - 1, -1, -1):
            raw_tok = tokens[i]
            up_tok = raw_tok.upper()

            if up_tok in ("CR", "CR.", "(CR)", "(CR.)", "DR", "DR.", "(DR)", "(DR.)"):
                marker_dir = "CREDIT" if "CR" in up_tok else "DEBIT"
                if not numeric_tokens:
                    trail_dir = marker_dir
                elif len(numeric_tokens) == 1:
                    amt_dir_marker = marker_dir
                continue
            if up_tok in ("INR", "RS", "RS.", "₹"):
                continue
            if raw_tok in ("-", "--", "NIL", "Nil") and numeric_tokens:
                saw_dash_slot = True
                continue

            val = parse_strict_pdf_money_token(raw_tok)
            if val is not None:
                if not numeric_tokens and ("DR" in up_tok or "CR" in up_tok):
                    trail_dir = "CREDIT" if "CR" in up_tok else "DEBIT"
                elif len(numeric_tokens) == 1 and ("DR" in up_tok or "CR" in up_tok):
                    amt_dir_marker = "CREDIT" if "CR" in up_tok else "DEBIT"
                    trail_dir = amt_dir_marker
                numeric_tokens.append(val)
                amt_token_idx = i
                if len(numeric_tokens) >= 3:
                    break
                continue

            if numeric_tokens:
                break

        if not numeric_tokens:
            return None

        upper_text = combined_text.upper()
        dir_ambiguous = False
        dir_confidence = 1.0
        dir_reason = "EXPLICIT"

        if len(numeric_tokens) >= 3:
            bal = numeric_tokens[0]
            cred = numeric_tokens[1]
            deb = numeric_tokens[2]
            if deb > Decimal("0.00") and cred == Decimal("0.00"):
                amt = deb
                direction = "DEBIT"
                dir_reason = "EXPLICIT_DEBIT_COLUMN"
            elif cred > Decimal("0.00") and deb == Decimal("0.00"):
                amt = cred
                direction = "CREDIT"
                dir_reason = "EXPLICIT_CREDIT_COLUMN"
            else:
                amt = cred if cred >= deb else deb
                direction = "CREDIT" if cred >= deb else "DEBIT"
                dir_confidence = 0.0
                dir_reason = "BOTH_DEBIT_AND_CREDIT_POSITIVE"
                dir_ambiguous = True
        else:
            bal = numeric_tokens[0] if len(numeric_tokens) >= 2 else None
            amt = numeric_tokens[1] if len(numeric_tokens) >= 2 else numeric_tokens[0]
            amt_tok = tokens[amt_token_idx].upper() if amt_token_idx is not None else ""
            prev_is_dir = trail_dir if not saw_dash_slot else None
            if "DR" in amt_tok:
                direction = "DEBIT"
                dir_reason = "EXPLICIT_DR_TOKEN"
            elif "CR" in amt_tok:
                direction = "CREDIT"
                dir_reason = "EXPLICIT_CR_TOKEN"
            elif amt_dir_marker and not saw_dash_slot:
                direction = amt_dir_marker
                dir_reason = f"EXPLICIT_{'CR' if amt_dir_marker == 'CREDIT' else 'DR'}_TOKEN"
            elif prev_is_dir and len(numeric_tokens) == 1:
                direction = prev_is_dir
                dir_reason = "TRAILING_CR_DR_MARKER"
            elif any(k in upper_text for k in ["ATM", "WDL", "WITHDRAWAL", "POS", "PURCHASE", "TRANSFER TO", "TO TRANSFER", "PAID TO", "BILLPAY", "CREDIT CARD", "UPI/DR", "DEBIT"]):
                direction = "DEBIT"
                dir_confidence = 0.85
                dir_reason = "NARRATION_DEBIT_CUE"
            elif any(k in upper_text for k in ["TRANSFER FROM", "BY TRANSFER", "TRANSFER RECEIVED", "SALARY", "INTEREST", "DIVIDEND", "REFUND", "DEPOSIT", "UPI/CR", "NEFT CR", "IMPS CR"]):
                direction = "CREDIT"
                dir_confidence = 0.85
                dir_reason = "NARRATION_CREDIT_CUE"
            elif "CREDIT" in upper_text and "CREDIT CARD" not in upper_text:
                direction = "CREDIT"
                dir_confidence = 0.80
                dir_reason = "NARRATION_CREDIT_CUE"
            else:
                direction = "DEBIT"
                dir_confidence = 0.0
                dir_reason = "AMBIGUOUS_VISUAL_LINE"
                dir_ambiguous = True

        ref_no = extract_transaction_reference(combined_text)

        clean_narration = " ".join(self._strip_trailing_amount_tokens(tokens)).strip() or combined_text

        return ParsedTransactionItem(
            transaction_date=tx_dict["date"],
            value_date=tx_dict["date"],
            amount=abs(amt),
            direction=direction,
            original_narration=combined_text,
            normalized_narration=clean_narration,
            transaction_reference=ref_no,
            balance_after_transaction=bal,
            raw_row_index=tx_dict["raw_idx"],
            direction_confidence=dir_confidence,
            direction_reason=dir_reason,
            requires_review=dir_ambiguous,
            raw_metadata={
                "raw_row_index": tx_dict["raw_idx"],
                "raw_line": combined_text,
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
