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
from ..core.validators import parse_iso_date, validate_currency_code


def _round2(val: float) -> float:
    return float(quantize_currency(to_decimal(val)))


def analyze_real_estate(inputs: Dict[str, Any]) -> Dict[str, Any]:
    currency = validate_currency_code(inputs.get("currency") or DEFAULT_CURRENCY)
    properties = inputs.get("properties") or []
    loans_already_in_accounts = bool(inputs.get("loans_already_counted_in_accounts", False))

    items: List[Dict[str, Any]] = []
    total_purchase_cost = 0.0
    total_valuation = 0.0
    total_outstanding_loan = 0.0
    total_annual_rent = 0.0
    total_annual_maintenance = 0.0

    for idx, p in enumerate(properties):
        if not isinstance(p, dict):
            continue
        name = str(p.get("name") or p.get("property_name") or f"Property {idx + 1}")
        purchase_cost = float(max(Decimal("0"), to_decimal(p.get("purchase_cost", 0))))
        valuation = float(max(Decimal("0"), to_decimal(p.get("current_valuation", purchase_cost))))
        loan_bal = float(max(Decimal("0"), to_decimal(p.get("outstanding_loan", 0))))
        monthly_rent = float(max(Decimal("0"), to_decimal(p.get("monthly_rental_income", 0))))
        monthly_maint = float(max(Decimal("0"), to_decimal(p.get("monthly_maintenance_expense", 0))))
        annual_tax = float(max(Decimal("0"), to_decimal(p.get("annual_property_tax", 0))))
        years_held = max(0.0, float(to_decimal(p.get("years_held", 0))))

        annual_rent = monthly_rent * 12.0
        annual_maint = monthly_maint * 12.0 + annual_tax
        net_annual_rent = annual_rent - annual_maint
        gross_yield = (annual_rent / valuation * 100.0) if valuation > 0 else 0.0
        net_yield = (net_annual_rent / valuation * 100.0) if valuation > 0 else 0.0
        equity = valuation - loan_bal

        appreciation_cagr = None
        if purchase_cost > 0 and valuation > 0 and years_held >= 0.5:
            appreciation_cagr = round(((valuation / purchase_cost) ** (1.0 / years_held) - 1.0) * 100.0, 2)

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
            "gross_rental_yield_pct": round(gross_yield, 2),
            "net_rental_yield_pct": round(net_yield, 2),
            "appreciation_cagr_pct": appreciation_cagr,
        })

    net_equity = total_valuation - total_outstanding_loan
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
        "portfolio_net_rental_yield_pct": round(((total_annual_rent - total_annual_maintenance) / total_valuation) * 100.0, 2) if total_valuation > 0 else 0.0,
        "properties": items,
    }


def analyze_insurance(inputs: Dict[str, Any]) -> Dict[str, Any]:
    currency = validate_currency_code(inputs.get("currency") or DEFAULT_CURRENCY)
    as_of = parse_iso_date(inputs.get("as_of_date")) or date.today()
    policies = inputs.get("policies") or []

    annual_income = float(max(Decimal("0"), to_decimal(inputs.get("annual_income", 0))))
    total_liabilities = float(max(Decimal("0"), to_decimal(inputs.get("total_liabilities", 0))))
    years_to_retire = max(1, min(45, int(inputs.get("years_to_retirement", 20))))
    dependents_count = max(0, int(inputs.get("dependents_count", 1)))
    existing_liquid_assets = float(max(Decimal("0"), to_decimal(inputs.get("existing_liquid_assets", 0))))

    life_cover_total = 0.0
    health_cover_total = 0.0
    total_annual_premium = 0.0
    upcoming_renewals: List[Dict[str, Any]] = []
    missing_nominees: List[str] = []

    for idx, pol in enumerate(policies):
        if not isinstance(pol, dict):
            continue
        name = str(pol.get("policy_name") or pol.get("provider") or f"Policy {idx + 1}")
        p_type = str(pol.get("policy_type") or "LIFE").upper()
        cover = float(max(Decimal("0"), to_decimal(pol.get("coverage_amount", pol.get("sum_assured", 0)))))
        prem = float(max(Decimal("0"), to_decimal(pol.get("annual_premium", pol.get("premium_amount", 0)))))
        freq = str(pol.get("premium_frequency") or "ANNUAL").upper()
        if freq == "MONTHLY":
            prem_annual = prem * 12.0
        elif freq == "QUARTERLY":
            prem_annual = prem * 4.0
        elif freq == "HALF_YEARLY":
            prem_annual = prem * 2.0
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
    if dependents_count > 0 or total_liabilities > 0:
        income_replacement = annual_income * min(15.0, max(10.0, years_to_retire * 0.6))
        recommended_life = max(0.0, income_replacement + total_liabilities - existing_liquid_assets)
    else:
        recommended_life = total_liabilities

    # Recommended health cover: ₹10L baseline + ₹5L per dependent (capped reasonably)
    recommended_health = 1_000_000.0 + (min(4, dependents_count) * 500_000.0)

    life_gap = max(0.0, recommended_life - life_cover_total)
    health_gap = max(0.0, recommended_health - health_cover_total)

    return {
        "currency": currency,
        "policies_count": len(policies),
        "total_life_coverage": _round2(life_cover_total),
        "recommended_life_coverage": _round2(recommended_life),
        "life_coverage_gap": _round2(life_gap),
        "life_adequate": life_gap <= 0.0,
        "total_health_coverage": _round2(health_cover_total),
        "recommended_health_coverage": _round2(recommended_health),
        "health_coverage_gap": _round2(health_gap),
        "health_adequate": health_gap <= 0.0,
        "total_annual_premium": _round2(total_annual_premium),
        "upcoming_renewals_60d": sorted(upcoming_renewals, key=lambda r: r["days_remaining"]),
        "policies_missing_nominee": missing_nominees,
    }


def analyze_retirement(inputs: Dict[str, Any]) -> Dict[str, Any]:
    currency = validate_currency_code(inputs.get("currency") or DEFAULT_CURRENCY)
    current_age = max(18, min(90, int(inputs.get("current_age", 30))))
    retirement_age = max(current_age, min(95, int(inputs.get("retirement_age", 60))))
    life_expectancy = max(retirement_age + 1, min(105, int(inputs.get("life_expectancy", 85))))

    current_epf = float(max(Decimal("0"), to_decimal(inputs.get("epf_balance", 0))))
    current_ppf = float(max(Decimal("0"), to_decimal(inputs.get("ppf_balance", 0))))
    current_nps = float(max(Decimal("0"), to_decimal(inputs.get("nps_balance", 0))))
    current_other_ret = float(max(Decimal("0"), to_decimal(inputs.get("other_retirement_corpus", 0))))

    monthly_epf_contrib = float(max(Decimal("0"), to_decimal(inputs.get("monthly_epf_contribution", 0))))
    monthly_ppf_contrib = float(max(Decimal("0"), to_decimal(inputs.get("monthly_ppf_contribution", 0))))
    monthly_nps_contrib = float(max(Decimal("0"), to_decimal(inputs.get("monthly_nps_contribution", 0))))
    monthly_other_contrib = float(max(Decimal("0"), to_decimal(inputs.get("monthly_other_contribution", 0))))

    epf_rate = float(to_decimal(inputs.get("epf_rate_pct", 8.25)))
    ppf_rate = float(to_decimal(inputs.get("ppf_rate_pct", 7.10)))
    nps_rate = float(to_decimal(inputs.get("nps_rate_pct", 10.0)))
    other_rate = float(to_decimal(inputs.get("other_rate_pct", 11.0)))

    inflation_pct = max(0.0, min(15.0, float(to_decimal(inputs.get("inflation_pct", 6.0)))))
    post_ret_return_pct = float(to_decimal(inputs.get("post_retirement_return_pct", 7.5)))
    monthly_expense_today = float(max(Decimal("0"), to_decimal(inputs.get("expected_monthly_retirement_expense", 60000))))

    yrs_to_ret = retirement_age - current_age
    ret_months = yrs_to_ret * 12

    def _fv(p: float, m_sip: float, ann_pct: float, months: int) -> float:
        r_m = (ann_pct / 100.0) / 12.0
        bal = p
        for _ in range(months):
            bal = bal * (1.0 + r_m) + m_sip
        return bal

    proj_epf = _fv(current_epf, monthly_epf_contrib, epf_rate, ret_months)
    proj_ppf = _fv(current_ppf, monthly_ppf_contrib, ppf_rate, ret_months)
    proj_nps = _fv(current_nps, monthly_nps_contrib, nps_rate, ret_months)
    proj_other = _fv(current_other_ret, monthly_other_contrib, other_rate, ret_months)
    total_corpus_at_ret = proj_epf + proj_ppf + proj_nps + proj_other

    infl_factor = (1.0 + inflation_pct / 100.0) ** yrs_to_ret
    monthly_exp_at_ret = monthly_expense_today * infl_factor
    years_in_retirement = life_expectancy - retirement_age

    # Present value of inflation-adjusted retirement withdrawals (real rate)
    real_rate = ((1.0 + post_ret_return_pct / 100.0) / (1.0 + inflation_pct / 100.0)) - 1.0
    annual_exp_start = monthly_exp_at_ret * 12.0
    if abs(real_rate) < 1e-6:
        required_corpus = annual_exp_start * years_in_retirement
    else:
        required_corpus = annual_exp_start * ((1.0 - ((1.0 + real_rate) ** (-years_in_retirement))) / real_rate)

    # Year-by-year post-retirement withdrawal simulation
    bal = total_corpus_at_ret
    annual_withdrawal = annual_exp_start
    depletion_age: Optional[int] = None
    drawdown_schedule: List[Dict[str, Any]] = []
    for yr_idx in range(1, years_in_retirement + 1):
        age_now = retirement_age + yr_idx
        start_bal = bal
        bal = max(0.0, (bal - annual_withdrawal) * (1.0 + post_ret_return_pct / 100.0))
        if bal <= 0.0 and depletion_age is None:
            depletion_age = age_now
        drawdown_schedule.append({
            "age": age_now,
            "starting_corpus": _round2(start_bal),
            "annual_withdrawal": _round2(annual_withdrawal),
            "ending_corpus": _round2(bal),
        })
        annual_withdrawal *= (1.0 + inflation_pct / 100.0)

    shortfall = max(0.0, required_corpus - total_corpus_at_ret)
    # Additional monthly SIP needed at 10% blended return to close shortfall
    additional_monthly_sip = 0.0
    if shortfall > 0 and ret_months > 0:
        r_m = 0.10 / 12.0
        fv_factor = (((1.0 + r_m) ** ret_months) - 1.0) / r_m
        additional_monthly_sip = shortfall / fv_factor if fv_factor > 0 else shortfall / ret_months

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
        "projected_total_corpus_real_today": _round2(total_corpus_at_ret / infl_factor) if infl_factor > 0 else _round2(total_corpus_at_ret),
        "monthly_expense_at_retirement": _round2(monthly_exp_at_ret),
        "required_corpus": _round2(required_corpus),
        "shortfall": _round2(shortfall),
        "surplus": _round2(max(0.0, total_corpus_at_ret - required_corpus)),
        "on_track": shortfall <= 0.0,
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
