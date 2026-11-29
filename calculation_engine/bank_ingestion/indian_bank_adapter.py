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
    detect_account_type_from_text,
    is_non_financial_document,
    extract_pdf_visual_lines,
    extract_pdf_table_transactions,
    resolve_transaction_directions_and_balances,
)
from .models import StatementParseResult, StatementMetadata, ParsedTransactionItem
from .pdf_decryptor import open_pdf_document, compute_file_hash
from .statement_validator import validate_statement_math
from .sbi_adapter import parse_date, parse_amount, InvalidAmountError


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
        fn = filename.lower()
        if fn.endswith(".csv"):
            try:
                sample = content[:4096].decode("utf-8", errors="ignore").upper()
                if "INDIAN BANK" in sample or "IDIB" in sample or "WITHDRAWALS(DR)" in sample:
                    return True
            except Exception:
                pass
        elif fn.endswith(".pdf"):
            try:
                doc = pymupdf.open(stream=content, filetype="pdf")
                if doc.is_encrypted:
                    doc.close()
                    return "indian" in fn or "idib" in fn
                text = ""
                for i in range(min(2, doc.page_count)):
                    text += doc[i].get_text().upper()
                doc.close()
                return (
                    "INDIAN BANK" in text
                    or "INDIANBANK" in text
                    or "INDBANK" in text
                    or "ALLAHABAD BANK" in text
                    or "INDOASIS" in text
                    or "IDIB" in text
                )
            except Exception:
                pass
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
        text = content.decode("utf-8", errors="replace")
        lines = text.splitlines()

        account_masked = _extract_account_masked(text)
        account_type = detect_account_type_from_text(text)
        ifsc_code = None
        header_index = -1

        for i, line in enumerate(lines[:30]):
            upper = line.upper()
            if "IDIB" in upper:
                m = re.search(r"(IDIB[A-Z0-9]{7})", upper)
                if m:
                    ifsc_code = m.group(1)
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
            row_dict = {header[idx]: (row[idx].strip() if idx < len(row) else "") for idx in range(len(header))}

            txn_date_str = (
                row_dict.get("DATE")
                or row_dict.get("TXN DATE")
                or (row[0].strip() if len(row) > 0 else "")
            )
            parsed_d = parse_date(txn_date_str)
            if not parsed_d:
                continue

            narration = (
                row_dict.get("PARTICULARS")
                or row_dict.get("DESCRIPTION")
                or (row[1].strip() if len(row) > 1 else "")
            )
            chq_no = (
                row_dict.get("CHEQUE NO")
                or row_dict.get("CHQ NO")
                or (row[2].strip() if len(row) > 2 else "")
            )

            withdrawal_str = (
                row_dict.get("WITHDRAWALS(DR)")
                or row_dict.get("WITHDRAWALS")
                or row_dict.get("DEBIT")
                or (row[3].strip() if len(row) > 3 else "")
            )
            deposit_str = (
                row_dict.get("DEPOSITS(CR)")
                or row_dict.get("DEPOSITS")
                or row_dict.get("CREDIT")
                or (row[4].strip() if len(row) > 4 else "")
            )
            balance_str = (
                row_dict.get("BALANCE")
                or (row[5].strip() if len(row) > 5 else "")
            )

            try:
                debit_amt = parse_amount(withdrawal_str)
                credit_amt = parse_amount(deposit_str)
                bal_amt = parse_amount(balance_str) if balance_str else None
            except InvalidAmountError as ae:
                parsing_errors.append(f"Row {raw_row_idx}: {str(ae)}")
                continue

            if debit_amt > Decimal("0.00"):
                direction = "DEBIT"
                amount = debit_amt
            elif credit_amt > Decimal("0.00"):
                direction = "CREDIT"
                amount = credit_amt
            else:
                continue

            ref_no = chq_no if chq_no else None
            m_ref = re.search(r"(?:UPI/|IMPS/|NEFT/|UTR:?)(\w{8,25})", narration, re.IGNORECASE)
            if m_ref and not ref_no:
                ref_no = m_ref.group(1)

            clean_narration = " ".join(narration.split())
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
                )
            )

        if not transactions:
            err_msg = "No valid transactions parsed from Indian Bank CSV."
            if parsing_errors:
                err_msg += f" Encountered {len(parsing_errors)} malformed amount error(s)."
            return self._build_empty_failure(filename, file_hash, err_msg)

        transactions.sort(key=lambda t: t.transaction_date)
        period_start = transactions[0].transaction_date
        period_end = transactions[-1].transaction_date

        first_bal = transactions[0].balance_after_transaction
        last_bal = transactions[-1].balance_after_transaction

        if first_bal is not None:
            if transactions[0].direction == "CREDIT":
                opening_balance = first_bal - transactions[0].amount
            else:
                opening_balance = first_bal + transactions[0].amount
        else:
            opening_balance = Decimal("0.00")

        closing_balance = last_bal if last_bal is not None else Decimal("0.00")

        metadata = StatementMetadata(
            bank_name=self.BANK_NAME,
            account_type=account_type,
            account_number_masked=account_masked,
            statement_period_start=period_start,
            statement_period_end=period_end,
            opening_balance=opening_balance,
            closing_balance=closing_balance,
            ifsc_code=ifsc_code,
        )

        validation = validate_statement_math(metadata, transactions)
        if parsing_errors:
            validation.errors.extend(parsing_errors)
            validation.is_valid = False

        return StatementParseResult(
            success=validation.is_valid,
            bank_name=self.BANK_NAME,
            metadata=metadata,
            transactions=transactions,
            validation=validation,
            parser_version=self.PARSER_VERSION,
            file_hash=file_hash,
            file_name=filename,
            errors=validation.errors,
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
            for page in doc:
                full_text += (page.get_text() or "") + "\n"

            if len(full_text.strip()) < 30 and doc.page_count > 0:
                ocr_text = ""
                try:
                    for page in doc:
                        tp = page.get_textpage_ocr(language="eng")
                        ocr_text += (page.get_text(textpage=tp) or "") + "\n"
                    if len(ocr_text.strip()) >= 30:
                        full_text = ocr_text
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

            # Sort chronologically, infer ambiguous rows from running balance, and detect breaks
            transactions, ambiguous_rows, chain_breaks, is_chain_complete = resolve_transaction_directions_and_balances(
                transactions, explicit_opening_balance=explicit_open
            )

            period_start = transactions[0].transaction_date
            period_end = transactions[-1].transaction_date

            first_bal = transactions[0].balance_after_transaction
            last_bal = transactions[-1].balance_after_transaction

            if explicit_open is not None:
                opening_balance = explicit_open
                opening_balance_source = "EXPLICIT"
            elif is_chain_complete and first_bal is not None:
                if transactions[0].direction == "CREDIT":
                    opening_balance = first_bal - transactions[0].amount
                else:
                    opening_balance = first_bal + transactions[0].amount
                opening_balance_source = "RUNNING_BALANCE_CHAIN"
            else:
                opening_balance = Decimal("0.00")
                opening_balance_source = "UNVERIFIED"

            closing_balance = explicit_close if explicit_close is not None else (last_bal if last_bal is not None else Decimal("0.00"))

            metadata = StatementMetadata(
                bank_name=self.BANK_NAME,
                account_type=account_type,
                account_number_masked=account_masked,
                statement_period_start=period_start,
                statement_period_end=period_end,
                opening_balance=opening_balance,
                closing_balance=closing_balance,
                ifsc_code=ifsc,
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
                    "Opening balance was inferred from verified running-balance chain."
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

            return StatementParseResult(
                success=validation.is_valid,
                status=parse_status,
                bank_name=self.BANK_NAME,
                metadata=metadata,
                transactions=transactions,
                validation=validation,
                parser_version=self.PARSER_VERSION,
                file_hash=file_hash,
                file_name=filename,
                errors=validation.errors,
                raw_metadata={"ambiguous_rows": ambiguous_rows} if ambiguous_rows else {},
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
        saw_dash_slot = False
        amt_token_idx: Optional[int] = None

        for i in range(len(tokens) - 1, -1, -1):
            raw_tok = tokens[i]
            up_tok = raw_tok.upper()

            if up_tok in ("CR", "CR.", "(CR)", "(CR.)", "DR", "DR.", "(DR)", "(DR.)"):
                if not numeric_tokens:
                    trail_dir = "CREDIT" if "CR" in up_tok else "DEBIT"
                continue
            if up_tok in ("INR", "RS", "RS.", "₹"):
                continue
            if raw_tok in ("-", "--", "NIL", "Nil") and numeric_tokens:
                saw_dash_slot = True
                continue

            clean_tok = raw_tok.replace(",", "").replace("₹", "").strip()
            clean_tok = re.sub(r"(?i)^(?:₹|RS\.?|INR)\s*", "", clean_tok)
            clean_tok = re.sub(r"(?i)(?:CR\.?|DR\.?|\(CR\.?\)|\(DR\.?\)|₹|RS\.?|INR)$", "", clean_tok).strip("()")
            if _AMOUNT_TOKEN_RE.match(raw_tok) or re.match(r"^[+-]?\d+(?:\.\d{1,2})?$", clean_tok):
                try:
                    val = Decimal(clean_tok)
                    if not numeric_tokens and ("DR" in up_tok or "CR" in up_tok):
                        trail_dir = "CREDIT" if "CR" in up_tok else "DEBIT"
                    elif len(numeric_tokens) == 1 and ("DR" in up_tok or "CR" in up_tok):
                        trail_dir = "CREDIT" if "CR" in up_tok else "DEBIT"
                    numeric_tokens.append(val)
                    amt_token_idx = i
                    if len(numeric_tokens) >= 3:
                        break
                    continue
                except Exception:
                    pass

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

        ref_no = None
        m_ref = re.search(r"(?:UPI/|IMPS/|NEFT/|UTR:?)(\w{8,25})", combined_text, re.IGNORECASE)
        if m_ref:
            ref_no = m_ref.group(1)

        clean_narration = " ".join([t for t in tokens if not re.match(r"^[\d,.]+$", t)])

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
