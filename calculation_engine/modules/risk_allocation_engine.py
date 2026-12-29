"""
Financial Calculation Engine - Risk & Asset Allocation Engine
Computes portfolio concentration risk (HHI, Effective N, top-N exposure),
tax-aware asset allocation rebalancing (including inflow-only surplus deployment),
and quantitative risk-adjusted performance metrics (Sharpe, Sortino, Max Drawdown,
Calmar, Historical VaR 95%, and Conditional VaR / Expected Shortfall 95%).
"""

from decimal import Decimal, ROUND_HALF_UP
import math
from typing import Any, Dict, List, Optional, Tuple

from ..core.base_calculator import BaseCalculator
from ..core.exceptions import InvalidFinancialDataError
from ..core.precision import (
    DEFAULT_CURRENCY,
    quantize_currency,
    safe_percentage,
    to_decimal,
)
from ..core.validators import validate_currency_code

CANONICAL_SLEEVES: Tuple[str, ...] = ("equity", "debt_bonds", "bullion", "crypto", "cash")

DEFAULT_TARGET_ALLOCATION_BP: Dict[str, int] = {
    "equity": 6000,       # 60.00%
    "debt_bonds": 2500,   # 25.00%
    "bullion": 1000,      # 10.00%
    "crypto": 0,          # 0.00%
    "cash": 500,          # 5.00%
}

DEFAULT_RISK_FREE_RATE = 0.065  # Indian 91-day T-Bill benchmark (6.50% p.a.)
DEFAULT_PERIODS_PER_YEAR = 12

_FREQUENCY_TO_PERIODS: Dict[str, int] = {
    "daily": 252,
    "weekly": 52,
    "monthly": 12,
    "quarterly": 4,
    "semi_annual": 2,
    "semiannual": 2,
    "annual": 1,
    "yearly": 1,
}

_SLEEVE_EXACT_ALIASES: Dict[str, str] = {
    "equity": "equity",
    "equities": "equity",
    "stock": "equity",
    "stocks": "equity",
    "share": "equity",
    "shares": "equity",
    "etf": "equity",
    "equity_mf": "equity",
    "elss": "equity",
    "index_fund": "equity",
    "mutual_fund": "equity",
    "mf": "equity",
    "debt_bonds": "debt_bonds",
    "debt": "debt_bonds",
    "bond": "debt_bonds",
    "bonds": "debt_bonds",
    "debenture": "debt_bonds",
    "ncd": "debt_bonds",
    "gsec": "debt_bonds",
    "g_sec": "debt_bonds",
    "sdl": "debt_bonds",
    "fd": "debt_bonds",
    "fixed_deposit": "debt_bonds",
    "ppf": "debt_bonds",
    "epf": "debt_bonds",
    "debt_mf": "debt_bonds",
    "debt_mutual_fund": "debt_bonds",
    "treasury": "debt_bonds",
    "bullion": "bullion",
    "gold": "bullion",
    "silver": "bullion",
    "sgb": "bullion",
    "sovereign_gold_bond": "bullion",
    "gold_etf": "bullion",
    "silver_etf": "bullion",
    "commodity": "bullion",
    "precious_metals": "bullion",
    "crypto": "crypto",
    "cryptocurrency": "crypto",
    "vda": "crypto",
    "bitcoin": "crypto",
    "btc": "crypto",
    "eth": "crypto",
    "ethereum": "crypto",
    "usdt": "crypto",
    "altcoin": "crypto",
    "digital_asset": "crypto",
    "cash": "cash",
    "bank": "cash",
    "savings": "cash",
    "checking": "cash",
    "liquid": "cash",
    "liquid_fund": "cash",
    "liquid_mf": "cash",
    "overnight": "cash",
    "overnight_fund": "cash",
    "wallet": "cash",
    "money_market": "cash",
}

_SLEEVE_TAX_SELL_NOTES: Dict[str, str] = {
    "equity": "Selling equity may trigger STCG (20% u/s 111A) or LTCG (12.5% u/s 112A above ₹1.25L annual exemption); prefer inflow-only rebalancing when surplus is available.",
    "debt_bonds": "Selling debt/bond funds is generally taxed at slab rate (or 12.5% LTCG for qualifying listed bonds >12m); check exit loads and accrued interest.",
    "bullion": "Selling physical/ETF bullion triggers slab rate STCG (<=24m) or 12.5% LTCG (>24m); SGB redemption at maturity is tax-exempt.",
    "crypto": "Selling VDA/crypto incurs flat 30% tax + 4% cess u/s 115BBH with no loss set-off and 1% TDS u/s 194S.",
    "cash": "Deploying cash/liquid balances carries minimal or zero capital gains impact.",
}


def normalize_sleeve(raw_sleeve: Any) -> str:
    """Normalizes an asset class or sleeve label into one of the 5 canonical sleeves."""
    cleaned = str(raw_sleeve or "equity").strip().lower().replace("-", "_").replace(" ", "_")
    if cleaned in _SLEEVE_EXACT_ALIASES:
        return _SLEEVE_EXACT_ALIASES[cleaned]
    if any(k in cleaned for k in ("gold", "silver", "bullion", "sgb")):
        return "bullion"
    if any(k in cleaned for k in ("crypto", "btc", "eth", "vda", "coin")):
        return "crypto"
    if any(k in cleaned for k in ("liquid", "overnight", "cash", "savings", "bank", "wallet")):
        return "cash"
    if any(k in cleaned for k in ("debt", "bond", "fd", "fixed", "ppf", "epf", "gsec", "ncd")):
        return "debt_bonds"
    return "equity"


def _resolve_holding_sleeve(holding: Dict[str, Any]) -> str:
    """
    Resolves canonical sleeve for a holding, inspecting fund/scheme metadata when
    asset_class or type is generic ('mutual_fund', 'mf', 'etf') so debt/liquid/gold
    funds are not blindly bucketed into equity.
    """
    explicit_sleeve = holding.get("sleeve")
    if explicit_sleeve is not None and str(explicit_sleeve).strip():
        return normalize_sleeve(explicit_sleeve)

    raw_ac = str(holding.get("asset_class") or holding.get("type") or "").strip().lower().replace("-", "_").replace(" ", "_")
    generic_wrappers = {"", "mutual_fund", "mf", "etf", "fund", "investment", "holding"}
    if raw_ac not in generic_wrappers:
        return normalize_sleeve(raw_ac)

    hint_text = " ".join(
        str(holding.get(k) or "").strip().lower()
        for k in ("fund_category", "category", "sub_category", "scheme_name", "name", "symbol")
    )
    if any(k in hint_text for k in ("gold", "silver", "bullion", "sgb", "sovereign gold")):
        return "bullion"
    if any(k in hint_text for k in ("liquid", "overnight", "money market", "arbitrage cash")):
        return "cash"
    if any(k in hint_text for k in ("debt", "gilt", "bond", "corporate bond", "banking & psu", "short duration", "medium duration", "dynamic bond", "credit risk", "floater", "target maturity", "fixed deposit", "fd", "ppf", "epf", "ncd")):
        return "debt_bonds"
    if any(k in hint_text for k in ("crypto", "bitcoin", "btc", "eth", "vda")):
        return "crypto"
    return normalize_sleeve(raw_ac or "equity")


def _to_paise(val: Any) -> int:
    """Converts a numeric/Decimal value into exact integer paise (ROUND_HALF_UP)."""
    dec = quantize_currency(to_decimal(val))
    return int((dec * Decimal("100")).quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def _round_half_up(val: float, decimals: int) -> float:
    """Rounds float using symmetric ROUND_HALF_UP matching TS money/rounding parity."""
    places = Decimal("1") if decimals <= 0 else Decimal(10) ** (-decimals)
    res = float(Decimal(str(val)).quantize(places, rounding=ROUND_HALF_UP))
    return 0.0 if res == 0.0 else res


def _paise_to_str(paise: int) -> str:
    """Formats integer paise as a 2-decimal currency string."""
    sign = "-" if paise < 0 else ""
    abs_p = abs(paise)
    return f"{sign}{abs_p // 100}.{abs_p % 100:02d}"


def _distribute_integer_hamilton(total_units: int, weights: List[int]) -> List[int]:
    """
    Distributes `total_units` (e.g. integer paise or basis points) across non-negative
    integer weights using the Hamilton largest-remainder method so sums match exactly.
    """
    n = len(weights)
    if n == 0 or total_units <= 0:
        return [0] * n
    weight_sum = sum(weights)
    if weight_sum <= 0:
        return [0] * n

    floors: List[int] = []
    remainders: List[Tuple[int, int]] = []
    for idx, w in enumerate(weights):
        if w <= 0:
            floors.append(0)
            remainders.append((0, idx))
            continue
        num = total_units * w
        floors.append(num // weight_sum)
        remainders.append((num % weight_sum, idx))

    residual = total_units - sum(floors)
    if residual > 0:
        # Deterministic tie-breaking: largest remainder first, then highest weight, then lowest index
        remainders.sort(key=lambda pair: (-pair[0], -weights[pair[1]], pair[1]))
        for k in range(residual):
            floors[remainders[k][1]] += 1
    return floors


def _resolve_holding_value_paise(holding: Dict[str, Any]) -> int:
    """Resolves a holding's current market value in integer paise."""
    has_qty = holding.get("quantity") is not None or holding.get("units") is not None
    qty = to_decimal(
        holding.get("quantity") if holding.get("quantity") is not None else holding.get("units", 0)
    )
    if qty < Decimal("0"):
        raise InvalidFinancialDataError("Holding quantity cannot be negative")
    if has_qty and qty == Decimal("0"):
        return 0

    for key in ("current_value", "market_value", "value"):
        if holding.get(key) is not None:
            v = to_decimal(holding[key])
            if v < Decimal("0"):
                raise InvalidFinancialDataError(f"Holding {key} cannot be negative")
            if v > Decimal("0"):
                return _to_paise(v)

    cur_px = to_decimal(
        holding.get("current_price") if holding.get("current_price") is not None else holding.get("current_nav", 0)
    )
    avg_px = to_decimal(
        holding.get("avg_price")
        if holding.get("avg_price") is not None
        else holding.get("avg_buy_price", holding.get("avg_nav", 0))
    )
    unit_px = cur_px if cur_px > Decimal("0") else avg_px
    if qty > Decimal("0") and unit_px > Decimal("0"):
        return _to_paise(qty * unit_px)

    inv = to_decimal(holding.get("invested_amount", 0))
    if inv > Decimal("0"):
        return _to_paise(inv)
    return 0


def _compute_concentration_risk(holdings: List[Dict[str, Any]]) -> Tuple[Dict[str, Any], int, Dict[str, int]]:
    """
    Computes holding-level weights, HHI, Effective N, top-1/top-3 concentration,
    diversification grade, concentration warnings, and sleeve-level value totals in paise.
    """
    sleeve_paise: Dict[str, int] = {s: 0 for s in CANONICAL_SLEEVES}
    active_items: List[Dict[str, Any]] = []
    total_paise = 0

    for h in holdings:
        val_paise = _resolve_holding_value_paise(h)
        sleeve = _resolve_holding_sleeve(h)
        if val_paise <= 0:
            continue
        total_paise += val_paise
        sleeve_paise[sleeve] += val_paise
        active_items.append({
            "symbol": str(h.get("symbol") or h.get("scheme_name") or h.get("name") or "ASSET"),
            "asset_class": sleeve,
            "sector": str(h.get("sector") or h.get("industry") or "UNSPECIFIED").strip() or "UNSPECIFIED",
            "market_cap": str(h.get("market_cap") or h.get("cap_tier") or "UNSPECIFIED").strip() or "UNSPECIFIED",
            "value_paise": val_paise,
        })

    if total_paise <= 0 or not active_items:
        return (
            {
                "holding_weights": [],
                "hhi": 0.0,
                "effective_n": 0.0,
                "top_1_concentration_pct": 0.0,
                "top_3_concentration_pct": 0.0,
                "diversification_grade": "NO_HOLDINGS",
                "warnings": [],
                "warning_messages": [],
            },
            0,
            sleeve_paise,
        )

    active_items.sort(key=lambda item: (-item["value_paise"], item["symbol"]))
    total_dec = Decimal(total_paise)
    sum_sq_w = Decimal("0")
    holding_weights: List[Dict[str, Any]] = []
    warnings: List[Dict[str, Any]] = []

    for item in active_items:
        val_dec = Decimal(item["value_paise"])
        w_frac = val_dec / total_dec
        sum_sq_w += w_frac * w_frac
        weight_pct = float(safe_percentage(val_dec, total_dec))

        holding_weights.append({
            "symbol": item["symbol"],
            "asset_class": item["asset_class"],
            "current_value": _paise_to_str(item["value_paise"]),
            "weight_pct": weight_pct,
        })

        if weight_pct > 15.0:
            warnings.append({
                "code": "SINGLE_HOLDING_CONCENTRATION",
                "severity": "HIGH" if weight_pct > 25.0 else "MEDIUM",
                "symbol": item["symbol"],
                "weight_pct": weight_pct,
                "threshold_pct": 15.0,
                "message": (
                    f"{item['symbol']} accounts for {weight_pct:.2f}% of the portfolio, "
                    f"exceeding the 15.00% single-holding limit."
                ),
            })

    hhi = float(quantize_currency(sum_sq_w * Decimal("10000")))
    effective_n = float(quantize_currency(Decimal("1") / sum_sq_w)) if sum_sq_w > Decimal("0") else 0.0
    top_1_pct = float(quantize_currency((Decimal(active_items[0]["value_paise"]) / total_dec) * Decimal("100")))
    top_3_sum = sum(item["value_paise"] for item in active_items[:3])
    top_3_pct = float(quantize_currency((Decimal(top_3_sum) / total_dec) * Decimal("100")))

    if top_3_pct > 55.0:
        warnings.append({
            "code": "TOP_3_CONCENTRATION",
            "severity": "HIGH" if top_3_pct > 75.0 else "MEDIUM",
            "symbol": None,
            "weight_pct": top_3_pct,
            "threshold_pct": 55.0,
            "message": (
                f"Top {min(3, len(active_items))} holdings account for {top_3_pct:.2f}% of the portfolio, "
                f"exceeding the 55.00% top-3 concentration limit."
            ),
        })

    if hhi < 1500.0:
        grade = "DIVERSIFIED"
    elif hhi <= 2500.0:
        grade = "MODERATE"
    else:
        grade = "CONCENTRATED"

    return (
        {
            "holding_weights": holding_weights,
            "hhi": hhi,
            "effective_n": effective_n,
            "top_1_concentration_pct": top_1_pct,
            "top_3_concentration_pct": top_3_pct,
            "diversification_grade": grade,
            "warnings": warnings,
            "warning_messages": [w["message"] for w in warnings],
            "sector_concentration": _compute_sector_concentration(active_items, total_paise),
        },
        total_paise,
        sleeve_paise,
    )


def _compute_sector_concentration(active_items: List[Dict[str, Any]], total_paise: int) -> Dict[str, Any]:
    if total_paise <= 0 or not active_items:
        return {"sectors": [], "sector_hhi": 0.0, "unspecified_weight_pct": 0.0, "metadata_complete": False}
    sector_paise: Dict[str, int] = {}
    for item in active_items:
        sec = item.get("sector") or "UNSPECIFIED"
        sector_paise[sec] = sector_paise.get(sec, 0) + item["value_paise"]
    total_dec = Decimal(total_paise)
    sum_sq = Decimal("0")
    rows: List[Dict[str, Any]] = []
    for sec, val_p in sorted(sector_paise.items(), key=lambda kv: -kv[1]):
        w_frac = Decimal(val_p) / total_dec
        sum_sq += w_frac * w_frac
        rows.append({
            "sector": sec,
            "current_value": _paise_to_str(val_p),
            "weight_pct": float(safe_percentage(Decimal(val_p), total_dec)),
        })
    unspecified_pct = next((r["weight_pct"] for r in rows if r["sector"] == "UNSPECIFIED"), 0.0)
    return {
        "sectors": rows,
        "sector_hhi": float(quantize_currency(sum_sq * Decimal("10000"))),
        "unspecified_weight_pct": unspecified_pct,
        "metadata_complete": unspecified_pct == 0.0,
    }


def _compute_mutual_fund_overlap(holdings: List[Dict[str, Any]]) -> Dict[str, Any]:
    stop_words = {
        "direct", "regular", "growth", "idcw", "plan", "fund", "mutual",
        "scheme", "option", "dividend", "payout", "reinvestment", "etf", "india", "the", "and", "of",
    }
    mf_items: List[Dict[str, Any]] = []
    for h in holdings:
        raw_ac = str(h.get("asset_class") or h.get("type") or "").strip().lower()
        name = str(h.get("scheme_name") or h.get("name") or h.get("symbol") or "").strip()
        if not name:
            continue
        if "mutual" in raw_ac or raw_ac in ("mf", "equity_mf", "debt_mf", "hybrid_mf", "elss") or h.get("scheme_name"):
            val_p = _resolve_holding_value_paise(h)
            if val_p <= 0:
                continue
            tokens = {
                w for w in "".join(ch if ch.isalnum() else " " for ch in name.lower()).split()
                if len(w) >= 3 and w not in stop_words
            }
            mf_items.append({
                "name": name,
                "category": str(h.get("category") or h.get("fund_category") or "").strip(),
                "amc": str(h.get("amc_name") or h.get("fund_house") or "").strip(),
                "tokens": tokens,
                "value_paise": val_p,
            })
    pairs: List[Dict[str, Any]] = []
    for i in range(len(mf_items)):
        for j in range(i + 1, len(mf_items)):
            a, b = mf_items[i], mf_items[j]
            union_sz = len(a["tokens"] | b["tokens"]) or 1
            jaccard = len(a["tokens"] & b["tokens"]) / union_sz
            same_cat = bool(a["category"] and b["category"] and a["category"].lower() == b["category"].lower())
            same_amc = bool(a["amc"] and b["amc"] and a["amc"].lower() == b["amc"].lower())
            score = round(jaccard * 65 + (25 if same_cat else 0) + (10 if same_amc else 0))
            a_low, b_low = a["name"].lower(), b["name"].lower()
            if ("nifty 50" in a_low and "nifty 50" in b_low and "next 50" not in a_low and "next 50" not in b_low) or ("sensex" in a_low and "sensex" in b_low):
                score = max(score, 95)
            score = min(99, score)
            if score >= 45:
                pairs.append({
                    "scheme_a": a["name"],
                    "scheme_b": b["name"],
                    "overlap_score_pct": score,
                    "same_category": same_cat,
                    "same_amc": same_amc,
                })
    pairs.sort(key=lambda p: -p["overlap_score_pct"])
    return {
        "fund_count": len(mf_items),
        "redundant_pair_count": sum(1 for p in pairs if p["overlap_score_pct"] >= 70),
        "pairs": pairs[:12],
        "methodology": "SCHEME_METADATA_AND_STRATEGY_HEURISTIC",
        "requires_constituent_holdings_for_exact_overlap": True,
    }


def _resolve_target_allocation_bp(raw_targets: Optional[Dict[str, Any]]) -> Tuple[Dict[str, int], str, bool]:
    """
    Resolves target allocation into exact integer basis points summing to 10,000 (100.00%).
    Falls back to DEFAULT_TARGET_ALLOCATION_BP if omitted or all zeros.
    """
    if not raw_targets or not isinstance(raw_targets, dict):
        return dict(DEFAULT_TARGET_ALLOCATION_BP), "DEFAULT_BALANCED", False

    aggregated: Dict[str, Decimal] = {s: Decimal("0") for s in CANONICAL_SLEEVES}
    for k, v in raw_targets.items():
        if v is None:
            continue
        val = to_decimal(v)
        if val < Decimal("0"):
            raise InvalidFinancialDataError(f"Target allocation weight for '{k}' cannot be negative")
        sleeve = normalize_sleeve(k)
        aggregated[sleeve] += val

    total_raw = sum(aggregated.values(), Decimal("0"))
    if total_raw <= Decimal("0"):
        return dict(DEFAULT_TARGET_ALLOCATION_BP), "DEFAULT_BALANCED", False

    targets_normalized = abs(total_raw - Decimal("100")) > Decimal("0.01")
    # Scale raw weights cleanly to integer micro-units so Hamilton distribution yields exact 10,000 bp
    micro_weights = [
        int((aggregated[s] * Decimal("1000000")).quantize(Decimal("1"), rounding=ROUND_HALF_UP))
        for s in CANONICAL_SLEEVES
    ]
    bp_list = _distribute_integer_hamilton(10000, micro_weights)
    return {s: bp for s, bp in zip(CANONICAL_SLEEVES, bp_list)}, "USER_SUPPLIED", targets_normalized


def _compute_asset_allocation(
    portfolio_paise: int,
    sleeve_paise: Dict[str, int],
    raw_targets: Optional[Dict[str, Any]],
    monthly_surplus_paise: int,
) -> Dict[str, Any]:
    """
    Computes actual vs target sleeve weights, drift %, exact INR buy/sell legs,
    and tax-free inflow-only rebalancing plan for monthly_investment_surplus.
    """
    target_bp, target_source, targets_normalized = _resolve_target_allocation_bp(raw_targets)
    target_weights_list = [target_bp[s] for s in CANONICAL_SLEEVES]
    target_paise_list = _distribute_integer_hamilton(portfolio_paise, target_weights_list)
    target_paise_map = dict(zip(CANONICAL_SLEEVES, target_paise_list))

    sleeves_out: List[Dict[str, Any]] = []
    buy_legs: List[Dict[str, Any]] = []
    sell_legs: List[Dict[str, Any]] = []
    total_buy_paise = 0
    total_sell_paise = 0
    total_abs_drift = 0.0
    max_abs_drift = 0.0

    for sleeve in CANONICAL_SLEEVES:
        act_p = sleeve_paise[sleeve]
        tgt_p = target_paise_map[sleeve]
        tgt_pct = _round_half_up(target_bp[sleeve] / 100.0, 2)
        act_pct = float(safe_percentage(Decimal(act_p), Decimal(portfolio_paise))) if portfolio_paise > 0 else 0.0
        drift_pct = _round_half_up(act_pct - tgt_pct, 2)

        total_abs_drift = _round_half_up(total_abs_drift + abs(drift_pct), 2)
        max_abs_drift = max(max_abs_drift, abs(drift_pct))

        signed_reb = tgt_p - act_p
        if signed_reb > 0:
            action = "BUY"
            reb_abs = signed_reb
            total_buy_paise += reb_abs
        elif signed_reb < 0:
            action = "SELL"
            reb_abs = -signed_reb
            total_sell_paise += reb_abs
        else:
            action = "HOLD"
            reb_abs = 0

        tax_note = _SLEEVE_TAX_SELL_NOTES[sleeve] if action == "SELL" else None
        row = {
            "sleeve": sleeve,
            "actual_value": _paise_to_str(act_p),
            "actual_weight_pct": act_pct,
            "target_weight_pct": tgt_pct,
            "target_value": _paise_to_str(tgt_p),
            "drift_pct": drift_pct,
            "rebalance_action": action,
            "rebalance_amount": _paise_to_str(reb_abs),
            "signed_rebalance_inr": _paise_to_str(signed_reb),
            "tax_note": tax_note,
        }
        sleeves_out.append(row)
        if action == "BUY":
            buy_legs.append({
                "sleeve": sleeve,
                "amount": _paise_to_str(reb_abs),
                "drift_pct": drift_pct,
            })
        elif action == "SELL":
            sell_legs.append({
                "sleeve": sleeve,
                "amount": _paise_to_str(reb_abs),
                "drift_pct": drift_pct,
                "tax_note": tax_note,
            })

    # Inflow-only rebalancing plan
    if monthly_surplus_paise <= 0:
        inflow_plan: Dict[str, Any] = {
            "monthly_investment_surplus": "0.00",
            "applicable": False,
            "reason": "NO_MONTHLY_SURPLUS_PROVIDED",
            "post_inflow_portfolio_value": _paise_to_str(portfolio_paise),
            "allocations": [],
            "pre_inflow_total_drift_abs_pct": total_abs_drift,
            "post_inflow_total_drift_abs_pct": total_abs_drift,
            "drift_reduction_pct": 0.0,
            "tax_saved_note": "Provide a positive monthly_investment_surplus to compute a tax-free inflow-only rebalance plan.",
        }
    else:
        post_total_paise = portfolio_paise + monthly_surplus_paise
        # Exact unrounded shortfall in units of (paise * 10000) to avoid intermediate rounding bias
        gap_weights = [
            max(0, post_total_paise * target_bp[s] - sleeve_paise[s] * 10000)
            for s in CANONICAL_SLEEVES
        ]
        if sum(gap_weights) <= 0:
            gap_weights = list(target_weights_list)

        deploy_paise_list = _distribute_integer_hamilton(monthly_surplus_paise, gap_weights)
        allocations_out: List[Dict[str, Any]] = []
        post_total_abs_drift = 0.0

        for sleeve, deploy_p in zip(CANONICAL_SLEEVES, deploy_paise_list):
            act_p = sleeve_paise[sleeve]
            proj_p = act_p + deploy_p
            tgt_pct = _round_half_up(target_bp[sleeve] / 100.0, 2)
            cur_pct = float(safe_percentage(Decimal(act_p), Decimal(portfolio_paise))) if portfolio_paise > 0 else 0.0
            proj_pct = float(safe_percentage(Decimal(proj_p), Decimal(post_total_paise))) if post_total_paise > 0 else 0.0
            rem_drift = _round_half_up(proj_pct - tgt_pct, 2)
            post_total_abs_drift = _round_half_up(post_total_abs_drift + abs(rem_drift), 2)

            if deploy_p > 0:
                share_pct = float(safe_percentage(Decimal(deploy_p), Decimal(monthly_surplus_paise)))
                allocations_out.append({
                    "sleeve": sleeve,
                    "deploy_amount": _paise_to_str(deploy_p),
                    "share_of_surplus_pct": share_pct,
                    "current_weight_pct": cur_pct,
                    "projected_weight_pct": proj_pct,
                    "target_weight_pct": tgt_pct,
                    "remaining_drift_pct": rem_drift,
                })

        inflow_plan = {
            "monthly_investment_surplus": _paise_to_str(monthly_surplus_paise),
            "applicable": True,
            "reason": None,
            "post_inflow_portfolio_value": _paise_to_str(post_total_paise),
            "allocations": allocations_out,
            "pre_inflow_total_drift_abs_pct": total_abs_drift,
            "post_inflow_total_drift_abs_pct": post_total_abs_drift,
            "drift_reduction_pct": _round_half_up(total_abs_drift - post_total_abs_drift, 2),
            "tax_saved_note": "Zero sell orders executed; avoids triggering STCG/LTCG capital gains tax.",
        }

    return {
        "target_source": target_source,
        "targets_normalized": targets_normalized,
        "sleeves": sleeves_out,
        "total_drift_abs_pct": total_abs_drift,
        "max_abs_drift_pct": _round_half_up(max_abs_drift, 2),
        "buy_legs": buy_legs,
        "sell_legs": sell_legs,
        "rebalance_summary": {
            "total_buy_inr": _paise_to_str(total_buy_paise),
            "total_sell_inr": _paise_to_str(total_sell_paise),
            "net_cashflow_inr": _paise_to_str(total_buy_paise - total_sell_paise),
            "rebalance_required": total_buy_paise > 0 or total_sell_paise > 0,
        },
        "inflow_only_rebalance": inflow_plan,
    }


def _parse_float_strict(val: Any, field_name: str) -> float:
    """Parses numeric input to finite float, raising InvalidFinancialDataError on NaN/Inf."""
    if isinstance(val, bool) or val is None:
        raise InvalidFinancialDataError(f"{field_name} must be a valid finite number")
    try:
        f = float(to_decimal(val))
    except InvalidFinancialDataError:
        raise
    except Exception as exc:
        raise InvalidFinancialDataError(f"Invalid numeric value for {field_name}: {val}") from exc
    if not math.isfinite(f):
        raise InvalidFinancialDataError(f"{field_name} must be finite")
    return f


def _unavailable_metrics(reason: str, periods_per_year: int, risk_free_rate: float) -> Dict[str, Any]:
    return {
        "metrics_available": False,
        "reason": reason,
        "observation_count": 0,
        "periods_per_year": periods_per_year,
        "risk_free_rate": risk_free_rate,
        "annualized_return_pct": None,
        "annualized_volatility_pct": None,
        "sharpe_ratio": None,
        "sortino_ratio": None,
        "max_drawdown_pct": None,
        "max_drawdown_peak_index": None,
        "max_drawdown_trough_index": None,
        "max_drawdown_peak_date": None,
        "max_drawdown_trough_date": None,
        "calmar_ratio": None,
        "historical_var_95_pct": None,
        "cvar_95_pct": None,
    }


def _linear_percentile(sorted_vals: List[float], q: float) -> float:
    """Linear-interpolated empirical quantile matching numpy.percentile(..., method='linear')."""
    n = len(sorted_vals)
    if n == 1:
        return sorted_vals[0]
    pos = q * (n - 1)
    lo = int(math.floor(pos))
    hi = int(math.ceil(pos))
    if lo == hi:
        return sorted_vals[lo]
    frac = pos - lo
    return sorted_vals[lo] * (1.0 - frac) + sorted_vals[hi] * frac


def _compute_risk_adjusted_metrics(inputs: Dict[str, Any]) -> Dict[str, Any]:
    """
    Computes quantitative risk-adjusted metrics from `return_series` or `valuation_series`.
    Explicitly returns `metrics_available: False` with reason if absent or insufficient.
    """
    raw_freq = inputs.get("frequency")
    if inputs.get("periods_per_year") is not None:
        periods = int(to_decimal(inputs["periods_per_year"]))
    elif raw_freq is not None:
        periods = _FREQUENCY_TO_PERIODS.get(str(raw_freq).strip().lower(), DEFAULT_PERIODS_PER_YEAR)
    else:
        periods = DEFAULT_PERIODS_PER_YEAR

    if periods < 1:
        raise InvalidFinancialDataError("periods_per_year must be >= 1")

    rf = (
        _parse_float_strict(inputs["risk_free_rate"], "risk_free_rate")
        if inputs.get("risk_free_rate") is not None
        else DEFAULT_RISK_FREE_RATE
    )

    return_series_in = inputs.get("return_series")
    valuation_series_in = inputs.get("valuation_series")
    return_unit = str(inputs.get("return_unit") or "decimal").strip().lower()

    returns: List[float] = []
    wealth_curve: List[float] = []
    wealth_dates: List[Optional[str]] = []

    if isinstance(return_series_in, list) and len(return_series_in) >= 2:
        wealth_curve = [1.0]
        wealth_dates = [None]
        for idx, item in enumerate(return_series_in):
            if isinstance(item, dict):
                raw_r = item.get("return") if item.get("return") is not None else item.get("value")
                dt_str = str(item["date"]) if item.get("date") is not None else None
            else:
                raw_r = item
                dt_str = None
            r = _parse_float_strict(raw_r, f"return_series[{idx}]")
            if return_unit == "percent":
                r = r / 100.0
            if r <= -1.0:
                return _unavailable_metrics(
                    "INVALID_RETURN_SERIES: Return cannot be <= -100%.", periods, rf
                )
            returns.append(r)
            wealth_curve.append(wealth_curve[-1] * (1.0 + r))
            wealth_dates.append(dt_str)
    elif isinstance(valuation_series_in, list) and len(valuation_series_in) >= 2:
        vals: List[float] = []
        dates: List[Optional[str]] = []
        for idx, item in enumerate(valuation_series_in):
            if isinstance(item, dict):
                raw_v = item.get("value") if item.get("value") is not None else item.get("valuation")
                dt_str = str(item["date"]) if item.get("date") is not None else None
            else:
                raw_v = item
                dt_str = None
            v = _parse_float_strict(raw_v, f"valuation_series[{idx}]")
            if v <= 0.0:
                return _unavailable_metrics(
                    "INVALID_VALUATION_SERIES: Valuation series points must be strictly positive.",
                    periods,
                    rf,
                )
            vals.append(v)
            dates.append(dt_str)

        if len(vals) < 3:
            return _unavailable_metrics(
                "INSUFFICIENT_OBSERVATIONS: At least 3 valuation points (2 return periods) are required for volatility and risk-adjusted ratios.",
                periods,
                rf,
            )
        wealth_curve = vals
        wealth_dates = dates
        returns = [(vals[i] - vals[i - 1]) / vals[i - 1] for i in range(1, len(vals))]
    else:
        has_partial = (
            (isinstance(return_series_in, list) and len(return_series_in) > 0)
            or (isinstance(valuation_series_in, list) and len(valuation_series_in) > 0)
        )
        reason = (
            "INSUFFICIENT_OBSERVATIONS: At least 2 return observations are required."
            if has_partial
            else "NO_RETURN_OR_VALUATION_SERIES: Provide return_series or valuation_series with >= 2 return periods."
        )
        return _unavailable_metrics(reason, periods, rf)

    n = len(returns)
    if n < 2:
        return _unavailable_metrics(
            "INSUFFICIENT_OBSERVATIONS: At least 2 return observations are required.",
            periods,
            rf,
        )

    # 1. Compounded Annualized Return
    growth = 1.0
    for r in returns:
        growth *= 1.0 + r
    ann_return = math.pow(growth, periods / float(n)) - 1.0 if growth > 0.0 else -1.0

    # 2. Sample Annualized Volatility (ddof = 1)
    mean_r = sum(returns) / n
    var_r = sum((r - mean_r) ** 2 for r in returns) / (n - 1)
    ann_vol = math.sqrt(var_r) * math.sqrt(periods)

    # 3. Sharpe Ratio
    sharpe = ((ann_return - rf) / ann_vol) if ann_vol > 1e-12 else None

    # 4. Sortino Ratio (MAR = risk_free_rate / periods)
    mar_period = rf / periods
    downside_sq_sum = sum(min(0.0, r - mar_period) ** 2 for r in returns)
    downside_dev_ann = math.sqrt(downside_sq_sum / n) * math.sqrt(periods)
    sortino = ((ann_return - rf) / downside_dev_ann) if downside_dev_ann > 1e-12 else None

    # 5. Max Drawdown % + Peak-to-Trough indices & dates
    running_peak = wealth_curve[0]
    running_peak_idx = 0
    max_dd = 0.0
    best_peak_idx = 0
    best_trough_idx = 0

    for idx, val in enumerate(wealth_curve):
        if val > running_peak:
            running_peak = val
            running_peak_idx = idx
        dd = (running_peak - val) / running_peak if running_peak > 0.0 else 0.0
        if dd > max_dd:
            max_dd = dd
            best_peak_idx = running_peak_idx
            best_trough_idx = idx

    # 6. Calmar Ratio
    calmar = (ann_return / max_dd) if max_dd > 1e-12 else None

    # 7. Historical VaR (95%) & Conditional VaR / Expected Shortfall (CVaR 95%)
    sorted_r = sorted(returns)
    var_95 = _linear_percentile(sorted_r, 0.05)
    tail = [r for r in sorted_r if r <= var_95]
    if not tail:
        tail = [sorted_r[0]]
    cvar_95 = sum(tail) / len(tail)

    return {
        "metrics_available": True,
        "reason": None,
        "observation_count": n,
        "periods_per_year": periods,
        "risk_free_rate": rf,
        "annualized_return_pct": _round_half_up(ann_return * 100.0, 2),
        "annualized_volatility_pct": _round_half_up(ann_vol * 100.0, 2),
        "sharpe_ratio": _round_half_up(sharpe, 4) if sharpe is not None else None,
        "sortino_ratio": _round_half_up(sortino, 4) if sortino is not None else None,
        "max_drawdown_pct": _round_half_up(max_dd * 100.0, 2),
        "max_drawdown_peak_index": best_peak_idx,
        "max_drawdown_trough_index": best_trough_idx,
        "max_drawdown_peak_date": wealth_dates[best_peak_idx] if best_peak_idx < len(wealth_dates) else None,
        "max_drawdown_trough_date": wealth_dates[best_trough_idx] if best_trough_idx < len(wealth_dates) else None,
        "calmar_ratio": _round_half_up(calmar, 4) if calmar is not None else None,
        "historical_var_95_pct": _round_half_up(var_95 * 100.0, 2),
        "cvar_95_pct": _round_half_up(cvar_95 * 100.0, 2),
    }


class RiskAllocationEngine(BaseCalculator):
    """
    Evaluates portfolio concentration risk, asset allocation drift & tax-aware
    inflow-only rebalancing, and quantitative risk-adjusted return metrics.
    """

    CALCULATION_TYPE = "RISK_ALLOCATION"
    ENGINE_VERSION = "1.0.0"

    def calculate(self, inputs: Dict[str, Any], context: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        holdings: List[Dict[str, Any]] = inputs.get("holdings") or []
        currency: str = validate_currency_code(inputs.get("currency") or DEFAULT_CURRENCY)
        raw_targets = inputs.get("target_allocation") or inputs.get("target_weights")
        raw_surplus = (
            inputs.get("monthly_investment_surplus")
            if inputs.get("monthly_investment_surplus") is not None
            else inputs.get("monthly_surplus", 0)
        )
        surplus_dec = to_decimal(raw_surplus)
        if surplus_dec < Decimal("0"):
            raise InvalidFinancialDataError("monthly_investment_surplus cannot be negative")
        monthly_surplus_paise = _to_paise(surplus_dec)

        concentration_risk, portfolio_paise, sleeve_paise = _compute_concentration_risk(holdings)
        asset_allocation = _compute_asset_allocation(
            portfolio_paise=portfolio_paise,
            sleeve_paise=sleeve_paise,
            raw_targets=raw_targets,
            monthly_surplus_paise=monthly_surplus_paise,
        )
        risk_adjusted_metrics = _compute_risk_adjusted_metrics(inputs)
        mf_overlap = _compute_mutual_fund_overlap(holdings)
        ann_ret = risk_adjusted_metrics.get("annualized_return_pct")
        benchmark_comparison = {
            "available": ann_ret is not None,
            "portfolio_annualized_return_pct": ann_ret,
            "reference_benchmarks": [
                {
                    "id": "NIFTY_50_TRI",
                    "name": "Nifty 50 TRI (Long-term Reference)",
                    "annual_cagr_pct": 12.5,
                    "excess_return_pct": _round_half_up(ann_ret - 12.5, 2) if ann_ret is not None else None,
                },
                {
                    "id": "CRISIL_GILT",
                    "name": "CRISIL 10Y Gilt Index Reference",
                    "annual_cagr_pct": 7.2,
                    "excess_return_pct": _round_half_up(ann_ret - 7.2, 2) if ann_ret is not None else None,
                },
            ],
            "source_disclosure": "STATIC_LONG_TERM_REFERENCE_BENCHMARKS_NOT_LIVE_TRI_FEED",
        }

        return {
            "currency": currency,
            "portfolio_value": _paise_to_str(portfolio_paise),
            "holdings_count": len(holdings),
            "active_holdings_count": len(concentration_risk["holding_weights"]),
            "concentration_risk": concentration_risk,
            "asset_allocation": asset_allocation,
            "risk_adjusted_metrics": risk_adjusted_metrics,
            "mutual_fund_overlap": mf_overlap,
            "benchmark_comparison": benchmark_comparison,
        }

    def summarize_result(self, result: Any) -> Dict[str, Any]:
        if isinstance(result, dict):
            conc = result.get("concentration_risk") or {}
            metrics = result.get("risk_adjusted_metrics") or {}
            return {
                "portfolio_value": str(result.get("portfolio_value", "0.00")),
                "hhi": str(conc.get("hhi", 0.0)),
                "diversification_grade": str(conc.get("diversification_grade", "UNKNOWN")),
                "metrics_available": str(metrics.get("metrics_available", False)),
            }
        return {}
