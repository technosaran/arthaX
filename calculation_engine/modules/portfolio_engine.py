"""
Financial Calculation Engine - Portfolio Engine
Calculates CAGR, XIRR with dated cash flows, weighted average purchase prices,
holdings valuations, asset-wise returns, and corporate cash flows.
"""

from collections import defaultdict
from datetime import date
from decimal import Decimal
import math
from typing import List, Dict, Any, Optional, Tuple
from ..core.precision import (
    to_decimal,
    quantize_currency,
    quantize_units,
    quantize_rate,
    safe_percentage,
    DEFAULT_CURRENCY,
)
from ..core.validators import parse_iso_date, today_ist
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
        init_f = float(initial_value)
        final_f = float(final_value)
        years_f = float(years)
        cagr_val = math.pow(final_f / init_f, 1.0 / years_f) - 1.0
        if math.isnan(cagr_val) or math.isinf(cagr_val):
            return None
        return quantize_rate(Decimal(str(cagr_val)))
    except (ValueError, OverflowError, ZeroDivisionError):
        return None


def _exact_calendar_years(start_dt: date, end_dt: date) -> Decimal:
    """
    Computes exact day-count fraction respecting leap years by weighting days within
    each calendar year by that year's actual length (365 or 366).
    """
    if end_dt <= start_dt:
        return Decimal("0")
    total = 0.0
    cur = start_dt
    while cur.year < end_dt.year:
        year_end = date(cur.year + 1, 1, 1)
        is_leap = (cur.year % 4 == 0 and (cur.year % 100 != 0 or cur.year % 400 == 0))
        year_days = 366.0 if is_leap else 365.0
        total += (year_end - cur).days / year_days
        cur = year_end
    is_leap = (end_dt.year % 4 == 0 and (end_dt.year % 100 != 0 or end_dt.year % 400 == 0))
    year_days = 366.0 if is_leap else 365.0
    total += (end_dt - cur).days / year_days
    return to_decimal(total)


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


class PortfolioEngine(BaseCalculator):
    CALCULATION_TYPE = "PORTFOLIO"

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
        preferred_currency: str = inputs.get("currency", DEFAULT_CURRENCY)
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

        buy_types = ("BUY", "SIP", "INVESTMENT", "PURCHASE", "SWITCH_IN", "RIGHTS", "MERGER_IN")
        contribution_types = ("CONTRIBUTION", "DEPOSIT", "TOP_UP", "CASH_IN", "CAPITAL_IN")
        sell_types = ("SELL", "REDEEM", "SWP", "SWITCH_OUT", "MATURITY_REDEMPTION", "MERGER_OUT")
        withdrawal_types = ("WITHDRAWAL", "CASH_OUT", "PAYOUT", "CAPITAL_OUT")
        income_types = ("DIVIDEND", "COUPON_PAYOUT", "INTEREST")
        charge_types = ("CHARGE", "CHARGES", "FEE", "FEES", "BROKERAGE", "AMC", "STT", "STAMP_DUTY", "TAX", "TAXES", "DP_CHARGE")

        dated_tx_rows: List[Tuple[date, int, int, str, Dict[str, Any], Decimal, Decimal, Decimal]] = []
        for idx, tx in enumerate(transactions):
            t_type = str(tx.get("type") or tx.get("tx_type") or "").upper()
            amt = to_decimal(tx.get("amount") or tx.get("total_amount") or 0)
            qty = to_decimal(tx.get("quantity") if tx.get("quantity") is not None else tx.get("units", 0))
            unit_px = to_decimal(tx.get("price") or tx.get("price_or_nav") or tx.get("nav") or 0)
            base_charges = tx.get("charges") if tx.get("charges") is not None else tx.get("stamp_duty")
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

            total_charges += charges
            if not d_val:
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

            if t_type in ("BONUS", "SPLIT"):
                dated_tx_rows.append((d_val, 0, idx, t_type, tx, max(Decimal("0"), amt), qty, charges))
                if t_type == "BONUS" and tx_keys:
                    backed_holding_keys.update(tx_keys)
                if charges > Decimal("0"):
                    cash_flows.append((d_val, -charges))
                continue
            if amt <= Decimal("0"):
                if charges > Decimal("0"):
                    cash_flows.append((d_val, -charges))
                continue
            if earliest_buy_date is None or d_val < earliest_buy_date:
                earliest_buy_date = d_val

            if t_type in buy_types:
                cash_flows.append((d_val, -(amt + charges)))
                total_contributions += amt
                dated_tx_rows.append((d_val, 0, idx, t_type, tx, amt, qty, charges))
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
                dated_tx_rows.append((d_val, 1, idx, t_type, tx, amt, qty, charges))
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
        realized_pnl = Decimal("0.00")
        realized_pnl_incomplete = False
        sell_exceeded_lots = False
        dated_tx_rows.sort(key=lambda r: (r[0], r[1], r[2]))
        for _, _, _, t_type, tx, amt, qty, charges in dated_tx_rows:
            instr_key = str(
                tx.get("isin")
                or tx.get("symbol_or_scheme")
                or tx.get("symbol")
                or tx.get("name")
                or tx.get("scheme_name")
                or tx.get("scheme_code")
                or "DEFAULT"
            ).strip().upper()
            if t_type == "BONUS" and qty > Decimal("0"):
                fifo_lots[instr_key].append([qty, Decimal("0")])
                continue
            if t_type == "SPLIT":
                ratio = to_decimal(tx.get("split_ratio") or tx.get("ratio") or 0)
                if ratio > Decimal("0"):
                    for lot in fifo_lots[instr_key]:
                        lot[0] = lot[0] * ratio
                        lot[1] = lot[1] / ratio
                continue
            if t_type in buy_types:
                if qty > Decimal("0"):
                    unit_cost = (amt + charges) / qty
                    fifo_lots[instr_key].append([qty, unit_cost])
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
            total_pnl = unrealized_pnl + realized_pnl + dividends_interest - total_charges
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
        absolute_return_pct = (
            safe_percentage(total_pnl, total_capital_invested)
            if total_capital_invested > Decimal("0")
            else Decimal("0.00")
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

        return {
            "currency": preferred_currency,
            "total_invested": str(quantize_currency(total_invested)),
            "total_contributions": str(quantize_currency(total_contributions)),
            "total_capital_invested": str(quantize_currency(total_capital_invested)),
            "current_valuation": str(quantize_currency(final_portfolio_value)),
            "total_pnl": str(quantize_currency(total_pnl)),
            "unrealized_pnl": str(quantize_currency(unrealized_pnl)),
            "realized_pnl": str(quantize_currency(realized_pnl)),
            "realized_pnl_incomplete": realized_pnl_incomplete,
            "dividends_interest": str(quantize_currency(dividends_interest)),
            "total_charges": str(quantize_currency(total_charges)),
            "total_withdrawals": str(quantize_currency(total_withdrawals)),
            "absolute_return_percent": float(absolute_return_pct),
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
