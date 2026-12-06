"""
Financial Calculation Engine - NSDL / CDSL e-CAS Depository PDF Adapter
Parses NSDL and CDSL Consolidated Account Statements covering demat equities,
demat mutual funds, SGBs, corporate bonds/NCDs, G-Secs, and corporate actions.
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
    r"(\d{2}-[A-Za-z]{3}-\d{4}|\d{2}-\d{2}-\d{4}|\d{2}/\d{2}/\d{4})\s+[Tt][Oo]\s+(\d{2}-[A-Za-z]{3}-\d{4}|\d{2}-\d{2}-\d{4}|\d{2}/\d{2}/\d{4})"
)
DP_CLIENT_REGEX = re.compile(
    r"DP\s*ID\s*[:\-]?\s*([A-Z0-9]+)\s+Client\s*ID\s*[:\-]?\s*([A-Z0-9]+)",
    re.IGNORECASE,
)
ISIN_LINE_REGEX = re.compile(r"^(IN[A-Z0-9]{10})\s+(.+)$")
TX_LINE_REGEX = re.compile(
    r"^(\d{2}-[A-Za-z]{3}-\d{4}|\d{2}/\d{2}/\d{4}|\d{2}-\d{2}-\d{4})\s+(IN[A-Z0-9]{10})\s+(.+)$"
)
# Whitespace-delimited numeric token (supports integers & decimals, excludes percentages like 7.50%)
NUM_TOKEN_REGEX = re.compile(r"(?<!\S)\(?-?[\d,]+(?:\.\d+)?\)?(?!\S)")
TRAILING_NUM_BLOCK_REGEX = re.compile(r"((?:\s+\(?-?[\d,]+(?:\.\d+)?\)?){2,4})\s*$")
COUPON_PCT_REGEX = re.compile(r"(\d+(?:\.\d+)?)\s*%")
SPLIT_RATIO_REGEX = re.compile(r"(\d+(?:\.\d+)?)\s*[:/]\s*(\d+(?:\.\d+)?)")


def _detect_section_asset_class(line: str) -> Optional[AssetClass]:
    u = line.upper()
    if any(k in u for k in ("BOND", "DEBENTURE", "NCD", "GOVERNMENT SECURIT", "G-SEC", "SOVEREIGN GOLD", "SGB", "FIXED INCOME")):
        return AssetClass.BOND
    if "MUTUAL FUND" in u or "(M)" in u:
        return AssetClass.MUTUAL_FUND
    if "EQUIT" in u or "(E)" in u:
        return AssetClass.STOCK
    return None


def _classify_isin_and_section(isin: str, name: str, section_hint: Optional[AssetClass]) -> AssetClass:
    u_isin = isin.upper()
    u_name = name.upper()
    if u_isin.startswith("INF"):
        return AssetClass.MUTUAL_FUND
    if u_isin.startswith("IN00"):
        return AssetClass.BOND
    if any(k in u_name for k in ("BOND", "NCD", "DEBENTURE", "SGB", "G-SEC", "GOI ", "TBILL", "T-BILL")) or re.search(r"\d+\.\d+%", u_name):
        return AssetClass.BOND
    if section_hint is not None:
        return section_hint
    return AssetClass.STOCK


def _infer_bond_type(name: str, isin: str) -> str:
    u = name.upper()
    if "SGB" in u or "SOVEREIGN GOLD" in u:
        return "SGB"
    if isin.upper().startswith("IN00") or "GOI" in u or "G-SEC" in u or "GS " in u:
        return "GOVERNMENT"
    if "SDL" in u or "STATE DEV" in u:
        return "STATE_DEVELOPMENT"
    if "TAX FREE" in u or "TAX-FREE" in u:
        return "TAX_FREE"
    return "CORPORATE"


def _infer_stock_symbol(name: str, isin: str) -> str:
    cleaned = re.sub(r"\b(LIMITED|LTD\.?|INDIA|PVT\.?|PRIVATE|CORP\.?|CORPORATION|INDUSTRIES|IND\.?)\b", "", name.upper()).strip()
    tokens = [re.sub(r"[^A-Z0-9]", "", t) for t in cleaned.split() if re.sub(r"[^A-Z0-9]", "", t)]
    if tokens:
        joined = "".join(tokens)[:14]
        return joined or isin[:12]
    return isin[:12]


def _classify_depository_tx(desc: str) -> Tuple[str, Optional[Decimal]]:
    u = desc.upper()
    if "DIVIDEND" in u or "IDCW" in u or "COUPON" in u or "INTEREST" in u:
        return ("COUPON_PAYOUT" if ("COUPON" in u or "INTEREST" in u) else "DIVIDEND"), None
    if "BONUS" in u:
        return "BONUS", None
    if "SPLIT" in u or "SUB-DIVISION" in u or "SUBDIVISION" in u:
        m_ratio = SPLIT_RATIO_REGEX.search(u)
        if m_ratio:
            old_shares = Decimal(m_ratio.group(1))
            new_shares = Decimal(m_ratio.group(2))
            if old_shares > 0:
                return "SPLIT", (new_shares / old_shares)
        return "SPLIT", Decimal("1")
    if "SELL" in u or "DEBIT" in u or "REDEMPTION" in u or "TRANSFER OUT" in u:
        return "SELL", None
    return "BUY", None


class DepositoryCasAdapter(BaseInvestmentAdapter):
    SOURCE_NAME = "DEPOSITORY_CAS"

    def can_parse(self, text: str, filename: str) -> bool:
        upper = (text or "").upper()
        has_dep = "NSDL" in upper or "CDSL" in upper or "DP ID" in upper
        has_cas = "CONSOLIDATED ACCOUNT STATEMENT" in upper or "E-CAS" in upper or "DEMAT" in upper
        return has_dep and has_cas

    def parse_text(
        self,
        text: str,
        filename: str,
        file_hash: str,
        raw_bytes: Optional[bytes] = None,
    ) -> InvestmentStatementParseResult:
        upper = text.upper()
        source_type = StatementSource.CDSL_CAS if ("CDSL" in upper and "NSDL" not in upper) else StatementSource.NSDL_CAS

        period_start: Optional[date] = None
        period_end: Optional[date] = None
        m_period = PERIOD_REGEX.search(text)
        if m_period:
            period_start = parse_cas_date(m_period.group(1))
            period_end = parse_cas_date(m_period.group(2))

        pan_masked = extract_masked_pan_from_text(text)

        holdings: List[ParsedInvestmentHolding] = []
        transactions: List[ParsedInvestmentTransaction] = []

        current_demat = "DEFAULT"
        current_broker = source_type.value
        current_section: Optional[AssetClass] = None
        in_transactions_block = False

        for raw_line in text.splitlines():
            line = raw_line.strip()
            if not line:
                continue

            if "DEMAT TRANSACTION" in line.upper() or "TRANSACTION DETAILS" in line.upper():
                in_transactions_block = True
                current_section = None
                continue
            if "DEMAT HOLDING" in line.upper():
                in_transactions_block = False
                continue

            m_dp = DP_CLIENT_REGEX.search(line)
            if m_dp:
                current_demat = f"{m_dp.group(1).upper()}-{m_dp.group(2).upper()}"
                # Capture broker name if mentioned on same line before/after DP ID
                before_dp = line[: m_dp.start()].replace("Demat Account:", "").strip(" :-")
                after_dp = line[m_dp.end() :].strip(" :-")
                broker_candidate = before_dp or after_dp
                if broker_candidate:
                    current_broker = broker_candidate[:80]
                in_transactions_block = False
                continue

            m_tx = TX_LINE_REGEX.match(line)
            if m_tx:
                tx_dt = parse_cas_date(m_tx.group(1))
                if not tx_dt:
                    continue
                isin = m_tx.group(2).upper()
                rest = m_tx.group(3).strip()
                m_trail = TRAILING_NUM_BLOCK_REGEX.search(rest)
                if m_trail:
                    desc_part = rest[: m_trail.start()].strip()
                    parsed_nums = [parse_indian_decimal(tok) for tok in m_trail.group(1).split()]
                else:
                    nums = list(NUM_TOKEN_REGEX.finditer(rest))
                    desc_part = rest[: nums[0].start()].strip() if nums else rest
                    parsed_nums = [parse_indian_decimal(m.group(0)) for m in nums]
                tx_type, split_ratio = _classify_depository_tx(desc_part)
                units = abs(parsed_nums[0]) if len(parsed_nums) >= 1 else Decimal("0")
                price = abs(parsed_nums[1]) if len(parsed_nums) >= 2 else Decimal("0")
                amount = abs(parsed_nums[2]) if len(parsed_nums) >= 3 else (units * price).quantize(Decimal("0.01"))
                if tx_type == "DIVIDEND" and amount == 0 and len(parsed_nums) >= 1:
                    amount = abs(parsed_nums[-1])

                asset_class = _classify_isin_and_section(isin, desc_part, current_section)
                if tx_type == "COUPON_PAYOUT" and asset_class != AssetClass.BOND:
                    tx_type = "DIVIDEND"

                transactions.append(
                    ParsedInvestmentTransaction(
                        asset_class=asset_class,
                        isin=isin,
                        symbol_or_scheme=_infer_stock_symbol(desc_part, isin) if asset_class == AssetClass.STOCK else desc_part[:120],
                        demat_account=current_demat,
                        folio_number=current_demat if asset_class == AssetClass.MUTUAL_FUND else None,
                        tx_date=tx_dt,
                        tx_type=tx_type,
                        units=units,
                        price_or_nav=price,
                        amount=amount,
                        split_ratio=split_ratio,
                        notes=desc_part[:200],
                    )
                )
                continue

            sec = _detect_section_asset_class(line)
            if sec is not None and len(line) < 90 and not ISIN_LINE_REGEX.match(line):
                current_section = sec
                in_transactions_block = False
                continue

            m_isin = ISIN_LINE_REGEX.match(line)
            if m_isin and not in_transactions_block:
                isin = m_isin.group(1).upper()
                rest = m_isin.group(2).strip()
                m_trail = TRAILING_NUM_BLOCK_REGEX.search(rest)
                if m_trail:
                    name = rest[: m_trail.start()].strip(" -–")
                    parsed_nums = [parse_indian_decimal(tok) for tok in m_trail.group(1).split()]
                else:
                    nums = list(NUM_TOKEN_REGEX.finditer(rest))
                    if not nums:
                        continue
                    name = rest[: nums[0].start()].strip(" -–")
                    parsed_nums = [parse_indian_decimal(m.group(0)) for m in nums]
                qty = max(parsed_nums[0], Decimal("0"))
                avg_cost = Decimal("0")
                cur_price = Decimal("0")
                cur_val = Decimal("0")
                if len(parsed_nums) >= 4:
                    avg_cost = max(parsed_nums[1], Decimal("0"))
                    cur_price = max(parsed_nums[2], Decimal("0"))
                    cur_val = max(parsed_nums[3], Decimal("0"))
                elif len(parsed_nums) == 3:
                    cur_price = max(parsed_nums[1], Decimal("0"))
                    cur_val = max(parsed_nums[2], Decimal("0"))
                elif len(parsed_nums) == 2:
                    cur_val = max(parsed_nums[1], Decimal("0"))

                invested = (qty * avg_cost).quantize(Decimal("0.01")) if qty > 0 and avg_cost > 0 else Decimal("0")
                asset_class = _classify_isin_and_section(isin, name, current_section)
                coupon_rate: Optional[Decimal] = None
                if asset_class == AssetClass.BOND:
                    m_coupon = COUPON_PCT_REGEX.search(name)
                    if m_coupon:
                        coupon_rate = Decimal(m_coupon.group(1))

                holdings.append(
                    ParsedInvestmentHolding(
                        asset_class=asset_class,
                        isin=isin,
                        name=name or isin,
                        quantity=qty,
                        avg_cost=avg_cost,
                        invested_amount=invested,
                        current_price=cur_price,
                        current_value=cur_val,
                        as_of_date=period_end,
                        broker_or_rta=current_broker,
                        demat_account=current_demat,
                        folio_number=current_demat if asset_class == AssetClass.MUTUAL_FUND else None,
                        symbol=_infer_stock_symbol(name, isin) if asset_class == AssetClass.STOCK else None,
                        exchange="NSE",
                        scheme_code=isin if asset_class == AssetClass.MUTUAL_FUND else None,
                        bond_type=_infer_bond_type(name, isin) if asset_class == AssetClass.BOND else None,
                        coupon_rate=coupon_rate,
                    )
                )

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
            errors=[] if success else ["No demat holdings or transactions found in NSDL/CDSL e-CAS."],
        )
