"""
Financial Calculation Engine - Base Bank Adapter
Defines interface for all bank statement parsers, unified account type detection,
and non-financial document classification.
"""

import re
from abc import ABC, abstractmethod
from decimal import Decimal, InvalidOperation
from typing import Optional, List, Dict, Any, Tuple

from ..core.validators import today_ist
from .models import StatementParseResult, StatementMetadata, ParsedTransactionItem
from .statement_validator import validate_statement_math
from ..core.text_encoding import decode_csv_bytes, MAX_CSV_ROWS as _DEFAULT_MAX_CSV_ROWS

MAX_CSV_ROWS = _DEFAULT_MAX_CSV_ROWS
from ..investment_ingestion.base_adapter import sanitize_csv_text_cell

_CSV_FORMULA_TRIGGER_PREFIXES = ("=", "+", "-", "@", "\t", "\r")
_MALFORMED_DATE_CANDIDATE_RE = re.compile(
    r"^(?:\d{1,4}[/.\-]\d{1,2}[/.\-]\d{1,4}|\d{1,2}[-/\s][A-Za-z]{3,9}[-/\s]\d{2,4})$"
)


_PDF_TOTAL_CREDITS_RE = re.compile(
    r"(?im)(?:^|\b)(?:total\s+(?!count\b|no\b|nos\b|txns?\b|transactions?\b)"
    r"(?:credits?|deposits?|credit\s+amount|cr\.?\s*(?:amt|amount|total)?)|credits?\s+total)"
    r"(?:\s*\([^)]*\))?\s*(?:[:=\-]|\s{2,})\s*(?:rs\.?|inr|₹)?\s*([0-9,]+\.\d{2})\b"
)
_PDF_TOTAL_DEBITS_RE = re.compile(
    r"(?im)(?:^|\b)(?:total\s+(?!count\b|no\b|nos\b|txns?\b|transactions?\b)"
    r"(?:debits?|withdrawals?|debit\s+amount|dr\.?\s*(?:amt|amount|total)?)|debits?\s+total)"
    r"(?:\s*\([^)]*\))?\s*(?:[:=\-]|\s{2,})\s*(?:rs\.?|inr|₹)?\s*([0-9,]+\.\d{2})\b"
)
_PDF_MONEY_TOKEN_RE = re.compile(r"(?:rs\.?|inr|₹)?\s*([0-9,]+\.\d{2})\b", re.IGNORECASE)


def _parse_summary_decimal(raw: str) -> Optional[Decimal]:
    try:
        val = Decimal(raw.replace(",", "").strip())
        return val if val >= Decimal("0.00") else None
    except (InvalidOperation, ValueError):
        return None


def extract_pdf_reported_summary_totals(full_text: str) -> Tuple[Optional[Decimal], Optional[Decimal]]:
    """
    Extracts explicitly printed statement summary totals (Total Credits / Deposits and
    Total Debits / Withdrawals) from PDF text when present.
    Returns (None, None) if not printed; distinguishes explicit 0.00 from missing totals.
    """
    if not full_text:
        return None, None

    reported_credits: Optional[Decimal] = None
    reported_debits: Optional[Decimal] = None

    cr_matches = list(_PDF_TOTAL_CREDITS_RE.finditer(full_text))
    if cr_matches:
        reported_credits = _parse_summary_decimal(cr_matches[-1].group(1))

    dr_matches = list(_PDF_TOTAL_DEBITS_RE.finditer(full_text))
    if dr_matches:
        reported_debits = _parse_summary_decimal(dr_matches[-1].group(1))

    if reported_credits is None or reported_debits is None:
        lines = [ln.strip() for ln in full_text.splitlines() if ln.strip()]
        for idx, line in enumerate(lines[:-1]):
            low = line.lower()
            if "opening" in low and "closing" in low and "debit" in low and "credit" in low:
                # Tabular HDFC/SBI style summary row:
                # Opening Balance   Dr Count   Cr Count   Debits   Credits   Closing Bal
                next_line = lines[idx + 1]
                nums = [_parse_summary_decimal(m.group(1)) for m in _PDF_MONEY_TOKEN_RE.finditer(next_line)]
                nums = [n for n in nums if n is not None]
                if len(nums) >= 4:
                    debit_pos = low.find("debit")
                    credit_pos = low.find("credit")
                    if reported_debits is None and reported_credits is None:
                        if debit_pos < credit_pos:
                            reported_debits = nums[-3]
                            reported_credits = nums[-2]
                        else:
                            reported_credits = nums[-3]
                            reported_debits = nums[-2]
                    break

    return reported_credits, reported_debits


def sanitize_csv_cell(val: Optional[str]) -> str:
    """Sanitizes text cells against CSV formula injection while preserving valid numeric inputs."""
    if val is None:
        return ""
    raw_str = str(val)
    has_leading_control = raw_str.startswith(("\t", "\r"))
    cleaned, _ = sanitize_csv_text_cell(raw_str)
    if has_leading_control or raw_str.lstrip().startswith(("=", "@")):
        while cleaned and cleaned[0] in _CSV_FORMULA_TRIGGER_PREFIXES:
            cleaned = cleaned.lstrip("=+-@\t\r").strip()
    else:
        while cleaned and cleaned[0] in ("=", "@", "\t", "\r"):
            cleaned = cleaned.lstrip("=@\t\r").strip()
        while cleaned and cleaned[0] in ("+", "-"):
            next_cleaned, disarmed = sanitize_csv_text_cell(cleaned)
            if not disarmed:
                break
            cleaned = next_cleaned
    return cleaned


def is_malformed_date_token(raw: Optional[str]) -> bool:
    """Returns True when a cell looks like an explicit date string that failed date parsing."""
    if not raw:
        return False
    s = str(raw).strip()
    if not s:
        return False
    first_tok = s.split()[0]
    return bool(_MALFORMED_DATE_CANDIDATE_RE.match(s) or _MALFORMED_DATE_CANDIDATE_RE.match(first_tok))


_TX_ROW_DATE_PREFIX_RE = re.compile(
    r"^\s*(?:\d{1,4}\s+)?(?:\d{1,2}[/.\-](?:\d{1,2}|[A-Za-z]{3,9})[/.\-]\d{2,4}|\d{4}-\d{2}-\d{2})\b"
)
_TX_NARRATION_LINE_RE = re.compile(
    r"(?:\bUPI/|\bIMPS/|\bNEFT/|\bRTGS/|\bPOS/|\bBY\s+TRANSFER\b|\bTO\s+TRANSFER\b|\bWDL\s+TFR\b|\bDEP\s+TFR\b)",
    re.IGNORECASE,
)


def _extract_statement_header_block(text: str, max_lines: int = 35) -> str:
    """
    Extracts only the top statement metadata/header lines before transaction rows start,
    preventing transaction narrations (e.g. 'CRED CREDIT CARD', 'SBI CARD', 'EMI') from
    misclassifying a Savings/Current account statement as a Credit Card or Loan.
    """
    header_lines: List[str] = []
    for raw_line in str(text).splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if header_lines and _TX_ROW_DATE_PREFIX_RE.match(line):
            break
        if _TX_NARRATION_LINE_RE.search(line):
            continue
        header_lines.append(line)
        if len(header_lines) >= max_lines:
            break
    return "\n".join(header_lines) if header_lines else str(text)[:2000]


def detect_account_type_from_text(text: Optional[str]) -> str:
    """
    Detects the bank account type from statement header/metadata text.
    Returns: 'CREDIT_CARD', 'CURRENT', 'OVERDRAFT', 'LOAN', 'SALARY', or 'SAVINGS'.
    """
    if not text:
        return "SAVINGS"
    header_upper = _extract_statement_header_block(text).upper()

    has_strong_cc_billing = any(
        k in header_upper
        for k in (
            "CREDIT CARD STATEMENT",
            "MINIMUM AMOUNT DUE",
            "TOTAL AMOUNT DUE",
            "PAYMENT DUE DATE",
            "CREDIT LIMIT",
            "AVAILABLE CREDIT",
        )
    )
    has_explicit_deposit = any(
        k in header_upper
        for k in (
            "SAVINGS ACCOUNT",
            "SAVINGS BANK",
            "SAVING ACCOUNT",
            "REGULAR SB",
            "SB A/C",
            "SB ACCOUNT",
            "SB ACC",
            "CURRENT ACCOUNT",
            "CURRENT A/C",
            "CURRENT ACC",
            "SALARY ACCOUNT",
            "CORPORATE SALARY",
            "SALARY SB",
        )
    )

    if has_strong_cc_billing and not has_explicit_deposit:
        return "CREDIT_CARD"
    if not has_explicit_deposit and any(k in header_upper for k in ("CREDIT CARD", "CARD STATEMENT", "SBI CARD")):
        return "CREDIT_CARD"
    if any(k in header_upper for k in ("CURRENT ACCOUNT", "CURRENT A/C", "CURRENT ACC", "CA A/C")) or re.search(
        r"\bCA\s*[-:]", header_upper
    ):
        return "CURRENT"
    if any(k in header_upper for k in ("OVERDRAFT", "OD A/C", "CASH CREDIT", "OD ACCOUNT")) or re.search(
        r"\bOD\s*[-:]", header_upper
    ):
        return "OVERDRAFT"
    if any(k in header_upper for k in ("LOAN ACCOUNT", "TERM LOAN", "HOME LOAN", "PERSONAL LOAN", "AUTO LOAN")):
        return "LOAN"
    if any(k in header_upper for k in ("SALARY ACCOUNT", "CORPORATE SALARY", "SALARY SB")):
        return "SALARY"
    if any(k in header_upper for k in ("SAVINGS", "SAVING", "REGULAR SB", "SAVINGS BANK", "SB A/C", "SB ACC")) or re.search(
        r"\bSB\s*[-:]", header_upper
    ):
        return "SAVINGS"
    return "SAVINGS"


NON_FINANCIAL_KEYWORDS = [
    "TERMS AND CONDITIONS",
    "TERMS & CONDITIONS",
    "SCHEDULE OF CHARGES",
    "TARIFF",
    "BROCHURE",
    "USER GUIDE",
    "PRIVACY POLICY",
    "WELCOME KIT",
    "PRODUCT GUIDE",
    "APPLICATION FORM",
    "DISCLOSURE",
    "FEATURES AND BENEFITS",
    "MOST IMPORTANT TERMS",
    "MITC",
    "FEE SCHEDULE",
    "INTEREST RATES",
    "IMPORTANT NOTICE",
    "CUSTOMER COPY",
    "OFFER DOCUMENT",
    "SERVICE CHARGES",
    "GUIDELINES",
    "USER MANUAL",
    "BENEFITS AND PRIVILEGES",
    "REWARD POINTS PROGRAM",
    "FAQ",
    "FAQS",
    "FREQUENTLY ASKED QUESTIONS",
    "POLICY DOCUMENT",
    "AGREEMENT",
]

STATEMENT_INDICATORS = [
    "STATEMENT OF ACCOUNT",
    "STATEMENT FOR ACCOUNT",
    "ACCOUNT STATEMENT",
    "STATEMENT FROM",
    "E-STATEMENT",
    "ESTATEMENT",
    "A/C STATEMENT",
    "STATEMENT SUMMARY",
    "ACCOUNT SUMMARY",
    "ACCOUNT DETAILS",
    "ACCOUNT ACTIVITY",
    "STATEMENT PERIOD",
    "PASSBOOK",
    "TRANSACTION DETAILS",
    "TRANSACTION HISTORY",
    "CLOSING BALANCE",
    "OPENING BALANCE",
    "CLOSING BAL",
    "OPENING BAL",
]


_DEMAT_BROKER_FILENAME_RE = re.compile(
    r"(?:^|[-_])(?:sot|funds|securities|pnl|taxpnl|tradebook|holdings)\.pdf$"
    r"|(?:^|[-_])120\d{13}(?:[-_.]|$)"
    r"|^[a-z]{2,3}\d{3,5}-(?:account|ledger|contract)\.pdf$",
    re.IGNORECASE,
)

_STRONG_DEMAT_PHRASES = (
    "CENTRAL DEPOSITORY SERVICES",
    "NATIONAL SECURITIES DEPOSITORY",
    "MONTHLY DEMAT TRANSACTION WITH HOLDING",
    "IRREVERSIBLE DELIVERY OUT INSTRUCTION",
    "EARLY PAY-IN",
    "SEGREGATION AND MONITORING OF COLLATERAL",
    "CONSOLIDATED ACCOUNT STATEMENT",
)

_BROKER_BRANDS = (
    "ZERODHA BROKING",
    "REPORTSMAILER.ZERODHA",
    "GROWW INVEST TECH",
    "ANGEL ONE",
    "UPSTOX",
    "RKSV SECURITIES",
    "ICICI SECURITIES",
    "HDFC SECURITIES",
    "KOTAK SECURITIES",
)


def is_demat_or_broker_document(text: Optional[str], filename: str = "") -> bool:
    """
    Returns True when a document/filename is a Demat, Depository (CDSL/NSDL),
    or Stockbroker (Zerodha/BSE/NSE) statement rather than a bank cash ledger.
    Requires structural depository/broker evidence so normal bank UPI/NEFT narrations
    mentioning a broker name are never misclassified.
    """
    fn = str(filename or "").strip()
    if fn and _DEMAT_BROKER_FILENAME_RE.search(fn):
        return True

    if not text or len(str(text).strip()) < 20:
        return False

    upper = str(text).upper()
    if any(phrase in upper for phrase in _STRONG_DEMAT_PHRASES):
        return True

    has_bo_dp = ("BO ID" in upper and "DP ID" in upper) or bool(re.search(r"\b1208\d{12}\b", upper))
    has_isin = bool(re.search(r"\bIN[EF][0-9A-Z]{9}\b", upper))
    has_demat_terms = any(
        k in upper
        for k in ("DEMAT TRANSACTION", "HOLDING STATEMENT", "STATEMENT OF TRANSACTIONS", "FUNDS STATEMENT", "SECURITIES BALANCE")
    )
    if has_bo_dp and (has_isin or has_demat_terms or "ISIN" in upper):
        return True
    if has_isin and has_demat_terms:
        return True
    if any(b in upper for b in _BROKER_BRANDS) and (has_bo_dp or has_isin or has_demat_terms or "UCC" in upper):
        return True

    return False


def is_non_financial_document(text: Optional[str]) -> bool:
    """
    Checks if a document text contains terms/charges/brochures or general
    non-statement documentation rather than bank statement transaction data.
    Never discards statements that carry actual dated ledger rows and column headers,
    except when structural Demat/Broker markers prove the document is not a bank ledger.
    """
    if is_demat_or_broker_document(text):
        return True
    if not text or len(str(text).strip()) < 10:
        return False
    upper = str(text).upper()

    has_non_fin = any(k in upper for k in NON_FINANCIAL_KEYWORDS)
    has_account_ref = any(
        k in upper
        for k in ["ACCOUNT NUMBER", "ACCOUNT NO", "A/C NO", "AC NO", "A/C", "CRN:", "CIF", "CUST ID", "IFSC", "BRANCH"]
    )
    has_statement_data = any(k in upper for k in STATEMENT_INDICATORS) and has_account_ref
    has_tx_columns = any(
        k in upper
        for k in ["WITHDRAWAL", "DEPOSIT", "BALANCE", "TXN DATE", "TRAN DATE", "POST DATE", "VALUE DATE", "PARTICULARS", "CHQ NO", "CHEQUE NO", "DEBIT", "CREDIT"]
    )
    has_dated_rows = bool(
        re.search(
            r"\b(?:\d{1,2}[/.\-](?:\d{1,2}|[A-Za-z]{3,9})[/.\-]\d{2,4}|\d{1,2}\s+[A-Za-z]{3,9},?\s+\d{2,4}|\d{4}-\d{2}-\d{2})\b",
            upper,
        )
    )

    if has_statement_data or (has_tx_columns and has_dated_rows):
        return False
    if has_non_fin:
        return True
    if not has_tx_columns:
        return True
    return False


def extract_pdf_visual_lines(doc) -> List[str]:
    """
    Groups PyMuPDF words onto visual horizontal baselines using actual Y midpoints
    (avoiding fixed-bucket boundary splits) and sorts words left-to-right per line.
    """
    all_lines: List[str] = []
    for page in doc:
        try:
            words = page.get_text("words")
        except Exception:
            words = None

        if isinstance(words, list) and words and isinstance(words[0], (list, tuple)) and len(words[0]) >= 5:
            sorted_words = sorted(words, key=lambda w: ((float(w[1]) + float(w[3])) / 2.0, float(w[0])))
            rows: List[List] = []
            for w in sorted_words:
                y_mid = (float(w[1]) + float(w[3])) / 2.0
                if rows and abs(y_mid - rows[-1][0]) <= 4.5:
                    rows[-1][1].append(w)
                else:
                    rows.append([y_mid, [w]])
            for _, row_words in rows:
                row_words.sort(key=lambda w: float(w[0]))
                line = " ".join(str(w[4]).strip() for w in row_words if str(w[4]).strip())
                if line:
                    all_lines.append(line)
        else:
            page_txt = page.get_text() or ""
            for raw in page_txt.splitlines():
                stripped = raw.strip()
                if stripped:
                    all_lines.append(stripped)
    return all_lines


def extract_transaction_reference(text: Optional[str]) -> Optional[str]:
    """Unified transaction reference (UTR / RRN / NEFT / IMPS / Cheque) extractor across all adapters."""
    if not text:
        return None
    s = str(text)
    m_upi = re.search(r"UPI/(?:(?:P2M|P2P|P2A|DR|CR)/)?(\d{9,16})\b", s, re.IGNORECASE)
    if m_upi:
        return m_upi.group(1)
    m_12 = re.search(r"\b(\d{12})\b", s)
    if m_12:
        return m_12.group(1)
    m_tagged = re.search(
        r"(?:IMPS/|NEFT/|RTGS/|CMS/|UTR[:\s/-]*|RRN[:\s/-]*|CHQ[:\s/-]*)([A-Za-z0-9]{8,25})",
        s,
        re.IGNORECASE,
    )
    if m_tagged:
        return m_tagged.group(1)
    m_neft = re.search(r"\b(NEFT[A-Z0-9]{6,22}|IMPS/\d+|UPI/\d+)\b", s)
    if m_neft:
        return m_neft.group(1)
    return None


def _is_nested_bbox(inner_bbox: Tuple[float, float, float, float], outer_bbox: Tuple[float, float, float, float]) -> bool:
    ix0, iy0, ix1, iy1 = inner_bbox
    ox0, oy0, ox1, oy1 = outer_bbox
    return (
        ix0 >= ox0 - 2.0
        and iy0 >= oy0 - 2.0
        and ix1 <= ox1 + 2.0
        and iy1 <= oy1 + 2.0
        and (ix0 > ox0 + 1.0 or iy0 > oy0 + 1.0 or ix1 < ox1 - 1.0 or iy1 < oy1 - 1.0)
    )


def extract_pdf_table_transactions(doc, parse_date_fn, parse_amount_fn, invalid_amount_exc):
    """
    Extracts structured transaction items from PDF tables using PyMuPDF's table finder.
    Handles multi-page tables where headers only appear on page 1, multi-line cells,
    and both separate Debit/Credit columns or Amount + Dr/Cr columns.
    Returns a list of ParsedTransactionItem (empty list if no tabular data was matched).
    """
    from .models import ParsedTransactionItem

    transactions: List[ParsedTransactionItem] = []
    col_map: Optional[dict] = None
    expected_cols: Optional[int] = None
    raw_idx = 0

    def _map_headers(raw_row: List[Optional[str]]) -> Optional[dict]:
        headers = [" ".join(str(c or "").strip().upper().split()) for c in raw_row]
        mapped: dict = {}
        for idx, u in enumerate(headers):
            if not u:
                continue
            if any(k in u for k in ("VALUE DATE", "VAL DATE")):
                mapped.setdefault("value_date", idx)
            elif (
                any(k in u for k in ("TXN DATE", "TRAN DATE", "POST DATE", "POSTING DATE", "TRANSACTION DATE"))
                or ("DATE" in u and not any(ex in u for ex in ("VALUE", "VAL ", "DUE", "EXPIRY", "BIRTH", "PRINT", "GENERATED")))
            ):
                mapped.setdefault("date", idx)
            elif any(k in u for k in ("PARTICULAR", "NARRATION", "DESCRIPTION", "REMARK", "DETAIL")):
                mapped.setdefault("narration", idx)
            elif any(k in u for k in ("CHEQUE", "CHQ", "REF NO", "REFERENCE", "UTR")):
                mapped.setdefault("ref", idx)
            elif u in ("DR/CR", "CR/DR", "DR / CR", "CR / DR", "TYPE") or "DR/CR" in u or "CR/DR" in u:
                mapped.setdefault("type", idx)
            elif any(k in u for k in ("BALANCE", "CLOSING BAL", "RUNNING BAL")):
                mapped.setdefault("balance", idx)
            elif ("DEBIT" in u and "CREDIT" in u) or ("WITHDRAWAL" in u and "DEPOSIT" in u):
                mapped.setdefault("amount", idx)
            elif any(k in u for k in ("WITHDRAWAL", "DEBIT", "DR AMT", "DR AMOUNT")) or re.search(r"\bDR\.?\b", u):
                mapped.setdefault("debit", idx)
            elif any(k in u for k in ("DEPOSIT", "CREDIT", "CR AMT", "CR AMOUNT")) or re.search(r"\bCR\.?\b", u):
                mapped.setdefault("credit", idx)
            elif "AMOUNT" in u or u == "AMT":
                mapped.setdefault("amount", idx)

        if "date" not in mapped and "value_date" in mapped:
            mapped["date"] = mapped.pop("value_date")
        if "date" in mapped and ("debit" in mapped or "credit" in mapped or "amount" in mapped):
            return mapped
        return None

    for page in doc:
        if not hasattr(page, "find_tables"):
            break
        try:
            table_finder = page.find_tables()
            raw_tables = getattr(table_finder, "tables", None) or []
        except Exception:
            raw_tables = []

        # Filter out PyMuPDF nested inner/outer duplicate bounding boxes on the same page
        tables = []
        for idx_t, tbl in enumerate(raw_tables):
            bbox = getattr(tbl, "bbox", None)
            if bbox is not None:
                is_nested = any(
                    idx_o != idx_t
                    and getattr(other, "bbox", None) is not None
                    and _is_nested_bbox(bbox, other.bbox)
                    for idx_o, other in enumerate(raw_tables)
                )
                if is_nested:
                    continue
            tables.append(tbl)

        for tbl in tables:
            try:
                rows = tbl.extract() or []
            except Exception:
                continue

            for row in rows:
                if not row or not any(str(c or "").strip() for c in row):
                    continue
                cleaned_cells = [" ".join(str(c or "").replace("\xa0", " ").split()) for c in row]

                detected_map = _map_headers(cleaned_cells)
                if detected_map is not None:
                    col_map = detected_map
                    expected_cols = len(cleaned_cells)
                    continue

                if col_map is None:
                    continue

                if expected_cols and len(cleaned_cells) != expected_cols:
                    # Reject collapsed rows (fewer cells than header) so missing middle columns never shift Balance into Credit/Debit
                    if len(cleaned_cells) < expected_cols:
                        continue
                    max_idx = max(col_map.values())
                    if max_idx >= len(cleaned_cells):
                        continue

                row_upper = " ".join(cleaned_cells).upper()
                if any(
                    stop in row_upper
                    for stop in ("OPENING BALANCE", "CLOSING BALANCE", "BROUGHT FORWARD", "CARRIED FORWARD", "STATEMENT SUMMARY", "TOTAL DEBIT", "TOTAL CREDIT")
                ):
                    # Ensure we don't skip genuine transactions whose narration merely mentions balance
                    date_cell = cleaned_cells[col_map["date"]] if col_map["date"] < len(cleaned_cells) else ""
                    if not parse_date_fn(date_cell.split()[0] if date_cell else ""):
                        continue

                date_cell = cleaned_cells[col_map["date"]] if col_map["date"] < len(cleaned_cells) else ""
                parsed_d = parse_date_fn(date_cell)
                if not parsed_d and date_cell:
                    for tok in date_cell.split():
                        parsed_d = parse_date_fn(tok)
                        if parsed_d:
                            break
                if not parsed_d:
                    continue

                val_d = parsed_d
                if "value_date" in col_map and col_map["value_date"] < len(cleaned_cells):
                    vd_cell = cleaned_cells[col_map["value_date"]]
                    val_d = parse_date_fn(vd_cell) or parsed_d

                narration = cleaned_cells[col_map["narration"]] if "narration" in col_map and col_map["narration"] < len(cleaned_cells) else ""
                ref_no = cleaned_cells[col_map["ref"]] if "ref" in col_map and col_map["ref"] < len(cleaned_cells) else None
                if ref_no == "-" or ref_no == "":
                    ref_no = None

                # If mapped narration column is blank (e.g. split YONO header where descriptive text
                # landed in "Transaction Reference" or an unmapped column), recover the real narration.
                if not narration or narration.upper() in ("-", "--", "NA", "N/A", "NIL", "NONE", "NULL"):
                    _DESCRIPTIVE_REF_RE = re.compile(
                        r"\b(?:UPI|NEFT|IMPS|RTGS|POS|ATM|TRANSFER|NACH|ACH|ECS|CASH|CSH|INTEREST|SALARY|DIVIDEND|REFUND|REV|REVERSAL|CHARGE|FEE|EMI|CARD|CHQ|CHEQUE|SWEEP|WDL|DEP)\b",
                        re.IGNORECASE,
                    )
                    if ref_no and (
                        "/" in ref_no
                        or " " in ref_no
                        or "@" in ref_no
                        or len(ref_no) > 20
                        or _DESCRIPTIVE_REF_RE.search(ref_no)
                    ):
                        narration = ref_no
                        ref_no = extract_transaction_reference(narration)
                    else:
                        mapped_indices = set(col_map.values())
                        extra_parts = []
                        for c_idx, c_val in enumerate(cleaned_cells):
                            if c_idx in mapped_indices:
                                continue
                            cv = c_val.strip()
                            if not cv or cv.upper() in ("-", "--", "NA", "N/A", "NIL", "NONE", "NULL"):
                                continue
                            if parse_date_fn(cv):
                                continue
                            if re.match(r"^[+-]?(?:\d{1,3}(?:,\d{2,3})+|\d+)(?:\.\d{1,2})?$", cv.replace("₹", "").strip()):
                                continue
                            extra_parts.append(cv)
                        if extra_parts:
                            narration = " ".join(extra_parts).strip()
                        elif ref_no and any(ch.isalpha() for ch in ref_no) and not re.match(r"^(?:UTR|REF|CHQ)?[A-Z0-9]{6,20}$", ref_no.strip().upper()):
                            narration = ref_no
                            ref_no = extract_transaction_reference(narration)

                debit_amt = Decimal("0.00")
                credit_amt = Decimal("0.00")
                bal_amt = None

                if "balance" in col_map and col_map["balance"] < len(cleaned_cells):
                    bal_cell = cleaned_cells[col_map["balance"]].strip()
                    if bal_cell and bal_cell.upper() not in ("-", "--", "NA", "N/A", "NIL", "NONE", "NULL"):
                        try:
                            bal_amt = parse_amount_fn(bal_cell)
                        except invalid_amount_exc:
                            bal_amt = None

                direction: Optional[str] = None
                amount = Decimal("0.00")
                dir_confidence = 1.0
                dir_reason = "EXPLICIT"
                dir_ambiguous = False

                if "debit" in col_map or "credit" in col_map:
                    try:
                        if "debit" in col_map and col_map["debit"] < len(cleaned_cells):
                            debit_amt = parse_amount_fn(cleaned_cells[col_map["debit"]])
                    except invalid_amount_exc:
                        debit_amt = Decimal("0.00")
                    try:
                        if "credit" in col_map and col_map["credit"] < len(cleaned_cells):
                            credit_amt = parse_amount_fn(cleaned_cells[col_map["credit"]])
                    except invalid_amount_exc:
                        credit_amt = Decimal("0.00")

                    if debit_amt > Decimal("0.00") and credit_amt == Decimal("0.00"):
                        direction = "DEBIT"
                        amount = abs(debit_amt)
                        dir_reason = "EXPLICIT_DEBIT_COLUMN"
                    elif credit_amt > Decimal("0.00") and debit_amt == Decimal("0.00"):
                        direction = "CREDIT"
                        amount = abs(credit_amt)
                        dir_reason = "EXPLICIT_CREDIT_COLUMN"
                    elif debit_amt > Decimal("0.00") and credit_amt > Decimal("0.00"):
                        # Both columns populated: preserve ambiguity for running-balance/review check
                        direction = "DEBIT"
                        amount = abs(credit_amt if credit_amt >= debit_amt else debit_amt)
                        dir_confidence = 0.0
                        dir_reason = "BOTH_DEBIT_AND_CREDIT_POSITIVE"
                        dir_ambiguous = True

                if direction is None and "amount" in col_map and col_map["amount"] < len(cleaned_cells):
                    amt_cell = cleaned_cells[col_map["amount"]]
                    try:
                        raw_amt = parse_amount_fn(amt_cell)
                    except invalid_amount_exc:
                        raw_amt = Decimal("0.00")
                    if raw_amt != Decimal("0.00"):
                        type_cell = cleaned_cells[col_map["type"]].upper() if "type" in col_map and col_map["type"] < len(cleaned_cells) else ""
                        amt_upper = amt_cell.upper()
                        if "CR" in type_cell or "CREDIT" in type_cell or re.search(r"\bCR\.?\b", amt_upper):
                            direction = "CREDIT"
                            dir_confidence = 0.98
                            dir_reason = "EXPLICIT_CR_MARKER"
                        elif "DR" in type_cell or "DEBIT" in type_cell or re.search(r"\bDR\.?\b", amt_upper):
                            direction = "DEBIT"
                            dir_confidence = 0.98
                            dir_reason = "EXPLICIT_DR_MARKER"
                        elif raw_amt < Decimal("0.00") or (
                            amt_cell.strip().startswith("(") and amt_cell.strip().endswith(")")
                        ):
                            direction = "DEBIT"
                            dir_confidence = 0.95
                            dir_reason = "NEGATIVE_AMOUNT_SIGN"
                        else:
                            # Defer direction to running-balance / secondary narration resolver
                            direction = "DEBIT"
                            dir_confidence = 0.0
                            dir_reason = "AMBIGUOUS_SINGLE_AMOUNT"
                            dir_ambiguous = True
                        amount = abs(raw_amt)

                if direction is None or amount <= Decimal("0.00"):
                    continue

                raw_idx += 1
                if not ref_no and narration:
                    ref_no = extract_transaction_reference(narration)

                fallback_label = "Bank Credit" if direction == "CREDIT" else "Bank Debit"
                transactions.append(
                    ParsedTransactionItem(
                        transaction_date=parsed_d,
                        value_date=val_d,
                        amount=amount,
                        direction=direction,
                        original_narration=narration or fallback_label,
                        normalized_narration=narration or fallback_label,
                        transaction_reference=ref_no,
                        balance_after_transaction=bal_amt,
                        raw_row_index=raw_idx,
                        direction_confidence=dir_confidence,
                        direction_reason=dir_reason,
                        requires_review=dir_ambiguous,
                        raw_metadata={
                            "raw_row_index": raw_idx,
                            "raw_cells": cleaned_cells,
                            **({"direction_ambiguous": dir_ambiguous} if dir_ambiguous else {}),
                        },
                    )
                )

    return transactions


def _infer_secondary_narration_direction(narration: str) -> Optional[Tuple[str, float, str]]:
    """Secondary narration heuristic for ambiguous rows when explicit markers/running balance are absent."""
    upper = (narration or "").upper()
    if any(
        k in upper
        for k in (
            "TRANSFER FROM",
            "BY TRANSFER",
            "TRANSFER RECEIVED",
            "SALARY",
            "INTEREST",
            "DIVIDEND",
            "REFUND",
            "CASHBACK",
            "REVERSAL",
            "DEPOSIT",
            "CREDITED",
            "UPI/CR",
            "NEFT CR",
            "IMPS CR",
        )
    ):
        return ("CREDIT", 0.78, "NARRATION_CREDIT_CUE")
    if any(
        k in upper
        for k in (
            "ATM",
            "WDL",
            "WITHDRAWAL",
            "POS",
            "PURCHASE",
            "TRANSFER TO",
            "TO TRANSFER",
            "PAID TO",
            "BILLPAY",
            "DEBITED",
            "UPI/DR",
        )
    ):
        return ("DEBIT", 0.78, "NARRATION_DEBIT_CUE")
    return None


def _score_running_balance_links(
    txs: List[ParsedTransactionItem],
    explicit_opening_balance: Optional[Decimal] = None,
    bal_tol: Decimal = Decimal("0.05"),
) -> int:
    """Count consecutive running-balance links satisfied in the given row order."""
    score = 0
    for idx, curr in enumerate(txs):
        prev_bal = explicit_opening_balance if idx == 0 else txs[idx - 1].balance_after_transaction
        if prev_bal is not None and curr.balance_after_transaction is not None and curr.amount > Decimal("0.00"):
            exp_debit = prev_bal - curr.amount
            exp_credit = prev_bal + curr.amount
            if (
                abs(exp_debit - curr.balance_after_transaction) <= bal_tol
                or abs(exp_credit - curr.balance_after_transaction) <= bal_tol
            ):
                score += 1
    return score


def resolve_transaction_directions_and_balances(
    transactions: List[ParsedTransactionItem],
    explicit_opening_balance: Optional[Decimal] = None,
) -> Tuple[List[ParsedTransactionItem], List[Dict[str, Any]], List[str], bool]:
    """
    Resolves ambiguous row directions via consecutive running balances first, then secondary
    narration cues (ONLY when running balance does not contradict), and flags unresolvable
    or contradictory rows instead of guessing DEBIT or letting narration override balances.
    Also verifies consecutive running-balance continuity across chronological rows.

    Returns:
        (transactions, ambiguous_rows, chain_breaks, is_chain_complete)
    """
    if not transactions:
        return [], [], [], False

    if len(transactions) >= 2:
        if transactions[0].transaction_date > transactions[-1].transaction_date:
            transactions.reverse()
        elif transactions[0].transaction_date == transactions[-1].transaction_date:
            fwd_score = _score_running_balance_links(transactions, explicit_opening_balance)
            rev_score = _score_running_balance_links(list(reversed(transactions)), explicit_opening_balance)
            if rev_score > fwd_score:
                transactions.reverse()
    transactions.sort(key=lambda t: t.transaction_date)

    ambiguous_rows: List[Dict[str, Any]] = []
    chain_breaks: List[str] = []
    bal_tol = Decimal("0.05")

    for i, curr in enumerate(transactions):
        has_corrupted_narration = bool(curr.raw_metadata.get("corrupted_narration"))
        is_ambig = bool(curr.raw_metadata.get("direction_ambiguous") or (curr.requires_review and not has_corrupted_narration))
        is_inferred = bool(curr.direction_confidence < 0.95 and not is_ambig)
        prev_bal = explicit_opening_balance if i == 0 else transactions[i - 1].balance_after_transaction

        if prev_bal is not None and curr.balance_after_transaction is not None and curr.amount > Decimal("0.00"):
            exp_debit = prev_bal - curr.amount
            exp_credit = prev_bal + curr.amount
            matches_debit = abs(exp_debit - curr.balance_after_transaction) <= bal_tol
            matches_credit = abs(exp_credit - curr.balance_after_transaction) <= bal_tol

            if matches_debit and not matches_credit:
                if is_ambig:
                    curr.direction = "DEBIT"
                    curr.direction_confidence = 0.99
                    curr.direction_reason = "RUNNING_BALANCE_CONFIRMED"
                    curr.requires_review = has_corrupted_narration
                    curr.raw_metadata.pop("direction_ambiguous", None)
                    is_ambig = False
                elif is_inferred and curr.direction != "DEBIT":
                    curr.direction = "DEBIT"
                    curr.direction_confidence = 0.99
                    curr.direction_reason = "RUNNING_BALANCE_OVERRIDDEN_NARRATION"
                    curr.requires_review = has_corrupted_narration
                elif not is_inferred and curr.direction != "DEBIT":
                    chain_breaks.append(
                        f"Row {curr.raw_row_index or i + 1} ({curr.transaction_date}): "
                        f"explicit CREDIT contradicts running balance (prev={prev_bal}, amt={curr.amount}, got bal={curr.balance_after_transaction})"
                    )
                    curr.requires_review = True
                    curr.direction_confidence = 0.0
                    curr.direction_reason = "CONTRADICTORY_RUNNING_BALANCE"
                    is_ambig = True
            elif matches_credit and not matches_debit:
                if is_ambig:
                    curr.direction = "CREDIT"
                    curr.direction_confidence = 0.99
                    curr.direction_reason = "RUNNING_BALANCE_CONFIRMED"
                    curr.requires_review = has_corrupted_narration
                    curr.raw_metadata.pop("direction_ambiguous", None)
                    is_ambig = False
                elif is_inferred and curr.direction != "CREDIT":
                    curr.direction = "CREDIT"
                    curr.direction_confidence = 0.99
                    curr.direction_reason = "RUNNING_BALANCE_OVERRIDDEN_NARRATION"
                    curr.requires_review = has_corrupted_narration
                elif not is_inferred and curr.direction != "CREDIT":
                    chain_breaks.append(
                        f"Row {curr.raw_row_index or i + 1} ({curr.transaction_date}): "
                        f"explicit DEBIT contradicts running balance (prev={prev_bal}, amt={curr.amount}, got bal={curr.balance_after_transaction})"
                    )
                    curr.requires_review = True
                    curr.direction_confidence = 0.0
                    curr.direction_reason = "CONTRADICTORY_RUNNING_BALANCE"
                    is_ambig = True
            elif not (matches_debit and matches_credit):
                chain_breaks.append(
                    f"Row {curr.raw_row_index or i + 1} ({curr.transaction_date}): "
                    f"prev={prev_bal}, {curr.direction} {curr.amount}, got bal={curr.balance_after_transaction}"
                )
                if is_ambig or is_inferred:
                    curr.requires_review = True
                    curr.direction_confidence = 0.0
                    curr.direction_reason = "RUNNING_BALANCE_CONTRADICTION"
                    ambiguous_rows.append(
                        {
                            "raw_row_index": curr.raw_row_index,
                            "transaction_date": curr.transaction_date.isoformat(),
                            "amount": str(curr.amount),
                            "narration": curr.original_narration,
                            "reason": curr.direction_reason,
                        }
                    )
                    continue

        if is_ambig:
            # Running balance did not contradict (no prev/curr running balance pair available)
            cue = _infer_secondary_narration_direction(curr.original_narration) if curr.direction_reason != "CONTRADICTORY_RUNNING_BALANCE" else None
            if cue is not None:
                curr.direction, curr.direction_confidence, curr.direction_reason = cue
                curr.requires_review = has_corrupted_narration
                curr.raw_metadata.pop("direction_ambiguous", None)
            else:
                curr.requires_review = True
                curr.direction_confidence = 0.0
                curr.direction_reason = curr.direction_reason or "AMBIGUOUS_UNRESOLVED"
                ambiguous_rows.append(
                    {
                        "raw_row_index": curr.raw_row_index,
                        "transaction_date": curr.transaction_date.isoformat(),
                        "amount": str(curr.amount),
                        "narration": curr.original_narration,
                        "reason": curr.direction_reason,
                    }
                )

    is_chain_complete = (
        all(tx.balance_after_transaction is not None for tx in transactions)
        and len(chain_breaks) == 0
        and len(ambiguous_rows) == 0
        and (
            len(transactions) >= 2
            or (len(transactions) == 1 and transactions[0].direction_confidence >= 0.95)
        )
    )
    return transactions, ambiguous_rows, chain_breaks, is_chain_complete


_STRICT_PDF_MONEY_RE = re.compile(r"^[+-]?(?:\d{1,3}(?:,\d{2,3})+|\d{1,8})\.\d{2}$")


def parse_strict_pdf_money_token(tok: str) -> Optional[Decimal]:
    """
    Parse a PDF monetary token requiring .dd precision and valid grouping.
    Rejects bare integers (e.g., 9+-digit UPI RRNs/reference numbers) and
    unformatted 9+-digit numbers so reference IDs are never read as amounts.
    """
    if not tok:
        return None
    s = str(tok).strip()
    s = re.sub(r"^(?:₹|RS\.?|INR)\s*", "", s, flags=re.IGNORECASE).strip()
    s = re.sub(r"\s*(?:\((?:CR\.?|DR\.?)\)|CR\.?|DR\.?)$", "", s, flags=re.IGNORECASE).strip()
    if s.startswith("(") and s.endswith(")"):
        s = s[1:-1].strip()
        s = re.sub(r"^(?:₹|RS\.?|INR)\s*", "", s, flags=re.IGNORECASE).strip()
        s = re.sub(r"\s*(?:CR\.?|DR\.?)$", "", s, flags=re.IGNORECASE).strip()
    if not _STRICT_PDF_MONEY_RE.match(s):
        return None
    digits_only = s.lstrip("+-").split(".")[0].replace(",", "")
    if "," not in s and len(digits_only) >= 9:
        return None
    try:
        val = Decimal(s.replace(",", ""))
        return val if val.is_finite() else None
    except Exception:
        return None


class BaseBankAdapter(ABC):
    BANK_NAME: str = "GENERIC"
    PARSER_VERSION: str = "1.0.0"

    @abstractmethod
    def can_parse(self, content: bytes, filename: str) -> bool:
        """Determines if this adapter can parse the given file."""

    @abstractmethod
    def parse(
        self,
        content: bytes,
        filename: str,
        passwords: Optional[List[str]] = None,
    ) -> StatementParseResult:
        """Parses the statement content and returns normalized result."""

    @staticmethod
    def extract_trailing_pdf_amounts_and_dir(
        tokens: List[str],
    ) -> Tuple[List[Decimal], Optional[str]]:
        """
        Extract trailing monetary values (closing balance, transaction amount) from PDF tokens.
        Skips standalone CR/DR/currency tokens and tracks slot-specific CR/DR markers so
        markers between amount and balance (e.g. '450.00 DR 10,550.00 CR') never truncate
        parsing or let balance CR/DR override transaction CR/DR.
        """
        amt_candidates: List[Decimal] = []
        pending_slot_dir: Optional[str] = None
        dir_by_slot: List[Optional[str]] = []

        for t in reversed(tokens):
            t_up = t.upper()
            if t_up in ("CR", "CR.", "(CR)", "(CR.)", "DR", "DR.", "(DR)", "(DR.)"):
                pending_slot_dir = "CREDIT" if "CR" in t_up else "DEBIT"
                continue
            if t_up in ("INR", "RS", "RS.", "₹"):
                continue

            val = BaseBankAdapter.parse_strict_pdf_money_token_static(t)
            if val is not None:
                inline_slot_dir = pending_slot_dir
                if inline_slot_dir is None:
                    if re.search(r"(?i)CR\.?\)?$", t_up):
                        inline_slot_dir = "CREDIT"
                    elif re.search(r"(?i)DR\.?\)?$", t_up):
                        inline_slot_dir = "DEBIT"
                pending_slot_dir = None
                amt_candidates.append(val.quantize(Decimal("0.01")))
                dir_by_slot.append(inline_slot_dir)
            elif amt_candidates:
                break

        tx_dir: Optional[str] = None
        if len(dir_by_slot) >= 2:
            # Slot 0 is the running balance's CR/DR marker (e.g. '10,550.00 CR'); never let it
            # masquerade as the transaction's own direction when slot 1 has no explicit marker.
            tx_dir = dir_by_slot[1]
        elif len(dir_by_slot) == 1:
            tx_dir = dir_by_slot[0]
        return amt_candidates, tx_dir

    @staticmethod
    def parse_strict_pdf_money_token_static(tok: str) -> Optional[Decimal]:
        return parse_strict_pdf_money_token(tok)

    @staticmethod
    def _strip_trailing_amount_tokens(tokens: List[str]) -> List[str]:
        """Removes only the trailing monetary/balance/CR/DR tokens from a visual PDF row."""
        idx = len(tokens) - 1
        seen_amounts = 0
        while idx >= 0:
            t = tokens[idx]
            t_up = t.upper()
            if t_up in ("CR", "CR.", "(CR)", "(CR.)", "DR", "DR.", "(DR)", "(DR.)", "INR", "RS", "RS.", "₹"):
                idx -= 1
                continue
            if parse_strict_pdf_money_token(t) is not None:
                seen_amounts += 1
                idx -= 1
                if seen_amounts >= 3:
                    break
                continue
            if seen_amounts > 0:
                break
            break
        return tokens[: idx + 1]

    def finalize_visual_pdf_tx(self, tx_dict: Dict[str, Any]) -> Optional[ParsedTransactionItem]:
        """Shared visual-line PDF transaction builder for HDFC/ICICI/Axis/Kotak adapters."""
        combined = " ".join(tx_dict["lines"]).strip()
        tokens = combined.split()
        if len(tokens) < 3:
            return None

        upper_c = combined.upper()
        if re.search(
            r"\b(OPENING\s+BALANCE|CLOSING\s+BALANCE|BROUGHT\s+FORWARD|CARRIED\s+FORWARD|STATEMENT\s+PERIOD|STATEMENT\s+SUMMARY)\b",
            upper_c,
        ) and not re.search(r"\b(UPI|NEFT|IMPS|RTGS|ATM|POS|NACH|ACH)\b", upper_c):
            return None

        amt_candidates, trailing_dir = self.extract_trailing_pdf_amounts_and_dir(tokens)
        if not amt_candidates:
            return None

        bal = amt_candidates[0] if len(amt_candidates) >= 2 else None
        if len(amt_candidates) >= 3 and amt_candidates[1] == Decimal("0.00") and amt_candidates[2] > Decimal("0.00"):
            # Dual numeric columns (Withdrawal, Deposit, Balance) where empty side is explicit 0.00
            amt = amt_candidates[2]
        else:
            amt = amt_candidates[1] if len(amt_candidates) >= 2 else amt_candidates[0]

        body_tokens = self._strip_trailing_amount_tokens(tokens[1:])
        clean_narration = " ".join(body_tokens).strip() or " ".join(tokens[1:]).strip()
        body_upper = clean_narration.upper()

        dir_ambig = False
        dir_conf = 1.0
        dir_reason = "EXPLICIT"
        if trailing_dir == "CREDIT":
            direction = "CREDIT"
            dir_reason = "EXPLICIT_CR_MARKER"
        elif trailing_dir == "DEBIT":
            direction = "DEBIT"
            dir_reason = "EXPLICIT_DR_MARKER"
        elif re.search(r"\bCR\b", body_upper) and not re.search(r"\bDR\b(?!\.)", body_upper):
            direction = "CREDIT"
            dir_reason = "EXPLICIT_CR_MARKER"
        elif re.search(r"\bDR\b(?!\.)", body_upper):
            direction = "DEBIT"
            dir_reason = "EXPLICIT_DR_MARKER"
        elif any(k in body_upper for k in ("DEPOSIT", "SALARY", "CREDITED", "REFUND", "REVERSAL")):
            direction = "CREDIT"
            dir_conf = 0.85
            dir_reason = "NARRATION_CREDIT_CUE"
        else:
            direction = "DEBIT"
            dir_conf = 0.0
            dir_reason = "AMBIGUOUS_VISUAL_LINE"
            dir_ambig = True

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
            direction_confidence=dir_conf,
            direction_reason=dir_reason,
            requires_review=dir_ambig,
            raw_metadata={
                "raw_row_index": tx_dict["raw_idx"],
                "raw_line": combined,
                **({"direction_ambiguous": True} if dir_ambig else {}),
            },
        )

    def finalize_statement_parse(
        self,
        *,
        filename: str,
        file_hash: str,
        bank_name: Optional[str] = None,
        account_number_masked: Optional[str] = None,
        account_type: Optional[str] = "SAVINGS",
        transactions: List[ParsedTransactionItem],
        explicit_opening_balance: Optional[Decimal] = None,
        explicit_closing_balance: Optional[Decimal] = None,
        reported_total_credits: Optional[Decimal] = None,
        reported_total_debits: Optional[Decimal] = None,
        ifsc_code: Optional[str] = None,
        parsing_errors: Optional[List[str]] = None,
        raw_metadata: Optional[Dict[str, Any]] = None,
    ) -> StatementParseResult:
        """
        Shared non-manufacturing statement reconciliation & validation pipeline for all CSV/PDF adapters.
        - Resolves directions via running balances first (never overrides contradictory running balances).
        - Never synthesizes opening_balance = closing_balance - total_credits + total_debits.
        - Enforces explicit status tiers: RECONCILED, VALIDATED_CHAIN, REVIEW_REQUIRED, DISCREPANCY.
        """
        resolved_bank = bank_name or self.BANK_NAME
        transactions, ambiguous_rows, chain_breaks, is_chain_complete = resolve_transaction_directions_and_balances(
            transactions,
            explicit_opening_balance=explicit_opening_balance,
        )

        first_d = transactions[0].transaction_date
        last_d = transactions[-1].transaction_date
        p_start = min(first_d, last_d)
        p_end = max(first_d, last_d)

        first_bal = transactions[0].balance_after_transaction
        last_bal = transactions[-1].balance_after_transaction

        if explicit_opening_balance is not None:
            op_bal = explicit_opening_balance
            opening_balance_source = "EXPLICIT"
        elif is_chain_complete and first_bal is not None:
            if transactions[0].direction_confidence < 0.95:
                # Row 0's running balance only verifies Row 1, not Row 0 itself; unverified Row 0 guesses cannot prove opening balance.
                op_bal = Decimal("0.00")
                opening_balance_source = "UNVERIFIED"
            else:
                if transactions[0].direction == "CREDIT":
                    op_bal = first_bal - transactions[0].amount
                else:
                    op_bal = first_bal + transactions[0].amount
                opening_balance_source = "RUNNING_BALANCE_CHAIN"
        else:
            op_bal = Decimal("0.00")
            opening_balance_source = "UNVERIFIED"

        closing_balance_missing = False
        if explicit_closing_balance is not None:
            cl_bal = explicit_closing_balance
        elif last_bal is not None:
            cl_bal = last_bal
        else:
            cl_bal = Decimal("0.00")
            closing_balance_missing = True

        metadata = StatementMetadata(
            bank_name=resolved_bank,
            account_number_masked=account_number_masked,
            account_type=account_type,
            statement_period_start=p_start,
            statement_period_end=p_end,
            opening_balance=op_bal,
            closing_balance=cl_bal,
            total_credits=reported_total_credits,
            total_debits=reported_total_debits,
            reported_total_credits=reported_total_credits,
            reported_total_debits=reported_total_debits,
            ifsc_code=ifsc_code,
        )

        validation = validate_statement_math(metadata, transactions)
        validation.opening_balance_source = opening_balance_source
        validation.ambiguous_rows_count = len(ambiguous_rows)

        if parsing_errors:
            validation.errors.extend(parsing_errors)
            validation.is_valid = False

        if chain_breaks:
            validation.is_valid = False
            validation.errors.extend([f"RUNNING_BALANCE_BREAK: {b}" for b in chain_breaks[:5]])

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

        if closing_balance_missing:
            validation.is_valid = False
            validation.errors.append(
                "CLOSING_BALANCE_MISSING: Statement lacks an explicit or running closing balance; manual review required."
            )

        if not validation.is_valid:
            if ambiguous_rows or opening_balance_source == "UNVERIFIED" or closing_balance_missing:
                validation.reconciliation_tier = "REVIEW_REQUIRED"
                parse_status = "REVIEW_REQUIRED"
            else:
                validation.reconciliation_tier = "DISCREPANCY"
                parse_status = "DISCREPANCY"
        elif opening_balance_source == "EXPLICIT" and not chain_breaks:
            validation.reconciliation_tier = "RECONCILED"
            parse_status = "RECONCILED"
        else:
            validation.reconciliation_tier = "VALIDATED_CHAIN"
            parse_status = "VALIDATED"

        merged_raw: Dict[str, Any] = dict(raw_metadata or {})
        if ambiguous_rows:
            merged_raw["ambiguous_rows"] = ambiguous_rows
        if chain_breaks:
            merged_raw["chain_breaks"] = chain_breaks

        return StatementParseResult(
            success=validation.is_valid,
            status=parse_status,
            parsing_success=True,
            validation_passed=validation.is_valid,
            reconciliation_status=validation.reconciliation_tier,
            import_eligible=bool(validation.is_valid and validation.ambiguous_rows_count == 0),
            bank_name=resolved_bank,
            metadata=metadata,
            transactions=transactions,
            validation=validation,
            parser_version=self.PARSER_VERSION,
            file_hash=file_hash,
            file_name=filename,
            errors=list(validation.errors),
            raw_metadata=merged_raw,
        )

    def _decode_text_bytes(
        self,
        content: bytes,
        filename: str,
        file_hash: str,
    ) -> Tuple[Optional[str], Dict[str, Any], Optional[StatementParseResult]]:
        """Decodes statement bytes strictly via shared UTF-8 / UTF-16 / cp1252 pipeline."""
        text, _encoding_label, decode_meta = decode_csv_bytes(content)
        if text is None:
            decode_errors = decode_meta.get("decode_errors") or []
            failure = self._build_empty_failure(
                filename,
                file_hash,
                f"CSV file '{filename}' could not be cleanly decoded using UTF-8 or Windows-1252 "
                f"({'; '.join(decode_errors[:2]) or 'invalid byte sequence'}).",
                error_code="CSV_ENCODING_ERROR",
            )
            failure.raw_metadata.update(decode_meta)
            return None, decode_meta, failure
        return text, decode_meta, None

    def _build_empty_failure(
        self,
        filename: str,
        file_hash: str,
        error_msg: str,
        error_code: Optional[str] = None,
        raw_metadata: Optional[Dict[str, Any]] = None,
    ) -> StatementParseResult:
        """Standard helper to build a consistent empty failure result."""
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
            raw_metadata=dict(raw_metadata or {}),
        )


def extract_pdf_text_with_ocr_fallback(
    doc: Any,
    max_ocr_pages: int = 8,
    dpi: int = 150,
    page_confidences_out: Optional[List[Dict[str, Any]]] = None,
) -> Tuple[str, bool, float]:
    """
    Extracts embedded PDF text, falling back to bounded OCR for scanned PDFs to guard memory.
    When `page_confidences_out` is provided, populates page-level extraction diagnostics.
    """
    full_text = ""
    for i in range(doc.page_count):
        page_txt = doc[i].get_text() or ""
        full_text += page_txt + "\n"
        if page_confidences_out is not None:
            page_confidences_out.append({
                "page": i + 1,
                "method": "embedded_text",
                "chars": len(page_txt.strip()),
                "lines": len([ln for ln in page_txt.splitlines() if ln.strip()]),
                "confidence": 1.0 if len(page_txt.strip()) >= 30 else 0.0,
            })

    if len(full_text.strip()) >= 30 or doc.page_count <= 0:
        return full_text, False, 0.0

    import math
    import time
    from .pdf_decryptor import release_pdf_memory

    if page_confidences_out is not None:
        page_confidences_out.clear()

    max_ocr_pixels = 16_000_000  # ~64 MB RGBA cap per rendered page to prevent MediaBox OOM
    ocr_deadline = time.monotonic() + 30.0
    ocr_text = ""
    capped_pages = min(doc.page_count, max_ocr_pages)
    page_confs: List[float] = []
    for i in range(capped_pages):
        if time.monotonic() >= ocr_deadline:
            break
        page = doc[i]
        page_dpi = dpi
        rect = getattr(page, "rect", None)
        if rect is not None:
            w_in = max(1.0, float(getattr(rect, "width", 595.0)) / 72.0)
            h_in = max(1.0, float(getattr(rect, "height", 842.0)) / 72.0)
            est_pixels = (w_in * page_dpi) * (h_in * page_dpi)
            if est_pixels > max_ocr_pixels:
                scale = math.sqrt(max_ocr_pixels / est_pixels)
                page_dpi = max(72, int(page_dpi * scale))
        tp = page.get_textpage_ocr(language="eng", dpi=page_dpi)
        page_ocr_txt = page.get_text(textpage=tp) or ""
        ocr_text += page_ocr_txt + "\n"
        non_empty_lines = len([ln for ln in page_ocr_txt.splitlines() if ln.strip()])
        page_chars = len(page_ocr_txt.strip())
        p_conf = round(min(0.90, 0.45 + (non_empty_lines * 0.025)), 4) if page_chars >= 15 else 0.0
        page_confs.append(p_conf)
        if page_confidences_out is not None:
            page_confidences_out.append({
                "page": i + 1,
                "method": "tesseract_ocr",
                "chars": page_chars,
                "lines": non_empty_lines,
                "confidence": p_conf,
            })
        tp = None
        release_pdf_memory()

    if len(ocr_text.strip()) >= 30:
        valid_confs = [c for c in page_confs if c > 0]
        ocr_conf = round(sum(valid_confs) / len(valid_confs), 4) if valid_confs else min(0.85, 0.5 + (len(ocr_text.splitlines()) * 0.02))
        return ocr_text, True, ocr_conf
    return full_text, False, 0.0
