"""
Financial Calculation Engine - F&O Quantitative & Statutory Engine
Implements Black-Scholes-Merton pricing & Greeks, hybrid Newton-Raphson/Bisection
Implied Volatility solver, multi-leg strategy payoff & stress matrix, Zerodha Kite
statutory charges, and ICAI Guidance Note F&O turnover / Sec 44AB audit checks.
"""

from decimal import Decimal
import math
from typing import Any, Dict, List, Optional, Tuple, Union

from ..core.base_calculator import BaseCalculator
from ..core.exceptions import InvalidFinancialDataError, OutOfRangeFinancialValueError
from ..core.precision import quantize_currency, to_decimal

SQRT_2PI = math.sqrt(2.0 * math.pi)
SQRT_2 = math.sqrt(2.0)

SEC_44AB_DIGITAL_LIMIT = Decimal("100000000.00")   # ₹10 Crore
SEC_44AB_WARNING_LIMIT = Decimal("80000000.00")    # ₹8 Crore advisory threshold
DEFAULT_RISK_FREE_RATE = 0.065                     # 6.5% India 91-day T-Bill proxy
DEFAULT_IV = 0.15                                  # 15% annualized IV fallback
DEFAULT_EXPIRY_DAYS = 30.0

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


def calculate_zerodha_charges(
    instrument_type: str,
    side: str,
    quantity: Union[Decimal, float, int, str],
    price: Union[Decimal, float, int, str],
) -> Dict[str, Decimal]:
    """
    Zerodha Kite standard brokerage and statutory charges for NSE/BSE F&O.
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

    turnover = quantize_currency(qty * prc)
    brokerage = min(Decimal("20.00"), quantize_currency(turnover * Decimal("0.0003")))

    stt = Decimal("0.00")
    if trade_side == "SELL":
        stt_rate = Decimal("0.0002") if inst == "FUT" else Decimal("0.00125")
        stt = quantize_currency(turnover * stt_rate)

    exch_rate = Decimal("0.000019") if inst == "FUT" else Decimal("0.000495")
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


def analyze_strategy(
    legs: List[Dict[str, Any]],
    spot: float,
    risk_free_rate: float = DEFAULT_RISK_FREE_RATE,
    dividend_yield: float = 0.0,
    default_iv: float = DEFAULT_IV,
    default_expiry_days: float = DEFAULT_EXPIRY_DAYS,
) -> Dict[str, Any]:
    """
    Multi-leg F&O strategy payoff, exact breakeven root finding, Zerodha charges,
    strategy classification, aggregated portfolio Greeks, and Spot x IV shock matrix.
    """
    if not legs:
        raise InvalidFinancialDataError("Strategy must contain at least one leg")

    s = _to_float_finite(spot, "spot")
    if s <= 0.0:
        raise OutOfRangeFinancialValueError("spot must be strictly positive")
    r = _to_float_finite(risk_free_rate, "risk_free_rate")
    q = _to_float_finite(dividend_yield, "dividend_yield")
    def_iv = _to_float_finite(default_iv, "default_iv")
    def_exp = _to_float_finite(default_expiry_days, "default_expiry_days")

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

        exp_days = _to_float_finite(raw["expiry_days"], f"legs[{idx}].expiry_days") if raw.get("expiry_days") is not None else def_exp
        iv_val = _to_float_finite(raw["iv"], f"legs[{idx}].iv") if raw.get("iv") is not None else def_iv

        normalized_legs.append({
            "instrument_type": inst,
            "side": side,
            "strike": strike,
            "quantity": qty,
            "entry_price": entry_price,
            "lot_size": lot_size,
            "expiry_days": exp_days,
            "iv": iv_val,
        })

        # Cashflow: options debit/credit at entry; futures MTM starts at 0
        if inst != "FUT":
            leg_cf = quantize_currency(to_decimal(qty) * to_decimal(entry_price))
            net_entry_cashflow += leg_cf if side == "SELL" else -leg_cf

        charges = calculate_zerodha_charges(inst, side, qty, entry_price)
        total_charges += charges["total_charges"]
        leg_charges.append({k: float(v) for k, v in charges.items()})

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
    if isinstance(max_profit, float) and isinstance(max_loss, float) and max_loss > 0.0:
        risk_reward_ratio = round(max_profit / max_loss, 4)

    # Portfolio aggregated Greeks
    net_delta = 0.0
    net_gamma = 0.0
    net_theta = 0.0
    net_vega = 0.0
    net_rho = 0.0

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

    # Spot x IV Shock Stress Matrix
    stress_cells: List[Dict[str, Any]] = []
    for s_shock in SPOT_SHOCKS:
        shocked_spot = s * (1.0 + s_shock)
        row_cells: List[Dict[str, Any]] = []
        for iv_shock in IV_SHOCKS:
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
            "net_delta": round(net_delta, 4),
            "net_gamma": round(net_gamma, 6),
            "net_theta_per_day": round(net_theta, 4),
            "net_vega_per_1pct": round(net_vega, 4),
            "net_rho": round(net_rho, 4),
        },
        "stress_matrix": {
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
            c_in = calculate_zerodha_charges(inst, side, qty, entry_p)["total_charges"]
            c_out = calculate_zerodha_charges(inst, exit_side, qty, exit_p)["total_charges"]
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


class FnoQuantEngine(BaseCalculator):
    """
    Quantitative F&O Pricing, Strategy Payoff, Stress Testing, and ICAI Audit Engine.
    """
    CALCULATION_TYPE = "FNO_QUANT"
    ENGINE_VERSION = "1.0.0"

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
                default_iv=inputs.get("default_iv", DEFAULT_IV),
                default_expiry_days=inputs.get("default_expiry_days", DEFAULT_EXPIRY_DAYS),
            )

        if "trades" in inputs and inputs["trades"] is not None:
            result["icai_turnover_audit"] = calculate_icai_fno_turnover(inputs["trades"])

        if "charges" in inputs and inputs["charges"] is not None:
            ch = inputs["charges"]
            raw_ch = calculate_zerodha_charges(
                ch["instrument_type"], ch["side"], ch["quantity"], ch["price"]
            )
            result["zerodha_charges"] = {k: str(v) for k, v in raw_ch.items()}

        if not result:
            raise InvalidFinancialDataError(
                "No recognized F&O calculation section provided (expected one of: option, iv_solve, legs, trades, charges)"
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
        if "icai_turnover_audit" in result:
            ia = result["icai_turnover_audit"]
            summary["icai_turnover"] = str(ia.get("total_turnover", "0.00"))
            summary["tax_audit_required"] = str(ia.get("tax_audit_required", False))
        return summary
