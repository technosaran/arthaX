"""
Financial Calculation Engine - Net Worth Engine
Formula: Net Worth = Total Assets - Total Liabilities
Supports liquid accounts, cash, stocks, mutual funds, bonds, bullion, crypto,
loans, credit cards, and avoids double-counting transfers.
"""

from datetime import datetime, timezone
from decimal import Decimal
from typing import List, Dict, Any, Optional
from ..core.precision import (
    to_decimal,
    quantize_currency,
    safe_divide,
    safe_percentage,
    DEFAULT_CURRENCY,
)
from ..core.base_calculator import BaseCalculator


class NetWorthEngine(BaseCalculator):
    CALCULATION_TYPE = "NETWORTH"

    def calculate(self, inputs: Dict[str, Any], context: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        """
        Inputs:
            accounts: List of account records [{ id, name, type, balance, classification }]
            stocks: List of stock holdings [{ quantity, current_price, avg_buy_price, symbol }]
            mutual_funds: List of mutual fund holdings [{ units, current_nav, avg_nav, scheme_name }]
            bonds: List of bond holdings [{ quantity, current_price, avg_buy_price, invested_amount }]
            bullion: List of bullion holdings [{ metal, weight_grams, current_rate_per_gram, total_buy_price }]
            crypto: List of crypto holdings [{ asset, total_quantity, current_price_usd, total_value_usd }]
            usd_inr_rate: Optional Decimal exchange rate (default ~84.50)
            currency: Preferred output currency (default INR)
        """
        accounts: List[Dict[str, Any]] = inputs.get("accounts", [])
        stocks: List[Dict[str, Any]] = inputs.get("stocks", [])
        mutual_funds: List[Dict[str, Any]] = inputs.get("mutual_funds", [])
        bonds: List[Dict[str, Any]] = inputs.get("bonds", [])
        bullion: List[Dict[str, Any]] = inputs.get("bullion", [])
        crypto: List[Dict[str, Any]] = inputs.get("crypto", [])
        raw_fx = inputs.get("usd_inr_rate")
        fx_source = str(inputs.get("usd_inr_rate_source") or ("EXPLICIT" if raw_fx is not None else "STATIC_FALLBACK"))
        fx_timestamp_raw = inputs.get("usd_inr_rate_timestamp")
        fx_is_stale = False
        fx_age_hours: Optional[float] = None
        fx_warning: Optional[str] = None

        if raw_fx is None or to_decimal(raw_fx) <= Decimal("0"):
            usd_inr_rate = Decimal("84.50")
            fx_source = "STATIC_FALLBACK"
            fx_is_stale = True
        else:
            usd_inr_rate = to_decimal(raw_fx)
            if fx_timestamp_raw:
                try:
                    parsed_fx_ts = datetime.fromisoformat(str(fx_timestamp_raw).replace("Z", "+00:00"))
                    if parsed_fx_ts.tzinfo is None:
                        parsed_fx_ts = parsed_fx_ts.replace(tzinfo=timezone.utc)
                    fx_age_hours = round((datetime.now(timezone.utc) - parsed_fx_ts).total_seconds() / 3600.0, 2)
                    if fx_age_hours > 24.0:
                        fx_is_stale = True
                except Exception:
                    fx_is_stale = True

        if crypto and (fx_source == "STATIC_FALLBACK" or fx_is_stale):
            fx_warning = (
                "Crypto INR valuation uses a static/stale USD-INR rate and may not reflect live market FX."
                if fx_source == "STATIC_FALLBACK"
                else f"Crypto USD-INR FX rate is stale ({fx_age_hours}h old)."
            )

        preferred_currency: str = inputs.get("currency", DEFAULT_CURRENCY)

        # 1. Accounts: Liquid Assets vs Liabilities
        liquid_cash = Decimal("0.00")
        bank_savings = Decimal("0.00")
        fixed_deposits = Decimal("0.00")
        other_assets = Decimal("0.00")
        total_account_assets = Decimal("0.00")

        credit_card_debt = Decimal("0.00")
        loan_liabilities = Decimal("0.00")
        other_liabilities = Decimal("0.00")
        total_liabilities = Decimal("0.00")

        for acc in accounts:
            bal = to_decimal(acc.get("balance", 0))
            classification = str(acc.get("classification") or "").lower()
            acc_type = str(acc.get("type") or "").lower()
            acc_name = str(acc.get("name") or "").lower()

            is_liability = (
                classification == "liability"
                or (
                    classification != "asset"
                    and (
                        "credit" in acc_type
                        or "loan" in acc_type
                        or "borrow" in acc_type
                    )
                )
            )

            if is_liability:
                # Liability balance: standard balance represents outstanding debt
                debt_amt = abs(bal) if bal > 0 else abs(bal)
                if "credit" in acc_type or "credit" in acc_name:
                    credit_card_debt += debt_amt
                elif "loan" in acc_type or "loan" in acc_name:
                    loan_liabilities += debt_amt
                else:
                    other_liabilities += debt_amt
                total_liabilities += debt_amt
            else:
                # Asset account: can be positive or negative (overdraft)
                if "cash" in acc_type or "cash" in acc_name:
                    liquid_cash += bal
                elif "saving" in acc_type or "checking" in acc_type or "current" in acc_type or "bank" in acc_type:
                    bank_savings += bal
                elif "deposit" in acc_type or "fd" in acc_type or "rd" in acc_type:
                    fixed_deposits += bal
                else:
                    other_assets += bal

                # In financial accounting, negative asset balance acts as an overdraft (liability deduction)
                total_account_assets += bal

        # 2. Stocks Valuation
        stocks_valuation = Decimal("0.00")
        stocks_invested = Decimal("0.00")
        unpriced_stocks_count = 0
        for s in stocks:
            qty = to_decimal(s.get("quantity", 0))
            cur_price = to_decimal(s.get("current_price", 0))
            avg_price = to_decimal(s.get("avg_buy_price", 0))
            if cur_price <= Decimal("0"):
                cur_price = avg_price
                if qty > Decimal("0"):
                    unpriced_stocks_count += 1

            val = qty * cur_price
            inv = qty * avg_price
            stocks_valuation += val
            stocks_invested += inv

        # 3. Mutual Funds Valuation
        mf_valuation = Decimal("0.00")
        mf_invested = Decimal("0.00")
        unpriced_mf_count = 0
        for m in mutual_funds:
            units = to_decimal(m.get("units", 0))
            cur_nav = to_decimal(m.get("current_nav", 0))
            avg_nav = to_decimal(m.get("avg_nav", 0))
            if cur_nav <= Decimal("0"):
                cur_nav = avg_nav
                if units > Decimal("0"):
                    unpriced_mf_count += 1

            val = units * cur_nav
            inv = to_decimal(m.get("invested_amount", 0))
            if inv <= Decimal("0"):
                inv = units * avg_nav

            mf_valuation += val
            mf_invested += inv

        # 4. Bonds Valuation
        bonds_valuation = Decimal("0.00")
        bonds_invested = Decimal("0.00")
        unpriced_bonds_count = 0
        for b in bonds:
            qty = to_decimal(b.get("quantity", 1))
            cur_price = to_decimal(b.get("current_price", 0))
            face = to_decimal(b.get("face_value", 1000))
            buy_price = to_decimal(b.get("avg_buy_price", face))
            if cur_price <= Decimal("0"):
                cur_price = buy_price
                if qty > Decimal("0"):
                    unpriced_bonds_count += 1

            val = qty * cur_price
            inv = to_decimal(b.get("invested_amount", 0))
            if inv <= Decimal("0"):
                inv = qty * buy_price

            bonds_valuation += val
            bonds_invested += inv

        # 5. Bullion (Gold & Silver) Valuation
        gold_valuation = Decimal("0.00")
        silver_valuation = Decimal("0.00")
        bullion_invested = Decimal("0.00")
        unpriced_bullion_count = 0
        for bul in bullion:
            metal = str(bul.get("metal") or "GOLD").upper()
            weight = to_decimal(bul.get("weight_grams", 0))
            qty = to_decimal(bul.get("quantity") if bul.get("quantity") is not None else 1)
            effective_weight = weight * max(Decimal("0"), qty)
            rate = to_decimal(bul.get("current_rate_per_gram", 0))
            inv = to_decimal(bul.get("total_buy_price", 0))

            if rate <= Decimal("0") and effective_weight > Decimal("0"):
                unpriced_bullion_count += 1
                val = inv
            else:
                val = effective_weight * rate

            bullion_invested += inv

            if metal == "GOLD":
                gold_valuation += val
            else:
                silver_valuation += val

        total_bullion_valuation = gold_valuation + silver_valuation

        # 6. Cryptocurrency Valuation
        crypto_usd_valuation = Decimal("0.00")
        unpriced_crypto_count = 0
        for c in crypto:
            val_usd = to_decimal(c.get("total_value_usd", 0))
            if val_usd <= Decimal("0"):
                qty = to_decimal(c.get("total_quantity", 0))
                p_usd = to_decimal(c.get("current_price_usd", 0))
                if p_usd <= Decimal("0") and qty > Decimal("0"):
                    unpriced_crypto_count += 1
                val_usd = qty * p_usd
            crypto_usd_valuation += val_usd

        crypto_inr_valuation = crypto_usd_valuation * usd_inr_rate

        # 7. Aggregate Total Assets
        total_investments_valuation = (
            stocks_valuation
            + mf_valuation
            + bonds_valuation
            + total_bullion_valuation
            + crypto_inr_valuation
        )

        total_assets = total_account_assets + total_investments_valuation

        # 8. Net Worth Formula: Total Assets - Total Liabilities
        net_worth = total_assets - total_liabilities

        # 9. Asset Allocation Breakdown
        asset_breakdown = {
            "liquid_cash": str(quantize_currency(liquid_cash)),
            "bank_savings": str(quantize_currency(bank_savings)),
            "fixed_deposits": str(quantize_currency(fixed_deposits)),
            "stocks": str(quantize_currency(stocks_valuation)),
            "mutual_funds": str(quantize_currency(mf_valuation)),
            "bonds": str(quantize_currency(bonds_valuation)),
            "gold": str(quantize_currency(gold_valuation)),
            "silver": str(quantize_currency(silver_valuation)),
            "crypto_inr": str(quantize_currency(crypto_inr_valuation)),
            "crypto_usd": str(quantize_currency(crypto_usd_valuation)),
            "other_assets": str(quantize_currency(other_assets)),
        }

        allocation_percentages = {}
        if total_assets > Decimal("0"):
            allocation_percentages = {
                "liquid_accounts": float(safe_percentage(total_account_assets, total_assets)),
                "stocks": float(safe_percentage(stocks_valuation, total_assets)),
                "mutual_funds": float(safe_percentage(mf_valuation, total_assets)),
                "bonds": float(safe_percentage(bonds_valuation, total_assets)),
                "bullion": float(safe_percentage(total_bullion_valuation, total_assets)),
                "crypto": float(safe_percentage(crypto_inr_valuation, total_assets)),
            }

        liabilities_breakdown = {
            "credit_cards": str(quantize_currency(credit_card_debt)),
            "loans": str(quantize_currency(loan_liabilities)),
            "other_liabilities": str(quantize_currency(other_liabilities)),
            "total_liabilities": str(quantize_currency(total_liabilities)),
        }

        # Liquidity ratio: Liquid Cash + Bank Savings / Total Assets
        liquid_assets = max(Decimal("0.00"), liquid_cash + bank_savings)
        liquidity_percentage = safe_percentage(liquid_assets, total_assets) if total_assets > Decimal("0") else Decimal("100.00")

        # Debt to Asset ratio
        debt_to_asset_ratio = safe_percentage(total_liabilities, total_assets) if total_assets > Decimal("0") else Decimal("0.00")

        # Solvency & Leverage Ratios
        net_cash_cushion = liquid_assets - credit_card_debt
        if net_worth > Decimal("0.00"):
            leverage_multiplier = safe_divide(total_assets, net_worth)
            debt_to_equity_pct = safe_percentage(total_liabilities, net_worth)
        else:
            leverage_multiplier = Decimal("99.99") if (total_assets > Decimal("0.00") and total_liabilities > Decimal("0.00")) else Decimal("1.00")
            debt_to_equity_pct = Decimal("999.99") if total_liabilities > Decimal("0.00") else Decimal("0.00")

        # Indian Wealth Milestone Tiering
        # Milestones: 10L, 25L, 50L, 1 Crore (100L), 2.5 Crores, 5 Crores, 10 Crores
        milestones = [
            (Decimal("1000000.00"), "10 Lakhs (First Financial Foothold)"),
            (Decimal("2500000.00"), "25 Lakhs (Quarter Crore)"),
            (Decimal("5000000.00"), "50 Lakhs (Half Crore Milestone)"),
            (Decimal("10000000.00"), "1 Crore (Crorepati Club / HNI Tier)"),
            (Decimal("25000000.00"), "2.5 Crores (Multi-Crore Wealth)"),
            (Decimal("50000000.00"), "5 Crores (Mid-HNI Freedom Tier)"),
            (Decimal("100000000.00"), "10 Crores (Deca-Crorepati / UHNI Tier)"),
        ]

        current_tier = "ACCUMULATOR_TIER"
        next_milestone_target = milestones[0][0]
        next_milestone_label = milestones[0][1]
        distance_to_milestone = max(Decimal("0.00"), next_milestone_target - net_worth)

        if net_worth >= Decimal("100000000.00"):
            current_tier = "UHNI_TIER"
            next_milestone_target = Decimal("250000000.00")
            next_milestone_label = "25 Crores (Centimillionaire)"
            distance_to_milestone = max(Decimal("0.00"), next_milestone_target - net_worth)
        elif net_worth >= Decimal("10000000.00"):
            current_tier = "HNI_TIER"
            for m_val, m_lbl in milestones[4:]:
                if net_worth < m_val:
                    next_milestone_target = m_val
                    next_milestone_label = m_lbl
                    distance_to_milestone = m_val - net_worth
                    break
        elif net_worth >= Decimal("5000000.00"):
            current_tier = "AFFLUENT_TIER"
            next_milestone_target = Decimal("10000000.00")
            next_milestone_label = "1 Crore (Crorepati Club / HNI Tier)"
            distance_to_milestone = Decimal("10000000.00") - net_worth
        elif net_worth >= Decimal("1000000.00"):
            current_tier = "BUILDER_TIER"
            for m_val, m_lbl in milestones[1:3]:
                if net_worth < m_val:
                    next_milestone_target = m_val
                    next_milestone_label = m_lbl
                    distance_to_milestone = m_val - net_worth
                    break

        wealth_milestone = {
            "current_wealth_tier": current_tier,
            "next_milestone_target": str(quantize_currency(next_milestone_target)),
            "next_milestone_label": next_milestone_label,
            "distance_to_next_milestone": str(quantize_currency(distance_to_milestone)),
            "progress_to_next_milestone_percent": float(safe_percentage(net_worth, next_milestone_target)) if next_milestone_target > Decimal("0") else 100.0,
        }

        total_unpriced = (
            unpriced_stocks_count
            + unpriced_mf_count
            + unpriced_bonds_count
            + unpriced_bullion_count
            + unpriced_crypto_count
        )

        has_fx_fallback = bool(crypto and (fx_source == "STATIC_FALLBACK" or fx_is_stale))
        pricing_fidelity = "PARTIAL_FALLBACK" if (total_unpriced > 0 or has_fx_fallback) else "FULL_MARKET"
        valuation_warnings: List[str] = []
        if total_unpriced > 0:
            valuation_warnings.append(
                f"{total_unpriced} holding(s) lack live market quotes and fell back to cost basis."
            )
        if fx_warning:
            valuation_warnings.append(fx_warning)

        valuation_metadata = {
            "pricing_fidelity": pricing_fidelity,
            "unpriced_holdings_count": total_unpriced,
            "unpriced_details": {
                "stocks": unpriced_stocks_count,
                "mutual_funds": unpriced_mf_count,
                "bonds": unpriced_bonds_count,
                "bullion": unpriced_bullion_count,
                "crypto": unpriced_crypto_count,
            },
            "usd_inr_exchange_rate": str(usd_inr_rate),
            "fx_valuation": {
                "rate": str(usd_inr_rate),
                "source": fx_source,
                "timestamp": fx_timestamp_raw,
                "age_hours": fx_age_hours,
                "is_stale": fx_is_stale,
                "warning": fx_warning,
            },
            "valuation_warnings": valuation_warnings,
            "valuation_timestamp": datetime.now(timezone.utc).isoformat(),
        }

        return {
            "currency": preferred_currency,
            "net_worth": str(quantize_currency(net_worth)),
            "total_assets": str(quantize_currency(total_assets)),
            "total_liabilities": str(quantize_currency(total_liabilities)),
            "total_liquid_accounts": str(quantize_currency(total_account_assets)),
            "total_investments": str(quantize_currency(total_investments_valuation)),
            "assets_breakdown": asset_breakdown,
            "liabilities_breakdown": liabilities_breakdown,
            "allocation_percentages": allocation_percentages,
            "liquidity_percentage": float(liquidity_percentage),
            "debt_to_asset_ratio_percent": float(debt_to_asset_ratio),
            "solvency_metrics": {
                "net_cash_cushion": str(quantize_currency(net_cash_cushion)),
                "leverage_multiplier": float(round(leverage_multiplier, 2)),
                "debt_to_net_worth_percent": float(debt_to_equity_pct),
                "is_credit_card_debt_free": credit_card_debt == Decimal("0.00"),
            },
            "wealth_milestones": wealth_milestone,
            "is_solvent": net_worth >= Decimal("0.00"),
            "valuation_metadata": valuation_metadata,
        }
