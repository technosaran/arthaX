"""
Financial Calculation Engine - Zerodha PDF Adapter
Parses Zerodha Combined Equity Contract Notes and Monthly Demat Transaction
with Holding Statements (SoT PDFs) into canonical holdings and transactions.
"""

import re
from datetime import date
from decimal import Decimal
from typing import List, Optional

from .base_adapter import (
    BaseInvestmentAdapter,
    assign_occurrence_dedup_hashes,
    extract_masked_pan_from_text,
    parse_cas_date,
    parse_indian_decimal_strict,
    resolve_lifecycle_statuses,
    validate_isin,
)
from .models import (
    AssetClass,
    DecimalParseStatus,
    InvestmentStatementParseResult,
    PanVerificationStatus,
    ParsedInvestmentHolding,
    ParsedInvestmentTransaction,
    StatementSource,
)

_ISIN_ONLY_RE = re.compile(r"^(IN[A-Z0-9]{10})$")
_ISO_DATE_ONLY_RE = re.compile(r"^(\d{4}-\d{2}-\d{2})$")
_CONTRACT_TRADE_DATE_RE = re.compile(
    r"Trade\s+Date\s*:\s*(\d{2}/\d{2}/\d{4}|\d{2}-\d{2}-\d{4}|\d{4}-\d{2}-\d{2})",
    re.IGNORECASE,
)
_UCC_RE = re.compile(r"\bUCC\s*:\s*([A-Z0-9]+)\b", re.IGNORECASE)
_SOT_PERIOD_RE = re.compile(
    r"From\s+Date\s*:\s*(\d{4}-\d{2}-\d{2}).*?To\s+Date\s*:\s*(\d{4}-\d{2}-\d{2})",
    re.IGNORECASE | re.DOTALL,
)
_SOT_ISIN_RE = re.compile(r"^ISIN\s*:\s*(IN[A-Z0-9]{10})\b", re.IGNORECASE)
_SOT_SYMBOL_RE = re.compile(r"^Symbol\s*:\s*(.+)$", re.IGNORECASE)
_SOT_DEMAT_RE = re.compile(r"\b(\d{8})(\d{8})\b")
_NUM_LINE_RE = re.compile(r"^[+\u2212-]?(?:[\d,]+(?:\.\d+)?|\.\d+)$")


def _parse_signed_num(raw: str) -> Optional[Decimal]:
    norm = (raw or "").strip().replace("\u2212", "-")
    res = parse_indian_decimal_strict(norm, allow_negative=True)
    if res.status == DecimalParseStatus.VALID and res.value is not None:
        return res.value
    return None


def _clean_equity_symbol(raw_symbol: str, isin: str) -> str:
    s = re.sub(r"-EQ$", "", (raw_symbol or "").strip().upper())
    s = re.sub(r"\s+", "", s)
    return s[:20] or isin[:12]


def _classify_isin_asset(isin: str, label: str) -> AssetClass:
    u_isin = isin.upper()
    if u_isin.startswith("INF"):
        return AssetClass.MUTUAL_FUND
    if u_isin.startswith("IN00"):
        return AssetClass.BOND
    u_lbl = (label or "").upper()
    if any(k in u_lbl for k in ("BOND", "NCD", "DEBENTURE", "SGB", "G-SEC")):
        return AssetClass.BOND
    return AssetClass.STOCK


class ZerodhaPdfAdapter(BaseInvestmentAdapter):
    SOURCE_NAME = "ZERODHA_PDF"

    def can_parse(self, text: str, filename: str) -> bool:
        upper = (text or "").upper()
        if "ZERODHA BROKING" not in upper:
            return False
        return (
            "CONTRACT NOTE CUM TAX INVOICE" in upper
            or "TRANSACTION WITH HOLDING STATEMENT" in upper
        )

    def parse_text(
        self,
        text: str,
        filename: str,
        file_hash: str,
        raw_bytes: Optional[bytes] = None,
    ) -> InvestmentStatementParseResult:
        upper = (text or "").upper()
        if "CONTRACT NOTE CUM TAX INVOICE" in upper:
            return self._parse_contract_note(text, filename, file_hash)
        return self._parse_demat_sot(text, filename, file_hash)

    def _parse_contract_note(
        self,
        text: str,
        filename: str,
        file_hash: str,
    ) -> InvestmentStatementParseResult:
        pan_masked = extract_masked_pan_from_text(text)
        m_dt = _CONTRACT_TRADE_DATE_RE.search(text)
        trade_date = parse_cas_date(m_dt.group(1)) if m_dt else None
        m_ucc = _UCC_RE.search(text)
        demat_account = m_ucc.group(1).upper() if m_ucc else "DEFAULT"

        lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
        transactions: List[ParsedInvestmentTransaction] = []
        warnings: List[str] = []
        rejected_rows: List[dict] = []
        review_reasons: List[str] = []

        # Extract total charges from summary ("Pay in/Pay out obligation" vs "Net amount receivable")
        total_charges = Decimal("0")
        pay_io: Optional[Decimal] = None
        net_amt: Optional[Decimal] = None
        for idx, ln in enumerate(lines):
            low = ln.lower()
            if "pay in/pay out obligation" in low and idx + 1 < len(lines):
                pay_io = _parse_signed_num(lines[idx + 1])
            elif "net amount receivable" in low and idx + 1 < len(lines):
                net_amt = _parse_signed_num(lines[idx + 1])
        if pay_io is not None and net_amt is not None:
            diff = abs(abs(pay_io) - abs(net_amt))
            if diff >= Decimal("0"):
                total_charges = diff.quantize(Decimal("0.01"))

        # Parse Equity table rows: ISIN -> Symbol -> 12 numeric cells
        i = 0
        while i < len(lines):
            m_iso = _ISIN_ONLY_RE.match(lines[i].upper())
            if m_iso and i + 1 < len(lines):
                isin = m_iso.group(1)
                fmt_ok, chk_ok, _ = validate_isin(isin)
                if not fmt_ok:
                    rejected_rows.append({"line_number": i + 1, "isin": isin, "reason": "INVALID_ISIN_FORMAT"})
                    i += 1
                    continue
                symbol_raw = lines[i + 1]
                # Ensure symbol line is not a numeric value and followed by 12 numeric lines
                num_vals: List[Decimal] = []
                j = i + 2
                while j < len(lines) and len(num_vals) < 12 and _NUM_LINE_RE.match(lines[j]):
                    parsed_v = _parse_signed_num(lines[j])
                    if parsed_v is None:
                        break
                    num_vals.append(parsed_v)
                    j += 1
                if len(num_vals) == 12 and trade_date is not None:
                    buy_qty = abs(num_vals[0])
                    buy_wap = abs(num_vals[3]) if num_vals[3] > 0 else abs(num_vals[1])
                    buy_total = abs(num_vals[4])
                    sell_qty = abs(num_vals[5])
                    sell_wap = abs(num_vals[8]) if num_vals[8] > 0 else abs(num_vals[6])
                    sell_total = abs(num_vals[9])

                    asset_class = _classify_isin_asset(isin, symbol_raw)
                    sym = _clean_equity_symbol(symbol_raw, isin)
                    if buy_qty > 0:
                        transactions.append(
                            ParsedInvestmentTransaction(
                                asset_class=asset_class,
                                isin=isin,
                                symbol_or_scheme=sym,
                                demat_account=demat_account,
                                tx_date=trade_date,
                                tx_type="BUY",
                                units=buy_qty,
                                price_or_nav=buy_wap,
                                amount=buy_total,
                                notes="Zerodha Contract Note BUY",
                                raw_metadata={"isin_check_digit_valid": chk_ok},
                            )
                        )
                    if sell_qty > 0:
                        transactions.append(
                            ParsedInvestmentTransaction(
                                asset_class=asset_class,
                                isin=isin,
                                symbol_or_scheme=sym,
                                demat_account=demat_account,
                                tx_date=trade_date,
                                tx_type="SELL",
                                units=sell_qty,
                                price_or_nav=sell_wap,
                                amount=sell_total,
                                notes="Zerodha Contract Note SELL",
                                raw_metadata={"isin_check_digit_valid": chk_ok},
                            )
                        )
                    i = j
                    continue
            i += 1

        if len(transactions) == 1 and total_charges > 0:
            transactions[0].charges = total_charges
        elif len(transactions) > 1 and total_charges > 0:
            gross_sum = sum(t.amount for t in transactions)
            if gross_sum > 0:
                for t in transactions:
                    t.charges = (total_charges * t.amount / gross_sum).quantize(Decimal("0.01"))

        assign_occurrence_dedup_hashes(transactions)
        success = len(transactions) > 0
        has_missing_period = trade_date is None
        if has_missing_period:
            warnings.append("Trade date was not detected in Zerodha contract note.")
            review_reasons.append("MISSING_STATEMENT_PERIOD")
        if not pan_masked:
            warnings.append("Investor PAN was not detected in contract note.")

        lifecycle = resolve_lifecycle_statuses(
            parsing_success=success,
            rejected_count=len(rejected_rows),
            review_reasons=review_reasons or None,
            is_partial_snapshot=True,
            has_missing_period=has_missing_period,
        )
        return InvestmentStatementParseResult(
            parsing_success=success,
            status=lifecycle["status"],
            parsing_status=lifecycle["parsing_status"],
            completeness_status=lifecycle["completeness_status"],
            import_status=lifecycle["import_status"],
            reconciliation_status=lifecycle["reconciliation_status"],
            status_reasons=lifecycle["status_reasons"],
            source_type=StatementSource.ZERODHA_CONTRACT_NOTE,
            file_name=filename,
            file_hash=file_hash,
            statement_date=trade_date,
            period_start=trade_date,
            period_end=trade_date,
            pan_masked=pan_masked,
            pan_verification_status=PanVerificationStatus.UNVERIFIED,
            holdings=[],
            transactions=transactions,
            warnings=warnings,
            rejected_count=len(rejected_rows),
            rejected_rows=rejected_rows[:50],
            is_partial_snapshot=True,
            detected_source=StatementSource.ZERODHA_CONTRACT_NOTE.value,
            errors=[] if success else ["No equity trades found in Zerodha contract note."],
        )

    def _parse_demat_sot(
        self,
        text: str,
        filename: str,
        file_hash: str,
    ) -> InvestmentStatementParseResult:
        pan_masked = extract_masked_pan_from_text(text)
        m_period = _SOT_PERIOD_RE.search(text)
        period_start = parse_cas_date(m_period.group(1)) if m_period else None
        period_end = parse_cas_date(m_period.group(2)) if m_period else None

        demat_account = "DEFAULT"
        m_demat = _SOT_DEMAT_RE.search(text)
        if m_demat:
            demat_account = f"{m_demat.group(1)}-{m_demat.group(2)}"

        lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
        holdings: List[ParsedInvestmentHolding] = []
        transactions: List[ParsedInvestmentTransaction] = []
        warnings: List[str] = []
        rejected_rows: List[dict] = []
        review_reasons: List[str] = []

        current_isin: Optional[str] = None
        current_chk_ok: bool = True
        current_symbol: str = ""
        in_holdings_section = False
        pending_date: Optional[date] = None
        desc_parts: List[str] = []
        num_vals: List[Decimal] = []

        def _flush_sot_tx() -> None:
            nonlocal pending_date, desc_parts, num_vals
            if not current_isin or pending_date is None or len(num_vals) < 2:
                pending_date = None
                desc_parts = []
                num_vals = []
                return
            buy_cr = abs(num_vals[0])
            sell_dr = abs(num_vals[1])
            desc = " ".join(desc_parts).strip()
            if sell_dr > 0 and buy_cr == 0:
                tx_type, units = "SELL", sell_dr
            elif buy_cr > 0 and sell_dr == 0:
                tx_type, units = "BUY", buy_cr
            else:
                tx_type = "SELL" if "DELIVERY OUT" in desc.upper() or "DEBIT" in desc.upper() else "BUY"
                units = sell_dr if tx_type == "SELL" else buy_cr
            asset_class = _classify_isin_asset(current_isin, current_symbol)
            transactions.append(
                ParsedInvestmentTransaction(
                    asset_class=asset_class,
                    isin=current_isin,
                    symbol_or_scheme=_clean_equity_symbol(current_symbol, current_isin)
                    if asset_class == AssetClass.STOCK
                    else (current_symbol or current_isin),
                    demat_account=demat_account,
                    tx_date=pending_date,
                    tx_type=tx_type,
                    units=units,
                    price_or_nav=Decimal("0"),
                    amount=Decimal("0"),
                    notes=desc[:200] if desc else None,
                    raw_metadata={"isin_check_digit_valid": current_chk_ok},
                )
            )
            pending_date = None
            desc_parts = []
            num_vals = []

        for idx, line in enumerate(lines, start=1):
            upper = line.upper()
            if upper.startswith("HOLDINGS AS ON"):
                _flush_sot_tx()
                in_holdings_section = True
                current_isin = None
                continue
            if upper.startswith("MESSAGES:-") or upper.startswith("* SYSTEM GENERATED"):
                _flush_sot_tx()
                break

            if in_holdings_section:
                m_iso = _ISIN_ONLY_RE.match(upper)
                if m_iso:
                    isin = m_iso.group(1)
                    # Collect non-NA holding rows if present
                    fmt_ok, chk_ok, _ = validate_isin(isin)
                    if fmt_ok and idx < len(lines):
                        if _ISIN_ONLY_RE.match(lines[idx].upper()) or _SOT_ISIN_RE.match(lines[idx]):
                            continue
                        name = lines[idx]
                        vals: List[Decimal] = []
                        for k in range(idx + 1, min(idx + 12, len(lines))):
                            line_k_upper = lines[k].upper()
                            if (
                                _ISIN_ONLY_RE.match(line_k_upper)
                                or _SOT_ISIN_RE.match(lines[k])
                                or line_k_upper.startswith(("HOLDINGS AS ON", "MESSAGES:-", "* SYSTEM GENERATED"))
                            ):
                                break
                            v = _parse_signed_num(lines[k])
                            if v is not None:
                                vals.append(v)
                        if vals:
                            qty = abs(vals[0])
                            rate = abs(vals[-2]) if len(vals) >= 2 else Decimal("0")
                            val = abs(vals[-1]) if len(vals) >= 2 else Decimal("0")
                            ac = _classify_isin_asset(isin, name)
                            holdings.append(
                                ParsedInvestmentHolding(
                                    asset_class=ac,
                                    isin=isin,
                                    name=name,
                                    quantity=qty,
                                    current_price=rate,
                                    current_value=val,
                                    as_of_date=period_end,
                                    broker_or_rta="ZERODHA BROKING LIMITED",
                                    demat_account=demat_account,
                                    symbol=_clean_equity_symbol(name, isin) if ac == AssetClass.STOCK else None,
                                    raw_metadata={"isin_check_digit_valid": chk_ok},
                                )
                            )
                continue

            m_isin = _SOT_ISIN_RE.match(line)
            if m_isin:
                _flush_sot_tx()
                isin = m_isin.group(1).upper()
                fmt_ok, chk_ok, _ = validate_isin(isin)
                if not fmt_ok:
                    rejected_rows.append({"line_number": idx, "isin": isin, "reason": "INVALID_ISIN_FORMAT"})
                    current_isin = None
                    continue
                current_isin = isin
                current_chk_ok = chk_ok
                current_symbol = isin
                continue

            m_sym = _SOT_SYMBOL_RE.match(line)
            if m_sym and current_isin:
                current_symbol = m_sym.group(1).strip()
                continue

            if current_isin is not None:
                if upper in {"DATE", "TRANSACTION DESCRIPTION", "BUY/CR", "SELL/DR", "BALANCE", "OPENING BALANCE"}:
                    continue
                if upper.startswith("CLOSING BALANCE") or upper.startswith("DIGITALLY SIGNED") or upper.startswith("REASON:") or upper.startswith("LOCATION:"):
                    _flush_sot_tx()
                    continue
                if re.match(r"^\d+\s*/\s*\d+$", line):
                    continue
                if pending_date is not None:
                    v = _parse_signed_num(line)
                    if v is not None:
                        num_vals.append(v)
                        if len(num_vals) >= 3:
                            _flush_sot_tx()
                        continue
                    if _ISO_DATE_ONLY_RE.match(line):
                        _flush_sot_tx()
                    else:
                        desc_parts.append(line)
                        continue
                m_dt = _ISO_DATE_ONLY_RE.match(line)
                if m_dt:
                    pending_date = parse_cas_date(m_dt.group(1))
                    desc_parts = []
                    num_vals = []
                    continue
                # Skip opening balance numeric value
                if _NUM_LINE_RE.match(line):
                    continue

        _flush_sot_tx()
        assign_occurrence_dedup_hashes(transactions)
        success = len(holdings) > 0 or len(transactions) > 0
        has_missing_period = not period_start or not period_end
        if has_missing_period:
            warnings.append("Statement period start/end dates were not detected in Zerodha SoT.")
            review_reasons.append("MISSING_STATEMENT_PERIOD")
        if not pan_masked:
            warnings.append("Investor PAN was not detected in Zerodha SoT.")
        is_partial = len(rejected_rows) > 0 or (len(holdings) == 0 and len(transactions) > 0)

        lifecycle = resolve_lifecycle_statuses(
            parsing_success=success,
            rejected_count=len(rejected_rows),
            review_reasons=review_reasons or None,
            is_partial_snapshot=is_partial,
            has_missing_period=has_missing_period,
        )
        return InvestmentStatementParseResult(
            parsing_success=success,
            status=lifecycle["status"],
            parsing_status=lifecycle["parsing_status"],
            completeness_status=lifecycle["completeness_status"],
            import_status=lifecycle["import_status"],
            reconciliation_status=lifecycle["reconciliation_status"],
            status_reasons=lifecycle["status_reasons"],
            source_type=StatementSource.ZERODHA_DEMAT_SOT,
            file_name=filename,
            file_hash=file_hash,
            statement_date=period_end,
            period_start=period_start,
            period_end=period_end,
            pan_masked=pan_masked,
            pan_verification_status=PanVerificationStatus.UNVERIFIED,
            holdings=holdings,
            transactions=transactions,
            warnings=warnings,
            rejected_count=len(rejected_rows),
            rejected_rows=rejected_rows[:50],
            is_partial_snapshot=is_partial,
            detected_source=StatementSource.ZERODHA_DEMAT_SOT.value,
            errors=[] if success else ["No demat holdings or transactions found in Zerodha SoT."],
        )
