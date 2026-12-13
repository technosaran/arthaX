"""
Financial Calculation Engine - Goal Planning Engine
Category-aware inflation-adjusted corpus, exact fixed & step-up SIP solver,
stochastic GBM Monte Carlo feasibility simulation, glide-path asset allocation,
and multi-goal priority & urgency monthly surplus allocator.
"""

from decimal import Decimal, ROUND_HALF_UP, ROUND_CEILING
import math
import random
from typing import Any, Dict, List, Optional, Tuple

try:
    import numpy as np  # type: ignore
    _HAS_NUMPY = True
except ImportError:  # pragma: no cover - pure-Python fallback tested explicitly
    np = None  # type: ignore
    _HAS_NUMPY = False

from ..core.base_calculator import BaseCalculator
from ..core.exceptions import InvalidFinancialDataError
from ..core.precision import (
    DEFAULT_CURRENCY,
    quantize_currency,
    quantize_rate,
    to_decimal,
)
from ..core.validators import parse_iso_date, today_ist


# Category-specific annual inflation defaults (%)
CATEGORY_INFLATION_DEFAULTS: Dict[str, float] = {
    "education": 9.0,
    "health & medical": 8.0,
    "vacation & travel": 7.0,
    "home & real estate": 7.0,
    "emergency fund": 6.0,
}
DEFAULT_INFLATION_PCT: float = 6.0
DEFAULT_EXPECTED_RETURN_PCT: float = 12.0
DEFAULT_SIMULATIONS: int = 1000
MAX_SIMULATIONS: int = 50000

PRIORITY_RANKS: Dict[str, int] = {
    "critical": 1,
    "high": 2,
    "medium": 3,
    "low": 4,
}


def resolve_category_inflation_pct(
    category: Optional[str],
    explicit_inflation_pct: Optional[Any] = None,
) -> float:
    """
    Resolves annual inflation percentage for a goal category.
    Explicit inflation_rate_pct (including 0) always takes precedence.
    """
    if explicit_inflation_pct is not None:
        val = float(to_decimal(explicit_inflation_pct))
        if val < -50.0 or val > 100.0:
            raise InvalidFinancialDataError(
                f"inflation_rate_pct must be between -50 and 100, got {val}"
            )
        return round(val, 4)

    if not category:
        return DEFAULT_INFLATION_PCT

    norm = category.strip().lower()
    if norm in CATEGORY_INFLATION_DEFAULTS:
        return CATEGORY_INFLATION_DEFAULTS[norm]

    if any(k in norm for k in ("education", "child", "college", "school", "study", "tuition")):
        return 9.0
    if any(k in norm for k in ("health", "medical", "hospital", "doctor")):
        return 8.0
    if any(k in norm for k in ("vacation", "travel", "trip", "holiday", "flight")):
        return 7.0
    if any(k in norm for k in ("home", "real estate", "house", "property", "flat", "housing")):
        return 7.0
    if any(k in norm for k in ("emergency", "contingency", "rainy")):
        return 6.0

    return DEFAULT_INFLATION_PCT


def resolve_months_remaining(
    months_remaining: Optional[Any] = None,
    target_date: Optional[Any] = None,
    reference_date: Optional[Any] = None,
) -> int:
    """
    Resolves remaining horizon in whole months (>= 0) from explicit months_remaining
    or target_date vs reference_date (defaulting to today IST).
    """
    if months_remaining is not None:
        try:
            m = int(months_remaining)
        except (TypeError, ValueError) as exc:
            raise InvalidFinancialDataError(f"Invalid months_remaining: {months_remaining}") from exc
        if m < 0:
            raise InvalidFinancialDataError("months_remaining cannot be negative")
        return m

    if target_date is not None:
        parsed_target = parse_iso_date(target_date)
        if parsed_target is None:
            raise InvalidFinancialDataError(f"Invalid target_date: {target_date}")
        parsed_ref = parse_iso_date(reference_date) if reference_date is not None else today_ist()
        if parsed_ref is None:
            parsed_ref = today_ist()
        diff_days = (parsed_target - parsed_ref).days
        if diff_days <= 0:
            return 0
        return max(1, round(diff_days / 30.4375))

    return 0


def _round_currency_float(val: float) -> float:
    """Quantizes a finite float to 2 decimal places using ROUND_HALF_UP."""
    if not math.isfinite(val):
        raise InvalidFinancialDataError(f"Non-finite monetary value encountered: {val}")
    return float(quantize_currency(Decimal(str(val))))


def _ceil_paisa_float(val: float) -> float:
    """Ceils a monetary value up to 1-paisa (0.01) precision."""
    if not math.isfinite(val):
        raise InvalidFinancialDataError(f"Non-finite monetary value encountered: {val}")
    dec = Decimal(str(max(0.0, val)))
    return float(dec.quantize(Decimal("0.01"), rounding=ROUND_CEILING))


def _default_volatility_pct(expected_return_pct: float) -> float:
    """Derives a sensible annual volatility % when none is explicitly provided."""
    if expected_return_pct <= 0.0:
        return 0.0
    if expected_return_pct >= 10.0:
        return 15.0
    if expected_return_pct >= 7.0:
        return 10.0
    return 4.0


def simulate_deterministic_corpus(
    current_amount: float,
    initial_monthly_sip: float,
    months_remaining: int,
    expected_return_pct: float,
    annual_step_up_pct: float = 0.0,
) -> float:
    """
    Simulates deterministic future corpus with annuity-due monthly SIPs
    (contributed at the start of each month) and annual step-ups.
    """
    r = (expected_return_pct / 100.0) / 12.0
    step_rate = annual_step_up_pct / 100.0
    corpus = float(current_amount)
    for m in range(months_remaining):
        year_idx = m // 12
        sip_m = initial_monthly_sip * ((1.0 + step_rate) ** year_idx)
        corpus = (corpus + sip_m) * (1.0 + r)
    return corpus


def solve_exact_fixed_sip(
    target_corpus: float,
    current_amount: float,
    months_remaining: int,
    expected_return_pct: float,
) -> float:
    """
    Solves exact fixed monthly SIP required to reach target_corpus in months_remaining
    with monthly compounding (annuity-due).
    """
    if target_corpus <= 0.0:
        return 0.0
    if months_remaining <= 0:
        return _round_currency_float(max(0.0, target_corpus - current_amount))

    r = (expected_return_pct / 100.0) / 12.0
    fv_current = current_amount * ((1.0 + r) ** months_remaining)
    gap = target_corpus - fv_current
    if gap <= 0.0:
        return 0.0

    if abs(r) < 1e-12:
        sip = gap / months_remaining
    else:
        annuity_factor = (((1.0 + r) ** months_remaining - 1.0) / r) * (1.0 + r)
        sip = gap / annuity_factor
    return _round_currency_float(max(0.0, sip))


def solve_step_up_initial_sip(
    target_corpus: float,
    current_amount: float,
    months_remaining: int,
    expected_return_pct: float,
    annual_step_up_pct: float,
) -> float:
    """
    Solves exact initial monthly SIP under annual step-up percentage using
    monotonic bisection to sub-paisa precision, then quantized to 1 paisa (0.01).
    """
    if target_corpus <= 0.0:
        return 0.0
    if months_remaining <= 0:
        return _round_currency_float(max(0.0, target_corpus - current_amount))

    r = (expected_return_pct / 100.0) / 12.0
    fv_current = current_amount * ((1.0 + r) ** months_remaining)
    if fv_current >= target_corpus:
        return 0.0

    if abs(annual_step_up_pct) < 1e-12:
        return solve_exact_fixed_sip(
            target_corpus, current_amount, months_remaining, expected_return_pct
        )

    lo = 0.0
    hi = max(1.0, (target_corpus - fv_current) / max(1, months_remaining) * 2.0)
    while simulate_deterministic_corpus(
        current_amount, hi, months_remaining, expected_return_pct, annual_step_up_pct
    ) < target_corpus:
        hi *= 2.0
        if hi > 1e14:
            break

    # 80 bisection iterations gives < 1e-12 relative error (far finer than 1 paisa = 0.01)
    for _ in range(80):
        mid = 0.5 * (lo + hi)
        val = simulate_deterministic_corpus(
            current_amount, mid, months_remaining, expected_return_pct, annual_step_up_pct
        )
        if val >= target_corpus:
            hi = mid
        else:
            lo = mid
        if hi - lo <= 1e-6:
            break

    return _round_currency_float(0.5 * (lo + hi))


def _percentile_sorted(sorted_vals: List[float], pct: float) -> float:
    """Linear interpolation percentile matching numpy.percentile."""
    n = len(sorted_vals)
    if n == 0:
        return 0.0
    if n == 1:
        return sorted_vals[0]
    pos = (pct / 100.0) * (n - 1)
    lo_idx = int(math.floor(pos))
    hi_idx = min(n - 1, lo_idx + 1)
    frac = pos - lo_idx
    return sorted_vals[lo_idx] + frac * (sorted_vals[hi_idx] - sorted_vals[lo_idx])


def run_monte_carlo_gbm(
    target_corpus: float,
    current_amount: float,
    base_monthly_sip: float,
    months_remaining: int,
    expected_return_pct: float,
    annual_step_up_pct: float = 0.0,
    volatility_pct: Optional[float] = None,
    num_simulations: int = DEFAULT_SIMULATIONS,
    random_seed: Optional[int] = None,
    force_pure_python: bool = False,
) -> Dict[str, Any]:
    """
    Runs Geometric Brownian Motion (log-normal monthly returns) Monte Carlo simulation.
    Uses vectorized NumPy when available, with deterministic pure-Python fallback.
    Computes exact recommended_monthly_topup_for_80pct_confidence using common random numbers.
    """
    n_sims = max(1, min(MAX_SIMULATIONS, int(num_simulations)))
    vol_pct = (
        float(volatility_pct)
        if volatility_pct is not None
        else _default_volatility_pct(expected_return_pct)
    )
    if vol_pct < 0.0:
        raise InvalidFinancialDataError("volatility_pct cannot be negative")

    if months_remaining <= 0 or target_corpus <= 0.0:
        prob = 1.0 if current_amount >= target_corpus else 0.0
        cur_rounded = _round_currency_float(current_amount)
        shortfall = _round_currency_float(max(0.0, target_corpus - current_amount))
        return {
            "num_simulations": n_sims,
            "volatility_pct": round(vol_pct, 2),
            "simulated_base_sip": _round_currency_float(base_monthly_sip),
            "probability_of_success": round(prob, 4),
            "probability_of_success_pct": round(prob * 100.0, 2),
            "p10_corpus": cur_rounded,
            "p50_corpus": cur_rounded,
            "p90_corpus": cur_rounded,
            "shortfall_at_p50": shortfall,
            "recommended_monthly_topup_for_80pct_confidence": shortfall,
        }

    dt = 1.0 / 12.0
    mu = expected_return_pct / 100.0
    sigma = vol_pct / 100.0
    drift = (mu - 0.5 * sigma * sigma) * dt
    vol_step = sigma * math.sqrt(dt)
    step_rate = annual_step_up_pct / 100.0

    if _HAS_NUMPY and not force_pure_python and np is not None:
        rng = np.random.default_rng(random_seed)
        if sigma > 0.0:
            z = rng.standard_normal((n_sims, months_remaining))
            growth = np.exp(drift + vol_step * z)
        else:
            growth = np.full((n_sims, months_remaining), math.exp(drift), dtype=np.float64)

        corpora = np.full(n_sims, float(current_amount), dtype=np.float64)
        unit_corpora = np.zeros(n_sims, dtype=np.float64)

        for m in range(months_remaining):
            sip_m = base_monthly_sip * ((1.0 + step_rate) ** (m // 12))
            g_m = growth[:, m]
            corpora = (corpora + sip_m) * g_m
            unit_corpora = (unit_corpora + 1.0) * g_m

        success_count = int(np.sum(corpora >= target_corpus))
        prob = success_count / n_sims
        p10, p50, p90 = [float(x) for x in np.percentile(corpora, [10, 50, 90])]

        if prob >= 0.80:
            topup = 0.0
        else:
            k = math.ceil(0.80 * n_sims)
            needed = np.where(
                corpora >= target_corpus,
                0.0,
                (target_corpus - corpora) / np.maximum(unit_corpora, 1e-9),
            )
            needed_sorted = np.sort(needed)
            raw_topup = float(needed_sorted[k - 1])
            topup = _ceil_paisa_float(raw_topup)
    else:
        py_rng = random.Random(random_seed)
        corpora_list: List[float] = []
        unit_list: List[float] = []

        for _ in range(n_sims):
            c = float(current_amount)
            u = 0.0
            for m in range(months_remaining):
                if sigma > 0.0:
                    u1 = max(1e-12, py_rng.random())
                    u2 = py_rng.random()
                    z_val = math.sqrt(-2.0 * math.log(u1)) * math.cos(2.0 * math.pi * u2)
                    g = math.exp(drift + vol_step * z_val)
                else:
                    g = math.exp(drift)
                sip_m = base_monthly_sip * ((1.0 + step_rate) ** (m // 12))
                c = (c + sip_m) * g
                u = (u + 1.0) * g
            corpora_list.append(c)
            unit_list.append(u)

        success_count = sum(1 for c in corpora_list if c >= target_corpus)
        prob = success_count / n_sims
        sorted_c = sorted(corpora_list)
        p10 = _percentile_sorted(sorted_c, 10.0)
        p50 = _percentile_sorted(sorted_c, 50.0)
        p90 = _percentile_sorted(sorted_c, 90.0)

        if prob >= 0.80:
            topup = 0.0
        else:
            k = math.ceil(0.80 * n_sims)
            needed_list = sorted(
                0.0 if c >= target_corpus else (target_corpus - c) / max(u, 1e-9)
                for c, u in zip(corpora_list, unit_list)
            )
            topup = _ceil_paisa_float(needed_list[k - 1])

    p50_rounded = _round_currency_float(p50)
    shortfall_p50 = _round_currency_float(max(0.0, target_corpus - p50))

    return {
        "num_simulations": n_sims,
        "volatility_pct": round(vol_pct, 2),
        "simulated_base_sip": _round_currency_float(base_monthly_sip),
        "probability_of_success": round(prob, 4),
        "probability_of_success_pct": round(prob * 100.0, 2),
        "p10_corpus": _round_currency_float(p10),
        "p50_corpus": p50_rounded,
        "p90_corpus": _round_currency_float(p90),
        "shortfall_at_p50": shortfall_p50,
        "recommended_monthly_topup_for_80pct_confidence": topup,
    }


def recommend_glide_path(months_remaining: int) -> Dict[str, Any]:
    """
    Maps remaining goal horizon to a glide-path asset allocation recommendation:
    - <18m: 100% Liquid/Overnight Debt
    - 18-36m: 20% Equity / 80% Short-Duration Debt
    - 36-60m: 50% Equity / 40% Debt / 10% Gold
    - >60m: 75% Equity / 15% Debt / 10% Gold (tapering into debt in final 24 months)
    """
    m = max(0, int(months_remaining))
    if m < 18:
        return {
            "bucket": "UNDER_18_MONTHS",
            "risk_profile": "CONSERVATIVE",
            "equity_pct": 0.0,
            "debt_pct": 100.0,
            "gold_pct": 0.0,
            "debt_instrument": "Liquid / Overnight Debt",
            "taper_starts_at_months_remaining": 24,
            "taper_note": "Capital preservation phase: 100% Liquid/Overnight Debt.",
        }
    if m < 36:
        return {
            "bucket": "18_TO_36_MONTHS",
            "risk_profile": "MODERATELY_CONSERVATIVE",
            "equity_pct": 20.0,
            "debt_pct": 80.0,
            "gold_pct": 0.0,
            "debt_instrument": "Short-Duration Debt",
            "taper_starts_at_months_remaining": 24,
            "taper_note": "Near-term horizon: taper remaining equity into Liquid/Overnight Debt below 18 months.",
        }
    if m <= 60:
        return {
            "bucket": "36_TO_60_MONTHS",
            "risk_profile": "BALANCED",
            "equity_pct": 50.0,
            "debt_pct": 40.0,
            "gold_pct": 10.0,
            "debt_instrument": "Short-to-Medium Duration Debt",
            "taper_starts_at_months_remaining": 24,
            "taper_note": "Medium horizon: shift equity toward debt starting 24 months before target date.",
        }
    return {
        "bucket": "OVER_60_MONTHS",
        "risk_profile": "GROWTH",
        "equity_pct": 75.0,
        "debt_pct": 15.0,
        "gold_pct": 10.0,
        "debt_instrument": "Core Debt / Dynamic Bond",
        "taper_starts_at_months_remaining": 24,
        "taper_note": "Long horizon growth allocation; automatically taper equity into debt during the final 24 months.",
    }


def allocate_multi_goal_surplus(
    goals: List[Dict[str, Any]],
    available_monthly_surplus: Any,
    reference_date: Optional[Any] = None,
    default_expected_return_pct: float = DEFAULT_EXPECTED_RETURN_PCT,
) -> Dict[str, Any]:
    """
    Allocates available_monthly_surplus across multiple goals ordered by
    priority (critical > high > medium > low) and urgency (earliest target_date / fewest months_remaining).
    """
    surplus_dec = quantize_currency(to_decimal(available_monthly_surplus or 0))
    if surplus_dec < Decimal("0.00"):
        raise InvalidFinancialDataError("available_monthly_surplus cannot be negative")

    prepared: List[Tuple[int, int, int, Dict[str, Any]]] = []
    for idx, g in enumerate(goals):
        priority_raw = str(g.get("priority") or "medium").strip().lower()
        priority_norm = priority_raw if priority_raw in PRIORITY_RANKS else "medium"
        p_rank = PRIORITY_RANKS[priority_norm]

        months = resolve_months_remaining(
            months_remaining=g.get("months_remaining"),
            target_date=g.get("target_date"),
            reference_date=reference_date,
        )
        has_deadline = g.get("months_remaining") is not None or g.get("target_date") is not None
        urgency_key = months if has_deadline else 10**9

        if g.get("required_monthly_sip") is not None:
            req_sip = quantize_currency(max(Decimal("0.00"), to_decimal(g.get("required_monthly_sip"))))
        else:
            t_amt = float(to_decimal(g.get("target_amount", 0)))
            c_amt = float(to_decimal(g.get("current_amount", 0)))
            inf_pct = resolve_category_inflation_pct(g.get("category"), g.get("inflation_rate_pct"))
            ret_pct = float(to_decimal(g.get("expected_return_pct", default_expected_return_pct)))
            adj_target = _round_currency_float(t_amt * ((1.0 + inf_pct / 100.0) ** (months / 12.0)))
            req_sip = quantize_currency(
                Decimal(str(solve_exact_fixed_sip(adj_target, c_amt, months, ret_pct)))
            )

        prepared.append((
            p_rank,
            urgency_key,
            idx,
            {
                "id": str(g.get("id") or f"goal-{idx + 1}"),
                "title": str(g.get("title") or g.get("name") or f"Goal {idx + 1}"),
                "priority": priority_norm,
                "target_date": g.get("target_date"),
                "months_remaining": months if has_deadline else None,
                "required_monthly_sip": req_sip,
            },
        ))

    prepared.sort(key=lambda item: (item[0], item[1], item[2]))

    remaining = surplus_dec
    total_required = Decimal("0.00")
    total_allocated = Decimal("0.00")
    allocations: List[Dict[str, Any]] = []

    for rank_pos, (_, _, _, item) in enumerate(prepared, start=1):
        req = item["required_monthly_sip"]
        total_required += req
        allocated = min(remaining, req)
        remaining -= allocated
        total_allocated += allocated
        unmet = max(Decimal("0.00"), req - allocated)

        if req <= Decimal("0.00"):
            funded_pct = 100.0
            action = "NO_SIP_NEEDED"
        else:
            funded_pct = float(
                ((allocated / req) * Decimal("100")).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
            )
            if allocated >= req:
                action = "FULLY_FUND_SIP"
            elif allocated > Decimal("0.00"):
                action = "PARTIAL_FUND_AND_STEP_UP_OR_EXTEND"
            else:
                action = "DEFER_OR_INCREASE_SURPLUS"

        allocations.append({
            "id": item["id"],
            "title": item["title"],
            "priority": item["priority"],
            "target_date": item["target_date"],
            "months_remaining": item["months_remaining"],
            "allocation_rank": rank_pos,
            "required_monthly_sip": float(req),
            "allocated_monthly_sip": float(allocated),
            "unmet_surplus_needed": float(unmet),
            "funded_pct": funded_pct,
            "recommended_action": action,
        })

    total_unmet = max(Decimal("0.00"), total_required - total_allocated)
    overall_funded_pct = (
        100.0
        if total_required <= Decimal("0.00")
        else float(
            ((total_allocated / total_required) * Decimal("100")).quantize(
                Decimal("0.01"), rounding=ROUND_HALF_UP
            )
        )
    )

    return {
        "available_monthly_surplus": float(surplus_dec),
        "total_required_monthly_sip": float(total_required),
        "total_allocated_monthly_sip": float(total_allocated),
        "unallocated_surplus": float(remaining),
        "total_unmet_surplus_needed": float(total_unmet),
        "overall_funded_pct": overall_funded_pct,
        "allocations": allocations,
    }


class GoalPlanningEngine(BaseCalculator):
    CALCULATION_TYPE = "GOAL_PLANNING"
    ENGINE_VERSION = "1.0.0"

    def calculate(self, inputs: Dict[str, Any], context: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        """
        Evaluates a single financial goal (inflation adjustment, exact & step-up SIP solver,
        GBM Monte Carlo feasibility, glide-path allocation) and/or multi-goal surplus allocation.
        """
        currency = str(inputs.get("currency") or DEFAULT_CURRENCY)
        reference_date = inputs.get("reference_date")
        goals_list = inputs.get("goals")

        has_single_goal = inputs.get("target_amount") is not None

        multi_goal_result: Optional[Dict[str, Any]] = None
        if isinstance(goals_list, list) and len(goals_list) > 0:
            surplus = inputs.get("available_monthly_surplus", 0)
            default_ret = float(to_decimal(inputs.get("expected_return_pct", DEFAULT_EXPECTED_RETURN_PCT)))
            multi_goal_result = allocate_multi_goal_surplus(
                goals=goals_list,
                available_monthly_surplus=surplus,
                reference_date=reference_date,
                default_expected_return_pct=default_ret,
            )

        if not has_single_goal:
            return {
                "currency": currency,
                "multi_goal_allocation": multi_goal_result,
            }

        target_amount = float(to_decimal(inputs.get("target_amount", 0)))
        current_amount = float(to_decimal(inputs.get("current_amount", 0)))
        if target_amount < 0 or current_amount < 0:
            raise InvalidFinancialDataError("target_amount and current_amount must be non-negative")

        category = inputs.get("category")
        inflation_pct = resolve_category_inflation_pct(category, inputs.get("inflation_rate_pct"))
        months_remaining = resolve_months_remaining(
            months_remaining=inputs.get("months_remaining"),
            target_date=inputs.get("target_date"),
            reference_date=reference_date,
        )
        expected_return_pct = float(
            to_decimal(inputs.get("expected_return_pct", DEFAULT_EXPECTED_RETURN_PCT))
        )
        annual_step_up_pct = float(to_decimal(inputs.get("annual_step_up_pct", 0)))
        if annual_step_up_pct < 0:
            raise InvalidFinancialDataError("annual_step_up_pct cannot be negative")

        years_remaining = months_remaining / 12.0
        inflation_adjusted_target = _round_currency_float(
            target_amount * ((1.0 + inflation_pct / 100.0) ** years_remaining)
        )

        required_monthly_sip = solve_exact_fixed_sip(
            target_corpus=inflation_adjusted_target,
            current_amount=current_amount,
            months_remaining=months_remaining,
            expected_return_pct=expected_return_pct,
        )
        required_step_up_initial_sip = solve_step_up_initial_sip(
            target_corpus=inflation_adjusted_target,
            current_amount=current_amount,
            months_remaining=months_remaining,
            expected_return_pct=expected_return_pct,
            annual_step_up_pct=annual_step_up_pct,
        )

        raw_planned = inputs.get("planned_monthly_sip")
        planned_sip: Optional[float] = None
        projected_corpus_at_planned_sip: Optional[float] = None
        if raw_planned is not None:
            planned_sip = float(to_decimal(raw_planned))
            if planned_sip < 0:
                raise InvalidFinancialDataError("planned_monthly_sip cannot be negative")
            projected_corpus_at_planned_sip = _round_currency_float(
                simulate_deterministic_corpus(
                    current_amount=current_amount,
                    initial_monthly_sip=planned_sip,
                    months_remaining=months_remaining,
                    expected_return_pct=expected_return_pct,
                    annual_step_up_pct=annual_step_up_pct,
                )
            )

        fv_current = _round_currency_float(
            simulate_deterministic_corpus(
                current_amount=current_amount,
                initial_monthly_sip=0.0,
                months_remaining=months_remaining,
                expected_return_pct=expected_return_pct,
                annual_step_up_pct=0.0,
            )
        )
        effective_projected = (
            projected_corpus_at_planned_sip
            if projected_corpus_at_planned_sip is not None
            else fv_current
        )
        funding_gap = _round_currency_float(max(0.0, inflation_adjusted_target - effective_projected))

        if current_amount >= inflation_adjusted_target or fv_current >= inflation_adjusted_target:
            funding_status = "FUNDED"
        elif inflation_adjusted_target <= 0 or effective_projected >= inflation_adjusted_target * 0.98:
            funding_status = "ON_TRACK"
        elif effective_projected >= inflation_adjusted_target * 0.75:
            funding_status = "SLIGHT_GAP"
        else:
            funding_status = "AT_RISK"

        mc_base_sip = (
            planned_sip
            if planned_sip is not None
            else (required_step_up_initial_sip if annual_step_up_pct > 0 else required_monthly_sip)
        )
        num_simulations = int(inputs.get("num_simulations", DEFAULT_SIMULATIONS))
        random_seed = inputs.get("random_seed")
        if random_seed is not None:
            random_seed = int(random_seed)
        raw_vol = inputs.get("volatility_pct")
        vol_pct = float(to_decimal(raw_vol)) if raw_vol is not None else None

        monte_carlo = run_monte_carlo_gbm(
            target_corpus=inflation_adjusted_target,
            current_amount=current_amount,
            base_monthly_sip=mc_base_sip,
            months_remaining=months_remaining,
            expected_return_pct=expected_return_pct,
            annual_step_up_pct=annual_step_up_pct,
            volatility_pct=vol_pct,
            num_simulations=num_simulations,
            random_seed=random_seed,
        )

        glide_path = recommend_glide_path(months_remaining)

        return {
            "currency": currency,
            "category": category or "General Milestone",
            "months_remaining": months_remaining,
            "years_remaining": round(years_remaining, 2),
            "inflation_rate_pct": inflation_pct,
            "expected_return_pct": expected_return_pct,
            "annual_step_up_pct": annual_step_up_pct,
            "target_amount": _round_currency_float(target_amount),
            "current_amount": _round_currency_float(current_amount),
            "inflation_adjusted_target": inflation_adjusted_target,
            "required_monthly_sip": required_monthly_sip,
            "required_step_up_initial_sip": required_step_up_initial_sip,
            "planned_monthly_sip": _round_currency_float(planned_sip) if planned_sip is not None else None,
            "projected_corpus_at_planned_sip": projected_corpus_at_planned_sip,
            "funding_gap": funding_gap,
            "funding_status": funding_status,
            "monte_carlo": monte_carlo,
            "glide_path": glide_path,
            "multi_goal_allocation": multi_goal_result,
        }
