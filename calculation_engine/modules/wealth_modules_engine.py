"""
Financial Calculation Engine - Wealth Management Expansion Modules
Covers:
1. Real Estate Analytics (equity, rental yield, appreciation, net-worth integration without double counting)
2. Insurance Adequacy & Policy Renewal Calendar (Human Life Value, health adequacy, nominee audit)
3. Retirement Planning (EPF/PPF/NPS accumulation, corpus shortfall, post-retirement SWR depletion)
"""

from datetime import date
from decimal import Decimal
from typing import Any, Dict, List, Optional

from ..core.base_calculator import BaseCalculator
from ..core.precision import (
    DEFAULT_CURRENCY,
    quantize_currency,
    to_decimal,
)
from ..core.validators import parse_iso_date, today_ist, validate_currency_code


def _round2(val: Any) -> float:
    return float(quantize_currency(to_decimal(val)))


def _d0(val: Any) -> Decimal:
    d = to_decimal(val)
    return d if d > Decimal("0") else Decimal("0")


def analyze_real_estate(inputs: Dict[str, Any]) -> Dict[str, Any]:
    currency = validate_currency_code(inputs.get("currency") or DEFAULT_CURRENCY)
    properties = inputs.get("properties") or []
    loans_already_in_accounts = bool(inputs.get("loans_already_counted_in_accounts", False))

    items: List[Dict[str, Any]] = []
    total_purchase_cost = Decimal("0")
    total_valuation = Decimal("0")
    total_outstanding_loan = Decimal("0")
    total_annual_rent = Decimal("0")
    total_annual_maintenance = Decimal("0")

    for idx, p in enumerate(properties):
        if not isinstance(p, dict):
            continue
        name = str(p.get("name") or p.get("property_name") or f"Property {idx + 1}")
        purchase_cost = _d0(p.get("purchase_cost", 0))
        valuation = _d0(p.get("current_valuation", purchase_cost))
        loan_bal = _d0(p.get("outstanding_loan", 0))
        monthly_rent = _d0(p.get("monthly_rental_income", 0))
        monthly_maint = _d0(p.get("monthly_maintenance_expense", 0))
        annual_tax = _d0(p.get("annual_property_tax", 0))
        years_held = max(Decimal("0"), to_decimal(p.get("years_held", 0)))

        annual_rent = monthly_rent * Decimal("12")
        annual_maint = monthly_maint * Decimal("12") + annual_tax
        net_annual_rent = annual_rent - annual_maint
        gross_yield = ((annual_rent / valuation) * Decimal("100")) if valuation > Decimal("0") else Decimal("0")
        net_yield = ((net_annual_rent / valuation) * Decimal("100")) if valuation > Decimal("0") else Decimal("0")
        equity = valuation - loan_bal

        appreciation_cagr = None
        if purchase_cost > Decimal("0") and valuation > Decimal("0") and years_held >= Decimal("0.5"):
            ratio = valuation / purchase_cost
            cagr_dec = ((ratio.ln() / years_held).exp() - Decimal("1")) * Decimal("100")
            appreciation_cagr = float(quantize_currency(cagr_dec))

        total_purchase_cost += purchase_cost
        total_valuation += valuation
        total_outstanding_loan += loan_bal
        total_annual_rent += annual_rent
        total_annual_maintenance += annual_maint

        items.append({
            "name": name,
            "property_type": str(p.get("property_type") or "RESIDENTIAL"),
            "purchase_cost": _round2(purchase_cost),
            "current_valuation": _round2(valuation),
            "outstanding_loan": _round2(loan_bal),
            "net_property_equity": _round2(equity),
            "annual_rental_income": _round2(annual_rent),
            "annual_maintenance_and_tax": _round2(annual_maint),
            "net_annual_rental_income": _round2(net_annual_rent),
            "gross_rental_yield_pct": _round2(gross_yield),
            "net_rental_yield_pct": _round2(net_yield),
            "appreciation_cagr_pct": appreciation_cagr,
        })

    net_equity = total_valuation - total_outstanding_loan
    portfolio_net_yield = (
        ((total_annual_rent - total_annual_maintenance) / total_valuation) * Decimal("100")
        if total_valuation > Decimal("0")
        else Decimal("0")
    )
    return {
        "currency": currency,
        "properties_count": len(items),
        "total_purchase_cost": _round2(total_purchase_cost),
        "total_current_valuation": _round2(total_valuation),
        "total_outstanding_loan": _round2(total_outstanding_loan),
        "net_real_estate_equity": _round2(net_equity),
        "net_worth_asset_contribution": _round2(total_valuation),
        "net_worth_additional_liability": 0.0 if loans_already_in_accounts else _round2(total_outstanding_loan),
        "double_counting_prevented": True,
        "total_annual_rental_income": _round2(total_annual_rent),
        "total_annual_maintenance": _round2(total_annual_maintenance),
        "portfolio_net_rental_yield_pct": _round2(portfolio_net_yield),
        "properties": items,
    }


def analyze_insurance(inputs: Dict[str, Any]) -> Dict[str, Any]:
    currency = validate_currency_code(inputs.get("currency") or DEFAULT_CURRENCY)
    as_of = parse_iso_date(inputs.get("as_of_date")) or today_ist()
    policies = inputs.get("policies") or []

    annual_income = _d0(inputs.get("annual_income", 0))
    total_liabilities = _d0(inputs.get("total_liabilities", 0))
    years_to_retire = max(1, min(45, int(inputs.get("years_to_retirement", 20))))
    dependents_count = max(0, int(inputs.get("dependents_count", 1)))
    existing_liquid_assets = _d0(inputs.get("existing_liquid_assets", 0))

    life_cover_total = Decimal("0")
    health_cover_total = Decimal("0")
    total_annual_premium = Decimal("0")
    upcoming_renewals: List[Dict[str, Any]] = []
    missing_nominees: List[str] = []

    for idx, pol in enumerate(policies):
        if not isinstance(pol, dict):
            continue
        name = str(pol.get("policy_name") or pol.get("provider") or f"Policy {idx + 1}")
        p_type = str(pol.get("policy_type") or "LIFE").upper()
        cover = _d0(pol.get("coverage_amount", pol.get("sum_assured", 0)))
        prem = _d0(pol.get("annual_premium", pol.get("premium_amount", 0)))
        freq = str(pol.get("premium_frequency") or "ANNUAL").upper()
        if freq == "MONTHLY":
            prem_annual = prem * Decimal("12")
        elif freq == "QUARTERLY":
            prem_annual = prem * Decimal("4")
        elif freq == "HALF_YEARLY":
            prem_annual = prem * Decimal("2")
        else:
            prem_annual = prem

        if p_type in ("LIFE", "TERM", "TERM_LIFE", "ENDOWMENT", "ULIP"):
            life_cover_total += cover
        elif p_type in ("HEALTH", "MEDICAL", "MEDICLAIM", "CRITICAL_ILLNESS"):
            health_cover_total += cover

        total_annual_premium += prem_annual

        nominee = str(pol.get("nominee_name") or "").strip()
        if not nominee and p_type in ("LIFE", "TERM", "TERM_LIFE", "ENDOWMENT", "ULIP"):
            missing_nominees.append(name)

        renewal_date = parse_iso_date(pol.get("renewal_date"))
        if renewal_date:
            days_left = (renewal_date - as_of).days
            if 0 <= days_left <= 60:
                upcoming_renewals.append({
                    "policy_name": name,
                    "policy_type": p_type,
                    "renewal_date": renewal_date.isoformat(),
                    "days_remaining": days_left,
                    "premium_due": _round2(prem),
                })

    # Human Life Value (HLV) recommended term cover: 12x annual income (scaled if dependents > 0) + liabilities - liquid
    if dependents_count > 0 or total_liabilities > Decimal("0"):
        mult = min(Decimal("15"), max(Decimal("10"), Decimal(years_to_retire) * Decimal("0.6")))
        income_replacement = annual_income * mult
        recommended_life = max(Decimal("0"), income_replacement + total_liabilities - existing_liquid_assets)
    else:
        recommended_life = total_liabilities

    # Recommended health cover: ₹10L baseline + ₹5L per dependent (capped reasonably)
    recommended_health = Decimal("1000000") + (Decimal(min(4, dependents_count)) * Decimal("500000"))

    life_gap = max(Decimal("0"), recommended_life - life_cover_total)
    health_gap = max(Decimal("0"), recommended_health - health_cover_total)

    return {
        "currency": currency,
        "policies_count": len(policies),
        "total_life_coverage": _round2(life_cover_total),
        "recommended_life_coverage": _round2(recommended_life),
        "life_coverage_gap": _round2(life_gap),
        "life_adequate": life_gap <= Decimal("0"),
        "total_health_coverage": _round2(health_cover_total),
        "recommended_health_coverage": _round2(recommended_health),
        "health_coverage_gap": _round2(health_gap),
        "health_adequate": health_gap <= Decimal("0"),
        "total_annual_premium": _round2(total_annual_premium),
        "upcoming_renewals_60d": sorted(upcoming_renewals, key=lambda r: r["days_remaining"]),
        "policies_missing_nominee": missing_nominees,
    }


def analyze_retirement(inputs: Dict[str, Any]) -> Dict[str, Any]:
    currency = validate_currency_code(inputs.get("currency") or DEFAULT_CURRENCY)
    current_age = max(18, min(90, int(inputs.get("current_age", 30))))
    retirement_age = max(current_age, min(95, int(inputs.get("retirement_age", 60))))
    life_expectancy = max(retirement_age + 1, min(105, int(inputs.get("life_expectancy", 85))))

    current_epf = _d0(inputs.get("epf_balance", 0))
    current_ppf = _d0(inputs.get("ppf_balance", 0))
    current_nps = _d0(inputs.get("nps_balance", 0))
    current_other_ret = _d0(inputs.get("other_retirement_corpus", 0))

    monthly_epf_contrib = _d0(inputs.get("monthly_epf_contribution", 0))
    monthly_ppf_contrib = _d0(inputs.get("monthly_ppf_contribution", 0))
    monthly_nps_contrib = _d0(inputs.get("monthly_nps_contribution", 0))
    monthly_other_contrib = _d0(inputs.get("monthly_other_contribution", 0))

    epf_rate = to_decimal(inputs.get("epf_rate_pct", 8.25))
    ppf_rate = to_decimal(inputs.get("ppf_rate_pct", 7.10))
    nps_rate = to_decimal(inputs.get("nps_rate_pct", 10.0))
    other_rate = to_decimal(inputs.get("other_rate_pct", 11.0))

    inflation_pct = max(Decimal("0"), min(Decimal("15"), to_decimal(inputs.get("inflation_pct", 6.0))))
    post_ret_return_pct = to_decimal(inputs.get("post_retirement_return_pct", 7.5))
    monthly_expense_today = _d0(inputs.get("expected_monthly_retirement_expense", 60000))

    yrs_to_ret = retirement_age - current_age
    ret_months = yrs_to_ret * 12

    def _fv(p: Decimal, m_sip: Decimal, ann_pct: Decimal, months: int) -> Decimal:
        r_m = (ann_pct / Decimal("100")) / Decimal("12")
        one_plus_r = Decimal("1") + r_m
        bal = p
        for _ in range(months):
            bal = bal * one_plus_r + m_sip
        return bal

    proj_epf = _fv(current_epf, monthly_epf_contrib, epf_rate, ret_months)
    proj_ppf = _fv(current_ppf, monthly_ppf_contrib, ppf_rate, ret_months)
    proj_nps = _fv(current_nps, monthly_nps_contrib, nps_rate, ret_months)
    proj_other = _fv(current_other_ret, monthly_other_contrib, other_rate, ret_months)
    total_corpus_at_ret = proj_epf + proj_ppf + proj_nps + proj_other

    infl_rate = inflation_pct / Decimal("100")
    infl_factor = (Decimal("1") + infl_rate) ** yrs_to_ret
    monthly_exp_at_ret = monthly_expense_today * infl_factor
    years_in_retirement = life_expectancy - retirement_age

    # Present value of inflation-adjusted retirement withdrawals (real rate)
    post_ret_rate = post_ret_return_pct / Decimal("100")
    real_rate = ((Decimal("1") + post_ret_rate) / (Decimal("1") + infl_rate)) - Decimal("1")
    annual_exp_start = monthly_exp_at_ret * Decimal("12")
    if abs(real_rate) < Decimal("0.000001"):
        required_corpus = annual_exp_start * Decimal(years_in_retirement)
    else:
        required_corpus = annual_exp_start * ((Decimal("1") - ((Decimal("1") + real_rate) ** (-years_in_retirement))) / real_rate)

    # Year-by-year post-retirement withdrawal simulation
    bal = total_corpus_at_ret
    annual_withdrawal = annual_exp_start
    depletion_age: Optional[int] = None
    drawdown_schedule: List[Dict[str, Any]] = []
    one_plus_post = Decimal("1") + post_ret_rate
    one_plus_infl = Decimal("1") + infl_rate
    for yr_idx in range(1, years_in_retirement + 1):
        age_now = retirement_age + yr_idx
        start_bal = bal
        bal = max(Decimal("0"), (bal - annual_withdrawal) * one_plus_post)
        if bal <= Decimal("0") and depletion_age is None:
            depletion_age = age_now
        drawdown_schedule.append({
            "age": age_now,
            "starting_corpus": _round2(start_bal),
            "annual_withdrawal": _round2(annual_withdrawal),
            "ending_corpus": _round2(bal),
        })
        annual_withdrawal *= one_plus_infl

    shortfall = max(Decimal("0"), required_corpus - total_corpus_at_ret)
    # Additional monthly SIP needed at 10% blended return to close shortfall
    additional_monthly_sip = Decimal("0")
    if shortfall > Decimal("0") and ret_months > 0:
        r_m = Decimal("0.10") / Decimal("12")
        fv_factor = (((Decimal("1") + r_m) ** ret_months) - Decimal("1")) / r_m
        additional_monthly_sip = shortfall / fv_factor if fv_factor > Decimal("0") else shortfall / Decimal(ret_months)

    return {
        "currency": currency,
        "years_to_retirement": yrs_to_ret,
        "years_in_retirement": years_in_retirement,
        "projected_corpus_breakdown": {
            "epf": _round2(proj_epf),
            "ppf": _round2(proj_ppf),
            "nps": _round2(proj_nps),
            "other": _round2(proj_other),
        },
        "projected_total_corpus_at_retirement": _round2(total_corpus_at_ret),
        "projected_total_corpus_real_today": _round2(total_corpus_at_ret / infl_factor) if infl_factor > Decimal("0") else _round2(total_corpus_at_ret),
        "monthly_expense_at_retirement": _round2(monthly_exp_at_ret),
        "required_corpus": _round2(required_corpus),
        "shortfall": _round2(shortfall),
        "surplus": _round2(max(Decimal("0"), total_corpus_at_ret - required_corpus)),
        "on_track": shortfall <= Decimal("0"),
        "additional_monthly_sip_needed": _round2(additional_monthly_sip),
        "corpus_depletion_age": depletion_age,
        "drawdown_schedule": drawdown_schedule,
    }


class WealthModulesEngine(BaseCalculator):
    """Unified calculator for Real Estate, Insurance Adequacy, and Retirement Planning."""

    CALCULATION_TYPE = "WEALTH_MODULES"
    ENGINE_VERSION = "1.0.0"
    FORMULA_VERSION = "1.0.0"

    def calculate(self, inputs: Dict[str, Any], context: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        module = str(inputs.get("module") or "retirement").strip().lower()
        if module == "real_estate":
            return analyze_real_estate(inputs)
        if module == "insurance":
            return analyze_insurance(inputs)
        return analyze_retirement(inputs)
