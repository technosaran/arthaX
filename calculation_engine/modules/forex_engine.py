"""
Forex Desk Valuation, Cross-Rate Conversion & Realized/Unrealized P&L Engine
Canonical Python AFCE implementation using exact Decimal precision (ROUND_HALF_UP).
"""

from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
import re
from typing import Any, Dict, List, Optional, Tuple

from ..core.base_calculator import BaseCalculator
from ..core.exceptions import InvalidFinancialDataError
from ..core.validators import validate_currency_code

ALLOWED_FOREX_DIRECTIONS = {"LONG", "SHORT"}


def _to_dec(val: Any, default: Decimal = Decimal("0")) -> Decimal:
    if val is None or isinstance(val, bool):
        return default
    if isinstance(val, Decimal):
        return val if val.is_finite() else default
    s = str(val).strip()
    if not s:
        return default
    try:
        d = Decimal(s)
        return d if d.is_finite() else default
    except (InvalidOperation, ValueError):
        return default


def _round2(val: Decimal) -> float:
    return float(val.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))


def _round2_dec(val: Decimal) -> Decimal:
    return val.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)


def normalize_forex_pair(raw_pair: str) -> Dict[str, str]:
    cleaned = re.sub(r"[^A-Za-z]", "", str(raw_pair or "").upper())
    if len(cleaned) != 6:
        raise InvalidFinancialDataError(
            "Currency pair must be 6 ISO letters (e.g. USD/INR or EUR/USD)."
        )
    base_currency = validate_currency_code(cleaned[:3])
    quote_currency = validate_currency_code(cleaned[3:6])
    if base_currency == quote_currency:
        raise InvalidFinancialDataError("Base and quote currency must be different.")
    return {
        "pair": f"{base_currency}/{quote_currency}",
        "base_currency": base_currency,
        "quote_currency": quote_currency,
    }


def get_forex_pip_size(quote_currency: str) -> float:
    upper = str(quote_currency or "").upper()
    return 0.01 if upper in ("JPY", "INR") else 0.0001


def _quote_rate(quotes: Dict[str, Dict[str, Any]], pair: str) -> Optional[Decimal]:
    q = quotes.get(pair)
    if not isinstance(q, dict):
        return None
    rate = _to_dec(q.get("rate"), Decimal("0"))
    return rate if rate > Decimal("0") else None


def resolve_rate_to_inr(
    currency: str, quotes: Dict[str, Dict[str, Any]]
) -> Optional[float]:
    dec = _resolve_rate_to_inr_dec(currency, quotes)
    return float(dec) if dec is not None else None


def _resolve_rate_to_inr_dec(
    currency: str, quotes: Dict[str, Dict[str, Any]]
) -> Optional[Decimal]:
    ccy = str(currency or "").strip().upper()
    if not ccy:
        return None
    if ccy == "INR":
        return Decimal("1")

    direct = _quote_rate(quotes, f"{ccy}/INR")
    if direct is not None:
        return direct

    inverse = _quote_rate(quotes, f"INR/{ccy}")
    if inverse is not None:
        return Decimal("1") / inverse

    usd_inr = _quote_rate(quotes, "USD/INR")
    if usd_inr is not None and ccy != "USD":
        ccy_usd = _quote_rate(quotes, f"{ccy}/USD")
        if ccy_usd is not None:
            return ccy_usd * usd_inr
        usd_ccy = _quote_rate(quotes, f"USD/{ccy}")
        if usd_ccy is not None:
            return usd_inr / usd_ccy

    return None


def convert_forex_amount(
    amount: Any,
    from_currency: str,
    to_currency: str,
    quotes: Dict[str, Dict[str, Any]],
) -> Optional[Dict[str, float]]:
    amt = _to_dec(amount, Decimal("0"))
    if not amt.is_finite():
        return None
    src = str(from_currency or "").strip().upper()
    dst = str(to_currency or "").strip().upper()
    if not src or not dst:
        return None
    if src == dst:
        return {"converted": _round2(amt), "effectiveRate": 1.0}

    direct = _quote_rate(quotes, f"{src}/{dst}")
    if direct is not None:
        return {"converted": _round2(amt * direct), "effectiveRate": float(direct)}

    inverse = _quote_rate(quotes, f"{dst}/{src}")
    if inverse is not None:
        eff = Decimal("1") / inverse
        return {"converted": _round2(amt * eff), "effectiveRate": float(eff)}

    src_inr = _resolve_rate_to_inr_dec(src, quotes)
    dst_inr = _resolve_rate_to_inr_dec(dst, quotes)
    if src_inr is not None and dst_inr is not None and dst_inr > Decimal("0"):
        eff = src_inr / dst_inr
        return {"converted": _round2(amt * eff), "effectiveRate": float(eff)}

    return None


def calculate_forex_realized_pnl(params: Dict[str, Any]) -> Dict[str, Any]:
    direction = str(params.get("direction") or "LONG").strip().upper()
    if direction not in ALLOWED_FOREX_DIRECTIONS:
        raise InvalidFinancialDataError("Forex direction must be LONG or SHORT")

    units = max(Decimal("0"), _to_dec(params.get("units"), Decimal("0")))
    entry_rate = max(Decimal("0"), _to_dec(params.get("entryRate") if "entryRate" in params else params.get("entry_rate"), Decimal("0")))
    exit_rate = max(Decimal("0"), _to_dec(params.get("exitRate") if "exitRate" in params else params.get("exit_rate"), Decimal("0")))
    quote_currency = str(params.get("quoteCurrency") if "quoteCurrency" in params else params.get("quote_currency") or "INR").strip().upper() or "INR"
    quotes = params.get("quotes") or {}

    raw_fees = (
        params.get("fees")
        if params.get("fees") is not None
        else params.get("feesQuoteOrInr")
        if params.get("feesQuoteOrInr") is not None
        else params.get("fees_quote_or_inr", 0)
    )
    fees = max(Decimal("0"), _to_dec(raw_fees, Decimal("0")))

    raw_fee_ccy = params.get("feeCurrency") if "feeCurrency" in params else params.get("fee_currency")
    fee_currency = (
        str(raw_fee_ccy).strip().upper()
        if raw_fee_ccy
        else ("INR" if quote_currency == "INR" else "INR")
    )

    diff = (entry_rate - exit_rate) if direction == "SHORT" else (exit_rate - entry_rate)
    pip_size = Decimal(str(get_forex_pip_size(quote_currency)))
    pips_delta = float((diff / pip_size).quantize(Decimal("0.1"), rounding=ROUND_HALF_UP))
    gross_pnl_quote = _round2_dec(diff * units)

    quote_to_inr = _resolve_rate_to_inr_dec(quote_currency, quotes)
    gross_pnl_inr = _round2_dec(gross_pnl_quote * quote_to_inr) if quote_to_inr is not None else None

    fee_in_quote: Optional[Decimal] = None
    fee_in_inr: Optional[Decimal] = None
    fee_conversion_missing = False

    if fees == Decimal("0"):
        fee_in_quote = Decimal("0.00")
        fee_in_inr = Decimal("0.00")
    else:
        if fee_currency == quote_currency:
            fee_in_quote = _round2_dec(fees)
        else:
            q_conv = convert_forex_amount(fees, fee_currency, quote_currency, quotes)
            fee_in_quote = _to_dec(q_conv["converted"]) if q_conv is not None else None

        fee_to_inr = _resolve_rate_to_inr_dec(fee_currency, quotes)
        fee_in_inr = _round2_dec(fees * fee_to_inr) if fee_to_inr is not None else None

        if fee_in_quote is None or fee_in_inr is None:
            fee_conversion_missing = True

    pnl_quote = _round2_dec(gross_pnl_quote - (fee_in_quote if fee_in_quote is not None else Decimal("0")))
    pnl_inr = (
        _round2_dec(gross_pnl_inr - fee_in_inr)
        if gross_pnl_inr is not None and fee_in_inr is not None
        else None
    )

    return {
        "grossPnlQuote": float(gross_pnl_quote),
        "pnlQuote": float(pnl_quote),
        "pnlInr": float(pnl_inr) if pnl_inr is not None else None,
        "pipsDelta": pips_delta,
        "feeCurrency": fee_currency,
        "feeInQuote": float(fee_in_quote) if fee_in_quote is not None else None,
        "feeInInr": float(fee_in_inr) if fee_in_inr is not None else None,
        "feeConversionMissing": fee_conversion_missing,
    }


def resolve_combined_forex_realized_pnl(params: Dict[str, Any]) -> Dict[str, Any]:
    prior_raw = params.get("priorRealizedPnl") if "priorRealizedPnl" in params else params.get("prior_realized_pnl")
    prior_val = _to_dec(prior_raw, Decimal("0"))
    prior_ccy = str(
        params.get("priorRealizedCurrency")
        if "priorRealizedCurrency" in params
        else params.get("prior_realized_currency") or "INR"
    ).strip().upper() or "INR"
    quote_ccy = str(
        params.get("quoteCurrency") if "quoteCurrency" in params else params.get("quote_currency") or "INR"
    ).strip().upper() or "INR"
    quotes = params.get("quotes") or {}

    new_leg_quote = _to_dec(
        params.get("newLegPnlQuote") if "newLegPnlQuote" in params else params.get("new_leg_pnl_quote"),
        Decimal("0"),
    )
    new_leg_inr_raw = params.get("newLegPnlInr") if "newLegPnlInr" in params else params.get("new_leg_pnl_inr")
    has_new_inr = new_leg_inr_raw is not None and str(new_leg_inr_raw).strip() != ""
    new_leg_inr = _to_dec(new_leg_inr_raw, Decimal("0")) if has_new_inr else None

    new_pref_ccy = "INR" if new_leg_inr is not None else quote_ccy
    new_pref_val = new_leg_inr if new_leg_inr is not None else new_leg_quote

    if prior_val == Decimal("0"):
        rounded = _round2(new_pref_val)
        return {
            "ok": True,
            "legPnl": rounded,
            "totalRealizedPnl": rounded,
            "currency": new_pref_ccy,
        }

    if prior_ccy == new_pref_ccy:
        rounded_leg = _round2(new_pref_val)
        return {
            "ok": True,
            "legPnl": rounded_leg,
            "totalRealizedPnl": _round2(prior_val + new_pref_val),
            "currency": new_pref_ccy,
        }

    prior_in_new = convert_forex_amount(prior_val, prior_ccy, new_pref_ccy, quotes)
    if prior_in_new is not None:
        rounded_leg = _round2(new_pref_val)
        return {
            "ok": True,
            "legPnl": rounded_leg,
            "totalRealizedPnl": _round2(_to_dec(prior_in_new["converted"]) + new_pref_val),
            "currency": new_pref_ccy,
        }

    if prior_ccy == quote_ccy:
        new_in_prior = {"converted": _round2(new_leg_quote), "effectiveRate": 1.0}
    else:
        new_in_prior = convert_forex_amount(new_pref_val, new_pref_ccy, prior_ccy, quotes)

    if new_in_prior is not None:
        rounded_leg = _round2(_to_dec(new_in_prior["converted"]))
        return {
            "ok": True,
            "legPnl": rounded_leg,
            "totalRealizedPnl": _round2(prior_val + _to_dec(new_in_prior["converted"])),
            "currency": prior_ccy,
        }

    return {
        "ok": False,
        "code": "FX_CONVERSION_UNAVAILABLE",
        "error": f"Cannot aggregate prior realized P&L ({prior_ccy}) with current exit ({new_pref_ccy}) without live FX conversion rates.",
    }


def evaluate_forex_portfolio(
    positions: List[Dict[str, Any]],
    quotes: Dict[str, Dict[str, Any]],
) -> Dict[str, Any]:
    open_count = 0
    closed_count = 0
    total_margin_used_inr = Decimal("0.00")
    total_notional_inr = Decimal("0.00")
    total_unrealized_pnl_inr = Decimal("0.00")
    total_realized_pnl_inr = Decimal("0.00")
    has_unconverted_quotes = False

    pair_agg: Dict[str, Dict[str, Any]] = {}
    evaluated: List[Dict[str, Any]] = []

    for pos in positions:
        pair = str(pos.get("pair") or "").strip().upper()
        quote_ccy = str(pos.get("quote_currency") or "INR").strip().upper()
        status = str(pos.get("status") or "OPEN").strip().upper()
        direction = str(pos.get("direction") or "LONG").strip().upper()

        live_q = quotes.get(pair) if isinstance(quotes, dict) else None
        has_live = bool(
            isinstance(live_q, dict)
            and _to_dec(live_q.get("rate"), Decimal("0")) > Decimal("0")
            and not bool(live_q.get("isStale"))
        )
        cur_rate_val = _to_dec(pos.get("current_rate"), Decimal("0"))
        has_manual = pos.get("current_rate") is not None and cur_rate_val > Decimal("0")
        exit_rate_val = _to_dec(pos.get("exit_rate"), Decimal("0"))
        entry_rate = _to_dec(pos.get("entry_rate"), Decimal("0"))

        if status == "CLOSED" and exit_rate_val > Decimal("0"):
            effective_rate = exit_rate_val
        elif has_live and isinstance(live_q, dict):
            effective_rate = _to_dec(live_q.get("rate"), Decimal("0"))
        elif has_manual:
            effective_rate = cur_rate_val
        else:
            effective_rate = entry_rate

        if has_live and status == "OPEN":
            rate_source = "live"
        elif has_manual:
            rate_source = "manual"
        else:
            rate_source = "entry"

        units = max(Decimal("0"), _to_dec(pos.get("units"), Decimal("0")))
        raw_diff = (entry_rate - effective_rate) if direction == "SHORT" else (effective_rate - entry_rate)
        pip_size = Decimal(str(get_forex_pip_size(quote_ccy)))
        pips_delta = float((raw_diff / pip_size).quantize(Decimal("0.1"), rounding=ROUND_HALF_UP))
        unrealized_pnl_quote = _round2_dec(raw_diff * units) if status == "OPEN" else Decimal("0.00")
        notional_quote = _round2_dec(effective_rate * units)

        quote_to_inr = _resolve_rate_to_inr_dec(quote_ccy, quotes)
        if quote_to_inr is None:
            has_unconverted_quotes = True

        unrealized_pnl_inr: Optional[Decimal] = (
            _round2_dec(unrealized_pnl_quote * quote_to_inr)
            if status == "OPEN" and quote_to_inr is not None
            else None
        )
        notional_inr: Optional[Decimal] = (
            _round2_dec(notional_quote * quote_to_inr) if quote_to_inr is not None else None
        )

        margin_ccy = str(pos.get("margin_currency") or "INR").strip().upper() or "INR"
        margin_factor = _resolve_rate_to_inr_dec(margin_ccy, quotes)
        margin_inr: Optional[Decimal] = (
            _round2_dec(_to_dec(pos.get("margin_used"), Decimal("0")) * margin_factor)
            if margin_factor is not None
            else None
        )

        pnl_pct_on_margin: Optional[float] = None
        if status == "OPEN" and margin_inr is not None and margin_inr > Decimal("0") and unrealized_pnl_inr is not None:
            pnl_pct_on_margin = float(
                ((unrealized_pnl_inr / margin_inr) * Decimal("100")).quantize(
                    Decimal("0.01"), rounding=ROUND_HALF_UP
                )
            )

        if status == "OPEN":
            open_count += 1
            if margin_inr is not None:
                total_margin_used_inr += margin_inr
            if notional_inr is not None:
                total_notional_inr += notional_inr
            if unrealized_pnl_inr is not None:
                total_unrealized_pnl_inr += unrealized_pnl_inr

            prev_pair = pair_agg.get(
                pair,
                {
                    "pair": pair,
                    "notionalInr": Decimal("0.00"),
                    "unrealizedPnlInr": Decimal("0.00"),
                    "positionsCount": 0,
                },
            )
            prev_pair["positionsCount"] += 1
            if notional_inr is not None:
                prev_pair["notionalInr"] += notional_inr
            if unrealized_pnl_inr is not None:
                prev_pair["unrealizedPnlInr"] += unrealized_pnl_inr
            pair_agg[pair] = prev_pair
        else:
            closed_count += 1

        # Aggregate realized P&L across BOTH CLOSED positions and OPEN positions with partial exits
        raw_realized = _to_dec(pos.get("realized_pnl"), Decimal("0"))
        if raw_realized != Decimal("0"):
            real_ccy = str(pos.get("realized_pnl_currency") or "INR").strip().upper() or "INR"
            real_factor = _resolve_rate_to_inr_dec(real_ccy, quotes)
            if real_factor is not None:
                total_realized_pnl_inr += _round2_dec(raw_realized * real_factor)
            else:
                has_unconverted_quotes = True

        evaluated_row = dict(pos)
        evaluated_row.update(
            {
                "effectiveRate": float(effective_rate),
                "rateSource": rate_source,
                "pipsDelta": pips_delta,
                "unrealizedPnlQuote": float(unrealized_pnl_quote),
                "unrealizedPnlInr": float(unrealized_pnl_inr) if unrealized_pnl_inr is not None else None,
                "notionalQuote": float(notional_quote),
                "notionalInr": float(notional_inr) if notional_inr is not None else None,
                "pnlPercentOnMargin": pnl_pct_on_margin,
            }
        )
        evaluated.append(evaluated_row)

    pair_breakdown = [
        {
            "pair": stats["pair"],
            "notionalInr": _round2(stats["notionalInr"]),
            "unrealizedPnlInr": _round2(stats["unrealizedPnlInr"]),
            "positionsCount": stats["positionsCount"],
        }
        for stats in pair_agg.values()
    ]
    pair_breakdown.sort(key=lambda x: x["notionalInr"], reverse=True)

    total_net_pnl = _round2_dec(total_realized_pnl_inr + total_unrealized_pnl_inr)
    return {
        "evaluated": evaluated,
        "summary": {
            "openCount": open_count,
            "closedCount": closed_count,
            "totalMarginUsedInr": _round2(total_margin_used_inr),
            "totalNotionalInr": _round2(total_notional_inr),
            "totalUnrealizedPnlInr": _round2(total_unrealized_pnl_inr),
            "totalRealizedPnlInr": _round2(total_realized_pnl_inr),
            "totalNetPnlInr": float(total_net_pnl),
            "hasUnconvertedQuotes": has_unconverted_quotes,
            "pairBreakdown": pair_breakdown,
        },
    }


class ForexEngine(BaseCalculator):
    """Canonical Forex desk MTM valuation, cross-rate conversion, and partial-exit P&L engine."""

    CALCULATION_TYPE = "FOREX"
    ENGINE_VERSION = "1.0.0"
    FORMULA_VERSION = "FOREX-1.0.0"

    def calculate(
        self, inputs: Dict[str, Any], context: Optional[Dict[str, Any]] = None
    ) -> Dict[str, Any]:
        if not isinstance(inputs, dict):
            raise InvalidFinancialDataError("ForexEngine inputs must be a dictionary")

        quotes = inputs.get("quotes") if isinstance(inputs.get("quotes"), dict) else {}
        mode = str(inputs.get("mode") or "").strip().lower()

        if mode == "square_off" or ("square_off" in inputs and inputs["square_off"] is not None):
            sq_in = inputs.get("square_off") if isinstance(inputs.get("square_off"), dict) else inputs
            leg = calculate_forex_realized_pnl({**sq_in, "quotes": quotes})
            if leg.get("feeConversionMissing"):
                return {
                    "mode": "square_off",
                    "leg": leg,
                    "combined": {
                        "ok": False,
                        "code": "FX_CONVERSION_UNAVAILABLE",
                        "error": f"Unable to convert brokerage/charges from {leg['feeCurrency']} into quote or INR without live FX rates.",
                    },
                }

            prior_raw = sq_in.get("priorRealizedPnl") if "priorRealizedPnl" in sq_in else sq_in.get("prior_realized_pnl")
            prior_ccy = sq_in.get("priorRealizedCurrency") if "priorRealizedCurrency" in sq_in else sq_in.get("prior_realized_currency")
            combined = resolve_combined_forex_realized_pnl(
                {
                    "priorRealizedPnl": prior_raw,
                    "priorRealizedCurrency": prior_ccy,
                    "newLegPnlQuote": leg["pnlQuote"],
                    "newLegPnlInr": leg["pnlInr"],
                    "quoteCurrency": sq_in.get("quoteCurrency") or sq_in.get("quote_currency") or "INR",
                    "quotes": quotes,
                }
            )
            return {
                "mode": "square_off",
                "leg": leg,
                "combined": combined,
            }

        positions = inputs.get("positions")
        if not isinstance(positions, list):
            raise InvalidFinancialDataError("positions list is required for Forex portfolio evaluation")

        portfolio = evaluate_forex_portfolio(positions, quotes)
        return {
            "mode": "evaluate",
            **portfolio,
        }
