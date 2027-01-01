"""
Financial Calculation Engine - Advanced Cashflow Forecasting & Anomaly Detection
Provides:
1. `calculate_advanced_runway`: Mean, Median, EWMA (alpha=0.40), Holt Damped-Trend Double
   Exponential Smoothing (`holt_projected_burn`), burn volatility, linear trend slope,
   500-path Net-Cashflow Stochastic Monte Carlo (modeling both expense shocks and income
   volatility + Cashflow-at-Risk 95%), and Safe Daily Discretionary Spend.
2. `detect_advanced_anomalies`: Backward-compatible superset of `detect_anomalies_logic`
   adding per-merchant robust MAD/IQR baselines (`merchant_spike`), category-stratified
   baselines (`category_spike`), 48-hour velocity burst / split-transaction detection
   (`velocity_burst`), and subscription price creep detection (`price_creep`).
"""

from __future__ import annotations

import math
import random
import re
from collections import defaultdict
from datetime import date, datetime, timedelta
from typing import Any, Dict, List, Optional, Sequence, Tuple

try:
    import numpy as np
    _NUMPY_AVAILABLE = True
except ImportError:
    _NUMPY_AVAILABLE = False

from ..core.exceptions import InvalidFinancialDataError
from ..core.validators import parse_iso_date


_MERCHANT_BOILERPLATE_RE = re.compile(
    r"\b(?:upi|imps|neft|rtgs|nach|ach|ecs|pos|ecom|dr|cr|wdl|tfr|dep|p2m|p2p)\b",
    re.IGNORECASE,
)
_LONG_DIGITS_RE = re.compile(r"\d{3,}")
_NON_ALNUM_RE = re.compile(r"[^a-z0-9\s]+")


def _get_field(item: Any, name: str, default: Any = "") -> Any:
    if isinstance(item, dict):
        return item.get(name, default)
    return getattr(item, name, default)


def _compute_stats_baseline(vals: Sequence[float]) -> Dict[str, float]:
    n = len(vals)
    if _NUMPY_AVAILABLE:
        arr = np.array(vals, dtype=np.float64)
        mean = float(np.mean(arr))
        std = float(np.std(arr))
        median = float(np.median(arr))
        mad = float(np.median(np.abs(arr - median)))
        q1 = float(np.percentile(arr, 25))
        q3 = float(np.percentile(arr, 75))
    else:
        mean = sum(vals) / n
        std = math.sqrt(sum((x - mean) ** 2 for x in vals) / n)
        s = sorted(vals)
        mid = n // 2
        median = (s[mid - 1] + s[mid]) / 2.0 if n % 2 == 0 else s[mid]
        devs = sorted(abs(x - median) for x in vals)
        mad = (devs[mid - 1] + devs[mid]) / 2.0 if n % 2 == 0 else devs[mid]
        q1 = s[n // 4]
        q3 = s[(3 * n) // 4]
    return {
        "mean": mean,
        "std": std,
        "median": median,
        "mad": mad,
        "q1": q1,
        "q3": q3,
        "iqr": max(0.0, q3 - q1),
    }


def _median(vals: Sequence[float]) -> float:
    s = sorted(vals)
    n = len(s)
    mid = n // 2
    if n % 2 == 0:
        return (s[mid - 1] + s[mid]) / 2.0
    return s[mid]


def _normalize_merchant(raw_title: str) -> Tuple[str, str]:
    raw = str(raw_title or "").strip()
    low = raw.lower()
    low = _LONG_DIGITS_RE.sub(" ", low)
    low = _MERCHANT_BOILERPLATE_RE.sub(" ", low)
    low = _NON_ALNUM_RE.sub(" ", low)
    norm = " ".join(low.split())
    display = " ".join(raw.split())[:60] or norm.title()
    return norm, display


def _parse_tx_datetime(tx: Any) -> Optional[datetime]:
    raw = _get_field(tx, "date", _get_field(tx, "expense_date", _get_field(tx, "transaction_date", "")))
    if isinstance(raw, datetime):
        return raw.replace(tzinfo=None)
    if isinstance(raw, date):
        return datetime(raw.year, raw.month, raw.day)
    raw_str = str(raw or "").strip()
    if not raw_str:
        return None
    if "T" in raw_str:
        try:
            iso = raw_str.replace("Z", "+00:00") if raw_str.endswith("Z") else raw_str
            dt = datetime.fromisoformat(iso)
            return dt.replace(tzinfo=None)
        except ValueError:
            pass
    parsed_d = parse_iso_date(raw_str)
    if parsed_d is None:
        return None
    return datetime(parsed_d.year, parsed_d.month, parsed_d.day)


def _compute_holt_damped_burn(
    expenses: Sequence[float],
    ewma_burn: float,
    alpha: float = 0.45,
    beta: float = 0.25,
    phi: float = 0.85,
) -> float:
    """
    Holt Damped-Trend Double Exponential Smoothing next-month burn projection.
    """
    if len(expenses) < 2:
        return max(0.0, round(ewma_burn, 2))
    level = expenses[0]
    trend = expenses[1] - expenses[0]
    for val in expenses[1:]:
        prev_level = level
        level = alpha * val + (1.0 - alpha) * (level + phi * trend)
        trend = beta * (level - prev_level) + (1.0 - beta) * phi * trend
    return max(0.0, round(level + phi * trend, 2))


def _run_net_cashflow_monte_carlo(
    liquid_cash: float,
    sim_center: float,
    exp_std: float,
    avg_income: Optional[float],
    income_std: float,
    recurring_monthly_commitments: Optional[float],
    random_seed: Optional[int],
) -> Dict[str, Any]:
    """
    500-path stochastic Monte Carlo simulation modeling both expense shocks and
    income volatility (when monthly_income is supplied), plus 95% monthly Cashflow-at-Risk.
    """
    n_sims = 500
    max_horizon = 120
    floor_burn = max(1.0, float(recurring_monthly_commitments or 0.0) * 0.85)

    if _NUMPY_AVAILABLE:
        rng = np.random.default_rng(random_seed)
        if exp_std > 0:
            sim_burns = rng.normal(loc=sim_center, scale=max(exp_std, 1.0), size=(n_sims, max_horizon))
        else:
            sim_burns = np.full((n_sims, max_horizon), sim_center, dtype=np.float64)
        sim_burns = np.clip(sim_burns, a_min=floor_burn, a_max=None)

        if avg_income is not None:
            if income_std > 0:
                sim_incomes = rng.normal(loc=avg_income, scale=income_std, size=(n_sims, max_horizon))
            else:
                sim_incomes = np.full((n_sims, max_horizon), avg_income, dtype=np.float64)
            sim_incomes = np.clip(sim_incomes, a_min=0.0, a_max=None)
            net_outflows = sim_burns - sim_incomes
        else:
            net_outflows = sim_burns

        cumulative_outflow = np.cumsum(net_outflows, axis=1)
        exceeds = cumulative_outflow >= liquid_cash
        exhaustion_months = np.where(exceeds.any(axis=1), np.argmax(exceeds, axis=1) + 1, max_horizon)

        p10 = float(np.percentile(exhaustion_months, 10))
        p50 = float(np.percentile(exhaustion_months, 50))
        p90 = float(np.percentile(exhaustion_months, 90))
        prob_6m = float(np.mean(exhaustion_months <= 6))
        prob_12m = float(np.mean(exhaustion_months <= 12))
        cfar_95 = float(np.percentile(net_outflows, 95))
    else:
        py_rng = random.Random(random_seed)
        exhaustion_list: List[int] = []
        all_outflows: List[float] = []
        for _ in range(n_sims):
            cum = 0.0
            exhausted_at = max_horizon
            for m in range(1, max_horizon + 1):
                b = py_rng.gauss(sim_center, max(exp_std, 1.0)) if exp_std > 0 else sim_center
                b = max(floor_burn, b)
                if avg_income is not None:
                    inc = py_rng.gauss(avg_income, income_std) if income_std > 0 else avg_income
                    inc = max(0.0, inc)
                    out = b - inc
                else:
                    out = b
                all_outflows.append(out)
                cum += out
                if exhausted_at == max_horizon and cum >= liquid_cash:
                    exhausted_at = m
            exhaustion_list.append(exhausted_at)

        exhaustion_list.sort()
        all_outflows.sort()
        p10 = float(exhaustion_list[int(0.10 * (n_sims - 1))])
        p50 = float(exhaustion_list[int(0.50 * (n_sims - 1))])
        p90 = float(exhaustion_list[int(0.90 * (n_sims - 1))])
        prob_6m = sum(1 for x in exhaustion_list if x <= 6) / n_sims
        prob_12m = sum(1 for x in exhaustion_list if x <= 12) / n_sims
        cfar_95 = float(all_outflows[int(0.95 * (len(all_outflows) - 1))])

    return {
        "p10_conservative_months": round(p10, 1),
        "p50_median_months": round(p50, 1),
        "p90_optimistic_months": round(p90, 1),
        "probability_depleted_6m": round(prob_6m, 3),
        "probability_depleted_12m": round(prob_12m, 3),
        "cashflow_at_risk_95_monthly": round(cfar_95, 2),
        "models_income_volatility": bool(avg_income is not None and income_std > 0),
    }


def calculate_advanced_runway(
    liquid_cash: float,
    monthly_expenses: Sequence[float],
    random_seed: Optional[int] = None,
    monthly_income: Optional[Sequence[float]] = None,
    recurring_monthly_commitments: Optional[float] = None,
) -> Dict[str, Any]:
    """
    Computes advanced cashflow runway, EWMA, Holt Damped-Trend projection,
    Net-Cashflow Stochastic Monte Carlo (500 paths), Cashflow-at-Risk 95%,
    and Safe Daily Discretionary Spend.
    """
    try:
        cash_val = float(liquid_cash)
    except (TypeError, ValueError) as exc:
        raise InvalidFinancialDataError("liquid_cash must be a valid finite number.") from exc
    if not math.isfinite(cash_val) or cash_val < 0:
        raise InvalidFinancialDataError("liquid_cash must be finite and non-negative.")

    if not monthly_expenses:
        raise InvalidFinancialDataError("At least one monthly expense figure is required.")

    valid_expenses: List[float] = []
    for x in monthly_expenses:
        try:
            fx = float(x)
        except (TypeError, ValueError):
            continue
        if math.isfinite(fx) and fx >= 0:
            valid_expenses.append(fx)

    if not valid_expenses:
        raise InvalidFinancialDataError("Valid non-negative monthly expenses required.")

    valid_income: List[float] = []
    for x in (monthly_income or []):
        try:
            fx = float(x)
        except (TypeError, ValueError):
            continue
        if math.isfinite(fx) and fx >= 0:
            valid_income.append(fx)

    rec_commitments: Optional[float] = None
    if recurring_monthly_commitments is not None:
        try:
            rc = float(recurring_monthly_commitments)
        except (TypeError, ValueError) as exc:
            raise InvalidFinancialDataError("recurring_monthly_commitments must be numeric.") from exc
        if not math.isfinite(rc) or rc < 0:
            raise InvalidFinancialDataError("recurring_monthly_commitments must be finite and non-negative.")
        rec_commitments = rc

    # EWMA (alpha=0.40)
    alpha = 0.40
    ewma_burn = valid_expenses[0]
    for val in valid_expenses[1:]:
        ewma_burn = alpha * val + (1.0 - alpha) * ewma_burn

    holt_projected_burn = _compute_holt_damped_burn(valid_expenses, ewma_burn)

    n_exp = len(valid_expenses)
    burn_rate = sum(valid_expenses) / n_exp
    median_burn = _median(valid_expenses)
    std_dev = math.sqrt(sum((x - burn_rate) ** 2 for x in valid_expenses) / n_exp) if n_exp > 1 else 0.0

    trend_slope = 0.0
    trend = "stable"
    if n_exp >= 3 and burn_rate > 0:
        mean_x = (n_exp - 1) / 2.0
        num = sum((i - mean_x) * (valid_expenses[i] - burn_rate) for i in range(n_exp))
        den = sum((i - mean_x) ** 2 for i in range(n_exp))
        slope = (num / den) if den > 0 else 0.0
        trend_slope = round(slope, 2)
        if slope > 0.05 * burn_rate:
            trend = "increasing_burn"
        elif slope < -0.05 * burn_rate:
            trend = "decreasing_burn"
    elif n_exp == 2:
        if valid_expenses[-1] > valid_expenses[-2] * 1.15:
            trend = "increasing_burn"
        elif valid_expenses[-1] < valid_expenses[-2] * 0.85:
            trend = "decreasing_burn"

    avg_income = (sum(valid_income) / len(valid_income)) if valid_income else None
    income_std = (
        math.sqrt(sum((x - avg_income) ** 2 for x in valid_income) / len(valid_income))
        if avg_income is not None and len(valid_income) > 1
        else 0.0
    )

    effective_burn = ewma_burn if n_exp >= 3 else burn_rate
    net_burn = round(effective_burn - avg_income, 2) if avg_income is not None else None
    committed_ratio = (
        round(min(1.0, rec_commitments / max(burn_rate, 1.0)), 3)
        if rec_commitments is not None and burn_rate > 0
        else None
    )

    safe_daily_discretionary = (
        round(max(0.0, (avg_income - (rec_commitments or 0.0)) / 30.0), 2)
        if avg_income is not None
        else None
    )

    if burn_rate <= 0:
        return {
            "average_monthly_burn": 0.0,
            "median_monthly_burn": 0.0,
            "ewma_monthly_burn": 0.0,
            "holt_projected_burn": 0.0,
            "burn_volatility_std": 0.0,
            "income_volatility_std": round(income_std, 2) if avg_income is not None else None,
            "net_monthly_burn": net_burn,
            "committed_burn_ratio": committed_ratio,
            "safe_daily_discretionary_spend": safe_daily_discretionary,
            "runway_months": 999.0,
            "status": "infinite",
            "burn_trend": "stable",
            "trend_slope": 0.0,
            "forecast_insight": "Zero average burn detected; liquid runway is unconstrained.",
            "monte_carlo": None,
        }

    monte_carlo_res: Optional[Dict[str, Any]] = None
    if n_exp >= 2 and (std_dev > 0 or income_std > 0):
        sim_center = 0.5 * burn_rate + 0.5 * ewma_burn if n_exp >= 3 else burn_rate
        monte_carlo_res = _run_net_cashflow_monte_carlo(
            liquid_cash=cash_val,
            sim_center=sim_center,
            exp_std=std_dev,
            avg_income=avg_income,
            income_std=income_std,
            recurring_monthly_commitments=rec_commitments,
            random_seed=random_seed,
        )

    runway = round(cash_val / burn_rate, 1)
    if runway < 3.0:
        status = "critical"
    elif runway < 6.0:
        status = "caution"
    else:
        status = "healthy"

    if net_burn is not None and net_burn <= 0:
        insight = f"Cashflow-positive by ₹{abs(net_burn):,.0f}/mo; liquid buffer ({runway:.1f}m gross) is compounding."
    elif trend == "increasing_burn":
        insight = f"Recent burn (EWMA ₹{ewma_burn:,.0f}/mo, Holt ₹{holt_projected_burn:,.0f}/mo) is trending upward; target 6+ months liquid buffer."
    elif committed_ratio is not None and committed_ratio >= 0.6:
        insight = f"{committed_ratio * 100:.0f}% of burn is fixed recurring commitments; discretionary flexibility is low."
    else:
        insight = f"Liquid buffer covers ~{runway:.1f} months at ₹{burn_rate:,.0f}/mo average burn."

    return {
        "average_monthly_burn": round(burn_rate, 2),
        "median_monthly_burn": round(median_burn, 2),
        "ewma_monthly_burn": round(ewma_burn, 2),
        "holt_projected_burn": holt_projected_burn,
        "burn_volatility_std": round(std_dev, 2),
        "income_volatility_std": round(income_std, 2) if avg_income is not None else None,
        "net_monthly_burn": net_burn,
        "committed_burn_ratio": committed_ratio,
        "safe_daily_discretionary_spend": safe_daily_discretionary,
        "runway_months": runway,
        "status": status,
        "burn_trend": trend,
        "trend_slope": trend_slope,
        "forecast_insight": insight,
        "monte_carlo": monte_carlo_res,
    }


_GENERIC_MERCHANT_KEYS = frozenset({
    "bank debit",
    "bank credit",
    "unknown",
    "unknown merchant",
    "other expense",
    "other inflow",
    "card purchase",
    "upi payment",
    "cash withdrawal",
    "atm withdrawal",
    "atm cash withdrawal",
    "transfer",
})


def detect_advanced_anomalies(transactions: List[Any]) -> Dict[str, Any]:
    """
    Advanced anomaly detection preserving all fields of `detect_anomalies_logic`
    while adding:
    - Per-Merchant Robust MAD/IQR Baseline (`merchant_spike`, >=4 merchant txns)
    - Category-Stratified Robust Baseline (`category_spike`, >=4 category txns)
    - 48-hour Velocity Burst / Split-Transaction Detection (`velocity_burst`)
    - Subscription / Periodic Price Creep Detection (`price_creep`, >12% jump)
    """
    if not transactions or len(transactions) < 4:
        return {
            "total_analyzed": len(transactions) if transactions else 0,
            "anomalies_found": 0,
            "threshold_z_score": 2.5,
            "detection_mode": "insufficient_samples",
            "items": [],
        }

    valid_items: List[Any] = []
    amounts_list: List[float] = []
    for tx in transactions:
        try:
            amt = float(_get_field(tx, "amount", 0))
            if amt > 0 and math.isfinite(amt):
                amounts_list.append(amt)
                valid_items.append(tx)
        except (ValueError, TypeError):
            continue

    if len(amounts_list) < 4:
        return {
            "total_analyzed": len(transactions),
            "anomalies_found": 0,
            "threshold_z_score": 2.5,
            "detection_mode": "insufficient_samples",
            "items": [],
        }

    threshold = 2.5
    global_stats = _compute_stats_baseline(amounts_list)

    cat_groups: Dict[str, List[float]] = defaultdict(list)
    merchant_groups: Dict[str, Dict[str, Any]] = {}
    parsed_dts: List[Optional[datetime]] = [_parse_tx_datetime(tx) for tx in valid_items]
    norm_merchs: List[Tuple[str, str]] = []

    for i, tx in enumerate(valid_items):
        raw_cat = str(_get_field(tx, "category", "") or "").strip()
        norm_cat = raw_cat.lower()
        if norm_cat and norm_cat not in ("other", "uncategorized", "unknown"):
            cat_groups[norm_cat].append(amounts_list[i])

        raw_title = str(_get_field(tx, "title", "") or _get_field(tx, "merchant_name", "") or "").strip()
        m_key, m_disp = _normalize_merchant(raw_title)
        norm_merchs.append((m_key, m_disp))
        if len(m_key) >= 3 and m_key not in _GENERIC_MERCHANT_KEYS and raw_title.lower() not in _GENERIC_MERCHANT_KEYS:
            grp = merchant_groups.setdefault(m_key, {"display": m_disp, "vals": [], "entries": []})
            grp["vals"].append(amounts_list[i])
            grp["entries"].append((i, amounts_list[i], parsed_dts[i], bool(_get_field(tx, "is_recurring", False))))

    cat_baselines: Dict[str, Dict[str, float]] = {
        c: _compute_stats_baseline(vals)
        for c, vals in cat_groups.items()
        if len(vals) >= 4
    }

    merchant_baselines: Dict[str, Dict[str, Any]] = {
        m_key: {"display": info["display"], "stats": _compute_stats_baseline(info["vals"])}
        for m_key, info in merchant_groups.items()
        if len(info["vals"]) >= 4
    }

    # Same-day duplicate non-recurring charges
    seen_dup_keys: Dict[Tuple[str, float, str], int] = {}
    dup_indices: set[int] = set()
    for i, tx in enumerate(valid_items):
        title_norm = " ".join(str(_get_field(tx, "title", "") or "").lower().split())
        date_val = str(_get_field(tx, "date", _get_field(tx, "expense_date", "")) or "")[:10]
        is_rec = bool(_get_field(tx, "is_recurring", False))
        amt = round(amounts_list[i], 2)
        if (
            not is_rec
            and title_norm
            and len(title_norm) >= 3
            and title_norm not in _GENERIC_MERCHANT_KEYS
            and date_val
            and amt >= 50.0
        ):
            key = (title_norm, amt, date_val)
            if key in seen_dup_keys:
                dup_indices.add(i)
            else:
                seen_dup_keys[key] = i

    # Velocity burst (48h window, >=3 txns to same merchant totaling > 2x median)
    velocity_burst_info: Dict[int, Dict[str, Any]] = {}
    # Price creep (recurring/periodic merchant latest amount >12% over prior median)
    price_creep_info: Dict[int, Dict[str, Any]] = {}

    for m_key, info in merchant_groups.items():
        dated_entries = [(idx, amt, dt, is_rec) for idx, amt, dt, is_rec in info["entries"] if dt is not None]
        if len(dated_entries) < 3:
            continue
        dated_entries.sort(key=lambda e: e[2])
        m_median = _median([e[1] for e in dated_entries])

        # Velocity burst sliding 48-hour window
        if m_median > 0:
            left = 0
            for right in range(len(dated_entries)):
                while dated_entries[right][2] - dated_entries[left][2] > timedelta(hours=48):
                    left += 1
                window = dated_entries[left : right + 1]
                if len(window) >= 3:
                    win_total = sum(e[1] for e in window)
                    if win_total >= 500.0 and win_total > 2.0 * m_median:
                        for idx_w, amt_w, _, _ in window:
                            if amt_w < 50.0:
                                continue
                            velocity_burst_info[idx_w] = {
                                "count": len(window),
                                "total": round(win_total, 2),
                                "median": round(m_median, 2),
                                "display": info["display"],
                            }

        # Subscription / periodic price creep (>12% jump over prior median)
        any_recurring = any(e[3] for e in dated_entries)
        gaps_days = [
            (dated_entries[k][2] - dated_entries[k - 1][2]).total_seconds() / 86400.0
            for k in range(1, len(dated_entries))
        ]
        is_periodic = False
        if gaps_days:
            med_gap = _median(gaps_days)
            if med_gap >= 5.0:
                within_tol = sum(1 for g in gaps_days if abs(g - med_gap) <= max(5.0, 0.25 * med_gap))
                if within_tol / len(gaps_days) >= 0.6:
                    is_periodic = True

        if any_recurring or is_periodic:
            prior_amts = [e[1] for e in dated_entries[:-1]]
            prior_median = _median(prior_amts)
            latest_idx, latest_amt, _, _ = dated_entries[-1]
            if prior_median > 0 and latest_amt > prior_median * 1.12:
                pct_jump = round(((latest_amt - prior_median) / prior_median) * 100.0, 1)
                price_creep_info[latest_idx] = {
                    "prior_median": round(prior_median, 2),
                    "pct_jump": pct_jump,
                    "display": info["display"],
                }

    results: List[Dict[str, Any]] = []
    for i, tx in enumerate(valid_items):
        amt = amounts_list[i]
        raw_cat = str(_get_field(tx, "category", "") or "").strip()
        norm_cat = raw_cat.lower()
        m_key, m_disp = norm_merchs[i]

        used_cat_baseline = norm_cat in cat_baselines
        base = cat_baselines[norm_cat] if used_cat_baseline else global_stats

        z_score = round((amt - base["mean"]) / base["std"], 2) if base["std"] > 0 else 0.0
        mod_z = round((0.6745 * abs(amt - base["median"])) / base["mad"], 2) if base["mad"] > 0 else 0.0
        iqr_fence = base["q3"] + 1.5 * base["iqr"] if base["iqr"] > 0 else float("inf")

        is_cat_or_global_spike = bool(
            z_score >= threshold
            or mod_z >= 3.5
            or (base["iqr"] > 0 and amt > iqr_fence and amt > base["median"] * 2.0)
        )

        is_merchant_spike = False
        merchant_mod_z = 0.0
        m_base = merchant_baselines.get(m_key)
        if m_base and m_base["stats"]["median"] > 0:
            ms = m_base["stats"]
            merchant_mod_z = round((0.6745 * abs(amt - ms["median"])) / ms["mad"], 2) if ms["mad"] > 0 else 0.0
            m_iqr_fence = ms["q3"] + 1.5 * ms["iqr"] if ms["iqr"] > 0 else float("inf")
            if (amt >= ms["median"] * 2.5 and (ms["mad"] == 0 or merchant_mod_z >= 3.0)) or (
                ms["iqr"] > 0 and amt > m_iqr_fence and amt >= ms["median"] * 2.5
            ):
                is_merchant_spike = True

        is_dup = i in dup_indices
        vb = velocity_burst_info.get(i)
        pc = price_creep_info.get(i)

        if not (is_cat_or_global_spike or is_merchant_spike or is_dup or vb or pc):
            continue

        date_val = str(_get_field(tx, "date", _get_field(tx, "expense_date", "")))
        baseline_median = round(base["median"], 2)

        if is_dup and not (is_cat_or_global_spike or is_merchant_spike):
            anomaly_type = "duplicate_charge"
            reason = f"Possible duplicate charge: identical ₹{amt:,.0f} transaction on {date_val[:10]}"
            score = 0.82
        elif is_merchant_spike and not is_cat_or_global_spike and m_base:
            anomaly_type = "merchant_spike"
            ms = m_base["stats"]
            ratio = round(amt / max(ms["median"], 1.0), 1)
            reason = f"{ratio}x higher than your usual {m_base['display']} spend (median ₹{ms['median']:,.0f})"
            score = round(min(0.97, max(0.68, merchant_mod_z / 6.0)), 2)
            baseline_median = round(ms["median"], 2)
        elif pc and not (is_cat_or_global_spike or is_merchant_spike):
            anomaly_type = "price_creep"
            reason = (
                f"Recurring {pc['display']} charge jumped +{pc['pct_jump']:.1f}% "
                f"(₹{amt:,.0f} vs prior median ₹{pc['prior_median']:,.0f})"
            )
            score = round(min(0.90, max(0.65, 0.55 + pc["pct_jump"] / 100.0)), 2)
            baseline_median = pc["prior_median"]
        elif vb and not (is_cat_or_global_spike or is_merchant_spike):
            anomaly_type = "velocity_burst"
            reason = (
                f"Velocity burst: {vb['count']} {vb['display']} transactions within 48h "
                f"totaling ₹{vb['total']:,.0f} (>2x median ₹{vb['median']:,.0f})"
            )
            score = 0.78
            baseline_median = vb["median"]
        elif used_cat_baseline:
            anomaly_type = "category_spike"
            ratio = round(amt / max(base["median"], 1.0), 1)
            reason = f"{ratio}x higher than typical {raw_cat} spend (median ₹{base['median']:,.0f})"
            score = round(min(0.99, max(0.55, max(z_score / 4.0, mod_z / 6.0))), 2)
        else:
            anomaly_type = "global_spike"
            ratio = round(amt / max(base["median"], 1.0), 1)
            reason = f"{ratio}x higher than overall median spend (₹{base['median']:,.0f})"
            score = round(min(0.99, max(0.55, max(z_score / 4.0, mod_z / 6.0))), 2)

        results.append({
            "id": str(_get_field(tx, "id", "")),
            "title": str(_get_field(tx, "title", "")),
            "category": raw_cat or None,
            "amount": amt,
            "date": date_val,
            "z_score": z_score,
            "modified_z_score": mod_z,
            "is_anomaly": True,
            "anomaly_type": anomaly_type,
            "anomaly_score": score,
            "baseline_median": baseline_median,
            "anomaly_reason": reason,
        })

    results.sort(key=lambda r: (r["anomaly_score"], r["amount"]), reverse=True)

    return {
        "total_analyzed": len(transactions),
        "anomalies_found": len(results),
        "mean_amount": round(global_stats["mean"], 2),
        "std_deviation": round(global_stats["std"], 2),
        "threshold_z_score": threshold,
        "detection_mode": "category_stratified_mad" if cat_baselines else "global_mad",
        "items": results,
    }
