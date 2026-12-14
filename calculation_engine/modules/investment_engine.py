"""
Financial Calculation Engine - Investment Engine
Calculates invested capital, current valuation, realized & unrealized P&L,
absolute and percentage returns, asset class allocation, and dividend/interest tracking.
"""

from decimal import Decimal
from typing import List, Dict, Any, Optional
from collections import defaultdict
from ..core.precision import (
    to_decimal,
    quantize_currency,
    quantize_units,
    safe_divide,
    safe_percentage,
    DEFAULT_CURRENCY,
)
from ..core.base_calculator import BaseCalculator
from ..core.validators import parse_iso_date


class InvestmentEngine(BaseCalculator):
    CALCULATION_TYPE = "INVESTMENT"

    def calculate(self, inputs: Dict[str, Any], context: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        """
        Inputs:
            holdings: List of unified holding items:
                [{ id, symbol, name, asset_class, quantity, avg_price, current_price, invested_amount }]
            transactions: List of investment transactions:
                [{ holding_id, type (BUY, SELL, DIVIDEND, COUPON_PAYOUT), quantity, price, amount }]
            currency: Preferred currency
        """
        holdings: List[Dict[str, Any]] = inputs.get("holdings", [])
        transactions: List[Dict[str, Any]] = inputs.get("transactions", [])
        preferred_currency: str = inputs.get("currency", DEFAULT_CURRENCY)

        total_invested = Decimal("0.00")
        total_current_value = Decimal("0.00")
        total_dividends_interest = Decimal("0.00")
        total_realized_pnl = Decimal("0.00")
        realized_cost_basis = Decimal("0.00")
        total_buy_amount = Decimal("0.00")

        asset_class_stats = defaultdict(lambda: {
            "invested": Decimal("0.00"),
            "current_value": Decimal("0.00"),
            "unrealized_pnl": Decimal("0.00"),
            "count": 0,
        })

        holding_details = []

        for h in holdings:
            asset_class = str(h.get("asset_class") or "equity").lower()
            qty = to_decimal(h.get("quantity", 0))
            avg_p = to_decimal(h.get("avg_price", 0))
            cur_p = to_decimal(h.get("current_price", 0))
            if cur_p <= Decimal("0"):
                cur_p = avg_p

            inv = to_decimal(h.get("invested_amount", 0))
            if qty <= Decimal("0"):
                # Exited zero-quantity holding has no active open cost basis
                inv = Decimal("0.00")
            elif inv <= Decimal("0"):
                inv = qty * avg_p

            val = qty * cur_p
            unrealized = val - inv
            ret_pct = safe_percentage(unrealized, inv) if inv > Decimal("0") else Decimal("0.00")

            total_invested += inv
            total_current_value += val

            asset_class_stats[asset_class]["invested"] += inv
            asset_class_stats[asset_class]["current_value"] += val
            asset_class_stats[asset_class]["unrealized_pnl"] += unrealized
            if qty > Decimal("0"):
                asset_class_stats[asset_class]["count"] += 1

            holding_details.append({
                "id": str(h.get("id") or h.get("symbol") or ""),
                "symbol": str(h.get("symbol") or h.get("name") or ""),
                "asset_class": asset_class,
                "quantity": str(quantize_units(qty)),
                "avg_price": str(quantize_currency(avg_p)),
                "current_price": str(quantize_currency(cur_p)),
                "invested_amount": str(quantize_currency(inv)),
                "current_value": str(quantize_currency(val)),
                "unrealized_pnl": str(quantize_currency(unrealized)),
                "return_percent": float(ret_pct),
                "is_profit": unrealized >= Decimal("0.00"),
            })

        # 2. Process Transactions chronologically for Realized P&L, Realized Cost Basis, Dividends & Interest
        fifo_lots: Dict[str, List[Dict[str, Decimal]]] = {}

        def _tx_sort_key(item: Any) -> Any:
            idx, tx_obj = item
            d_raw = tx_obj.get("transaction_date") or tx_obj.get("date") or tx_obj.get("trade_date")
            parsed = parse_iso_date(d_raw) if d_raw else None
            t_up = str(tx_obj.get("type") or tx_obj.get("tx_type") or "").upper()
            prio = 0 if t_up in ("BUY", "SIP", "SPLIT", "BONUS") else 1
            return (0 if parsed is not None else 1, parsed.isoformat() if parsed is not None else "", prio, idx)

        for _, tx in sorted(enumerate(transactions), key=_tx_sort_key):
            tx_type = str(tx.get("type") or tx.get("tx_type") or "").upper()
            amt = to_decimal(tx.get("amount", 0))
            instr_key = str(
                tx.get("symbol")
                or tx.get("ticker")
                or tx.get("isin")
                or tx.get("holding_id")
                or tx.get("scheme_code")
                or tx.get("scheme_name")
                or tx.get("name")
                or "__DEFAULT__"
            ).strip().upper()
            charges = to_decimal(
                tx.get("brokerage_charges")
                if tx.get("brokerage_charges") is not None
                else tx.get("charges", 0)
            ) + to_decimal(tx.get("taxes", 0))

            if tx_type in ("DIVIDEND", "COUPON_PAYOUT", "INTEREST"):
                total_dividends_interest += amt - charges
            elif tx_type in ("BUY", "SIP"):
                buy_qty = to_decimal(tx.get("quantity") if tx.get("quantity") is not None else tx.get("units", 0))
                buy_px = to_decimal(tx.get("price") or tx.get("price_or_nav") or tx.get("nav") or 0)
                buy_amt = amt
                if buy_amt <= Decimal("0") and buy_qty > Decimal("0") and buy_px > Decimal("0"):
                    buy_amt = buy_qty * buy_px
                if buy_amt > Decimal("0"):
                    total_buy_amount += buy_amt
                if buy_qty > Decimal("0"):
                    lot_total_cost = (buy_amt if buy_amt > Decimal("0") else Decimal("0.00")) + charges
                    fifo_lots.setdefault(instr_key, []).append(
                        {
                            "qty": buy_qty,
                            "unit_cost": lot_total_cost / buy_qty,
                        }
                    )
            elif tx_type == "BONUS":
                bonus_qty = to_decimal(tx.get("quantity") if tx.get("quantity") is not None else tx.get("units", 0))
                if bonus_qty > Decimal("0"):
                    fifo_lots.setdefault(instr_key, []).append(
                        {
                            "qty": bonus_qty,
                            "unit_cost": Decimal("0"),
                        }
                    )
            elif tx_type == "SPLIT":
                lots = fifo_lots.get(instr_key, [])
                ratio = to_decimal(tx.get("split_ratio") or tx.get("ratio") or 0)
                split_qty = to_decimal(tx.get("quantity") if tx.get("quantity") is not None else tx.get("units", 0))
                if ratio <= Decimal("0") and split_qty > Decimal("0") and lots:
                    open_qty = sum((lot["qty"] for lot in lots), Decimal("0"))
                    if open_qty > Decimal("0"):
                        ratio = (open_qty + split_qty) / open_qty
                if ratio > Decimal("0") and lots:
                    for lot in lots:
                        lot["qty"] = lot["qty"] * ratio
                        lot["unit_cost"] = lot["unit_cost"] / ratio
            elif tx_type in ("SELL", "REDEEM"):
                sell_pnl_raw = tx.get("pnl")
                sell_qty = to_decimal(tx.get("quantity") if tx.get("quantity") is not None else tx.get("units", 0))
                sell_price = to_decimal(tx.get("price") or tx.get("price_or_nav") or tx.get("nav") or 0)
                buy_price = to_decimal(tx.get("buy_price", 0))

                has_amount = tx.get("amount") is not None
                proceeds = (
                    amt
                    if has_amount
                    else (
                        sell_qty * sell_price
                        if (sell_qty > Decimal("0") and sell_price > Decimal("0"))
                        else None
                    )
                )

                # Consume FIFO lots whenever sell_qty > 0 so lot inventory stays accurate
                fifo_matched_qty = Decimal("0")
                fifo_matched_cost = Decimal("0")
                if sell_qty > Decimal("0") and fifo_lots.get(instr_key):
                    remaining = sell_qty
                    lots = fifo_lots[instr_key]
                    while remaining > Decimal("0") and lots:
                        head = lots[0]
                        take = min(remaining, head["qty"])
                        fifo_matched_qty += take
                        fifo_matched_cost += take * head["unit_cost"]
                        head["qty"] -= take
                        remaining -= take
                        if head["qty"] <= Decimal("1e-9"):
                            lots.pop(0)

                if sell_pnl_raw is not None:
                    sell_pnl = to_decimal(sell_pnl_raw, 0)
                    total_realized_pnl += sell_pnl
                    if buy_price > Decimal("0") and sell_qty > Decimal("0"):
                        realized_cost_basis += sell_qty * buy_price
                    elif fifo_matched_qty > Decimal("0"):
                        realized_cost_basis += fifo_matched_cost
                    elif proceeds is not None:
                        implied_cost = proceeds - sell_pnl
                        if implied_cost > Decimal("0"):
                            realized_cost_basis += implied_cost
                elif buy_price > Decimal("0") and sell_qty > Decimal("0"):
                    eff_sell_price = (
                        sell_price
                        if sell_price > Decimal("0")
                        else ((proceeds / sell_qty) if proceeds is not None else Decimal("0"))
                    )
                    sell_pnl = (sell_qty * (eff_sell_price - buy_price)) - charges
                    total_realized_pnl += sell_pnl
                    realized_cost_basis += sell_qty * buy_price
                elif fifo_matched_qty > Decimal("0") and proceeds is not None:
                    matched_proceeds = (
                        proceeds * (fifo_matched_qty / sell_qty)
                        if sell_qty > Decimal("0") and fifo_matched_qty < sell_qty
                        else proceeds
                    )
                    sell_pnl = matched_proceeds - charges - fifo_matched_cost
                    total_realized_pnl += sell_pnl
                    realized_cost_basis += fifo_matched_cost
                else:
                    if proceeds is not None:
                        realized_cost_basis += max(Decimal("0.00"), proceeds)

        # Fallback for fully exited portfolios where SELL lacked amount/buy_price but BUY inflows exist
        if total_invested <= Decimal("0") and realized_cost_basis <= Decimal("0") and total_buy_amount > Decimal("0"):
            realized_cost_basis = total_buy_amount

        total_capital_deployed = total_invested + realized_cost_basis
        total_unrealized_pnl = total_current_value - total_invested
        total_absolute_return = total_unrealized_pnl + total_realized_pnl + total_dividends_interest
        is_profit = total_absolute_return >= Decimal("0.00")

        total_return_percent = (
            safe_percentage(total_absolute_return, total_capital_deployed)
            if total_capital_deployed > Decimal("0")
            else Decimal("0.00")
        )
        unrealized_return_pct = (
            safe_percentage(total_unrealized_pnl, total_invested)
            if total_invested > Decimal("0")
            else Decimal("0.00")
        )
        realized_return_pct = (
            safe_percentage(total_realized_pnl, realized_cost_basis)
            if realized_cost_basis > Decimal("0")
            else Decimal("0.00")
        )
        dividend_yield_basis = total_invested if total_invested > Decimal("0") else realized_cost_basis
        dividend_yield_pct = (
            safe_percentage(total_dividends_interest, dividend_yield_basis)
            if dividend_yield_basis > Decimal("0")
            else Decimal("0.00")
        )
        dividend_return_pct = (
            safe_percentage(total_dividends_interest, total_capital_deployed)
            if total_capital_deployed > Decimal("0")
            else Decimal("0.00")
        )
        unrealized_contribution_pct = (
            safe_percentage(total_unrealized_pnl, total_capital_deployed)
            if total_capital_deployed > Decimal("0")
            else Decimal("0.00")
        )
        realized_contribution_pct = (
            safe_percentage(total_realized_pnl, total_capital_deployed)
            if total_capital_deployed > Decimal("0")
            else Decimal("0.00")
        )

        # Win rate & Profit factor
        gross_profits = Decimal("0.00")
        gross_losses = Decimal("0.00")
        winning_count = 0
        losing_count = 0

        for h in holding_details:
            pnl_val = to_decimal(h["unrealized_pnl"])
            if pnl_val > Decimal("0.00"):
                gross_profits += pnl_val
                winning_count += 1
            elif pnl_val < Decimal("0.00"):
                gross_losses += abs(pnl_val)
                losing_count += 1

        total_rated_holdings = winning_count + losing_count
        win_rate_pct = safe_percentage(Decimal(winning_count), Decimal(total_rated_holdings)) if total_rated_holdings > 0 else Decimal("0.00")
        profit_factor = safe_divide(gross_profits, gross_losses) if gross_losses > Decimal("0.00") else (Decimal("99.00") if gross_profits > Decimal("0.00") else Decimal("1.00"))

        # 3. Allocation Breakdown
        allocation = {}
        for ac, data in asset_class_stats.items():
            pct = safe_percentage(data["current_value"], total_current_value) if total_current_value > Decimal("0") else Decimal("0.00")
            ac_pnl_pct = safe_percentage(data["unrealized_pnl"], data["invested"]) if data["invested"] > Decimal("0") else Decimal("0.00")
            allocation[ac] = {
                "invested": str(quantize_currency(data["invested"])),
                "current_value": str(quantize_currency(data["current_value"])),
                "unrealized_pnl": str(quantize_currency(data["unrealized_pnl"])),
                "return_percent": float(ac_pnl_pct),
                "allocation_percent": float(pct),
                "holdings_count": data["count"],
            }

        return {
            "currency": preferred_currency,
            "total_invested": str(quantize_currency(total_invested)),
            "realized_cost_basis": str(quantize_currency(realized_cost_basis)),
            "total_capital_deployed": str(quantize_currency(total_capital_deployed)),
            "total_current_value": str(quantize_currency(total_current_value)),
            "total_unrealized_pnl": str(quantize_currency(total_unrealized_pnl)),
            "unrealized_return_percent": float(unrealized_return_pct),
            "total_realized_pnl": str(quantize_currency(total_realized_pnl)),
            "realized_return_percent": float(realized_return_pct),
            "total_dividends_interest": str(quantize_currency(total_dividends_interest)),
            "dividend_yield_percent": float(dividend_yield_pct),
            "dividend_return_percent": float(dividend_return_pct),
            "total_absolute_return": str(quantize_currency(total_absolute_return)),
            "total_return_percent": float(total_return_percent),
            "is_profit": is_profit,
            "return_breakdown": {
                "capital_base": str(quantize_currency(total_capital_deployed)),
                "open_invested": str(quantize_currency(total_invested)),
                "realized_cost_basis": str(quantize_currency(realized_cost_basis)),
                "unrealized": {
                    "amount": str(quantize_currency(total_unrealized_pnl)),
                    "return_percent": float(unrealized_return_pct),
                    "contribution_percent": float(unrealized_contribution_pct),
                    "is_profit": total_unrealized_pnl >= Decimal("0.00"),
                },
                "realized": {
                    "amount": str(quantize_currency(total_realized_pnl)),
                    "cost_basis": str(quantize_currency(realized_cost_basis)),
                    "return_percent": float(realized_return_pct),
                    "contribution_percent": float(realized_contribution_pct),
                    "is_profit": total_realized_pnl >= Decimal("0.00"),
                },
                "dividend": {
                    "amount": str(quantize_currency(total_dividends_interest)),
                    "yield_percent": float(dividend_yield_pct),
                    "return_percent": float(dividend_return_pct),
                    "contribution_percent": float(dividend_return_pct),
                    "is_profit": total_dividends_interest >= Decimal("0.00"),
                },
                "total": {
                    "amount": str(quantize_currency(total_absolute_return)),
                    "return_percent": float(total_return_percent),
                    "is_profit": is_profit,
                },
            },
            "portfolio_health": {
                "win_rate_percent": float(win_rate_pct),
                "profit_factor": float(round(profit_factor, 2)),
                "profitable_holdings_count": winning_count,
                "loss_making_holdings_count": losing_count,
            },
            "holdings_count": len(holdings),
            "asset_class_allocation": allocation,
            "holdings": holding_details,
        }
