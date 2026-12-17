"""
Financial Calculation Engine - CAMS / KFintech / MFCentral CAS PDF Adapter
Parses Consolidated Account Statements (non-demat / SoA Mutual Funds).
"""

import re
from datetime import date
from decimal import Decimal
from typing import List, Optional, Tuple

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

PERIOD_REGEX = re.compile(
    r"(\d{2}-[A-Za-z]{3}-\d{4})\s+[Tt][Oo]\s+(\d{2}-[A-Za-z]{3}-\d{4})"
)
FOLIO_REGEX = re.compile(r"Folio\s+No\s*:\s*([A-Za-z0-9\s/\-]+?)(?:\s{2,}|PAN|KYC|$)", re.IGNORECASE)
SCHEME_ISIN_REGEX = re.compile(r"^(.*?)\s*[-–]\s*ISIN\s*:\s*(INF[A-Z0-9]{9})", re.IGNORECASE)
INLINE_ISIN_REGEX = re.compile(r"\bISIN\s*:\s*(INF[A-Z0-9]{9})\b", re.IGNORECASE)
TX_LINE_REGEX = re.compile(
    r"^(\d{2}-[A-Za-z]{3}-\d{4}|\d{2}/\d{2}/\d{4})\s+(.+)$"
)
NUM_TOKEN_REGEX = re.compile(r"(?<!\S)\(?-?[\d,]+\.\d+\)?(?!\S)")
CLOSING_UNITS_REGEX = re.compile(r"Closing\s+Unit\s+Balance\s*:\s*([\d,]+(?:\.\d+)?)", re.IGNORECASE)
COST_VALUE_REGEX = re.compile(r"Total\s+Cost\s+Value\s*:\s*(?:INR|Rs\.?)?\s*([\d,]+(?:\.\d+)?)", re.IGNORECASE)
MARKET_VALUE_REGEX = re.compile(r"Market\s+Value(?:\s+on\s+\d{2}-[A-Za-z]{3}-\d{4})?\s*:\s*(?:INR|Rs\.?)?\s*([\d,]+(?:\.\d+)?)", re.IGNORECASE)
NAV_VALUE_REGEX = re.compile(r"NAV(?:\s+on\s+\d{2}-[A-Za-z]{3}-\d{4})?\s*:\s*(?:INR|Rs\.?)?\s*([\d,]+(?:\.\d+)?)", re.IGNORECASE)


def _classify_mf_tx(desc: str, amount: Decimal, units: Decimal) -> str:
    d = desc.lower()
    if "stamp duty" in d:
        return "STAMP_DUTY"
    if "stt" in d and "paid" in d:
        return "STT"
    if "dividend" in d or "idcw" in d:
        if "reinvest" in d:
            return "BUY"
        return "DIVIDEND"
    if "bonus" in d:
        return "BONUS"
    if "switch-in" in d or "switch in" in d or "stp in" in d or "lateral shift in" in d:
        return "SWITCH_IN"
    if "switch-out" in d or "switch out" in d or "stp out" in d or "lateral shift out" in d:
        return "SWITCH_OUT"
    if "redemption" in d or "redeem" in d or "swp" in d or "withdrawal" in d or "reversal" in d or units < 0 or amount < 0:
        return "SELL"
    if "systematic" in d or re.search(r"\bsip\b", d):
        return "SIP"
    return "BUY"


def _infer_plan_and_option(scheme_name: str) -> Tuple[str, str, bool]:
    lower = scheme_name.lower()
    has_direct = "direct" in lower
    has_regular = "regular" in lower
    plan_explicit = has_direct or has_regular
    plan = "Regular" if (has_regular and not has_direct) else "Direct"
    if "bonus" in lower:
        option = "Bonus"
    elif "idcw" in lower or "dividend" in lower:
        option = "IDCW"
    else:
        option = "Growth"
    return plan, option, plan_explicit


class CamsCasAdapter(BaseInvestmentAdapter):
    SOURCE_NAME = "CAMS_CAS"

    def can_parse(self, text: str, filename: str) -> bool:
        upper = (text or "").upper()
        has_cas_header = "CONSOLIDATED ACCOUNT STATEMENT" in upper or "FOLIO NO:" in upper
        has_rta_marker = any(k in upper for k in ("CAMS", "KFINTECH", "KARVY", "MFCENTRAL"))
        # If it is explicitly NSDL/CDSL demat e-CAS without CAMS/KFintech SoA markers, defer to depository adapter
        is_depository_only = ("NSDL" in upper or "CDSL" in upper) and not has_rta_marker
        if is_depository_only:
            return False
        return (has_cas_header and has_rta_marker) or ("FOLIO NO:" in upper and "INF" in upper)

    def parse_text(
        self,
        text: str,
        filename: str,
        file_hash: str,
        raw_bytes: Optional[bytes] = None,
    ) -> InvestmentStatementParseResult:
        upper = text.upper()
        source_type = StatementSource.KFINTECH_CAS if ("KFINTECH" in upper and "CAMS" not in upper) else StatementSource.CAMS_CAS

        period_start: Optional[date] = None
        period_end: Optional[date] = None
        m_period = PERIOD_REGEX.search(text)
        if m_period:
            period_start = parse_cas_date(m_period.group(1))
            period_end = parse_cas_date(m_period.group(2))

        pan_masked = extract_masked_pan_from_text(text)

        holdings: List[ParsedInvestmentHolding] = []
        transactions: List[ParsedInvestmentTransaction] = []
        warnings: List[str] = []
        rejected_rows: List[dict] = []
        review_reasons: List[str] = []
        seen_holding_keys = set()

        current_amc = "Other"
        current_folio: Optional[str] = None
        current_scheme: Optional[str] = None
        current_isin: Optional[str] = None
        scheme_txs: List[ParsedInvestmentTransaction] = []
        closing_units: Optional[Decimal] = None
        cost_value: Optional[Decimal] = None
        market_value: Optional[Decimal] = None
        current_nav: Optional[Decimal] = None

        def _flush_scheme():
            nonlocal current_scheme, current_isin, scheme_txs, closing_units, cost_value, market_value, current_nav
            if not current_scheme and not current_isin:
                return
            scheme_name = (current_scheme or current_isin or "Mutual Fund Scheme").strip()
            plan_type, div_opt, plan_explicit = _infer_plan_and_option(scheme_name)
            fmt_ok, chk_ok, norm_isin = validate_isin(current_isin)
            if current_isin and not fmt_ok:
                rejected_rows.append({"scheme": scheme_name, "isin": current_isin, "reason": "INVALID_ISIN_FORMAT"})
                warnings.append(f"Scheme '{scheme_name}' has malformed ISIN '{current_isin}'.")
                norm_isin = None
                review_reasons.append("INVALID_ISIN")
            elif norm_isin and not chk_ok:
                warnings.append(f"Scheme '{scheme_name}' ISIN '{norm_isin}' failed ISO-6166 check digit validation.")
                review_reasons.append("ISIN_CHECK_DIGIT_WARNING")

            if not plan_explicit:
                warnings.append(f"Scheme '{scheme_name}' omitted Direct/Regular plan marker; defaulting to Direct until AMFI verification.")

            qty = closing_units if closing_units is not None else Decimal("0")
            invested = cost_value if cost_value is not None else Decimal("0")
            cur_val = market_value if market_value is not None else Decimal("0")
            nav = current_nav if current_nav is not None else Decimal("0")
            if closing_units is None and len(scheme_txs) > 0:
                warnings.append(f"Scheme '{scheme_name}' omitted Closing Unit Balance summary.")
                review_reasons.append("MISSING_CLOSING_SUMMARY")
            if qty < 0 or invested < 0 or cur_val < 0 or nav < 0:
                rejected_rows.append({"scheme": scheme_name, "isin": current_isin, "reason": "NEGATIVE_HOLDING_VALUES"})
                current_scheme = None
                current_isin = None
                scheme_txs = []
                closing_units = None
                cost_value = None
                market_value = None
                current_nav = None
                return

            if nav == 0 and qty > 0 and cur_val > 0:
                nav = (cur_val / qty).quantize(Decimal("0.0001"))
            avg_cost = (invested / qty).quantize(Decimal("0.0001")) if qty > 0 and invested > 0 else Decimal("0")

            h_key = (norm_isin or scheme_name.upper(), current_folio or "UNKNOWN_FOLIO")
            if h_key in seen_holding_keys:
                warnings.append(f"Duplicate holding block detected in CAS for folio '{current_folio or 'UNKNOWN_FOLIO'}' ({norm_isin or scheme_name}).")
                review_reasons.append("DUPLICATE_HOLDING_ROW")
            else:
                seen_holding_keys.add(h_key)
                holdings.append(
                    ParsedInvestmentHolding(
                        asset_class=AssetClass.MUTUAL_FUND,
                        isin=norm_isin,
                        name=scheme_name,
                        quantity=qty,
                        avg_cost=avg_cost,
                        invested_amount=invested,
                        current_price=nav,
                        current_value=cur_val,
                        as_of_date=period_end,
                        broker_or_rta=source_type.value,
                        demat_account="SOA",
                        folio_number=current_folio or "UNKNOWN_FOLIO",
                        scheme_code=norm_isin or scheme_name[:32],
                        fund_house=current_amc,
                        plan_type=plan_type,
                        dividend_option=div_opt,
                        raw_metadata={
                            "plan_explicit": plan_explicit,
                            "isin_check_digit_valid": chk_ok if norm_isin else False,
                        },
                    )
                )
            transactions.extend(scheme_txs)
            current_scheme = None
            current_isin = None
            scheme_txs = []
            closing_units = None
            cost_value = None
            market_value = None
            current_nav = None

        has_missing_summary = False
        for line_no, raw_line in enumerate(text.splitlines(), start=1):
            line = raw_line.strip()
            if not line:
                continue

            if line.lower().endswith("mutual fund") and len(line) < 90 and "isin" not in line.lower():
                current_amc = line
                continue

            m_folio = FOLIO_REGEX.search(line)
            if m_folio:
                _flush_scheme()
                current_folio = re.sub(r"\s+", " ", m_folio.group(1)).strip()
                continue

            m_scheme = SCHEME_ISIN_REGEX.search(line)
            if m_scheme:
                _flush_scheme()
                raw_name = m_scheme.group(1).strip()
                # Strip common RTA prefix codes like "PPLF-" or "128G-"
                raw_name = re.sub(r"^[A-Z0-9]{2,8}-(?=[A-Za-z])", "", raw_name).strip()
                current_scheme = raw_name
                current_isin = m_scheme.group(2).upper()
                continue

            if "ISIN:" in line.upper() and not current_isin:
                m_in = INLINE_ISIN_REGEX.search(line)
                if m_in:
                    current_isin = m_in.group(1).upper()
                    if not current_scheme:
                        current_scheme = line.split("ISIN")[0].strip(" -–:")

            # Closing summary line(s)
            m_cu = CLOSING_UNITS_REGEX.search(line)
            if m_cu:
                r_cu = parse_indian_decimal_strict(m_cu.group(1), allow_negative=False)
                if r_cu.status == DecimalParseStatus.VALID:
                    closing_units = r_cu.value
                else:
                    rejected_rows.append({"line_number": line_no, "field": "closing_units", "raw_value": r_cu.raw_value, "parse_status": r_cu.status.value, "reason": r_cu.error or "INVALID_CLOSING_UNITS"})
                    review_reasons.append("INVALID_CLOSING_SUMMARY")
            m_cv = COST_VALUE_REGEX.search(line)
            if m_cv:
                r_cv = parse_indian_decimal_strict(m_cv.group(1), allow_negative=False)
                if r_cv.status == DecimalParseStatus.VALID:
                    cost_value = r_cv.value
                else:
                    rejected_rows.append({"line_number": line_no, "field": "cost_value", "raw_value": r_cv.raw_value, "parse_status": r_cv.status.value, "reason": r_cv.error or "INVALID_COST_VALUE"})
                    review_reasons.append("INVALID_CLOSING_SUMMARY")
            m_mv = MARKET_VALUE_REGEX.search(line)
            if m_mv:
                r_mv = parse_indian_decimal_strict(m_mv.group(1), allow_negative=False)
                if r_mv.status == DecimalParseStatus.VALID:
                    market_value = r_mv.value
                else:
                    rejected_rows.append({"line_number": line_no, "field": "market_value", "raw_value": r_mv.raw_value, "parse_status": r_mv.status.value, "reason": r_mv.error or "INVALID_MARKET_VALUE"})
                    review_reasons.append("INVALID_CLOSING_SUMMARY")
            m_nv = NAV_VALUE_REGEX.search(line)
            if m_nv:
                r_nv = parse_indian_decimal_strict(m_nv.group(1), allow_negative=False)
                if r_nv.status == DecimalParseStatus.VALID:
                    current_nav = r_nv.value
                else:
                    rejected_rows.append({"line_number": line_no, "field": "nav", "raw_value": r_nv.raw_value, "parse_status": r_nv.status.value, "reason": r_nv.error or "INVALID_NAV"})
                    review_reasons.append("INVALID_CLOSING_SUMMARY")
            if m_cu or m_cv or m_mv or m_nv:
                continue

            m_tx = TX_LINE_REGEX.match(line)
            if m_tx and (current_scheme or current_isin):
                tx_dt = parse_cas_date(m_tx.group(1))
                if not tx_dt:
                    rejected_rows.append({"line_number": line_no, "line": line[:160], "reason": "INVALID_TX_DATE"})
                    continue
                rest = m_tx.group(2).strip()
                nums = list(NUM_TOKEN_REGEX.finditer(rest))
                if not nums:
                    rejected_rows.append({"line_number": line_no, "line": line[:160], "reason": "MISSING_NUMERIC_FIELDS"})
                    continue
                desc = rest[: nums[0].start()].strip()
                numeric_tail = rest[nums[0].start():].strip()
                tail_tokens = [
                    tok for tok in numeric_tail.split()
                    if tok.upper() not in ("(CR)", "(DR)", "CR", "DR", "INR", "RS.", "RS")
                ]
                col_names = ("amount", "units", "nav", "balance_units")
                parsed_nums: List[Decimal] = []
                bad_num_res = None
                bad_field = "numeric_value"
                for col_idx, raw_tok in enumerate(tail_tokens):
                    pr = parse_indian_decimal_strict(raw_tok, allow_negative=True)
                    if pr.status != DecimalParseStatus.VALID or pr.value is None:
                        bad_num_res = pr
                        bad_field = col_names[col_idx] if col_idx < len(col_names) else f"col_{col_idx}"
                        break
                    parsed_nums.append(pr.value)
                if bad_num_res is not None or not parsed_nums:
                    rejected_rows.append({
                        "line_number": line_no,
                        "field": bad_field,
                        "line": line[:160],
                        "raw_value": bad_num_res.raw_value if bad_num_res else numeric_tail[:60],
                        "parse_status": bad_num_res.status.value if bad_num_res else DecimalParseStatus.MISSING.value,
                        "reason": (bad_num_res.error if bad_num_res else None) or "INVALID_NUMERIC_VALUE",
                    })
                    continue

                tx_type = _classify_mf_tx(desc, parsed_nums[0], parsed_nums[1] if len(parsed_nums) > 1 else Decimal("0"))

                if tx_type in ("STAMP_DUTY", "STT"):
                    if scheme_txs and scheme_txs[-1].tx_date == tx_dt:
                        scheme_txs[-1].charges += abs(parsed_nums[0])
                    continue

                amount = abs(parsed_nums[0])
                units = abs(parsed_nums[1]) if len(parsed_nums) >= 2 else Decimal("0")
                nav = abs(parsed_nums[2]) if len(parsed_nums) >= 3 else Decimal("0")
                _, _, clean_tx_isin = validate_isin(current_isin)

                scheme_txs.append(
                    ParsedInvestmentTransaction(
                        asset_class=AssetClass.MUTUAL_FUND,
                        isin=clean_tx_isin,
                        symbol_or_scheme=(current_scheme or current_isin or "MF").strip(),
                        demat_account="SOA",
                        folio_number=current_folio or "UNKNOWN_FOLIO",
                        tx_date=tx_dt,
                        tx_type=tx_type,
                        units=units,
                        price_or_nav=nav,
                        amount=amount,
                        charges=Decimal("0"),
                        notes=desc[:200],
                    )
                )

        _flush_scheme()
        assign_occurrence_dedup_hashes(transactions)

        success = len(holdings) > 0 or len(transactions) > 0
        has_missing_period = not period_start or not period_end
        if has_missing_period:
            warnings.append("Statement period start/end dates were not detected.")
            review_reasons.append("MISSING_STATEMENT_PERIOD")
        if "MISSING_CLOSING_SUMMARY" in review_reasons:
            has_missing_summary = True
        if not pan_masked:
            warnings.append("Investor PAN was not detected in CAS header.")
        is_partial = len(rejected_rows) > 0 or (len(holdings) == 0 and len(transactions) > 0)
        lifecycle = resolve_lifecycle_statuses(
            parsing_success=success,
            rejected_count=len(rejected_rows),
            review_reasons=review_reasons if review_reasons else None,
            is_partial_snapshot=is_partial,
            has_missing_period=has_missing_period,
            has_missing_summary=has_missing_summary,
        )
        return InvestmentStatementParseResult(
            parsing_success=success,
            status=lifecycle["status"],
            parsing_status=lifecycle["parsing_status"],
            completeness_status=lifecycle["completeness_status"],
            import_status=lifecycle["import_status"],
            reconciliation_status=lifecycle["reconciliation_status"],
            status_reasons=lifecycle["status_reasons"],
            source_type=source_type,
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
            detected_source=source_type.value,
            errors=[] if success else ["No mutual fund folios or transactions found in CAS document."],
        )
