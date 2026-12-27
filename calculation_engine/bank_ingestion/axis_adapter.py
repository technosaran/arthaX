"""
Financial Calculation Engine - Axis Bank Adapter
Parses Axis Bank statements in PDF and CSV format.
Supports standard Axis layout:
Tran Date | Value Date | Transaction Particulars | Chq No | Amount | DR/CR | Balance
or Debit / Credit separate columns.
Handles multi-line narration continuation and balance reconciliation.
"""

import re
import csv
import io
from datetime import date
from decimal import Decimal
from typing import Optional, List, Dict, Any

from .base_adapter import (
    BaseBankAdapter,
    MAX_CSV_ROWS,
    detect_account_type_from_text,
    extract_pdf_reported_summary_totals,
    extract_pdf_table_transactions,
    extract_transaction_reference,
    is_demat_or_broker_document,
    is_malformed_date_token,
    is_non_financial_document,
    sanitize_csv_cell,
)
from .models import StatementParseResult, StatementMetadata, ParsedTransactionItem
from .pdf_decryptor import open_pdf_document, compute_file_hash
from .statement_validator import validate_statement_math
from .sbi_adapter import parse_date, parse_amount, InvalidAmountError
from ..core.validators import today_ist


class AxisBankAdapter(BaseBankAdapter):
    BANK_NAME = "AXIS"
    PARSER_VERSION = "2.0.0"

    def can_parse(self, content: bytes, filename: str) -> bool:
        fn = filename.lower()
        if fn.endswith(".csv"):
            try:
                sample = content[:4096].decode("utf-8", errors="ignore").upper()
                if "AXIS" in sample or "UTIB" in sample or "TRAN DATE" in sample:
                    return True
            except Exception:
                pass
        elif fn.endswith(".pdf"):
            from .pdf_decryptor import safe_peek_pdf_text
            if is_demat_or_broker_document("", filename):
                return False
            is_encrypted, text = safe_peek_pdf_text(content, max_pages=2)
            if is_encrypted:
                return "axis" in fn
            if text:
                if is_demat_or_broker_document(text, filename):
                    return False
                return "AXIS BANK" in text or "AXISBANK.COM" in text or "UTIB" in text
        return "axis" in fn and not is_demat_or_broker_document("", filename)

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

        account_number = None
        ifsc_code = None
        opening_balance = None
        header_index = -1

        for i, line in enumerate(lines[:35]):
            upper = line.upper()
            if "ACCOUNT NO" in upper or "A/C NO" in upper:
                m = re.search(r"(\d{15})", line)
                if m:
                    account_number = m.group(1)
            if "IFSC" in upper:
                m = re.search(r"(UTIB\d{7})", upper)
                if m:
                    ifsc_code = m.group(1)
            if "OPENING BALANCE" in upper:
                m = re.search(r"(-?[\d,]+\.\d{2})", line)
                if m:
                    try:
                        opening_balance = parse_amount(m.group(1))
                    except InvalidAmountError:
                        pass
            if any(k in upper for k in ["TRAN PARTICULARS", "PARTICULARS", "CHQ NO", "DR/CR"]):
                header_index = i
                break

        if header_index == -1:
            for i, line in enumerate(lines[:30]):
                parts = [p.strip().upper() for p in line.split(",")]
                if any("DATE" in p for p in parts) and any("PARTICULAR" in p or "AMOUNT" in p for p in parts):
                    header_index = i
                    break

        if header_index == -1:
            return self._build_empty_failure(filename, file_hash, "Could not find Axis CSV transaction table header row.")

        reader = csv.reader(io.StringIO("\n".join(lines[header_index:])))
        try:
            raw_headers = next(reader)
        except StopIteration:
            return self._build_empty_failure(filename, file_hash, "Empty CSV content in Axis statement.")

        headers = [h.strip().upper() for h in raw_headers]
        date_col = next((idx for idx, h in enumerate(headers) if "TRAN DATE" in h or ("DATE" in h and "VALUE" not in h)), -1)
        val_date_col = next((idx for idx, h in enumerate(headers) if "VALUE DATE" in h or "VALUE" in h), -1)
        narration_col = next((idx for idx, h in enumerate(headers) if "PARTICULAR" in h or "NARRATION" in h or "DESCRIPTION" in h), -1)
        ref_col = next((idx for idx, h in enumerate(headers) if "CHQ" in h or "REF" in h), -1)
        amt_col = next((idx for idx, h in enumerate(headers) if h == "AMOUNT" or "TRANSACTION AMOUNT" in h), -1)
        type_col = next((idx for idx, h in enumerate(headers) if "DR/CR" in h or "TYPE" in h or "DR / CR" in h), -1)
        debit_col = next((idx for idx, h in enumerate(headers) if "DEBIT" in h or "WITHDRAWAL" in h or h == "DR"), -1)
        credit_col = next((idx for idx, h in enumerate(headers) if "CREDIT" in h or "DEPOSIT" in h or h == "CR"), -1)
        balance_col = next((idx for idx, h in enumerate(headers) if "BALANCE" in h), -1)

        if date_col == -1 or narration_col == -1 or (amt_col == -1 and debit_col == -1 and credit_col == -1):
            return self._build_empty_failure(filename, file_hash, "Missing essential transaction columns in Axis CSV.")

        transactions: List[ParsedTransactionItem] = []
        parsing_errors: List[str] = []
        processed_rows = 0

        for row_idx, row in enumerate(reader, start=header_index + 1):
            if not row or all(not cell.strip() for cell in row):
                continue
            processed_rows += 1
            if processed_rows > MAX_CSV_ROWS:
                return self._build_empty_failure(
                    filename,
                    file_hash,
                    f"CSV statement exceeds maximum allowed limit of {MAX_CSV_ROWS} rows.",
                    error_code="ROW_LIMIT_EXCEEDED",
                )
            if date_col >= len(row):
                continue

            raw_d_str = row[date_col].strip()
            d = parse_date(raw_d_str)
            if not d:
                if is_malformed_date_token(raw_d_str):
                    parsing_errors.append(f"Row {row_idx}: Invalid transaction date '{raw_d_str}'.")
                continue

            val_d = parse_date(row[val_date_col]) if (val_date_col != -1 and val_date_col < len(row)) else d
            narration = sanitize_csv_cell(row[narration_col]) if narration_col < len(row) else ""
            ref_no = sanitize_csv_cell(row[ref_col]) if (ref_col != -1 and ref_col < len(row)) else None
            if (not ref_no or ref_no == "-") and narration:
                ref_no = extract_transaction_reference(narration)

            # Handle either (Amount + Dr/Cr column) or (Separate Debit & Credit columns)
            dir_ambig = False
            dir_conf = 1.0
            dir_reason = "EXPLICIT"
            if amt_col != -1 and amt_col < len(row):
                try:
                    raw_amt = parse_amount(row[amt_col])
                except InvalidAmountError as ae:
                    parsing_errors.append(f"Row {row_idx}: {str(ae)}")
                    continue
                if raw_amt == Decimal("0.00"):
                    continue
                amt = abs(raw_amt)
                type_indicator = row[type_col].strip().upper() if (type_col != -1 and type_col < len(row)) else ""
                if "CR" in type_indicator or "CREDIT" in type_indicator or "DEPOSIT" in type_indicator:
                    direction = "CREDIT"
                    dir_reason = "EXPLICIT_CR_COLUMN"
                elif "DR" in type_indicator or "DEBIT" in type_indicator or "WITHDRAWAL" in type_indicator:
                    direction = "DEBIT"
                    dir_reason = "EXPLICIT_DR_COLUMN"
                elif raw_amt < Decimal("0.00"):
                    direction = "DEBIT"
                    dir_conf = 0.95
                    dir_reason = "NEGATIVE_AMOUNT_SIGN"
                else:
                    direction = "DEBIT"
                    dir_conf = 0.0
                    dir_reason = "AMBIGUOUS_SINGLE_AMOUNT"
                    dir_ambig = True
            else:
                try:
                    debit_amt = parse_amount(row[debit_col]) if (debit_col != -1 and debit_col < len(row)) else Decimal("0.00")
                    credit_amt = parse_amount(row[credit_col]) if (credit_col != -1 and credit_col < len(row)) else Decimal("0.00")
                except InvalidAmountError as ae:
                    parsing_errors.append(f"Row {row_idx}: {str(ae)}")
                    continue

                if debit_amt > 0 and credit_amt == 0:
                    direction = "DEBIT"
                    amt = debit_amt
                    dir_reason = "EXPLICIT_DEBIT_COLUMN"
                elif credit_amt > 0 and debit_amt == 0:
                    direction = "CREDIT"
                    amt = credit_amt
                    dir_reason = "EXPLICIT_CREDIT_COLUMN"
                elif debit_amt > 0 and credit_amt > 0:
                    direction = "DEBIT"
                    amt = credit_amt if credit_amt >= debit_amt else debit_amt
                    dir_ambig = True
                    dir_conf = 0.0
                    dir_reason = "BOTH_DEBIT_AND_CREDIT_POSITIVE"
                else:
                    continue

            bal = None
            if balance_col != -1 and balance_col < len(row):
                bal_raw = row[balance_col].strip()
                if bal_raw and bal_raw.upper() not in ("-", "--", "NA", "N/A", "NIL", "NONE", "NULL"):
                    try:
                        bal = parse_amount(bal_raw)
                    except InvalidAmountError as ae:
                        parsing_errors.append(f"Row {row_idx}: {str(ae)}")
                        continue

            sanitized_row = [sanitize_csv_cell(c) for c in row]
            transactions.append(
                ParsedTransactionItem(
                    transaction_date=d,
                    value_date=val_d or d,
                    amount=amt,
                    direction=direction,
                    original_narration=narration,
                    normalized_narration=re.sub(r"\s+", " ", narration).strip(),
                    transaction_reference=ref_no if ref_no else None,
                    balance_after_transaction=bal,
                    raw_row_index=row_idx,
                    direction_confidence=dir_conf,
                    direction_reason=dir_reason,
                    requires_review=dir_ambig,
                    raw_metadata={
                        "raw_row": sanitized_row,
                        "raw_row_index": row_idx,
                        **({"direction_ambiguous": True} if dir_ambig else {}),
                    },
                )
            )

        if not transactions:
            err_msg = "No valid transactions parsed from Axis CSV."
            if parsing_errors:
                err_msg += f" Encountered {len(parsing_errors)} malformed row error(s)."
            return self._build_empty_failure(filename, file_hash, err_msg)

        return self.finalize_statement_parse(
            filename=filename,
            file_hash=file_hash,
            bank_name=self.BANK_NAME,
            account_number_masked=f"******{account_number[-4:]}" if account_number else None,
            account_type=detect_account_type_from_text(text),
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
            full_text = ""
            for i in range(doc.page_count):
                full_text += doc[i].get_text() + "\n"

            if is_demat_or_broker_document(full_text, filename):
                return self._build_empty_failure(
                    filename,
                    file_hash,
                    "Document appears to be a non-bank demat, depository, or broker statement.",
                    error_code="NON_BANK_INVESTMENT_DOCUMENT",
                )

            account_number = None
            ifsc_code = None
            m_acc = re.search(r"(?i)(?:account\s*number|a/c\s*no\.?)[\s:]*([0-9]{15})", full_text)
            if m_acc:
                account_number = m_acc.group(1)

            m_ifsc = re.search(r"(UTIB[0-9]{7})", full_text)
            if m_ifsc:
                ifsc_code = m_ifsc.group(1)

            lines = full_text.splitlines()
            transactions: List[ParsedTransactionItem] = []
            current_tx: Optional[Dict[str, Any]] = None

            date_re = re.compile(r"^\s*(\d{2}[/-]\d{2}[/-]\d{4}|\d{2}-[A-Za-z]{3}-\d{4})")

            for idx, line in enumerate(lines):
                line_str = line.strip()
                if not line_str:
                    continue

                m_date = date_re.match(line_str)
                if m_date:
                    if current_tx:
                        parsed = self._finalize_pdf_tx(current_tx)
                        if parsed:
                            transactions.append(parsed)
                        current_tx = None

                    tokens = line_str.split()
                    d = parse_date(tokens[0])
                    if d:
                        current_tx = {
                            "date": d,
                            "raw_idx": idx,
                            "lines": [line_str],
                        }
                elif current_tx:
                    if not any(k in line_str.upper() for k in ["STATEMENT SUMMARY", "STATEMENT PERIOD", "OPENING BALANCE", "BROUGHT FORWARD", "CARRIED FORWARD", "PAGE ", "TOTAL", "CLOSING BALANCE"]):
                        current_tx["lines"].append(line_str)
                    else:
                        parsed = self._finalize_pdf_tx(current_tx)
                        if parsed:
                            transactions.append(parsed)
                        current_tx = None

            if current_tx:
                parsed = self._finalize_pdf_tx(current_tx)
                if parsed:
                    transactions.append(parsed)

            if not transactions:
                if is_non_financial_document(full_text):
                    return self._build_empty_failure(
                        filename,
                        file_hash,
                        f"Document '{filename}' appears to be a non-financial document (terms & conditions, schedule of charges, or brochure) rather than an account statement.",
                        error_code="NON_FINANCIAL_DOCUMENT",
                    )
                transactions = extract_pdf_table_transactions(doc, parse_date, parse_amount, InvalidAmountError)
                if not transactions:
                    return self._build_empty_failure(filename, file_hash, "No valid transactions parsed from Axis PDF.")

            cl_bal = None
            m_cl = re.search(r"(?i)closing\s*balance[\s:]*(?:rs\.?|inr|₹)?\s*(-?[0-9,]+\.[0-9]{2})", full_text)
            if m_cl:
                try:
                    cl_bal = parse_amount(m_cl.group(1))
                except InvalidAmountError:
                    pass

            op_bal = None
            m_op = re.search(r"(?i)opening\s*balance[\s:]*(?:rs\.?|inr|₹)?\s*(-?[0-9,]+\.[0-9]{2})", full_text)
            if m_op:
                try:
                    op_bal = parse_amount(m_op.group(1))
                except InvalidAmountError:
                    pass

            rep_credits, rep_debits = extract_pdf_reported_summary_totals(full_text)

            return self.finalize_statement_parse(
                filename=filename,
                file_hash=file_hash,
                bank_name=self.BANK_NAME,
                account_number_masked=f"******{account_number[-4:]}" if account_number else None,
                account_type=detect_account_type_from_text(full_text),
                transactions=transactions,
                explicit_opening_balance=op_bal,
                explicit_closing_balance=cl_bal,
                reported_total_credits=rep_credits,
                reported_total_debits=rep_debits,
                ifsc_code=ifsc_code,
            )
        finally:
            doc.close()

    def _finalize_pdf_tx(self, tx_dict: Dict[str, Any]) -> Optional[ParsedTransactionItem]:
        return self.finalize_visual_pdf_tx(tx_dict)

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
