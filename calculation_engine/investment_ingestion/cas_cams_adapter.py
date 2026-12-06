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
    parse_indian_decimal,
)
from .models import (
    AssetClass,
    InvestmentStatementParseResult,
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
CLOSING_UNITS_REGEX = re.compile(r"Closing\s+Unit\s+Balance\s*:\s*([\d,]+\.\d+)", re.IGNORECASE)
COST_VALUE_REGEX = re.compile(r"Total\s+Cost\s+Value\s*:\s*(?:INR|Rs\.?)?\s*([\d,]+\.\d+)", re.IGNORECASE)
MARKET_VALUE_REGEX = re.compile(r"Market\s+Value(?:\s+on\s+\d{2}-[A-Za-z]{3}-\d{4})?\s*:\s*(?:INR|Rs\.?)?\s*([\d,]+\.\d+)", re.IGNORECASE)
NAV_VALUE_REGEX = re.compile(r"NAV(?:\s+on\s+\d{2}-[A-Za-z]{3}-\d{4})?\s*:\s*(?:INR|Rs\.?)?\s*([\d,]+\.\d+)", re.IGNORECASE)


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
    if "systematic" in d or re.search(r"\bsip\b", d):
        return "SIP"
    if "redemption" in d or "redeem" in d or "swp" in d or units < 0 or amount < 0:
        return "SELL"
    return "BUY"


def _infer_plan_and_option(scheme_name: str) -> Tuple[str, str]:
    lower = scheme_name.lower()
    plan = "Regular" if ("regular" in lower and "direct" not in lower) else "Direct"
    if "bonus" in lower:
        option = "Bonus"
    elif "idcw" in lower or "dividend" in lower:
        option = "IDCW"
    else:
        option = "Growth"
    return plan, option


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
            plan_type, div_opt = _infer_plan_and_option(scheme_name)
            qty = closing_units if closing_units is not None else Decimal("0")
            invested = cost_value if cost_value is not None else Decimal("0")
            cur_val = market_value if market_value is not None else Decimal("0")
            nav = current_nav if current_nav is not None else Decimal("0")
            if nav == 0 and qty > 0 and cur_val > 0:
                nav = (cur_val / qty).quantize(Decimal("0.0001"))
            avg_cost = (invested / qty).quantize(Decimal("0.0001")) if qty > 0 and invested > 0 else Decimal("0")

            holdings.append(
                ParsedInvestmentHolding(
                    asset_class=AssetClass.MUTUAL_FUND,
                    isin=current_isin,
                    name=scheme_name,
                    quantity=max(qty, Decimal("0")),
                    avg_cost=max(avg_cost, Decimal("0")),
                    invested_amount=max(invested, Decimal("0")),
                    current_price=max(nav, Decimal("0")),
                    current_value=max(cur_val, Decimal("0")),
                    as_of_date=period_end,
                    broker_or_rta=source_type.value,
                    demat_account="SOA",
                    folio_number=current_folio or "UNKNOWN_FOLIO",
                    scheme_code=current_isin or scheme_name[:32],
                    fund_house=current_amc,
                    plan_type=plan_type,
                    dividend_option=div_opt,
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

        for raw_line in text.splitlines():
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
                closing_units = parse_indian_decimal(m_cu.group(1))
            m_cv = COST_VALUE_REGEX.search(line)
            if m_cv:
                cost_value = parse_indian_decimal(m_cv.group(1))
            m_mv = MARKET_VALUE_REGEX.search(line)
            if m_mv:
                market_value = parse_indian_decimal(m_mv.group(1))
            m_nv = NAV_VALUE_REGEX.search(line)
            if m_nv:
                current_nav = parse_indian_decimal(m_nv.group(1))
            if m_cu or m_cv or m_mv or m_nv:
                continue

            m_tx = TX_LINE_REGEX.match(line)
            if m_tx and (current_scheme or current_isin):
                tx_dt = parse_cas_date(m_tx.group(1))
                if not tx_dt:
                    continue
                rest = m_tx.group(2).strip()
                nums = list(NUM_TOKEN_REGEX.finditer(rest))
                if not nums:
                    continue
                desc = rest[: nums[0].start()].strip()
                parsed_nums = [parse_indian_decimal(m.group(0)) for m in nums]
                tx_type = _classify_mf_tx(desc, parsed_nums[0], parsed_nums[1] if len(parsed_nums) > 1 else Decimal("0"))

                if tx_type in ("STAMP_DUTY", "STT"):
                    if scheme_txs and scheme_txs[-1].tx_date == tx_dt:
                        scheme_txs[-1].charges += abs(parsed_nums[0])
                    continue

                amount = abs(parsed_nums[0])
                units = abs(parsed_nums[1]) if len(parsed_nums) >= 2 else Decimal("0")
                nav = abs(parsed_nums[2]) if len(parsed_nums) >= 3 else Decimal("0")

                scheme_txs.append(
                    ParsedInvestmentTransaction(
                        asset_class=AssetClass.MUTUAL_FUND,
                        isin=current_isin,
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
        return InvestmentStatementParseResult(
            parsing_success=success,
            source_type=source_type,
            file_name=filename,
            file_hash=file_hash,
            statement_date=period_end,
            period_start=period_start,
            period_end=period_end,
            pan_masked=pan_masked,
            holdings=holdings,
            transactions=transactions,
            detected_source=source_type.value,
            errors=[] if success else ["No mutual fund folios or transactions found in CAS document."],
        )
