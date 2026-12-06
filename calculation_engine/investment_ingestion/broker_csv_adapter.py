"""
Financial Calculation Engine - Broker CSV & Generic Investment CSV Adapter
Supports Zerodha Console (holdings.csv, tradebook.csv), Groww exports, and Generic Investment CSV.
"""

import csv
import io
from datetime import date
from decimal import Decimal
from typing import Dict, List, Optional

from .base_adapter import (
    BaseInvestmentAdapter,
    assign_occurrence_dedup_hashes,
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


def _sanitize_cell(val: Optional[str]) -> str:
    if val is None:
        return ""
    s = str(val).strip()
    if s.startswith(("=", "+", "-", "@")) and not s[1:].replace(".", "").replace(",", "").isdigit():
        s = s.lstrip("=+-@").strip()
    return s


def _norm_headers(fieldnames: List[str]) -> Dict[str, str]:
    return {h.strip().lower(): h for h in fieldnames if h}


def _infer_asset_from_isin_or_label(isin: Optional[str], label: str, explicit_asset: Optional[str] = None) -> AssetClass:
    if explicit_asset:
        u = explicit_asset.strip().upper()
        if "MUTUAL" in u or u == "MF":
            return AssetClass.MUTUAL_FUND
        if "BOND" in u or "NCD" in u or "SGB" in u or "GSEC" in u:
            return AssetClass.BOND
        if "STOCK" in u or "EQUIT" in u:
            return AssetClass.STOCK
    if isin:
        u_isin = isin.strip().upper()
        if u_isin.startswith("INF"):
            return AssetClass.MUTUAL_FUND
        if u_isin.startswith("IN00"):
            return AssetClass.BOND
    u_lbl = label.upper()
    if any(k in u_lbl for k in ("BOND", "SGB", "NCD", "DEBENTURE", "G-SEC")):
        return AssetClass.BOND
    return AssetClass.STOCK


def _parse_iso_or_cas_date(raw: Optional[str]) -> Optional[date]:
    if not raw:
        return None
    s = str(raw).strip().split("T")[0].split(" ")[0]
    return parse_cas_date(s)


class BrokerCsvAdapter(BaseInvestmentAdapter):
    SOURCE_NAME = "BROKER_CSV"

    def can_parse(self, text: str, filename: str) -> bool:
        fn = (filename or "").lower()
        if fn.endswith(".pdf") or (text or "").lstrip().startswith("%PDF"):
            return False
        first_line = (text or "").lstrip().splitlines()[0].lower() if (text or "").strip() else ""
        if not first_line or "," not in first_line:
            return False
        investment_markers = (
            "isin",
            "instrument",
            "tradingsymbol",
            "trade_date",
            "scheme name",
            "folio number",
            "qty.",
            "asset_class",
            "stock name",
        )
        return any(m in first_line for m in investment_markers)

    def parse_text(
        self,
        text: str,
        filename: str,
        file_hash: str,
        raw_bytes: Optional[bytes] = None,
    ) -> InvestmentStatementParseResult:
        reader = csv.DictReader(io.StringIO(text.strip()))
        fieldnames = reader.fieldnames or []
        hdrs = _norm_headers(fieldnames)
        fn_lower = (filename or "").lower()

        holdings: List[ParsedInvestmentHolding] = []
        transactions: List[ParsedInvestmentTransaction] = []
        source_type = StatementSource.GENERIC_INVESTMENT_CSV

        is_zerodha_holdings = "instrument" in hdrs and ("qty." in hdrs or "qty" in hdrs) and ("avg. cost" in hdrs or "avg cost" in hdrs)
        is_zerodha_console_holdings = "symbol" in hdrs and "isin" in hdrs and "quantity available" in hdrs
        is_zerodha_tradebook = "trade_date" in hdrs and "trade_type" in hdrs and ("symbol" in hdrs or "isin" in hdrs)
        is_groww_mf = "scheme name" in hdrs and ("units" in hdrs or "folio number" in hdrs)
        is_groww_stocks = "stock name" in hdrs and "isin" in hdrs

        if is_zerodha_holdings or is_zerodha_console_holdings:
            source_type = StatementSource.ZERODHA_CSV
            for row in reader:
                sym = _sanitize_cell(row.get(hdrs.get("instrument") or hdrs.get("symbol") or ""))
                if not sym:
                    continue
                isin = _sanitize_cell(row.get(hdrs.get("isin") or "")).upper() or None
                qty = max(parse_indian_decimal(row.get(hdrs.get("qty.") or hdrs.get("qty") or hdrs.get("quantity available") or "")), Decimal("0"))
                avg_cost = max(parse_indian_decimal(row.get(hdrs.get("avg. cost") or hdrs.get("avg cost") or hdrs.get("average price") or "")), Decimal("0"))
                ltp = max(parse_indian_decimal(row.get(hdrs.get("ltp") or "")), Decimal("0"))
                cur_val = max(parse_indian_decimal(row.get(hdrs.get("cur. val") or hdrs.get("cur val") or "")), (qty * ltp).quantize(Decimal("0.01")))
                asset_class = _infer_asset_from_isin_or_label(isin, sym)
                holdings.append(
                    ParsedInvestmentHolding(
                        asset_class=asset_class,
                        isin=isin,
                        name=sym,
                        symbol=sym if asset_class == AssetClass.STOCK else None,
                        exchange="NSE",
                        quantity=qty,
                        avg_cost=avg_cost,
                        invested_amount=(qty * avg_cost).quantize(Decimal("0.01")),
                        current_price=ltp,
                        current_value=cur_val,
                        broker_or_rta="ZERODHA",
                        demat_account="ZERODHA",
                    )
                )

        elif is_zerodha_tradebook:
            source_type = StatementSource.ZERODHA_CSV
            for row in reader:
                sym = _sanitize_cell(row.get(hdrs.get("symbol") or ""))
                isin = _sanitize_cell(row.get(hdrs.get("isin") or "")).upper() or None
                tx_dt = _parse_iso_or_cas_date(row.get(hdrs.get("trade_date") or ""))
                if not sym or not tx_dt:
                    continue
                raw_type = _sanitize_cell(row.get(hdrs.get("trade_type") or "")).upper()
                tx_type = "SELL" if "SELL" in raw_type else "BUY"
                qty = abs(parse_indian_decimal(row.get(hdrs.get("quantity") or "")))
                price = abs(parse_indian_decimal(row.get(hdrs.get("price") or "")))
                amount = (qty * price).quantize(Decimal("0.01"))
                asset_class = _infer_asset_from_isin_or_label(isin, sym)
                transactions.append(
                    ParsedInvestmentTransaction(
                        asset_class=asset_class,
                        isin=isin,
                        symbol_or_scheme=sym,
                        demat_account="ZERODHA",
                        tx_date=tx_dt,
                        tx_type=tx_type,
                        units=qty,
                        price_or_nav=price,
                        amount=amount,
                        notes=f"Zerodha tradebook order {_sanitize_cell(row.get(hdrs.get('order_id') or ''))}".strip(),
                    )
                )

        elif is_groww_mf or is_groww_stocks or "groww" in fn_lower:
            source_type = StatementSource.GROWW_CSV
            for row in reader:
                isin = _sanitize_cell(row.get(hdrs.get("isin") or "")).upper() or None
                name = _sanitize_cell(row.get(hdrs.get("scheme name") or hdrs.get("stock name") or hdrs.get("symbol") or ""))
                if not name:
                    continue
                folio = _sanitize_cell(row.get(hdrs.get("folio number") or "")) or None
                tx_dt = _parse_iso_or_cas_date(row.get(hdrs.get("execution date") or hdrs.get("date") or ""))
                units = abs(parse_indian_decimal(row.get(hdrs.get("units") or hdrs.get("quantity") or "")))
                nav_or_price = abs(parse_indian_decimal(row.get(hdrs.get("nav") or hdrs.get("buy price") or hdrs.get("price") or "")))
                amount = abs(parse_indian_decimal(row.get(hdrs.get("amount") or ""))) or (units * nav_or_price).quantize(Decimal("0.01"))
                asset_class = AssetClass.MUTUAL_FUND if is_groww_mf else _infer_asset_from_isin_or_label(isin, name)

                order_type_raw = _sanitize_cell(row.get(hdrs.get("order type") or hdrs.get("type") or "")).upper()
                if tx_dt:
                    if "SIP" in order_type_raw:
                        tx_type = "SIP"
                    elif "SELL" in order_type_raw or "REDEEM" in order_type_raw:
                        tx_type = "SELL"
                    else:
                        tx_type = "BUY"
                    transactions.append(
                        ParsedInvestmentTransaction(
                            asset_class=asset_class,
                            isin=isin,
                            symbol_or_scheme=name,
                            demat_account="GROWW",
                            folio_number=folio,
                            tx_date=tx_dt,
                            tx_type=tx_type,
                            units=units,
                            price_or_nav=nav_or_price,
                            amount=amount,
                            notes=f"Groww {order_type_raw or tx_type}",
                        )
                    )
                else:
                    holdings.append(
                        ParsedInvestmentHolding(
                            asset_class=asset_class,
                            isin=isin,
                            name=name,
                            symbol=name[:16].upper() if asset_class == AssetClass.STOCK else None,
                            quantity=units,
                            avg_cost=nav_or_price,
                            invested_amount=amount,
                            current_price=nav_or_price,
                            current_value=amount,
                            broker_or_rta="GROWW",
                            demat_account="GROWW",
                            folio_number=folio,
                            scheme_code=isin if asset_class == AssetClass.MUTUAL_FUND else None,
                        )
                    )

        else:
            # Generic Investment CSV fallback
            for row in reader:
                isin = _sanitize_cell(row.get(hdrs.get("isin") or "")).upper() or None
                sym = _sanitize_cell(row.get(hdrs.get("symbol") or ""))
                name = _sanitize_cell(row.get(hdrs.get("name") or hdrs.get("scheme_name") or "")) or sym or (isin or "")
                if not name:
                    continue
                demat = _sanitize_cell(row.get(hdrs.get("demat_account") or hdrs.get("broker") or "")) or "DEFAULT"
                folio = _sanitize_cell(row.get(hdrs.get("folio_number") or "")) or None
                asset_class = _infer_asset_from_isin_or_label(isin, name, row.get(hdrs.get("asset_class") or ""))
                tx_dt = _parse_iso_or_cas_date(row.get(hdrs.get("date") or hdrs.get("transaction_date") or ""))
                qty = abs(parse_indian_decimal(row.get(hdrs.get("quantity") or hdrs.get("units") or "")))
                price = abs(parse_indian_decimal(row.get(hdrs.get("price") or hdrs.get("nav") or "")))
                amount = abs(parse_indian_decimal(row.get(hdrs.get("amount") or ""))) or (qty * price).quantize(Decimal("0.01"))
                charges = abs(parse_indian_decimal(row.get(hdrs.get("charges") or hdrs.get("stamp_duty") or "")))
                raw_tx_type = _sanitize_cell(row.get(hdrs.get("type") or hdrs.get("tx_type") or "")).upper()
                if raw_tx_type in ("REDEMPTION", "REDEEM", "SWP", "SALE"):
                    tx_type = "SELL"
                elif raw_tx_type in ("PURCHASE", "ALLOTMENT"):
                    tx_type = "BUY"
                elif raw_tx_type in ("SWITCH IN", "SWITCH-IN"):
                    tx_type = "SWITCH_IN"
                elif raw_tx_type in ("SWITCH OUT", "SWITCH-OUT"):
                    tx_type = "SWITCH_OUT"
                else:
                    tx_type = raw_tx_type

                if tx_dt and tx_type:
                    transactions.append(
                        ParsedInvestmentTransaction(
                            asset_class=asset_class,
                            isin=isin,
                            symbol_or_scheme=sym or name,
                            demat_account=demat,
                            folio_number=folio,
                            tx_date=tx_dt,
                            tx_type=tx_type,
                            units=qty,
                            price_or_nav=price,
                            amount=amount,
                            charges=charges,
                        )
                    )
                else:
                    holdings.append(
                        ParsedInvestmentHolding(
                            asset_class=asset_class,
                            isin=isin,
                            name=name,
                            symbol=sym or (name[:16].upper() if asset_class == AssetClass.STOCK else None),
                            quantity=qty,
                            avg_cost=price,
                            invested_amount=amount,
                            current_price=price,
                            current_value=amount,
                            demat_account=demat,
                            folio_number=folio,
                            scheme_code=isin if asset_class == AssetClass.MUTUAL_FUND else None,
                        )
                    )

        assign_occurrence_dedup_hashes(transactions)
        latest_tx_date = max((t.tx_date for t in transactions), default=None)
        success = len(holdings) > 0 or len(transactions) > 0
        return InvestmentStatementParseResult(
            parsing_success=success,
            source_type=source_type,
            file_name=filename,
            file_hash=file_hash,
            statement_date=latest_tx_date,
            holdings=holdings,
            transactions=transactions,
            detected_source=source_type.value,
            errors=[] if success else ["CSV does not contain recognizable investment holdings or trades."],
        )
