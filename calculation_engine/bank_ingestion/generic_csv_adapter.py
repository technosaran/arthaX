"""
Financial Calculation Engine - Generic Bank CSV Adapter
Parses standard CSV bank statements with dynamic column matching.
Works with HDFC, ICICI, Axis, Kotak, and custom export formats.
"""

import base64
import csv
import io
import re
from datetime import date
from decimal import Decimal
from typing import Optional, List, Dict, Any, Tuple

from .base_adapter import (
    BaseBankAdapter,
    detect_account_type_from_text,
    extract_transaction_reference,
    is_malformed_date_token,
    sanitize_csv_cell,
)
from .generic_pdf_adapter import detect_bank_name_from_text
from .models import StatementParseResult, StatementMetadata, ParsedTransactionItem
from .pdf_decryptor import compute_file_hash
from .statement_validator import validate_statement_math
from .sbi_adapter import parse_date, parse_amount, InvalidAmountError


MAX_CSV_ROWS = 50_000
_sanitize_csv_cell = sanitize_csv_cell
_CORRUPTED_CHAR_RE = re.compile(r"[\ufffd\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")


def _decode_csv_bytes(content: bytes) -> Tuple[Optional[str], Optional[str], Dict[str, Any]]:
    """
    Strictly decodes CSV byte payloads without silent lossy substitution.
    Order:
      1. utf-16 (only when UTF-16 LE/BE BOM is present)
      2. utf-8-sig (handles UTF-8 with or without UTF-8 BOM)
      3. cp1252 (explicit Windows-1252 fallback; undefined bytes 0x81/0x8D/0x8F/0x90/0x9D raise cleanly)
    Always preserves original bytes metadata for auditability and error reporting.
    """
    raw_b64 = base64.b64encode(content).decode("ascii")
    candidates: List[str] = ["utf-8-sig", "cp1252"]
    if content.startswith((b"\xff\xfe", b"\xfe\xff")):
        candidates = ["utf-16", "utf-8-sig", "cp1252"]

    decode_errors: List[str] = []
    for enc in candidates:
        try:
            decoded = content.decode(enc, errors="strict")
            if "\x00" in decoded:
                decode_errors.append(f"{enc}: decoded text contains NUL byte(s)")
                continue
            label = "utf-8-bom" if (enc == "utf-8-sig" and content.startswith(b"\xef\xbb\xbf")) else enc
            meta: Dict[str, Any] = {
                "source_encoding": label,
                "encoding_fallback_used": enc not in ("utf-8-sig", "utf-16"),
                "original_bytes_b64": raw_b64,
                "byte_length": len(content),
                "attempted_encodings": candidates,
            }
            return decoded, label, meta
        except UnicodeDecodeError as ude:
            decode_errors.append(
                f"{enc}: {ude.reason} at byte offset {ude.start}-{ude.end}"
            )

    fail_meta: Dict[str, Any] = {
        "source_encoding": None,
        "encoding_fallback_used": False,
        "original_bytes_b64": raw_b64,
        "byte_length": len(content),
        "attempted_encodings": candidates,
        "decode_errors": decode_errors,
    }
    return None, None, fail_meta


def _detect_csv_delimiter(sample_lines: List[str]) -> str:
    joined = "\n".join(line for line in sample_lines[:20] if line.strip())
    if not joined:
        return ","
    try:
        dialect = csv.Sniffer().sniff(joined, delimiters=",;\t|")
        return dialect.delimiter
    except Exception:
        first_chunk = "\n".join(sample_lines[:10])
        counts = {d: first_chunk.count(d) for d in (",", ";", "\t", "|")}
        best = max(counts.items(), key=lambda x: x[1])
        return best[0] if best[1] > 0 else ","


class GenericCsvBankAdapter(BaseBankAdapter):
    BANK_NAME = "GENERIC_CSV"
    PARSER_VERSION = "2.1.0"

    def can_parse(self, content: bytes, filename: str) -> bool:
        return filename.lower().endswith(".csv")

    def parse(
        self,
        content: bytes,
        filename: str,
        passwords: Optional[List[str]] = None,
    ) -> StatementParseResult:
        file_hash = compute_file_hash(content)
        text, source_encoding, decode_meta = _decode_csv_bytes(content)
        if text is None:
            decode_errors = decode_meta.get("decode_errors") or []
            return self._build_empty_failure(
                filename,
                file_hash,
                f"CSV character decoding failed for '{filename}': {'; '.join(decode_errors)}",
                error_code="CSV_ENCODING_ERROR",
                raw_metadata={**decode_meta, "file_hash": file_hash},
            )
        lines = text.splitlines()
        delimiter = _detect_csv_delimiter(lines)

        inferred_bank = detect_bank_name_from_text("\n".join(lines[:35]) + f"\n{filename}")
        effective_bank = inferred_bank if inferred_bank != "BANK" else self.BANK_NAME
        explicit_open = None
        for line in lines[:35]:
            if "OPENING BALANCE" in line.upper():
                m_op = re.search(r"(-?[\d,]+\.\d{2})", line)
                if m_op:
                    try:
                        explicit_open = parse_amount(m_op.group(1))
                        break
                    except InvalidAmountError:
                        pass

        header_idx = -1
        col_map: Dict[str, int] = {}

        for i, line in enumerate(lines[:35]):
            row = [c.strip().upper() for c in next(csv.reader([line], delimiter=delimiter)) if c.strip()]
            date_col = next((j for j, h in enumerate(row) if any(k in h for k in ("DATE", "TXN DATE", "VALUE DATE"))), None)
            narration_col = next((j for j, h in enumerate(row) if any(k in h for k in ("NARRATION", "DESCRIPTION", "PARTICULARS", "REMARKS", "DETAILS"))), None)
            amt_col = next((j for j, h in enumerate(row) if any(k in h for k in ("AMOUNT", "DEBIT", "WITHDRAWAL", "CREDIT", "DEPOSIT"))), None)

            if date_col is not None and (narration_col is not None or amt_col is not None):
                header_idx = i
                # Build complete column map
                raw_headers = next(csv.reader([line], delimiter=delimiter))
                for idx, h in enumerate(raw_headers):
                    u = " ".join(h.strip().upper().split())
                    if any(k == u or k in u for k in ("VALUE DATE", "VAL DATE")):
                        col_map.setdefault("value_date", idx)
                    elif any(k == u or k in u for k in ("TXN DATE", "TRANSACTION DATE", "POSTING DATE", "TRAN DATE")) or "DATE" in u:
                        col_map.setdefault("date", idx)
                    elif any(k == u or k in u for k in ("NARRATION", "DESCRIPTION", "PARTICULARS", "DETAILS", "REMARKS")):
                        col_map.setdefault("narration", idx)
                    elif any(k == u or k in u for k in ("REF NO", "REFERENCE", "UTR", "CHQ NO", "CHEQUE NO")):
                        col_map.setdefault("reference", idx)
                    elif u in ("TYPE", "CR/DR", "DR/CR", "CR / DR", "DR / CR") or "DR/CR" in u or "CR/DR" in u:
                        col_map.setdefault("type", idx)
                    elif any(k in u for k in ("DEBIT", "WITHDRAWAL", "DR AMOUNT", "DR AMT")) or u in ("DR", "DR."):
                        col_map.setdefault("debit", idx)
                    elif any(k in u for k in ("CREDIT", "DEPOSIT", "CR AMOUNT", "CR AMT")) or u in ("CR", "CR."):
                        col_map.setdefault("credit", idx)
                    elif any(k == u or k in u for k in ("BALANCE", "RUNNING BALANCE", "CLOSING BALANCE")):
                        col_map.setdefault("balance", idx)
                    elif "AMOUNT" in u and "debit" not in col_map and "credit" not in col_map:
                        col_map.setdefault("amount", idx)
                break

        if header_idx != -1 and "date" not in col_map and "value_date" in col_map:
            col_map["date"] = col_map["value_date"]

        if header_idx == -1 or "date" not in col_map:
            return self._build_empty_failure(
                filename,
                file_hash,
                "Could not identify tabular statement headers in CSV.",
                raw_metadata={**decode_meta, "file_hash": file_hash},
            )

        parts = re.split(r"\r\n|\n|\r", text, maxsplit=header_idx + 1)
        data_text = parts[header_idx + 1] if len(parts) > header_idx + 1 else ""
        reader = csv.reader(io.StringIO(data_text, newline=""), delimiter=delimiter)
        transactions: List[ParsedTransactionItem] = []
        raw_row_idx = 0
        parsing_errors: List[str] = []
        corrupted_narration_rows: List[int] = []

        for row in reader:
            if not row or not any(row):
                continue
            raw_row_idx += 1
            if raw_row_idx > MAX_CSV_ROWS:
                return self._build_empty_failure(
                    filename,
                    file_hash,
                    f"CSV statement exceeds maximum allowed limit of {MAX_CSV_ROWS} rows.",
                    error_code="ROW_LIMIT_EXCEEDED",
                    raw_metadata={**decode_meta, "file_hash": file_hash},
                )

            date_idx = col_map["date"]
            if date_idx >= len(row):
                continue
            d_str = row[date_idx].strip()
            parsed_d = parse_date(d_str)
            if not parsed_d:
                if is_malformed_date_token(d_str):
                    parsing_errors.append(f"Row {raw_row_idx}: Invalid transaction date '{d_str}'.")
                continue

            val_d = parsed_d
            if "value_date" in col_map and col_map["value_date"] < len(row):
                val_d = parse_date(row[col_map["value_date"]].strip()) or parsed_d

            raw_narration_cell = row[col_map["narration"]] if "narration" in col_map and col_map["narration"] < len(row) else ""
            has_corrupted_narration = bool(_CORRUPTED_CHAR_RE.search(raw_narration_cell))
            if has_corrupted_narration:
                corrupted_narration_rows.append(raw_row_idx)
                parsing_errors.append(
                    f"Row {raw_row_idx}: Corrupted character sequence detected in narration; manual review required."
                )
            narration = _sanitize_csv_cell(raw_narration_cell) if raw_narration_cell else ""
            ref_no = _sanitize_csv_cell(row[col_map["reference"]]) if "reference" in col_map and col_map["reference"] < len(row) else None
            if not ref_no and narration:
                ref_no = extract_transaction_reference(narration)

            # Resolve amount and direction
            try:
                debit_amt = parse_amount(row[col_map["debit"]]) if "debit" in col_map and col_map["debit"] < len(row) else Decimal("0.00")
                credit_amt = parse_amount(row[col_map["credit"]]) if "credit" in col_map and col_map["credit"] < len(row) else Decimal("0.00")
                bal_raw = row[col_map["balance"]].strip() if "balance" in col_map and col_map["balance"] < len(row) else ""
                bal_amt = (
                    parse_amount(bal_raw)
                    if (bal_raw and bal_raw.upper() not in ("-", "--", "NA", "N/A", "NIL", "NONE", "NULL"))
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
            elif "amount" in col_map and col_map["amount"] < len(row):
                raw_amt_cell = row[col_map["amount"]].strip()
                try:
                    raw_amt = parse_amount(raw_amt_cell)
                except InvalidAmountError as ae:
                    parsing_errors.append(f"Row {raw_row_idx}: {str(ae)}")
                    continue
                if raw_amt == Decimal("0.00"):
                    continue
                type_indicator = row[col_map["type"]].strip().upper() if "type" in col_map and col_map["type"] < len(row) else ""
                cell_upper = raw_amt_cell.upper()
                if any(tok in type_indicator for tok in ("DR", "DEBIT", "WITHDRAWAL")) or "(DR)" in cell_upper or cell_upper.endswith("DR"):
                    direction = "DEBIT"
                    dir_reason = "EXPLICIT_DR_COLUMN"
                    amount = abs(raw_amt)
                elif any(tok in type_indicator for tok in ("CR", "CREDIT", "DEPOSIT")) or "(CR)" in cell_upper or cell_upper.endswith("CR"):
                    direction = "CREDIT"
                    dir_reason = "EXPLICIT_CR_COLUMN"
                    amount = abs(raw_amt)
                elif raw_amt < 0 or (raw_amt_cell.startswith("(") and raw_amt_cell.endswith(")")):
                    direction = "DEBIT"
                    dir_conf = 0.95
                    dir_reason = "NEGATIVE_AMOUNT_SIGN"
                    amount = abs(raw_amt)
                else:
                    direction = "DEBIT"
                    dir_conf = 0.0
                    dir_reason = "AMBIGUOUS_SINGLE_AMOUNT"
                    dir_ambig = True
                    amount = abs(raw_amt)
            else:
                continue

            clean_narration = " ".join(narration.split())
            sanitized_raw_row = [_sanitize_csv_cell(cell) for cell in row]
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
                    requires_review=dir_ambig or has_corrupted_narration,
                    raw_metadata={
                        "raw_row": sanitized_raw_row,
                        "raw_row_index": raw_row_idx,
                        "source_encoding": source_encoding,
                        **({"direction_ambiguous": True} if dir_ambig else {}),
                        **({"corrupted_narration": True} if has_corrupted_narration else {}),
                    },
                )
            )

        csv_raw_metadata: Dict[str, Any] = {
            **decode_meta,
            "file_hash": file_hash,
        }
        if corrupted_narration_rows:
            csv_raw_metadata["corrupted_narration_rows"] = corrupted_narration_rows

        if not transactions:
            err_msg = "No valid transactions extracted from CSV."
            if parsing_errors:
                err_msg += f" Encountered {len(parsing_errors)} malformed amount error(s)."
            return self._build_empty_failure(
                filename,
                file_hash,
                err_msg,
                raw_metadata=csv_raw_metadata,
            )

        return self.finalize_statement_parse(
            filename=filename,
            file_hash=file_hash,
            bank_name=effective_bank,
            account_number_masked=None,
            account_type=detect_account_type_from_text("\n".join(lines[:35])),
            transactions=transactions,
            explicit_opening_balance=explicit_open,
            explicit_closing_balance=None,
            parsing_errors=parsing_errors,
            raw_metadata=csv_raw_metadata,
        )

    def _build_empty_failure(
        self,
        filename: str,
        file_hash: str,
        error_msg: str,
        error_code: Optional[str] = None,
        raw_metadata: Optional[Dict[str, Any]] = None,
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
            raw_metadata=dict(raw_metadata or {}),
        )
