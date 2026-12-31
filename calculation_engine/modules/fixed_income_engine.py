"""
Financial Calculation Engine - Fixed Income & Bond Analytics Engine
Computes deterministic Yield to Maturity (YTM), Macaulay/Modified Duration,
Accrued Interest (30/360 and Actual/Actual), Coupon & Maturity Calendar,
and Fixed Deposit (FD) maturity & reinvestment projections.
"""

import math
from datetime import date
from decimal import Decimal
from typing import Any, Dict, List, Optional, Union

from ..core.base_calculator import BaseCalculator
from ..core.exceptions import OutOfRangeFinancialValueError
from ..core.precision import (
    DEFAULT_CURRENCY,
    quantize_currency,
    to_decimal,
)
from ..core.validators import parse_iso_date, today_ist, validate_currency_code


def _round2(val: Any) -> float:
    return float(quantize_currency(to_decimal(val)))


def _pow_decimal(base: Decimal, exp: Decimal) -> Decimal:
    """Computes base ** exp cleanly in Decimal arithmetic for fractional exponents."""
    if exp == Decimal("0"):
        return Decimal("1")
    if base <= Decimal("0"):
        return Decimal("0")
    return (exp * base.ln()).exp()


def _require_finite_decimal(val: Any, field_name: str) -> Decimal:
    dec = to_decimal(val, strict=True)
    if not dec.is_finite():
        raise OutOfRangeFinancialValueError(f"{field_name} must be finite")
    return dec


def _calculate_accrued_interest_dec(
    face_value: Union[Decimal, float, int, str],
    coupon_rate_pct: Union[Decimal, float, int, str],
    last_coupon_date: date,
    settlement_date: date,
    frequency_per_year: int = 2,
    day_count: str = "ACTUAL_ACTUAL",
) -> tuple[Decimal, int, str]:
    """Pure Decimal accrued interest computation without intermediate float conversion."""
    face_dec = _require_finite_decimal(face_value, "face_value")
    rate_dec = _require_finite_decimal(coupon_rate_pct, "coupon_rate_pct")
    if settlement_date <= last_coupon_date or face_dec <= Decimal("0") or rate_dec <= Decimal("0"):
        return Decimal("0"), 0, day_count

    freq = max(1, min(12, frequency_per_year))
    annual_coupon = face_dec * (rate_dec / Decimal("100"))
    period_coupon = annual_coupon / Decimal(freq)

    if day_count.upper() == "30_360":
        d1 = min(30, last_coupon_date.day)
        d2 = 30 if (settlement_date.day == 31 and d1 == 30) else min(30, settlement_date.day)
        days_360 = (
            (settlement_date.year - last_coupon_date.year) * 360
            + (settlement_date.month - last_coupon_date.month) * 30
            + (d2 - d1)
        )
        period_days = Decimal("360") / Decimal(freq)
        accrued = period_coupon * (Decimal(max(0, days_360)) / period_days)
        return accrued, max(0, days_360), "30_360"

    next_coupon = _add_months(last_coupon_date, 12 // freq)
    period_days = Decimal(max(1, (next_coupon - last_coupon_date).days))
    days_elapsed = max(0, (settlement_date - last_coupon_date).days)
    accrued = period_coupon * min(Decimal("1"), Decimal(days_elapsed) / period_days)
    return accrued, days_elapsed, "ACTUAL_ACTUAL"


def _add_months(d: date, months: int) -> date:
    total_m = (d.month - 1) + months
    yr = d.year + (total_m // 12)
    mo = (total_m % 12) + 1
    # Clamp day to end of month
    for day_try in (d.day, 30, 29, 28):
        try:
            return date(yr, mo, day_try)
        except ValueError:
            continue
    return date(yr, mo, 28)


def calculate_accrued_interest(
    face_value: Union[Decimal, float, int, str],
    coupon_rate_pct: Union[Decimal, float, int, str],
    last_coupon_date: date,
    settlement_date: date,
    frequency_per_year: int = 2,
    day_count: str = "ACTUAL_ACTUAL",
) -> Dict[str, Any]:
    """Computes bond accrued interest between last coupon and settlement date using Decimal arithmetic."""
    accrued, days_accrued, resolved_dc = _calculate_accrued_interest_dec(
        face_value,
        coupon_rate_pct,
        last_coupon_date,
        settlement_date,
        frequency_per_year,
        day_count,
    )
    return {
        "accrued_interest": _round2(accrued),
        "days_accrued": days_accrued,
        "day_count": resolved_dc,
    }


def solve_bond_ytm(
    clean_or_dirty_price: float,
    face_value: float,
    coupon_rate_pct: float,
    years_to_maturity: float,
    frequency_per_year: int = 2,
) -> Dict[str, Any]:
    """
    Safeguarded Newton-Raphson + bisection Yield to Maturity (YTM) solver.
    Returns annualized nominal YTM %, Macaulay duration, and Modified duration.
    """
    if clean_or_dirty_price <= 0 or face_value <= 0 or years_to_maturity <= 0:
        return {"ytm_pct": None, "macaulay_duration_years": None, "modified_duration_years": None, "status": "INVALID_INPUT"}

    freq = max(1, min(12, frequency_per_year))
    n_periods = max(1, int(round(years_to_maturity * freq)))
    c_per_period = (face_value * (coupon_rate_pct / 100.0)) / freq

    def pv_and_deriv(y_ann: float) -> tuple[float, float]:
        r = y_ann / freq
        if r <= -0.99:
            return float("inf"), float("-inf")
        pv = 0.0
        dpv = 0.0
        for t in range(1, n_periods + 1):
            cf = c_per_period + (face_value if t == n_periods else 0.0)
            disc = (1.0 + r) ** t
            pv += cf / disc
            dpv -= (t / freq) * cf / ((1.0 + r) ** (t + 1))
        return pv, dpv

    # Bisection bounds [-0.50, 2.00]
    lo, hi = -0.45, 2.00
    f_lo = pv_and_deriv(lo)[0] - clean_or_dirty_price
    f_hi = pv_and_deriv(hi)[0] - clean_or_dirty_price

    y = max(0.01, coupon_rate_pct / 100.0)
    for _ in range(80):
        pv, dpv = pv_and_deriv(y)
        diff = pv - clean_or_dirty_price
        if abs(diff) < 1e-6:
            break
        if abs(dpv) > 1e-9:
            cand = y - diff / dpv
            if lo < cand < hi:
                y = cand
                continue
        if f_lo * f_hi <= 0:
            mid = (lo + hi) / 2.0
            f_mid = pv_and_deriv(mid)[0] - clean_or_dirty_price
            if f_lo * f_mid <= 0:
                hi, f_hi = mid, f_mid
            else:
                lo, f_lo = mid, f_mid
            y = (lo + hi) / 2.0
        else:
            break

    r_final = y / freq
    mac_num = 0.0
    pv_total = 0.0
    for t in range(1, n_periods + 1):
        cf = c_per_period + (face_value if t == n_periods else 0.0)
        pv_t = cf / ((1.0 + r_final) ** t)
        pv_total += pv_t
        mac_num += (t / freq) * pv_t

    pv_final, _ = pv_and_deriv(y)
    residual_diff = abs(pv_final - clean_or_dirty_price)
    converged = math.isfinite(y) and math.isfinite(residual_diff) and residual_diff <= max(1e-3, abs(clean_or_dirty_price) * 1e-4)

    mac_dur = (mac_num / pv_total) if pv_total > 0 else years_to_maturity
    mod_dur = mac_dur / (1.0 + r_final) if (1.0 + r_final) > 0 else mac_dur

    return {
        "ytm_pct": round(y * 100.0, 3),
        "macaulay_duration_years": round(mac_dur, 3),
        "modified_duration_years": round(mod_dur, 3),
        "status": "CONVERGED" if converged else "NOT_CONVERGED",
    }


def _calculate_fd_maturity_dec(
    principal: Union[Decimal, float, int, str],
    annual_rate_pct: Union[Decimal, float, int, str],
    tenure_days: int,
    compounding_frequency: int = 4,
    reinvest_rate_pct: Optional[Union[Decimal, float, int, str]] = None,
    reinvest_years: int = 0,
    payout_method: str = "CUMULATIVE",
) -> Dict[str, Any]:
    """Pure Decimal Fixed Deposit computation; separates internal math from boundary float serialization."""
    principal_dec = _require_finite_decimal(principal, "principal")
    method = str(payout_method or "CUMULATIVE").strip().upper()
    if principal_dec <= Decimal("0") or tenure_days <= 0:
        return {
            "principal": Decimal("0"),
            "maturity_value": Decimal("0"),
            "interest_earned": Decimal("0"),
            "total_payout_received": Decimal("0"),
            "periodic_payout_amount": Decimal("0"),
            "payout_method": method,
            "compounding_applied": False,
            "reinvested_projected_value": None,
        }

    years = Decimal(tenure_days) / Decimal("365")
    r = max(Decimal("0"), _require_finite_decimal(annual_rate_pct, "annual_rate_pct")) / Decimal("100")

    if method != "CUMULATIVE":
        payout_freq = Decimal(12 if "MONTH" in method else (4 if "QUARTER" in method else 1))
        total_interest = principal_dec * r * years
        periodic_payout = (principal_dec * r) / payout_freq
        total_received = principal_dec + total_interest
        reinvested: Optional[Decimal] = None
        if reinvest_years > 0:
            raw_rr = reinvest_rate_pct if reinvest_rate_pct is not None else annual_rate_pct
            rr = max(Decimal("0"), _require_finite_decimal(raw_rr, "reinvest_rate_pct")) / Decimal("100")
            n = Decimal(max(1, compounding_frequency))
            reinvested = principal_dec * ((Decimal("1") + rr / n) ** (max(1, compounding_frequency) * reinvest_years))
        return {
            "principal": principal_dec,
            "maturity_value": principal_dec,
            "interest_earned": total_interest,
            "total_payout_received": total_received,
            "periodic_payout_amount": periodic_payout,
            "payout_method": method,
            "compounding_applied": False,
            "reinvested_projected_value": reinvested,
        }

    n_int = max(1, compounding_frequency)
    n_dec = Decimal(n_int)
    maturity = principal_dec * _pow_decimal(Decimal("1") + (r / n_dec), n_dec * years)
    reinvested_cum: Optional[Decimal] = None
    if reinvest_years > 0:
        raw_rr = reinvest_rate_pct if reinvest_rate_pct is not None else annual_rate_pct
        rr = max(Decimal("0"), _require_finite_decimal(raw_rr, "reinvest_rate_pct")) / Decimal("100")
        reinvested_cum = maturity * ((Decimal("1") + rr / n_dec) ** (n_int * reinvest_years))
    return {
        "principal": principal_dec,
        "maturity_value": maturity,
        "interest_earned": maturity - principal_dec,
        "total_payout_received": maturity,
        "periodic_payout_amount": Decimal("0"),
        "payout_method": "CUMULATIVE",
        "compounding_applied": True,
        "reinvested_projected_value": reinvested_cum,
    }


def _serialize_fd_maturity(raw: Dict[str, Any]) -> Dict[str, Any]:
    """Serializes Decimal FD output with explicit ROUND_HALF_UP paise quantization only at exit."""
    principal_dec: Decimal = raw["principal"]
    base: Dict[str, Any] = {
        **({"principal": _round2(principal_dec)} if principal_dec > Decimal("0") else {}),
        "maturity_value": _round2(raw["maturity_value"]),
        "interest_earned": _round2(raw["interest_earned"]),
        "total_payout_received": _round2(raw["total_payout_received"]),
        "periodic_payout_amount": _round2(raw["periodic_payout_amount"]),
        "payout_method": raw["payout_method"],
        "compounding_applied": raw["compounding_applied"],
    }
    if principal_dec > Decimal("0"):
        reinv = raw["reinvested_projected_value"]
        base["reinvested_projected_value"] = _round2(reinv) if reinv is not None else None
    return base


def calculate_fd_maturity(
    principal: Union[Decimal, float, int, str],
    annual_rate_pct: Union[Decimal, float, int, str],
    tenure_days: int,
    compounding_frequency: int = 4,
    reinvest_rate_pct: Optional[Union[Decimal, float, int, str]] = None,
    reinvest_years: int = 0,
    payout_method: str = "CUMULATIVE",
) -> Dict[str, Any]:
    """
    Computes Fixed Deposit maturity and interest projections.
    - CUMULATIVE: Interest compounds into principal and pays out at maturity.
    - MONTHLY_PAYOUT / QUARTERLY_PAYOUT / ANNUAL_PAYOUT: Interest is distributed
      periodically (simple annualized accrual); principal is returned at maturity without compounding.
    """
    return _serialize_fd_maturity(
        _calculate_fd_maturity_dec(
            principal,
            annual_rate_pct,
            tenure_days,
            compounding_frequency,
            reinvest_rate_pct,
            reinvest_years,
            payout_method,
        )
    )


def calculate_fd_premature_withdrawal(
    principal: Union[Decimal, float, int, str],
    contracted_rate_pct: Union[Decimal, float, int, str],
    penalty_pct: Union[Decimal, float, int, str],
    elapsed_days: int,
    total_tenure_days: int,
    compounding_frequency: int = 4,
    payout_method: str = "CUMULATIVE",
) -> Dict[str, Any]:
    """Calculates FD premature closure proceeds purely in Decimal before final exit rounding (1:1 TS parity)."""
    n = max(1, int(compounding_frequency))
    method = str(payout_method or "CUMULATIVE").strip().upper()
    elapsed = max(0, int(elapsed_days))
    principal_dec = _require_finite_decimal(principal, "principal")
    contracted_dec = max(Decimal("0"), _require_finite_decimal(contracted_rate_pct, "contracted_rate_pct"))
    penalty_dec = max(Decimal("0"), _require_finite_decimal(penalty_pct, "penalty_pct"))
    eff_rate_dec = max(Decimal("0"), contracted_dec - penalty_dec)

    premature_dec = (
        _calculate_fd_maturity_dec(principal_dec, eff_rate_dec, elapsed, n, payout_method=method)
        if elapsed > 0 and principal_dec > Decimal("0")
        else {
            "maturity_value": max(Decimal("0"), principal_dec),
            "interest_earned": Decimal("0"),
            "total_payout_received": max(Decimal("0"), principal_dec),
        }
    )
    contracted_to_date_dec = (
        _calculate_fd_maturity_dec(principal_dec, contracted_dec, elapsed, n, payout_method=method)
        if elapsed > 0 and principal_dec > Decimal("0")
        else {
            "maturity_value": max(Decimal("0"), principal_dec),
            "interest_earned": Decimal("0"),
            "total_payout_received": max(Decimal("0"), principal_dec),
        }
    )
    full_mat_dec = _calculate_fd_maturity_dec(
        principal_dec,
        contracted_dec,
        max(1, int(total_tenure_days)),
        n,
        payout_method=method,
    )
    prem_total = premature_dec["total_payout_received"]
    contracted_total = contracted_to_date_dec["total_payout_received"]

    return {
        "effective_rate_pct": round(float(eff_rate_dec), 3),
        "premature_value": _round2(premature_dec["maturity_value"]),
        "interest_earned": _round2(premature_dec["interest_earned"]),
        "full_maturity_value": _round2(full_mat_dec["maturity_value"]),
        "penalty_foregone_interest": _round2(max(Decimal("0"), contracted_total - prem_total)),
    }


def compounding_periods_per_year(freq: Optional[str]) -> int:
    normalized = str(freq or "").strip().upper()
    if normalized == "MONTHLY":
        return 12
    if normalized in ("HALF_YEARLY", "SEMI_ANNUAL"):
        return 2
    if normalized == "ANNUAL":
        return 1
    return 4


class FixedIncomeEngine(BaseCalculator):
    """Computes portfolio-level bond YTM, accrued interest, coupon calendar, and FD maturities."""

    CALCULATION_TYPE = "FIXED_INCOME"
    ENGINE_VERSION = "1.0.0"
    FORMULA_VERSION = "1.0.0"

    def calculate(self, inputs: Dict[str, Any], context: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        currency = validate_currency_code(inputs.get("currency") or DEFAULT_CURRENCY)
        as_of = parse_iso_date(inputs.get("as_of_date")) or today_ist()
        instruments = inputs.get("instruments") or inputs.get("bonds") or []
        fd_calculations = inputs.get("fd_calculations") or []

        analyzed: List[Dict[str, Any]] = []
        maturity_calendar: List[Dict[str, Any]] = []
        total_face = Decimal("0")
        total_market = Decimal("0")
        total_accrued = Decimal("0")
        weighted_ytm_num = Decimal("0")
        weighted_dur_num = Decimal("0")
        weighted_denom = Decimal("0")

        for idx, inst in enumerate(instruments):
            if not isinstance(inst, dict):
                continue
            name = str(inst.get("name") or inst.get("symbol") or f"Instrument {idx + 1}")
            inst_type = str(inst.get("instrument_type") or inst.get("type") or "BOND").upper()
            qty_dec = max(Decimal("0"), to_decimal(inst.get("quantity", 1)))
            if qty_dec <= Decimal("0"):
                continue
            face_dec = max(Decimal("0"), to_decimal(inst.get("face_value", inst.get("principal", 1000))))
            price_dec = max(Decimal("0"), to_decimal(inst.get("current_price", inst.get("avg_buy_price", face_dec))))
            coupon_dec = max(Decimal("0"), to_decimal(inst.get("coupon_rate", inst.get("interest_rate", 0))))
            try:
                raw_freq = inst.get("coupon_frequency", 2)
                freq = max(1, min(12, int(2 if raw_freq is None else raw_freq)))
            except (TypeError, ValueError):
                freq = 2

            mat_date = parse_iso_date(inst.get("maturity_date"))
            last_cpn = parse_iso_date(inst.get("last_coupon_date"))
            yrs_to_mat = max(0.01, (mat_date - as_of).days / 365.0) if mat_date and mat_date > as_of else float(inst.get("years_to_maturity") or 0)

            accrued_unit = Decimal("0")
            days_accrued = 0
            if last_cpn and coupon_dec > Decimal("0"):
                accrued_unit, days_accrued, _ = _calculate_accrued_interest_dec(face_dec, coupon_dec, last_cpn, as_of, freq)

            ytm_res = (
                solve_bond_ytm(float(price_dec), float(face_dec), float(coupon_dec), yrs_to_mat, freq)
                if yrs_to_mat > 0 and price_dec > Decimal("0") and face_dec > Decimal("0")
                else {"ytm_pct": None, "macaulay_duration_years": None, "modified_duration_years": None, "status": "MATURED_OR_UNKNOWN"}
            )

            pos_face = face_dec * qty_dec
            pos_market = price_dec * qty_dec
            pos_accrued = accrued_unit * qty_dec
            total_face += pos_face
            total_market += pos_market
            total_accrued += pos_accrued

            if ytm_res["ytm_pct"] is not None and pos_market > Decimal("0"):
                weighted_ytm_num += to_decimal(ytm_res["ytm_pct"]) * pos_market
                weighted_dur_num += to_decimal(ytm_res["modified_duration_years"] or 0) * pos_market
                weighted_denom += pos_market

            # Upcoming coupon & maturity events in next 24 months
            if mat_date and mat_date >= as_of:
                maturity_calendar.append({
                    "date": mat_date.isoformat(),
                    "event_type": "MATURITY_PRINCIPAL",
                    "instrument": name,
                    "amount": _round2(pos_face),
                    "days_remaining": (mat_date - as_of).days,
                })
                if coupon_dec > Decimal("0") and inst_type != "FD":
                    step_m = 12 // freq
                    next_cpn = _add_months(last_cpn, step_m) if last_cpn else _add_months(as_of, step_m)
                    while next_cpn <= mat_date and (next_cpn - as_of).days <= 365:
                        if next_cpn >= as_of:
                            maturity_calendar.append({
                                "date": next_cpn.isoformat(),
                                "event_type": "COUPON_PAYOUT",
                                "instrument": name,
                                "amount": _round2((pos_face * (coupon_dec / Decimal("100"))) / Decimal(freq)),
                                "days_remaining": (next_cpn - as_of).days,
                            })
                        next_cpn = _add_months(next_cpn, step_m)

            fd_proj = None
            if inst_type == "FD" and mat_date and mat_date > as_of:
                fd_proj = _serialize_fd_maturity(
                    _calculate_fd_maturity_dec(
                        pos_face,
                        coupon_dec,
                        max(1, (mat_date - as_of).days),
                        reinvest_years=int(inst.get("reinvest_years", 0)),
                        payout_method=str(inst.get("payout_method") or "CUMULATIVE"),
                    )
                )

            analyzed.append({
                "name": name,
                "instrument_type": inst_type,
                "quantity": float(qty_dec),
                "face_value_total": _round2(pos_face),
                "market_value_total": _round2(pos_market),
                "accrued_interest_total": _round2(pos_accrued),
                "days_accrued": days_accrued,
                "coupon_rate_pct": float(coupon_dec),
                "maturity_date": mat_date.isoformat() if mat_date else None,
                "ytm_pct": ytm_res["ytm_pct"],
                "macaulay_duration_years": ytm_res["macaulay_duration_years"],
                "modified_duration_years": ytm_res["modified_duration_years"],
                "fd_projection": fd_proj,
            })

        fd_results: List[Dict[str, Any]] = []
        if isinstance(fd_calculations, list):
            for idx, fd in enumerate(fd_calculations):
                if not isinstance(fd, dict):
                    continue
                fd_principal = fd.get("principal", 0)
                fd_rate = fd.get("annual_rate_pct", fd.get("interest_rate_pct", 0))
                fd_tenure_days = max(1, int(fd.get("tenure_days", 365)))
                raw_comp = fd.get("compounding_frequency", 4)
                comp_periods = (
                    int(raw_comp)
                    if isinstance(raw_comp, (int, float))
                    else compounding_periods_per_year(str(raw_comp))
                )
                payout_m = str(fd.get("payout_method") or "CUMULATIVE").upper()
                mat_res = calculate_fd_maturity(
                    fd_principal,
                    fd_rate,
                    fd_tenure_days,
                    compounding_frequency=comp_periods,
                    reinvest_rate_pct=fd.get("reinvest_rate_pct"),
                    reinvest_years=int(fd.get("reinvest_years", 0)),
                    payout_method=payout_m,
                )
                prem_res = None
                if fd.get("elapsed_days") is not None:
                    prem_res = calculate_fd_premature_withdrawal(
                        fd_principal,
                        fd_rate,
                        fd.get("premature_penalty_pct", 1),
                        int(fd.get("elapsed_days", 0)),
                        fd_tenure_days,
                        compounding_frequency=comp_periods,
                        payout_method=payout_m,
                    )
                fd_results.append({
                    "id": fd.get("id", str(idx)),
                    "maturity": mat_res,
                    "premature": prem_res,
                })

        maturity_calendar.sort(key=lambda e: e["date"])
        out: Dict[str, Any] = {
            "currency": currency,
            "as_of_date": as_of.isoformat(),
            "instruments_count": len(analyzed),
            "total_face_value": _round2(total_face),
            "total_market_value": _round2(total_market),
            "total_accrued_interest": _round2(total_accrued),
            "weighted_average_ytm_pct": round(float(weighted_ytm_num / weighted_denom), 3) if weighted_denom > Decimal("0") else None,
            "weighted_modified_duration_years": round(float(weighted_dur_num / weighted_denom), 3) if weighted_denom > Decimal("0") else None,
            "instruments": analyzed,
            "upcoming_calendar": maturity_calendar,
        }
        if fd_results:
            out["fd_results"] = fd_results
        return out
