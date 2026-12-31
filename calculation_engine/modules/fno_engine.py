"""
Financial Calculation Engine - F&O Quantitative & Statutory Engine
Implements Black-Scholes-Merton pricing & Greeks, hybrid Newton-Raphson/Bisection
Implied Volatility solver, multi-leg strategy payoff & stress matrix, Zerodha Kite
statutory charges, and ICAI Guidance Note F&O turnover / Sec 44AB audit checks.
"""

from datetime import date, datetime, timezone
from decimal import Decimal
import math
from typing import Any, Dict, List, Optional, Tuple, Union

from ..core.base_calculator import BaseCalculator
from ..core.exceptions import InvalidFinancialDataError, OutOfRangeFinancialValueError
from ..core.precision import quantize_currency, to_decimal
from ..core.validators import today_ist

SQRT_2PI = math.sqrt(2.0 * math.pi)
SQRT_2 = math.sqrt(2.0)

SEC_44AB_DIGITAL_LIMIT = Decimal("100000000.00")   # ₹10 Crore
SEC_44AB_WARNING_LIMIT = Decimal("80000000.00")    # ₹8 Crore advisory threshold
DEFAULT_RISK_FREE_RATE = 0.065                     # 6.5% India 91-day T-Bill proxy

SPOT_SHOCKS = (-0.10, -0.05, 0.0, 0.05, 0.10)
IV_SHOCKS = (-0.05, 0.0, 0.05)


def normal_cdf(x: float) -> float:
    """Standard normal cumulative distribution function N(x)."""
    return 0.5 * math.erfc(-x / SQRT_2)


def normal_pdf(x: float) -> float:
    """Standard normal probability density function n(x)."""
    return math.exp(-0.5 * x * x) / SQRT_2PI


def _validate_option_type(option_type: str) -> str:
    opt = str(option_type or "").strip().upper()
    if opt not in ("CE", "PE"):
        raise InvalidFinancialDataError(f"Invalid option_type '{option_type}'; expected 'CE' or 'PE'")
    return opt


def _validate_instrument_type(instrument_type: str) -> str:
    inst = str(instrument_type or "").strip().upper()
    if inst not in ("CE", "PE", "FUT"):
        raise InvalidFinancialDataError(f"Invalid instrument_type '{instrument_type}'; expected 'CE', 'PE', or 'FUT'")
    return inst


def _validate_side(side: str) -> str:
    s = str(side or "").strip().upper()
    if s not in ("BUY", "SELL"):
        raise InvalidFinancialDataError(f"Invalid side '{side}'; expected 'BUY' or 'SELL'")
    return s


def _to_float_finite(val: Any, name: str) -> float:
    if isinstance(val, bool):
        raise InvalidFinancialDataError(f"{name} cannot be a boolean")
    try:
        f = float(val)
    except (TypeError, ValueError) as exc:
        raise InvalidFinancialDataError(f"{name} must be numeric: {val}") from exc
    if not math.isfinite(f):
        raise InvalidFinancialDataError(f"{name} must be finite: {val}")
    return f


def _normalize_fno_trade_date_iso(trade_date: Optional[Any] = None) -> str:
    """Normalizes trade_date/executed_at to YYYY-MM-DD in Asia/Kolkata (defaults to today IST)."""
    if trade_date is not None:
        raw = str(trade_date).strip()
        if len(raw) >= 10 and raw[4:5] == "-" and raw[7:8] == "-":
            return raw[:10]
    try:
        from zoneinfo import ZoneInfo
        return datetime.now(ZoneInfo("Asia/Kolkata")).strftime("%Y-%m-%d")
    except Exception:
        return datetime.now(timezone.utc).strftime("%Y-%m-%d")


def resolve_fno_stt_schedule(
    trade_date: Optional[Any] = None,
    is_exercise: bool = False,
) -> Dict[str, Any]:
    """
    Date-effective Indian statutory Securities Transaction Tax (STT) rates for NSE/BSE F&O:
      - Pre-Oct 1, 2024: FUT sell 0.0125%, OPT sell 0.0625%, OPT exercise 0.125%
      - Oct 1, 2024 – Mar 31, 2026 (Finance (No. 2) Act, 2024): FUT sell 0.02%, OPT sell 0.10%, OPT exercise 0.125%
      - Effective Apr 1, 2026+ (Finance Act, 2026): FUT sell 0.05%, OPT sell 0.15%, OPT exercise 0.15%
    """
    eff_date = _normalize_fno_trade_date_iso(trade_date)
    if eff_date >= "2026-04-01":
        return {
            "version": "FINANCE_ACT_2026",
            "effective_date": "2026-04-01",
            "trade_date": eff_date,
            "fut_sell_stt_rate": Decimal("0.0005"),
            "opt_sell_stt_rate": Decimal("0.0015"),
            "opt_exercise_stt_rate": Decimal("0.0015"),
            "fut_exchange_rate": Decimal("0.0000173"),
            "opt_exchange_rate": Decimal("0.0003503"),
            "is_exercise": bool(is_exercise),
        }
    if eff_date >= "2024-10-01":
        return {
            "version": "FINANCE_ACT_2_2024",
            "effective_date": "2024-10-01",
            "trade_date": eff_date,
            "fut_sell_stt_rate": Decimal("0.0002"),
            "opt_sell_stt_rate": Decimal("0.0010"),
            "opt_exercise_stt_rate": Decimal("0.00125"),
            "fut_exchange_rate": Decimal("0.0000173"),
            "opt_exchange_rate": Decimal("0.0003503"),
            "is_exercise": bool(is_exercise),
        }
    return {
        "version": "PRE_OCT_2024",
        "effective_date": "2013-06-01",
        "trade_date": eff_date,
        "fut_sell_stt_rate": Decimal("0.000125"),
        "opt_sell_stt_rate": Decimal("0.000625"),
        "opt_exercise_stt_rate": Decimal("0.00125"),
        "fut_exchange_rate": Decimal("0.000019"),
        "opt_exchange_rate": Decimal("0.000495"),
        "is_exercise": bool(is_exercise),
    }


def calculate_zerodha_charges(
    instrument_type: str,
    side: str,
    quantity: Union[Decimal, float, int, str],
    price: Union[Decimal, float, int, str],
    trade_date: Optional[Any] = None,
    is_exercise: bool = False,
) -> Dict[str, Decimal]:
    """
    Zerodha Kite standard brokerage and date-effective statutory charges for NSE/BSE F&O.
    Matches src/utils/fnoCalculations.ts calculateZerodhaCharges to exact paise.
    """
    inst = _validate_instrument_type(instrument_type)
    trade_side = _validate_side(side)
    qty = to_decimal(quantity)
    prc = to_decimal(price)

    if qty <= Decimal("0") or prc < Decimal("0"):
        zero = Decimal("0.00")
        return {
            "brokerage": zero,
            "stt": zero,
            "exchange_charges": zero,
            "sebi_charges": zero,
            "stamp_duty": zero,
            "gst": zero,
            "total_charges": zero,
            "turnover": zero,
        }

    sched = resolve_fno_stt_schedule(trade_date=trade_date, is_exercise=is_exercise)
    turnover = quantize_currency(qty * prc)
    brokerage = min(Decimal("20.00"), quantize_currency(turnover * Decimal("0.0003")))

    stt = Decimal("0.00")
    if trade_side == "SELL" or (inst != "FUT" and is_exercise):
        if inst == "FUT":
            stt_rate = sched["fut_sell_stt_rate"]
        elif is_exercise:
            stt_rate = sched["opt_exercise_stt_rate"]
        else:
            stt_rate = sched["opt_sell_stt_rate"]
        stt = quantize_currency(turnover * stt_rate)

    exch_rate = sched["fut_exchange_rate"] if inst == "FUT" else sched["opt_exchange_rate"]
    exchange_charges = quantize_currency(turnover * exch_rate)

    sebi_charges = quantize_currency(turnover * Decimal("0.000001"))

    stamp_duty = Decimal("0.00")
    if trade_side == "BUY":
        stamp_rate = Decimal("0.00002") if inst == "FUT" else Decimal("0.00003")
        stamp_duty = quantize_currency(turnover * stamp_rate)

    gst = quantize_currency((brokerage + exchange_charges + sebi_charges) * Decimal("0.18"))
    total_charges = quantize_currency(
        brokerage + stt + exchange_charges + sebi_charges + stamp_duty + gst
    )

    return {
        "brokerage": brokerage,
        "stt": stt,
        "exchange_charges": exchange_charges,
        "sebi_charges": sebi_charges,
        "stamp_duty": stamp_duty,
        "gst": gst,
        "total_charges": total_charges,
        "turnover": turnover,
    }


def resolve_contract_or_estimated_fno_charges(
    instrument_type: str,
    side: str,
    quantity: Union[Decimal, float, int, str],
    price: Union[Decimal, float, int, str],
    contract_charges: Optional[Dict[str, Any]] = None,
    trade_date: Optional[Any] = None,
    is_exercise: bool = False,
) -> Dict[str, Any]:
    """
    Prioritizes actual broker contract-note charges when provided; otherwise computes
    date-effective statutory fallback charges and returns full provenance metadata.
    """
    est = calculate_zerodha_charges(
        instrument_type, side, quantity, price, trade_date=trade_date, is_exercise=is_exercise
    )
    sched = resolve_fno_stt_schedule(trade_date=trade_date, is_exercise=is_exercise)
    if isinstance(contract_charges, dict):
        part_keys = ("brokerage", "stt", "exchange_charges", "sebi_charges", "stamp_duty", "gst")
        has_parts = any(contract_charges.get(k) is not None for k in part_keys)
        explicit_total = (
            contract_charges.get("total_charges")
            if contract_charges.get("total_charges") is not None
            else contract_charges.get("charges")
        )
        if has_parts or explicit_total is not None:
            brokerage = quantize_currency(to_decimal(contract_charges.get("brokerage") or 0)) if has_parts else Decimal("0.00")
            stt = quantize_currency(to_decimal(contract_charges.get("stt") or 0)) if has_parts else Decimal("0.00")
            exch = quantize_currency(to_decimal(contract_charges.get("exchange_charges") or 0)) if has_parts else Decimal("0.00")
            sebi = quantize_currency(to_decimal(contract_charges.get("sebi_charges") or 0)) if has_parts else Decimal("0.00")
            stamp = quantize_currency(to_decimal(contract_charges.get("stamp_duty") or 0)) if has_parts else Decimal("0.00")
            gst = quantize_currency(to_decimal(contract_charges.get("gst") or 0)) if has_parts else Decimal("0.00")
            total = (
                quantize_currency(to_decimal(explicit_total))
                if explicit_total is not None
                else quantize_currency(brokerage + stt + exch + sebi + stamp + gst)
            )
            return {
                "brokerage": brokerage,
                "stt": stt,
                "exchange_charges": exch,
                "sebi_charges": sebi,
                "stamp_duty": stamp,
                "gst": gst,
                "total_charges": total,
                "turnover": est["turnover"],
                "charge_source": "BROKER_CONTRACT_NOTE",
                "stt_schedule_version": None,
                "stt_effective_date": None,
            }
    return {
        **est,
        "charge_source": "ESTIMATED_STATUTORY_FALLBACK",
        "stt_schedule_version": sched["version"],
        "stt_effective_date": sched["effective_date"],
    }


def _classify_moneyness(spot: float, strike: float, option_type: str) -> str:
    if abs(spot - strike) / strike <= 0.005:
        return "ATM"
    if option_type == "CE":
        return "ITM" if spot > strike else "OTM"
    return "ITM" if spot < strike else "OTM"


def _bsm_raw_price_and_vega(
    spot: float,
    strike: float,
    t: float,
    r: float,
    vol: float,
    option_type: str,
    q: float = 0.0,
) -> Tuple[float, float]:
    """Fast internal BSM price and raw vega (dPrice/dSigma) for IV solver."""
    sqrt_t = math.sqrt(t)
    vol_sqrt_t = vol * sqrt_t
    d1 = (math.log(spot / strike) + (r - q + 0.5 * vol * vol) * t) / vol_sqrt_t
    d2 = d1 - vol_sqrt_t
    df_r = math.exp(-r * t)
    df_q = math.exp(-q * t)

    if option_type == "CE":
        price = spot * df_q * normal_cdf(d1) - strike * df_r * normal_cdf(d2)
    else:
        price = strike * df_r * normal_cdf(-d2) - spot * df_q * normal_cdf(-d1)

    vega = spot * df_q * normal_pdf(d1) * sqrt_t
    return price, vega


def calculate_option_greeks(
    spot: float,
    strike: float,
    time_to_expiry_years: float,
    risk_free_rate: float,
    volatility: float,
    option_type: str,
    dividend_yield: float = 0.0,
) -> Dict[str, Any]:
    """
    Black-Scholes-Merton European option pricing and Greeks with continuous dividend yield.
    Handles T <= 0 expiry boundary cleanly (intrinsic value, delta 0/±1, zero gamma/vega/theta).
    """
    s = _to_float_finite(spot, "spot")
    k = _to_float_finite(strike, "strike")
    t = _to_float_finite(time_to_expiry_years, "time_to_expiry_years")
    r = _to_float_finite(risk_free_rate, "risk_free_rate")
    vol = _to_float_finite(volatility, "volatility")
    q = _to_float_finite(dividend_yield, "dividend_yield")
    opt = _validate_option_type(option_type)

    if s <= 0.0:
        raise OutOfRangeFinancialValueError("spot must be strictly positive")
    if k <= 0.0:
        raise OutOfRangeFinancialValueError("strike must be strictly positive")
    if vol < 0.0:
        raise OutOfRangeFinancialValueError("volatility cannot be negative")

    intrinsic = max(s - k, 0.0) if opt == "CE" else max(k - s, 0.0)
    moneyness = _classify_moneyness(s, k, opt)

    if t <= 0.0:
        if opt == "CE":
            delta = 1.0 if s > k else 0.0
        else:
            delta = -1.0 if s < k else 0.0
        return {
            "theoretical_price": round(intrinsic, 4),
            "delta": delta,
            "gamma": 0.0,
            "theta_per_day": 0.0,
            "vega_per_1pct": 0.0,
            "rho": 0.0,
            "intrinsic_value": round(intrinsic, 4),
            "time_value": 0.0,
            "moneyness": moneyness,
        }

    if vol == 0.0:
        df_r = math.exp(-r * t)
        df_q = math.exp(-q * t)
        fwd = s * math.exp((r - q) * t)
        if opt == "CE":
            price = max(fwd - k, 0.0) * df_r
            delta = df_q if fwd > k else 0.0
            rho = (k * t * df_r / 100.0) if fwd > k else 0.0
        else:
            price = max(k - fwd, 0.0) * df_r
            delta = -df_q if fwd < k else 0.0
            rho = (-k * t * df_r / 100.0) if fwd < k else 0.0
        return {
            "theoretical_price": round(price, 4),
            "delta": round(delta, 6),
            "gamma": 0.0,
            "theta_per_day": 0.0,
            "vega_per_1pct": 0.0,
            "rho": round(rho, 6),
            "intrinsic_value": round(intrinsic, 4),
            "time_value": round(price - intrinsic, 4),
            "moneyness": moneyness,
        }

    sqrt_t = math.sqrt(t)
    vol_sqrt_t = vol * sqrt_t
    d1 = (math.log(s / k) + (r - q + 0.5 * vol * vol) * t) / vol_sqrt_t
    d2 = d1 - vol_sqrt_t

    df_r = math.exp(-r * t)
    df_q = math.exp(-q * t)
    pdf_d1 = normal_pdf(d1)

    if opt == "CE":
        cdf_d1 = normal_cdf(d1)
        cdf_d2 = normal_cdf(d2)
        price = s * df_q * cdf_d1 - k * df_r * cdf_d2
        delta = df_q * cdf_d1
        annual_theta = (
            -(s * df_q * pdf_d1 * vol) / (2.0 * sqrt_t)
            - r * k * df_r * cdf_d2
            + q * s * df_q * cdf_d1
        )
        rho = (k * t * df_r * cdf_d2) / 100.0
    else:
        cdf_neg_d1 = normal_cdf(-d1)
        cdf_neg_d2 = normal_cdf(-d2)
        price = k * df_r * cdf_neg_d2 - s * df_q * cdf_neg_d1
        delta = df_q * (normal_cdf(d1) - 1.0)
        annual_theta = (
            -(s * df_q * pdf_d1 * vol) / (2.0 * sqrt_t)
            + r * k * df_r * cdf_neg_d2
            - q * s * df_q * cdf_neg_d1
        )
        rho = (-k * t * df_r * cdf_neg_d2) / 100.0

    gamma = (df_q * pdf_d1) / (s * vol_sqrt_t)
    vega_per_1pct = (s * df_q * pdf_d1 * sqrt_t) / 100.0
    theta_per_day = annual_theta / 365.0

    return {
        "theoretical_price": round(price, 4),
        "delta": round(delta, 6),
        "gamma": round(gamma, 6),
        "theta_per_day": round(theta_per_day, 6),
        "vega_per_1pct": round(vega_per_1pct, 6),
        "rho": round(rho, 6),
        "intrinsic_value": round(intrinsic, 4),
        "time_value": round(price - intrinsic, 4),
        "moneyness": moneyness,
    }


def solve_implied_volatility(
    market_price: float,
    spot: float,
    strike: float,
    time_to_expiry_years: float,
    risk_free_rate: float,
    option_type: str,
    dividend_yield: float = 0.0,
) -> Dict[str, Any]:
    """
    Hybrid Newton-Raphson + bisection Implied Volatility solver bounded on [0.005, 5.0].
    Explicitly reports no-arbitrage bound violations and convergence status.
    """
    mp = _to_float_finite(market_price, "market_price")
    s = _to_float_finite(spot, "spot")
    k = _to_float_finite(strike, "strike")
    t = _to_float_finite(time_to_expiry_years, "time_to_expiry_years")
    r = _to_float_finite(risk_free_rate, "risk_free_rate")
    q = _to_float_finite(dividend_yield, "dividend_yield")
    opt = _validate_option_type(option_type)

    if s <= 0.0 or k <= 0.0:
        raise OutOfRangeFinancialValueError("spot and strike must be strictly positive")

    if t <= 0.0:
        return {"iv": None, "converged": False, "iterations": 0, "reason": "EXPIRED_OPTION"}

    if mp <= 0.0:
        return {"iv": None, "converged": False, "iterations": 0, "reason": "NON_POSITIVE_MARKET_PRICE"}

    df_r = math.exp(-r * t)
    df_q = math.exp(-q * t)
    if opt == "CE":
        lower_bound = max(0.0, s * df_q - k * df_r)
        upper_bound = s * df_q
    else:
        lower_bound = max(0.0, k * df_r - s * df_q)
        upper_bound = k * df_r

    if mp < lower_bound - 1e-6:
        return {"iv": None, "converged": False, "iterations": 0, "reason": "BELOW_NO_ARBITRAGE_LOWER_BOUND"}
    if mp >= upper_bound - 1e-6:
        return {"iv": None, "converged": False, "iterations": 0, "reason": "ABOVE_NO_ARBITRAGE_UPPER_BOUND"}

    lo, hi = 0.005, 5.0
    price_lo, _ = _bsm_raw_price_and_vega(s, k, t, r, lo, opt, q)
    if mp < price_lo - 1e-6:
        return {"iv": None, "converged": False, "iterations": 0, "reason": "BELOW_MIN_VOLATILITY_BOUND"}

    price_hi, _ = _bsm_raw_price_and_vega(s, k, t, r, hi, opt, q)
    if mp > price_hi + 1e-6:
        return {"iv": None, "converged": False, "iterations": 0, "reason": "ABOVE_MAX_VOLATILITY_BOUND"}

    sigma = min(max(math.sqrt(2.0 * math.pi / t) * (mp / s), 0.05), 2.0)
    tol = 1e-6
    max_iterations = 100

    for iteration in range(1, max_iterations + 1):
        model_price, vega = _bsm_raw_price_and_vega(s, k, t, r, sigma, opt, q)
        diff = model_price - mp

        if abs(diff) < tol:
            return {"iv": round(sigma, 6), "converged": True, "iterations": iteration, "reason": "CONVERGED"}

        if diff < 0.0:
            lo = max(lo, sigma)
        else:
            hi = min(hi, sigma)

        next_sigma: Optional[float] = None
        if vega > 1e-8:
            candidate = sigma - diff / vega
            if lo < candidate < hi:
                next_sigma = candidate

        if next_sigma is None:
            next_sigma = 0.5 * (lo + hi)

        if abs(hi - lo) < 1e-7:
            return {
                "iv": round(0.5 * (lo + hi), 6),
                "converged": True,
                "iterations": iteration,
                "reason": "CONVERGED_BISECTION",
            }

        sigma = next_sigma

    return {
        "iv": round(sigma, 6),
        "converged": False,
        "iterations": max_iterations,
        "reason": "MAX_ITERATIONS_REACHED",
    }


def _leg_expiry_payoff(leg: Dict[str, Any], spot_at_expiry: float) -> float:
    inst = leg["instrument_type"]
    side = leg["side"]
    strike = leg["strike"]
    qty = leg["quantity"]
    entry = leg["entry_price"]
    sign = 1.0 if side == "BUY" else -1.0

    if inst == "FUT":
        return sign * (spot_at_expiry - entry) * qty
    if inst == "CE":
        intrinsic = max(spot_at_expiry - strike, 0.0)
    else:
        intrinsic = max(strike - spot_at_expiry, 0.0)
    return sign * (intrinsic - entry) * qty


def _classify_strategy(legs: List[Dict[str, Any]]) -> str:
    n = len(legs)
    if n == 0:
        return "Empty"
    if n == 1:
        leg = legs[0]
        names = {
            ("FUT", "BUY"): "Long Futures",
            ("FUT", "SELL"): "Short Futures",
            ("CE", "BUY"): "Long Call",
            ("CE", "SELL"): "Short Call",
            ("PE", "BUY"): "Long Put",
            ("PE", "SELL"): "Short Put",
        }
        return names[(leg["instrument_type"], leg["side"])]

    if n == 2:
        l1, l2 = legs[0], legs[1]
        types = {l1["instrument_type"], l2["instrument_type"]}
        if types == {"CE", "PE"}:
            ce = l1 if l1["instrument_type"] == "CE" else l2
            pe = l2 if l2["instrument_type"] == "PE" else l1
            if ce["side"] == pe["side"]:
                same_strike = abs(ce["strike"] - pe["strike"]) < 1e-6
                if ce["side"] == "BUY":
                    return "Long Straddle" if same_strike else "Long Strangle"
                return "Short Straddle" if same_strike else "Short Strangle"
        elif types == {"CE"}:
            buy_leg = l1 if l1["side"] == "BUY" else (l2 if l2["side"] == "BUY" else None)
            sell_leg = l1 if l1["side"] == "SELL" else (l2 if l2["side"] == "SELL" else None)
            if buy_leg and sell_leg:
                return "Bull Call Spread" if buy_leg["strike"] < sell_leg["strike"] else "Bear Call Spread"
        elif types == {"PE"}:
            buy_leg = l1 if l1["side"] == "BUY" else (l2 if l2["side"] == "BUY" else None)
            sell_leg = l1 if l1["side"] == "SELL" else (l2 if l2["side"] == "SELL" else None)
            if buy_leg and sell_leg:
                return "Bear Put Spread" if buy_leg["strike"] > sell_leg["strike"] else "Bull Put Spread"
        elif types == {"FUT", "CE"}:
            fut = l1 if l1["instrument_type"] == "FUT" else l2
            ce = l2 if l2["instrument_type"] == "CE" else l1
            if fut["side"] == "BUY" and ce["side"] == "SELL":
                return "Covered Call"
        elif types == {"FUT", "PE"}:
            fut = l1 if l1["instrument_type"] == "FUT" else l2
            pe = l2 if l2["instrument_type"] == "PE" else l1
            if fut["side"] == "BUY" and pe["side"] == "BUY":
                return "Protective Put"

    if n == 4:
        puts = sorted([l for l in legs if l["instrument_type"] == "PE"], key=lambda x: x["strike"])
        calls = sorted([l for l in legs if l["instrument_type"] == "CE"], key=lambda x: x["strike"])
        if len(puts) == 2 and len(calls) == 2:
            if (
                puts[0]["side"] == "BUY"
                and puts[1]["side"] == "SELL"
                and calls[0]["side"] == "SELL"
                and calls[1]["side"] == "BUY"
            ):
                if abs(puts[1]["strike"] - calls[0]["strike"]) < 1e-6:
                    return "Iron Butterfly"
                return "Iron Condor"

    return "Custom"


def _parse_iso_date_only(raw: Any) -> Optional[date]:
    if not isinstance(raw, str):
        return None
    s = raw.strip()[:10]
    if len(s) != 10:
        return None
    try:
        return date.fromisoformat(s)
    except ValueError:
        return None


def _compute_expiry_days_from_date(
    expiry_date: Any,
    valuation_date: Optional[str] = None,
) -> Optional[float]:
    exp_d = _parse_iso_date_only(expiry_date)
    if exp_d is None:
        return None
    val_d = _parse_iso_date_only(valuation_date) or today_ist()
    return float(max(0, (exp_d - val_d).days))


def _match_option_chain_quote(
    option_chain: Optional[List[Dict[str, Any]]],
    symbol: Optional[str],
    instrument_type: str,
    strike: Optional[float],
    expiry_date: Optional[str],
) -> Optional[Dict[str, Any]]:
    if not option_chain:
        return None
    sym_norm = str(symbol).strip().upper() if symbol else None
    exp_norm = str(expiry_date).strip()[:10] if expiry_date else None
    for q_row in option_chain:
        if not isinstance(q_row, dict):
            continue
        q_inst = q_row.get("instrument_type")
        if q_inst and str(q_inst).strip().upper() != instrument_type:
            continue
        q_sym = q_row.get("symbol")
        if sym_norm and q_sym and str(q_sym).strip().upper() != sym_norm:
            continue
        q_exp = q_row.get("expiry_date")
        if exp_norm and q_exp and str(q_exp).strip()[:10] != exp_norm:
            continue
        if instrument_type != "FUT":
            q_strike = q_row.get("strike") if q_row.get("strike") is not None else q_row.get("strike_price")
            if q_strike is None or strike is None:
                continue
            try:
                if abs(float(q_strike) - float(strike)) > 1e-4:
                    continue
            except (TypeError, ValueError):
                continue
        return q_row
    return None


def _extract_quote_price(quote: Optional[Dict[str, Any]]) -> Optional[float]:
    if not isinstance(quote, dict):
        return None
    for key in ("market_price", "ltp", "last_price", "mark_price"):
        val = quote.get(key)
        if val is not None and not isinstance(val, bool):
            try:
                f = float(val)
                if math.isfinite(f) and f >= 0.0:
                    return f
            except (TypeError, ValueError):
                pass
    bid = quote.get("bid")
    ask = quote.get("ask")
    if bid is not None and ask is not None and not isinstance(bid, bool) and not isinstance(ask, bool):
        try:
            b = float(bid)
            a = float(ask)
            if math.isfinite(b) and math.isfinite(a) and 0.0 <= b <= a:
                return 0.5 * (b + a)
        except (TypeError, ValueError):
            pass
    return None


def _extract_quote_iv(quote: Optional[Dict[str, Any]]) -> Optional[float]:
    if not isinstance(quote, dict):
        return None
    broker_g = quote.get("broker_greeks") if isinstance(quote.get("broker_greeks"), dict) else None
    candidates = [
        quote.get("iv"),
        quote.get("implied_volatility"),
        broker_g.get("iv") if broker_g else None,
    ]
    for c in candidates:
        if c is not None and not isinstance(c, bool):
            try:
                f = float(c)
                if math.isfinite(f) and f >= 0.0:
                    return f
            except (TypeError, ValueError):
                pass
    iv_pct = quote.get("iv_pct")
    if iv_pct is not None and not isinstance(iv_pct, bool):
        try:
            f = float(iv_pct)
            if math.isfinite(f) and f >= 0.0:
                return f / 100.0
        except (TypeError, ValueError):
            pass
    return None


def _normalize_broker_greeks(raw: Any) -> Optional[Dict[str, Any]]:
    if not isinstance(raw, dict):
        return None
    nested = raw.get("broker_greeks") if isinstance(raw.get("broker_greeks"), dict) else raw
    if not isinstance(nested, dict):
        return None

    def _opt_float(v: Any) -> Optional[float]:
        if v is None or isinstance(v, bool):
            return None
        try:
            f = float(v)
            return f if math.isfinite(f) else None
        except (TypeError, ValueError):
            return None

    delta = _opt_float(nested.get("delta"))
    gamma = _opt_float(nested.get("gamma"))
    theta = _opt_float(nested.get("theta_per_day") if nested.get("theta_per_day") is not None else nested.get("theta"))
    vega = _opt_float(nested.get("vega_per_1pct") if nested.get("vega_per_1pct") is not None else nested.get("vega"))
    rho = _opt_float(nested.get("rho"))
    iv = _opt_float(nested.get("iv"))

    if delta is None and gamma is None and theta is None and vega is None and rho is None:
        return None

    return {
        "delta": delta,
        "gamma": gamma,
        "theta_per_day": theta,
        "vega_per_1pct": vega,
        "rho": rho,
        "iv": iv,
        "source": str(nested.get("source") or raw.get("source") or "BROKER_REPORTED"),
        "is_position_scaled": bool(nested.get("is_position_scaled", False)),
    }


def analyze_strategy(
    legs: List[Dict[str, Any]],
    spot: float,
    risk_free_rate: float = DEFAULT_RISK_FREE_RATE,
    dividend_yield: float = 0.0,
    default_iv: Optional[float] = None,
    default_expiry_days: Optional[float] = None,
    option_chain: Optional[List[Dict[str, Any]]] = None,
    valuation_date: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Multi-leg F&O strategy payoff, exact breakeven root finding, Zerodha charges,
    strategy classification, theoretical BSM vs broker-reported Greeks, and Spot x IV shock matrix.
    Fail-closed: never substitutes hardcoded IV or expiry defaults when market data is incomplete.
    """
    if not legs:
        raise InvalidFinancialDataError("Strategy must contain at least one leg")

    s = _to_float_finite(spot, "spot")
    if s <= 0.0:
        raise OutOfRangeFinancialValueError("spot must be strictly positive")
    r = _to_float_finite(risk_free_rate, "risk_free_rate")
    q = _to_float_finite(dividend_yield, "dividend_yield")
    def_iv = _to_float_finite(default_iv, "default_iv") if default_iv is not None else None
    def_exp = _to_float_finite(default_expiry_days, "default_expiry_days") if default_expiry_days is not None else None

    normalized_legs: List[Dict[str, Any]] = []
    net_entry_cashflow = Decimal("0.00")
    total_charges = Decimal("0.00")
    leg_charges: List[Dict[str, Any]] = []

    for idx, raw in enumerate(legs):
        inst = _validate_instrument_type(raw.get("instrument_type", ""))
        side = _validate_side(raw.get("side", ""))
        lot_size_val = raw.get("lot_size")
        lot_size = _to_float_finite(lot_size_val, f"legs[{idx}].lot_size") if lot_size_val is not None else 1.0
        if raw.get("quantity") is not None:
            qty = _to_float_finite(raw["quantity"], f"legs[{idx}].quantity")
        elif raw.get("lots") is not None:
            qty = _to_float_finite(raw["lots"], f"legs[{idx}].lots") * lot_size
        else:
            raise InvalidFinancialDataError(f"legs[{idx}] missing quantity")

        if qty <= 0.0:
            raise OutOfRangeFinancialValueError(f"legs[{idx}].quantity must be positive")

        entry_price = _to_float_finite(raw.get("entry_price"), f"legs[{idx}].entry_price")
        if entry_price < 0.0:
            raise OutOfRangeFinancialValueError(f"legs[{idx}].entry_price cannot be negative")

        strike_raw = raw.get("strike") if raw.get("strike") is not None else raw.get("strike_price")
        if inst == "FUT":
            strike = _to_float_finite(strike_raw, f"legs[{idx}].strike") if strike_raw is not None else entry_price
        else:
            if strike_raw is None:
                raise InvalidFinancialDataError(f"legs[{idx}] option leg requires strike")
            strike = _to_float_finite(strike_raw, f"legs[{idx}].strike")
            if strike <= 0.0:
                raise OutOfRangeFinancialValueError(f"legs[{idx}].strike must be positive")

        leg_symbol = str(raw["symbol"]).strip().upper() if raw.get("symbol") else None
        leg_expiry_date = str(raw["expiry_date"]).strip()[:10] if raw.get("expiry_date") else None
        chain_quote = _match_option_chain_quote(
            option_chain=option_chain,
            symbol=leg_symbol,
            instrument_type=inst,
            strike=None if inst == "FUT" else strike,
            expiry_date=leg_expiry_date,
        )

        missing_fields: List[str] = []
        resolved_exp_date = leg_expiry_date or (
            str(chain_quote["expiry_date"]).strip()[:10]
            if chain_quote and chain_quote.get("expiry_date")
            else None
        )

        exp_days: Optional[float] = None
        if inst == "FUT":
            if raw.get("expiry_days") is not None:
                exp_days = max(0.0, _to_float_finite(raw["expiry_days"], f"legs[{idx}].expiry_days"))
            else:
                exp_days = _compute_expiry_days_from_date(resolved_exp_date, valuation_date)
                if exp_days is None:
                    exp_days = def_exp
        else:
            if raw.get("expiry_days") is not None:
                exp_days = _to_float_finite(raw["expiry_days"], f"legs[{idx}].expiry_days")
                if exp_days < 0.0:
                    raise OutOfRangeFinancialValueError(f"legs[{idx}].expiry_days cannot be negative")
            else:
                exp_days = _compute_expiry_days_from_date(resolved_exp_date, valuation_date)
                if exp_days is None and def_exp is not None:
                    exp_days = def_exp
                elif exp_days is None:
                    missing_fields.append("expiry")

        iv_val: Optional[float] = None
        iv_source: Optional[str] = None
        if inst == "FUT":
            iv_val = None
            iv_source = "FUTURES_LINEAR"
        else:
            if raw.get("iv") is not None:
                iv_val = _to_float_finite(raw["iv"], f"legs[{idx}].iv")
                if iv_val < 0.0:
                    raise OutOfRangeFinancialValueError(f"legs[{idx}].iv cannot be negative")
                iv_source = "INPUT_IV"
            else:
                chain_iv = _extract_quote_iv(chain_quote)
                if chain_iv is not None:
                    iv_val = chain_iv
                    iv_source = "OPTION_CHAIN_IV"
                elif def_iv is not None:
                    iv_val = def_iv
                    iv_source = "CALLER_DEFAULT_IV"
                elif exp_days is not None and exp_days <= 0.0:
                    iv_val = 0.0
                    iv_source = "EXPIRED"
                else:
                    market_px = _extract_quote_price(
                        {"market_price": raw.get("market_price"), "ltp": raw.get("ltp")}
                    )
                    if market_px is None:
                        market_px = _extract_quote_price(chain_quote)
                    if market_px is not None and market_px > 0.0 and exp_days is not None and exp_days > 0.0:
                        solved = solve_implied_volatility(
                            market_price=market_px,
                            spot=s,
                            strike=strike,
                            time_to_expiry_years=exp_days / 365.0,
                            risk_free_rate=r,
                            option_type=inst,
                            dividend_yield=q,
                        )
                        if solved["converged"] and solved["iv"] is not None:
                            iv_val = float(solved["iv"])
                            iv_source = "SOLVED_FROM_OPTION_CHAIN" if chain_quote else "SOLVED_FROM_MARKET_PRICE"
                        else:
                            missing_fields.append(f"iv_solve_failed:{solved['reason']}")
                    else:
                        missing_fields.append("iv_or_option_price")

        broker_g = _normalize_broker_greeks(raw.get("broker_greeks")) or _normalize_broker_greeks(chain_quote)

        normalized_legs.append({
            "index": idx,
            "symbol": leg_symbol,
            "instrument_type": inst,
            "side": side,
            "strike": strike,
            "quantity": qty,
            "entry_price": entry_price,
            "lot_size": lot_size,
            "expiry_days": exp_days,
            "expiry_date": resolved_exp_date,
            "iv": iv_val,
            "iv_source": iv_source,
            "missing_fields": missing_fields,
            "broker_greeks": broker_g,
        })

        # Cashflow: options debit/credit at entry; futures MTM starts at 0
        if inst != "FUT":
            leg_cf = quantize_currency(to_decimal(qty) * to_decimal(entry_price))
            net_entry_cashflow += leg_cf if side == "SELL" else -leg_cf

        charges = resolve_contract_or_estimated_fno_charges(
            inst,
            side,
            qty,
            entry_price,
            contract_charges=raw if isinstance(raw, dict) else None,
            trade_date=raw.get("trade_date") or raw.get("executed_at") if isinstance(raw, dict) else None,
        )
        total_charges += charges["total_charges"]
        leg_charges.append({k: (float(v) if isinstance(v, (Decimal, int, float)) else v) for k, v in charges.items()})

    net_entry_cashflow = quantize_currency(net_entry_cashflow)
    total_charges = quantize_currency(total_charges)
    cashflow_type = (
        "NET_CREDIT" if net_entry_cashflow > Decimal("0.00")
        else ("NET_DEBIT" if net_entry_cashflow < Decimal("0.00") else "NEUTRAL")
    )

    # Exact kink points for analytical breakevens & max profit/loss
    option_strikes = sorted({l["strike"] for l in normalized_legs if l["instrument_type"] != "FUT"})
    max_k = max(option_strikes) if option_strikes else s
    right_tail_slope = sum(
        (1.0 if l["side"] == "BUY" else -1.0) * l["quantity"]
        for l in normalized_legs
        if l["instrument_type"] in ("CE", "FUT")
    )

    kink_points = sorted({0.0, s, *option_strikes, max(s * 2.0, max_k * 2.0)})
    kink_payoffs = [sum(_leg_expiry_payoff(l, x) for l in normalized_legs) for x in kink_points]

    # Exact breakeven root finding across piecewise-linear segments
    breakevens: List[float] = []
    for i in range(len(kink_points) - 1):
        x0, x1 = kink_points[i], kink_points[i + 1]
        y0, y1 = kink_payoffs[i], kink_payoffs[i + 1]
        if abs(y0) < 1e-6:
            if not breakevens or abs(breakevens[-1] - x0) > 1e-4:
                breakevens.append(round(x0, 2))
        elif y0 * y1 < 0.0:
            root = x0 - y0 * (x1 - x0) / (y1 - y0)
            if not breakevens or abs(breakevens[-1] - root) > 1e-4:
                breakevens.append(round(root, 2))

    # Check right ray beyond last kink point if slope != 0 and root lies further right
    last_x = kink_points[-1]
    last_y = kink_payoffs[-1]
    if abs(last_y) < 1e-6:
        if not breakevens or abs(breakevens[-1] - last_x) > 1e-4:
            breakevens.append(round(last_x, 2))
    elif abs(right_tail_slope) > 1e-9 and (last_y * right_tail_slope < 0.0):
        far_root = last_x - last_y / right_tail_slope
        if far_root > last_x and (not breakevens or abs(breakevens[-1] - far_root) > 1e-4):
            breakevens.append(round(far_root, 2))

    # Payoff curve over ±25% spot grid + all strikes within [0.75*s, 1.25*s]
    low_grid = s * 0.75
    high_grid = s * 1.25
    grid_points = [round(low_grid + (high_grid - low_grid) * i / 40.0, 2) for i in range(41)]
    for k_val in option_strikes:
        if low_grid <= k_val <= high_grid:
            grid_points.append(round(k_val, 2))
    grid_points.append(round(s, 2))
    grid_points = sorted(set(grid_points))

    charges_f = float(total_charges)
    payoff_curve = []
    for px in grid_points:
        gross_p = sum(_leg_expiry_payoff(l, px) for l in normalized_legs)
        payoff_curve.append({
            "spot": px,
            "payoff": round(gross_p, 2),
            "net_payoff": round(gross_p - charges_f, 2),
        })

    # Max profit / Max loss
    finite_max = max(kink_payoffs)
    finite_min = min(kink_payoffs)
    max_profit: Union[float, str] = "UNLIMITED" if right_tail_slope > 1e-9 else round(finite_max, 2)
    max_loss: Union[float, str] = "UNLIMITED" if right_tail_slope < -1e-9 else round(abs(min(0.0, finite_min)), 2)

    risk_reward_ratio: Optional[float] = None
    if isinstance(max_profit, float) and isinstance(max_loss, float) and max_profit >= 0.0 and max_loss > 0.0:
        risk_reward_ratio = round(max_profit / max_loss, 4)

    # Portfolio aggregated BSM Theoretical Greeks (fail-closed on missing expiry or IV/option price)
    missing_legs: List[Dict[str, Any]] = []
    missing_reasons_set = set()
    for leg in normalized_legs:
        if leg["instrument_type"] != "FUT" and leg["missing_fields"]:
            entry_miss: Dict[str, Any] = {
                "index": leg["index"],
                "missing_fields": list(leg["missing_fields"]),
            }
            if leg.get("symbol"):
                entry_miss["symbol"] = leg["symbol"]
            missing_legs.append(entry_miss)
            for mf in leg["missing_fields"]:
                missing_reasons_set.add(mf)

    missing_reasons = sorted(missing_reasons_set)
    bsm_computable = len(missing_legs) == 0

    net_delta = 0.0
    net_gamma = 0.0
    net_theta = 0.0
    net_vega = 0.0
    net_rho = 0.0

    if bsm_computable:
        for leg in normalized_legs:
            sign = 1.0 if leg["side"] == "BUY" else -1.0
            qty = leg["quantity"]
            if leg["instrument_type"] == "FUT":
                net_delta += sign * qty
            else:
                t_years = max(0.0, leg["expiry_days"]) / 365.0
                g = calculate_option_greeks(
                    s, leg["strike"], t_years, r, leg["iv"], leg["instrument_type"], q
                )
                net_delta += sign * qty * g["delta"]
                net_gamma += sign * qty * g["gamma"]
                net_theta += sign * qty * g["theta_per_day"]
                net_vega += sign * qty * g["vega_per_1pct"]
                net_rho += sign * qty * g["rho"]

    # Broker-reported Greeks aggregation (strictly separated from theoretical BSM)
    broker_covered = 0
    broker_delta = 0.0
    broker_gamma = 0.0
    broker_theta = 0.0
    broker_vega = 0.0
    broker_rho = 0.0
    has_b_delta = True
    has_b_gamma = True
    has_b_theta = True
    has_b_vega = True
    has_b_rho = True
    broker_sources = set()

    for leg in normalized_legs:
        bg = leg.get("broker_greeks")
        if not bg:
            continue
        broker_covered += 1
        if bg.get("source"):
            broker_sources.add(bg["source"])
        scale = 1.0 if bg.get("is_position_scaled") else (1.0 if leg["side"] == "BUY" else -1.0) * leg["quantity"]
        if bg.get("delta") is not None:
            broker_delta += scale * bg["delta"]
        else:
            has_b_delta = False
        if bg.get("gamma") is not None:
            broker_gamma += scale * bg["gamma"]
        else:
            has_b_gamma = False
        if bg.get("theta_per_day") is not None:
            broker_theta += scale * bg["theta_per_day"]
        else:
            has_b_theta = False
        if bg.get("vega_per_1pct") is not None:
            broker_vega += scale * bg["vega_per_1pct"]
        else:
            has_b_vega = False
        if bg.get("rho") is not None:
            broker_rho += scale * bg["rho"]
        else:
            has_b_rho = False

    broker_all_covered = len(normalized_legs) > 0 and broker_covered == len(normalized_legs)
    broker_greeks_summary = {
        "available": broker_all_covered,
        "status": "REPORTED" if broker_all_covered else ("PARTIAL" if broker_covered > 0 else "UNAVAILABLE"),
        "methodology": "BROKER_REPORTED",
        "covered_legs_count": broker_covered,
        "missing_legs_count": len(normalized_legs) - broker_covered,
        "sources": sorted(broker_sources),
        "net_delta": round(broker_delta, 4) if (broker_all_covered and has_b_delta) else None,
        "net_gamma": round(broker_gamma, 6) if (broker_all_covered and has_b_gamma) else None,
        "net_theta_per_day": round(broker_theta, 4) if (broker_all_covered and has_b_theta) else None,
        "net_vega_per_1pct": round(broker_vega, 4) if (broker_all_covered and has_b_vega) else None,
        "net_rho": round(broker_rho, 4) if (broker_all_covered and has_b_rho) else None,
    }

    # Spot x IV Shock Stress Matrix (fail-closed None PnLs when market data incomplete)
    stress_cells: List[Dict[str, Any]] = []
    for s_shock in SPOT_SHOCKS:
        shocked_spot = s * (1.0 + s_shock)
        row_cells: List[Dict[str, Any]] = []
        for iv_shock in IV_SHOCKS:
            if not bsm_computable:
                row_cells.append({
                    "spot_shock_pct": round(s_shock * 100.0, 2),
                    "iv_shock_pct": round(iv_shock * 100.0, 2),
                    "shocked_spot": round(shocked_spot, 2),
                    "pnl": None,
                    "net_pnl": None,
                    "available": False,
                })
                continue
            total_pnl = 0.0
            for leg in normalized_legs:
                sign = 1.0 if leg["side"] == "BUY" else -1.0
                qty = leg["quantity"]
                if leg["instrument_type"] == "FUT":
                    total_pnl += sign * (shocked_spot - leg["entry_price"]) * qty
                else:
                    t_years = max(0.0, leg["expiry_days"]) / 365.0
                    shocked_iv = max(0.005, leg["iv"] + iv_shock)
                    g = calculate_option_greeks(
                        shocked_spot, leg["strike"], t_years, r, shocked_iv, leg["instrument_type"], q
                    )
                    total_pnl += sign * (g["theoretical_price"] - leg["entry_price"]) * qty
            row_cells.append({
                "spot_shock_pct": round(s_shock * 100.0, 2),
                "iv_shock_pct": round(iv_shock * 100.0, 2),
                "shocked_spot": round(shocked_spot, 2),
                "pnl": round(total_pnl, 2),
                "net_pnl": round(total_pnl - charges_f, 2),
                "available": True,
            })
        stress_cells.append({
            "spot_shock_pct": round(s_shock * 100.0, 2),
            "shocked_spot": round(shocked_spot, 2),
            "scenarios": row_cells,
        })

    return {
        "strategy_name": _classify_strategy(normalized_legs),
        "spot": round(s, 2),
        "net_entry_cashflow": str(net_entry_cashflow),
        "cashflow_type": cashflow_type,
        "total_charges": str(total_charges),
        "leg_charges": leg_charges,
        "breakevens": breakevens,
        "max_profit": max_profit,
        "max_loss": max_loss,
        "risk_reward_ratio": risk_reward_ratio,
        "payoff_curve": payoff_curve,
        "portfolio_greeks": {
            "available": bsm_computable,
            "status": "COMPUTED" if bsm_computable else "INCOMPLETE_MARKET_DATA",
            "methodology": "BSM_THEORETICAL",
            "missing_reasons": missing_reasons,
            "missing_legs": missing_legs,
            "net_delta": round(net_delta, 4) if bsm_computable else None,
            "net_gamma": round(net_gamma, 6) if bsm_computable else None,
            "net_theta_per_day": round(net_theta, 4) if bsm_computable else None,
            "net_vega_per_1pct": round(net_vega, 4) if bsm_computable else None,
            "net_rho": round(net_rho, 4) if bsm_computable else None,
        },
        "broker_greeks": broker_greeks_summary,
        "stress_matrix": {
            "available": bsm_computable,
            "status": "COMPUTED" if bsm_computable else "INCOMPLETE_MARKET_DATA",
            "missing_reasons": missing_reasons,
            "spot_shocks_pct": [round(x * 100.0, 2) for x in SPOT_SHOCKS],
            "iv_shocks_pct": [round(x * 100.0, 2) for x in IV_SHOCKS],
            "rows": stress_cells,
        },
    }


def calculate_icai_fno_turnover(trades: List[Dict[str, Any]]) -> Dict[str, Any]:
    """
    ICAI Guidance Note on Tax Audit u/s 44AB F&O Turnover & Statutory Audit Checker.
    Turnover definition:
      - Futures (FUT): abs(gross_pnl)
      - Option BUY legs: abs(gross_pnl)
      - Option SELL legs: abs(gross_pnl) + sell_turnover (premium received on option sales)
    Sec 44AB digital-mode audit threshold: > ₹10,00,00,000 (₹10 Crore),
    with advisory warning above ₹8,00,00,000 (₹8 Crore).
    """
    total_turnover = Decimal("0.00")
    futures_turnover = Decimal("0.00")
    options_turnover = Decimal("0.00")
    gross_pnl = Decimal("0.00")
    total_charges = Decimal("0.00")
    trade_breakdowns: List[Dict[str, Any]] = []

    for idx, t in enumerate(trades):
        inst = _validate_instrument_type(t.get("instrument_type", ""))
        side = _validate_side(t.get("side", "BUY"))
        qty = to_decimal(t.get("quantity", 0))
        entry_p = to_decimal(t.get("entry_price", 0))
        exit_p = to_decimal(t.get("exit_price", 0))

        if t.get("pnl") is not None:
            trade_pnl = to_decimal(t["pnl"])
        else:
            if qty <= Decimal("0"):
                raise OutOfRangeFinancialValueError(f"trades[{idx}].quantity must be positive when pnl is omitted")
            sign = Decimal("1") if side == "BUY" else Decimal("-1")
            trade_pnl = quantize_currency(sign * (exit_p - entry_p) * qty)

        if t.get("charges") is not None:
            trade_charges = quantize_currency(to_decimal(t["charges"]))
        elif t.get("total_charges") is not None:
            trade_charges = quantize_currency(to_decimal(t["total_charges"]))
        elif qty > Decimal("0") and (entry_p > Decimal("0") or exit_p > Decimal("0")):
            exit_side = "SELL" if side == "BUY" else "BUY"
            in_dt = t.get("entry_date") or t.get("trade_date")
            out_dt = t.get("exit_date") or t.get("trade_date")
            c_in = calculate_zerodha_charges(inst, side, qty, entry_p, trade_date=in_dt)["total_charges"]
            c_out = calculate_zerodha_charges(inst, exit_side, qty, exit_p, trade_date=out_dt)["total_charges"]
            trade_charges = quantize_currency(c_in + c_out)
        else:
            trade_charges = Decimal("0.00")

        abs_pnl = abs(trade_pnl)
        sell_turnover = Decimal("0.00")
        if inst == "FUT":
            leg_turnover = abs_pnl
            futures_turnover += leg_turnover
        else:
            if t.get("sell_turnover") is not None:
                sell_turnover = quantize_currency(to_decimal(t["sell_turnover"]))
            elif side == "SELL":
                if qty <= Decimal("0") or entry_p <= Decimal("0"):
                    raise OutOfRangeFinancialValueError(
                        f"trades[{idx}] short option leg requires positive quantity and entry_price or explicit sell_turnover"
                    )
                sell_turnover = quantize_currency(qty * entry_p)
            leg_turnover = abs_pnl + sell_turnover
            options_turnover += leg_turnover

        leg_turnover = quantize_currency(leg_turnover)
        total_turnover += leg_turnover
        gross_pnl += trade_pnl
        total_charges += trade_charges

        trade_breakdowns.append({
            "index": idx,
            "instrument_type": inst,
            "side": side,
            "gross_pnl": str(quantize_currency(trade_pnl)),
            "charges": str(trade_charges),
            "net_pnl": str(quantize_currency(trade_pnl - trade_charges)),
            "sell_turnover": str(sell_turnover),
            "icai_turnover": str(leg_turnover),
        })

    total_turnover = quantize_currency(total_turnover)
    futures_turnover = quantize_currency(futures_turnover)
    options_turnover = quantize_currency(options_turnover)
    gross_pnl = quantize_currency(gross_pnl)
    total_charges = quantize_currency(total_charges)
    net_pnl = quantize_currency(gross_pnl - total_charges)

    tax_audit_required = total_turnover > SEC_44AB_DIGITAL_LIMIT
    advisory_warning = total_turnover > SEC_44AB_WARNING_LIMIT

    if tax_audit_required:
        audit_status = "AUDIT_REQUIRED"
        audit_message = (
            f"ICAI F&O turnover ₹{total_turnover} exceeds ₹10 Cr Sec 44AB digital-mode limit; "
            "statutory tax audit u/s 44AB is mandatory."
        )
    elif advisory_warning:
        audit_status = "APPROACHING_THRESHOLD"
        audit_message = (
            f"ICAI F&O turnover ₹{total_turnover} exceeds ₹8 Cr advisory threshold; "
            "approaching ₹10 Cr Sec 44AB digital-mode audit limit."
        )
    else:
        audit_status = "WITHIN_LIMIT"
        audit_message = "ICAI F&O turnover is within the ₹10 Cr Sec 44AB digital-mode limit."

    return {
        "total_turnover": str(total_turnover),
        "futures_turnover": str(futures_turnover),
        "options_turnover": str(options_turnover),
        "gross_pnl": str(gross_pnl),
        "total_charges": str(total_charges),
        "net_pnl": str(net_pnl),
        "sec_44ab_threshold": str(SEC_44AB_DIGITAL_LIMIT),
        "tax_audit_required": tax_audit_required,
        "advisory_warning": advisory_warning,
        "audit_status": audit_status,
        "audit_message": audit_message,
        "trade_count": len(trades),
        "trade_breakdowns": trade_breakdowns,
    }


def _resolve_exec_timestamp_sort_key(exec_row: Dict[str, Any]) -> Tuple[int, str]:
    raw = exec_row.get("executed_at") or exec_row.get("trade_date") or exec_row.get("created_at")
    if not isinstance(raw, str) or not raw.strip():
        return (1, "")
    return (0, raw.strip())


def _resolve_exec_charges(
    exec_row: Dict[str, Any],
    fallback_inst: str,
    auto_compute_charges: bool,
) -> Decimal:
    charge_keys = ("brokerage", "exchange_charges", "sebi_charges", "stamp_duty", "gst", "stt")
    if any(exec_row.get(k) is not None for k in charge_keys):
        total = sum(
            (to_decimal(exec_row.get(k), "0.00") for k in charge_keys if exec_row.get(k) is not None),
            Decimal("0.00"),
        )
        return quantize_currency(total)
    explicit = exec_row.get("total_charges") if exec_row.get("total_charges") is not None else exec_row.get("charges")
    if explicit is not None:
        return quantize_currency(to_decimal(explicit))
    if auto_compute_charges:
        inst = _validate_instrument_type(exec_row.get("instrument_type") or fallback_inst)
        side = _validate_side(exec_row.get("side") or "BUY")
        qty = to_decimal(exec_row.get("quantity") or 0)
        prc = to_decimal(exec_row.get("price") or 0)
        exec_dt = exec_row.get("executed_at") or exec_row.get("trade_date") or exec_row.get("created_at")
        return calculate_zerodha_charges(inst, side, qty, prc, trade_date=exec_dt)["total_charges"]
    return Decimal("0.00")


def _resolve_exec_unique_key(exec_row: Dict[str, Any], idx: int) -> Tuple[str, Optional[str]]:
    raw_eid = exec_row.get("execution_id")
    if isinstance(raw_eid, str) and raw_eid.strip():
        eid = raw_eid.strip()
        return f"exec:{eid}", eid
    raw_id = exec_row.get("id")
    if isinstance(raw_id, str) and raw_id.strip():
        rid = raw_id.strip()
        return f"id:{rid}", rid
    return f"__row:{idx}", None


def reconcile_position_executions(
    executions: List[Dict[str, Any]],
    position_id: Optional[str] = None,
    position_side: Optional[str] = None,
    instrument_type: str = "CE",
    cost_method: str = "FIFO",
    auto_compute_charges: bool = False,
    seed_entry_lot: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """
    Reconciles executions for a position with execution_id deduplication and
    FIFO / weighted-average realized P&L + proportional entry-charge allocation.
    """
    method = str(cost_method or "FIFO").strip().upper()
    if method not in ("FIFO", "WEIGHTED_AVERAGE"):
        raise InvalidFinancialDataError(f"Unsupported cost_method '{cost_method}'; expected 'FIFO' or 'WEIGHTED_AVERAGE'")
    fallback_inst = _validate_instrument_type(instrument_type)

    seen_keys = set()
    duplicate_ids: List[str] = []
    indexed_unique: List[Tuple[Tuple[int, str], int, Dict[str, Any], str]] = []

    for idx, ex in enumerate(executions):
        key, explicit_id = _resolve_exec_unique_key(ex, idx)
        if key in seen_keys:
            if explicit_id:
                duplicate_ids.append(explicit_id)
            continue
        seen_keys.add(key)
        indexed_unique.append((_resolve_exec_timestamp_sort_key(ex), idx, ex, explicit_id or key))

    indexed_unique.sort(key=lambda item: (item[0], item[1]))

    lots: List[Dict[str, Decimal]] = []
    total_charges = Decimal("0.00")
    gross_realized = Decimal("0.00")
    net_realized = Decimal("0.00")
    closed_qty = Decimal("0")
    over_exit_detected = False
    over_exit_qty = Decimal("0")
    breakdowns: List[Dict[str, Any]] = []

    if seed_entry_lot and to_decimal(seed_entry_lot.get("quantity", 0)) > Decimal("0"):
        s_qty = to_decimal(seed_entry_lot["quantity"])
        s_px = to_decimal(seed_entry_lot["avg_price"])
        s_ch = quantize_currency(to_decimal(seed_entry_lot.get("entry_charges", "0.00")))
        lots.append({"remaining_qty": s_qty, "price": s_px, "remaining_charges": s_ch})
        total_charges += s_ch

    inferred_open_side: Optional[str] = _validate_side(position_side) if position_side else None
    if inferred_open_side is None:
        for _, _, ex, _ in indexed_unique:
            act = str(ex.get("action") or "ENTRY").strip().upper()
            if act in ("ENTRY", "ADD"):
                inferred_open_side = _validate_side(ex.get("side") or "BUY")
                break
        if inferred_open_side is None and indexed_unique:
            inferred_open_side = _validate_side(indexed_unique[0][2].get("side") or "BUY")
        if inferred_open_side is None:
            inferred_open_side = "BUY"

    def _is_exit(ex_row: Dict[str, Any], side_str: str) -> bool:
        act = str(ex_row.get("action") or "").strip().upper()
        if act in ("EXIT", "PARTIAL_EXIT"):
            return True
        if act in ("ENTRY", "ADD"):
            return False
        return side_str != inferred_open_side

    for _, _, ex, key_id in indexed_unique:
        qty = to_decimal(ex.get("quantity", 0))
        price = to_decimal(ex.get("price", 0))
        if qty <= Decimal("0") or price < Decimal("0"):
            continue
        side_str = _validate_side(ex.get("side") or inferred_open_side)
        act_str = str(ex.get("action") or ("EXIT" if side_str != inferred_open_side else "ENTRY")).strip().upper()
        exec_charges = _resolve_exec_charges(ex, fallback_inst, auto_compute_charges)
        total_charges += exec_charges

        if not _is_exit(ex, side_str):
            if method == "WEIGHTED_AVERAGE" and lots:
                pool = lots[0]
                new_qty = pool["remaining_qty"] + qty
                pool["price"] = (pool["remaining_qty"] * pool["price"] + qty * price) / new_qty
                pool["remaining_qty"] = new_qty
                pool["remaining_charges"] = quantize_currency(pool["remaining_charges"] + exec_charges)
            else:
                lots.append({"remaining_qty": qty, "price": price, "remaining_charges": exec_charges})
            breakdowns.append({
                "execution_id": key_id,
                "position_id": ex.get("position_id") or position_id,
                "action": act_str,
                "side": side_str,
                "quantity": float(qty),
                "price": float(price),
                "charges": str(exec_charges),
                "allocated_entry_charges": "0.00",
                "gross_pnl": "0.00",
                "net_pnl": "0.00",
                "executed_at": ex.get("executed_at") or ex.get("trade_date") or ex.get("created_at"),
                "unmatched_exit_quantity": 0.0,
            })
            continue

        qty_to_close = qty
        exec_gross = Decimal("0.00")
        exec_alloc_entry = Decimal("0.00")

        while qty_to_close > Decimal("0.00000001") and lots:
            lot = lots[0]
            match_qty = min(qty_to_close, lot["remaining_qty"])
            unit_diff = (price - lot["price"]) if inferred_open_side == "BUY" else (lot["price"] - price)
            lot_gross = quantize_currency(match_qty * unit_diff)
            if abs(match_qty - lot["remaining_qty"]) <= Decimal("0.00000001"):
                alloc_charges = lot["remaining_charges"]
            else:
                alloc_charges = quantize_currency((lot["remaining_charges"] * match_qty) / lot["remaining_qty"])

            exec_gross += lot_gross
            exec_alloc_entry += alloc_charges
            lot["remaining_qty"] -= match_qty
            lot["remaining_charges"] = quantize_currency(lot["remaining_charges"] - alloc_charges)
            qty_to_close -= match_qty
            closed_qty += match_qty

            if lot["remaining_qty"] <= Decimal("0.00000001"):
                lots.pop(0)

        unmatched_qty = Decimal("0")
        if qty_to_close > Decimal("0.000001"):
            over_exit_detected = True
            unmatched_qty = qty_to_close
            over_exit_qty += qty_to_close

        exec_gross = quantize_currency(exec_gross)
        exec_alloc_entry = quantize_currency(exec_alloc_entry)
        exec_net = quantize_currency(exec_gross - exec_alloc_entry - exec_charges)
        gross_realized += exec_gross
        net_realized += exec_net

        breakdowns.append({
            "execution_id": key_id,
            "position_id": ex.get("position_id") or position_id,
            "action": act_str,
            "side": side_str,
            "quantity": float(qty),
            "price": float(price),
            "charges": str(exec_charges),
            "allocated_entry_charges": str(exec_alloc_entry),
            "gross_pnl": str(exec_gross),
            "net_pnl": str(exec_net),
            "executed_at": ex.get("executed_at") or ex.get("trade_date") or ex.get("created_at"),
            "unmatched_exit_quantity": float(round(unmatched_qty, 4)),
        })

    open_qty = sum((l["remaining_qty"] for l in lots), Decimal("0"))
    remaining_charges = quantize_currency(sum((l["remaining_charges"] for l in lots), Decimal("0.00")))
    avg_entry_price = 0.0
    if open_qty > Decimal("0"):
        avg_entry_price = round(float(sum((l["remaining_qty"] * l["price"] for l in lots), Decimal("0")) / open_qty), 4)
    else:
        entry_rows = [b for b in breakdowns if b["action"] in ("ENTRY", "ADD")]
        e_qty = sum(b["quantity"] for b in entry_rows)
        if e_qty > 0:
            avg_entry_price = round(sum(b["quantity"] * b["price"] for b in entry_rows) / e_qty, 4)
        elif seed_entry_lot:
            avg_entry_price = float(seed_entry_lot["avg_price"])

    if not indexed_unique and not seed_entry_lot:
        recon_status = "NO_EXECUTIONS"
    elif over_exit_detected:
        recon_status = "OVER_EXIT_MISMATCH"
    else:
        recon_status = "RECONCILED"

    return {
        "position_id": position_id,
        "cost_method": method,
        "open_quantity": float(round(open_qty, 4)),
        "closed_quantity": float(round(closed_qty, 4)),
        "avg_entry_price": avg_entry_price,
        "remaining_unallocated_entry_charges": str(remaining_charges),
        "gross_realized_pnl": str(quantize_currency(gross_realized)),
        "net_realized_pnl": str(quantize_currency(net_realized)),
        "total_charges": str(quantize_currency(total_charges)),
        "status": "OPEN" if open_qty > Decimal("0") else "CLOSED",
        "execution_count": len(indexed_unique),
        "duplicate_execution_count": len(duplicate_ids),
        "duplicate_execution_ids": duplicate_ids,
        "over_exit_detected": over_exit_detected,
        "over_exit_quantity": float(round(over_exit_qty, 4)),
        "reconciliation_status": recon_status,
        "executions": breakdowns,
    }


def calculate_next_exit_execution_metrics(
    position: Dict[str, Any],
    existing_executions: List[Dict[str, Any]],
    exit_quantity: float,
    exit_price: float,
    execution_id: Optional[str] = None,
    cost_method: str = "FIFO",
    executed_at: Optional[str] = None,
    contract_charges: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """
    Computes realized P&L and proportional entry-charge allocation for a prospective
    exit / partial-exit execution using canonical reconcile_position_executions.
    """
    inst = _validate_instrument_type(position.get("instrument_type") or "")
    pos_side = _validate_side(position.get("side") or "")
    exit_side = "SELL" if pos_side == "BUY" else "BUY"
    exit_qty = float(exit_quantity)
    exit_px = float(exit_price)

    raw_charges = resolve_contract_or_estimated_fno_charges(
        inst,
        exit_side,
        exit_qty,
        exit_px,
        contract_charges=contract_charges,
        trade_date=executed_at,
    )
    exit_charges = {
        k: (str(v) if isinstance(v, Decimal) else v)
        for k, v in raw_charges.items()
    }

    norm_exec_id = str(execution_id).strip() if execution_id else ""
    if norm_exec_id and any(
        str(e.get("execution_id") or "").strip() == norm_exec_id
        for e in existing_executions
    ):
        return {
            "is_duplicate_execution_id": True,
            "exit_side": exit_side,
            "exit_charges": exit_charges,
            "allocated_entry_charges": "0.00",
            "gross_pnl": "0.00",
            "net_pnl": "0.00",
            "remaining_quantity": float(position.get("quantity") or 0),
            "is_full_close": False,
            "exceeds_open_quantity": False,
        }

    has_entry_exec = any(
        str(e.get("action") or "").strip().upper() in ("ENTRY", "ADD")
        for e in existing_executions
    )
    orig_raw = position.get("original_quantity")
    pos_qty = float(position.get("quantity") or 0)
    closed_qty = float(position.get("closed_quantity") or 0)
    seeded_original_qty = (
        float(orig_raw)
        if orig_raw is not None and float(orig_raw) > 0
        else round(pos_qty + closed_qty, 4)
    )
    seed_entry_lot = None
    if not has_entry_exec:
        avg_p = float(position.get("avg_price") or 0)
        entry_ch = calculate_zerodha_charges(
            inst,
            pos_side,
            seeded_original_qty,
            avg_p,
            trade_date=position.get("entry_date") or position.get("created_at"),
        )["total_charges"]
        seed_entry_lot = {
            "quantity": seeded_original_qty,
            "avg_price": avg_p,
            "entry_charges": str(entry_ch),
        }

    before_state = reconcile_position_executions(
        executions=existing_executions,
        position_id=str(position.get("id") or ""),
        position_side=pos_side,
        instrument_type=inst,
        cost_method=cost_method,
        auto_compute_charges=True,
        seed_entry_lot=seed_entry_lot,
    )
    current_open_qty = (
        before_state["open_quantity"] if before_state["open_quantity"] > 0 else pos_qty
    )
    if exit_qty > current_open_qty + 1e-6:
        return {
            "is_duplicate_execution_id": False,
            "exit_side": exit_side,
            "exit_charges": exit_charges,
            "allocated_entry_charges": "0.00",
            "gross_pnl": "0.00",
            "net_pnl": "0.00",
            "remaining_quantity": current_open_qty,
            "is_full_close": False,
            "exceeds_open_quantity": True,
        }

    is_full = abs(current_open_qty - exit_qty) <= 1e-6
    synthetic_exec = {
        "execution_id": norm_exec_id or "__pending_exit__",
        "position_id": str(position.get("id") or ""),
        "instrument_type": inst,
        "side": exit_side,
        "action": "EXIT" if is_full else "PARTIAL_EXIT",
        "quantity": exit_qty,
        "price": exit_px,
        "brokerage": exit_charges["brokerage"],
        "exchange_charges": exit_charges["exchange_charges"],
        "sebi_charges": exit_charges["sebi_charges"],
        "stamp_duty": exit_charges["stamp_duty"],
        "gst": exit_charges["gst"],
        "stt": exit_charges["stt"],
        "executed_at": executed_at or datetime.now(timezone.utc).isoformat(),
    }
    after_state = reconcile_position_executions(
        executions=[*existing_executions, synthetic_exec],
        position_id=str(position.get("id") or ""),
        position_side=pos_side,
        instrument_type=inst,
        cost_method=cost_method,
        auto_compute_charges=True,
        seed_entry_lot=seed_entry_lot,
    )
    latest = after_state["executions"][-1]
    remaining_quantity = round(max(0.0, current_open_qty - exit_qty), 4)
    return {
        "is_duplicate_execution_id": False,
        "exit_side": exit_side,
        "exit_charges": exit_charges,
        "allocated_entry_charges": latest["allocated_entry_charges"],
        "gross_pnl": latest["gross_pnl"],
        "net_pnl": latest["net_pnl"],
        "remaining_quantity": remaining_quantity,
        "is_full_close": remaining_quantity <= 1e-6,
        "exceeds_open_quantity": False,
    }


def evaluate_fno_portfolio(
    positions: List[Dict[str, Any]],
    executions: Optional[List[Dict[str, Any]]] = None,
    trades: Optional[List[Dict[str, Any]]] = None,
    option_chain: Optional[List[Dict[str, Any]]] = None,
    valuation_date: Optional[str] = None,
    risk_free_rate: float = DEFAULT_RISK_FREE_RATE,
    dividend_yield: float = 0.0,
    cost_method: str = "FIFO",
) -> Dict[str, Any]:
    """
    Authoritative F&O portfolio valuation with zero hardcoded Greeks or fixed ₹1.1L/lot margin.
    Distinguishes theoretical BSM Greeks from broker-reported Greeks, reconciles realized P&L
    across partial exits and execution_ids, and fails closed with None on incomplete market data.
    """
    r = _to_float_finite(risk_free_rate, "risk_free_rate")
    q = _to_float_finite(dividend_yield, "dividend_yield")
    chain = option_chain or []

    duplicate_exec_ids: List[str] = []
    seen_primary = set()
    merged_execs: List[Dict[str, Any]] = []
    for ex in (executions or []):
        eid = str(ex.get("execution_id") or "").strip()
        if eid:
            if eid in seen_primary:
                duplicate_exec_ids.append(eid)
                continue
            seen_primary.add(eid)
        merged_execs.append(ex)

    seen_trades = set()
    for tr in (trades or []):
        eid = str(tr.get("execution_id") or "").strip()
        if eid:
            if eid in seen_primary:
                continue
            if eid in seen_trades:
                duplicate_exec_ids.append(eid)
                continue
            seen_trades.add(eid)
        merged_execs.append(tr)

    pos_ids = {str(p.get("id")) for p in positions if p.get("id") is not None}
    execs_by_pos: Dict[str, List[Dict[str, Any]]] = {}
    unlinked_execs: List[Dict[str, Any]] = []
    for ex in merged_execs:
        pid = str(ex.get("position_id")) if ex.get("position_id") is not None else None
        if pid and pid in pos_ids:
            execs_by_pos.setdefault(pid, []).append(ex)
        else:
            unlinked_execs.append(ex)

    spot_by_symbol: Dict[str, float] = {}
    for q_row in chain:
        sym = str(q_row.get("symbol") or "").strip().upper()
        s_raw = q_row.get("spot") if q_row.get("spot") is not None else q_row.get("underlying_spot")
        if sym and s_raw is not None and not isinstance(s_raw, bool):
            try:
                sf = float(s_raw)
                if math.isfinite(sf) and sf > 0.0:
                    spot_by_symbol[sym] = sf
            except (TypeError, ValueError):
                pass

    evaluated_positions: List[Dict[str, Any]] = []
    over_exit_pos_ids: List[str] = []
    open_count = 0
    closed_count = 0
    total_open_lots = 0.0
    known_unrealized = Decimal("0.00")
    priced_open_count = 0
    unpriced_open_count = 0
    total_realized = Decimal("0.00")

    verified_capital = Decimal("0.00")
    unverified_margin_count = 0
    long_opt_premium = Decimal("0.00")
    broker_margin_total = Decimal("0.00")
    has_broker_margin = False
    user_margin_total = Decimal("0.00")
    has_user_margin = False
    total_notional_exposure = Decimal("0.00")
    total_estimated_span_margin = Decimal("0.00")

    winning_trades = 0
    losing_trades = 0

    theo_all_complete = True
    theo_net_delta = 0.0
    theo_net_gamma = 0.0
    theo_net_theta = 0.0
    theo_net_vega = 0.0
    theo_net_rho = 0.0
    theo_missing_legs: List[Dict[str, Any]] = []
    theo_missing_reasons = set()

    broker_covered = 0
    broker_open_count = 0
    broker_net_delta = 0.0
    broker_net_gamma = 0.0
    broker_net_theta = 0.0
    broker_net_vega = 0.0
    broker_net_rho = 0.0
    has_b_delta = True
    has_b_gamma = True
    has_b_theta = True
    has_b_vega = True
    has_b_rho = True
    broker_sources = set()

    for idx, pos in enumerate(positions):
        pid = str(pos.get("id") or f"pos_{idx}")
        sym = str(pos.get("symbol") or "").strip().upper()
        inst = _validate_instrument_type(pos.get("instrument_type") or "")
        side = _validate_side(pos.get("side") or "")
        status = str(pos.get("status") or "OPEN").strip().upper()
        is_closed = status == "CLOSED"

        pos_execs = execs_by_pos.get(pid, [])
        has_entry_exec = any(str(e.get("action") or "").strip().upper() in ("ENTRY", "ADD") for e in pos_execs)
        has_exit_exec = any(
            str(e.get("action") or "").strip().upper() in ("EXIT", "PARTIAL_EXIT")
            or str(e.get("side") or "").strip().upper() != side
            for e in pos_execs
        )

        orig_qty = pos.get("original_quantity")
        seeded_qty = float(orig_qty) if orig_qty is not None and float(orig_qty) > 0 else float(pos.get("quantity") or 0) + float(pos.get("closed_quantity") or 0)
        seed_lot = None
        if not has_entry_exec and has_exit_exec and seeded_qty > 0:
            avg_p = float(pos.get("avg_price") or 0)
            pos_dt = pos.get("entry_date") or pos.get("created_at")
            seed_lot = {
                "quantity": seeded_qty,
                "avg_price": avg_p,
                "entry_charges": str(calculate_zerodha_charges(inst, side, seeded_qty, avg_p, trade_date=pos_dt)["total_charges"]),
            }

        recon = reconcile_position_executions(
            executions=pos_execs,
            position_id=pid,
            position_side=side,
            instrument_type=inst,
            cost_method=cost_method,
            auto_compute_charges=True,
            seed_entry_lot=seed_lot,
        )
        if recon["duplicate_execution_ids"]:
            duplicate_exec_ids.extend(recon["duplicate_execution_ids"])
        if recon["over_exit_detected"]:
            over_exit_pos_ids.append(pid)

        open_qty = 0.0 if is_closed else (recon["open_quantity"] if has_entry_exec else float(pos.get("quantity") or 0))
        closed_qty = recon["closed_quantity"] if recon["closed_quantity"] > 0 else (float(pos.get("quantity") or 0) if is_closed else float(pos.get("closed_quantity") or 0))
        avg_entry = recon["avg_entry_price"] if recon["avg_entry_price"] > 0 else float(pos.get("avg_price") or 0)

        pos_realized = Decimal("0.00")
        realized_source = "NONE"
        if has_exit_exec:
            pos_realized = to_decimal(recon["net_realized_pnl"])
            realized_source = "EXECUTION_LEDGER"
        elif pos.get("realized_pnl") is not None:
            pos_realized = quantize_currency(to_decimal(pos["realized_pnl"]))
            realized_source = "POSITION_REPORTED"
        elif is_closed and pos.get("exit_price") is not None:
            exit_px = to_decimal(pos["exit_price"])
            unit_diff = (exit_px - to_decimal(avg_entry)) if side == "BUY" else (to_decimal(avg_entry) - exit_px)
            pos_realized = quantize_currency(to_decimal(closed_qty) * unit_diff)
            realized_source = "ESTIMATED_GROSS_CLOSED"
        total_realized += pos_realized

        if is_closed or has_exit_exec:
            if pos_realized > Decimal("0"):
                winning_trades += 1
            elif pos_realized < Decimal("0"):
                losing_trades += 1

        strike_val = float(pos["strike_price"]) if pos.get("strike_price") is not None else None
        exp_date_str = str(pos["expiry_date"]).strip()[:10] if pos.get("expiry_date") else None
        chain_quote = _match_option_chain_quote(chain, sym, inst, None if inst == "FUT" else strike_val, exp_date_str)

        live_ltp: Optional[float] = None
        if pos.get("ltp") is not None and not isinstance(pos.get("ltp"), bool):
            ltp_f = float(pos["ltp"])
            if math.isfinite(ltp_f) and ltp_f >= 0.0:
                live_ltp = ltp_f
        if live_ltp is None:
            live_ltp = _extract_quote_price(chain_quote)

        unrealized_dec: Optional[Decimal] = Decimal("0.00")
        mtm_status = "CLOSED"
        if not is_closed and open_qty > 0:
            if live_ltp is not None:
                diff = (to_decimal(live_ltp) - to_decimal(avg_entry)) if side == "BUY" else (to_decimal(avg_entry) - to_decimal(live_ltp))
                unrealized_dec = quantize_currency(to_decimal(open_qty) * diff)
                mtm_status = "LIVE_LTP"
                known_unrealized += unrealized_dec
                priced_open_count += 1
            else:
                unrealized_dec = None
                mtm_status = "UNAVAILABLE_LTP"
                unpriced_open_count += 1

        raw_bm = pos.get("broker_margin")
        raw_um = pos.get("user_margin") if pos.get("user_margin") is not None else pos.get("margin_used")
        is_long_opt = inst != "FUT" and side == "BUY"
        capital_dec: Optional[Decimal] = Decimal("0.00")
        margin_source = "UNAVAILABLE"
        margin_verified = False

        if not is_closed and open_qty > 0:
            if raw_bm is not None and to_decimal(raw_bm) >= Decimal("0"):
                capital_dec = quantize_currency(to_decimal(raw_bm))
                margin_source = "USER_SUPPLIED" if pos.get("margin_source") == "USER_SUPPLIED" else "BROKER_REPORTED"
                margin_verified = True
                verified_capital += capital_dec
                if margin_source == "USER_SUPPLIED":
                    user_margin_total += capital_dec
                    has_user_margin = True
                else:
                    broker_margin_total += capital_dec
                    has_broker_margin = True
            elif raw_um is not None and to_decimal(raw_um) >= Decimal("0"):
                capital_dec = quantize_currency(to_decimal(raw_um))
                margin_source = "USER_SUPPLIED"
                margin_verified = True
                verified_capital += capital_dec
                user_margin_total += capital_dec
                has_user_margin = True
            elif is_long_opt:
                capital_dec = quantize_currency(to_decimal(avg_entry) * to_decimal(open_qty))
                margin_source = "PREMIUM_PAID"
                margin_verified = True
                verified_capital += capital_dec
                long_opt_premium += capital_dec
            else:
                capital_dec = None
                margin_source = "UNAVAILABLE"
                margin_verified = False
                unverified_margin_count += 1
        else:
            capital_dec = Decimal("0.00")
            if raw_bm is not None:
                margin_source = "USER_SUPPLIED" if pos.get("margin_source") == "USER_SUPPLIED" else "BROKER_REPORTED"
                margin_verified = True
            elif raw_um is not None:
                margin_source = "USER_SUPPLIED"
                margin_verified = True
            elif is_long_opt:
                margin_source = "PREMIUM_PAID"
                margin_verified = True

        roi_basis: Optional[Decimal] = None
        if is_closed:
            if raw_bm is not None:
                roi_basis = quantize_currency(to_decimal(raw_bm))
            elif raw_um is not None:
                roi_basis = quantize_currency(to_decimal(raw_um))
            elif is_long_opt:
                roi_basis = quantize_currency(to_decimal(avg_entry) * to_decimal(closed_qty))
        else:
            roi_basis = capital_dec

        active_pnl = pos_realized if is_closed else unrealized_dec
        pnl_pct: Optional[float] = None
        if active_pnl is not None and roi_basis is not None and roi_basis > Decimal("0"):
            pnl_pct = round(float(active_pnl / roi_basis * Decimal("100")), 2)

        theo_eval: Dict[str, Any] = {
            "status": "NOT_APPLICABLE",
            "methodology": "BSM_THEORETICAL",
            "missing_fields": [],
            "spot_used": None,
            "iv_used": None,
            "iv_source": None,
            "time_to_expiry_years": None,
            "theoretical_price": None,
            "delta": None,
            "unit_delta": None,
            "gamma": None,
            "theta_per_day": None,
            "vega_per_1pct": None,
            "rho": None,
            "moneyness": None,
        }
        raw_bg = _normalize_broker_greeks(pos.get("broker_greeks")) or _normalize_broker_greeks(chain_quote)
        broker_eval: Dict[str, Any] = {
            "status": "UNAVAILABLE",
            "source": None,
            "delta": None,
            "gamma": None,
            "theta_per_day": None,
            "vega_per_1pct": None,
            "rho": None,
            "iv": None,
        }

        if not is_closed and open_qty > 0:
            open_count += 1
            broker_open_count += 1
            lot_sz = float(pos.get("lot_size") or 1) or 1.0
            open_lots = float(pos["lots"]) if (pos.get("lots") is not None and not has_exit_exec and not has_entry_exec) else round(open_qty / lot_sz, 2)
            total_open_lots = round(total_open_lots + open_lots, 2)
            sign = 1.0 if side == "BUY" else -1.0

            if raw_bg:
                broker_covered += 1
                b_src = raw_bg.get("source") or "BROKER_REPORTED"
                broker_sources.add(b_src)
                scale = 1.0 if raw_bg.get("is_position_scaled") else sign * open_qty
                bd = round(scale * raw_bg["delta"], 4) if raw_bg.get("delta") is not None else None
                bg_v = round(scale * raw_bg["gamma"], 6) if raw_bg.get("gamma") is not None else None
                bt = round(scale * raw_bg["theta_per_day"], 4) if raw_bg.get("theta_per_day") is not None else None
                bv = round(scale * raw_bg["vega_per_1pct"], 4) if raw_bg.get("vega_per_1pct") is not None else None
                br = round(scale * raw_bg["rho"], 4) if raw_bg.get("rho") is not None else None
                broker_eval = {
                    "status": "REPORTED",
                    "source": b_src,
                    "delta": bd,
                    "gamma": bg_v,
                    "theta_per_day": bt,
                    "vega_per_1pct": bv,
                    "rho": br,
                    "iv": raw_bg.get("iv"),
                }
                if bd is not None:
                    broker_net_delta += bd
                else:
                    has_b_delta = False
                if bg_v is not None:
                    broker_net_gamma += bg_v
                else:
                    has_b_gamma = False
                if bt is not None:
                    broker_net_theta += bt
                else:
                    has_b_theta = False
                if bv is not None:
                    broker_net_vega += bv
                else:
                    has_b_vega = False
                if br is not None:
                    broker_net_rho += br
                else:
                    has_b_rho = False

            spot_raw = (
                pos.get("underlying_spot")
                if pos.get("underlying_spot") is not None
                else (
                    pos.get("spot")
                    if pos.get("spot") is not None
                    else (
                        chain_quote.get("spot")
                        if chain_quote and chain_quote.get("spot") is not None
                        else (chain_quote.get("underlying_spot") if chain_quote else spot_by_symbol.get(sym))
                    )
                )
            )
            spot_val: Optional[float] = None
            if spot_raw is not None and not isinstance(spot_raw, bool):
                sf = float(spot_raw)
                if math.isfinite(sf) and sf > 0.0:
                    spot_val = sf

            exp_days = _compute_expiry_days_from_date(
                exp_date_str or (chain_quote.get("expiry_date") if chain_quote else None),
                valuation_date,
            )

            if inst == "FUT":
                pos_delta = round(sign * open_qty, 4)
                theo_eval = {
                    "status": "COMPUTED",
                    "methodology": "BSM_THEORETICAL",
                    "missing_fields": [],
                    "spot_used": spot_val,
                    "iv_used": None,
                    "iv_source": "FUTURES_LINEAR",
                    "time_to_expiry_years": round(exp_days / 365.0, 6) if exp_days is not None else None,
                    "theoretical_price": None,
                    "delta": pos_delta,
                    "unit_delta": 1.0,
                    "gamma": 0.0,
                    "theta_per_day": 0.0,
                    "vega_per_1pct": 0.0,
                    "rho": 0.0,
                    "moneyness": None,
                }
                theo_net_delta += pos_delta
            else:
                missing_fields: List[str] = []
                if spot_val is None:
                    missing_fields.append("spot")
                if strike_val is None or strike_val <= 0.0:
                    missing_fields.append("strike")
                if exp_days is None:
                    missing_fields.append("expiry")

                iv_val: Optional[float] = None
                iv_source: Optional[str] = None
                explicit_iv = pos.get("implied_volatility") if pos.get("implied_volatility") is not None else pos.get("iv")
                if explicit_iv is None:
                    explicit_iv = _extract_quote_iv(chain_quote)
                    if explicit_iv is not None:
                        iv_source = "OPTION_CHAIN_IV"
                else:
                    explicit_iv = float(explicit_iv)
                    iv_source = "POSITION_IV"

                if explicit_iv is not None and math.isfinite(float(explicit_iv)) and float(explicit_iv) >= 0.0:
                    iv_val = float(explicit_iv)
                elif exp_days is not None and exp_days <= 0.0:
                    iv_val = 0.0
                    iv_source = "EXPIRED"
                elif live_ltp is not None and live_ltp > 0.0 and spot_val is not None and strike_val is not None and exp_days is not None and exp_days > 0.0:
                    solved = solve_implied_volatility(live_ltp, spot_val, strike_val, exp_days / 365.0, r, inst, q)
                    if solved["converged"] and solved["iv"] is not None:
                        iv_val = float(solved["iv"])
                        iv_source = "SOLVED_FROM_OPTION_CHAIN" if chain_quote else "SOLVED_FROM_LTP"
                    else:
                        missing_fields.append(f"iv_solve_failed:{solved['reason']}")
                else:
                    missing_fields.append("iv_or_option_price")

                if not missing_fields and spot_val is not None and strike_val is not None and exp_days is not None and iv_val is not None:
                    t_years = max(0.0, exp_days) / 365.0
                    g = calculate_option_greeks(spot_val, strike_val, t_years, r, iv_val, inst, q)
                    pos_delta = round(sign * open_qty * g["delta"], 4)
                    pos_gamma = round(sign * open_qty * g["gamma"], 6)
                    pos_theta = round(sign * open_qty * g["theta_per_day"], 4)
                    pos_vega = round(sign * open_qty * g["vega_per_1pct"], 4)
                    pos_rho = round(sign * open_qty * g["rho"], 4)
                    theo_eval = {
                        "status": "COMPUTED",
                        "methodology": "BSM_THEORETICAL",
                        "missing_fields": [],
                        "spot_used": spot_val,
                        "iv_used": iv_val,
                        "iv_source": iv_source,
                        "time_to_expiry_years": round(t_years, 6),
                        "theoretical_price": g["theoretical_price"],
                        "delta": pos_delta,
                        "unit_delta": g["delta"],
                        "gamma": pos_gamma,
                        "theta_per_day": pos_theta,
                        "vega_per_1pct": pos_vega,
                        "rho": pos_rho,
                        "moneyness": g["moneyness"],
                    }
                    theo_net_delta += pos_delta
                    theo_net_gamma += pos_gamma
                    theo_net_theta += pos_theta
                    theo_net_vega += pos_vega
                    theo_net_rho += pos_rho
                else:
                    theo_all_complete = False
                    for mf in missing_fields:
                        theo_missing_reasons.add(mf)
                    theo_missing_legs.append({"index": idx, "symbol": sym, "missing_fields": missing_fields})
                    theo_eval = {
                        "status": "INCOMPLETE_MARKET_DATA",
                        "methodology": "BSM_THEORETICAL",
                        "missing_fields": missing_fields,
                        "spot_used": spot_val,
                        "iv_used": iv_val,
                        "iv_source": iv_source,
                        "time_to_expiry_years": round(max(0.0, exp_days) / 365.0, 6) if exp_days is not None else None,
                        "theoretical_price": None,
                        "delta": None,
                        "unit_delta": None,
                        "gamma": None,
                        "theta_per_day": None,
                        "vega_per_1pct": None,
                        "rho": None,
                        "moneyness": None,
                    }
        else:
            closed_count += 1

        notional_exposure_dec = Decimal("0.00")
        estimated_margin_advisory_dec: Optional[Decimal] = None
        if not is_closed and open_qty > 0:
            ref_px_val = (
                (live_ltp if (inst == "FUT" and live_ltp is not None and live_ltp > 0) else None)
                or (theo_eval.get("spot_used") if inst != "FUT" else None)
                or (strike_val if (inst != "FUT" and strike_val is not None and strike_val > 0) else None)
                or (live_ltp if (live_ltp is not None and live_ltp > 0) else None)
                or avg_entry
            )
            if ref_px_val is not None and float(ref_px_val) > 0:
                notional_exposure_dec = quantize_currency(to_decimal(open_qty) * to_decimal(ref_px_val))
                total_notional_exposure += notional_exposure_dec
                if inst == "FUT":
                    estimated_margin_advisory_dec = quantize_currency(notional_exposure_dec * Decimal("0.15"))
                elif side == "BUY":
                    estimated_margin_advisory_dec = quantize_currency(to_decimal(avg_entry) * to_decimal(open_qty))
                else:
                    estimated_margin_advisory_dec = quantize_currency(notional_exposure_dec * Decimal("0.18"))
                total_estimated_span_margin += estimated_margin_advisory_dec

        evaluated_positions.append({
            "position_id": pid,
            "symbol": sym,
            "instrument_type": inst,
            "side": side,
            "status": status,
            "open_quantity": open_qty,
            "closed_quantity": closed_qty,
            "avg_entry_price": avg_entry,
            "live_ltp": live_ltp,
            "mtm_status": mtm_status,
            "unrealized_pnl": str(unrealized_dec) if unrealized_dec is not None else None,
            "realized_pnl": str(quantize_currency(pos_realized)),
            "realized_pnl_source": realized_source,
            "capital_deployed": str(capital_dec) if capital_dec is not None else None,
            "margin_source": margin_source,
            "margin_verified": margin_verified,
            "notional_exposure": str(notional_exposure_dec),
            "estimated_margin_advisory": str(estimated_margin_advisory_dec) if estimated_margin_advisory_dec is not None else None,
            "estimated_margin_methodology": "ESTIMATED_EXCHANGE_SPAN_EXPOSURE_NOT_BROKER_REPORTED" if estimated_margin_advisory_dec is not None else None,
            "pnl_percent": pnl_pct,
            "theoretical_greeks": theo_eval,
            "broker_greeks": broker_eval,
            "reconciliation": recon,
        })

    unlinked_realized = Decimal("0.00")
    if unlinked_execs:
        grouped_unlinked: Dict[str, List[Dict[str, Any]]] = {}
        for ex in unlinked_execs:
            k = str(ex.get("position_id") or f"{ex.get('symbol','')}:{ex.get('instrument_type','')}:{ex.get('strike_price','')}:{ex.get('expiry_date','')}")
            grouped_unlinked.setdefault(k, []).append(ex)
        for k, grp in grouped_unlinked.items():
            has_ex = any(str(e.get("action") or "").upper() in ("EXIT", "PARTIAL_EXIT") for e in grp)
            has_en = any(str(e.get("action") or "").upper() in ("ENTRY", "ADD") for e in grp)
            if has_en and has_ex:
                ur = reconcile_position_executions(grp, position_id=k, cost_method=cost_method, auto_compute_charges=True)
                unlinked_realized += to_decimal(ur["net_realized_pnl"])
                if ur["duplicate_execution_ids"]:
                    duplicate_exec_ids.extend(ur["duplicate_execution_ids"])
            elif has_ex:
                for ex in grp:
                    if str(ex.get("action") or "").upper() in ("EXIT", "PARTIAL_EXIT"):
                        unlinked_realized += to_decimal(ex.get("net_pnl") if ex.get("net_pnl") is not None else (ex.get("pnl") or 0))
        total_realized += unlinked_realized

    total_realized = quantize_currency(total_realized)
    known_unrealized = quantize_currency(known_unrealized)
    total_unrealized_dec: Optional[Decimal] = Decimal("0.00") if open_count == 0 else (known_unrealized if unpriced_open_count == 0 else None)
    unrealized_status = (
        "NO_OPEN_POSITIONS" if open_count == 0
        else ("COMPLETE" if unpriced_open_count == 0 else ("PARTIAL" if priced_open_count > 0 else "UNAVAILABLE"))
    )

    verified_capital = quantize_currency(verified_capital)
    margin_status = (
        "NO_OPEN_POSITIONS" if open_count == 0
        else ("VERIFIED" if unverified_margin_count == 0 else ("PARTIAL" if verified_capital > Decimal("0") else "UNAVAILABLE"))
    )
    total_capital_dec: Optional[Decimal] = Decimal("0.00") if open_count == 0 else (verified_capital if unverified_margin_count == 0 else None)

    total_trades_cnt = winning_trades + losing_trades
    win_rate = round((winning_trades / total_trades_cnt) * 100.0, 1) if total_trades_cnt > 0 else 0.0
    broker_all_cov = broker_open_count > 0 and broker_covered == broker_open_count

    return {
        "positions": evaluated_positions,
        "summary": {
            "open_count": open_count,
            "closed_count": closed_count,
            "total_open_lots": total_open_lots,
            "total_unrealized_pnl": str(total_unrealized_dec) if total_unrealized_dec is not None else None,
            "known_unrealized_pnl": str(known_unrealized),
            "priced_open_positions_count": priced_open_count,
            "unpriced_open_positions_count": unpriced_open_count,
            "unrealized_pnl_status": unrealized_status,
            "total_realized_pnl": str(total_realized),
            "net_total_pnl": str(quantize_currency(total_unrealized_dec + total_realized)) if total_unrealized_dec is not None else None,
            "total_capital_deployed": str(total_capital_dec) if total_capital_dec is not None else None,
            "verified_capital_deployed": str(verified_capital),
            "unverified_margin_positions_count": unverified_margin_count,
            "margin_status": margin_status,
            "total_notional_exposure": str(quantize_currency(total_notional_exposure)),
            "estimated_span_exposure_margin_advisory": str(quantize_currency(total_estimated_span_margin)),
            "estimated_margin_disclosure": "Advisory SPAN+Exposure estimate (~15% FUT / ~18% short options); never replaces broker-reported margin.",
            "long_option_premium_deployed": str(quantize_currency(long_opt_premium)),
            "broker_margin_total": str(quantize_currency(broker_margin_total)) if has_broker_margin else None,
            "user_supplied_margin_total": str(quantize_currency(user_margin_total)) if has_user_margin else None,
            "theoretical_bsm_greeks": {
                "available": True if open_count == 0 else theo_all_complete,
                "status": "COMPUTED" if (open_count == 0 or theo_all_complete) else "INCOMPLETE_MARKET_DATA",
                "methodology": "BSM_THEORETICAL",
                "missing_reasons": sorted(theo_missing_reasons),
                "missing_legs": theo_missing_legs,
                "net_delta": 0.0 if open_count == 0 else (round(theo_net_delta, 4) if theo_all_complete else None),
                "net_gamma": 0.0 if open_count == 0 else (round(theo_net_gamma, 6) if theo_all_complete else None),
                "net_theta_per_day": 0.0 if open_count == 0 else (round(theo_net_theta, 4) if theo_all_complete else None),
                "net_vega_per_1pct": 0.0 if open_count == 0 else (round(theo_net_vega, 4) if theo_all_complete else None),
                "net_rho": 0.0 if open_count == 0 else (round(theo_net_rho, 4) if theo_all_complete else None),
            },
            "broker_reported_greeks": {
                "available": broker_all_cov,
                "status": "REPORTED" if broker_all_cov else ("PARTIAL" if broker_covered > 0 else "UNAVAILABLE"),
                "methodology": "BROKER_REPORTED",
                "covered_legs_count": broker_covered,
                "missing_legs_count": broker_open_count - broker_covered,
                "sources": sorted(broker_sources),
                "net_delta": round(broker_net_delta, 4) if (broker_all_cov and has_b_delta) else None,
                "net_gamma": round(broker_net_gamma, 6) if (broker_all_cov and has_b_gamma) else None,
                "net_theta_per_day": round(broker_net_theta, 4) if (broker_all_cov and has_b_theta) else None,
                "net_vega_per_1pct": round(broker_net_vega, 4) if (broker_all_cov and has_b_vega) else None,
                "net_rho": round(broker_net_rho, 4) if (broker_all_cov and has_b_rho) else None,
            },
            "win_rate": win_rate,
            "winning_trades": winning_trades,
            "losing_trades": losing_trades,
        },
        "reconciliation": {
            "cost_method": str(cost_method).upper(),
            "duplicate_executions_skipped": len(duplicate_exec_ids),
            "duplicate_execution_ids": sorted(set(duplicate_exec_ids)),
            "over_exit_position_ids": over_exit_pos_ids,
            "unlinked_executions_realized_pnl": str(quantize_currency(unlinked_realized)),
        },
    }


class FnoQuantEngine(BaseCalculator):
    """
    Quantitative F&O Pricing, Strategy Payoff, Stress Testing, and ICAI Audit Engine.
    """
    CALCULATION_TYPE = "FNO_QUANT"
    ENGINE_VERSION = "1.0.0"
    FORMULA_VERSION = "FNO_QUANT-FA2026-2.1.0"

    def calculate(self, inputs: Dict[str, Any], context: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        if not isinstance(inputs, dict):
            raise InvalidFinancialDataError("FnoQuantEngine inputs must be a dictionary")

        result: Dict[str, Any] = {}

        if "option" in inputs and inputs["option"] is not None:
            opt = inputs["option"]
            result["option_greeks"] = calculate_option_greeks(
                spot=opt["spot"],
                strike=opt["strike"],
                time_to_expiry_years=opt["time_to_expiry_years"],
                risk_free_rate=opt.get("risk_free_rate", DEFAULT_RISK_FREE_RATE),
                volatility=opt["volatility"],
                option_type=opt["option_type"],
                dividend_yield=opt.get("dividend_yield", 0.0),
            )

        if "iv_solve" in inputs and inputs["iv_solve"] is not None:
            ivs = inputs["iv_solve"]
            result["implied_volatility"] = solve_implied_volatility(
                market_price=ivs["market_price"],
                spot=ivs["spot"],
                strike=ivs["strike"],
                time_to_expiry_years=ivs["time_to_expiry_years"],
                risk_free_rate=ivs.get("risk_free_rate", DEFAULT_RISK_FREE_RATE),
                option_type=ivs["option_type"],
                dividend_yield=ivs.get("dividend_yield", 0.0),
            )

        if "legs" in inputs and inputs["legs"] is not None:
            if inputs.get("spot") is None:
                raise InvalidFinancialDataError("spot is required when analyzing F&O strategy legs")
            result["strategy_analysis"] = analyze_strategy(
                legs=inputs["legs"],
                spot=inputs["spot"],
                risk_free_rate=inputs.get("risk_free_rate", DEFAULT_RISK_FREE_RATE),
                dividend_yield=inputs.get("dividend_yield", 0.0),
                default_iv=inputs.get("default_iv"),
                default_expiry_days=inputs.get("default_expiry_days"),
                option_chain=inputs.get("option_chain"),
                valuation_date=inputs.get("valuation_date"),
            )

        if "positions" in inputs and inputs["positions"] is not None:
            result["portfolio_valuation"] = evaluate_fno_portfolio(
                positions=inputs["positions"],
                executions=inputs.get("executions"),
                trades=inputs.get("trades") if inputs.get("executions") is None else None,
                option_chain=inputs.get("option_chain"),
                valuation_date=inputs.get("valuation_date"),
                risk_free_rate=inputs.get("risk_free_rate", DEFAULT_RISK_FREE_RATE),
                dividend_yield=inputs.get("dividend_yield", 0.0),
                cost_method=inputs.get("cost_method", "FIFO"),
            )
        elif "reconcile" in inputs and inputs["reconcile"] is not None:
            rec = inputs["reconcile"]
            result["execution_reconciliation"] = reconcile_position_executions(
                executions=rec.get("executions", []),
                position_id=rec.get("position_id"),
                position_side=rec.get("position_side"),
                instrument_type=rec.get("instrument_type", "CE"),
                cost_method=rec.get("cost_method", "FIFO"),
                auto_compute_charges=bool(rec.get("auto_compute_charges", False)),
            )

        if "trades" in inputs and inputs["trades"] is not None:
            # Keep backward compatibility for ICAI Sec 44AB audit when trades payload is provided
            if "positions" not in inputs or inputs.get("include_icai_audit", True):
                result["icai_turnover_audit"] = calculate_icai_fno_turnover(inputs["trades"])

        if "charges" in inputs and inputs["charges"] is not None:
            ch = inputs["charges"]
            resolved_ch = resolve_contract_or_estimated_fno_charges(
                ch["instrument_type"],
                ch["side"],
                ch["quantity"],
                ch["price"],
                contract_charges=ch,
                trade_date=ch.get("trade_date") or ch.get("executed_at"),
                is_exercise=bool(ch.get("is_exercise", False)),
            )
            result["zerodha_charges"] = {
                k: (str(v) if isinstance(v, Decimal) else v)
                for k, v in resolved_ch.items()
            }

        if "next_exit" in inputs and inputs["next_exit"] is not None:
            ne = inputs["next_exit"]
            result["next_exit"] = calculate_next_exit_execution_metrics(
                position=ne["position"],
                existing_executions=ne.get("existing_executions") or [],
                exit_quantity=ne["exit_quantity"],
                exit_price=ne["exit_price"],
                execution_id=ne.get("execution_id"),
                cost_method=ne.get("cost_method", "FIFO"),
                executed_at=ne.get("executed_at"),
                contract_charges=ne.get("contract_charges"),
            )

        if not result:
            raise InvalidFinancialDataError(
                "No recognized F&O calculation section provided (expected one of: option, iv_solve, legs, positions, reconcile, trades, charges)"
            )

        return result

    def summarize_result(self, result: Any) -> Dict[str, Any]:
        summary: Dict[str, Any] = {}
        if not isinstance(result, dict):
            return summary
        if "strategy_analysis" in result:
            sa = result["strategy_analysis"]
            summary["strategy_name"] = str(sa.get("strategy_name", ""))
            summary["net_entry_cashflow"] = str(sa.get("net_entry_cashflow", "0.00"))
            summary["total_charges"] = str(sa.get("total_charges", "0.00"))
        if "portfolio_valuation" in result:
            pv = result["portfolio_valuation"].get("summary", {})
            summary["open_count"] = str(pv.get("open_count", 0))
            summary["total_realized_pnl"] = str(pv.get("total_realized_pnl", "0.00"))
            summary["margin_status"] = str(pv.get("margin_status", "UNAVAILABLE"))
        if "icai_turnover_audit" in result:
            ia = result["icai_turnover_audit"]
            summary["icai_turnover"] = str(ia.get("total_turnover", "0.00"))
            summary["tax_audit_required"] = str(ia.get("tax_audit_required", False))
        return summary
