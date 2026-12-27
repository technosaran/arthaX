"""
Financial Calculation Engine - Broker CSV & Generic Investment CSV Adapter
Supports Zerodha Console (holdings.csv, tradebook.csv), Groww exports, and Generic Investment CSV.
"""

import csv
import io
import re
from datetime import date
from decimal import Decimal
from typing import Dict, List, Optional, Tuple

from ..core.text_encoding import MAX_CSV_ROWS
from .base_adapter import (
    BaseInvestmentAdapter,
    assign_occurrence_dedup_hashes,
    parse_cas_date,
    parse_indian_decimal_strict,
    resolve_lifecycle_statuses,
    sanitize_csv_text_cell,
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


def _sanitize_cell(val: Optional[str]) -> str:
    """Sanitizes text cells against CSV formula injection while preserving valid numeric inputs."""
    cleaned, _ = sanitize_csv_text_cell(val)
    return cleaned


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
    s = str(raw).strip().split("T")[0]
    s = re.sub(r"\s+\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:\s*[AP]M)?$", "", s, flags=re.IGNORECASE).strip()
    return parse_cas_date(s)


_INVESTMENT_HEADER_MARKERS = (
    "isin",
    "instrument",
    "tradingsymbol",
    "trade_date",
    "scheme name",
    "folio number",
    "qty.",
    "asset_class",
    "stock name",
    "scrip name",
    "company name",
    "net qty",
    "buy avg",
)


def _find_csv_header_slice(text: str, max_scan_lines: int = 15) -> Tuple[Optional[str], str, int]:
    """Locate the tabular investment CSV header row within leading metadata lines."""
    lines = (text or "").splitlines()
    for idx, line in enumerate(lines[:max_scan_lines]):
        low = line.lower()
        if "," not in low:
            continue
        if any(m in low for m in _INVESTMENT_HEADER_MARKERS):
            return low, "\n".join(lines[idx:]).strip(), idx + 2
    return None, (text or "").strip(), 2


def _is_blank_csv_row(row: Dict[Optional[str], Optional[str]]) -> bool:
    return all(v is None or not str(v).strip() for v in row.values())


class BrokerCsvAdapter(BaseInvestmentAdapter):
    SOURCE_NAME = "BROKER_CSV"

    def can_parse(self, text: str, filename: str) -> bool:
        fn = (filename or "").lower()
        if fn.endswith(".pdf") or (text or "").lstrip().startswith("%PDF"):
            return False
        header_line, _, _ = _find_csv_header_slice(text)
        return header_line is not None

    def parse_text(
        self,
        text: str,
        filename: str,
        file_hash: str,
        raw_bytes: Optional[bytes] = None,
    ) -> InvestmentStatementParseResult:
        _, csv_body, start_row_num = _find_csv_header_slice(text)
        reader = csv.DictReader(io.StringIO(csv_body))
        fieldnames = reader.fieldnames or []
        hdrs = _norm_headers(fieldnames)
        fn_lower = (filename or "").lower()

        holdings: List[ParsedInvestmentHolding] = []
        transactions: List[ParsedInvestmentTransaction] = []
        warnings: List[str] = []
        rejected_rows: List[dict] = []
        review_reasons: List[str] = []
        seen_holding_keys = set()
        source_type = StatementSource.GENERIC_INVESTMENT_CSV

        is_zerodha_holdings = "instrument" in hdrs and ("qty." in hdrs or "qty" in hdrs) and ("avg. cost" in hdrs or "avg cost" in hdrs)
        is_zerodha_console_holdings = "symbol" in hdrs and "isin" in hdrs and "quantity available" in hdrs
        is_zerodha_tradebook = "trade_date" in hdrs and "trade_type" in hdrs and ("symbol" in hdrs or "isin" in hdrs)
        is_groww_mf = "scheme name" in hdrs and ("units" in hdrs or "folio number" in hdrs)
        is_groww_stocks = "stock name" in hdrs and "isin" in hdrs
        is_upstox = "upstox" in fn_lower or (("company name" in hdrs or "scrip name" in hdrs) and ("net qty" in hdrs or "available qty" in hdrs) and ("avg price" in hdrs or "buy avg" in hdrs))
        is_angel_one = "angel" in fn_lower or (("scrip name" in hdrs or "symbol" in hdrs) and ("buy avg" in hdrs or "avg buy price" in hdrs) and ("dp qty" in hdrs or "net qty" in hdrs or "total qty" in hdrs))

        def _check_csv_isin(raw_isin: Optional[str], row_idx: int, label: str) -> Optional[str]:
            if not raw_isin:
                return None
            fmt_ok, chk_ok, norm_isin = validate_isin(raw_isin)
            if not fmt_ok:
                warnings.append(f"Row {row_idx} ({label}) has invalid ISIN format '{raw_isin}'.")
                rejected_rows.append({"row": row_idx, "label": label, "isin": raw_isin, "reason": "INVALID_ISIN_FORMAT"})
                review_reasons.append("INVALID_ISIN")
                return None
            if not chk_ok:
                warnings.append(f"Row {row_idx} ({label}) ISIN '{norm_isin}' failed ISO-6166 check digit validation.")
                review_reasons.append("ISIN_CHECK_DIGIT_WARNING")
            return norm_isin

        def _parse_num_field(
            raw_val: Optional[str],
            row_idx: int,
            label: str,
            field_name: str,
            *,
            required: bool = True,
            allow_negative: bool = False,
            min_value: Optional[Decimal] = Decimal("0"),
            max_decimals: int = 6,
            default_if_missing: Decimal = Decimal("0"),
        ) -> Optional[Decimal]:
            res = parse_indian_decimal_strict(
                raw_val,
                allow_negative=allow_negative,
                min_value=min_value,
                max_decimals=max_decimals,
            )
            if res.status == DecimalParseStatus.VALID and res.value is not None:
                return res.value
            if res.status == DecimalParseStatus.MISSING and not required:
                return default_if_missing
            rejected_rows.append({
                "row": row_idx,
                "label": label,
                "field": field_name,
                "raw_value": res.raw_value,
                "parse_status": res.status.value,
                "reason": res.error or f"{res.status.value}_{field_name.upper()}",
            })
            return None

        processed_rows = 0

        def _row_limit_failure(src: StatementSource) -> InvestmentStatementParseResult:
            lifecycle_err = resolve_lifecycle_statuses(
                parsing_success=False,
                rejected_count=len(rejected_rows),
                review_reasons=["ROW_LIMIT_EXCEEDED"],
                is_partial_snapshot=True,
            )
            return InvestmentStatementParseResult(
                parsing_success=False,
                status=lifecycle_err["status"],
                parsing_status=lifecycle_err["parsing_status"],
                completeness_status=lifecycle_err["completeness_status"],
                import_status=lifecycle_err["import_status"],
                reconciliation_status=lifecycle_err["reconciliation_status"],
                status_reasons=lifecycle_err["status_reasons"],
                source_type=src,
                file_name=filename,
                file_hash=file_hash,
                statement_date=None,
                pan_masked=None,
                pan_verification_status=PanVerificationStatus.UNVERIFIED,
                holdings=[],
                transactions=[],
                warnings=warnings,
                rejected_count=len(rejected_rows),
                rejected_rows=rejected_rows[:50],
                is_partial_snapshot=True,
                detected_source=src.value,
                errors=[f"CSV exceeds maximum allowed limit of {MAX_CSV_ROWS} rows."],
            )

        if is_zerodha_holdings or is_zerodha_console_holdings:
            source_type = StatementSource.ZERODHA_CSV
            for idx, row in enumerate(reader, start=start_row_num):
                if _is_blank_csv_row(row):
                    continue
                processed_rows += 1
                if processed_rows > MAX_CSV_ROWS:
                    return _row_limit_failure(source_type)
                sym = _sanitize_cell(row.get(hdrs.get("instrument") or hdrs.get("symbol") or ""))
                if not sym:
                    rejected_rows.append({"row": idx, "field": "symbol", "reason": "MISSING_SYMBOL"})
                    continue
                raw_isin = _sanitize_cell(row.get(hdrs.get("isin") or "")).upper() or None
                isin = _check_csv_isin(raw_isin, idx, sym)
                if raw_isin and isin is None:
                    continue
                qty = _parse_num_field(
                    row.get(hdrs.get("qty.") or hdrs.get("qty") or hdrs.get("quantity available") or ""),
                    idx, sym, "quantity", required=True, allow_negative=False, min_value=Decimal("0"),
                )
                avg_cost = _parse_num_field(
                    row.get(hdrs.get("avg. cost") or hdrs.get("avg cost") or hdrs.get("average price") or ""),
                    idx, sym, "avg_cost", required=True, allow_negative=False, min_value=Decimal("0"),
                )
                ltp_raw = row.get(hdrs.get("ltp") or "")
                ltp = _parse_num_field(
                    ltp_raw, idx, sym, "ltp", required=False, allow_negative=False, min_value=Decimal("0"),
                )
                cur_val_raw = row.get(hdrs.get("cur. val") or hdrs.get("cur val") or "")
                cur_val_parsed = _parse_num_field(
                    cur_val_raw, idx, sym, "current_value", required=False, allow_negative=False, min_value=Decimal("0"),
                )
                if qty is None or avg_cost is None or ltp is None or cur_val_parsed is None:
                    continue
                cur_val = cur_val_parsed if cur_val_parsed > 0 else (qty * ltp).quantize(Decimal("0.01"))
                asset_class = _infer_asset_from_isin_or_label(isin, sym)
                h_key = (asset_class.value, isin or sym.upper(), "ZERODHA")
                if h_key in seen_holding_keys:
                    warnings.append(f"Duplicate holding row {idx} for {sym} in CSV.")
                    review_reasons.append("DUPLICATE_HOLDING_ROW")
                    continue
                seen_holding_keys.add(h_key)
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
            for idx, row in enumerate(reader, start=start_row_num):
                if _is_blank_csv_row(row):
                    continue
                processed_rows += 1
                if processed_rows > MAX_CSV_ROWS:
                    return _row_limit_failure(source_type)
                sym = _sanitize_cell(row.get(hdrs.get("symbol") or ""))
                raw_isin = _sanitize_cell(row.get(hdrs.get("isin") or "")).upper() or None
                isin = _check_csv_isin(raw_isin, idx, sym or "TRADE")
                if raw_isin and isin is None:
                    continue
                tx_dt = _parse_iso_or_cas_date(row.get(hdrs.get("trade_date") or ""))
                if not sym or not tx_dt:
                    rejected_rows.append({"row": idx, "label": sym, "field": "trade_date", "raw_value": row.get(hdrs.get("trade_date") or ""), "reason": "MISSING_OR_INVALID_TRADE_DATE_OR_SYMBOL"})
                    continue
                raw_type = _sanitize_cell(row.get(hdrs.get("trade_type") or "")).upper()
                tx_type = "SELL" if "SELL" in raw_type else ("BUY" if "BUY" in raw_type else "")
                if not tx_type:
                    rejected_rows.append({"row": idx, "label": sym, "field": "trade_type", "raw_value": raw_type, "reason": f"UNKNOWN_TRADE_TYPE:{raw_type}"})
                    continue
                qty = _parse_num_field(
                    row.get(hdrs.get("quantity") or ""),
                    idx, sym, "quantity", required=True, allow_negative=False, min_value=Decimal("0.0001"),
                )
                price = _parse_num_field(
                    row.get(hdrs.get("price") or ""),
                    idx, sym, "price", required=True, allow_negative=False, min_value=Decimal("0"),
                )
                if qty is None or price is None:
                    continue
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
            has_date_col = "execution date" in hdrs or "execution_date" in hdrs or "date" in hdrs
            for idx, row in enumerate(reader, start=start_row_num):
                if _is_blank_csv_row(row):
                    continue
                processed_rows += 1
                if processed_rows > MAX_CSV_ROWS:
                    return _row_limit_failure(source_type)
                raw_isin = _sanitize_cell(row.get(hdrs.get("isin") or "")).upper() or None
                name = _sanitize_cell(
                    row.get(
                        hdrs.get("scheme name")
                        or hdrs.get("scheme_name")
                        or hdrs.get("stock name")
                        or hdrs.get("stock_name")
                        or hdrs.get("symbol")
                        or hdrs.get("name")
                        or ""
                    )
                )
                if not name:
                    rejected_rows.append({"row": idx, "field": "name", "reason": "MISSING_INSTRUMENT_NAME"})
                    continue
                isin = _check_csv_isin(raw_isin, idx, name)
                if raw_isin and isin is None:
                    continue
                folio = _sanitize_cell(row.get(hdrs.get("folio number") or hdrs.get("folio_number") or "")) or None
                raw_date_str = _sanitize_cell(
                    row.get(hdrs.get("execution date") or hdrs.get("execution_date") or hdrs.get("date") or "")
                )
                tx_dt = _parse_iso_or_cas_date(raw_date_str)
                if has_date_col and not tx_dt:
                    rejected_rows.append({"row": idx, "label": name, "field": "execution_date", "raw_value": raw_date_str, "reason": "INVALID_OR_MISSING_EXECUTION_DATE"})
                    continue
                units = _parse_num_field(
                    row.get(hdrs.get("units") or hdrs.get("quantity") or ""),
                    idx, name, "units", required=True, allow_negative=False, min_value=Decimal("0"),
                )
                nav_or_price = _parse_num_field(
                    row.get(hdrs.get("nav") or hdrs.get("buy price") or hdrs.get("price") or ""),
                    idx, name, "nav_or_price", required=False, allow_negative=False, min_value=Decimal("0"),
                )
                amount_parsed = _parse_num_field(
                    row.get(hdrs.get("amount") or ""),
                    idx, name, "amount", required=False, allow_negative=False, min_value=Decimal("0"),
                )
                if units is None or nav_or_price is None or amount_parsed is None:
                    continue
                amount = amount_parsed if amount_parsed > 0 else (units * nav_or_price).quantize(Decimal("0.01"))
                asset_class = AssetClass.MUTUAL_FUND if is_groww_mf else _infer_asset_from_isin_or_label(isin, name)

                order_type_raw = _sanitize_cell(
                    row.get(hdrs.get("order type") or hdrs.get("order_type") or hdrs.get("type") or "")
                ).upper()
                norm_order_type = re.sub(r"[-_\s]+", " ", order_type_raw).strip()
                if tx_dt:
                    if "SWITCH OUT" in norm_order_type or "STP OUT" in norm_order_type:
                        tx_type = "SWITCH_OUT"
                    elif "SWITCH IN" in norm_order_type or "STP IN" in norm_order_type:
                        tx_type = "SWITCH_IN"
                    elif "SIP" in norm_order_type and "REVERSAL" not in norm_order_type and "SWP" not in norm_order_type:
                        tx_type = "SIP"
                    elif any(k in norm_order_type for k in ("SELL", "REDEEM", "REDEMPTION", "SWP", "REVERSAL")):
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
                    derived_unit_px = (
                        nav_or_price
                        if nav_or_price > 0
                        else ((amount / units).quantize(Decimal("0.0001")) if units > 0 and amount > 0 else Decimal("0"))
                    )
                    holdings.append(
                        ParsedInvestmentHolding(
                            asset_class=asset_class,
                            isin=isin,
                            name=name,
                            symbol=name[:16].upper() if asset_class == AssetClass.STOCK else None,
                            quantity=units,
                            avg_cost=derived_unit_px,
                            invested_amount=amount,
                            current_price=derived_unit_px,
                            current_value=amount,
                            broker_or_rta="GROWW",
                            demat_account="GROWW",
                            folio_number=folio,
                            scheme_code=isin if asset_class == AssetClass.MUTUAL_FUND else None,
                        )
                    )

        elif is_upstox or is_angel_one:
            broker_label = "ANGEL_ONE" if is_angel_one else "UPSTOX"
            source_type = StatementSource.ANGEL_ONE_CSV if is_angel_one else StatementSource.UPSTOX_CSV
            for idx, row in enumerate(reader, start=start_row_num):
                if _is_blank_csv_row(row):
                    continue
                processed_rows += 1
                if processed_rows > MAX_CSV_ROWS:
                    return _row_limit_failure(source_type)
                sym = _sanitize_cell(
                    row.get(
                        hdrs.get("symbol")
                        or hdrs.get("scrip name")
                        or hdrs.get("company name")
                        or hdrs.get("instrument")
                        or ""
                    )
                )
                if not sym:
                    rejected_rows.append({"row": idx, "field": "symbol", "reason": "MISSING_SYMBOL"})
                    continue
                raw_isin = _sanitize_cell(row.get(hdrs.get("isin") or "")).upper() or None
                isin = _check_csv_isin(raw_isin, idx, sym)
                if raw_isin and isin is None:
                    continue
                qty = _parse_num_field(
                    row.get(
                        hdrs.get("net qty")
                        or hdrs.get("total qty")
                        or hdrs.get("available qty")
                        or hdrs.get("dp qty")
                        or hdrs.get("qty")
                        or hdrs.get("quantity")
                        or ""
                    ),
                    idx, sym, "quantity", required=True, allow_negative=False, min_value=Decimal("0"),
                )
                avg_cost = _parse_num_field(
                    row.get(
                        hdrs.get("buy avg")
                        or hdrs.get("avg buy price")
                        or hdrs.get("avg price")
                        or hdrs.get("avg. cost")
                        or hdrs.get("average price")
                        or ""
                    ),
                    idx, sym, "avg_cost", required=True, allow_negative=False, min_value=Decimal("0"),
                )
                ltp = _parse_num_field(
                    row.get(hdrs.get("ltp") or hdrs.get("cmp") or hdrs.get("close price") or ""),
                    idx, sym, "ltp", required=False, allow_negative=False, min_value=Decimal("0"),
                )
                if qty is None or avg_cost is None or ltp is None:
                    continue
                cur_px = ltp if ltp > 0 else avg_cost
                cur_val = (qty * cur_px).quantize(Decimal("0.01"))
                asset_class = _infer_asset_from_isin_or_label(isin, sym)
                h_key = (asset_class.value, isin or sym.upper(), broker_label)
                if h_key in seen_holding_keys:
                    warnings.append(f"Duplicate holding row {idx} for {sym} in CSV.")
                    review_reasons.append("DUPLICATE_HOLDING_ROW")
                    continue
                seen_holding_keys.add(h_key)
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
                        current_price=cur_px,
                        current_value=cur_val,
                        broker_or_rta=broker_label,
                        demat_account=broker_label,
                    )
                )

        else:
            # Generic Investment CSV fallback
            has_date_col = "date" in hdrs or "transaction_date" in hdrs
            has_type_col = "type" in hdrs or "tx_type" in hdrs
            for idx, row in enumerate(reader, start=start_row_num):
                if _is_blank_csv_row(row):
                    continue
                processed_rows += 1
                if processed_rows > MAX_CSV_ROWS:
                    return _row_limit_failure(source_type)
                raw_isin = _sanitize_cell(row.get(hdrs.get("isin") or "")).upper() or None
                sym = _sanitize_cell(row.get(hdrs.get("symbol") or ""))
                name = _sanitize_cell(row.get(hdrs.get("name") or hdrs.get("scheme_name") or "")) or sym or (raw_isin or "")
                if not name:
                    rejected_rows.append({"row": idx, "field": "name", "reason": "MISSING_NAME_SYMBOL_AND_ISIN"})
                    continue
                isin = _check_csv_isin(raw_isin, idx, name)
                if raw_isin and isin is None:
                    continue
                demat = _sanitize_cell(row.get(hdrs.get("demat_account") or hdrs.get("broker") or "")) or "DEFAULT"
                folio = _sanitize_cell(row.get(hdrs.get("folio_number") or "")) or None
                asset_class = _infer_asset_from_isin_or_label(isin, name, row.get(hdrs.get("asset_class") or ""))
                raw_date_str = _sanitize_cell(row.get(hdrs.get("date") or hdrs.get("transaction_date") or ""))
                tx_dt = _parse_iso_or_cas_date(raw_date_str)
                raw_tx_type = _sanitize_cell(row.get(hdrs.get("type") or hdrs.get("tx_type") or "")).upper()
                if (has_date_col or has_type_col) and (not tx_dt or not raw_tx_type):
                    rejected_rows.append({"row": idx, "label": name, "field": "date_or_type", "raw_value": raw_date_str, "reason": "MISSING_OR_INVALID_TX_DATE_OR_TYPE"})
                    continue
                qty = _parse_num_field(
                    row.get(hdrs.get("quantity") or hdrs.get("units") or ""),
                    idx, name, "quantity", required=True, allow_negative=False, min_value=Decimal("0"),
                )
                price = _parse_num_field(
                    row.get(hdrs.get("price") or hdrs.get("nav") or ""),
                    idx, name, "price", required=False, allow_negative=False, min_value=Decimal("0"),
                )
                amount_parsed = _parse_num_field(
                    row.get(hdrs.get("amount") or ""),
                    idx, name, "amount", required=False, allow_negative=False, min_value=Decimal("0"),
                )
                charges = _parse_num_field(
                    row.get(hdrs.get("charges") or hdrs.get("stamp_duty") or ""),
                    idx, name, "charges", required=False, allow_negative=False, min_value=Decimal("0"),
                )
                if qty is None or price is None or amount_parsed is None or charges is None:
                    continue
                amount = amount_parsed if amount_parsed > 0 else (qty * price).quantize(Decimal("0.01"))
                norm_tx_type = re.sub(r"[-_\s]+", " ", raw_tx_type).strip()
                if norm_tx_type in ("REDEMPTION", "REDEEM", "SWP", "SALE"):
                    tx_type = "SELL"
                elif norm_tx_type in ("PURCHASE", "ALLOTMENT"):
                    tx_type = "BUY"
                elif norm_tx_type in ("SWITCH IN", "STP IN"):
                    tx_type = "SWITCH_IN"
                elif norm_tx_type in ("SWITCH OUT", "STP OUT"):
                    tx_type = "SWITCH_OUT"
                else:
                    tx_type = norm_tx_type.replace(" ", "_")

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
        lifecycle = resolve_lifecycle_statuses(
            parsing_success=success,
            rejected_count=len(rejected_rows),
            review_reasons=review_reasons if review_reasons else None,
            is_partial_snapshot=True,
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
            statement_date=latest_tx_date,
            pan_masked=None,
            pan_verification_status=PanVerificationStatus.UNVERIFIED,
            holdings=holdings,
            transactions=transactions,
            warnings=warnings,
            rejected_count=len(rejected_rows),
            rejected_rows=rejected_rows[:50],
            is_partial_snapshot=True,  # Broker CSVs represent single-broker / tradebook snapshots
            detected_source=source_type.value,
            errors=[] if success else ["CSV does not contain recognizable investment holdings or trades."],
        )
