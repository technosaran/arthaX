"""
Financial Calculation Engine - State Bank of India (SBI) Adapter
Parses SBI statements in PDF and CSV format.
Handles multi-line narration continuation, balance parsing, and opening/closing reconciliation.
"""

import re
import csv
from datetime import datetime, date
from decimal import Decimal
from functools import lru_cache
from typing import Optional, List, Dict, Any
import pymupdf

from .base_adapter import (
    BaseBankAdapter,
    MAX_CSV_ROWS,
    detect_account_type_from_text,
    extract_pdf_reported_summary_totals,
    extract_transaction_reference,
    is_demat_or_broker_document,
    is_malformed_date_token,
    is_non_financial_document,
    parse_strict_pdf_money_token,
    sanitize_csv_cell,
)
from .models import StatementParseResult, StatementMetadata, ParsedTransactionItem
from .pdf_decryptor import open_pdf_document, compute_file_hash
from .statement_validator import validate_statement_math
from ..core.validators import today_ist


DATE_PATTERNS = [
    r"(\d{2}/\d{2}/\d{4})",
    r"(\d{2}-\d{2}-\d{4})",
    r"(\d{2}\.\d{2}\.\d{4})",
    r"(\d{2}-[A-Za-z]{3}-\d{4})",
    r"(\d{2}\.[A-Za-z]{3}\.\d{4})",
    r"(\d{2}\s+[A-Za-z]{3,9}\s+\d{4})",
]


_TIME_SUFFIX_RE = re.compile(
    r"[T\s]+\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:\s*(?:AM|PM|am|pm))?$"
)
_COMMA_MONTH_RE = re.compile(r"([A-Za-z]{3,9}),\s*(\d{2,4})")
_FAST_DMY_RE = re.compile(r"^(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{2,4})$")
_FAST_YMD_RE = re.compile(r"^(\d{4})[/.\-](\d{1,2})[/.\-](\d{1,2})$")
_FAST_DMONY_RE = re.compile(r"^(\d{1,2})[\s/.\-]?([A-Za-z]{3,9})[\s/.\-]?(\d{2,4})$")
_FAST_MONDY_RE = re.compile(r"^([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{2,4})$")

_MONTH_LOOKUP = {
    "jan": 1, "january": 1,
    "feb": 2, "february": 2,
    "mar": 3, "march": 3,
    "apr": 4, "april": 4,
    "may": 5,
    "jun": 6, "june": 6,
    "jul": 7, "july": 7,
    "aug": 8, "august": 8,
    "sep": 9, "sept": 9, "september": 9,
    "oct": 10, "october": 10,
    "nov": 11, "november": 11,
    "dec": 12, "december": 12,
}

_FALLBACK_DATE_FORMATS = (
    "%d/%m/%Y", "%d-%m-%Y", "%d-%b-%Y", "%d %b %Y",
    "%d-%m-%y", "%d/%m/%y", "%d-%b-%y", "%d %b %y", "%Y-%m-%d",
    "%d.%m.%Y", "%d.%b.%Y", "%d.%m.%y", "%d.%b.%y", "%Y.%m.%d",
    "%d %B %Y", "%d-%B-%Y", "%d.%B.%Y", "%B %d, %Y", "%b %d, %Y",
    "%Y/%m/%d", "%d %B %y", "%d-%B-%y",
    "%d/%m/%Y %H:%M:%S", "%d/%m/%Y %H:%M",
    "%d-%m-%Y %H:%M:%S", "%d-%m-%Y %H:%M",
    "%d.%m.%Y %H:%M:%S", "%d.%m.%Y %H:%M",
    "%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S",
)


def _expand_year(yr_str: str) -> int:
    yr = int(yr_str)
    if len(yr_str) == 2:
        # Mirror Python strptime %y century rule: 00-68 -> 2000-2068, 69-99 -> 1969-1999
        return 2000 + yr if yr <= 68 else 1900 + yr
    return yr


@lru_cache(maxsize=2048)
def _parse_date_cached(clean: str) -> Optional[date]:
    clean_no_time = _TIME_SUFFIX_RE.sub("", clean).strip()
    clean_no_comma = _COMMA_MONTH_RE.sub(r"\1 \2", clean_no_time)

    # Fast O(1) regex dispatch before falling back to strptime matrix
    for cand in (clean_no_comma, clean_no_time):
        m_dmy = _FAST_DMY_RE.match(cand)
        if m_dmy:
            try:
                return date(_expand_year(m_dmy.group(3)), int(m_dmy.group(2)), int(m_dmy.group(1)))
            except ValueError:
                pass
        m_ymd = _FAST_YMD_RE.match(cand)
        if m_ymd:
            try:
                return date(int(m_ymd.group(1)), int(m_ymd.group(2)), int(m_ymd.group(3)))
            except ValueError:
                pass
        m_dmony = _FAST_DMONY_RE.match(cand)
        if m_dmony:
            mon_num = _MONTH_LOOKUP.get(m_dmony.group(2).lower())
            if mon_num:
                try:
                    return date(_expand_year(m_dmony.group(3)), mon_num, int(m_dmony.group(1)))
                except ValueError:
                    pass
        m_mondy = _FAST_MONDY_RE.match(cand)
        if m_mondy:
            mon_num = _MONTH_LOOKUP.get(m_mondy.group(1).lower())
            if mon_num:
                try:
                    return date(_expand_year(m_mondy.group(3)), mon_num, int(m_mondy.group(2)))
                except ValueError:
                    pass

    candidates = [clean_no_comma, clean_no_comma.title(), clean_no_time, clean_no_time.title(), clean, clean.title()]
    for cand in candidates:
        for fmt in _FALLBACK_DATE_FORMATS:
            try:
                return datetime.strptime(cand, fmt).date()
            except ValueError:
                continue
    return None


def parse_date(date_str: str) -> Optional[date]:
    """
    Parses Indian bank date string into date object.
    Supports dot separators (e.g. 14.11.2026, 14.Nov.2026),
    compact dates (e.g. 18Nov26), dates with timestamps,
    and full month names (e.g. 14 November 2026).
    """
    if not date_str:
        return None
    clean = " ".join(str(date_str).strip().split())
    if not clean:
        return None
    return _parse_date_cached(clean)


class InvalidAmountError(ValueError):
    """Raised when an amount string is present but cannot be parsed as a valid finite Decimal."""


# Sane ceiling for a personal bank-statement amount/balance (₹100 crore).
# Anything above this is a reference/account number merged into a money cell
# by PDF text extraction (e.g. "91452627767.17"), never a real transaction.
MAX_SANE_AMOUNT = Decimal("1000000000")

# Money must be plain digits or valid Indian/Western comma grouping, with an
# optional 1-2 digit decimal part. Bare long digit strings are references.
_MONEY_FORMAT_RE = re.compile(
    r"^[+-]?(?:\d{1,3}(?:,\d{2,3})+|\d+)(?:\.\d{1,2})?$"
)


def _reject_absurd_amount(d: Decimal, val: Any) -> Decimal:
    if abs(d) > MAX_SANE_AMOUNT:
        raise InvalidAmountError(
            f"Amount exceeds sane statement limit, likely a reference number: '{val}'"
        )
    return d.quantize(Decimal("0.01"))


def parse_amount(val: Any) -> Decimal:
    """
    Parses string or numeric amount into Decimal.
    Returns Decimal('0.00') only when val is None or empty/placeholder (e.g. '', '-', 'NA').
    Cleans currency prefixes and symbols (Rs., Rs, INR, ₹).
    Supports accounting negative numbers with parentheses (e.g. '(1,250.00)' -> Decimal('1250.00')).
    Supports trailing indicators like (Dr), (Cr), Dr, Cr with or without spaces and parentheses.
    Raises InvalidAmountError when val contains invalid/malformed non-empty data or NaN/Infinity.
    """
    if val is None:
        return Decimal("0.00")
    if isinstance(val, (int, float, Decimal)):
        d = Decimal(str(val))
        if d.is_nan() or d.is_infinite():
            raise InvalidAmountError(f"Amount cannot be NaN or Infinite: {val}")
        return _reject_absurd_amount(d, val)

    s = str(val).strip()
    if not s or s in ("-", "--", "NA", "N/A", "Nil", "NIL", "None", "NONE", "null", "NULL"):
        return Decimal("0.00")

    # Remove currency symbol
    s = s.replace("₹", "")

    def _strip_currencies(txt: str) -> str:
        txt = re.sub(r"(?i)(?<=[\s(])(?:rs\.?|inr)(?=[\s)\d]|$)", "", txt)
        txt = re.sub(r"(?i)^(?:rs\.?|inr)(?=[\s)\d]|$)", "", txt)
        txt = re.sub(r"(?i)(?<=[\s\d])(?:rs\.?|inr)$", "", txt)
        return txt.strip()

    def _strip_trailing_indicators(txt: str) -> str:
        return re.sub(r"(?i)\s*(?:\((?:cr\.?|dr\.?)\)|cr\.?|dr\.?)\s*$", "", txt).strip()

    s = _strip_trailing_indicators(s)
    s = _strip_currencies(s)
    s = _strip_trailing_indicators(s)

    # Check for accounting negative format: (amount)
    if s.startswith("(") and s.endswith(")"):
        s = s[1:-1].strip()
        s = _strip_trailing_indicators(s)
        s = _strip_currencies(s)
        s = _strip_trailing_indicators(s)

    # Clean any remaining trailing Dr/Cr indicators
    s = _strip_trailing_indicators(s)

    if not _MONEY_FORMAT_RE.match(s):
        raise InvalidAmountError(f"Invalid monetary amount format: '{val}'")
    int_part = s.lstrip("+-").split(".")[0]
    if "," not in int_part and "." not in s and len(int_part) >= 9:
        # 9+ digit bare integer with no decimal/grouping = RRN/reference/account
        # number, not money (real statement amounts carry .dd or grouping).
        raise InvalidAmountError(
            f"Long bare digit string is a reference number, not money: '{val}'"
        )
    try:
        d = Decimal(s.replace(",", ""))
        if d.is_nan() or d.is_infinite():
            raise InvalidAmountError(f"Amount cannot be NaN or Infinite: {val}")
        return _reject_absurd_amount(d, val)
    except InvalidAmountError:
        raise
    except Exception as e:
        raise InvalidAmountError(f"Invalid monetary amount format: '{val}'") from e


_SAME_LINE_OP_RE = re.compile(
    r"(?im)(?:opening\s*balance|brought\s*forward)(?:[ \t]*\([^)\n]*\)|[ \t]+(?:as\s+on|on)[ \t]+[^\n:]{1,25})?[ \t]*[:\-]?[ \t]*(?:rs\.?|inr|₹)?[ \t]*(-?(?:\d{1,3}(?:,\d{2,3})+|\d+)\.\d{2})\b"
)
_SAME_LINE_CL_RE = re.compile(
    r"(?im)(?:closing\s*balance|carried\s*forward)(?:[ \t]*\([^)\n]*\)|[ \t]+(?:as\s+on|on)[ \t]+[^\n:]{1,25})?[ \t]*[:\-]?[ \t]*(?:rs\.?|inr|₹)?[ \t]*(-?(?:\d{1,3}(?:,\d{2,3})+|\d+)\.\d{2})\b"
)
_MONEY_VAL_RE = re.compile(r"(?:rs\.?|inr|₹)?[ \t]*(-?(?:\d{1,3}(?:,\d{2,3})+|\d+)\.\d{2})\b", re.IGNORECASE)
_PURE_NUMERIC_LINE_RE = re.compile(r"^(?:rs\.?|inr|₹)?[ \t]*-?(?:\d{1,3}(?:,\d{2,3})+|\d+)(?:\.\d{1,2})?[ \t]*(?:cr\.?|dr\.?)?$", re.IGNORECASE)
_SUMMARY_HEADER_TOKEN_RE = re.compile(
    r"\b(?:opening|closing|brought\s*forward|carried\s*forward|debit|credit|withdrawal|deposit|count|balance)\b",
    re.IGNORECASE,
)


def _try_parse_sbi_amount(raw: str) -> Optional[Decimal]:
    try:
        return parse_amount(raw)
    except InvalidAmountError:
        return None


def _extract_sbi_opening_closing_balances(full_text: str) -> tuple[Optional[Decimal], Optional[Decimal]]:
    """
    Extracts Opening and Closing balances from SBI statement text without crossing
    newlines into another column's value (e.g., tabular/stacked headers where
    'Closing Balance' sits directly above the Opening Balance value).
    """
    if not full_text:
        return None, None

    explicit_open: Optional[Decimal] = None
    explicit_close: Optional[Decimal] = None

    m_op = _SAME_LINE_OP_RE.search(full_text)
    if m_op:
        explicit_open = _try_parse_sbi_amount(m_op.group(1))

    m_cl = _SAME_LINE_CL_RE.search(full_text)
    if m_cl:
        explicit_close = _try_parse_sbi_amount(m_cl.group(1))

    if explicit_open is not None and explicit_close is not None:
        return explicit_open, explicit_close

    lines = [ln.strip() for ln in full_text.splitlines() if ln.strip()]

    # 2-row horizontal summary table: header row mentions both opening and closing
    for idx in range(len(lines) - 1):
        low = lines[idx].lower()
        if ("opening" in low or "brought forward" in low) and ("closing" in low or "carried forward" in low):
            if _MONEY_VAL_RE.search(lines[idx]):
                continue
            nums = [
                v for v in (_try_parse_sbi_amount(m.group(1)) for m in _MONEY_VAL_RE.finditer(lines[idx + 1]))
                if v is not None
            ]
            if len(nums) >= 2:
                op_pos = low.find("opening") if "opening" in low else low.find("brought forward")
                cl_pos = low.find("closing") if "closing" in low else low.find("carried forward")
                first_is_open = op_pos < cl_pos
                if explicit_open is None:
                    explicit_open = nums[0] if first_is_open else nums[-1]
                if explicit_close is None:
                    explicit_close = nums[-1] if first_is_open else nums[0]
                if explicit_open is not None and explicit_close is not None:
                    return explicit_open, explicit_close

    # Stacked vertical summary header block: consecutive header lines followed by numeric lines
    i = 0
    while i < len(lines):
        if _SUMMARY_HEADER_TOKEN_RE.search(lines[i]) and not _MONEY_VAL_RE.search(lines[i]):
            j = i
            while j < len(lines) and _SUMMARY_HEADER_TOKEN_RE.search(lines[j]) and not _MONEY_VAL_RE.search(lines[j]) and (j - i) < 10:
                j += 1
            header_block = lines[i:j]
            if len(header_block) >= 2 and any("opening" in h.lower() or "closing" in h.lower() for h in header_block):
                k = j
                val_lines: List[str] = []
                while k < len(lines) and len(val_lines) < len(header_block) and _PURE_NUMERIC_LINE_RE.match(lines[k]):
                    val_lines.append(lines[k])
                    k += 1
                if len(val_lines) == len(header_block):
                    for hdr, val_str in zip(header_block, val_lines):
                        h_low = hdr.lower()
                        if explicit_open is None and ("opening" in h_low or "brought forward" in h_low) and _MONEY_VAL_RE.search(val_str):
                            explicit_open = _try_parse_sbi_amount(_MONEY_VAL_RE.search(val_str).group(1))
                        elif explicit_close is None and ("closing" in h_low or "carried forward" in h_low) and _MONEY_VAL_RE.search(val_str):
                            explicit_close = _try_parse_sbi_amount(_MONEY_VAL_RE.search(val_str).group(1))
                    if explicit_open is not None and explicit_close is not None:
                        return explicit_open, explicit_close
            i = max(i + 1, j)
        else:
            i += 1

    # Isolated vertical Label\nAmount fallback (only when not adjacent to another summary label/value)
    for idx in range(len(lines) - 1):
        cur_low = lines[idx].lower()
        nxt = lines[idx + 1]
        if not _PURE_NUMERIC_LINE_RE.match(nxt) or not _MONEY_VAL_RE.search(nxt):
            continue
        prev_is_hdr = idx > 0 and bool(_SUMMARY_HEADER_TOKEN_RE.search(lines[idx - 1])) and not _MONEY_VAL_RE.search(lines[idx - 1])
        next_is_num = idx + 2 < len(lines) and bool(_PURE_NUMERIC_LINE_RE.match(lines[idx + 2]))
        if prev_is_hdr or next_is_num:
            continue
        if explicit_open is None and re.match(r"^(?:opening\s*balance|brought\s*forward)\b", cur_low):
            explicit_open = _try_parse_sbi_amount(_MONEY_VAL_RE.search(nxt).group(1))
        elif explicit_close is None and re.match(r"^(?:closing\s*balance|carried\s*forward)\b", cur_low):
            explicit_close = _try_parse_sbi_amount(_MONEY_VAL_RE.search(nxt).group(1))

    return explicit_open, explicit_close


class SbiBankAdapter(BaseBankAdapter):
    BANK_NAME = "SBI"
    PARSER_VERSION = "2.2.0"

    def can_parse(self, content: bytes, filename: str) -> bool:
        fn = filename.lower()
        if fn.endswith(".csv"):
            try:
                sample = content[:4096].decode("utf-8", errors="ignore").upper()
                if "STATE BANK OF INDIA" in sample or "SBIN" in sample or "TXN DATE" in sample:
                    return True
            except Exception:
                pass
        elif fn.endswith(".pdf"):
            from .pdf_decryptor import safe_peek_pdf_text
            if is_demat_or_broker_document("", filename):
                return False
            is_encrypted, text = safe_peek_pdf_text(content, max_pages=2)
            if is_encrypted:
                return "sbi" in fn or "email_statement" in fn
            if text:
                if is_demat_or_broker_document(text, filename):
                    return False
                return "STATE BANK OF INDIA" in text or "SBIN" in text or "WWW.ONLINESBI.COM" in text or "sbi" in fn or "email_statement" in fn
        return ("sbi" in fn or "email_statement" in fn) and not is_demat_or_broker_document("", filename)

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

        for i, line in enumerate(lines[:30]):
            upper = line.upper()
            if "ACCOUNT NUMBER" in upper:
                m = re.search(r"(\d{9,18})", line)
                if m:
                    account_number = m.group(1)
            if "IFS CODE" in upper or "IFSC" in upper:
                m = re.search(r"(SBIN\d{7})", upper)
                if m:
                    ifsc_code = m.group(1)
            if "OPENING BALANCE" in upper:
                m = re.search(r"(-?[\d,]+\.\d{2})", line)
                if m:
                    try:
                        opening_balance = parse_amount(m.group(1))
                    except InvalidAmountError:
                        pass
            if "TXN DATE" in upper and "DESCRIPTION" in upper:
                header_index = i
                break

        if header_index == -1:
            header_index = 0

        reader = csv.reader(lines[header_index:])
        header = None
        transactions: List[ParsedTransactionItem] = []
        raw_row_idx = 0
        max_csv_rows = MAX_CSV_ROWS
        parsing_errors: List[str] = []

        for row in reader:
            if not row or not any(row):
                continue
            if header is None:
                header = [h.strip().upper() for h in row]
                continue

            raw_row_idx += 1
            if raw_row_idx > max_csv_rows:
                return self._build_empty_failure(
                    filename,
                    file_hash,
                    f"CSV statement exceeds maximum allowed limit of {max_csv_rows} rows.",
                    error_code="ROW_LIMIT_EXCEEDED",
                )
            row_dict = {header[idx]: (row[idx].strip() if idx < len(row) else "") for idx in range(len(header))}

            txn_date_str = (
                row_dict.get("TXN DATE")
                or row_dict.get("DATE")
                or (row[0].strip() if len(row) > 0 else "")
            )
            parsed_d = parse_date(txn_date_str)
            if not parsed_d:
                if is_malformed_date_token(txn_date_str):
                    parsing_errors.append(f"Row {raw_row_idx}: Invalid transaction date '{txn_date_str}'.")
                continue

            val_date_str = row_dict.get("VALUE DATE") or txn_date_str
            val_d = parse_date(val_date_str) or parsed_d

            narration = sanitize_csv_cell(
                row_dict.get("DESCRIPTION")
                or row_dict.get("PARTICULARS")
                or row_dict.get("NARRATION")
                or (row[2].strip() if len(row) > 2 else "")
            )
            ref_no = sanitize_csv_cell(
                row_dict.get("REF NO./CHEQUE NO.")
                or row_dict.get("REF NO")
                or row_dict.get("CHEQUE NO.")
                or (row[3].strip() if len(row) > 3 else "")
            )
            if (not ref_no or ref_no == "-") and narration:
                ref_no = extract_transaction_reference(narration)

            debit_str = (
                row_dict["DEBIT"]
                if "DEBIT" in row_dict
                else (row[5].strip() if len(row) > 5 else "")
            )
            credit_str = (
                row_dict["CREDIT"]
                if "CREDIT" in row_dict
                else (row[6].strip() if len(row) > 6 else "")
            )
            bal_str = (
                row_dict["BALANCE"]
                if "BALANCE" in row_dict
                else (row[7].strip() if len(row) > 7 else "")
            )

            try:
                debit_amt = parse_amount(debit_str)
                credit_amt = parse_amount(credit_str)
                bal_clean = bal_str.strip()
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

            clean_narration = " ".join(narration.split())
            sanitized_row = [sanitize_csv_cell(c) for c in row]
            transactions.append(
                ParsedTransactionItem(
                    transaction_date=parsed_d,
                    value_date=val_d,
                    amount=amount,
                    direction=direction,
                    original_narration=clean_narration,
                    normalized_narration=clean_narration,
                    transaction_reference=ref_no if ref_no else None,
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
            err_msg = "No valid transactions parsed from SBI CSV."
            if parsing_errors:
                err_msg += f" Encountered {len(parsing_errors)} malformed amount error(s)."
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
            for page in doc:
                full_text += page.get_text() + "\n"

            if is_demat_or_broker_document(full_text, filename):
                return self._build_empty_failure(
                    filename,
                    file_hash,
                    "Document appears to be a non-bank demat, depository, or broker statement.",
                    error_code="NON_BANK_INVESTMENT_DOCUMENT",
                )

            account_number = None
            m_acc = re.search(r"Account\s+Number\s*[:\-]?\s*(\d{9,18})", full_text, re.IGNORECASE)
            if m_acc:
                account_number = m_acc.group(1)
            else:
                m_masked_acc = re.search(
                    r"(?:Account\s*(?:Number|No\.?)|A/?c\s*(?:Number|No\.?))\s*[:\-]?\s*[X*\d\-]{3,20}(\d{4})\b",
                    full_text,
                    re.IGNORECASE,
                )
                if m_masked_acc:
                    account_number = m_masked_acc.group(1)

            ifsc = None
            m_ifsc = re.search(r"(SBIN\d{7})", full_text, re.IGNORECASE)
            if m_ifsc:
                ifsc = m_ifsc.group(1).upper()

            # Parse lines and stitch multi-line narrations
            lines = full_text.splitlines()
            transactions: List[ParsedTransactionItem] = []
            current_tx: Optional[Dict[str, Any]] = None
            raw_idx = 0

            # Line pattern: starts with date e.g. 01/11/2026 or 01-Nov-2026
            txn_line_re = re.compile(
                r"^(\d{2}[/\-][A-Za-z0-9]{2,3}[/\-]\d{2,4})\s+"
                r"(\d{2}[/\-][A-Za-z0-9]{2,3}[/\-]\d{2,4})?\s*(.*)$"
            )

            for line in lines:
                s_line = line.strip()
                if not s_line:
                    continue

                m = txn_line_re.match(s_line)
                if m:
                    # Check if line contains numbers at the end (amounts/balances)
                    tokens = s_line.split()
                    date_val = parse_date(tokens[0])
                    if date_val:
                        # Finalize previous transaction if in-flight
                        if current_tx:
                            tx_item = self._finalize_pdf_tx(current_tx)
                            if tx_item:
                                transactions.append(tx_item)
                            current_tx = None

                        raw_idx += 1
                        current_tx = {
                            "date": date_val,
                            "value_date": parse_date(tokens[1]) if len(tokens) > 1 else date_val,
                            "narration_parts": [],
                            "raw_tokens": tokens,
                            "raw_idx": raw_idx,
                            "full_line": s_line,
                        }
                        continue

                if current_tx:
                    upper_s = s_line.upper()
                    if any(
                        k in upper_s
                        for k in (
                            "STATEMENT SUMMARY",
                            "STATEMENT PERIOD",
                            "OPENING BALANCE",
                            "CLOSING BALANCE",
                            "BROUGHT FORWARD",
                            "CARRIED FORWARD",
                            "END OF STATEMENT",
                            "STATE BANK OF INDIA",
                            "TXN DATE",
                            "VALUE DATE",
                            "PAGE ",
                            "TOTAL ",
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
                if is_non_financial_document(full_text):
                    return self._build_empty_failure(
                        filename,
                        file_hash,
                        f"Document '{filename}' appears to be a non-financial document (terms & conditions, schedule of charges, or brochure) rather than an account statement.",
                        error_code="NON_FINANCIAL_DOCUMENT",
                    )
                # Try PyMuPDF structured table extractor first (handles bordered YONO SBI PDFs reliably)
                from .base_adapter import extract_pdf_table_transactions
                table_txs = extract_pdf_table_transactions(doc, parse_date, parse_amount, InvalidAmountError)
                if table_txs:
                    tbl_open, tbl_close = _extract_sbi_opening_closing_balances(full_text)
                    tbl_rep_credits, tbl_rep_debits = extract_pdf_reported_summary_totals(full_text)
                    return self.finalize_statement_parse(
                        filename=filename,
                        file_hash=file_hash,
                        bank_name=self.BANK_NAME,
                        account_number_masked=f"******{account_number[-4:]}" if account_number else None,
                        account_type=detect_account_type_from_text(full_text),
                        transactions=table_txs,
                        explicit_opening_balance=tbl_open,
                        explicit_closing_balance=tbl_close,
                        reported_total_credits=tbl_rep_credits,
                        reported_total_debits=tbl_rep_debits,
                        ifsc_code=ifsc,
                    )
                # Fall back to vertical cell layout (standard in SBI YONO e-statements)
                return self._parse_vertical_pdf(doc, filename, file_hash, account_number, ifsc)

            explicit_open, explicit_close = _extract_sbi_opening_closing_balances(full_text)

            rep_credits, rep_debits = extract_pdf_reported_summary_totals(full_text)

            return self.finalize_statement_parse(
                filename=filename,
                file_hash=file_hash,
                bank_name=self.BANK_NAME,
                account_number_masked=f"******{account_number[-4:]}" if account_number else None,
                account_type=detect_account_type_from_text(full_text),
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
        combined_text = tx_dict["full_line"] + " " + " ".join(tx_dict["narration_parts"])
        tokens = combined_text.split()

        # Find monetary numbers from the end of tokens: balance, credit/debit
        # Strictly requires .dd format and rejects bare/9+-digit integers (e.g. UPI RRNs)
        numeric_tokens: List[Decimal] = []
        slot_dirs: List[Optional[str]] = []
        pending_slot_dir: Optional[str] = None
        saw_debit_dash = False
        saw_credit_dash = False
        for tok in reversed(tokens):
            tok_up = tok.upper()
            if tok_up in ("CR", "CR.", "(CR)", "(CR.)", "DR", "DR.", "(DR)", "(DR.)"):
                pending_slot_dir = "CREDIT" if "CR" in tok_up else "DEBIT"
                continue
            if tok_up in ("INR", "RS", "RS.", "₹"):
                continue
            if tok in ("-", "--", "NIL", "Nil", "N/A", "NA", "0"):
                if len(numeric_tokens) == 1:
                    saw_credit_dash = True
                    pending_slot_dir = None
                    continue
                if len(numeric_tokens) == 2:
                    saw_debit_dash = True
                    break
                if numeric_tokens:
                    break
                pending_slot_dir = None
                continue

            val = parse_strict_pdf_money_token(tok)
            if val is not None:
                inline_slot_dir = pending_slot_dir
                if inline_slot_dir is None:
                    if re.search(r"(?i)CR\.?\)?$", tok_up):
                        inline_slot_dir = "CREDIT"
                    elif re.search(r"(?i)DR\.?\)?$", tok_up):
                        inline_slot_dir = "DEBIT"
                pending_slot_dir = None
                numeric_tokens.append(val)
                slot_dirs.append(inline_slot_dir)
                if len(numeric_tokens) >= 3:
                    break
            else:
                if numeric_tokens:
                    break
                pending_slot_dir = None

        if not numeric_tokens:
            return None

        clean_narration = " ".join(self._strip_trailing_amount_tokens(tokens[1:])).strip() or " ".join(tokens).strip()
        upper_text = clean_narration.upper()
        dir_ambig = False
        dir_conf = 1.0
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
            elif deb > Decimal("0.00") and cred > Decimal("0.00"):
                amt = cred if cred >= deb else deb
                direction = "CREDIT" if cred >= deb else "DEBIT"
                dir_ambig = True
                dir_conf = 0.0
                dir_reason = "BOTH_DEBIT_AND_CREDIT_POSITIVE"
            else:
                return None
        else:
            if len(numeric_tokens) < 2:
                return None
            bal = numeric_tokens[0]
            amt = numeric_tokens[1]
            tx_slot_dir = slot_dirs[1] if len(slot_dirs) >= 2 else None
            if saw_debit_dash:
                direction = "CREDIT"
                dir_reason = "EXPLICIT_CREDIT_COLUMN"
            elif saw_credit_dash:
                direction = "DEBIT"
                dir_reason = "EXPLICIT_DEBIT_COLUMN"
            elif tx_slot_dir == "DEBIT":
                direction = "DEBIT"
                dir_reason = "EXPLICIT_DR_TOKEN"
            elif tx_slot_dir == "CREDIT":
                direction = "CREDIT"
                dir_reason = "EXPLICIT_CR_TOKEN"
            elif any(k in upper_text for k in ["ATM", "WDL", "WITHDRAWAL", "POS", "PURCHASE", "TRANSFER TO", "TO TRANSFER", "PAID TO", "BILLPAY", "CREDIT CARD"]):
                direction = "DEBIT"
                dir_conf = 0.85
                dir_reason = "NARRATION_DEBIT_CUE"
            elif any(k in upper_text for k in ["TRANSFER FROM", "BY TRANSFER", "SALARY", "INTEREST", "DIVIDEND", "REFUND", "DEPOSIT"]):
                direction = "CREDIT"
                dir_conf = 0.85
                dir_reason = "NARRATION_CREDIT_CUE"
            elif "CREDIT" in upper_text and "CREDIT CARD" not in upper_text:
                direction = "CREDIT"
                dir_conf = 0.80
                dir_reason = "NARRATION_CREDIT_CUE"
            else:
                direction = "DEBIT"
                dir_conf = 0.0
                dir_reason = "AMBIGUOUS_VISUAL_LINE"
                dir_ambig = True

        ref_no = extract_transaction_reference(combined_text)

        return ParsedTransactionItem(
            transaction_date=tx_dict["date"],
            value_date=tx_dict["value_date"] or tx_dict["date"],
            amount=abs(amt),
            direction=direction,
            original_narration=combined_text,
            normalized_narration=clean_narration,
            transaction_reference=ref_no,
            balance_after_transaction=bal,
            raw_row_index=tx_dict["raw_idx"],
            direction_confidence=dir_conf,
            direction_reason=dir_reason,
            requires_review=dir_ambig,
            raw_metadata={
                "raw_row_index": tx_dict["raw_idx"],
                "raw_line": combined_text,
                **({"direction_ambiguous": True} if dir_ambig else {}),
            },
        )

    def _parse_vertical_pdf(
        self,
        doc: pymupdf.Document,
        filename: str,
        file_hash: str,
        account_number: Optional[str] = None,
        ifsc: Optional[str] = None,
    ) -> StatementParseResult:
        full_text = ""
        for page in doc:
            full_text += page.get_text() + "\n"

        if not account_number:
            m_acc = re.search(r"Account\s+Number\s*[:\n\s]+(\d{9,18})", full_text, re.IGNORECASE)
            if m_acc:
                account_number = m_acc.group(1)
            else:
                m2 = re.search(r"(\d{11})\s+(?:LOTUS|SAVING)", full_text, re.IGNORECASE)
                if m2:
                    account_number = m2.group(1)

        if not ifsc:
            m_ifsc = re.search(r"(SBIN\d{7})", full_text, re.IGNORECASE)
            if m_ifsc:
                ifsc = m_ifsc.group(1).upper()

        date_re = re.compile(
            r"^(?:\d{2}[/\-]\d{2}[/\-]\d{2,4}|\d{2}[/\-\s][A-Za-z]{3}[/\-\s]\d{2,4})$"
        )
        num_re = re.compile(
            r"^-?(?:₹|RS\.?|INR)?\s*(?:\d{1,3}(?:,\d{2,3})+|\d{1,8})\.\d{2}(?:\s*(?:CR|DR)\.?)?$",
            re.IGNORECASE,
        )

        transactions: List[ParsedTransactionItem] = []
        raw_row_idx = 0

        for p_no in range(doc.page_count):
            text = doc[p_no].get_text()
            lines = [l.strip() for l in text.splitlines() if l.strip()]

            i = 0
            while i < len(lines):
                if date_re.match(lines[i]):
                    d_str = lines[i]
                    if (
                        p_no == 0
                        and "Account open Date" in text
                        and i < 40
                        and i > 0
                        and "account open date" in lines[i - 1].lower()
                    ):
                        i += 1
                        continue

                    parsed_d = parse_date(d_str)
                    i += 1

                    val_d = parsed_d
                    if i < len(lines) and date_re.match(lines[i]):
                        val_d = parse_date(lines[i]) or parsed_d
                        i += 1

                    item_lines = []
                    while i < len(lines):
                        if date_re.match(lines[i]):
                            break
                        line_low = lines[i].lower()
                        if any(
                            stop in line_low
                            for stop in (
                                "statement summary",
                                "page no",
                                "please do not share",
                                "opening balance",
                                "closing balance",
                                "total debit",
                                "total credit",
                                "computer generated",
                                "system generated",
                                "legends",
                            )
                        ):
                            break
                        item_lines.append(lines[i])
                        i += 1

                    clean_tokens = [tok for tok in item_lines if tok not in ('( )', 'Page no.')]

                    bal_idx = -1
                    bal = None
                    for idx in range(len(clean_tokens) - 1, -1, -1):
                        if num_re.match(clean_tokens[idx]):
                            bal_idx = idx
                            bal = parse_amount(clean_tokens[idx])
                            break

                    if bal_idx != -1 and bal_idx >= 1:
                        amt_indices = [k for k in range(bal_idx) if num_re.match(clean_tokens[k])]
                        dir_ambig = False
                        dir_conf = 1.0
                        dir_reason = "EXPLICIT"
                        amt = Decimal("0.00")
                        direction = "DEBIT"
                        narration_end = bal_idx

                        if len(amt_indices) >= 2 and amt_indices[-1] == bal_idx - 1 and amt_indices[-2] == bal_idx - 2:
                            # Classic 3-numeric layout: [..., debit, credit, balance]
                            cr_tok = clean_tokens[bal_idx - 1]
                            dr_tok = clean_tokens[bal_idx - 2]
                            credit = parse_amount(cr_tok)
                            debit = parse_amount(dr_tok)
                            narration_end = bal_idx - 2
                            if credit > Decimal("0.00") and debit == Decimal("0.00"):
                                direction = "CREDIT"
                                amt = credit
                                dir_reason = "EXPLICIT_CREDIT_COLUMN"
                            elif debit > Decimal("0.00") and credit == Decimal("0.00"):
                                direction = "DEBIT"
                                amt = debit
                                dir_reason = "EXPLICIT_DEBIT_COLUMN"
                            elif credit > Decimal("0.00") and debit > Decimal("0.00"):
                                direction = "CREDIT" if credit >= debit else "DEBIT"
                                amt = credit if credit >= debit else debit
                                dir_ambig = True
                                dir_conf = 0.0
                                dir_reason = "BOTH_DEBIT_AND_CREDIT_POSITIVE"
                        elif len(amt_indices) >= 1 and amt_indices[-1] >= bal_idx - 2:
                            # Single numeric amount before balance (dash placeholder '-' or omitted blank cell)
                            idx_a = amt_indices[-1]
                            amt = parse_amount(clean_tokens[idx_a])
                            upper_cell = clean_tokens[idx_a].upper()
                            narration_end = idx_a
                            if idx_a == bal_idx - 1 and bal_idx >= 2 and clean_tokens[bal_idx - 2] in ("-", "--", "NIL", "0"):
                                direction = "CREDIT"
                                dir_reason = "EXPLICIT_CREDIT_COLUMN"
                                narration_end = bal_idx - 2
                            elif idx_a == bal_idx - 2 and clean_tokens[bal_idx - 1] in ("-", "--", "NIL", "0"):
                                direction = "DEBIT"
                                dir_reason = "EXPLICIT_DEBIT_COLUMN"
                                narration_end = bal_idx - 2
                            elif "DR" in upper_cell:
                                direction = "DEBIT"
                                dir_reason = "EXPLICIT_DR_TOKEN"
                            elif "CR" in upper_cell:
                                direction = "CREDIT"
                                dir_reason = "EXPLICIT_CR_TOKEN"
                            else:
                                narr_upper = " ".join(clean_tokens[:idx_a]).upper()
                                if any(k in narr_upper for k in ("UPI/DR", "WDL TFR", "TO TRANSFER", "WITHDRAWAL", "POS ", "POS/", "ATM ", "DEBIT")):
                                    direction = "DEBIT"
                                    dir_conf = 0.96
                                    dir_reason = "NARRATION_DEBIT_CUE"
                                elif any(k in narr_upper for k in ("UPI/CR", "DEP TFR", "BY TRANSFER", "SALARY", "DIVIDEND", "INTEREST", "REFUND", "DEPOSIT")) or (
                                    "CREDIT" in narr_upper and "CREDIT CARD" not in narr_upper
                                ):
                                    direction = "CREDIT"
                                    dir_conf = 0.96
                                    dir_reason = "NARRATION_CREDIT_CUE"
                                elif idx_a == bal_idx - 1:
                                    # Single-amount vertical row without column/narration cue is always ambiguous
                                    # (even when bal == amt, e.g. opening bal = 2*amt - amt).
                                    direction = "CREDIT"
                                    dir_ambig = True
                                    dir_conf = 0.0
                                    dir_reason = "AMBIGUOUS_SINGLE_AMOUNT_COLUMN"
                                else:
                                    dir_ambig = True
                                    dir_conf = 0.0
                                    dir_reason = "AMBIGUOUS_SINGLE_AMOUNT_COLUMN"

                        ref_no = None
                        if narration_end >= 1 and clean_tokens[narration_end - 1] not in ("-", "--"):
                            cand_ref = clean_tokens[narration_end - 1]
                            if re.match(r"^(?:[A-Z0-9]{6,24}|\d{6,20})$", cand_ref):
                                ref_no = cand_ref

                        narration_tokens = clean_tokens[:narration_end]
                        if narration_end >= 1 and clean_tokens[narration_end - 1] in ("-", "--"):
                            narration_tokens = clean_tokens[:narration_end - 1]

                        narration = " ".join(narration_tokens).strip()
                        if not ref_no and narration:
                            ref_no = extract_transaction_reference(narration)

                        if amt > Decimal("0.00"):
                            raw_row_idx += 1
                            transactions.append(
                                ParsedTransactionItem(
                                    transaction_date=parsed_d,
                                    value_date=val_d,
                                    amount=amt,
                                    direction=direction,
                                    original_narration=narration,
                                    normalized_narration=narration,
                                    transaction_reference=ref_no,
                                    balance_after_transaction=bal,
                                    raw_row_index=raw_row_idx,
                                    direction_confidence=dir_conf,
                                    direction_reason=dir_reason,
                                    requires_review=dir_ambig,
                                    raw_metadata={
                                        "raw_row_index": raw_row_idx,
                                        "raw_tokens": clean_tokens,
                                        **({"direction_ambiguous": True} if dir_ambig else {}),
                                    },
                                )
                            )
                else:
                    i += 1

        if not transactions:
            if is_non_financial_document(full_text):
                return self._build_empty_failure(
                    filename,
                    file_hash,
                    f"Document '{filename}' appears to be a non-financial document (terms & conditions, schedule of charges, or brochure) rather than an account statement.",
                    error_code="NON_FINANCIAL_DOCUMENT",
                )
            return self._build_empty_failure(filename, file_hash, "No valid transactions parsed from SBI PDF.")

        v_open, v_close = _extract_sbi_opening_closing_balances(full_text)

        v_rep_credits, v_rep_debits = extract_pdf_reported_summary_totals(full_text)

        return self.finalize_statement_parse(
            filename=filename,
            file_hash=file_hash,
            bank_name=self.BANK_NAME,
            account_number_masked=f"******{account_number[-4:]}" if account_number else None,
            account_type=detect_account_type_from_text(full_text),
            transactions=transactions,
            explicit_opening_balance=v_open,
            explicit_closing_balance=v_close,
            reported_total_credits=v_rep_credits,
            reported_total_debits=v_rep_debits,
            ifsc_code=ifsc,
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
