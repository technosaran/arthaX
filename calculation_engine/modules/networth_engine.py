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
    CalculationStatus,
    to_decimal,
    quantize_currency,
    safe_divide,
    safe_percentage,
    DEFAULT_CURRENCY,
)
from ..core.base_calculator import BaseCalculator
from ..core.fx_policy import resolve_usd_inr_fx
from ..core.validators import validate_currency_code


def _resolve_bullion_purity_pct(bul: Dict[str, Any], metal: str) -> Decimal:
    raw_pct = bul.get("purity_percentage")
    if raw_pct is not None and to_decimal(raw_pct, default="0", strict=False) > Decimal("0"):
        pct = to_decimal(raw_pct)
        return min(Decimal("100"), max(Decimal("0.1"), pct))
    label = str(bul.get("purity") or "").strip().upper()
    if metal == "GOLD":
        mapping = {
            "24K": Decimal("99.90"), "999": Decimal("99.90"), "9999": Decimal("99.90"),
            "22K": Decimal("91.67"), "916": Decimal("91.67"),
            "18K": Decimal("75.00"), "750": Decimal("75.00"),
            "14K": Decimal("58.33"), "585": Decimal("58.33"),
            "10K": Decimal("41.70"), "417": Decimal("41.70"),
        }
        return mapping.get(label, Decimal("99.90") if not label else Decimal("91.67"))
    mapping_silver = {
        "9999": Decimal("99.99"), "999": Decimal("99.90"), "FINE": Decimal("99.90"),
        "925": Decimal("92.50"), "STERLING": Decimal("92.50"),
        "900": Decimal("90.00"), "800": Decimal("80.00"),
    }
    return mapping_silver.get(label, Decimal("99.90"))


class NetWorthEngine(BaseCalculator):
    CALCULATION_TYPE = "NETWORTH"
    ENGINE_VERSION = "1.0.0"
    FORMULA_VERSION = "NETWORTH_FX-2.1.0"

    def calculate(self, inputs: Dict[str, Any], context: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        """
        Inputs:
            accounts: List of account records [{ id, name, type, balance, classification }]
            stocks: List of stock holdings [{ quantity, current_price, avg_buy_price, symbol }]
            mutual_funds: List of mutual fund holdings [{ units, current_nav, avg_nav, scheme_name }]
            bonds: List of bond holdings [{ quantity, current_price, avg_buy_price, invested_amount }]
            bullion: List of bullion holdings [{ metal, weight_grams, current_rate_per_gram, total_buy_price }]
            crypto: List of crypto holdings [{ asset, total_quantity, current_price_usd, total_value_usd }]
            usd_inr_rate: Optional Decimal exchange rate (marked UNAVAILABLE if omitted/invalid)
            currency: Preferred output currency (default INR)
        """
        accounts: List[Dict[str, Any]] = inputs.get("accounts", [])
        stocks: List[Dict[str, Any]] = inputs.get("stocks", [])
        mutual_funds: List[Dict[str, Any]] = inputs.get("mutual_funds", [])
        bonds: List[Dict[str, Any]] = inputs.get("bonds", [])
        bullion: List[Dict[str, Any]] = inputs.get("bullion", [])
        crypto: List[Dict[str, Any]] = inputs.get("crypto", [])

        fx = resolve_usd_inr_fx(
            raw_fx=inputs.get("usd_inr_rate"),
            raw_source=inputs.get("usd_inr_rate_source"),
            raw_timestamp=inputs.get("usd_inr_rate_timestamp"),
            has_crypto=bool(crypto),
        )
        usd_inr_rate = fx.rate
        fx_source = fx.source
        fx_timestamp_raw = fx.timestamp
        fx_is_stale = fx.is_stale
        fx_age_hours = fx.age_hours
        fx_warning = fx.warning

        preferred_currency: str = validate_currency_code(inputs.get("currency", DEFAULT_CURRENCY))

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
                        or "credit" in acc_name
                        or "loan" in acc_type
                        or "borrow" in acc_type
                    )
                )
            )

            if is_liability:
                # Liability balance: positive balance represents outstanding debt;
                # negative balance (e.g. overpaid credit card / refund) is a credit surplus.
                if bal < Decimal("0"):
                    surplus = abs(bal)
                    liquid_cash += surplus
                    total_account_assets += surplus
                else:
                    if "credit" in acc_type or "credit" in acc_name:
                        credit_card_debt += bal
                    elif "loan" in acc_type or "loan" in acc_name:
                        loan_liabilities += bal
                    else:
                        other_liabilities += bal
                    total_liabilities += bal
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
        unavailable_stocks_count = 0
        for s in stocks:
            qty = to_decimal(s.get("quantity", 0))
            if qty <= Decimal("0"):
                continue
            cur_price = to_decimal(s.get("current_price", 0))
            avg_price = to_decimal(s.get("avg_buy_price", 0))
            if cur_price <= Decimal("0"):
                cur_price = avg_price
                unpriced_stocks_count += 1
                if avg_price <= Decimal("0"):
                    unavailable_stocks_count += 1

            val = qty * cur_price
            inv = qty * avg_price
            stocks_valuation += val
            stocks_invested += inv

        # 3. Mutual Funds Valuation (never silently substitute invested_amount for market value)
        mf_valuation = Decimal("0.00")
        mf_invested = Decimal("0.00")
        unpriced_mf_count = 0
        unavailable_mf_count = 0
        for m in mutual_funds:
            units = to_decimal(m.get("units", 0))
            if units <= Decimal("0"):
                continue
            cur_nav = to_decimal(m.get("current_nav", 0))
            avg_nav = to_decimal(m.get("avg_nav", 0))
            if cur_nav <= Decimal("0"):
                cur_nav = avg_nav
                unpriced_mf_count += 1
                if avg_nav <= Decimal("0"):
                    unavailable_mf_count += 1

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
        unavailable_bonds_count = 0
        for b in bonds:
            raw_qty = b.get("quantity")
            qty = to_decimal(raw_qty if raw_qty is not None else 1)
            if qty <= Decimal("0"):
                continue
            cur_price = to_decimal(b.get("current_price", 0))
            raw_face = b.get("face_value")
            face = to_decimal(raw_face if raw_face is not None else 1000)
            raw_avg = b.get("avg_buy_price")
            buy_price = to_decimal(raw_avg) if raw_avg is not None else face
            if cur_price <= Decimal("0"):
                cur_price = buy_price
                unpriced_bonds_count += 1
                if buy_price <= Decimal("0"):
                    unavailable_bonds_count += 1

            val = qty * cur_price
            inv = to_decimal(b.get("invested_amount", 0))
            if inv <= Decimal("0"):
                inv = qty * buy_price

            bonds_valuation += val
            bonds_invested += inv

        # 5. Bullion (Gold & Silver) Valuation with purity & pure-weight tracking
        gold_valuation = Decimal("0.00")
        silver_valuation = Decimal("0.00")
        gold_total_weight_grams = Decimal("0.000")
        gold_pure_weight_grams = Decimal("0.000")
        silver_total_weight_grams = Decimal("0.000")
        silver_pure_weight_grams = Decimal("0.000")
        bullion_invested = Decimal("0.00")
        unpriced_bullion_count = 0
        unavailable_bullion_count = 0
        for bul in bullion:
            metal = str(bul.get("metal") or "GOLD").upper()
            weight = to_decimal(bul.get("weight_grams", 0))
            qty = to_decimal(bul.get("quantity") if bul.get("quantity") is not None else 1)
            effective_weight = weight * max(Decimal("0"), qty)
            purity_pct = _resolve_bullion_purity_pct(bul, metal)
            pure_weight = effective_weight * (purity_pct / Decimal("100"))

            fine_rate = to_decimal(
                bul.get("fine_rate_per_gram")
                if bul.get("fine_rate_per_gram") is not None
                else bul.get("spot_rate_per_gram", 0)
            )
            rate = to_decimal(bul.get("current_rate_per_gram", 0))
            if rate <= Decimal("0") and fine_rate > Decimal("0"):
                rate = fine_rate * (purity_pct / Decimal("99.9"))
            elif rate > Decimal("0") and (bul.get("rate_is_24k") is True or bul.get("apply_purity_adjustment") is True):
                rate = rate * (purity_pct / Decimal("99.9"))

            inv = to_decimal(bul.get("total_buy_price", 0))

            if rate <= Decimal("0") and effective_weight > Decimal("0"):
                unpriced_bullion_count += 1
                if inv <= Decimal("0"):
                    unavailable_bullion_count += 1
                val = inv
            else:
                val = effective_weight * rate

            bullion_invested += inv

            if metal == "GOLD":
                gold_valuation += val
                gold_total_weight_grams += effective_weight
                gold_pure_weight_grams += pure_weight
            else:
                silver_valuation += val
                silver_total_weight_grams += effective_weight
                silver_pure_weight_grams += pure_weight

        total_bullion_valuation = gold_valuation + silver_valuation

        # 5b. Optional Wealth Vault Sleeves (Real Estate, Retirement, Unlinked FDs, Vehicles, Unlinked Loans)
        account_ids_set = {str(a.get("id")) for a in accounts if a.get("id")}
        real_estate_list: List[Dict[str, Any]] = inputs.get("real_estate") or inputs.get("real_estate_properties") or []
        retirement_list: List[Dict[str, Any]] = inputs.get("retirement_accounts") or inputs.get("retirement") or []
        fixed_deposits_list: List[Dict[str, Any]] = inputs.get("fixed_deposits") or []
        vehicles_list: List[Dict[str, Any]] = inputs.get("vehicles") or []
        loans_list: List[Dict[str, Any]] = inputs.get("loans") or []

        real_estate_val = Decimal("0.00")
        for p in real_estate_list:
            real_estate_val += max(Decimal("0.00"), to_decimal(p.get("current_valuation", 0)))
            linked_loan = p.get("linked_loan_account_id")
            if not (linked_loan and str(linked_loan) in account_ids_set):
                out_loan = max(Decimal("0.00"), to_decimal(p.get("outstanding_loan", 0)))
                if out_loan > Decimal("0.00"):
                    loan_liabilities += out_loan
                    total_liabilities += out_loan

        retirement_val = Decimal("0.00")
        for r in retirement_list:
            retirement_val += max(Decimal("0.00"), to_decimal(r.get("current_balance", 0)))

        vault_fd_val = Decimal("0.00")
        for fd in fixed_deposits_list:
            if str(fd.get("status") or "ACTIVE").upper() != "ACTIVE":
                continue
            linked_acc = fd.get("linked_account_id")
            if linked_acc and str(linked_acc) in account_ids_set:
                continue
            fd_amt = max(Decimal("0.00"), to_decimal(fd.get("principal_amount", 0)))
            vault_fd_val += fd_amt
            fixed_deposits += fd_amt

        vehicles_val = Decimal("0.00")
        for v in vehicles_list:
            vehicles_val += max(Decimal("0.00"), to_decimal(v.get("current_estimated_value", 0)))

        for ln in loans_list:
            if str(ln.get("status") or "ACTIVE").upper() != "ACTIVE":
                continue
            linked_acc = ln.get("linked_account_id")
            if linked_acc and str(linked_acc) in account_ids_set:
                continue
            out_p = max(Decimal("0.00"), to_decimal(ln.get("outstanding_principal", 0)))
            if out_p > Decimal("0.00"):
                loan_liabilities += out_p
                total_liabilities += out_p

        wealth_vault_assets = real_estate_val + retirement_val + vault_fd_val + vehicles_val

        # 6. Cryptocurrency Valuation
        crypto_usd_valuation = Decimal("0.00")
        unpriced_crypto_count = 0
        unavailable_crypto_count = 0
        for c in crypto:
            raw_qty = c.get("total_quantity")
            qty = to_decimal(raw_qty) if raw_qty is not None else Decimal("0")
            if raw_qty is not None and qty <= Decimal("0"):
                continue
            val_usd = to_decimal(c.get("total_value_usd", 0))
            if val_usd <= Decimal("0") and qty > Decimal("0"):
                p_usd = to_decimal(c.get("current_price_usd", 0))
                if p_usd <= Decimal("0"):
                    p_usd = to_decimal(c.get("avg_buy_price_usd", 0))
                    unpriced_crypto_count += 1
                    if p_usd <= Decimal("0"):
                        unavailable_crypto_count += 1
                val_usd = qty * p_usd
            elif val_usd < Decimal("0"):
                continue
            crypto_usd_valuation += val_usd

        crypto_inr_valuation = (
            crypto_usd_valuation * usd_inr_rate
            if usd_inr_rate is not None
            else Decimal("0.00")
        )

        # 7. Aggregate Total Assets under explicit INR/USD currency policy
        include_crypto_in_net_worth = bool(inputs.get("include_crypto_in_net_worth", True))
        currency_policy = (
            "INR_CRYPTO_CONSOLIDATED" if include_crypto_in_net_worth else "STRICT_INR_USD_SEPARATED"
        )

        total_investments_inr_only = (
            stocks_valuation
            + mf_valuation
            + bonds_valuation
            + total_bullion_valuation
        )
        total_assets_inr_only = total_account_assets + total_investments_inr_only + wealth_vault_assets
        net_worth_inr_only = total_assets_inr_only - total_liabilities

        total_investments_consolidated = total_investments_inr_only + crypto_inr_valuation
        total_assets_consolidated = total_account_assets + total_investments_consolidated + wealth_vault_assets
        net_worth_consolidated_inr = total_assets_consolidated - total_liabilities

        total_investments_valuation = (
            total_investments_consolidated if include_crypto_in_net_worth else total_investments_inr_only
        )
        total_assets = total_assets_consolidated if include_crypto_in_net_worth else total_assets_inr_only

        # 8. Net Worth Formula: Total Assets - Total Liabilities
        net_worth = total_assets - total_liabilities

        # 9. Asset Allocation Breakdown
        asset_breakdown = {
            "liquid_cash": str(quantize_currency(liquid_cash, currency=preferred_currency)),
            "bank_savings": str(quantize_currency(bank_savings, currency=preferred_currency)),
            "fixed_deposits": str(quantize_currency(fixed_deposits, currency=preferred_currency)),
            "stocks": str(quantize_currency(stocks_valuation, currency=preferred_currency)),
            "mutual_funds": str(quantize_currency(mf_valuation, currency=preferred_currency)),
            "bonds": str(quantize_currency(bonds_valuation, currency=preferred_currency)),
            "gold": str(quantize_currency(gold_valuation, currency=preferred_currency)),
            "silver": str(quantize_currency(silver_valuation, currency=preferred_currency)),
            "crypto_inr": str(quantize_currency(crypto_inr_valuation, currency=preferred_currency)),
            "crypto_usd": str(quantize_currency(crypto_usd_valuation, currency="USD")),
            "real_estate": str(quantize_currency(real_estate_val, currency=preferred_currency)),
            "retirement": str(quantize_currency(retirement_val, currency=preferred_currency)),
            "vehicles": str(quantize_currency(vehicles_val, currency=preferred_currency)),
            "other_assets": str(quantize_currency(other_assets, currency=preferred_currency)),
        }

        bullion_purity_summary = {
            "gold_total_weight_grams": str(gold_total_weight_grams.quantize(Decimal("0.001"))),
            "gold_pure_weight_grams": str(gold_pure_weight_grams.quantize(Decimal("0.001"))),
            "silver_total_weight_grams": str(silver_total_weight_grams.quantize(Decimal("0.001"))),
            "silver_pure_weight_grams": str(silver_pure_weight_grams.quantize(Decimal("0.001"))),
        }

        allocation_percentages = {}
        if total_assets > Decimal("0"):
            allocation_percentages = {
                "liquid_accounts": float(safe_percentage(total_account_assets, total_assets)),
                "stocks": float(safe_percentage(stocks_valuation, total_assets)),
                "mutual_funds": float(safe_percentage(mf_valuation, total_assets)),
                "bonds": float(safe_percentage(bonds_valuation, total_assets)),
                "bullion": float(safe_percentage(total_bullion_valuation, total_assets)),
                "crypto": (
                    float(safe_percentage(crypto_inr_valuation, total_assets))
                    if include_crypto_in_net_worth
                    else 0.0
                ),
            }

        liabilities_breakdown = {
            "credit_cards": str(quantize_currency(credit_card_debt, currency=preferred_currency)),
            "loans": str(quantize_currency(loan_liabilities, currency=preferred_currency)),
            "other_liabilities": str(quantize_currency(other_liabilities, currency=preferred_currency)),
            "total_liabilities": str(quantize_currency(total_liabilities, currency=preferred_currency)),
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
            "next_milestone_target": str(quantize_currency(next_milestone_target, currency=preferred_currency)),
            "next_milestone_label": next_milestone_label,
            "distance_to_next_milestone": str(quantize_currency(distance_to_milestone, currency=preferred_currency)),
            "progress_to_next_milestone_percent": float(safe_percentage(net_worth, next_milestone_target)) if next_milestone_target > Decimal("0") else 100.0,
        }

        total_unpriced = (
            unpriced_stocks_count
            + unpriced_mf_count
            + unpriced_bonds_count
            + unpriced_bullion_count
            + unpriced_crypto_count
        )
        total_unavailable = (
            unavailable_stocks_count
            + unavailable_mf_count
            + unavailable_bonds_count
            + unavailable_bullion_count
            + unavailable_crypto_count
        )
        cost_fallback_count = total_unpriced - total_unavailable

        has_fx_fallback = bool(crypto and (not fx.available or fx_is_stale))
        pricing_fidelity = "PARTIAL_FALLBACK" if (total_unpriced > 0 or has_fx_fallback) else "FULL_MARKET"
        valuation_warnings: List[str] = []
        if cost_fallback_count > 0:
            valuation_warnings.append(
                f"{cost_fallback_count} holding(s) lack live market quotes and fell back to cost basis."
            )
        if total_unavailable > 0:
            valuation_warnings.append(
                f"{total_unavailable} holding(s) have no market price or unit cost basis (valuation UNAVAILABLE; excluded from market value)."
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
            "unavailable_holdings_count": total_unavailable,
            "unavailable_details": {
                "stocks": unavailable_stocks_count,
                "mutual_funds": unavailable_mf_count,
                "bonds": unavailable_bonds_count,
                "bullion": unavailable_bullion_count,
                "crypto": unavailable_crypto_count,
            },
            "usd_inr_exchange_rate": fx.rate_str,
            "fx_available": fx.available,
            "fx_unavailable": not fx.available,
            "fx_valuation": {
                "rate": fx.rate_str,
                "available": fx.available,
                "source": fx_source,
                "timestamp": fx_timestamp_raw,
                "age_hours": fx_age_hours,
                "is_stale": fx_is_stale,
                "fallback_policy": fx.fallback_policy,
                "warning": fx_warning,
            },
            "valuation_warnings": valuation_warnings,
            "valuation_timestamp": datetime.now(timezone.utc).isoformat(),
        }

        nw_calc_status = (
            CalculationStatus.MISSING_INPUT
            if ((include_crypto_in_net_worth and crypto and not fx.available) or total_unavailable > 0)
            else (
                CalculationStatus.STALE_MARKET_DATA
                if (total_unpriced > 0 or (include_crypto_in_net_worth and has_fx_fallback))
                else CalculationStatus.VALID
            )
        )

        return {
            "currency": preferred_currency,
            "currency_policy": currency_policy,
            "calculation_status": nw_calc_status,
            "metric_statuses": {
                "liquidity_ratio": CalculationStatus.VALID if total_assets > Decimal("0") else CalculationStatus.ZERO_DENOMINATOR,
                "debt_to_asset_ratio": CalculationStatus.VALID if total_assets > Decimal("0") else CalculationStatus.ZERO_DENOMINATOR,
                "leverage_multiplier": CalculationStatus.VALID if net_worth > Decimal("0") else CalculationStatus.ZERO_DENOMINATOR,
                "holdings_valuation": (
                    CalculationStatus.MISSING_INPUT
                    if total_unavailable > 0
                    else (CalculationStatus.STALE_MARKET_DATA if total_unpriced > 0 else CalculationStatus.VALID)
                ),
                "fx_conversion": (
                    CalculationStatus.VALID
                    if (not crypto or (fx.available and not fx_is_stale))
                    else (CalculationStatus.STALE_MARKET_DATA if fx.available else CalculationStatus.MISSING_INPUT)
                ),
            },
            "net_worth": str(quantize_currency(net_worth, currency=preferred_currency)),
            "net_worth_inr_only": str(quantize_currency(net_worth_inr_only, currency=preferred_currency)),
            "net_worth_consolidated_inr": str(quantize_currency(net_worth_consolidated_inr, currency=preferred_currency)),
            "total_assets": str(quantize_currency(total_assets, currency=preferred_currency)),
            "total_assets_inr_only": str(quantize_currency(total_assets_inr_only, currency=preferred_currency)),
            "total_liabilities": str(quantize_currency(total_liabilities, currency=preferred_currency)),
            "total_liquid_accounts": str(quantize_currency(total_account_assets, currency=preferred_currency)),
            "total_investments": str(quantize_currency(total_investments_valuation, currency=preferred_currency)),
            "total_investments_inr_only": str(quantize_currency(total_investments_inr_only, currency=preferred_currency)),
            "assets_breakdown": asset_breakdown,
            "bullion_purity_summary": bullion_purity_summary,
            "liabilities_breakdown": liabilities_breakdown,
            "allocation_percentages": allocation_percentages,
            "liquidity_percentage": float(liquidity_percentage),
            "debt_to_asset_ratio_percent": float(debt_to_asset_ratio),
            "solvency_metrics": {
                "net_cash_cushion": str(quantize_currency(net_cash_cushion, currency=preferred_currency)),
                "leverage_multiplier": float(round(leverage_multiplier, 2)),
                "debt_to_net_worth_percent": float(debt_to_equity_pct),
                "is_credit_card_debt_free": credit_card_debt == Decimal("0.00"),
            },
            "wealth_milestones": wealth_milestone,
            "is_solvent": net_worth >= Decimal("0.00"),
            "valuation_metadata": valuation_metadata,
        }
