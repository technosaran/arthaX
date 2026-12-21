"""
Financial Calculation Engine - Wealth Forecasting & Scenario Simulator
Provides deterministic:
1. 30 / 60 / 90-day cash flow forecasting (separating ACTUAL, ESTIMATED, and PREDICTED values)
2. Multi-horizon wealth forecasting (nominal + inflation-adjusted across best/base/adverse cases)
3. Retirement corpus & safe-withdrawal sustainability estimation
4. Non-mutating Financial Scenario Simulator (salary change, job loss, major expense,
   additional investment, loan prepayment, market correction, monthly savings delta)
"""

from decimal import Decimal
from typing import Any, Dict, List, Optional

from ..core.base_calculator import BaseCalculator
from ..core.precision import (
    DEFAULT_CURRENCY,
    quantize_currency,
    to_decimal,
)
from ..core.validators import validate_currency_code


def _round2(val: float) -> float:
    return float(quantize_currency(to_decimal(val)))


def _future_value_lump_and_sip(
    principal: float,
    monthly_sip: float,
    annual_return_pct: float,
    months: int,
    step_up_annual_pct: float = 0.0,
) -> float:
    bal = max(0.0, principal)
    r_m = (annual_return_pct / 100.0) / 12.0
    sip = max(0.0, monthly_sip)
    for m in range(1, months + 1):
        if m > 1 and (m - 1) % 12 == 0 and step_up_annual_pct != 0.0:
            sip = max(0.0, sip * (1.0 + step_up_annual_pct / 100.0))
        bal = bal * (1.0 + r_m) + sip
    return bal


def _compute_monthly_emi(principal: float, annual_rate_pct: float, tenure_months: int) -> float:
    if principal <= 0 or tenure_months <= 0:
        return 0.0
    r = (annual_rate_pct / 100.0) / 12.0
    if r <= 0:
        return principal / tenure_months
    factor = (1.0 + r) ** tenure_months
    return principal * r * factor / (factor - 1.0)


def _remaining_tenure_after_prepayment(
    principal: float,
    annual_rate_pct: float,
    monthly_emi: float,
    prepayment: float,
    orig_tenure_months: int,
) -> Dict[str, Any]:
    new_principal = max(0.0, principal - max(0.0, prepayment))
    if new_principal <= 0:
        orig_total_paid = monthly_emi * orig_tenure_months
        return {
            "new_principal": 0.0,
            "new_tenure_months": 0,
            "months_saved": orig_tenure_months,
            "interest_saved": _round2(max(0.0, orig_total_paid - principal)),
        }
    r = (annual_rate_pct / 100.0) / 12.0
    if r <= 0:
        new_months = int((new_principal / monthly_emi) + 0.9999) if monthly_emi > 0 else orig_tenure_months
        return {
            "new_principal": _round2(new_principal),
            "new_tenure_months": new_months,
            "months_saved": max(0, orig_tenure_months - new_months),
            "interest_saved": 0.0,
        }
    bal = new_principal
    months = 0
    total_paid_new = 0.0
    while bal > 0.01 and months < 600:
        interest = bal * r
        if monthly_emi <= interest:
            months = orig_tenure_months
            break
        payment = min(monthly_emi, bal + interest)
        bal = bal + interest - payment
        total_paid_new += payment
        months += 1
    orig_total_interest = max(0.0, monthly_emi * orig_tenure_months - principal)
    new_total_interest = max(0.0, total_paid_new - new_principal)
    return {
        "new_principal": _round2(new_principal),
        "new_tenure_months": months,
        "months_saved": max(0, orig_tenure_months - months),
        "interest_saved": _round2(max(0.0, orig_total_interest - new_total_interest)),
    }


def forecast_cashflow_30_60_90(inputs: Dict[str, Any]) -> Dict[str, Any]:
    """
    Deterministic 30 / 60 / 90-day cash flow forecast explicitly separating:
    - ACTUAL: current liquid balance
    - ESTIMATED: scheduled recurring income, recurring expenses, EMIs, upcoming bills, SIPs
    - PREDICTED: variable discretionary daily/monthly burn
    """
    currency = validate_currency_code(inputs.get("currency") or DEFAULT_CURRENCY)
    starting_cash = float(to_decimal(inputs.get("liquid_cash", 0)))
    monthly_expected_income = float(max(Decimal("0"), to_decimal(inputs.get("expected_monthly_income", 0))))
    monthly_recurring_expenses = float(max(Decimal("0"), to_decimal(inputs.get("recurring_monthly_expenses", 0))))
    monthly_emi = float(max(Decimal("0"), to_decimal(inputs.get("monthly_emi_obligations", 0))))
    monthly_sip = float(max(Decimal("0"), to_decimal(inputs.get("monthly_sip_obligations", 0))))
    upcoming_bills_30d = float(max(Decimal("0"), to_decimal(inputs.get("upcoming_bills_30d", 0))))
    predicted_variable_monthly_spend = float(max(Decimal("0"), to_decimal(inputs.get("predicted_variable_monthly_spend", 0))))

    scheduled_items = inputs.get("scheduled_obligations") or []
    # Optional itemized obligations with days_until_due (1..90) and amount
    itemized_30 = 0.0
    itemized_60 = 0.0
    itemized_90 = 0.0
    if isinstance(scheduled_items, list):
        for item in scheduled_items:
            if not isinstance(item, dict):
                continue
            days_due = int(item.get("days_until_due", 30))
            amt = float(max(Decimal("0"), to_decimal(item.get("amount", 0))))
            if 0 <= days_due <= 30:
                itemized_30 += amt
            if 0 <= days_due <= 60:
                itemized_60 += amt
            if 0 <= days_due <= 90:
                itemized_90 += amt

    horizons: List[Dict[str, Any]] = []
    shortfall_warnings: List[str] = []

    for days, mult in ((30, 1.0), (60, 2.0), (90, 3.0)):
        est_income = monthly_expected_income * mult
        est_recurring = monthly_recurring_expenses * mult
        est_emi = monthly_emi * mult
        est_sip = monthly_sip * mult
        extra_bills = upcoming_bills_30d if days == 30 else upcoming_bills_30d
        itemized_extra = itemized_30 if days == 30 else (itemized_60 if days == 60 else itemized_90)
        est_bills = max(extra_bills, itemized_extra)
        pred_variable = predicted_variable_monthly_spend * mult

        total_outflow = est_recurring + est_emi + est_sip + est_bills + pred_variable
        net_change = est_income - total_outflow
        projected_balance = starting_cash + net_change

        if projected_balance < 0:
            shortfall_warnings.append(
                f"{days}-day projected cash balance turns negative ({_round2(projected_balance):,.2f} {currency})."
            )
        elif starting_cash > 0 and projected_balance < starting_cash * 0.25:
            shortfall_warnings.append(
                f"{days}-day projected cash drops below 25% of current liquid reserves."
            )

        horizons.append({
            "horizon_days": days,
            "starting_liquid_balance": _round2(starting_cash),
            "expected_income": _round2(est_income),
            "recurring_expenses": _round2(est_recurring),
            "emi_obligations": _round2(est_emi),
            "sip_obligations": _round2(est_sip),
            "upcoming_bills": _round2(est_bills),
            "predicted_variable_spend": _round2(pred_variable),
            "total_projected_outflows": _round2(total_outflow),
            "projected_net_cashflow": _round2(net_change),
            "projected_cash_balance": _round2(projected_balance),
            "status": "DEFICIT" if projected_balance < 0 else ("TIGHT" if projected_balance < est_emi + est_bills else "HEALTHY"),
        })

    return {
        "currency": currency,
        "starting_liquid_balance": _round2(starting_cash),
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
    including inflation-adjusted real wealth and retirement corpus estimation.
    """
    currency = validate_currency_code(inputs.get("currency") or DEFAULT_CURRENCY)
    current_net_worth = float(to_decimal(inputs.get("current_net_worth", 0)))
    current_investments = float(max(Decimal("0"), to_decimal(inputs.get("current_investments", current_net_worth))))
    monthly_investment = float(max(Decimal("0"), to_decimal(inputs.get("monthly_investment", 0))))
    step_up_pct = float(to_decimal(inputs.get("annual_sip_step_up_pct", 5.0)))
    horizon_years = max(1, min(50, int(inputs.get("horizon_years", 20))))
    inflation_pct = max(0.0, min(20.0, float(to_decimal(inputs.get("inflation_pct", 6.0)))))

    base_return_pct = float(to_decimal(inputs.get("base_annual_return_pct", 11.0)))
    best_return_pct = float(to_decimal(inputs.get("best_annual_return_pct", base_return_pct + 3.0)))
    adverse_return_pct = float(to_decimal(inputs.get("adverse_annual_return_pct", max(2.0, base_return_pct - 4.0))))

    current_age = inputs.get("current_age")
    retirement_age = inputs.get("retirement_age")
    monthly_retirement_expense = inputs.get("expected_monthly_retirement_expense")
    safe_withdrawal_rate_pct = float(to_decimal(inputs.get("safe_withdrawal_rate_pct", 4.0)))

    yearly_trajectory: List[Dict[str, Any]] = []
    for yr in range(1, horizon_years + 1):
        months = yr * 12
        infl_factor = (1.0 + inflation_pct / 100.0) ** yr
        non_inv_delta = current_net_worth - current_investments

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

    retirement_estimate: Optional[Dict[str, Any]] = None
    if current_age is not None and retirement_age is not None:
        yrs_to_ret = max(0, int(retirement_age) - int(current_age))
        ret_months = yrs_to_ret * 12
        ret_infl = (1.0 + inflation_pct / 100.0) ** yrs_to_ret
        projected_ret_corpus = _future_value_lump_and_sip(
            current_investments, monthly_investment, base_return_pct, ret_months, step_up_pct
        )
        monthly_exp_today = float(max(Decimal("0"), to_decimal(monthly_retirement_expense or 0)))
        inflated_monthly_exp = monthly_exp_today * ret_infl
        annual_ret_exp = inflated_monthly_exp * 12.0
        required_corpus = (annual_ret_exp / (safe_withdrawal_rate_pct / 100.0)) if safe_withdrawal_rate_pct > 0 else annual_ret_exp * 25.0
        shortfall = max(0.0, required_corpus - projected_ret_corpus)
        surplus = max(0.0, projected_ret_corpus - required_corpus)
        retirement_estimate = {
            "years_to_retirement": yrs_to_ret,
            "projected_corpus_nominal": _round2(projected_ret_corpus),
            "projected_corpus_real_today": _round2(projected_ret_corpus / ret_infl) if ret_infl > 0 else _round2(projected_ret_corpus),
            "inflated_monthly_expense_at_retirement": _round2(inflated_monthly_exp),
            "required_corpus_for_swr": _round2(required_corpus),
            "shortfall": _round2(shortfall),
            "surplus": _round2(surplus),
            "on_track": shortfall <= 0.0,
            "safe_withdrawal_rate_pct": safe_withdrawal_rate_pct,
        }

    return {
        "currency": currency,
        "assumptions": {
            "horizon_years": horizon_years,
            "inflation_pct": inflation_pct,
            "step_up_annual_pct": step_up_pct,
            "returns_pct": {
                "best_case": best_return_pct,
                "base_case": base_return_pct,
                "adverse_case": adverse_return_pct,
            },
        },
        "summary": {
            "current_net_worth": _round2(current_net_worth),
            "base_case_end_nominal": final_point["base_nominal"],
            "base_case_end_real": final_point["base_real_inflation_adjusted"],
            "best_case_end_nominal": final_point["best_nominal"],
            "adverse_case_end_nominal": final_point["adverse_nominal"],
        },
        "trajectory": yearly_trajectory,
        "retirement_estimate": retirement_estimate,
        "data_classification": "PREDICTED_DETERMINISTIC",
    }


def _project_what_if_trajectory(
    liquid_start: float,
    market_start: float,
    total_months: int,
    job_loss_months: int,
    monthly_income: float,
    base_monthly_expense: float,
    planned_sip: float,
    annual_return_pct: float,
    added_loan_emi: float = 0.0,
    added_loan_tenure_months: int = 0,
    step_up_annual_pct: float = 0.0,
    existing_loan_emi_saved_after_month: int = 0,
    existing_loan_emi_amount: float = 0.0,
) -> Dict[str, Any]:
    """Deterministic month-by-month horizon projector modeling independent SIPs, loan paydown, and deficit burn."""
    r_m = (annual_return_pct / 100.0) / 12.0
    running_liquid = max(0.0, liquid_start)
    running_market = max(0.0, market_start)
    cumulative_deficit = 0.0
    exhaustion_month: Optional[int] = None
    first_sip = 0.0
    last_sip = 0.0

    for m in range(1, total_months + 1):
        if m <= job_loss_months:
            running_market = running_market * (1.0 + r_m)
            continue

        year_idx = (m - 1) // 12
        sip_target = max(0.0, planned_sip * ((1.0 + max(0.0, step_up_annual_pct) / 100.0) ** year_idx))
        ongoing_added_emi = added_loan_emi if (added_loan_emi > 0.0 and m <= added_loan_tenure_months) else 0.0
        prepay_freed_cash = (
            existing_loan_emi_amount
            if (existing_loan_emi_saved_after_month > 0 and existing_loan_emi_amount > 0 and m > existing_loan_emi_saved_after_month)
            else 0.0
        )
        m_expense = max(0.0, base_monthly_expense + ongoing_added_emi - prepay_freed_cash)
        m_disposable = monthly_income - m_expense

        if m_disposable < 0.0:
            m_sip = 0.0
            burn = abs(m_disposable)
            from_liq = min(running_liquid, burn)
            running_liquid = max(0.0, running_liquid - from_liq)
            rem = max(0.0, burn - from_liq)
            if rem > 0.0:
                from_mkt = min(running_market, rem)
                running_market = max(0.0, running_market - from_mkt)
                rem = max(0.0, rem - from_mkt)
            if rem > 0.0:
                cumulative_deficit += rem
            if exhaustion_month is None and running_liquid <= 0.0:
                exhaustion_month = m
        else:
            m_sip = min(sip_target, m_disposable)
            m_uninvested = max(0.0, m_disposable - m_sip)
            running_liquid += m_uninvested

        if m == job_loss_months + 1:
            first_sip = m_sip
        last_sip = m_sip
        running_market = (running_market + m_sip) * (1.0 + r_m)

    return {
        "end_liquid": running_liquid,
        "end_market": running_market,
        "cumulative_deficit": cumulative_deficit,
        "exhaustion_month": exhaustion_month,
        "effective_monthly_sip": first_sip if total_months > job_loss_months else 0.0,
        "final_monthly_sip": last_sip if total_months > job_loss_months else 0.0,
    }


def simulate_what_if_scenario(inputs: Dict[str, Any]) -> Dict[str, Any]:
    """
    Non-mutating Financial Scenario Simulator.
    Simulates salary change, job loss, major expense, additional SIP, loan prepayment,
    market correction, and monthly savings delta without mutating any stored records.
    """
    currency = validate_currency_code(inputs.get("currency") or DEFAULT_CURRENCY)
    liquid_cash = float(max(Decimal("0"), to_decimal(inputs.get("liquid_cash", 0))))
    equity_and_mf_value = float(max(Decimal("0"), to_decimal(inputs.get("invested_market_assets", 0))))
    other_assets_value = float(max(Decimal("0"), to_decimal(inputs.get("other_assets", 0))))
    total_liabilities = float(max(Decimal("0"), to_decimal(inputs.get("total_liabilities", 0))))

    monthly_income = float(max(Decimal("0"), to_decimal(inputs.get("monthly_income", 0))))
    monthly_expense = float(max(Decimal("0"), to_decimal(inputs.get("monthly_expense", 0))))
    monthly_sip = float(max(Decimal("0"), to_decimal(inputs.get("monthly_investment", 0))))
    horizon_years = max(1, min(40, int(inputs.get("horizon_years", 10))))
    horizon_months = horizon_years * 12
    expected_return_pct = float(to_decimal(inputs.get("base_annual_return_pct", 11.0)))
    step_up_annual_pct = float(max(Decimal("0"), min(Decimal("30"), to_decimal(inputs.get("step_up_annual_pct", 0.0)))))

    # Scenario shock inputs
    salary_change_pct = float(to_decimal(inputs.get("salary_change_pct", 0.0)))
    job_loss_months = max(0, min(36, int(inputs.get("job_loss_months", 0))))
    major_expense = float(max(Decimal("0"), to_decimal(inputs.get("major_expense", 0))))
    additional_monthly_investment = float(to_decimal(inputs.get("additional_monthly_investment", 0)))
    monthly_savings_delta = float(to_decimal(inputs.get("monthly_savings_delta", 0)))
    market_shock_pct = float(max(Decimal("-95"), min(Decimal("200"), to_decimal(inputs.get("market_shock_pct", 0)))))

    # Hypothetical portfolio stress testing inputs (interest rates, inflation, FX, real estate)
    base_inflation_pct = float(max(Decimal("0"), min(Decimal("20"), to_decimal(inputs.get("inflation_pct", 6.0)))))
    inflation_delta_pct = float(max(Decimal("-5"), min(Decimal("15"), to_decimal(inputs.get("inflation_delta_pct", 0.0)))))
    interest_rate_delta_pct = float(max(Decimal("-5"), min(Decimal("10"), to_decimal(inputs.get("interest_rate_delta_pct", 0.0)))))
    fx_usd_inr_shock_pct = float(max(Decimal("-50"), min(Decimal("100"), to_decimal(inputs.get("fx_usd_inr_shock_pct", 0.0)))))
    real_estate_shock_pct = float(max(Decimal("-70"), min(Decimal("100"), to_decimal(inputs.get("real_estate_shock_pct", 0.0)))))
    real_estate_assets = float(max(Decimal("0"), to_decimal(inputs.get("real_estate_assets", 0.0))))
    fx_exposed_assets = float(max(Decimal("0"), to_decimal(inputs.get("fx_exposed_assets", 0.0))))
    bond_exposure = float(max(Decimal("0"), to_decimal(inputs.get("bond_exposure", 0.0))))
    fixed_income_duration_years = float(max(Decimal("0"), min(Decimal("30"), to_decimal(inputs.get("fixed_income_duration_years", 4.0)))))

    # Optional loan prepayment sub-simulation
    loan_principal = float(max(Decimal("0"), to_decimal(inputs.get("loan_principal", 0))))
    loan_rate_pct = float(max(Decimal("0"), to_decimal(inputs.get("loan_interest_rate_pct", 9.0))))
    loan_tenure_months = max(0, int(inputs.get("loan_remaining_months", 0)))
    loan_prepayment = float(max(Decimal("0"), to_decimal(inputs.get("loan_prepayment_amount", 0))))

    # Optional durable asset purchase + new financing modeling
    purchased_asset_initial = float(max(Decimal("0"), to_decimal(inputs.get("purchased_asset_initial_value", 0.0))))
    purchased_asset_annual_change_pct = float(max(Decimal("-90"), min(Decimal("50"), to_decimal(inputs.get("purchased_asset_annual_change_pct", 0.0)))))
    purchase_txn_costs = float(max(Decimal("0"), to_decimal(inputs.get("purchase_transaction_costs", 0.0))))
    added_loan_principal = float(max(Decimal("0"), to_decimal(inputs.get("added_loan_principal", 0.0))))
    added_loan_rate_pct = float(max(Decimal("0"), to_decimal(inputs.get("added_loan_rate_pct", 9.5))))
    added_loan_tenure_months = max(0, min(480, int(inputs.get("added_loan_tenure_months", 0))))

    baseline_net_worth = (liquid_cash + equity_and_mf_value + other_assets_value) - total_liabilities
    baseline_surplus = monthly_income - monthly_expense
    baseline_runway_months = (liquid_cash / monthly_expense) if monthly_expense > 0 else None
    baseline_traj = _project_what_if_trajectory(
        liquid_cash,
        equity_and_mf_value,
        horizon_months,
        0,
        monthly_income,
        monthly_expense,
        monthly_sip,
        expected_return_pct,
        0.0,
        0,
        step_up_annual_pct,
    )
    baseline_horizon_nw = (
        baseline_traj["end_liquid"] + other_assets_value + baseline_traj["end_market"]
        - (total_liabilities + baseline_traj["cumulative_deficit"])
    )
    baseline_infl_factor = (1.0 + base_inflation_pct / 100.0) ** horizon_years
    baseline_real_horizon_nw = baseline_horizon_nw / baseline_infl_factor

    # Apply non-mutating scenario shocks
    monthly_emi_delta = 0.0
    if loan_principal > 0 and loan_tenure_months > 0 and interest_rate_delta_pct != 0.0:
        remaining_principal = max(0.0, loan_principal - loan_prepayment)
        base_emi_rem = _compute_monthly_emi(remaining_principal, loan_rate_pct, loan_tenure_months)
        stressed_emi_rem = _compute_monthly_emi(
            remaining_principal, max(0.0, loan_rate_pct + interest_rate_delta_pct), loan_tenure_months
        )
        monthly_emi_delta = stressed_emi_rem - base_emi_rem

    added_loan_emi = (
        _compute_monthly_emi(added_loan_principal, max(0.0, added_loan_rate_pct + interest_rate_delta_pct), added_loan_tenure_months)
        if added_loan_principal > 0 and added_loan_tenure_months > 0
        else 0.0
    )

    real_estate_delta = real_estate_assets * (real_estate_shock_pct / 100.0)
    fx_delta = fx_exposed_assets * (fx_usd_inr_shock_pct / 100.0)
    bond_rate_delta = max(-bond_exposure, -bond_exposure * fixed_income_duration_years * (interest_rate_delta_pct / 100.0))

    sim_income = max(0.0, monthly_income * (1.0 + salary_change_pct / 100.0))
    base_sim_expense_excl_added_loan = max(0.0, monthly_expense - monthly_savings_delta + monthly_emi_delta)
    sim_expense = max(0.0, base_sim_expense_excl_added_loan + added_loan_emi)
    sim_market_assets = max(0.0, equity_and_mf_value * (1.0 + market_shock_pct / 100.0))
    sim_other_assets = max(0.0, other_assets_value + real_estate_delta + fx_delta + bond_rate_delta)

    cash_drain = major_expense + purchase_txn_costs + (job_loss_months * sim_expense) + loan_prepayment
    sim_liquid_cash = liquid_cash - cash_drain
    emergency_deficit = abs(min(0.0, sim_liquid_cash))
    effective_liquid_after = max(0.0, sim_liquid_cash)

    # If liquid cash is exhausted, shortfall liquidates market assets; any remainder stays as uncovered deficit
    uncovered_deficit = 0.0
    if emergency_deficit > 0:
        liquidated_from_investments = min(sim_market_assets, emergency_deficit)
        sim_market_assets = max(0.0, sim_market_assets - liquidated_from_investments)
        uncovered_deficit = max(0.0, emergency_deficit - liquidated_from_investments)

    sim_liabilities = max(0.0, total_liabilities - min(total_liabilities, loan_prepayment))
    prepayment_impact = None
    existing_loan_emi = 0.0
    existing_loan_new_tenure = 0
    if loan_principal > 0 and loan_tenure_months > 0 and loan_prepayment > 0:
        existing_loan_emi = _compute_monthly_emi(loan_principal, loan_rate_pct, loan_tenure_months)
        prepayment_impact = _remaining_tenure_after_prepayment(
            loan_principal, loan_rate_pct, existing_loan_emi, loan_prepayment, loan_tenure_months
        )
        existing_loan_new_tenure = int(prepayment_impact.get("new_tenure_months", loan_tenure_months))

    planned_sip = max(0.0, monthly_sip + additional_monthly_investment)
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
        0.0,
        purchased_asset_initial * ((1.0 + purchased_asset_annual_change_pct / 100.0) ** horizon_years),
    )
    remaining_added_loan_horizon = 0.0
    if added_loan_principal > 0 and added_loan_tenure_months > 0:
        elapsed_m = min(horizon_months, added_loan_tenure_months)
        if elapsed_m < added_loan_tenure_months:
            eff_r_annual = max(0.0, added_loan_rate_pct + interest_rate_delta_pct)
            r_m = (eff_r_annual / 100.0) / 12.0
            if r_m <= 0:
                remaining_added_loan_horizon = added_loan_principal * (1.0 - elapsed_m / added_loan_tenure_months)
            else:
                f_n = (1.0 + r_m) ** added_loan_tenure_months
                f_e = (1.0 + r_m) ** elapsed_m
                remaining_added_loan_horizon = max(0.0, added_loan_principal * (f_n - f_e) / (f_n - 1.0))

    sim_immediate_nw = (effective_liquid_after + sim_market_assets + sim_other_assets + purchased_asset_initial) - (
        sim_liabilities + added_loan_principal + uncovered_deficit
    )
    total_horizon_deficit = uncovered_deficit + sim_traj["cumulative_deficit"]
    sim_horizon_nw = (
        sim_traj["end_liquid"] + sim_other_assets + sim_traj["end_market"] + purchased_asset_horizon
    ) - (sim_liabilities + remaining_added_loan_horizon + total_horizon_deficit)

    stressed_inflation_pct = max(0.0, base_inflation_pct + inflation_delta_pct)
    sim_infl_factor = (1.0 + stressed_inflation_pct / 100.0) ** horizon_years
    sim_real_horizon_nw = sim_horizon_nw / sim_infl_factor
    sim_runway_months = (effective_liquid_after / sim_expense) if sim_expense > 0 else None

    def _compute_band_nw(ret_pct: float, infl_pct: float) -> Dict[str, float]:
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
        inf_f = (1.0 + max(0.0, infl_pct) / 100.0) ** horizon_years
        return {
            "annual_return_pct": _round2(ret_pct),
            "inflation_pct": _round2(max(0.0, infl_pct)),
            "projected_horizon_net_worth": _round2(nom),
            "real_horizon_net_worth": _round2(nom / inf_f),
        }

    scenario_bands = {
        "optimistic": _compute_band_nw(expected_return_pct + 3.0, max(1.0, stressed_inflation_pct - 1.0)),
        "base": _compute_band_nw(expected_return_pct, stressed_inflation_pct),
        "pessimistic": _compute_band_nw(max(1.0, expected_return_pct - 4.0), stressed_inflation_pct + 1.5),
    }

    return_sensitivity = []
    for delta_ret in (-2.0, 0.0, 2.0):
        band = _compute_band_nw(max(0.0, expected_return_pct + delta_ret), stressed_inflation_pct)
        return_sensitivity.append({
            "return_delta_pct": delta_ret,
            "annual_return_pct": band["annual_return_pct"],
            "projected_horizon_net_worth": band["projected_horizon_net_worth"],
        })

    emi_rate_sensitivity = []
    if added_loan_principal > 0 and added_loan_tenure_months > 0:
        for delta_rate in (-1.0, 0.0, 2.0):
            r_eff = max(0.0, added_loan_rate_pct + interest_rate_delta_pct + delta_rate)
            emi_rate_sensitivity.append({
                "rate_delta_pct": delta_rate,
                "loan_rate_pct": _round2(r_eff),
                "monthly_emi": _round2(_compute_monthly_emi(added_loan_principal, r_eff, added_loan_tenure_months)),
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
