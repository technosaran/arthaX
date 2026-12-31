"""
Financial Calculation Engine - Portfolio Engine
Calculates CAGR, XIRR with dated cash flows, weighted average purchase prices,
holdings valuations, asset-wise returns, and corporate cash flows.
"""

from collections import defaultdict
from datetime import date
from decimal import Decimal
import math
from typing import List, Dict, Any, Optional, Tuple, Union
from ..core.precision import (
    CalculationStatus,
    to_decimal,
    quantize_currency,
    quantize_units,
    quantize_rate,
    percentage_with_status,
    safe_percentage,
    DEFAULT_CURRENCY,
)
from ..core.exceptions import InvalidFinancialDataError, OutOfRangeFinancialValueError
from ..core.validators import parse_iso_date, today_ist, validate_currency_code
from ..core.base_calculator import BaseCalculator
from .tax_engine import classify_holding_tax_horizon


def calculate_cagr(
    initial_value: Decimal,
    final_value: Decimal,
    years: Decimal,
) -> Optional[Decimal]:
    """
    Computes Compound Annual Growth Rate (CAGR):
    CAGR = (final_value / initial_value) ** (1 / years) - 1
    Returns Decimal rate (e.g. 0.1250 for 12.50%) or None if invalid.
    """
    if initial_value <= Decimal("0") or final_value <= Decimal("0") or years <= Decimal("0"):
        return None

    try:
        ratio = final_value / initial_value
        cagr_dec = (ratio.ln() / years).exp() - Decimal("1")
        if not cagr_dec.is_finite():
            return None
        return quantize_rate(cagr_dec)
    except (ValueError, OverflowError, ZeroDivisionError, Exception):
        return None


def _exact_calendar_years(start_dt: date, end_dt: date) -> Decimal:
    """
    Computes exact day-count fraction respecting leap years in Decimal by weighting
    days within each calendar year by that year's actual length (365 or 366).
    """
    if end_dt <= start_dt:
        return Decimal("0")
    total = Decimal("0")
    cur = start_dt
    while cur.year < end_dt.year:
        year_end = date(cur.year + 1, 1, 1)
        is_leap = (cur.year % 4 == 0 and (cur.year % 100 != 0 or cur.year % 400 == 0))
        year_days = Decimal("366") if is_leap else Decimal("365")
        total += Decimal((year_end - cur).days) / year_days
        cur = year_end
    is_leap = (end_dt.year % 4 == 0 and (end_dt.year % 100 != 0 or end_dt.year % 400 == 0))
    year_days = Decimal("366") if is_leap else Decimal("365")
    total += Decimal((end_dt - cur).days) / year_days
    return total


def calculate_xirr_with_status(
    cash_flows: List[Tuple[date, Decimal]],
    guess: float = 0.10,
    max_iterations: int = 100,
    tolerance: float = 1e-7,
) -> Dict[str, Any]:
    """
    Computes Extended Internal Rate of Return (XIRR) for irregular dated cash flows:
    sum( C_i / (1 + r)^((d_i - d_0)/365.0) ) = 0
    Features:
    - Aggregates same-day cash flows cleanly to avoid duplicate-date conditioning distortion
    - Validates invalid inputs (non-finite amounts, <2 distinct dates, missing sign change)
    - Detects multiple roots across a broad financial rate grid [-0.9999, 1000.0]
    - Uses Newton-Raphson with strict NPV residual validation + dynamic root bracketing bisection fallback
    - Returns explicit status: CONVERGED | MULTIPLE_ROOTS | INVALID_CASHFLOWS | FAILED_NO_BRACKET | FAILED_RESIDUAL
    """
    if not cash_flows or len(cash_flows) < 2:
        return {"rate": None, "status": "INVALID_CASHFLOWS", "npv_residual": None, "multiple_roots": False}

    # Aggregate same-day cash flows and validate finite numbers
    daily_totals: Dict[date, Decimal] = defaultdict(lambda: Decimal("0"))
    for dt, amt in cash_flows:
        if not isinstance(dt, date):
            return {"rate": None, "status": "INVALID_CASHFLOWS", "npv_residual": None, "multiple_roots": False}
        try:
            d_amt = Decimal(str(amt))
        except Exception:
            return {"rate": None, "status": "INVALID_CASHFLOWS", "npv_residual": None, "multiple_roots": False}
        if not d_amt.is_finite():
            return {"rate": None, "status": "INVALID_CASHFLOWS", "npv_residual": None, "multiple_roots": False}
        daily_totals[dt] += d_amt

    aggregated = [(d, a) for d, a in sorted(daily_totals.items()) if a != Decimal("0")]
    if len(aggregated) < 2:
        return {"rate": None, "status": "INVALID_CASHFLOWS", "npv_residual": None, "multiple_roots": False}

    has_positive = any(a > Decimal("0") for _, a in aggregated)
    has_negative = any(a < Decimal("0") for _, a in aggregated)
    if not (has_positive and has_negative):
        return {"rate": None, "status": "INVALID_CASHFLOWS", "npv_residual": None, "multiple_roots": False}

    d0 = aggregated[0][0]
    if aggregated[-1][0] <= d0:
        return {"rate": None, "status": "INVALID_CASHFLOWS", "npv_residual": None, "multiple_roots": False}

    flows: List[Tuple[float, float]] = [((d - d0).days / 365.0, float(a)) for d, a in aggregated]
    cash_scale = max((abs(c) for _, c in flows), default=1.0)
    npv_tol = max(tolerance, tolerance * cash_scale * 1e-2)

    def npv(rate: float) -> float:
        if rate <= -1.0:
            return float("inf")
        total = 0.0
        base = 1.0 + rate
        for t, c in flows:
            try:
                log_term = t * math.log(base)
                if log_term > 700.0:
                    continue
                if log_term < -700.0:
                    return float("inf") if c > 0 else float("-inf")
                total += c / math.exp(log_term)
            except (OverflowError, ZeroDivisionError, ValueError):
                return float("inf")
        return total

    def npv_prime(rate: float) -> float:
        if rate <= -1.0:
            return float("-inf")
        total = 0.0
        base = 1.0 + rate
        for t, c in flows:
            if t == 0:
                continue
            try:
                log_term = (t + 1.0) * math.log(base)
                if log_term > 700.0:
                    continue
                if log_term < -700.0:
                    return float("-inf") if c > 0 else float("inf")
                total -= (t * c) / math.exp(log_term)
            except (OverflowError, ZeroDivisionError, ValueError):
                return float("-inf")
        return total

    # Scan rate grid (with dynamic exponential upper expansion) for sign changes
    scan_grid = [
        -0.999999, -0.9999, -0.999, -0.99, -0.95, -0.9, -0.75, -0.5, -0.25, -0.1,
        0.0, 0.05, 0.1, 0.25, 0.5, 1.0, 2.0, 5.0, 10.0, 50.0, 250.0, 1000.0,
    ]
    exp_hi = 1000.0
    for _ in range(8):
        exp_hi *= 10.0
        scan_grid.append(exp_hi)
    brackets: List[Tuple[float, float]] = []
    prev_r: Optional[float] = None
    prev_val: Optional[float] = None
    for r_pt in scan_grid:
        val = npv(r_pt)
        if not math.isfinite(val):
            continue
        if abs(val) < npv_tol:
            brackets.append((r_pt, r_pt))
        elif prev_r is not None and prev_val is not None and (prev_val * val < 0):
            brackets.append((prev_r, r_pt))
        prev_r = r_pt
        prev_val = val

    multiple_roots = len(brackets) > 1

    # Newton-Raphson from initial guess (require BOTH step convergence AND NPV residual convergence)
    r = guess
    for _ in range(max_iterations):
        val = npv(r)
        if not math.isfinite(val):
            break
        if abs(val) <= npv_tol:
            return {
                "rate": quantize_rate(Decimal(str(r))),
                "status": "MULTIPLE_ROOTS" if multiple_roots else "CONVERGED",
                "npv_residual": round(val, 8),
                "multiple_roots": multiple_roots,
            }

        deriv = npv_prime(r)
        if deriv == 0.0 or not math.isfinite(deriv):
            break

        step = val / deriv
        r_new = r - step
        if r_new <= -0.9999995 or r_new > 1e11 or not math.isfinite(r_new):
            break
        if abs(r_new - r) < tolerance:
            res_new = npv(r_new)
            if math.isfinite(res_new) and abs(res_new) <= npv_tol:
                return {
                    "rate": quantize_rate(Decimal(str(r_new))),
                    "status": "MULTIPLE_ROOTS" if multiple_roots else "CONVERGED",
                    "npv_residual": round(res_new, 8),
                    "multiple_roots": multiple_roots,
                }
            break
        r = r_new

    if not brackets:
        return {"rate": None, "status": "FAILED_NO_BRACKET", "npv_residual": None, "multiple_roots": False}

    # Prefer bracket closest to guess (or economically meaningful bracket above -99%)
    brackets.sort(key=lambda b: abs(((b[0] + b[1]) / 2.0) - guess))
    low, high = brackets[0]
    if low == high:
        val_exact = npv(low)
        return {
            "rate": quantize_rate(Decimal(str(low))),
            "status": "MULTIPLE_ROOTS" if multiple_roots else "CONVERGED",
            "npv_residual": round(val_exact, 8),
            "multiple_roots": multiple_roots,
        }

    f_low = npv(low)
    for _ in range(160):
        mid = (low + high) / 2.0
        f_mid = npv(mid)
        if not math.isfinite(f_mid):
            return {"rate": None, "status": "FAILED_RESIDUAL", "npv_residual": None, "multiple_roots": multiple_roots}
        if abs(f_mid) <= npv_tol or (high - low) / 2.0 < tolerance:
            if abs(f_mid) <= max(npv_tol * 100.0, 1e-3):
                return {
                    "rate": quantize_rate(Decimal(str(mid))),
                    "status": "MULTIPLE_ROOTS" if multiple_roots else "CONVERGED",
                    "npv_residual": round(f_mid, 8),
                    "multiple_roots": multiple_roots,
                }
            return {
                "rate": None,
                "status": "FAILED_RESIDUAL",
                "npv_residual": round(f_mid, 8),
                "multiple_roots": multiple_roots,
            }
        if f_low * f_mid <= 0:
            high = mid
        else:
            low = mid
            f_low = f_mid

    final_mid = (low + high) / 2.0
    final_val = npv(final_mid)
    if math.isfinite(final_val) and abs(final_val) <= max(npv_tol * 100.0, 1e-3):
        return {
            "rate": quantize_rate(Decimal(str(final_mid))),
            "status": "MULTIPLE_ROOTS" if multiple_roots else "CONVERGED",
            "npv_residual": round(final_val, 8),
            "multiple_roots": multiple_roots,
        }
    return {
        "rate": None,
        "status": "FAILED_RESIDUAL",
        "npv_residual": round(final_val, 8) if math.isfinite(final_val) else None,
        "multiple_roots": multiple_roots,
    }


def calculate_xirr(
    cash_flows: List[Tuple[date, Decimal]],
    guess: float = 0.10,
    max_iterations: int = 100,
    tolerance: float = 1e-7,
) -> Optional[Decimal]:
    """
    Computes Extended Internal Rate of Return (XIRR) for irregular dated cash flows.
    """
    return calculate_xirr_with_status(
        cash_flows,
        guess=guess,
        max_iterations=max_iterations,
        tolerance=tolerance,
    )["rate"]


def calculate_twr(
    sub_periods: List[Any],
    annualize: bool = False,
    years: Optional[Union[Decimal, float, int, str]] = None,
) -> Dict[str, Any]:
    """
    Computes Time-Weighted Return (TWR) by chain-linking sub-period returns:
    TWR = prod(1 + r_i) - 1

    Each entry in `sub_periods` may be:
    - A dict with explicit `period_return` / `return_rate` / `return` (decimal rate, e.g. 0.05 for 5%), OR
    - A dict with `start_value` (or `begin_value`), `end_value`, optional `cash_flow` (default 0),
      and optional `cash_flow_timing` ('end' default or 'start'), OR
    - A numeric / Decimal sub-period decimal return directly.
    """
    if not sub_periods:
        return {
            "twr_rate": None,
            "twr_percent": None,
            "annualized_twr_rate": None,
            "annualized_twr_percent": None,
            "sub_period_returns": [],
            "sub_periods_count": 0,
            "status": "INVALID_SUBPERIODS",
        }

    growth_factor = Decimal("1")
    period_returns: List[float] = []
    min_start_dt: Optional[date] = None
    max_end_dt: Optional[date] = None

    for sp in sub_periods:
        r_i: Optional[Decimal] = None
        if isinstance(sp, dict):
            s_dt = parse_iso_date(sp.get("start_date"))
            e_dt = parse_iso_date(sp.get("end_date"))
            if s_dt and (min_start_dt is None or s_dt < min_start_dt):
                min_start_dt = s_dt
            if e_dt and (max_end_dt is None or e_dt > max_end_dt):
                max_end_dt = e_dt

            explicit_key = next(
                (k for k in ("period_return", "return_rate", "return") if sp.get(k) is not None),
                None,
            )
            if explicit_key is not None:
                r_i = to_decimal(sp[explicit_key])
                if sp.get("is_percent"):
                    r_i = r_i / Decimal("100")
            else:
                v_start = to_decimal(
                    sp.get("start_value") if sp.get("start_value") is not None else sp.get("begin_value", 0)
                )
                v_end = to_decimal(sp.get("end_value", 0))
                cf = to_decimal(
                    sp.get("cash_flow") if sp.get("cash_flow") is not None else sp.get("external_cash_flow", 0)
                )
                timing = str(sp.get("cash_flow_timing") or "end").strip().lower()

                if timing == "start":
                    base = v_start + cf
                    if base <= Decimal("0"):
                        return {
                            "twr_rate": None,
                            "twr_percent": None,
                            "annualized_twr_rate": None,
                            "annualized_twr_percent": None,
                            "sub_period_returns": [],
                            "sub_periods_count": 0,
                            "status": "INVALID_SUBPERIODS",
                        }
                    r_i = (v_end - base) / base
                else:
                    if v_start <= Decimal("0"):
                        return {
                            "twr_rate": None,
                            "twr_percent": None,
                            "annualized_twr_rate": None,
                            "annualized_twr_percent": None,
                            "sub_period_returns": [],
                            "sub_periods_count": 0,
                            "status": "INVALID_SUBPERIODS",
                        }
                    r_i = (v_end - cf - v_start) / v_start
        else:
            r_i = to_decimal(sp)

        if r_i < Decimal("-1"):
            return {
                "twr_rate": None,
                "twr_percent": None,
                "annualized_twr_rate": None,
                "annualized_twr_percent": None,
                "sub_period_returns": [],
                "sub_periods_count": 0,
                "status": "INVALID_SUBPERIODS",
            }

        growth_factor *= Decimal("1") + r_i
        period_returns.append(float(quantize_currency(r_i * Decimal("100"))))

    twr = growth_factor - Decimal("1")
    eff_years: Optional[Decimal] = to_decimal(years) if years is not None else None
    if eff_years is None and min_start_dt and max_end_dt and max_end_dt > min_start_dt:
        eff_years = _exact_calendar_years(min_start_dt, max_end_dt)

    ann_twr_rate: Optional[Decimal] = None
    ann_twr_pct: Optional[float] = None
    if annualize and eff_years is not None and eff_years > Decimal("0") and growth_factor > Decimal("0"):
        try:
            ann_val_dec = (growth_factor.ln() / eff_years).exp() - Decimal("1")
            if ann_val_dec.is_finite():
                ann_twr_rate = quantize_rate(ann_val_dec)
                ann_twr_pct = float(quantize_currency(ann_val_dec * Decimal("100")))
        except (ValueError, OverflowError, ZeroDivisionError, Exception):
            ann_twr_rate = None
            ann_twr_pct = None

    return {
        "twr_rate": quantize_rate(twr),
        "twr_percent": float(quantize_currency(twr * Decimal("100"))),
        "annualized_twr_rate": ann_twr_rate,
        "annualized_twr_percent": ann_twr_pct,
        "sub_period_returns": period_returns,
        "sub_periods_count": len(period_returns),
        "status": "CONVERGED",
    }


def calculate_modified_dietz(
    start_value: Any,
    end_value: Any,
    cash_flows: List[Any],
    start_date: Optional[Any] = None,
    end_date: Optional[Any] = None,
) -> Dict[str, Any]:
    """
    Computes Modified Dietz Return:
        R_MD = (V1 - V0 - sum(CF_i)) / (V0 + sum(W_i * CF_i))
    where W_i = (D - d_i) / D is the proportion of the period the cash flow was invested.
    Positive cash flow = inflow/contribution; negative = outflow/withdrawal.

    Requires every cash flow to carry either a valid explicit weight in [0, 1] or
    an ISO date within [start_date, end_date]. Rejects missing/invalid/out-of-period
    dates rather than silently clamping or assuming a 0.5 weight.
    """
    def _error_result(
        status: str,
        reason: str,
        *,
        net_gain_val: Decimal = Decimal("0.00"),
        avg_cap_val: Decimal = Decimal("0.00"),
        net_cf_val: Decimal = Decimal("0.00"),
        period_days_val: Optional[int] = 0,
    ) -> Dict[str, Any]:
        return {
            "rate": None,
            "return_percent": None,
            "net_gain": str(quantize_currency(net_gain_val)),
            "average_capital": str(quantize_currency(avg_cap_val)),
            "net_cash_flow": str(quantize_currency(net_cf_val)),
            "period_days": period_days_val,
            "status": status,
            "error": reason,
        }

    try:
        v0 = to_decimal(start_value, strict=True, allow_none=False)
        v1 = to_decimal(end_value, strict=True, allow_none=False)
    except (InvalidFinancialDataError, OutOfRangeFinancialValueError, ArithmeticError) as exc:
        return _error_result("REVIEW_REQUIRED", f"Invalid start/end valuation: {exc}")

    s_dt = parse_iso_date(start_date)
    e_dt = parse_iso_date(end_date)

    if (start_date is not None and s_dt is None) or (end_date is not None and e_dt is None):
        return _error_result("INVALID_PERIOD", "Invalid start_date or end_date format.")
    if (s_dt is None) != (e_dt is None):
        return _error_result("INVALID_PERIOD", "Both start_date and end_date must be provided together.")

    total_days: Optional[int] = None
    if s_dt and e_dt:
        if e_dt <= s_dt:
            return _error_result("INVALID_PERIOD", "end_date must be strictly after start_date.")
        total_days = (e_dt - s_dt).days

    outflow_types = {"SELL", "REDEEM", "SWP", "WITHDRAWAL", "OUTFLOW", "SWITCH_OUT"}
    inflow_types = {"BUY", "SIP", "INVESTMENT", "PURCHASE", "INFLOW", "CONTRIBUTION", "DEPOSIT", "SWITCH_IN"}

    total_cf = Decimal("0")
    weighted_cf = Decimal("0")

    for idx, item in enumerate(cash_flows or []):
        weight: Optional[Decimal] = None
        cf_amt = Decimal("0")

        if isinstance(item, dict):
            raw_val = item["amount"] if item.get("amount") is not None else item.get("cash_flow")
            if raw_val is None:
                return _error_result("REVIEW_REQUIRED", f"Cash flow #{idx} is missing amount.", period_days_val=total_days)
            try:
                raw_amt = to_decimal(raw_val, strict=True, allow_none=False)
            except (InvalidFinancialDataError, OutOfRangeFinancialValueError, ArithmeticError) as exc:
                return _error_result("REVIEW_REQUIRED", f"Cash flow #{idx} has invalid amount: {exc}", period_days_val=total_days)

            cf_type = str(item.get("type") or item.get("tx_type") or "").strip().upper()
            if cf_type in outflow_types and raw_amt > Decimal("0"):
                cf_amt = -raw_amt
            elif cf_type in inflow_types and raw_amt < Decimal("0"):
                cf_amt = abs(raw_amt)
            else:
                cf_amt = raw_amt

            if "weight" in item and item.get("weight") is not None:
                try:
                    w = to_decimal(item["weight"], strict=True, allow_none=False)
                except (InvalidFinancialDataError, OutOfRangeFinancialValueError, ArithmeticError) as exc:
                    return _error_result("REVIEW_REQUIRED", f"Cash flow #{idx} has invalid weight: {exc}", period_days_val=total_days)
                if w < Decimal("0") or w > Decimal("1"):
                    return _error_result("REVIEW_REQUIRED", f"Cash flow #{idx} explicit weight {w} must be within [0, 1].", period_days_val=total_days)
                weight = w
            else:
                raw_dt = item.get("date")
                if raw_dt is None or (isinstance(raw_dt, str) and not raw_dt.strip()):
                    raw_dt = item.get("transaction_date")
                if raw_dt is None or (isinstance(raw_dt, str) and not raw_dt.strip()):
                    raw_dt = item.get("tx_date")

                if raw_dt is None or (isinstance(raw_dt, str) and not raw_dt.strip()):
                    return _error_result("REVIEW_REQUIRED", f"Cash flow #{idx} is missing both date and explicit weight.", period_days_val=total_days)

                cf_dt = parse_iso_date(raw_dt)
                if cf_dt is None:
                    return _error_result("INVALID_CASH_FLOW_DATE", f"Cash flow #{idx} has invalid date {raw_dt!r}.", period_days_val=total_days)
                if not (s_dt and e_dt and total_days):
                    return _error_result("INVALID_PERIOD", "Valid start_date and end_date are required for dated cash flows.", period_days_val=total_days)
                if cf_dt < s_dt or cf_dt > e_dt:
                    return _error_result(
                        "OUT_OF_PERIOD_CASH_FLOW",
                        f"Cash flow #{idx} date {cf_dt.isoformat()} is outside period {s_dt.isoformat()}..{e_dt.isoformat()}.",
                        period_days_val=total_days,
                    )
                weight = Decimal(str((e_dt - cf_dt).days)) / Decimal(str(total_days))
        elif isinstance(item, (tuple, list)) and len(item) >= 2:
            dt_or_w, raw_amt_val = item[0], item[1]
            try:
                cf_amt = to_decimal(raw_amt_val, strict=True, allow_none=False)
            except (InvalidFinancialDataError, OutOfRangeFinancialValueError, ArithmeticError) as exc:
                return _error_result("REVIEW_REQUIRED", f"Cash flow #{idx} has invalid amount: {exc}", period_days_val=total_days)

            if isinstance(dt_or_w, (int, float, Decimal)) and not isinstance(dt_or_w, bool):
                try:
                    w = to_decimal(dt_or_w, strict=True, allow_none=False)
                except (InvalidFinancialDataError, OutOfRangeFinancialValueError, ArithmeticError) as exc:
                    return _error_result("REVIEW_REQUIRED", f"Cash flow #{idx} has invalid weight: {exc}", period_days_val=total_days)
                if w < Decimal("0") or w > Decimal("1"):
                    return _error_result("REVIEW_REQUIRED", f"Cash flow #{idx} explicit weight {w} must be within [0, 1].", period_days_val=total_days)
                weight = w
            else:
                if dt_or_w is None or (isinstance(dt_or_w, str) and not dt_or_w.strip()):
                    return _error_result("REVIEW_REQUIRED", f"Cash flow #{idx} is missing both date and explicit weight.", period_days_val=total_days)
                cf_dt = parse_iso_date(dt_or_w)
                if cf_dt is None:
                    return _error_result("INVALID_CASH_FLOW_DATE", f"Cash flow #{idx} has invalid date {dt_or_w!r}.", period_days_val=total_days)
                if not (s_dt and e_dt and total_days):
                    return _error_result("INVALID_PERIOD", "Valid start_date and end_date are required for dated cash flows.", period_days_val=total_days)
                if cf_dt < s_dt or cf_dt > e_dt:
                    return _error_result(
                        "OUT_OF_PERIOD_CASH_FLOW",
                        f"Cash flow #{idx} date {cf_dt.isoformat()} is outside period {s_dt.isoformat()}..{e_dt.isoformat()}.",
                        period_days_val=total_days,
                    )
                weight = Decimal(str((e_dt - cf_dt).days)) / Decimal(str(total_days))
        else:
            return _error_result("REVIEW_REQUIRED", f"Cash flow #{idx} has unsupported entry format.", period_days_val=total_days)

        total_cf += cf_amt
        weighted_cf += weight * cf_amt

    net_gain = v1 - v0 - total_cf
    avg_capital = v0 + weighted_cf

    if avg_capital <= Decimal("0"):
        return _error_result(
            "INVALID_DENOMINATOR",
            "Average invested capital must be strictly positive.",
            net_gain_val=net_gain,
            avg_cap_val=avg_capital,
            net_cf_val=total_cf,
            period_days_val=total_days,
        )

    md_rate = net_gain / avg_capital
    return {
        "rate": quantize_rate(md_rate),
        "return_percent": float(quantize_currency(md_rate * Decimal("100"))),
        "net_gain": str(quantize_currency(net_gain)),
        "average_capital": str(quantize_currency(avg_capital)),
        "net_cash_flow": str(quantize_currency(total_cf)),
        "period_days": total_days,
        "status": "CONVERGED",
    }


def asset_class_concentration(
    holdings_or_allocation: List[Dict[str, Any]],
    total_value: Optional[Decimal] = None,
) -> Dict[str, Any]:
    """
    Computes asset-class level concentration summary (HHI, Effective Asset Classes,
    dominant sleeve, and diversification tier) across asset classes.
    """
    ac_totals: Dict[str, Decimal] = defaultdict(lambda: Decimal("0.00"))
    for row in holdings_or_allocation or []:
        ac = str(row.get("asset_class") or row.get("sleeve") or row.get("type") or "equity").strip().lower()
        val = to_decimal(row.get("current_value") if row.get("current_value") is not None else row.get("value", 0))
        if val <= Decimal("0") and row.get("quantity") is not None:
            qty = to_decimal(row.get("quantity", 0))
            px = to_decimal(row.get("current_price") or row.get("avg_price") or 0)
            if qty > Decimal("0") and px > Decimal("0"):
                val = qty * px
        if val > Decimal("0"):
            ac_totals[ac] += val

    computed_total = sum(ac_totals.values(), Decimal("0.00"))
    denom = to_decimal(total_value) if total_value is not None and to_decimal(total_value) > Decimal("0") else computed_total

    if denom <= Decimal("0") or not ac_totals:
        return {
            "asset_class_count": 0,
            "total_value": "0.00",
            "herfindahl_index_hhi": 0.0,
            "effective_asset_classes": 0.0,
            "concentration_tier": "NO_HOLDINGS",
            "dominant_asset_class": None,
            "dominant_weight_percent": 0.0,
            "breakdown": [],
        }

    sum_sq = Decimal("0")
    breakdown: List[Dict[str, Any]] = []
    for ac, val in sorted(ac_totals.items(), key=lambda kv: kv[1], reverse=True):
        w_frac = val / denom
        sum_sq += w_frac * w_frac
        breakdown.append({
            "asset_class": ac,
            "current_value": str(quantize_currency(val)),
            "weight_percent": float(safe_percentage(val, denom)),
        })

    hhi = quantize_currency(sum_sq * Decimal("10000"))
    effective_classes = quantize_currency(Decimal("1") / sum_sq) if sum_sq > Decimal("0") else Decimal("0.00")

    if hhi > Decimal("2500.00"):
        tier = "CONCENTRATED"
    elif hhi >= Decimal("1500.00"):
        tier = "MODERATE"
    else:
        tier = "DIVERSIFIED"

    dominant = breakdown[0]
    return {
        "asset_class_count": len(breakdown),
        "total_value": str(quantize_currency(denom)),
        "herfindahl_index_hhi": float(hhi),
        "effective_asset_classes": float(effective_classes),
        "concentration_tier": tier,
        "dominant_asset_class": dominant["asset_class"],
        "dominant_weight_percent": dominant["weight_percent"],
        "breakdown": breakdown,
    }


_INDEX_STOP_WORDS = {
    "direct",
    "regular",
    "growth",
    "idcw",
    "plan",
    "fund",
    "mutual",
    "scheme",
    "option",
    "dividend",
    "payout",
    "reinvestment",
    "etf",
    "india",
    "the",
    "and",
    "of",
}

REFERENCE_BENCHMARKS = [
    {"id": "NIFTY_50_TRI", "name": "Nifty 50 TRI (Long-term Reference)", "annualCagrPct": 12.5},
    {"id": "CRISIL_GILT", "name": "CRISIL 10Y Gilt Index Reference", "annualCagrPct": 7.2},
    {"id": "IN_INFLATION", "name": "Indian CPI Inflation Reference", "annualCagrPct": 6.0},
]


def _extract_strategy_tokens(name: str) -> List[str]:
    import re
    cleaned = re.sub(r"[^a-z0-9\s]", " ", str(name or "").lower())
    return [w for w in cleaned.split() if len(w) >= 3 and w not in _INDEX_STOP_WORDS]


def analyze_mutual_fund_overlap(funds: List[Dict[str, Any]]) -> Dict[str, Any]:
    import re
    valid = [f for f in funds if isinstance(f, dict) and f.get("scheme_name")]
    total_value = sum(
        max(0.0, float(f.get("current_value") if f.get("current_value") is not None else (f.get("invested_amount") or 0)))
        for f in valid
    )
    pairs: List[Dict[str, Any]] = []
    for i in range(len(valid)):
        for j in range(i + 1, len(valid)):
            a, b = valid[i], valid[j]
            name_a = str(a.get("scheme_name") or "")
            name_b = str(b.get("scheme_name") or "")
            tok_a = set(_extract_strategy_tokens(name_a))
            tok_b = set(_extract_strategy_tokens(name_b))
            shared = sorted(tok_a & tok_b)
            union_size = len(tok_a | tok_b) or 1
            jaccard = len(shared) / union_size

            cat_a = str(a.get("category") or "").strip().lower()
            cat_b = str(b.get("category") or "").strip().lower()
            same_cat = bool(cat_a and cat_b and cat_a == cat_b)

            amc_a = str(a.get("amc_name") or "").strip().lower()
            amc_b = str(b.get("amc_name") or "").strip().lower()
            same_amc = bool(amc_a and amc_b and amc_a == amc_b)

            both_nifty50 = bool(
                re.search(r"nifty\s*50\b", name_a, re.I)
                and re.search(r"nifty\s*50\b", name_b, re.I)
                and not re.search(r"next\s*50", name_a, re.I)
                and not re.search(r"next\s*50", name_b, re.I)
            )
            both_sensex = bool(re.search(r"sensex", name_a, re.I) and re.search(r"sensex", name_b, re.I))

            score = round(jaccard * 65 + (25 if same_cat else 0) + (10 if same_amc else 0))
            if both_nifty50 or both_sensex:
                score = max(score, 95)
            score = min(99, score)
            if score >= 45:
                reasons: List[str] = []
                if both_nifty50 or both_sensex:
                    reasons.append("Same underlying benchmark index")
                if same_cat:
                    reasons.append(f"Same category ({a.get('category')})")
                if same_amc:
                    reasons.append(f"Same AMC ({a.get('amc_name')})")
                if shared:
                    reasons.append(f"Shared strategy keywords: {', '.join(shared[:3])}")
                pairs.append(
                    {
                        "schemeA": name_a,
                        "schemeB": name_b,
                        "overlapScorePct": score,
                        "reason": " · ".join(reasons),
                    }
                )
    pairs.sort(key=lambda x: x["overlapScorePct"], reverse=True)

    amc_map: Dict[str, float] = {}
    cat_map: Dict[str, float] = {}
    for f in valid:
        val = max(0.0, float(f.get("current_value") if f.get("current_value") is not None else (f.get("invested_amount") or 0)))
        amc = str(f.get("amc_name") or "Unspecified AMC").strip() or "Unspecified AMC"
        cat = str(f.get("category") or "Other").strip() or "Other"
        amc_map[amc] = amc_map.get(amc, 0.0) + val
        cat_map[cat] = cat_map.get(cat, 0.0) + val

    def _to_conc(m: Dict[str, float], key_name: str) -> List[Dict[str, Any]]:
        rows = [
            {
                key_name: k,
                "value": round(val * 100.0) / 100.0,
                "weightPct": round((val / total_value) * 1000.0) / 10.0 if total_value > 0 else 0.0,
            }
            for k, val in m.items()
        ]
        rows.sort(key=lambda x: x["value"], reverse=True)
        return rows

    return {
        "fundCount": len(valid),
        "pairs": pairs[:12],
        "redundantPairCount": len([p for p in pairs if p["overlapScorePct"] >= 70]),
        "amcConcentration": _to_conc(amc_map, "amc"),
        "categoryConcentration": _to_conc(cat_map, "category"),
    }


def compare_portfolio_against_benchmark(
    portfolio_return_pct: float, benchmark_id: str = "NIFTY_50_TRI"
) -> Dict[str, Any]:
    bench = next((b for b in REFERENCE_BENCHMARKS if b["id"] == benchmark_id), REFERENCE_BENCHMARKS[0])
    excess = round((float(portfolio_return_pct) - float(bench["annualCagrPct"])) * 100.0) / 100.0
    return {
        "portfolioReturnPct": round(float(portfolio_return_pct) * 100.0) / 100.0,
        "benchmarkName": bench["name"],
        "benchmarkReferenceAnnualPct": bench["annualCagrPct"],
        "excessReturnPct": excess,
        "outperforming": excess >= 0,
        "disclaimer": (
            "Comparison uses static long-term annualized reference benchmarks rather than live "
            "daily TRI point-in-time index feeds."
        ),
    }


class PortfolioEngine(BaseCalculator):
    CALCULATION_TYPE = "PORTFOLIO"
    ENGINE_VERSION = "1.0.0"
    FORMULA_VERSION = "PORTFOLIO_FIFO_XIRR-2.1.0"

    def calculate(self, inputs: Dict[str, Any], context: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        """
        Inputs:
            holdings: List of unified holdings with purchase dates and amounts
            transactions: List of dated buy/sell/dividend cash flows
            current_valuation: Total current portfolio value
            initial_date: Optional start date for portfolio CAGR
            currency: Preferred currency
        """
        holdings: List[Dict[str, Any]] = inputs.get("holdings", [])
        transactions: List[Dict[str, Any]] = inputs.get("transactions", [])
        current_valuation_in = inputs.get("current_valuation")
        preferred_currency: str = validate_currency_code(inputs.get("currency", DEFAULT_CURRENCY))
        eval_today: date = parse_iso_date(inputs.get("valuation_date")) or today_ist()

        total_invested = Decimal("0.00")
        computed_current_value = Decimal("0.00")
        earliest_buy_date: Optional[date] = None

        holding_summaries = []
        open_holding_records: List[Tuple[Decimal, set]] = []

        unpriced_holdings_count = 0

        # 1. Holdings Valuation & Weighted Average Buy Price
        for h in holdings:
            qty_raw = h.get("quantity") if h.get("quantity") is not None else h.get("units", 0)
            avg_raw = (
                h.get("avg_price")
                if h.get("avg_price") is not None
                else (h.get("avg_buy_price") if h.get("avg_buy_price") is not None else h.get("avg_nav", 0))
            )
            cur_raw = h.get("current_price") if h.get("current_price") is not None else h.get("current_nav", 0)

            qty = to_decimal(qty_raw)
            avg_p = to_decimal(avg_raw)
            cur_p = to_decimal(cur_raw)
            is_price_fallback = False
            if cur_p <= Decimal("0"):
                cur_p = avg_p
                if qty > Decimal("0"):
                    is_price_fallback = True
                    unpriced_holdings_count += 1

            inv = to_decimal(h.get("invested_amount", 0))
            if qty <= Decimal("0"):
                # Exited zero-quantity holding carries zero open cost basis
                inv = Decimal("0.00")
            elif inv <= Decimal("0"):
                inv = qty * avg_p

            if qty <= Decimal("0"):
                val = Decimal("0.00")
            elif is_price_fallback and h.get("current_value") is not None and to_decimal(h.get("current_value", 0)) > Decimal("0"):
                val = to_decimal(h.get("current_value", 0))
                cur_p = val / qty
                is_price_fallback = False
                unpriced_holdings_count = max(0, unpriced_holdings_count - 1)
            else:
                val = qty * cur_p

            total_invested += inv
            computed_current_value += val

            if qty > Decimal("0") and inv > Decimal("0"):
                h_keys = {
                    str(v).strip().upper()
                    for v in (
                        h.get("isin"),
                        h.get("symbol_or_scheme"),
                        h.get("symbol"),
                        h.get("scheme_name"),
                        h.get("scheme_code"),
                        h.get("name"),
                    )
                    if v is not None and str(v).strip()
                }
                open_holding_records.append((inv, h_keys))

            # Earliest date tracking and centralized statutory holding-period tax status
            p_date = parse_iso_date(h.get("purchase_date") or h.get("created_at"))
            tax_horizon = classify_holding_tax_horizon(h, eval_dt=eval_today)
            days_held = tax_horizon["days_held"]
            tax_status = tax_horizon["tax_holding_status"]
            days_to_ltcg = tax_horizon["days_to_ltcg"]
            if p_date and (earliest_buy_date is None or p_date < earliest_buy_date):
                earliest_buy_date = p_date

            unrealized = val - inv
            ret_pct = safe_percentage(unrealized, inv) if inv > Decimal("0") else Decimal("0.00")
            ret_pct_defined = float(ret_pct) if inv > Decimal("0") else None
            ret_status = CalculationStatus.VALID if inv > Decimal("0") else CalculationStatus.ZERO_DENOMINATOR

            holding_summaries.append({
                "symbol": str(h.get("symbol") or h.get("scheme_name") or h.get("name") or ""),
                "asset_class": str(h.get("asset_class") or h.get("type") or "equity").strip().lower(),
                "quantity": str(quantize_units(qty)),
                "weighted_avg_price": str(quantize_currency(avg_p)),
                "current_price": str(quantize_currency(cur_p)),
                "invested_amount": str(quantize_currency(inv)),
                "current_value": str(quantize_currency(val)),
                "unrealized_pnl": str(quantize_currency(unrealized)),
                "return_percent": float(ret_pct),
                "return_percent_defined": ret_pct_defined,
                "return_status": ret_status,
                "is_price_fallback": is_price_fallback,
                "days_held": days_held,
                "tax_holding_status": tax_status,
                "days_to_ltcg": days_to_ltcg,
                "tax_rule_applied": tax_horizon.get("rule"),
            })

        final_portfolio_value = to_decimal(current_valuation_in) if current_valuation_in is not None else computed_current_value

        # 2. Construct Dated XIRR Cash Flows & Accounting Totals (Contributions, Dividends, Charges, Withdrawals, FIFO Realized P&L)
        cash_flows: List[Tuple[date, Decimal]] = []
        dividends_interest = Decimal("0.00")
        total_charges = Decimal("0.00")
        total_withdrawals = Decimal("0.00")
        total_contributions = Decimal("0.00")
        backed_holding_keys: set = set()
        anonymous_buy_total = Decimal("0.00")

        buy_types = ("BUY", "SIP", "INVESTMENT", "PURCHASE", "SWITCH_IN", "RIGHTS", "MERGER_IN", "DEMERGER_IN", "DIVIDEND_REINVEST", "DRIP")
        contribution_types = ("CONTRIBUTION", "DEPOSIT", "TOP_UP", "CASH_IN", "CAPITAL_IN")
        sell_types = ("SELL", "REDEEM", "SWP", "SWITCH_OUT", "MATURITY_REDEMPTION")
        withdrawal_types = ("WITHDRAWAL", "CASH_OUT", "PAYOUT", "CAPITAL_OUT")
        income_types = ("DIVIDEND", "COUPON_PAYOUT", "INTEREST")
        charge_types = ("CHARGE", "CHARGES", "FEE", "FEES", "BROKERAGE", "AMC", "STT", "STAMP_DUTY", "TAX", "TAXES", "DP_CHARGE")

        zero_amt_sell_incomplete = False
        negative_qty_incomplete = False
        undated_capital_tx_count = 0
        dated_tx_rows: List[Tuple[date, int, int, str, Dict[str, Any], Decimal, Decimal, Decimal]] = []
        for idx, tx in enumerate(transactions):
            t_type = str(tx.get("type") or tx.get("tx_type") or "").upper()
            amt = to_decimal(tx.get("amount") or tx.get("total_amount") or 0)
            qty = to_decimal(tx.get("quantity") if tx.get("quantity") is not None else tx.get("units", 0))
            unit_px = to_decimal(tx.get("price") or tx.get("price_or_nav") or tx.get("nav") or 0)
            base_charges = (
                tx.get("charges")
                if tx.get("charges") is not None
                else (
                    tx.get("brokerage_charges")
                    if tx.get("brokerage_charges") is not None
                    else (tx.get("brokerage") if tx.get("brokerage") is not None else tx.get("stamp_duty"))
                )
            )
            charges = to_decimal(base_charges or 0) + to_decimal(tx.get("taxes") or 0)
            if amt <= Decimal("0") and qty > Decimal("0") and unit_px > Decimal("0"):
                amt = qty * unit_px

            d_val = parse_iso_date(tx.get("transaction_date") or tx.get("tx_date") or tx.get("date"))

            if t_type in charge_types:
                tx_charge = max(Decimal("0.00"), amt) + charges
                total_charges += tx_charge
                if d_val and tx_charge > Decimal("0"):
                    cash_flows.append((d_val, -tx_charge))
                    if earliest_buy_date is None or d_val < earliest_buy_date:
                        earliest_buy_date = d_val
                continue

            if (t_type in buy_types or t_type in sell_types) and qty < Decimal("0"):
                negative_qty_incomplete = True
                continue

            total_charges += charges
            if not d_val:
                if t_type in income_types and amt > Decimal("0"):
                    dividends_interest += amt
                elif t_type in buy_types or t_type in sell_types or t_type in ("SPLIT", "BONUS"):
                    undated_capital_tx_count += 1
                continue

            tx_keys = {
                str(v).strip().upper()
                for v in (
                    tx.get("isin"),
                    tx.get("symbol_or_scheme"),
                    tx.get("symbol"),
                    tx.get("scheme_name"),
                    tx.get("scheme_code"),
                    tx.get("name"),
                )
                if v is not None and str(v).strip()
            }

            if t_type == "SPLIT":
                dated_tx_rows.append((d_val, 0, idx, t_type, tx, max(Decimal("0"), amt), qty, charges))
                if charges > Decimal("0"):
                    cash_flows.append((d_val, -charges))
                continue
            if t_type == "BONUS":
                dated_tx_rows.append((d_val, 1, idx, t_type, tx, max(Decimal("0"), amt), qty, charges))
                if tx_keys:
                    backed_holding_keys.update(tx_keys)
                if charges > Decimal("0"):
                    cash_flows.append((d_val, -charges))
                continue
            if t_type in ("DEMERGER", "MERGER_OUT"):
                dated_tx_rows.append((d_val, 1 if t_type == "DEMERGER" else 3, idx, t_type, tx, max(Decimal("0"), amt), qty, charges))
                if charges > Decimal("0"):
                    cash_flows.append((d_val, -charges))
                continue
            if amt <= Decimal("0"):
                if t_type in sell_types and qty > Decimal("0"):
                    zero_amt_sell_incomplete = True
                if charges > Decimal("0"):
                    cash_flows.append((d_val, -charges))
                continue
            if earliest_buy_date is None or d_val < earliest_buy_date:
                earliest_buy_date = d_val

            if t_type == "DEMERGER":
                ratio = to_decimal(tx.get("cost_split_ratio") or tx.get("split_ratio") or tx.get("ratio") or 0)
                if Decimal("0") < ratio < Decimal("1") and fifo_lots[instr_key]:
                    retain_factor = Decimal("1") - ratio
                    for lot in fifo_lots[instr_key]:
                        lot[1] = lot[1] * retain_factor
                        lot[2] = lot[2] * retain_factor
                continue
            if t_type == "MERGER_OUT":
                remaining = qty
                lots = fifo_lots[instr_key]
                while remaining > Decimal("0.000001") and lots:
                    lot = lots[0]
                    take = min(remaining, lot[0])
                    lot[0] -= take
                    remaining -= take
                    if lot[0] <= Decimal("0.000001"):
                        lots.pop(0)
                continue
            if t_type in buy_types:
                cash_flows.append((d_val, -(amt + charges)))
                total_contributions += amt
                dated_tx_rows.append((d_val, 2, idx, t_type, tx, amt, qty, charges))
                if tx_keys:
                    backed_holding_keys.update(tx_keys)
                else:
                    anonymous_buy_total += amt
            elif t_type in contribution_types:
                cash_flows.append((d_val, -(amt + charges)))
                total_contributions += amt
            elif t_type in sell_types:
                net_inflow = amt - charges
                if net_inflow != Decimal("0"):
                    cash_flows.append((d_val, net_inflow))
                total_withdrawals += amt
                dated_tx_rows.append((d_val, 3, idx, t_type, tx, amt, qty, charges))
            elif t_type in withdrawal_types:
                net_inflow = amt - charges
                if net_inflow != Decimal("0"):
                    cash_flows.append((d_val, net_inflow))
                total_withdrawals += amt
            elif t_type in income_types:
                net_inflow = amt - charges
                if net_inflow != Decimal("0"):
                    cash_flows.append((d_val, net_inflow))
                dividends_interest += amt

        # FIFO Realized P&L calculation across dated transaction ledger
        fifo_lots: Dict[str, List[List[Decimal]]] = defaultdict(list)
        alias_to_bucket: Dict[str, str] = {}
        realized_pnl = Decimal("0.00")
        matched_fifo_charges = Decimal("0.00")
        realized_pnl_incomplete = (
            zero_amt_sell_incomplete or negative_qty_incomplete or undated_capital_tx_count > 0
        )
        sell_exceeded_lots = False
        dated_tx_rows.sort(key=lambda r: (r[0], r[1], r[2]))

        def _resolve_fifo_bucket(tx_obj: Dict[str, Any]) -> str:
            ordered_keys = [
                str(v).strip().upper()
                for v in (
                    tx_obj.get("isin"),
                    tx_obj.get("symbol_or_scheme"),
                    tx_obj.get("symbol"),
                    tx_obj.get("name"),
                    tx_obj.get("scheme_name"),
                    tx_obj.get("scheme_code"),
                )
                if v is not None and str(v).strip()
            ]
            if not ordered_keys:
                return "DEFAULT"
            matched_buckets = [alias_to_bucket[k] for k in ordered_keys if k in alias_to_bucket]
            canonical = matched_buckets[0] if matched_buckets else ordered_keys[0]
            for old_b in set(matched_buckets):
                if old_b != canonical:
                    if fifo_lots.get(old_b):
                        fifo_lots[canonical].extend(fifo_lots.pop(old_b))
                    for k_map, v_map in list(alias_to_bucket.items()):
                        if v_map == old_b:
                            alias_to_bucket[k_map] = canonical
            for k in ordered_keys:
                alias_to_bucket[k] = canonical
            return canonical

        for _, _, _, t_type, tx, amt, qty, charges in dated_tx_rows:
            instr_key = _resolve_fifo_bucket(tx)
            if t_type == "BONUS" and qty > Decimal("0"):
                fifo_lots[instr_key].append([qty, Decimal("0"), Decimal("0")])
                continue
            if t_type == "SPLIT":
                ratio = to_decimal(tx.get("split_ratio") or tx.get("ratio") or 0)
                lots = fifo_lots[instr_key]
                if ratio <= Decimal("0") and qty > Decimal("0") and lots:
                    open_qty = sum((lot[0] for lot in lots), Decimal("0"))
                    if open_qty > Decimal("0"):
                        ratio = (open_qty + qty) / open_qty
                if ratio > Decimal("0") and lots:
                    for lot in lots:
                        lot[0] = lot[0] * ratio
                        lot[1] = lot[1] / ratio
                        lot[2] = lot[2] / ratio
                continue
            if t_type == "DEMERGER":
                ratio = to_decimal(tx.get("cost_split_ratio") or tx.get("split_ratio") or tx.get("ratio") or 0)
                if Decimal("0") < ratio < Decimal("1") and fifo_lots[instr_key]:
                    retain_factor = Decimal("1") - ratio
                    for lot in fifo_lots[instr_key]:
                        lot[1] = lot[1] * retain_factor
                        lot[2] = lot[2] * retain_factor
                continue
            if t_type == "MERGER_OUT":
                remaining = qty
                lots = fifo_lots[instr_key]
                while remaining > Decimal("0.000001") and lots:
                    lot = lots[0]
                    take = min(remaining, lot[0])
                    lot[0] -= take
                    remaining -= take
                    if lot[0] <= Decimal("0.000001"):
                        lots.pop(0)
                continue
            if t_type in buy_types:
                if qty > Decimal("0"):
                    unit_cost = (amt + charges) / qty
                    buy_charge_per_unit = charges / qty
                    fifo_lots[instr_key].append([qty, unit_cost, buy_charge_per_unit])
            elif t_type in sell_types:
                if qty <= Decimal("0"):
                    realized_pnl_incomplete = True
                    continue
                proceeds_per_unit = amt / qty
                charges_per_unit = charges / qty
                remaining = qty
                lots = fifo_lots[instr_key]
                while remaining > Decimal("0.000001") and lots:
                    lot = lots[0]
                    take = min(remaining, lot[0])
                    realized_pnl += (proceeds_per_unit - lot[1] - charges_per_unit) * take
                    matched_fifo_charges += (lot[2] + charges_per_unit) * take
                    lot[0] -= take
                    remaining -= take
                    if lot[0] <= Decimal("0.000001"):
                        lots.pop(0)
                if remaining > Decimal("0.0001"):
                    realized_pnl_incomplete = True
                    sell_exceeded_lots = True

        unmatched_open_invested = Decimal("0.00")
        for h_inv, h_keys in open_holding_records:
            if not (h_keys & backed_holding_keys):
                unmatched_open_invested += h_inv
        unbacked_open_invested = max(Decimal("0.00"), unmatched_open_invested - anonymous_buy_total)
        total_capital_invested = total_contributions + unbacked_open_invested

        distinct_tx_dates = {dt for dt, _ in cash_flows}
        has_withdrawals_or_payouts = any(amt > Decimal("0") for _, amt in cash_flows)
        has_irregular_cashflows = len(distinct_tx_dates) > 1 or has_withdrawals_or_payouts

        # 3. CAGR Calculation (strictly applicable only for single-date lump-sum investments without irregular cash flows)
        cagr_rate: Optional[Decimal] = None
        cagr_applicable = not has_irregular_cashflows
        cagr_inapplicable_reason: Optional[str] = (
            "IRREGULAR_CASHFLOWS_USE_XIRR" if has_irregular_cashflows else None
        )
        portfolio_years = Decimal("0.00")
        if earliest_buy_date:
            today = eval_today
            days_held_portfolio = (today - earliest_buy_date).days
            if days_held_portfolio > 0:
                portfolio_years = _exact_calendar_years(earliest_buy_date, today)
            if cagr_applicable and total_invested > Decimal("0") and final_portfolio_value > Decimal("0") and days_held_portfolio >= 30:
                cagr_rate = calculate_cagr(total_invested, final_portfolio_value, portfolio_years)

        # If no explicit buy/contribution cash flows provided, use unbacked open holdings as initial investments
        if total_contributions == Decimal("0") and earliest_buy_date and unbacked_open_invested > Decimal("0"):
            cash_flows.append((earliest_buy_date, -unbacked_open_invested))

        # Terminal current value today
        if final_portfolio_value > Decimal("0"):
            cash_flows.append((eval_today, final_portfolio_value))

        xirr_diag = (
            calculate_xirr_with_status(cash_flows)
            if len(cash_flows) >= 2
            else {"rate": None, "status": "INVALID_CASHFLOWS", "npv_residual": None, "multiple_roots": False}
        )
        xirr_rate = xirr_diag["rate"]

        # 4. Complete Cash-Flow Reconciled Return & Unrealized/Realized Gain Separation
        unrealized_pnl = final_portfolio_value - total_invested
        if sell_exceeded_lots:
            reconciliation_mode = "INCOMPLETE_COST_BASIS"
            unmatched_and_standalone_charges = max(Decimal("0.00"), total_charges - quantize_currency(matched_fifo_charges))
            total_pnl = unrealized_pnl + realized_pnl + dividends_interest - unmatched_and_standalone_charges
        else:
            if total_contributions > Decimal("0") and unbacked_open_invested == Decimal("0"):
                reconciliation_mode = "COMPLETE_CASHFLOW_HISTORY"
            elif total_contributions > Decimal("0"):
                reconciliation_mode = "MIXED_HOLDINGS_AND_CASHFLOWS"
            else:
                reconciliation_mode = "HOLDINGS_SNAPSHOT_ONLY"
            total_pnl = (
                final_portfolio_value
                + total_withdrawals
                + dividends_interest
                - total_capital_invested
                - total_charges
            )
        abs_ret_diag = percentage_with_status(
            total_pnl,
            total_capital_invested if total_capital_invested > Decimal("0") else Decimal("0"),
        )
        absolute_return_pct = (
            abs_ret_diag["value"]
            if abs_ret_diag["status"] == CalculationStatus.VALID
            else Decimal("0.00")
        )
        absolute_return_status = (
            CalculationStatus.INCOMPLETE_COST_BASIS
            if sell_exceeded_lots
            else (
                CalculationStatus.STALE_MARKET_DATA
                if unpriced_holdings_count > 0
                else abs_ret_diag["status"]
            )
        )
        absolute_return_percent_defined = (
            float(abs_ret_diag["value"])
            if absolute_return_status == CalculationStatus.VALID and abs_ret_diag["value"] is not None
            else None
        )

        # 5. Top Winners & Laggards Attribution
        sorted_by_pnl = sorted(holding_summaries, key=lambda x: Decimal(x["unrealized_pnl"]), reverse=True)
        top_winners = [h for h in sorted_by_pnl if Decimal(h["unrealized_pnl"]) > Decimal("0.00")][:3]
        top_laggards = [h for h in reversed(sorted_by_pnl) if Decimal(h["unrealized_pnl"]) < Decimal("0.00")][:3]

        # 6. Concentration Analysis (Herfindahl-Hirschman Index), Asset Allocation & Tax Harvesting Signals
        hhi_score = Decimal("0.00")
        effective_bets = Decimal("0.00")
        concentration_tier = "WELL_DIVERSIFIED"
        single_position_risk_alerts: List[Dict[str, Any]] = []
        asset_class_map: Dict[str, Dict[str, Decimal]] = defaultdict(
            lambda: {"invested": Decimal("0.00"), "current_value": Decimal("0.00"), "pnl": Decimal("0.00")}
        )

        holdings_total_value = sum((Decimal(h["current_value"]) for h in holding_summaries), Decimal("0.00"))
        denom_value = holdings_total_value if holdings_total_value > Decimal("0.00") else final_portfolio_value
        if denom_value > Decimal("0.00") and holding_summaries:
            weights = [(Decimal(h["current_value"]) / denom_value) * Decimal("100.00") for h in holding_summaries]
            hhi_score = quantize_currency(sum(w * w for w in weights))
            sum_sq_dec = sum((w / Decimal("100.00")) ** 2 for w in weights)
            effective_bets = quantize_currency(Decimal("1.00") / sum_sq_dec) if sum_sq_dec > Decimal("0.00") else Decimal(str(len(weights)))

            if hhi_score > Decimal("2500.00"):
                concentration_tier = "HEAVILY_CONCENTRATED"
            elif hhi_score >= Decimal("1500.00"):
                concentration_tier = "MODERATELY_CONCENTRATED"

            for h, w in zip(holding_summaries, weights):
                ac = str(h.get("asset_class") or "equity")
                asset_class_map[ac]["invested"] += Decimal(h["invested_amount"])
                asset_class_map[ac]["current_value"] += Decimal(h["current_value"])
                asset_class_map[ac]["pnl"] += Decimal(h["unrealized_pnl"])
                if len(holding_summaries) >= 2 and w >= Decimal("25.00"):
                    single_position_risk_alerts.append({
                        "symbol": h["symbol"],
                        "weight_percent": float(quantize_currency(w)),
                        "severity": "HIGH" if w >= Decimal("40.00") else "MEDIUM",
                        "recommendation": f"Consider trimming {h['symbol']} ({float(quantize_currency(w)):.1f}% weight) below 25% to reduce single-asset concentration risk.",
                    })

        asset_class_allocation = []
        for ac, totals in sorted(asset_class_map.items(), key=lambda kv: kv[1]["current_value"], reverse=True):
            wt = safe_percentage(totals["current_value"], denom_value) if denom_value > Decimal("0.00") else Decimal("0.00")
            asset_class_allocation.append({
                "asset_class": ac,
                "invested_amount": str(quantize_currency(totals["invested"])),
                "current_value": str(quantize_currency(totals["current_value"])),
                "unrealized_pnl": str(quantize_currency(totals["pnl"])),
                "weight_percent": float(wt),
            })

        # Tax-Loss & ₹1.25L Annual LTCG Exemption Harvesting Signals
        ltcg_gains = Decimal("0.00")
        stcl_losses = Decimal("0.00")
        ltcl_losses = Decimal("0.00")
        harvest_candidates: List[Dict[str, Any]] = []
        for h in holding_summaries:
            upnl = Decimal(h["unrealized_pnl"])
            status = str(h.get("tax_holding_status") or "UNKNOWN")
            if status in ("LTCG_QUALIFIED", "LTCG") and upnl > Decimal("0.00"):
                ltcg_gains += upnl
                harvest_candidates.append({
                    "symbol": h["symbol"],
                    "action": "HARVEST_LTCG_EXEMPTION",
                    "unrealized_pnl": str(quantize_currency(upnl)),
                    "tax_holding_status": status,
                    "rationale": "Eligible for ₹1.25L annual Section 112A LTCG tax-free step-up.",
                })
            elif status in ("STCG_ACTIVE", "STCG") and upnl < Decimal("0.00"):
                stcl_losses += abs(upnl)
                harvest_candidates.append({
                    "symbol": h["symbol"],
                    "action": "HARVEST_STCL_OFFSET",
                    "unrealized_pnl": str(quantize_currency(upnl)),
                    "tax_holding_status": status,
                    "rationale": "Short-term loss can offset both STCG (20%) and LTCG (12.5%).",
                })
            elif status in ("LTCG_QUALIFIED", "LTCG") and upnl < Decimal("0.00"):
                ltcl_losses += abs(upnl)
                harvest_candidates.append({
                    "symbol": h["symbol"],
                    "action": "HARVEST_LTCL_OFFSET",
                    "unrealized_pnl": str(quantize_currency(upnl)),
                    "tax_holding_status": status,
                    "rationale": "Long-term loss can offset taxable LTCG (12.5%).",
                })

        harvest_candidates.sort(key=lambda c: abs(Decimal(c["unrealized_pnl"])), reverse=True)
        ltcg_free_headroom = min(ltcg_gains, Decimal("125000.00"))
        ac_concentration = asset_class_concentration(asset_class_allocation, denom_value)

        portfolio_calc_status = (
            CalculationStatus.INCOMPLETE_COST_BASIS
            if sell_exceeded_lots
            else (
                CalculationStatus.STALE_MARKET_DATA
                if unpriced_holdings_count > 0
                else (
                    CalculationStatus.ZERO_DENOMINATOR
                    if total_capital_invested <= Decimal("0")
                    else CalculationStatus.VALID
                )
            )
        )
        cagr_status = (
            CalculationStatus.VALID
            if cagr_rate is not None
            else (
                CalculationStatus.INVALID_INPUT
                if cagr_inapplicable_reason
                else (
                    CalculationStatus.ZERO_DENOMINATOR
                    if total_invested <= Decimal("0") or portfolio_years <= Decimal("0")
                    else CalculationStatus.MISSING_INPUT
                )
            )
        )

        result: Dict[str, Any] = {
            "currency": preferred_currency,
            "calculation_status": portfolio_calc_status,
            "metric_statuses": {
                "absolute_return": absolute_return_status,
                "cagr": cagr_status,
                "xirr": (
                    CalculationStatus.VALID
                    if xirr_diag["status"] == "CONVERGED"
                    else xirr_diag["status"]
                ),
                "realized_pnl": (
                    CalculationStatus.INCOMPLETE_COST_BASIS
                    if realized_pnl_incomplete
                    else CalculationStatus.VALID
                ),
                "market_valuation": (
                    CalculationStatus.STALE_MARKET_DATA
                    if unpriced_holdings_count > 0
                    else CalculationStatus.VALID
                ),
            },
            "total_invested": str(quantize_currency(total_invested)),
            "total_contributions": str(quantize_currency(total_contributions)),
            "total_capital_invested": str(quantize_currency(total_capital_invested)),
            "current_valuation": str(quantize_currency(final_portfolio_value)),
            "total_pnl": str(quantize_currency(total_pnl)),
            "unrealized_pnl": str(quantize_currency(unrealized_pnl)),
            "realized_pnl": str(quantize_currency(realized_pnl)),
            "realized_pnl_incomplete": realized_pnl_incomplete,
            "undated_transactions_count": undated_capital_tx_count,
            "review_required": realized_pnl_incomplete or unpriced_holdings_count > 0,
            "dividends_interest": str(quantize_currency(dividends_interest)),
            "total_charges": str(quantize_currency(total_charges)),
            "total_withdrawals": str(quantize_currency(total_withdrawals)),
            "absolute_return_percent": float(absolute_return_pct),
            "absolute_return_percent_defined": absolute_return_percent_defined,
            "absolute_return_status": absolute_return_status,
            "cashflow_reconciliation": {
                "total_contributions": str(quantize_currency(total_contributions)),
                "unbacked_open_invested": str(quantize_currency(unbacked_open_invested)),
                "total_capital_invested": str(quantize_currency(total_capital_invested)),
                "total_withdrawals_and_proceeds": str(quantize_currency(total_withdrawals)),
                "dividends_and_interest": str(quantize_currency(dividends_interest)),
                "total_charges": str(quantize_currency(total_charges)),
                "ending_valuation": str(quantize_currency(final_portfolio_value)),
                "realized_pnl": str(quantize_currency(realized_pnl)),
                "unrealized_pnl": str(quantize_currency(unrealized_pnl)),
                "reconciled_total_pnl": str(quantize_currency(total_pnl)),
                "net_cash_outflow": str(
                    quantize_currency(total_capital_invested + total_charges - total_withdrawals - dividends_interest)
                ),
                "reconciliation_mode": reconciliation_mode,
                "realized_pnl_incomplete": realized_pnl_incomplete,
            },
            "portfolio_holding_years": float(quantize_currency(portfolio_years)),
            "cagr_percent": float(cagr_rate * Decimal("100")) if cagr_rate is not None else None,
            "cagr_applicable": cagr_applicable,
            "cagr_inapplicable_reason": cagr_inapplicable_reason,
            "xirr_percent": float(xirr_rate * Decimal("100")) if xirr_rate is not None else None,
            "xirr_status": xirr_diag["status"],
            "xirr_npv_residual": xirr_diag["npv_residual"],
            "xirr_multiple_roots": xirr_diag["multiple_roots"],
            "holdings_count": len(holdings),
            "unpriced_holdings_count": unpriced_holdings_count,
            "performance_attribution": {
                "top_winners": top_winners,
                "top_laggards": top_laggards,
                "profitable_holdings_count": len([h for h in holding_summaries if Decimal(h["unrealized_pnl"]) > Decimal("0.00")]),
                "loss_making_holdings_count": len([h for h in holding_summaries if Decimal(h["unrealized_pnl"]) < Decimal("0.00")]),
            },
            "concentration_analytics": {
                "herfindahl_index_hhi": float(hhi_score),
                "effective_number_of_bets": float(effective_bets),
                "concentration_tier": concentration_tier,
                "single_position_risk_alerts": single_position_risk_alerts,
            },
            "asset_class_allocation": asset_class_allocation,
            "asset_class_concentration": ac_concentration,
            "tax_harvesting_signals": {
                "ltcg_unrealized_gains": str(quantize_currency(ltcg_gains)),
                "ltcg_125k_exemption_harvestable": str(quantize_currency(ltcg_free_headroom)),
                "stcl_harvestable_losses": str(quantize_currency(stcl_losses)),
                "ltcl_harvestable_losses": str(quantize_currency(ltcl_losses)),
                "candidate_holdings": harvest_candidates[:8],
            },
            "holdings": holding_summaries,
            "cash_flows_count": len(cash_flows),
        }

        if inputs.get("sub_periods") is not None:
            result["twr"] = calculate_twr(
                inputs["sub_periods"],
                annualize=bool(inputs.get("annualize_twr", False)),
                years=inputs.get("twr_years"),
            )

        if inputs.get("modified_dietz_inputs") is not None:
            md_in = inputs["modified_dietz_inputs"]
            result["modified_dietz"] = calculate_modified_dietz(
                start_value=md_in.get("start_value", 0),
                end_value=md_in.get("end_value", final_portfolio_value),
                cash_flows=md_in.get("cash_flows", []),
                start_date=md_in.get("start_date"),
                end_date=md_in.get("end_date"),
            )

        if isinstance(inputs.get("mf_funds"), list):
            result["mf_overlap"] = analyze_mutual_fund_overlap(inputs["mf_funds"])

        if inputs.get("benchmark_return_pct") is not None or inputs.get("benchmark_id") is not None:
            raw_bench_ret = inputs.get("benchmark_return_pct")
            effective_bench_ret = (
                float(raw_bench_ret)
                if raw_bench_ret is not None
                else (
                    float(xirr_rate * Decimal("100"))
                    if xirr_rate is not None
                    else float(absolute_return_pct)
                )
            )
            result["benchmark_comparison"] = compare_portfolio_against_benchmark(
                effective_bench_ret,
                str(inputs.get("benchmark_id") or "NIFTY_50_TRI"),
            )

        return result
