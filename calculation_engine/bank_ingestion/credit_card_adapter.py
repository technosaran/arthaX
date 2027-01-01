"""
Financial Calculation Engine - Credit Card Statement Parser Adapter
Dedicated adapter for Indian credit card PDF & CSV statements (HDFC, ICICI, SBI Card,
Axis, Kotak, Amex). Uses credit-card liability math:
  previous_balance + purchases_and_charges - payments_and_credits == total_amount_due
instead of bank deposit balance equations, and extracts TAD/MAD/due-date/credit-limit.
"""

import csv
import io
import re
from decimal import Decimal
from typing import Dict, List, Optional

from .base_adapter import BaseBankAdapter, MAX_CSV_ROWS, decode_csv_bytes, sanitize_csv_cell
from .generic_pdf_adapter import detect_bank_name_from_text
from .models import ParsedTransactionItem, StatementMetadata, StatementParseResult, ValidationResult
from .pdf_decryptor import compute_file_hash, open_pdf_document
from .sbi_adapter import InvalidAmountError, parse_amount, parse_date


def _safe_parse_header_date(match: Optional[re.Match]) -> Optional[str]:
    if not match:
        return None
    try:
        parsed = parse_date(match.group(1))
        return parsed.isoformat() if parsed else None
    except Exception:
        return None


def _safe_parse_header_amount(match: Optional[re.Match], default: Optional[Decimal] = None) -> Optional[Decimal]:
    if not match:
        return default
    try:
        return parse_amount(match.group(1))
    except InvalidAmountError:
        return default


_CC_HEADER_RE = re.compile(
    r"(?:credit\s+card\s+(?:statement|no\.?)|total\s+amount\s+due|minimum\s+amount\s+due|payment\s+due\s+date|sbi\s+card\s+statement|credit\s+limit|available\s+credit)",
    re.IGNORECASE,
)
_CC_STRONG_BILLING_RE = re.compile(
    r"(?:total\s+amount\s+due|minimum\s+amount\s+due|credit\s+limit|available\s+credit)",
    re.IGNORECASE,
)
_DEPOSIT_HEADER_RE = re.compile(
    r"(?:savings\s+account|savings\s+bank|sb\s+a/c|current\s+account|salary\s+account)",
    re.IGNORECASE,
)
_TAD_RE = re.compile(
    r"(?:total\s+(?:amount\s+)?due)\s*[:=\-]?\s*(?:rs\.?|inr|₹)?\s*([0-9,]+\.\d{2})",
    re.IGNORECASE,
)
_MAD_RE = re.compile(
    r"(?:minimum\s+(?:amount\s+)?due)\s*[:=\-]?\s*(?:rs\.?|inr|₹)?\s*([0-9,]+\.\d{2})",
    re.IGNORECASE,
)
_PREV_BAL_RE = re.compile(
    r"(?:previous\s+(?:statement\s+)?balance|opening\s+balance)\s*[:=\-]?\s*(?:rs\.?|inr|₹)?\s*([0-9,]+\.\d{2})",
    re.IGNORECASE,
)
_CREDIT_LIMIT_RE = re.compile(
    r"(?:credit\s+limit|total\s+limit)\s*[:=\-]?\s*(?:rs\.?|inr|₹)?\s*([0-9,]+\.\d{2})",
    re.IGNORECASE,
)
_DUE_DATE_RE = re.compile(
    r"(?:payment\s+due\s+date|due\s+date)\s*[:=\-]?\s*(\d{1,2}[-/\s](?:[A-Za-z]{3,9}|\d{1,2})[-/\s]\d{2,4}|\d{4}-\d{2}-\d{2})",
    re.IGNORECASE,
)
_LINE_TX_RE = re.compile(
    r"^\s*(\d{1,2}[/-]\d{1,2}[/-]\d{2,4}|\d{4}-\d{2}-\d{2}|\d{1,2}\s+[A-Za-z]{3}\s+\d{2,4})\s+(.+?)\s+(?:rs\.?|inr|₹)?\s*([0-9,]+\.\d{2})\s*(CR|DR|CREDIT|DEBIT)?\s*$",
    re.IGNORECASE,
)


def validate_credit_card_math(
    previous_balance: Decimal,
    total_purchases_debits: Decimal,
    total_payments_credits: Decimal,
    total_amount_due: Optional[Decimal],
    transaction_count: int = 0,
    opening_balance_source: str = "EXPLICIT",
) -> ValidationResult:
    """
    Credit card liability equation:
      expected_tad = previous_balance + purchases/debits - payments/credits
    """
    expected_tad = (previous_balance + total_purchases_debits - total_payments_credits).quantize(Decimal("0.01"))
    if total_amount_due is None:
        return ValidationResult(
            is_valid=False,
            opening_balance=previous_balance,
            total_credits=total_payments_credits,
            total_debits=total_purchases_debits,
            reported_total_credits=total_payments_credits,
            reported_total_debits=total_purchases_debits,
            calculated_closing_balance=expected_tad,
            reported_closing_balance=Decimal("0.00"),
            discrepancy_amount=Decimal("0.00"),
            transaction_count=transaction_count,
            opening_balance_source=opening_balance_source,
            reconciliation_tier="REVIEW_REQUIRED",
            errors=["CREDIT_CARD_TAD_MISSING"],
            warnings=["Reported Total Amount Due not found in credit card statement; manual review required."],
        )

    reported_tad = total_amount_due.quantize(Decimal("0.01"))
    discrepancy = abs(expected_tad - reported_tad).quantize(Decimal("0.01"))
    is_valid = discrepancy <= Decimal("0.01")

    warnings: List[str] = []
    errors: List[str] = []
    if not is_valid:
        msg = (
            f"Credit card TAD mismatch: expected {expected_tad} "
            f"(prev {previous_balance} + debits {total_purchases_debits} - credits {total_payments_credits}) "
            f"vs reported {reported_tad}."
        )
        warnings.append(msg)
        errors.append("CREDIT_CARD_TAD_MISMATCH")

    return ValidationResult(
        is_valid=is_valid,
        opening_balance=previous_balance,
        total_credits=total_payments_credits,
        total_debits=total_purchases_debits,
        reported_total_credits=total_payments_credits,
        reported_total_debits=total_purchases_debits,
        calculated_closing_balance=expected_tad,
        reported_closing_balance=reported_tad,
        discrepancy_amount=discrepancy,
        transaction_count=transaction_count,
        opening_balance_source=opening_balance_source,
        reconciliation_tier="RECONCILED" if is_valid else "DISCREPANCY",
        errors=errors,
        warnings=warnings,
    )


def _normalize_card_narration(text: str) -> str:
    return re.sub(r"\s+", " ", text or "").strip()


class CreditCardStatementAdapter(BaseBankAdapter):
    BANK_NAME = "CREDIT_CARD"
    PARSER_VERSION = "1.0.0"

    def can_parse(self, content: bytes, filename: str) -> bool:
        fn = (filename or "").lower()
        if any(k in fn for k in ("credit_card", "credit-card", "cc_statement", "sbicard", "card_statement")):
            return True
        if fn.endswith(".csv"):
            head = content[:2500].decode("utf-8", errors="ignore")
            if _DEPOSIT_HEADER_RE.search(head) and not _CC_STRONG_BILLING_RE.search(head):
                return False
            return bool(_CC_HEADER_RE.search(head))
        if fn.endswith(".pdf") or content.startswith(b"%PDF"):
            head = content[:4000].decode("latin-1", errors="ignore")
            if _DEPOSIT_HEADER_RE.search(head) and not _CC_STRONG_BILLING_RE.search(head):
                return False
            return bool(_CC_HEADER_RE.search(head))
        return False

    def parse(
        self,
        content: bytes,
        filename: str,
        passwords: Optional[List[str]] = None,
    ) -> StatementParseResult:
        file_hash = compute_file_hash(content)
        fn_lower = (filename or "").lower()
        if fn_lower.endswith(".csv"):
            return self._parse_csv(content, filename, file_hash)
        return self._parse_pdf(content, filename, file_hash, passwords=passwords)

    def _parse_csv(self, content: bytes, filename: str, file_hash: str) -> StatementParseResult:
        text, enc, decode_meta = decode_csv_bytes(content)
        if text is None:
            return self._build_empty_failure(
                filename,
                file_hash,
                "Credit card CSV decoding failed",
                error_code="CSV_ENCODING_ERROR",
                raw_metadata=decode_meta,
            )

        lines = text.splitlines()
        header_text = "\n".join(lines[:25])
        if not _CC_HEADER_RE.search(header_text) and "credit card" not in filename.lower():
            return self._build_empty_failure(filename, file_hash, "Not a credit card CSV statement")

        prev_match = _PREV_BAL_RE.search(header_text)
        prev_bal_parsed = _safe_parse_header_amount(prev_match)
        prev_bal = prev_bal_parsed if prev_bal_parsed is not None else Decimal("0.00")
        opening_source = "EXPLICIT" if prev_bal_parsed is not None else "INFERRED"
        tad_reported = _safe_parse_header_amount(_TAD_RE.search(header_text))
        mad_reported = _safe_parse_header_amount(_MAD_RE.search(header_text))
        credit_limit = _safe_parse_header_amount(_CREDIT_LIMIT_RE.search(header_text))
        due_date_str = _safe_parse_header_date(_DUE_DATE_RE.search(header_text))

        reader = csv.reader(io.StringIO(text))
        header_idx = -1
        col_map: Dict[str, int] = {}
        txs: List[ParsedTransactionItem] = []
        total_debits = Decimal("0.00")
        total_credits = Decimal("0.00")
        processed_rows = 0

        for r_idx, row in enumerate(reader, start=1):
            if header_idx < 0:
                if r_idx > 30:
                    break
                low = [c.strip().lower() for c in row]
                if any("date" in c for c in low) and any(
                    k in c for c in low for k in ("description", "narration", "merchant", "particular", "transaction")
                ):
                    header_idx = r_idx
                    for c_idx, col in enumerate(low):
                        if "date" in col and "due" not in col and "date" not in col_map:
                            col_map["date"] = c_idx
                        elif any(k in col for k in ("description", "narration", "merchant", "particular")):
                            col_map["desc"] = c_idx
                        elif "amount" in col:
                            col_map["amount"] = c_idx
                        elif any(k in col for k in ("type", "cr/dr", "dr/cr", "indicator")):
                            col_map["type"] = c_idx
                        elif "debit" in col:
                            col_map["debit"] = c_idx
                        elif "credit" in col:
                            col_map["credit"] = c_idx
                continue

            if not row or len(row) <= col_map["date"]:
                continue
            processed_rows += 1
            if processed_rows > MAX_CSV_ROWS:
                return self._build_empty_failure(
                    filename,
                    file_hash,
                    f"CSV statement exceeds maximum allowed limit of {MAX_CSV_ROWS} rows.",
                    error_code="ROW_LIMIT_EXCEEDED",
                )
            raw_dt = row[col_map["date"]].strip()
            if not raw_dt:
                continue
            try:
                tx_date = parse_date(raw_dt)
            except Exception:
                tx_date = None
            if tx_date is None:
                continue

            desc = sanitize_csv_cell(row[col_map["desc"]].strip()) if "desc" in col_map and len(row) > col_map["desc"] else "Card Transaction"
            direction = "DEBIT"
            amt = Decimal("0.00")

            if "debit" in col_map and "credit" in col_map:
                dr_s = row[col_map["debit"]].strip() if len(row) > col_map["debit"] else ""
                cr_s = row[col_map["credit"]].strip() if len(row) > col_map["credit"] else ""
                if cr_s:
                    try:
                        amt = abs(parse_amount(cr_s))
                        direction = "CREDIT"
                    except InvalidAmountError:
                        pass
                if amt == Decimal("0.00") and dr_s:
                    try:
                        amt = abs(parse_amount(dr_s))
                        direction = "DEBIT"
                    except InvalidAmountError:
                        pass
            elif "amount" in col_map and len(row) > col_map["amount"]:
                raw_amt = row[col_map["amount"]].strip()
                type_hint = row[col_map["type"]].strip().upper() if "type" in col_map and len(row) > col_map["type"] else ""
                if raw_amt.upper().endswith("CR") or type_hint in ("CR", "CREDIT", "PAYMENT", "REFUND"):
                    direction = "CREDIT"
                cleaned_amt = re.sub(r"(?i)\b(?:cr|dr|inr|rs\.?|₹)\b", "", raw_amt).strip()
                try:
                    parsed_a = parse_amount(cleaned_amt)
                    if parsed_a < Decimal("0"):
                        direction = "CREDIT"
                    amt = abs(parsed_a)
                except InvalidAmountError:
                    continue

            if amt <= Decimal("0.00"):
                continue

            if direction == "DEBIT":
                total_debits += amt
            else:
                total_credits += amt

            txs.append(
                ParsedTransactionItem(
                    transaction_date=tx_date,
                    amount=amt.quantize(Decimal("0.01")),
                    direction=direction,
                    original_narration=desc,
                    normalized_narration=_normalize_card_narration(desc),
                    raw_row_index=r_idx,
                    direction_confidence=0.95,
                    direction_reason="CREDIT_CARD_EXPLICIT",
                )
            )

        if header_idx < 0 or "date" not in col_map:
            return self._build_empty_failure(filename, file_hash, "Could not locate credit card transaction headers")

        if not txs:
            return self._build_empty_failure(filename, file_hash, "No credit card transactions extracted")

        val_res = validate_credit_card_math(
            prev_bal,
            total_debits,
            total_credits,
            tad_reported,
            transaction_count=len(txs),
            opening_balance_source=opening_source,
        )
        effective_tad = tad_reported if tad_reported is not None else val_res.calculated_closing_balance
        inferred_bank = detect_bank_name_from_text(header_text + "\n" + filename)
        bank_label = f"{inferred_bank}_CREDIT_CARD" if inferred_bank != "BANK" else "CREDIT_CARD"

        dates = [t.transaction_date for t in txs]
        metadata = StatementMetadata(
            bank_name=bank_label,
            account_type="CREDIT_CARD",
            statement_period_start=min(dates),
            statement_period_end=max(dates),
            opening_balance=prev_bal,
            closing_balance=effective_tad,
            total_credits=total_credits,
            total_debits=total_debits,
        )

        return StatementParseResult(
            success=val_res.is_valid,
            status=val_res.reconciliation_tier,
            bank_name=bank_label,
            parser_version=self.PARSER_VERSION,
            file_hash=file_hash,
            file_name=filename,
            metadata=metadata,
            transactions=txs,
            validation=val_res,
            errors=list(val_res.errors),
            raw_metadata={
                "source_encoding": enc,
                "account_type": "CREDIT_CARD",
                "total_amount_due": str(tad_reported) if tad_reported is not None else None,
                "minimum_amount_due": str(mad_reported) if mad_reported is not None else None,
                "due_date": due_date_str,
                "credit_limit": str(credit_limit) if credit_limit is not None else None,
            },
        )

    def _parse_pdf(
        self,
        content: bytes,
        filename: str,
        file_hash: str,
        passwords: Optional[List[str]] = None,
    ) -> StatementParseResult:
        doc, _matched_pw = open_pdf_document(content, passwords=passwords)
        try:
            full_text = "\n".join((page.get_text("text") or "") for page in doc)
        finally:
            doc.close()

        if not _CC_HEADER_RE.search(full_text):
            return self._build_empty_failure(filename, file_hash, "Not a recognized credit card PDF statement")

        prev_match = _PREV_BAL_RE.search(full_text)
        prev_bal_parsed = _safe_parse_header_amount(prev_match)
        prev_bal = prev_bal_parsed if prev_bal_parsed is not None else Decimal("0.00")
        opening_source = "EXPLICIT" if prev_bal_parsed is not None else "INFERRED"
        tad_reported = _safe_parse_header_amount(_TAD_RE.search(full_text))
        mad_reported = _safe_parse_header_amount(_MAD_RE.search(full_text))
        credit_limit = _safe_parse_header_amount(_CREDIT_LIMIT_RE.search(full_text))
        due_date_str = _safe_parse_header_date(_DUE_DATE_RE.search(full_text))

        txs: List[ParsedTransactionItem] = []
        total_debits = Decimal("0.00")
        total_credits = Decimal("0.00")
        for idx, line in enumerate(full_text.splitlines(), start=1):
            m_tx = _LINE_TX_RE.match(line.strip())
            if not m_tx:
                continue
            try:
                tx_date = parse_date(m_tx.group(1))
                amt = abs(parse_amount(m_tx.group(3)))
            except Exception:
                continue
            if tx_date is None or amt <= Decimal("0.00"):
                continue
            desc = m_tx.group(2).strip()
            cr_dr = (m_tx.group(4) or "").upper()
            if cr_dr in ("CR", "CREDIT"):
                direction = "CREDIT"
                dir_conf = 0.95
                dir_reason = "CREDIT_CARD_PDF_EXPLICIT_CR"
                requires_review = False
            elif cr_dr in ("DR", "DEBIT"):
                direction = "DEBIT"
                dir_conf = 0.95
                dir_reason = "CREDIT_CARD_PDF_EXPLICIT_DR"
                requires_review = False
            else:
                desc_upper = desc.upper()
                if any(k in desc_upper for k in ("PAYMENT", "REFUND", "REVERSAL", "CASHBACK", "BBPS")):
                    direction = "CREDIT"
                    dir_conf = 0.70
                    dir_reason = "CREDIT_CARD_PDF_KEYWORD_INFERRED"
                    requires_review = True
                else:
                    direction = "DEBIT"
                    dir_conf = 0.60
                    dir_reason = "CREDIT_CARD_PDF_UNMARKED_LINE"
                    requires_review = True
            if direction == "DEBIT":
                total_debits += amt
            else:
                total_credits += amt
            txs.append(
                ParsedTransactionItem(
                    transaction_date=tx_date,
                    amount=amt.quantize(Decimal("0.01")),
                    direction=direction,
                    original_narration=desc,
                    normalized_narration=_normalize_card_narration(desc),
                    raw_row_index=idx,
                    direction_confidence=dir_conf,
                    direction_reason=dir_reason,
                    requires_review=requires_review,
                )
            )

        if not txs:
            return self._build_empty_failure(filename, file_hash, "No credit card transactions extracted from PDF")

        val_res = validate_credit_card_math(
            prev_bal,
            total_debits,
            total_credits,
            tad_reported,
            transaction_count=len(txs),
            opening_balance_source=opening_source,
        )
        effective_tad = tad_reported if tad_reported is not None else val_res.calculated_closing_balance
        inferred_bank = detect_bank_name_from_text(full_text[:3000] + "\n" + filename)
        bank_label = f"{inferred_bank}_CREDIT_CARD" if inferred_bank != "BANK" else "CREDIT_CARD"
        dates = [t.transaction_date for t in txs]

        metadata = StatementMetadata(
            bank_name=bank_label,
            account_type="CREDIT_CARD",
            statement_period_start=min(dates),
            statement_period_end=max(dates),
            opening_balance=prev_bal,
            closing_balance=effective_tad,
            total_credits=total_credits,
            total_debits=total_debits,
        )

        return StatementParseResult(
            success=val_res.is_valid,
            status=val_res.reconciliation_tier,
            bank_name=bank_label,
            parser_version=self.PARSER_VERSION,
            file_hash=file_hash,
            file_name=filename,
            metadata=metadata,
            transactions=txs,
            validation=val_res,
            errors=list(val_res.errors),
            raw_metadata={
                "account_type": "CREDIT_CARD",
                "total_amount_due": str(tad_reported) if tad_reported is not None else None,
                "minimum_amount_due": str(mad_reported) if mad_reported is not None else None,
                "due_date": due_date_str,
                "credit_limit": str(credit_limit) if credit_limit is not None else None,
            },
        )
