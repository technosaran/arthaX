"""
Financial Calculation Engine - Wealth Forecasting & Scenario Simulator
Provides deterministic:
1. 30 / 60 / 90-day cash flow forecasting (separating ACTUAL, ESTIMATED, and PREDICTED values)
2. Multi-horizon wealth forecasting (nominal + inflation-adjusted across best/base/adverse cases)
3. Retirement corpus & safe-withdrawal sustainability estimation
4. Non-mutating Financial Scenario Simulator (salary change, job loss, major expense,
   additional investment, loan prepayment, market correction, monthly savings delta)
"""

import math
import random
from decimal import Decimal, ROUND_HALF_UP
from typing import Any, Dict, List, Optional

try:
    import numpy as np
    _NUMPY_AVAILABLE = True
except ImportError:
    _NUMPY_AVAILABLE = False

from ..core.base_calculator import BaseCalculator
from ..core.precision import (
    DEFAULT_CURRENCY,
    to_decimal,
)
from ..core.validators import validate_currency_code

_ZERO = Decimal("0.00")
_PAISE = Decimal("0.01")
_HUNDRED = Decimal("100")
_TWELVE = Decimal("12")


def _q2(val: Any) -> Decimal:
    """Quantizes any Decimal/numeric value to exact 2-decimal paise using ROUND_HALF_UP."""
    return to_decimal(val).quantize(_PAISE, rounding=ROUND_HALF_UP)


def _d0(val: Any) -> Decimal:
    """Converts input to non-negative Decimal quantized to currency precision."""
    dec = _q2(val)
    return dec if dec > _ZERO else _ZERO


def _round2(val: Any) -> float:
    return float(_q2(val))


def _future_value_lump_and_sip(
    principal: Any,
    monthly_sip: Any,
    annual_return_pct: Any,
    months: int,
    step_up_annual_pct: Any = 0,
) -> Decimal:
    bal = max(_ZERO, to_decimal(principal))
    r_m = (to_decimal(annual_return_pct) / _HUNDRED) / _TWELVE
    one_plus_rm = Decimal("1") + r_m
    sip = max(_ZERO, to_decimal(monthly_sip))
    step_up = to_decimal(step_up_annual_pct)
    step_mult = Decimal("1") + (step_up / _HUNDRED)
    for m in range(1, months + 1):
        if m > 1 and (m - 1) % 12 == 0 and step_up != _ZERO:
            sip = max(_ZERO, sip * step_mult)
        bal = bal * one_plus_rm + sip
    return bal


def _compute_monthly_emi_dec(principal: Decimal, annual_rate_pct: Decimal, tenure_months: int) -> Decimal:
    if principal <= _ZERO or tenure_months <= 0:
        return _ZERO
    r = (annual_rate_pct / _HUNDRED) / _TWELVE
    if r <= Decimal("0"):
        return _q2(principal / Decimal(tenure_months))
    factor = (Decimal("1") + r) ** tenure_months
    return _q2((principal * r * factor) / (factor - Decimal("1")))


def _compute_monthly_emi(principal: float, annual_rate_pct: float, tenure_months: int) -> float:
    return float(_compute_monthly_emi_dec(_d0(principal), to_decimal(annual_rate_pct), tenure_months))


def _remaining_tenure_after_prepayment(
    principal: Any,
    annual_rate_pct: Any,
    monthly_emi: Any,
    prepayment: Any,
    orig_tenure_months: int,
) -> Dict[str, Any]:
    """Calculates remaining loan tenure and interest saved after prepayment purely in Decimal."""
    p_dec = _d0(principal)
    rate_dec = max(_ZERO, to_decimal(annual_rate_pct))
    emi_dec = _d0(monthly_emi)
    prep_dec = _d0(prepayment)

    new_principal = max(_ZERO, p_dec - prep_dec)
    if new_principal <= _ZERO:
        orig_total_paid = emi_dec * Decimal(orig_tenure_months)
        return {
            "new_principal": 0.0,
            "new_tenure_months": 0,
            "months_saved": orig_tenure_months,
            "interest_saved": _round2(max(_ZERO, orig_total_paid - p_dec)),
        }
    r = (rate_dec / _HUNDRED) / _TWELVE
    if r <= _ZERO:
        if emi_dec > _ZERO:
            q_rem = (new_principal / emi_dec).to_integral_value(rounding=ROUND_HALF_UP)
            new_months = int(q_rem) + (1 if Decimal(int(q_rem)) * emi_dec < new_principal else 0)
        else:
            new_months = orig_tenure_months
        return {
            "new_principal": _round2(new_principal),
            "new_tenure_months": new_months,
            "months_saved": max(0, orig_tenure_months - new_months),
            "interest_saved": 0.0,
        }
    bal = new_principal
    months = 0
    total_paid_new = _ZERO
    paisa = Decimal("0.01")
    while bal > paisa and months < 600:
        interest = bal * r
        if emi_dec <= interest:
            months = orig_tenure_months
            break
        payment = min(emi_dec, bal + interest)
        bal = bal + interest - payment
        total_paid_new += payment
        months += 1
    orig_total_interest = max(_ZERO, (emi_dec * Decimal(orig_tenure_months)) - p_dec)
    new_total_interest = max(_ZERO, total_paid_new - new_principal)
    return {
        "new_principal": _round2(new_principal),
        "new_tenure_months": months,
        "months_saved": max(0, orig_tenure_months - months),
        "interest_saved": _round2(max(_ZERO, orig_total_interest - new_total_interest)),
    }


def forecast_cashflow_30_60_90(inputs: Dict[str, Any]) -> Dict[str, Any]:
    """
    Deterministic 30 / 60 / 90-day cash flow forecast explicitly separating:
    - ACTUAL: current liquid balance
    - ESTIMATED: scheduled recurring income, recurring expenses, EMIs, upcoming bills, SIPs
    - PREDICTED: variable discretionary daily/monthly burn
    """
    currency = validate_currency_code(inputs.get("currency") or DEFAULT_CURRENCY)
    starting_cash = _q2(inputs.get("liquid_cash", 0))
    monthly_expected_income = _d0(inputs.get("expected_monthly_income", 0))
    monthly_recurring_expenses = _d0(inputs.get("recurring_monthly_expenses", 0))
    monthly_emi = _d0(inputs.get("monthly_emi_obligations", 0))
    monthly_sip = _d0(inputs.get("monthly_sip_obligations", 0))
    upcoming_bills_30d = _d0(inputs.get("upcoming_bills_30d", 0))
    predicted_variable_monthly_spend = _d0(inputs.get("predicted_variable_monthly_spend", 0))

    scheduled_items = inputs.get("scheduled_obligations") or []
    itemized_30 = _ZERO
    itemized_60 = _ZERO
    itemized_90 = _ZERO
    if isinstance(scheduled_items, list):
        for item in scheduled_items:
            if not isinstance(item, dict):
                continue
            days_due = int(item.get("days_until_due", 30))
            amt = _d0(item.get("amount", 0))
            if 0 <= days_due <= 30:
                itemized_30 += amt
            if 0 <= days_due <= 60:
                itemized_60 += amt
            if 0 <= days_due <= 90:
                itemized_90 += amt

    horizons: List[Dict[str, Any]] = []
    shortfall_warnings: List[str] = []

    for days, mult_dec in ((30, Decimal("1")), (60, Decimal("2")), (90, Decimal("3"))):
        est_income = _q2(monthly_expected_income * mult_dec)
        est_recurring = _q2(monthly_recurring_expenses * mult_dec)
        est_emi = _q2(monthly_emi * mult_dec)
        est_sip = _q2(monthly_sip * mult_dec)
        itemized_extra = itemized_30 if days == 30 else (itemized_60 if days == 60 else itemized_90)
        est_bills = max(upcoming_bills_30d, itemized_extra)
        pred_variable = _q2(predicted_variable_monthly_spend * mult_dec)

        total_outflow = est_recurring + est_emi + est_sip + est_bills + pred_variable
        net_change = est_income - total_outflow
        projected_balance = starting_cash + net_change

        if projected_balance < _ZERO:
            shortfall_warnings.append(
                f"{days}-day projected cash balance turns negative ({float(projected_balance):,.2f} {currency})."
            )
        elif starting_cash > _ZERO and projected_balance < _q2(starting_cash * Decimal("0.25")):
            shortfall_warnings.append(
                f"{days}-day projected cash drops below 25% of current liquid reserves."
            )

        horizons.append({
            "horizon_days": days,
            "starting_liquid_balance": float(starting_cash),
            "expected_income": float(est_income),
            "recurring_expenses": float(est_recurring),
            "emi_obligations": float(est_emi),
            "sip_obligations": float(est_sip),
            "upcoming_bills": float(est_bills),
            "predicted_variable_spend": float(pred_variable),
            "total_projected_outflows": float(total_outflow),
            "projected_net_cashflow": float(net_change),
            "projected_cash_balance": float(projected_balance),
            "status": "DEFICIT" if projected_balance < _ZERO else ("TIGHT" if projected_balance < est_emi + est_bills else "HEALTHY"),
        })

    return {
        "currency": currency,
        "starting_liquid_balance": float(starting_cash),
        "data_classification": {
            "starting_liquid_balance": "ACTUAL",
            "expected_income": "ESTIMATED",
            "recurring_expenses": "ESTIMATED",
            "emi_obligations": "ESTIMATED",
            "sip_obligations": "ESTIMATED",
            "upcoming_bills": "ESTIMATED",
            "predicted_variable_spend": "PREDICTED",
            "projected_cash_balance": "PREDICTED",
        },
        "horizons": horizons,
        "shortfall_warnings": shortfall_warnings,
    }


def forecast_wealth_scenarios(inputs: Dict[str, Any]) -> Dict[str, Any]:
    """
    Deterministic multi-horizon wealth forecast across best_case, base_case, and adverse_case,
    including inflation-adjusted real wealth and retirement corpus estimation using Decimal arithmetic.
    """
    currency = validate_currency_code(inputs.get("currency") or DEFAULT_CURRENCY)
    current_net_worth = _q2(inputs.get("current_net_worth", 0))
    current_investments = _d0(inputs.get("current_investments", current_net_worth))
    monthly_investment = _d0(inputs.get("monthly_investment", 0))
    step_up_pct = to_decimal(inputs.get("annual_sip_step_up_pct", 5.0))
    horizon_years = max(1, min(50, int(inputs.get("horizon_years", 20))))
    inflation_pct = max(_ZERO, min(Decimal("20"), to_decimal(inputs.get("inflation_pct", 6.0))))

    base_return_pct = to_decimal(inputs.get("base_annual_return_pct", 11.0))
    best_return_pct = to_decimal(inputs.get("best_annual_return_pct", base_return_pct + Decimal("3")))
    adverse_return_pct = to_decimal(inputs.get("adverse_annual_return_pct", max(Decimal("2"), base_return_pct - Decimal("4"))))

    current_age = inputs.get("current_age")
    retirement_age = inputs.get("retirement_age")
    monthly_retirement_expense = inputs.get("expected_monthly_retirement_expense")
    safe_withdrawal_rate_pct = to_decimal(inputs.get("safe_withdrawal_rate_pct", 4.0))

    infl_base = Decimal("1") + (inflation_pct / _HUNDRED)
    non_inv_delta = current_net_worth - current_investments

    yearly_trajectory: List[Dict[str, Any]] = []
    for yr in range(1, horizon_years + 1):
        months = yr * 12
        infl_factor = infl_base ** yr

        base_nom = non_inv_delta + _future_value_lump_and_sip(current_investments, monthly_investment, base_return_pct, months, step_up_pct)
        best_nom = non_inv_delta + _future_value_lump_and_sip(current_investments, monthly_investment, best_return_pct, months, step_up_pct)
        adv_nom = non_inv_delta + _future_value_lump_and_sip(current_investments, monthly_investment, adverse_return_pct, months, step_up_pct)

        yearly_trajectory.append({
            "year": yr,
            "base_nominal": _round2(base_nom),
            "base_real_inflation_adjusted": _round2(base_nom / infl_factor),
            "best_nominal": _round2(best_nom),
            "best_real_inflation_adjusted": _round2(best_nom / infl_factor),
            "adverse_nominal": _round2(adv_nom),
            "adverse_real_inflation_adjusted": _round2(adv_nom / infl_factor),
        })

    final_point = yearly_trajectory[-1]

    # Explicit 1 / 3 / 5 / 10-year Net Worth Milestone Projections
    milestone_years = [1, 3, 5, 10]
    milestone_horizons: Dict[str, Any] = {}
    for m_yr in milestone_years:
        m_months = m_yr * 12
        m_infl = infl_base ** m_yr
        m_base = non_inv_delta + _future_value_lump_and_sip(current_investments, monthly_investment, base_return_pct, m_months, step_up_pct)
        m_best = non_inv_delta + _future_value_lump_and_sip(current_investments, monthly_investment, best_return_pct, m_months, step_up_pct)
        m_adv = non_inv_delta + _future_value_lump_and_sip(current_investments, monthly_investment, adverse_return_pct, m_months, step_up_pct)
        milestone_horizons[f"{m_yr}y"] = {
            "year": m_yr,
            "base_nominal": _round2(m_base),
            "base_real_inflation_adjusted": _round2(m_base / m_infl),
            "best_nominal": _round2(m_best),
            "adverse_nominal": _round2(m_adv),
        }

    # Stochastic Monte Carlo Fan Chart Bands (lognormal annual return shocks; clearly marked as assumption-driven)
    annual_vol_pct = max(Decimal("0"), min(Decimal("60"), to_decimal(inputs.get("annual_volatility_pct", 15.0))))
    num_sims = max(100, min(2000, int(inputs.get("num_simulations", 500))))
    raw_seed = inputs.get("random_seed")
    seed_val = int(raw_seed) if raw_seed is not None else 42
    mu_ann = float(base_return_pct) / 100.0
    sigma_ann = float(annual_vol_pct) / 100.0
    mu_m = (mu_ann - 0.5 * sigma_ann * sigma_ann) / 12.0
    sigma_m = sigma_ann / math.sqrt(12.0)

    total_months = horizon_years * 12
    step_f = float(step_up_pct) / 100.0
    base_sip_f = float(monthly_investment)
    inv_start_f = float(current_investments)
    non_inv_f = float(non_inv_delta)
    infl_rate_f = float(inflation_pct) / 100.0

    checkpoint_years = sorted({y for y in (1, 3, 5, 10, horizon_years) if 1 <= y <= horizon_years})
    mc_by_year: Dict[int, List[float]] = {y: [] for y in checkpoint_years}

    if _NUMPY_AVAILABLE:
        rng = np.random.default_rng(seed_val)
        z = rng.normal(0.0, 1.0, size=(num_sims, total_months))
        m_factors = np.exp(mu_m + sigma_m * z)
        balances = np.full(num_sims, inv_start_f, dtype=np.float64)
        for m in range(1, total_months + 1):
            yr_idx = (m - 1) // 12
            sip_m = max(0.0, base_sip_f * ((1.0 + step_f) ** yr_idx))
            balances = balances * m_factors[:, m - 1] + sip_m
            if m % 12 == 0 and (m // 12) in mc_by_year:
                mc_by_year[m // 12] = (balances + non_inv_f).tolist()
    else:
        py_rng = random.Random(seed_val)
        for _ in range(num_sims):
            bal_f = inv_start_f
            for m in range(1, total_months + 1):
                yr_idx = (m - 1) // 12
                sip_m = max(0.0, base_sip_f * ((1.0 + step_f) ** yr_idx))
                r_m = math.exp(mu_m + sigma_m * py_rng.gauss(0.0, 1.0))
                bal_f = bal_f * r_m + sip_m
                if m % 12 == 0 and (m // 12) in mc_by_year:
                    mc_by_year[m // 12].append(bal_f + non_inv_f)

    def _pct_sorted(arr_sorted: List[float], q: float) -> float:
        if not arr_sorted:
            return 0.0
        pos = q * (len(arr_sorted) - 1)
        lo = int(math.floor(pos))
        hi = int(math.ceil(pos))
        val = arr_sorted[lo] if lo == hi else arr_sorted[lo] * (1.0 - (pos - lo)) + arr_sorted[hi] * (pos - lo)
        return round(val, 2)

    monte_carlo_bands: List[Dict[str, Any]] = []
    for y in checkpoint_years:
        pts = sorted(mc_by_year[y])
        infl_f = (1.0 + infl_rate_f) ** y
        p50 = _pct_sorted(pts, 0.50)
        monte_carlo_bands.append({
            "year": y,
            "p10_nominal": _pct_sorted(pts, 0.10),
            "p25_nominal": _pct_sorted(pts, 0.25),
            "p50_median_nominal": p50,
            "p75_nominal": _pct_sorted(pts, 0.75),
            "p90_nominal": _pct_sorted(pts, 0.90),
            "p50_median_real": round(p50 / infl_f, 2),
        })

    retirement_estimate: Optional[Dict[str, Any]] = None
    if current_age is not None and retirement_age is not None:
        yrs_to_ret = max(0, int(retirement_age) - int(current_age))
        ret_months = yrs_to_ret * 12
        ret_infl = infl_base ** yrs_to_ret
        projected_ret_corpus = _future_value_lump_and_sip(
            current_investments, monthly_investment, base_return_pct, ret_months, step_up_pct
        )
        monthly_exp_today = _d0(monthly_retirement_expense or 0)
        inflated_monthly_exp = monthly_exp_today * ret_infl
        annual_ret_exp = inflated_monthly_exp * _TWELVE
        required_corpus = (annual_ret_exp / (safe_withdrawal_rate_pct / _HUNDRED)) if safe_withdrawal_rate_pct > _ZERO else annual_ret_exp * Decimal("25")
        shortfall = max(_ZERO, required_corpus - projected_ret_corpus)
        surplus = max(_ZERO, projected_ret_corpus - required_corpus)
        retirement_estimate = {
            "years_to_retirement": yrs_to_ret,
            "projected_corpus_nominal": _round2(projected_ret_corpus),
            "projected_corpus_real_today": _round2(projected_ret_corpus / ret_infl) if ret_infl > _ZERO else _round2(projected_ret_corpus),
            "inflated_monthly_expense_at_retirement": _round2(inflated_monthly_exp),
            "required_corpus_for_swr": _round2(required_corpus),
            "shortfall": _round2(shortfall),
            "surplus": _round2(surplus),
            "on_track": shortfall <= _ZERO,
            "safe_withdrawal_rate_pct": float(_q2(safe_withdrawal_rate_pct)),
        }

    return {
        "currency": currency,
        "assumptions": {
            "horizon_years": horizon_years,
            "inflation_pct": float(_q2(inflation_pct)),
            "step_up_annual_pct": float(_q2(step_up_pct)),
            "returns_pct": {
                "best_case": float(_q2(best_return_pct)),
                "base_case": float(_q2(base_return_pct)),
                "adverse_case": float(_q2(adverse_return_pct)),
            },
        },
        "summary": {
            "current_net_worth": _round2(current_net_worth),
            "base_case_end_nominal": final_point["base_nominal"],
            "base_case_end_real": final_point["base_real_inflation_adjusted"],
            "best_case_end_nominal": final_point["best_nominal"],
            "adverse_case_end_nominal": final_point["adverse_nominal"],
        },
        "milestone_horizons": milestone_horizons,
        "monte_carlo_bands": monte_carlo_bands,
        "assumptions_vs_historical": {
            "return_model": "ASSUMED_PARAMETRIC_LOGNORMAL",
            "expected_annual_return_pct": float(_q2(base_return_pct)),
            "assumed_annual_volatility_pct": float(_q2(annual_vol_pct)),
            "assumed_inflation_pct": float(_q2(inflation_pct)),
            "simulations": num_sims,
            "is_assumption_driven": True,
            "historical_backtest_used": False,
        },
        "trajectory": yearly_trajectory,
        "retirement_estimate": retirement_estimate,
        "data_classification": "PREDICTED_DETERMINISTIC",
    }


def _project_what_if_trajectory(
    liquid_start: Decimal,
    market_start: Decimal,
    total_months: int,
    job_loss_months: int,
    monthly_income: Decimal,
    base_monthly_expense: Decimal,
    planned_sip: Decimal,
    annual_return_pct: Decimal,
    added_loan_emi: Decimal = _ZERO,
    added_loan_tenure_months: int = 0,
    step_up_annual_pct: Decimal = _ZERO,
    existing_loan_emi_saved_after_month: int = 0,
    existing_loan_emi_amount: Decimal = _ZERO,
) -> Dict[str, Any]:
    """Deterministic month-by-month horizon projector in exact Decimal paise precision."""
    r_m = (annual_return_pct / _HUNDRED) / _TWELVE
    one_plus_r_m = Decimal("1") + r_m
    step_up_ratio = max(Decimal("0"), step_up_annual_pct) / _HUNDRED

    running_liquid = max(_ZERO, _q2(liquid_start))
    running_market = max(_ZERO, _q2(market_start))
    cumulative_deficit = _ZERO
    exhaustion_month: Optional[int] = None
    first_sip = _ZERO
    last_sip = _ZERO

    for m in range(1, total_months + 1):
        if m <= job_loss_months:
            running_market = _q2(running_market * one_plus_r_m)
            continue

        year_idx = (m - 1) // 12
        sip_target = max(_ZERO, _q2(planned_sip * ((Decimal("1") + step_up_ratio) ** year_idx)))
        ongoing_added_emi = (
            added_loan_emi if (added_loan_emi > _ZERO and m <= added_loan_tenure_months) else _ZERO
        )
        prepay_freed_cash = (
            existing_loan_emi_amount
            if (existing_loan_emi_saved_after_month > 0 and existing_loan_emi_amount > _ZERO and m > existing_loan_emi_saved_after_month)
            else _ZERO
        )
        m_expense = max(_ZERO, base_monthly_expense + ongoing_added_emi - prepay_freed_cash)
        m_disposable = monthly_income - m_expense

        if m_disposable < _ZERO:
            m_sip = _ZERO
            burn = abs(m_disposable)
            from_liq = min(running_liquid, burn)
            running_liquid = max(_ZERO, running_liquid - from_liq)
            rem = max(_ZERO, burn - from_liq)
            if rem > _ZERO:
                from_mkt = min(running_market, rem)
                running_market = max(_ZERO, running_market - from_mkt)
                rem = max(_ZERO, rem - from_mkt)
            if rem > _ZERO:
                cumulative_deficit += rem
            if exhaustion_month is None and running_liquid <= _ZERO:
                exhaustion_month = m
        else:
            m_sip = min(sip_target, m_disposable)
            m_uninvested = max(_ZERO, m_disposable - m_sip)
            running_liquid += m_uninvested

        if m == job_loss_months + 1:
            first_sip = m_sip
        last_sip = m_sip
        running_market = _q2((running_market + m_sip) * one_plus_r_m)

    return {
        "end_liquid": running_liquid,
        "end_market": running_market,
        "cumulative_deficit": cumulative_deficit,
        "exhaustion_month": exhaustion_month,
        "effective_monthly_sip": first_sip if total_months > job_loss_months else _ZERO,
        "final_monthly_sip": last_sip if total_months > job_loss_months else _ZERO,
    }


def simulate_what_if_scenario(inputs: Dict[str, Any]) -> Dict[str, Any]:
    """
    Non-mutating Financial Scenario Simulator using strict Decimal monetary arithmetic.
    Simulates salary change, job loss, major expense, additional SIP, loan prepayment,
    market correction, and monthly savings delta without mutating any stored records.
    """
    currency = validate_currency_code(inputs.get("currency") or DEFAULT_CURRENCY)
    liquid_cash = _d0(inputs.get("liquid_cash", 0))
    equity_and_mf_value = _d0(inputs.get("invested_market_assets", 0))
    other_assets_value = _d0(inputs.get("other_assets", 0))
    total_liabilities = _d0(inputs.get("total_liabilities", 0))

    monthly_income = _d0(inputs.get("monthly_income", 0))
    monthly_expense = _d0(inputs.get("monthly_expense", 0))
    monthly_sip = _d0(inputs.get("monthly_investment", 0))
    horizon_years = max(1, min(40, int(inputs.get("horizon_years", 10))))
    horizon_months = horizon_years * 12
    expected_return_pct = to_decimal(inputs.get("base_annual_return_pct", 11.0))
    step_up_annual_pct = max(Decimal("0"), min(Decimal("30"), to_decimal(inputs.get("step_up_annual_pct", 0.0))))

    salary_change_pct = to_decimal(inputs.get("salary_change_pct", 0.0))
    job_loss_months = max(0, min(36, int(inputs.get("job_loss_months", 0))))
    major_expense = _d0(inputs.get("major_expense", 0))
    additional_monthly_investment = _q2(inputs.get("additional_monthly_investment", 0))
    monthly_savings_delta = _q2(inputs.get("monthly_savings_delta", 0))
    market_shock_pct = max(Decimal("-95"), min(Decimal("200"), to_decimal(inputs.get("market_shock_pct", 0))))

    base_inflation_pct = max(Decimal("0"), min(Decimal("20"), to_decimal(inputs.get("inflation_pct", 6.0))))
    inflation_delta_pct = max(Decimal("-5"), min(Decimal("15"), to_decimal(inputs.get("inflation_delta_pct", 0.0))))
    interest_rate_delta_pct = max(Decimal("-5"), min(Decimal("10"), to_decimal(inputs.get("interest_rate_delta_pct", 0.0))))
    fx_usd_inr_shock_pct = max(Decimal("-50"), min(Decimal("100"), to_decimal(inputs.get("fx_usd_inr_shock_pct", 0.0))))
    real_estate_shock_pct = max(Decimal("-70"), min(Decimal("100"), to_decimal(inputs.get("real_estate_shock_pct", 0.0))))
    real_estate_assets = _d0(inputs.get("real_estate_assets", 0.0))
    fx_exposed_assets = _d0(inputs.get("fx_exposed_assets", 0.0))
    bond_exposure = _d0(inputs.get("bond_exposure", 0.0))
    fixed_income_duration_years = max(Decimal("0"), min(Decimal("30"), to_decimal(inputs.get("fixed_income_duration_years", 4.0))))

    loan_principal = _d0(inputs.get("loan_principal", 0))
    loan_rate_pct = max(Decimal("0"), to_decimal(inputs.get("loan_interest_rate_pct", 9.0)))
    loan_tenure_months = max(0, int(inputs.get("loan_remaining_months", 0)))
    loan_prepayment = _d0(inputs.get("loan_prepayment_amount", 0))

    purchased_asset_initial = _d0(inputs.get("purchased_asset_initial_value", 0.0))
    purchased_asset_annual_change_pct = max(Decimal("-90"), min(Decimal("50"), to_decimal(inputs.get("purchased_asset_annual_change_pct", 0.0))))
    purchase_txn_costs = _d0(inputs.get("purchase_transaction_costs", 0.0))
    added_loan_principal = _d0(inputs.get("added_loan_principal", 0.0))
    added_loan_rate_pct = max(Decimal("0"), to_decimal(inputs.get("added_loan_rate_pct", 9.5)))
    added_loan_tenure_months = max(0, min(480, int(inputs.get("added_loan_tenure_months", 0))))

    baseline_net_worth = (liquid_cash + equity_and_mf_value + other_assets_value) - total_liabilities
    baseline_surplus = monthly_income - monthly_expense
    baseline_runway_months = float(liquid_cash / monthly_expense) if monthly_expense > _ZERO else None
    baseline_traj = _project_what_if_trajectory(
        liquid_cash,
        equity_and_mf_value,
        horizon_months,
        0,
        monthly_income,
        monthly_expense,
        monthly_sip,
        expected_return_pct,
        _ZERO,
        0,
        step_up_annual_pct,
    )
    baseline_horizon_nw = (
        baseline_traj["end_liquid"] + other_assets_value + baseline_traj["end_market"]
        - (total_liabilities + baseline_traj["cumulative_deficit"])
    )
    baseline_infl_factor = (Decimal("1") + base_inflation_pct / _HUNDRED) ** horizon_years
    baseline_real_horizon_nw = _q2(baseline_horizon_nw / baseline_infl_factor)

    monthly_emi_delta = _ZERO
    if loan_principal > _ZERO and loan_tenure_months > 0 and interest_rate_delta_pct != Decimal("0"):
        remaining_principal = max(_ZERO, loan_principal - loan_prepayment)
        base_emi_rem = _compute_monthly_emi_dec(remaining_principal, loan_rate_pct, loan_tenure_months)
        stressed_emi_rem = _compute_monthly_emi_dec(
            remaining_principal, max(Decimal("0"), loan_rate_pct + interest_rate_delta_pct), loan_tenure_months
        )
        monthly_emi_delta = stressed_emi_rem - base_emi_rem

    added_loan_emi = (
        _compute_monthly_emi_dec(
            added_loan_principal,
            max(Decimal("0"), added_loan_rate_pct + interest_rate_delta_pct),
            added_loan_tenure_months,
        )
        if added_loan_principal > _ZERO and added_loan_tenure_months > 0
        else _ZERO
    )

    real_estate_delta = _q2(real_estate_assets * (real_estate_shock_pct / _HUNDRED))
    fx_delta = _q2(fx_exposed_assets * (fx_usd_inr_shock_pct / _HUNDRED))
    bond_rate_delta = max(-bond_exposure, _q2(-bond_exposure * fixed_income_duration_years * (interest_rate_delta_pct / _HUNDRED)))

    sim_income = max(_ZERO, _q2(monthly_income * (Decimal("1") + salary_change_pct / _HUNDRED)))
    base_sim_expense_excl_added_loan = max(_ZERO, monthly_expense - monthly_savings_delta + monthly_emi_delta)
    sim_expense = max(_ZERO, base_sim_expense_excl_added_loan + added_loan_emi)
    sim_market_assets = max(_ZERO, _q2(equity_and_mf_value * (Decimal("1") + market_shock_pct / _HUNDRED)))
    sim_other_assets = max(_ZERO, other_assets_value + real_estate_delta + fx_delta + bond_rate_delta)

    cash_drain = major_expense + purchase_txn_costs + (Decimal(job_loss_months) * sim_expense) + loan_prepayment
    sim_liquid_cash = liquid_cash - cash_drain
    emergency_deficit = abs(min(_ZERO, sim_liquid_cash))
    effective_liquid_after = max(_ZERO, sim_liquid_cash)

    uncovered_deficit = _ZERO
    if emergency_deficit > _ZERO:
        liquidated_from_investments = min(sim_market_assets, emergency_deficit)
        sim_market_assets = max(_ZERO, sim_market_assets - liquidated_from_investments)
        uncovered_deficit = max(_ZERO, emergency_deficit - liquidated_from_investments)

    sim_liabilities = max(_ZERO, total_liabilities - min(total_liabilities, loan_prepayment))
    prepayment_impact = None
    existing_loan_emi = _ZERO
    existing_loan_new_tenure = 0
    if loan_principal > _ZERO and loan_tenure_months > 0 and loan_prepayment > _ZERO:
        existing_loan_emi = _compute_monthly_emi_dec(loan_principal, loan_rate_pct, loan_tenure_months)
        prepayment_impact = _remaining_tenure_after_prepayment(
            loan_principal, loan_rate_pct, existing_loan_emi, loan_prepayment, loan_tenure_months
        )
        existing_loan_new_tenure = int(prepayment_impact.get("new_tenure_months", loan_tenure_months))

    planned_sip = max(_ZERO, monthly_sip + additional_monthly_investment)
    sim_traj = _project_what_if_trajectory(
        effective_liquid_after,
        sim_market_assets,
        horizon_months,
        job_loss_months,
        sim_income,
        base_sim_expense_excl_added_loan,
        planned_sip,
        expected_return_pct,
        added_loan_emi,
        added_loan_tenure_months,
        step_up_annual_pct,
        existing_loan_new_tenure,
        existing_loan_emi,
    )

    purchased_asset_horizon = max(
        _ZERO,
        _q2(purchased_asset_initial * ((Decimal("1") + purchased_asset_annual_change_pct / _HUNDRED) ** horizon_years)),
    )
    remaining_added_loan_horizon = _ZERO
    if added_loan_principal > _ZERO and added_loan_tenure_months > 0:
        elapsed_m = min(horizon_months, added_loan_tenure_months)
        if elapsed_m < added_loan_tenure_months:
            eff_r_annual = max(Decimal("0"), added_loan_rate_pct + interest_rate_delta_pct)
            r_m = (eff_r_annual / _HUNDRED) / _TWELVE
            if r_m <= Decimal("0"):
                remaining_added_loan_horizon = _q2(added_loan_principal * (Decimal(1) - Decimal(elapsed_m) / Decimal(added_loan_tenure_months)))
            else:
                f_n = (Decimal("1") + r_m) ** added_loan_tenure_months
                f_e = (Decimal("1") + r_m) ** elapsed_m
                remaining_added_loan_horizon = max(_ZERO, _q2(added_loan_principal * (f_n - f_e) / (f_n - Decimal("1"))))

    sim_immediate_nw = (effective_liquid_after + sim_market_assets + sim_other_assets + purchased_asset_initial) - (
        sim_liabilities + added_loan_principal + uncovered_deficit
    )
    total_horizon_deficit = uncovered_deficit + sim_traj["cumulative_deficit"]
    sim_horizon_nw = (
        sim_traj["end_liquid"] + sim_other_assets + sim_traj["end_market"] + purchased_asset_horizon
    ) - (sim_liabilities + remaining_added_loan_horizon + total_horizon_deficit)

    stressed_inflation_pct = max(Decimal("0"), base_inflation_pct + inflation_delta_pct)
    sim_infl_factor = (Decimal("1") + stressed_inflation_pct / _HUNDRED) ** horizon_years
    sim_real_horizon_nw = _q2(sim_horizon_nw / sim_infl_factor)
    sim_runway_months = float(effective_liquid_after / sim_expense) if sim_expense > _ZERO else None

    def _compute_band_nw(ret_pct: Decimal, infl_pct: Decimal) -> Dict[str, float]:
        t = _project_what_if_trajectory(
            effective_liquid_after,
            sim_market_assets,
            horizon_months,
            job_loss_months,
            sim_income,
            base_sim_expense_excl_added_loan,
            planned_sip,
            ret_pct,
            added_loan_emi,
            added_loan_tenure_months,
            step_up_annual_pct,
            existing_loan_new_tenure,
            existing_loan_emi,
        )
        nom = (t["end_liquid"] + sim_other_assets + t["end_market"] + purchased_asset_horizon) - (
            sim_liabilities + remaining_added_loan_horizon + uncovered_deficit + t["cumulative_deficit"]
        )
        inf_f = (Decimal("1") + max(Decimal("0"), infl_pct) / _HUNDRED) ** horizon_years
        return {
            "annual_return_pct": float(_q2(ret_pct)),
            "inflation_pct": float(_q2(max(Decimal("0"), infl_pct))),
            "projected_horizon_net_worth": float(_q2(nom)),
            "real_horizon_net_worth": float(_q2(nom / inf_f)),
        }

    scenario_bands = {
        "optimistic": _compute_band_nw(expected_return_pct + Decimal("3.0"), max(Decimal("1.0"), stressed_inflation_pct - Decimal("1.0"))),
        "base": _compute_band_nw(expected_return_pct, stressed_inflation_pct),
        "pessimistic": _compute_band_nw(max(Decimal("1.0"), expected_return_pct - Decimal("4.0")), stressed_inflation_pct + Decimal("1.5")),
    }

    return_sensitivity = []
    for delta_ret in (-2.0, 0.0, 2.0):
        band = _compute_band_nw(max(Decimal("0"), expected_return_pct + Decimal(str(delta_ret))), stressed_inflation_pct)
        return_sensitivity.append({
            "return_delta_pct": delta_ret,
            "annual_return_pct": band["annual_return_pct"],
            "projected_horizon_net_worth": band["projected_horizon_net_worth"],
        })

    emi_rate_sensitivity = []
    if added_loan_principal > _ZERO and added_loan_tenure_months > 0:
        for delta_rate in (-1.0, 0.0, 2.0):
            r_eff = max(Decimal("0"), added_loan_rate_pct + interest_rate_delta_pct + Decimal(str(delta_rate)))
            emi_rate_sensitivity.append({
                "rate_delta_pct": delta_rate,
                "loan_rate_pct": float(_q2(r_eff)),
                "monthly_emi": float(_compute_monthly_emi_dec(added_loan_principal, r_eff, added_loan_tenure_months)),
            })

    return {
        "currency": currency,
        "mutated_records": False,
        "scenario_classification": "HYPOTHETICAL_STRESS_TEST_NOT_A_FORECAST",
        "baseline": {
            "immediate_net_worth": _round2(baseline_net_worth),
            "monthly_surplus": _round2(baseline_surplus),
            "emergency_runway_months": round(baseline_runway_months, 2) if baseline_runway_months is not None else None,
            "horizon_years": horizon_years,
            "projected_horizon_net_worth": _round2(baseline_horizon_nw),
            "real_horizon_net_worth": _round2(baseline_real_horizon_nw),
        },
        "simulated": {
            "immediate_net_worth": _round2(sim_immediate_nw),
            "monthly_income": _round2(sim_income),
            "monthly_expense": _round2(sim_expense),
            "monthly_surplus": _round2(sim_income - sim_expense),
            "effective_monthly_sip": _round2(sim_traj["effective_monthly_sip"]),
            "horizon_liquid_cash": _round2(sim_traj["end_liquid"]),
            "cumulative_cashflow_deficit": _round2(total_horizon_deficit),
            "cashflow_exhaustion_month": sim_traj["exhaustion_month"],
            "liquid_cash_after_shock": _round2(effective_liquid_after),
            "cash_shortfall_requiring_liquidation": _round2(emergency_deficit),
            "emergency_runway_months": round(sim_runway_months, 2) if sim_runway_months is not None else None,
            "projected_horizon_net_worth": _round2(sim_horizon_nw),
            "real_horizon_net_worth": _round2(sim_real_horizon_nw),
            "stressed_inflation_pct": _round2(stressed_inflation_pct),
        },
        "delta": {
            "immediate_net_worth_delta": _round2(sim_immediate_nw - baseline_net_worth),
            "horizon_net_worth_delta": _round2(sim_horizon_nw - baseline_horizon_nw),
            "real_horizon_net_worth_delta": _round2(sim_real_horizon_nw - baseline_real_horizon_nw),
            "monthly_surplus_delta": _round2((sim_income - sim_expense) - baseline_surplus),
        },
        "scenario_bands": scenario_bands,
        "sensitivity_matrix": {
            "return_rate": return_sensitivity,
            "loan_rate": emi_rate_sensitivity,
        },
        "stress_impacts": {
            "real_estate_delta": _round2(real_estate_delta),
            "fx_delta": _round2(fx_delta),
            "bond_rate_delta": _round2(bond_rate_delta),
            "monthly_emi_delta": _round2(monthly_emi_delta),
        },
        "loan_prepayment_impact": prepayment_impact,
    }


class WealthForecastEngine(BaseCalculator):
    """Unified entrypoint for Cash Flow 30/60/90, Wealth Forecasting, and What-If Simulation."""

    CALCULATION_TYPE = "WEALTH_FORECAST"
    ENGINE_VERSION = "1.0.0"
    FORMULA_VERSION = "1.0.0"

    def calculate(self, inputs: Dict[str, Any], context: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        mode = str(inputs.get("mode") or "wealth_forecast").strip().lower()
        if mode == "cashflow_30_60_90":
            return forecast_cashflow_30_60_90(inputs)
        if mode == "scenario_simulate":
            return simulate_what_if_scenario(inputs)
        return forecast_wealth_scenarios(inputs)
