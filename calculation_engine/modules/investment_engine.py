"""
Financial Calculation Engine - Investment Engine
Calculates invested capital, current valuation, FIFO realized & unrealized P&L,
unmatched sell tracking, cost-basis completeness (REVIEW_REQUIRED), corporate actions
(split/bonus/redemption), absolute and percentage returns, asset class allocation,
and dividend/interest tracking.
"""

from collections import defaultdict
from datetime import date
from decimal import Decimal
from typing import Any, Dict, List, Optional, Tuple

from ..core.base_calculator import BaseCalculator
from ..core.precision import (
    CalculationStatus,
    DEFAULT_CURRENCY,
    divide_with_status,
    percentage_with_status,
    quantize_currency,
    quantize_units,
    safe_percentage,
    to_decimal,
)
from ..core.validators import parse_iso_date, validate_currency_code

LOT_EPSILON = Decimal("1e-7")
UNMATCHED_EPSILON = Decimal("1e-6")

INCOME_TYPES = {
    "DIVIDEND",
    "DIVIDEND_PAYOUT",
    "IDCW_PAYOUT",
    "COUPON_PAYOUT",
    "COUPON",
    "INTEREST",
}
BUY_TYPES = {
    "BUY",
    "SIP",
    "PURCHASE",
    "INVESTMENT",
    "SWITCH_IN",
    "RIGHTS",
    "ALLOTMENT",
    "MERGER_IN",
    "DEMERGER_IN",
    "DIVIDEND_REINVEST",
    "DRIP",
}
SELL_TYPES = {
    "SELL",
    "REDEEM",
    "REDEMPTION",
    "SWP",
    "SWITCH_OUT",
    "MATURITY_REDEMPTION",
    "MERGER_OUT",
    "SALE",
}
CHARGE_TYPES = {
    "CHARGE",
    "CHARGES",
    "FEE",
    "FEES",
    "BROKERAGE",
    "AMC",
    "STT",
    "STAMP_DUTY",
    "TAX",
    "TAXES",
    "DP_CHARGE",
}

_IDENTIFIER_FIELDS = (
    "holding_id",
    "id",
    "isin",
    "symbol_or_scheme",
    "symbol",
    "ticker",
    "scheme_code",
    "scheme_name",
    "name",
)
_DISPLAY_FIELDS = (
    "symbol",
    "ticker",
    "symbol_or_scheme",
    "scheme_name",
    "name",
    "isin",
    "scheme_code",
    "id",
    "holding_id",
)


def _append_unique(items: List[str], value: str) -> None:
    if value not in items:
        items.append(value)


def _new_bucket_stats() -> Dict[str, Any]:
    return {
        "realized_pnl": Decimal("0.00"),
        "realized_cost_basis": Decimal("0.00"),
        "dividends_interest": Decimal("0.00"),
        "standalone_charges": Decimal("0.00"),
        "unmatched_sell_qty": Decimal("0"),
        "unmatched_sell_proceeds": Decimal("0.00"),
        "review_required": False,
        "realized_pnl_incomplete": False,
        "review_reasons": [],
        "has_dated_lot_events": False,
        "has_undated_lot_events": False,
        "has_bonus_lot": False,
    }


def _extract_identifier_keys(obj: Dict[str, Any], include_holding_id: bool = True) -> List[str]:
    """Extracts normalized uppercased identifier keys from a holding or transaction."""
    keys: List[str] = []
    seen = set()
    fields = _IDENTIFIER_FIELDS if include_holding_id else _IDENTIFIER_FIELDS[1:]
    for field in fields:
        val = obj.get(field)
        if val is None:
            continue
        norm = str(val).strip().upper()
        if norm and norm not in seen:
            seen.add(norm)
            keys.append(norm)
    return keys


def _pick_display_symbol(obj: Dict[str, Any], fallback: str = "") -> str:
    """Picks the most readable instrument display label."""
    for field in _DISPLAY_FIELDS:
        val = obj.get(field)
        if val is not None and str(val).strip():
            return str(val).strip()
    return fallback


def _resolve_tx_charges(tx: Dict[str, Any]) -> Decimal:
    """Extracts transaction charges + taxes without double-counting alias keys."""
    base_raw = None
    for key in ("brokerage_charges", "charges", "brokerage", "exit_load", "stamp_duty"):
        if tx.get(key) is not None:
            base_raw = tx.get(key)
            break
    return to_decimal(base_raw if base_raw is not None else 0) + to_decimal(tx.get("taxes", 0))


def _build_bucket_resolver(
    holdings: List[Dict[str, Any]],
    transactions: List[Dict[str, Any]],
) -> Tuple[Dict[int, str], Dict[int, str], Dict[str, Dict[str, str]]]:
    """
    Resolves canonical instrument buckets across holdings and transactions using
    identifier equivalence (`symbol`, `isin`, `holding_id`, etc.) while keeping
    distinct input holdings isolated if they share a non-unique name.
    """
    holding_key_counts: Dict[str, int] = defaultdict(int)
    holding_raw_keys: List[List[str]] = []
    for h in holdings:
        keys = _extract_identifier_keys(h, include_holding_id=False)
        holding_raw_keys.append(keys)
        for k in keys:
            holding_key_counts[k] += 1

    ambiguous_keys = {k for k, cnt in holding_key_counts.items() if cnt > 1}
    holding_buckets: Dict[int, str] = {}
    key_to_bucket: Dict[str, str] = {}
    tx_only_meta: Dict[str, Dict[str, str]] = {}

    for idx, h in enumerate(holdings):
        bucket = f"H:{idx}"
        holding_buckets[idx] = bucket
        h_id = h.get("id")
        if h_id is not None and str(h_id).strip():
            key_to_bucket[str(h_id).strip().upper()] = bucket
        for k in holding_raw_keys[idx]:
            if k not in ambiguous_keys:
                key_to_bucket[k] = bucket

    tx_parent: Dict[str, str] = {}

    def _find(x: str) -> str:
        while tx_parent.get(x, x) != x:
            tx_parent[x] = tx_parent.get(tx_parent[x], tx_parent[x])
            x = tx_parent[x]
        return x

    def _union(a: str, b: str) -> None:
        ra, rb = _find(a), _find(b)
        if ra != rb:
            tx_parent[rb] = ra

    tx_keys_per_row: List[List[str]] = []
    for tx in transactions:
        raw_keys = _extract_identifier_keys(tx, include_holding_id=True)
        tx_keys_per_row.append(raw_keys)
        usable = [k for k in raw_keys if k not in ambiguous_keys]
        if not usable:
            continue
        # Never merge two distinct holding buckets via a single transaction row
        if len({key_to_bucket[k] for k in usable if k in key_to_bucket}) <= 1:
            first = usable[0]
            tx_parent.setdefault(first, first)
            for other in usable[1:]:
                tx_parent.setdefault(other, other)
                _union(first, other)

    comp_to_holding = {_find(k): hb for k, hb in key_to_bucket.items() if k in tx_parent}

    tx_buckets: Dict[int, str] = {}
    for idx, tx in enumerate(transactions):
        raw_keys = tx_keys_per_row[idx]
        if not raw_keys:
            tx_buckets[idx] = "__DEFAULT__"
            continue

        hid_raw = tx.get("holding_id")
        hid_norm = str(hid_raw).strip().upper() if hid_raw is not None and str(hid_raw).strip() else ""
        if hid_norm and hid_norm in key_to_bucket:
            tx_buckets[idx] = key_to_bucket[hid_norm]
            continue

        usable = [k for k in raw_keys if k not in ambiguous_keys] or raw_keys
        resolved: Optional[str] = None
        for k in usable:
            if k in key_to_bucket:
                resolved = key_to_bucket[k]
                break
            root = _find(k)
            if root in comp_to_holding:
                resolved = comp_to_holding[root]
                break

        if resolved is None:
            root = _find(usable[0])
            resolved = f"TX:{root}"
            if resolved not in tx_only_meta:
                tx_only_meta[resolved] = {
                    "symbol": _pick_display_symbol(tx, fallback=root),
                    "asset_class": str(tx.get("asset_class") or "equity").strip().lower(),
                }
            else:
                if tx.get("symbol") or tx.get("ticker") or tx.get("symbol_or_scheme") or tx.get("scheme_name"):
                    tx_only_meta[resolved]["symbol"] = _pick_display_symbol(tx, fallback=tx_only_meta[resolved]["symbol"])
                if tx.get("asset_class"):
                    tx_only_meta[resolved]["asset_class"] = str(tx.get("asset_class")).strip().lower()

        tx_buckets[idx] = resolved

    return holding_buckets, tx_buckets, tx_only_meta


def _consume_fifo_lots(
    lots: List[Dict[str, Any]],
    sell_qty: Decimal,
) -> Tuple[Decimal, Decimal, Decimal, Decimal]:
    """
    Consumes `sell_qty` units from `lots` in strict FIFO order.
    Depleting a lot consumes its exact `remaining_cost` so split/fractional divisions
    never accumulate rounding drift.
    Returns (matched_costed_qty, matched_cost, uncosted_lot_qty, unmatched_qty).
    """
    if sell_qty <= Decimal("0"):
        return Decimal("0"), Decimal("0"), Decimal("0"), Decimal("0")
    if not lots:
        return Decimal("0"), Decimal("0"), Decimal("0"), sell_qty

    remaining = sell_qty
    matched_qty = Decimal("0")
    matched_cost = Decimal("0")
    uncosted_qty = Decimal("0")

    while remaining > LOT_EPSILON and lots:
        head = lots[0]
        take = min(remaining, head["qty"])
        if head["cost_known"]:
            if remaining >= head["qty"] - LOT_EPSILON:
                cost_taken = head["remaining_cost"]
                head["qty"] = Decimal("0")
                head["remaining_cost"] = Decimal("0")
            else:
                cost_taken = head["remaining_cost"] * (take / head["qty"])
                head["qty"] -= take
                head["remaining_cost"] -= cost_taken
            matched_qty += take
            matched_cost += cost_taken
        else:
            uncosted_qty += take
            head["qty"] -= take

        remaining = max(Decimal("0"), remaining - take)
        if head["qty"] <= LOT_EPSILON:
            lots.pop(0)

    shortfall = max(Decimal("0"), sell_qty - matched_qty - uncosted_qty)
    if matched_qty == Decimal("0") and uncosted_qty == Decimal("0"):
        unmatched = sell_qty
    else:
        unmatched = uncosted_qty + (shortfall if shortfall > UNMATCHED_EPSILON else Decimal("0"))
    return matched_qty, matched_cost, uncosted_qty, unmatched


def _apply_buy_tx(
    tx: Dict[str, Any],
    amt: Decimal,
    charges: Decimal,
    parsed_dt: Optional[date],
    lots: List[Dict[str, Any]],
    st: Dict[str, Any],
) -> None:
    """Validates and appends a purchase (or explicit zero-cost allotment) FIFO lot."""
    buy_qty = to_decimal(tx.get("quantity") if tx.get("quantity") is not None else tx.get("units", 0))
    buy_px = to_decimal(tx.get("price") or tx.get("price_or_nav") or tx.get("nav") or 0)
    if buy_qty < Decimal("0") or buy_px < Decimal("0") or amt < Decimal("0"):
        st["review_required"] = True
        _append_unique(st["review_reasons"], "INVALID_NEGATIVE_BUY_VALUE")
        return
    if buy_qty == Decimal("0"):
        if amt > Decimal("0") or buy_px > Decimal("0"):
            st["review_required"] = True
            _append_unique(st["review_reasons"], "MISSING_BUY_QUANTITY")
        return

    buy_amt = amt if amt > Decimal("0") else (buy_qty * buy_px if buy_px > Decimal("0") else Decimal("0"))
    is_zero_cost = bool(
        tx.get("is_bonus")
        or str(tx.get("transaction_subtype") or tx.get("lot_type") or "").strip().upper()
        in ("BONUS", "GIFT", "ESOP_GRANT")
    )

    if buy_amt > Decimal("0") or is_zero_cost:
        lot_cost = (buy_amt if buy_amt > Decimal("0") else Decimal("0.00")) + charges
        if is_zero_cost:
            st["has_bonus_lot"] = True
        lots.append({
            "qty": buy_qty,
            "remaining_cost": lot_cost,
            "cost_known": True,
            "is_bonus": is_zero_cost,
            "tx_date": parsed_dt,
        })
    else:
        # Preserve FIFO slot order without fabricating ₹0 cost basis
        st["review_required"] = True
        _append_unique(st["review_reasons"], "MISSING_BUY_COST_BASIS")
        lots.append({
            "qty": buy_qty,
            "remaining_cost": Decimal("0.00"),
            "cost_known": False,
            "is_bonus": False,
            "tx_date": parsed_dt,
        })


def _apply_bonus_tx(
    tx: Dict[str, Any],
    charges: Decimal,
    parsed_dt: Optional[date],
    lots: List[Dict[str, Any]],
    st: Dict[str, Any],
) -> Decimal:
    """Appends a zero-cost bonus lot; returns incidental charges (not added to capital cost basis)."""
    bonus_qty = to_decimal(tx.get("quantity") if tx.get("quantity") is not None else tx.get("units", 0))
    bonus_ratio = to_decimal(tx.get("bonus_ratio") or tx.get("ratio") or 0)
    if bonus_qty < Decimal("0") or bonus_ratio < Decimal("0"):
        st["review_required"] = True
        _append_unique(st["review_reasons"], "INVALID_BONUS_INPUT")
        return Decimal("0.00")

    if bonus_qty <= Decimal("0") and bonus_ratio > Decimal("0"):
        open_qty = sum((lot["qty"] for lot in lots), Decimal("0"))
        if open_qty <= LOT_EPSILON:
            st["review_required"] = True
            _append_unique(st["review_reasons"], "BONUS_WITHOUT_FIFO_LOTS")
            return Decimal("0.00")
        bonus_qty = open_qty * bonus_ratio

    if bonus_qty <= Decimal("0"):
        st["review_required"] = True
        _append_unique(st["review_reasons"], "INVALID_BONUS_QUANTITY")
        return Decimal("0.00")

    st["has_bonus_lot"] = True
    lots.append({
        "qty": bonus_qty,
        "remaining_cost": Decimal("0.00"),
        "cost_known": True,
        "is_bonus": True,
        "tx_date": parsed_dt,
    })
    if charges > Decimal("0"):
        st["standalone_charges"] += charges
        return charges
    return Decimal("0.00")


def _apply_split_tx(
    tx: Dict[str, Any],
    b_key: str,
    parsed_dt: Optional[date],
    lots: List[Dict[str, Any]],
    seen_splits: set,
    st: Dict[str, Any],
) -> None:
    """Scales existing FIFO lot quantities by split ratio while preserving total cost basis."""
    ratio = to_decimal(tx.get("split_ratio") or tx.get("ratio") or 0)
    split_qty = to_decimal(tx.get("quantity") if tx.get("quantity") is not None else tx.get("units", 0))
    if ratio <= Decimal("0") and tx.get("old_face_value") is not None and tx.get("new_face_value") is not None:
        old_fv = to_decimal(tx.get("old_face_value"))
        new_fv = to_decimal(tx.get("new_face_value"))
        if old_fv > Decimal("0") and new_fv > Decimal("0"):
            ratio = old_fv / new_fv
    if ratio <= Decimal("0") and split_qty > Decimal("0") and lots:
        open_qty = sum((lot["qty"] for lot in lots), Decimal("0"))
        if open_qty > LOT_EPSILON:
            ratio = (open_qty + split_qty) / open_qty

    if ratio <= Decimal("0"):
        st["review_required"] = True
        _append_unique(
            st["review_reasons"],
            "SPLIT_WITHOUT_FIFO_LOTS" if (not lots and split_qty > Decimal("0")) else "INVALID_SPLIT_RATIO",
        )
        return
    if not lots:
        if ratio != Decimal("1"):
            st["review_required"] = True
            _append_unique(st["review_reasons"], "SPLIT_WITHOUT_FIFO_LOTS")
        return

    dedup_key = (b_key, parsed_dt.isoformat(), str(ratio.normalize())) if parsed_dt is not None else None
    if dedup_key is not None:
        if dedup_key in seen_splits:
            return
        seen_splits.add(dedup_key)

    for lot in lots:
        lot["qty"] = lot["qty"] * ratio


def _process_sell_tx(
    *,
    tx: Dict[str, Any],
    b_key: str,
    parsed_dt: Optional[date],
    charges: Decimal,
    lots: List[Dict[str, Any]],
    open_holding_qty: Decimal,
    st: Dict[str, Any],
    tx_only_meta: Dict[str, Dict[str, str]],
    unmatched_sell_lots: List[Dict[str, Any]],
    preferred_currency: str,
) -> Tuple[Decimal, Decimal]:
    """
    Processes a SELL/REDEEM transaction against FIFO inventory.
    Never fabricates zero-gain fallback cost basis when purchase lots are missing;
    returns (realized_pnl_delta, realized_cost_basis_delta).
    """
    sell_pnl_raw = tx.get("pnl")
    sell_qty = to_decimal(tx.get("quantity") if tx.get("quantity") is not None else tx.get("units", 0))
    sell_price = to_decimal(tx.get("price") or tx.get("price_or_nav") or tx.get("nav") or 0)
    buy_price = to_decimal(tx.get("buy_price", 0))
    raw_amount = tx.get("amount") if tx.get("amount") is not None else tx.get("total_amount")

    if sell_qty < Decimal("0") or sell_price < Decimal("0") or buy_price < Decimal("0"):
        st["review_required"] = True
        st["realized_pnl_incomplete"] = True
        _append_unique(st["review_reasons"], "INVALID_NEGATIVE_SELL_VALUE")
        return Decimal("0.00"), Decimal("0.00")

    amt_dec = to_decimal(raw_amount) if raw_amount is not None else None
    if amt_dec is not None and amt_dec < Decimal("0"):
        st["review_required"] = True
        st["realized_pnl_incomplete"] = True
        _append_unique(st["review_reasons"], "INVALID_NEGATIVE_SELL_AMOUNT")
        return Decimal("0.00"), Decimal("0.00")

    proceeds: Optional[Decimal]
    if amt_dec is not None and amt_dec > Decimal("0"):
        proceeds = amt_dec
    elif sell_qty > Decimal("0") and sell_price > Decimal("0"):
        proceeds = sell_qty * sell_price
    elif amt_dec is not None and amt_dec == Decimal("0") and sell_pnl_raw is not None:
        proceeds = Decimal("0.00")
    else:
        proceeds = None

    if sell_pnl_raw is not None:
        sell_pnl = to_decimal(sell_pnl_raw, 0)
        if buy_price > Decimal("0") and sell_qty > Decimal("0"):
            cost = sell_qty * buy_price
            st["realized_pnl"] += sell_pnl
            st["realized_cost_basis"] += cost
            return sell_pnl, cost
        if proceeds is not None and (sell_qty <= Decimal("0") or not lots):
            implied_cost = proceeds - charges - sell_pnl
            if implied_cost >= Decimal("0"):
                st["realized_pnl"] += sell_pnl
                st["realized_cost_basis"] += implied_cost
                return sell_pnl, implied_cost
            st["review_required"] = True
            st["realized_pnl_incomplete"] = True
            _append_unique(st["review_reasons"], "NEGATIVE_IMPLIED_COST_BASIS")
            return Decimal("0.00"), Decimal("0.00")
        if (
            sell_qty <= Decimal("0")
            and open_holding_qty <= Decimal("0")
            and lots
            and all(lot["cost_known"] for lot in lots)
        ):
            consumed_cost = sum((lot["remaining_cost"] for lot in lots), Decimal("0.00"))
            lots.clear()
            st["realized_pnl"] += sell_pnl
            st["realized_cost_basis"] += consumed_cost
            return sell_pnl, consumed_cost

    if buy_price > Decimal("0") and sell_qty > Decimal("0") and sell_pnl_raw is None:
        if sell_price <= Decimal("0") and proceeds is None:
            st["review_required"] = True
            st["realized_pnl_incomplete"] = True
            _append_unique(st["review_reasons"], "MISSING_SELL_PROCEEDS")
            return Decimal("0.00"), Decimal("0.00")
        eff_sell_price = sell_price if sell_price > Decimal("0") else (proceeds / sell_qty)  # type: ignore[operator]
        cost = sell_qty * buy_price
        sell_pnl = (sell_qty * (eff_sell_price - buy_price)) - charges
        st["realized_pnl"] += sell_pnl
        st["realized_cost_basis"] += cost
        return sell_pnl, cost

    if sell_pnl_raw is None and sell_qty <= Decimal("0"):
        st["review_required"] = True
        st["realized_pnl_incomplete"] = True
        _append_unique(st["review_reasons"], "MISSING_SELL_QUANTITY")
        return Decimal("0.00"), Decimal("0.00")

    if sell_pnl_raw is None and (proceeds is None or proceeds <= Decimal("0")):
        st["review_required"] = True
        st["realized_pnl_incomplete"] = True
        _append_unique(st["review_reasons"], "MISSING_SELL_PROCEEDS")
        if not lots:
            unmatched_sell_lots.append({
                "symbol": (
                    tx_only_meta[b_key]["symbol"]
                    if b_key in tx_only_meta
                    else _pick_display_symbol(tx, fallback="__UNSPECIFIED__" if b_key == "__DEFAULT__" else b_key)
                ),
                "holding_id": str(tx.get("holding_id") or ""),
                "asset_class": str(tx.get("asset_class") or "equity").strip().lower(),
                "sell_date": parsed_dt.isoformat() if parsed_dt is not None else None,
                "sold_quantity": str(quantize_units(sell_qty)),
                "matched_quantity": "0.0000",
                "unmatched_quantity": str(quantize_units(sell_qty)),
                "sell_price": "0.00",
                "unmatched_proceeds": "0.00",
                "status": "REVIEW_REQUIRED",
                "reason": "MISSING_FIFO_PURCHASE_LOTS",
            })
            st["unmatched_sell_qty"] += sell_qty
        return Decimal("0.00"), Decimal("0.00")

    fifo_matched_qty, fifo_matched_cost, fifo_uncosted_qty, unmatched_qty = _consume_fifo_lots(lots, sell_qty)

    def _record_unmatched(unmatched_u: Decimal, unmatched_p: Decimal, reason_code: str) -> None:
        st["unmatched_sell_qty"] += unmatched_u
        st["unmatched_sell_proceeds"] += unmatched_p
        st["review_required"] = True
        st["realized_pnl_incomplete"] = True
        _append_unique(st["review_reasons"], reason_code)
        eff_px = (
            sell_price
            if sell_price > Decimal("0")
            else ((proceeds / sell_qty) if (proceeds is not None and sell_qty > Decimal("0")) else Decimal("0.00"))
        )
        label = (
            tx_only_meta[b_key]["symbol"]
            if b_key in tx_only_meta
            else _pick_display_symbol(tx, fallback="__UNSPECIFIED__" if b_key == "__DEFAULT__" else b_key)
        )
        unmatched_sell_lots.append({
            "symbol": label,
            "holding_id": str(tx.get("holding_id") or ""),
            "asset_class": str(tx.get("asset_class") or "equity").strip().lower(),
            "sell_date": parsed_dt.isoformat() if parsed_dt is not None else None,
            "sold_quantity": str(quantize_units(sell_qty)),
            "matched_quantity": str(quantize_units(fifo_matched_qty)),
            "unmatched_quantity": str(quantize_units(unmatched_u)),
            "sell_price": str(quantize_currency(eff_px, currency=preferred_currency)),
            "unmatched_proceeds": str(quantize_currency(unmatched_p, currency=preferred_currency)),
            "status": "REVIEW_REQUIRED",
            "reason": reason_code,
        })

    if sell_pnl_raw is not None:
        sell_pnl = to_decimal(sell_pnl_raw, 0)
        if fifo_matched_qty > Decimal("0") and (sell_qty <= Decimal("0") or unmatched_qty == Decimal("0")):
            st["realized_pnl"] += sell_pnl
            st["realized_cost_basis"] += fifo_matched_cost
            return sell_pnl, fifo_matched_cost
        if proceeds is not None:
            implied_cost = proceeds - charges - sell_pnl
            if implied_cost >= Decimal("0"):
                st["realized_pnl"] += sell_pnl
                st["realized_cost_basis"] += implied_cost
                return sell_pnl, implied_cost
            st["review_required"] = True
            st["realized_pnl_incomplete"] = True
            _append_unique(st["review_reasons"], "NEGATIVE_IMPLIED_COST_BASIS")
            return Decimal("0.00"), Decimal("0.00")

        st["review_required"] = True
        st["realized_pnl_incomplete"] = True
        _append_unique(st["review_reasons"], "MISSING_COST_BASIS_FOR_REALIZED_PNL")
        if unmatched_qty > Decimal("0"):
            _record_unmatched(unmatched_qty, Decimal("0.00"), "MISSING_FIFO_PURCHASE_LOTS")
        return Decimal("0.00"), Decimal("0.00")

    if fifo_matched_qty > Decimal("0") and unmatched_qty == Decimal("0"):
        sell_pnl = proceeds - charges - fifo_matched_cost
        st["realized_pnl"] += sell_pnl
        st["realized_cost_basis"] += fifo_matched_cost
        return sell_pnl, fifo_matched_cost

    if fifo_matched_qty > Decimal("0") and unmatched_qty > Decimal("0"):
        matched_ratio = fifo_matched_qty / sell_qty
        matched_proceeds = proceeds * matched_ratio
        matched_charges = charges * matched_ratio
        matched_pnl = matched_proceeds - matched_charges - fifo_matched_cost
        st["realized_pnl"] += matched_pnl
        st["realized_cost_basis"] += fifo_matched_cost

        unmatched_proceeds = max(Decimal("0.00"), proceeds - matched_proceeds)
        reason_code = (
            "MISSING_BUY_COST_BASIS"
            if fifo_uncosted_qty > Decimal("0")
            else "UNMATCHED_SELL_INSUFFICIENT_FIFO_INVENTORY"
        )
        _record_unmatched(unmatched_qty, unmatched_proceeds, reason_code)
        return matched_pnl, fifo_matched_cost

    reason_code = "MISSING_BUY_COST_BASIS" if fifo_uncosted_qty > Decimal("0") else "MISSING_FIFO_PURCHASE_LOTS"
    _record_unmatched(sell_qty, proceeds, reason_code)
    return Decimal("0.00"), Decimal("0.00")


def _build_holding_record(
    *,
    h_id: str,
    symbol: str,
    asset_class: str,
    qty: Decimal,
    avg_p: Decimal,
    cur_p: Decimal,
    inv: Decimal,
    val: Decimal,
    st: Dict[str, Any],
    lots: List[Dict[str, Any]],
    preferred_currency: str,
    explicit_bonus: bool = False,
) -> Dict[str, Any]:
    """Builds a holding-level performance and cost-basis integrity record."""
    rem_fifo_qty = sum((lot["qty"] for lot in lots), Decimal("0"))
    rem_fifo_cost = sum((lot["remaining_cost"] for lot in lots if lot["cost_known"]), Decimal("0.00"))

    if qty > Decimal("0") and inv <= Decimal("0") and not explicit_bonus and not st["has_bonus_lot"]:
        st["review_required"] = True
        _append_unique(st["review_reasons"], "MISSING_HOLDING_COST_BASIS")

    unrealized = val - inv
    h_realized_pnl = st["realized_pnl"]
    h_realized_cost = st["realized_cost_basis"]
    h_dividends = st["dividends_interest"]
    h_standalone_charges = st["standalone_charges"]
    h_unmatched_qty = st["unmatched_sell_qty"]
    h_unmatched_proceeds = st["unmatched_sell_proceeds"]
    h_review_required = bool(st["review_required"] or h_unmatched_qty > Decimal("0"))
    h_status = "REVIEW_REQUIRED" if h_review_required else "COMPLETE"
    is_fully_exited = qty <= Decimal("0")

    h_capital_deployed = inv + h_realized_cost
    h_total_return = unrealized + h_realized_pnl + h_dividends - h_standalone_charges

    unrealized_ret_pct = safe_percentage(unrealized, inv) if inv > Decimal("0") else Decimal("0.00")
    realized_ret_pct = safe_percentage(h_realized_pnl, h_realized_cost) if h_realized_cost > Decimal("0") else Decimal("0.00")
    total_ret_pct = safe_percentage(h_total_return, h_capital_deployed) if h_capital_deployed > Decimal("0") else Decimal("0.00")
    headline_ret_pct = (
        total_ret_pct
        if (is_fully_exited or h_realized_cost > Decimal("0") or h_dividends > Decimal("0") or h_standalone_charges > Decimal("0"))
        else unrealized_ret_pct
    )

    if h_review_required or (h_capital_deployed <= Decimal("0") and h_total_return == Decimal("0")):
        h_is_profit = False
    else:
        h_is_profit = h_total_return >= Decimal("0.00")

    return {
        "id": h_id,
        "symbol": symbol,
        "asset_class": asset_class,
        "quantity": str(quantize_units(qty)),
        "avg_price": str(quantize_currency(avg_p, currency=preferred_currency)),
        "current_price": str(quantize_currency(cur_p, currency=preferred_currency)),
        "invested_amount": str(quantize_currency(inv, currency=preferred_currency)),
        "current_value": str(quantize_currency(val, currency=preferred_currency)),
        "unrealized_pnl": str(quantize_currency(unrealized, currency=preferred_currency)),
        "unrealized_return_percent": float(unrealized_ret_pct),
        "realized_cost_basis": str(quantize_currency(h_realized_cost, currency=preferred_currency)),
        "realized_pnl": str(quantize_currency(h_realized_pnl, currency=preferred_currency)),
        "realized_return_percent": float(realized_ret_pct),
        "dividends_interest": str(quantize_currency(h_dividends, currency=preferred_currency)),
        "total_capital_deployed": str(quantize_currency(h_capital_deployed, currency=preferred_currency)),
        "total_return": str(quantize_currency(h_total_return, currency=preferred_currency)),
        "total_return_percent": float(total_ret_pct),
        "return_percent": float(headline_ret_pct),
        "is_profit": h_is_profit,
        "is_fully_exited": is_fully_exited,
        "position_status": "EXITED" if is_fully_exited else "OPEN",
        "status": h_status,
        "cost_basis_status": h_status,
        "review_required": h_review_required,
        "review_reasons": list(st["review_reasons"]),
        "unmatched_sell_quantity": str(quantize_units(h_unmatched_qty)),
        "unmatched_sell_proceeds": str(quantize_currency(h_unmatched_proceeds, currency=preferred_currency)),
        "remaining_fifo_quantity": str(quantize_units(rem_fifo_qty)),
        "remaining_fifo_cost_basis": str(quantize_currency(rem_fifo_cost, currency=preferred_currency)),
    }


class InvestmentEngine(BaseCalculator):
    CALCULATION_TYPE = "INVESTMENT"
    ENGINE_VERSION = "1.0.0"
    FORMULA_VERSION = "INVESTMENT_FIFO-2.0.0"

    def calculate(self, inputs: Dict[str, Any], context: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        """
        Inputs:
            holdings: List of unified holding items:
                [{ id, symbol, name, asset_class, quantity, avg_price, current_price, invested_amount }]
            transactions: List of investment transactions:
                [{ holding_id, symbol, isin, type, quantity, price, amount, charges, taxes, split_ratio, transaction_date }]
            currency: Preferred currency
        """
        holdings: List[Dict[str, Any]] = inputs.get("holdings", [])
        transactions: List[Dict[str, Any]] = inputs.get("transactions", [])
        preferred_currency: str = validate_currency_code(inputs.get("currency", DEFAULT_CURRENCY))

        holding_buckets, tx_buckets, tx_only_meta = _build_bucket_resolver(holdings, transactions)
        bucket_stats: Dict[str, Dict[str, Any]] = defaultdict(_new_bucket_stats)

        bucket_open_qty: Dict[str, Decimal] = defaultdict(lambda: Decimal("0"))
        for idx, h in enumerate(holdings):
            qty_val = to_decimal(h.get("quantity") if h.get("quantity") is not None else h.get("units", 0))
            if qty_val > Decimal("0"):
                bucket_open_qty[holding_buckets[idx]] += qty_val

        # 1. Parse and chronologically sort transactions
        prepared_txs: List[Tuple[int, Optional[date], int, int, Dict[str, Any], str]] = []
        for idx, tx in enumerate(transactions):
            b_key = tx_buckets[idx]
            t_up = str(tx.get("type") or tx.get("tx_type") or "").strip().upper()
            d_raw = tx.get("transaction_date") or tx.get("tx_date") or tx.get("date") or tx.get("trade_date")
            parsed_dt: Optional[date] = None
            if d_raw is not None and str(d_raw).strip() != "":
                parsed_dt = parse_iso_date(d_raw)
                if parsed_dt is None:
                    st = bucket_stats[b_key]
                    st["review_required"] = True
                    _append_unique(st["review_reasons"], "INVALID_TRANSACTION_DATE")

            if t_up in BUY_TYPES or t_up in ("BONUS", "SPLIT", "DEMERGER") or t_up in SELL_TYPES:
                flag_key = "has_dated_lot_events" if parsed_dt is not None else "has_undated_lot_events"
                bucket_stats[b_key][flag_key] = True

            if t_up in BUY_TYPES or t_up in ("BONUS", "SPLIT", "DEMERGER"):
                prio = 0
            elif t_up in INCOME_TYPES or t_up in CHARGE_TYPES:
                prio = 1
            elif t_up in SELL_TYPES or t_up == "MERGER_OUT":
                prio = 2
            else:
                prio = 3
            prepared_txs.append((0 if parsed_dt is not None else 1, parsed_dt, prio, idx, tx, b_key))

        for st in bucket_stats.values():
            if st["has_dated_lot_events"] and st["has_undated_lot_events"]:
                st["review_required"] = True
                _append_unique(st["review_reasons"], "MISSING_TRANSACTION_DATE_CHRONOLOGY")

        prepared_txs.sort(key=lambda item: (item[0], item[1].isoformat() if item[1] is not None else "", item[2], item[3]))

        # 2. Process transactions chronologically
        fifo_lots: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
        seen_splits = set()
        unmatched_sell_lots: List[Dict[str, Any]] = []
        total_dividends_interest = Decimal("0.00")
        total_realized_pnl = Decimal("0.00")
        realized_cost_basis = Decimal("0.00")
        total_standalone_charges = Decimal("0.00")
        latest_tx_price: Dict[str, Decimal] = {}

        for _, parsed_dt, _, _, tx, b_key in prepared_txs:
            tx_type = str(tx.get("type") or tx.get("tx_type") or "").strip().upper()
            amt = to_decimal(tx.get("amount") if tx.get("amount") is not None else tx.get("total_amount", 0))
            charges = _resolve_tx_charges(tx)
            st = bucket_stats[b_key]

            raw_px = to_decimal(tx.get("price") or tx.get("price_or_nav") or tx.get("nav") or 0)
            raw_qty = to_decimal(tx.get("quantity") if tx.get("quantity") is not None else tx.get("units", 0))
            if raw_px > Decimal("0"):
                latest_tx_price[b_key] = raw_px
            elif amt > Decimal("0") and raw_qty > Decimal("0") and (tx_type in BUY_TYPES or tx_type in SELL_TYPES):
                latest_tx_price[b_key] = amt / raw_qty

            if charges < Decimal("0"):
                st["review_required"] = True
                _append_unique(st["review_reasons"], "INVALID_NEGATIVE_CHARGES")
                continue

            if tx_type in CHARGE_TYPES:
                if amt < Decimal("0"):
                    st["review_required"] = True
                    _append_unique(st["review_reasons"], "INVALID_NEGATIVE_CHARGE_AMOUNT")
                    continue
                fee = amt + charges
                total_standalone_charges += fee
                st["standalone_charges"] += fee
            elif tx_type in INCOME_TYPES:
                if amt < Decimal("0"):
                    st["review_required"] = True
                    _append_unique(st["review_reasons"], "INVALID_NEGATIVE_DIVIDEND_AMOUNT")
                    continue
                net_income = amt - charges
                total_dividends_interest += net_income
                st["dividends_interest"] += net_income
            elif tx_type in BUY_TYPES:
                _apply_buy_tx(tx, amt, charges, parsed_dt, fifo_lots[b_key], st)
            elif tx_type == "BONUS":
                total_standalone_charges += _apply_bonus_tx(tx, charges, parsed_dt, fifo_lots[b_key], st)
            elif tx_type == "SPLIT":
                _apply_split_tx(tx, b_key, parsed_dt, fifo_lots[b_key], seen_splits, st)
            elif tx_type == "DEMERGER":
                demerger_ratio = to_decimal(tx.get("cost_split_ratio") or tx.get("split_ratio") or tx.get("ratio") or Decimal("0"))
                if Decimal("0") < demerger_ratio < Decimal("1"):
                    retain_factor = Decimal("1") - demerger_ratio
                    for lot in fifo_lots[b_key]:
                        if lot.get("cost_known"):
                            lot["remaining_cost"] = lot["remaining_cost"] * retain_factor
                    if charges > Decimal("0"):
                        total_standalone_charges += charges
                        st["standalone_charges"] += charges
                else:
                    st["review_required"] = True
                    _append_unique(st["review_reasons"], "INVALID_DEMERGER_COST_SPLIT_RATIO")
            elif tx_type == "MERGER_OUT":
                # Section 47(vii) tax-neutral amalgamation: remove shares from transferor bucket with 0 realized P&L
                m_qty = to_decimal(tx.get("quantity") if tx.get("quantity") is not None else tx.get("units", 0))
                if m_qty > Decimal("0"):
                    _consume_fifo_lots(fifo_lots[b_key], m_qty)
                    if charges > Decimal("0"):
                        total_standalone_charges += charges
                        st["standalone_charges"] += charges
            elif tx_type in SELL_TYPES:
                r_pnl, r_cost = _process_sell_tx(
                    tx=tx,
                    b_key=b_key,
                    parsed_dt=parsed_dt,
                    charges=charges,
                    lots=fifo_lots[b_key],
                    open_holding_qty=bucket_open_qty[b_key],
                    st=st,
                    tx_only_meta=tx_only_meta,
                    unmatched_sell_lots=unmatched_sell_lots,
                    preferred_currency=preferred_currency,
                )
                total_realized_pnl += r_pnl
                realized_cost_basis += r_cost

        # 3. Evaluate Holdings (open + exited) and asset class breakdown
        total_invested = Decimal("0.00")
        total_current_value = Decimal("0.00")
        unpriced_holdings_count = 0
        asset_class_stats = defaultdict(lambda: {
            "invested": Decimal("0.00"),
            "current_value": Decimal("0.00"),
            "unrealized_pnl": Decimal("0.00"),
            "count": 0,
        })

        holding_details: List[Dict[str, Any]] = []
        seen_buckets = set()

        for idx, h in enumerate(holdings):
            b_key = holding_buckets[idx]
            seen_buckets.add(b_key)
            asset_class = str(h.get("asset_class") or h.get("type") or "equity").strip().lower()
            qty = to_decimal(h.get("quantity") if h.get("quantity") is not None else h.get("units", 0))
            if qty < Decimal("0"):
                bucket_stats[b_key]["review_required"] = True
                _append_unique(bucket_stats[b_key]["review_reasons"], "NEGATIVE_HOLDING_QUANTITY")
                qty = Decimal("0")

            avg_raw = (
                h.get("avg_price")
                if h.get("avg_price") is not None
                else (
                    h.get("avg_buy_price")
                    if h.get("avg_buy_price") is not None
                    else (h.get("avg_nav") if h.get("avg_nav") is not None else h.get("avg_cost", 0))
                )
            )
            cur_raw = h.get("current_price") if h.get("current_price") is not None else h.get("current_nav", 0)
            avg_p = to_decimal(avg_raw)
            cur_p = to_decimal(cur_raw)
            inv = to_decimal(h.get("invested_amount", 0))

            if qty <= Decimal("0"):
                inv = Decimal("0.00")
                val = Decimal("0.00")
            else:
                if inv <= Decimal("0"):
                    inv = qty * avg_p
                elif avg_p <= Decimal("0"):
                    avg_p = inv / qty

                if cur_p <= Decimal("0"):
                    explicit_cur_val = to_decimal(h.get("current_value", 0)) if h.get("current_value") is not None else Decimal("0")
                    if explicit_cur_val > Decimal("0"):
                        val = explicit_cur_val
                        cur_p = val / qty
                    else:
                        unpriced_holdings_count += 1
                        cur_p = avg_p
                        val = qty * cur_p
                else:
                    val = qty * cur_p

            total_invested += inv
            total_current_value += val

            asset_class_stats[asset_class]["invested"] += inv
            asset_class_stats[asset_class]["current_value"] += val
            asset_class_stats[asset_class]["unrealized_pnl"] += (val - inv)
            if qty > Decimal("0"):
                asset_class_stats[asset_class]["count"] += 1

            holding_details.append(
                _build_holding_record(
                    h_id=str(h.get("id") or h.get("symbol") or h.get("scheme_code") or ""),
                    symbol=_pick_display_symbol(h, fallback=""),
                    asset_class=asset_class,
                    qty=qty,
                    avg_p=avg_p,
                    cur_p=cur_p,
                    inv=inv,
                    val=val,
                    st=bucket_stats[b_key],
                    lots=fifo_lots.get(b_key, []),
                    preferred_currency=preferred_currency,
                    explicit_bonus=bool(h.get("is_bonus")),
                )
            )

        for b_key, meta in tx_only_meta.items():
            if b_key in seen_buckets:
                continue
            seen_buckets.add(b_key)
            lots_for_bucket = fifo_lots.get(b_key, [])
            rem_qty = sum((lot["qty"] for lot in lots_for_bucket), Decimal("0"))
            rem_cost = sum((lot["remaining_cost"] for lot in lots_for_bucket if lot["cost_known"]), Decimal("0.00"))
            if rem_qty > Decimal("0"):
                qty_t = rem_qty
                inv_t = rem_cost
                avg_t = (inv_t / qty_t) if qty_t > Decimal("0") else Decimal("0.00")
                cur_t = latest_tx_price.get(b_key, avg_t)
                val_t = qty_t * cur_t
                total_invested += inv_t
                total_current_value += val_t
                ac_key = meta["asset_class"]
                asset_class_stats[ac_key]["invested"] += inv_t
                asset_class_stats[ac_key]["current_value"] += val_t
                asset_class_stats[ac_key]["unrealized_pnl"] += (val_t - inv_t)
                asset_class_stats[ac_key]["count"] += 1
            else:
                qty_t = Decimal("0")
                inv_t = Decimal("0.00")
                avg_t = Decimal("0.00")
                cur_t = Decimal("0.00")
                val_t = Decimal("0.00")
            holding_details.append(
                _build_holding_record(
                    h_id=meta["symbol"],
                    symbol=meta["symbol"],
                    asset_class=meta["asset_class"],
                    qty=qty_t,
                    avg_p=avg_t,
                    cur_p=cur_t,
                    inv=inv_t,
                    val=val_t,
                    st=bucket_stats[b_key],
                    lots=lots_for_bucket,
                    preferred_currency=preferred_currency,
                    explicit_bonus=False,
                )
            )

        # 4. Portfolio Totals, Return Calculations & Cost-Basis Completeness Status
        total_unmatched_sell_qty = sum((st["unmatched_sell_qty"] for st in bucket_stats.values()), Decimal("0"))
        total_unmatched_sell_proceeds = sum((st["unmatched_sell_proceeds"] for st in bucket_stats.values()), Decimal("0.00"))
        portfolio_review_reasons: List[str] = []
        for st in bucket_stats.values():
            for reason in st["review_reasons"]:
                _append_unique(portfolio_review_reasons, reason)

        realized_pnl_incomplete = any(st["realized_pnl_incomplete"] for st in bucket_stats.values()) or total_unmatched_sell_qty > Decimal("0")
        portfolio_review_required = (
            realized_pnl_incomplete
            or any(st["review_required"] for st in bucket_stats.values())
            or any(h["review_required"] for h in holding_details)
        )
        portfolio_status = "REVIEW_REQUIRED" if portfolio_review_required else "COMPLETE"

        total_capital_deployed = total_invested + realized_cost_basis
        total_unrealized_pnl = total_current_value - total_invested
        total_absolute_return = total_unrealized_pnl + total_realized_pnl + total_dividends_interest - total_standalone_charges

        if portfolio_review_required or (total_capital_deployed <= Decimal("0") and total_absolute_return == Decimal("0")):
            is_profit = False
        else:
            is_profit = total_absolute_return >= Decimal("0.00")

        unrealized_is_profit = total_unrealized_pnl >= Decimal("0.00")
        realized_is_profit = False if realized_pnl_incomplete else (total_realized_pnl >= Decimal("0.00"))

        total_ret_diag = percentage_with_status(
            total_absolute_return,
            total_capital_deployed if total_capital_deployed > Decimal("0") else Decimal("0"),
        )
        unrealized_ret_diag = percentage_with_status(
            total_unrealized_pnl,
            total_invested if total_invested > Decimal("0") else Decimal("0"),
        )
        realized_ret_diag = percentage_with_status(
            total_realized_pnl,
            realized_cost_basis if realized_cost_basis > Decimal("0") else Decimal("0"),
        )
        dividend_yield_basis = total_invested if total_invested > Decimal("0") else realized_cost_basis
        dividend_yield_diag = percentage_with_status(
            total_dividends_interest,
            dividend_yield_basis if dividend_yield_basis > Decimal("0") else Decimal("0"),
        )

        total_return_percent = total_ret_diag["value"] if total_ret_diag["status"] == CalculationStatus.VALID else Decimal("0.00")
        unrealized_return_pct = unrealized_ret_diag["value"] if unrealized_ret_diag["status"] == CalculationStatus.VALID else Decimal("0.00")
        realized_return_pct = realized_ret_diag["value"] if realized_ret_diag["status"] == CalculationStatus.VALID else Decimal("0.00")
        dividend_yield_pct = dividend_yield_diag["value"] if dividend_yield_diag["status"] == CalculationStatus.VALID else Decimal("0.00")
        dividend_return_pct = safe_percentage(total_dividends_interest, total_capital_deployed) if total_capital_deployed > Decimal("0") else Decimal("0.00")
        unrealized_contribution_pct = safe_percentage(total_unrealized_pnl, total_capital_deployed) if total_capital_deployed > Decimal("0") else Decimal("0.00")
        realized_contribution_pct = safe_percentage(total_realized_pnl, total_capital_deployed) if total_capital_deployed > Decimal("0") else Decimal("0.00")

        total_return_status = (
            CalculationStatus.INCOMPLETE_COST_BASIS
            if portfolio_review_required
            else total_ret_diag["status"]
        )
        realized_return_status = (
            CalculationStatus.INCOMPLETE_COST_BASIS
            if realized_pnl_incomplete
            else realized_ret_diag["status"]
        )
        inv_calc_status = (
            CalculationStatus.INCOMPLETE_COST_BASIS
            if portfolio_review_required
            else (
                CalculationStatus.STALE_MARKET_DATA
                if unpriced_holdings_count > 0
                else (
                    CalculationStatus.ZERO_DENOMINATOR
                    if total_capital_deployed <= Decimal("0")
                    else CalculationStatus.VALID
                )
            )
        )

        # 5. Portfolio Health & Allocation Breakdown
        gross_profits = Decimal("0.00")
        gross_losses = Decimal("0.00")
        winning_count = 0
        losing_count = 0
        review_required_holdings_count = 0
        open_holdings_count = 0
        exited_holdings_count = 0

        for h in holding_details:
            if h["is_fully_exited"]:
                exited_holdings_count += 1
            else:
                open_holdings_count += 1
            if h["review_required"]:
                review_required_holdings_count += 1
                continue
            pnl_val = to_decimal(h["total_return"])
            if pnl_val > Decimal("0.00"):
                gross_profits += pnl_val
                winning_count += 1
            elif pnl_val < Decimal("0.00"):
                gross_losses += abs(pnl_val)
                losing_count += 1

        total_rated = winning_count + losing_count
        win_rate_pct = safe_percentage(Decimal(winning_count), Decimal(total_rated)) if total_rated > 0 else Decimal("0.00")
        profit_factor_diag = divide_with_status(gross_profits, gross_losses)
        profit_factor = (
            profit_factor_diag["value"]
            if profit_factor_diag["status"] == CalculationStatus.VALID
            else (Decimal("99.00") if gross_profits > Decimal("0.00") else Decimal("1.00"))
        )
        profit_factor_defined = (
            float(quantize_currency(profit_factor_diag["value"]))
            if profit_factor_diag["status"] == CalculationStatus.VALID and profit_factor_diag["value"] is not None
            else None
        )

        allocation = {}
        for ac, data in asset_class_stats.items():
            pct = safe_percentage(data["current_value"], total_current_value) if total_current_value > Decimal("0") else Decimal("0.00")
            ac_pnl_pct = safe_percentage(data["unrealized_pnl"], data["invested"]) if data["invested"] > Decimal("0") else Decimal("0.00")
            allocation[ac] = {
                "invested": str(quantize_currency(data["invested"], currency=preferred_currency)),
                "current_value": str(quantize_currency(data["current_value"], currency=preferred_currency)),
                "unrealized_pnl": str(quantize_currency(data["unrealized_pnl"], currency=preferred_currency)),
                "return_percent": float(ac_pnl_pct),
                "allocation_percent": float(pct),
                "holdings_count": data["count"],
            }

        return {
            "currency": preferred_currency,
            "calculation_status": inv_calc_status,
            "valuation_metadata": {
                "pricing_fidelity": "PARTIAL_FALLBACK" if unpriced_holdings_count > 0 else "FULL_MARKET",
                "unpriced_holdings_count": unpriced_holdings_count,
                "fallback_policy": "COST_BASIS_FALLBACK_WITH_STALE_FLAG" if unpriced_holdings_count > 0 else "LIVE_OR_EXPLICIT_PRICE",
            },
            "metric_statuses": {
                "total_return": total_return_status,
                "unrealized_return": unrealized_ret_diag["status"],
                "realized_return": realized_return_status,
                "dividend_yield": dividend_yield_diag["status"],
                "profit_factor": profit_factor_diag["status"],
            },
            "status": portfolio_status,
            "cost_basis_status": portfolio_status,
            "review_required": portfolio_review_required,
            "review_reasons": portfolio_review_reasons,
            "realized_pnl_incomplete": realized_pnl_incomplete,
            "authoritative_realized_gains": not realized_pnl_incomplete,
            "unmatched_sell_quantity": str(quantize_units(total_unmatched_sell_qty)),
            "unmatched_sell_proceeds": str(quantize_currency(total_unmatched_sell_proceeds, currency=preferred_currency)),
            "unmatched_sell_lots": unmatched_sell_lots,
            "total_invested": str(quantize_currency(total_invested, currency=preferred_currency)),
            "realized_cost_basis": str(quantize_currency(realized_cost_basis, currency=preferred_currency)),
            "total_capital_deployed": str(quantize_currency(total_capital_deployed, currency=preferred_currency)),
            "total_current_value": str(quantize_currency(total_current_value, currency=preferred_currency)),
            "total_unrealized_pnl": str(quantize_currency(total_unrealized_pnl, currency=preferred_currency)),
            "unrealized_return_percent": float(unrealized_return_pct),
            "unrealized_return_percent_defined": (
                float(unrealized_ret_diag["value"]) if unrealized_ret_diag["status"] == CalculationStatus.VALID else None
            ),
            "total_realized_pnl": str(quantize_currency(total_realized_pnl, currency=preferred_currency)),
            "realized_return_percent": float(realized_return_pct),
            "realized_return_percent_defined": (
                float(realized_ret_diag["value"]) if realized_return_status == CalculationStatus.VALID else None
            ),
            "total_dividends_interest": str(quantize_currency(total_dividends_interest, currency=preferred_currency)),
            "total_standalone_charges": str(quantize_currency(total_standalone_charges, currency=preferred_currency)),
            "dividend_yield_percent": float(dividend_yield_pct),
            "dividend_return_percent": float(dividend_return_pct),
            "total_absolute_return": str(quantize_currency(total_absolute_return, currency=preferred_currency)),
            "total_return_percent": float(total_return_percent),
            "total_return_percent_defined": (
                float(total_ret_diag["value"]) if total_return_status == CalculationStatus.VALID else None
            ),
            "profit_factor_defined": profit_factor_defined,
            "is_profit": is_profit,
            "return_breakdown": {
                "capital_base": str(quantize_currency(total_capital_deployed, currency=preferred_currency)),
                "open_invested": str(quantize_currency(total_invested, currency=preferred_currency)),
                "realized_cost_basis": str(quantize_currency(realized_cost_basis, currency=preferred_currency)),
                "unrealized": {
                    "amount": str(quantize_currency(total_unrealized_pnl, currency=preferred_currency)),
                    "return_percent": float(unrealized_return_pct),
                    "contribution_percent": float(unrealized_contribution_pct),
                    "is_profit": unrealized_is_profit,
                },
                "realized": {
                    "amount": str(quantize_currency(total_realized_pnl, currency=preferred_currency)),
                    "cost_basis": str(quantize_currency(realized_cost_basis, currency=preferred_currency)),
                    "return_percent": float(realized_return_pct),
                    "contribution_percent": float(realized_contribution_pct),
                    "is_profit": realized_is_profit,
                    "status": "REVIEW_REQUIRED" if realized_pnl_incomplete else "COMPLETE",
                    "review_required": realized_pnl_incomplete,
                    "unmatched_sell_quantity": str(quantize_units(total_unmatched_sell_qty)),
                    "unmatched_sell_proceeds": str(quantize_currency(total_unmatched_sell_proceeds, currency=preferred_currency)),
                },
                "dividend": {
                    "amount": str(quantize_currency(total_dividends_interest, currency=preferred_currency)),
                    "yield_percent": float(dividend_yield_pct),
                    "return_percent": float(dividend_return_pct),
                    "contribution_percent": float(dividend_return_pct),
                    "is_profit": total_dividends_interest >= Decimal("0.00"),
                },
                "total": {
                    "amount": str(quantize_currency(total_absolute_return, currency=preferred_currency)),
                    "return_percent": float(total_return_percent),
                    "is_profit": is_profit,
                    "status": portfolio_status,
                    "review_required": portfolio_review_required,
                },
            },
            "portfolio_health": {
                "win_rate_percent": float(win_rate_pct),
                "profit_factor": float(quantize_currency(profit_factor)),
                "profitable_holdings_count": winning_count,
                "loss_making_holdings_count": losing_count,
                "review_required_holdings_count": review_required_holdings_count,
                "exited_holdings_count": exited_holdings_count,
            },
            "holdings_count": len(holding_details),
            "open_holdings_count": open_holdings_count,
            "exited_holdings_count": exited_holdings_count,
            "asset_class_allocation": allocation,
            "holdings": holding_details,
        }
