"""
Financial Calculation Engine - Debt Optimization & Liability Intelligence Engine
Provides:
1. Reducing-Balance EMI & Amortization Engine (with monthly/lump-sum prepayments)
2. Multi-Debt Payoff Simulator (Baseline, Avalanche, Snowball, Cashflow Index)
3. Prepayment vs Invest Arbitrage (Indian Sec 24(b) ₹2L shield + LTCG/slab tax)
4. Credit Card Revolving Trap (18% GST on finance charges, 5% MAD floor ₹200) & Utilization Optimizer
5. FOIR / DTI Health Metrics (Healthy <= 35%, Moderate <= 50%, Stressed > 50%)
"""

from decimal import Decimal
from typing import Any, Dict, List, Optional, Tuple

from ..core.base_calculator import BaseCalculator
from ..core.exceptions import InvalidFinancialDataError, OutOfRangeFinancialValueError
from ..core.precision import (
    DEFAULT_CURRENCY,
    quantize_currency,
    quantize_rate,
    safe_percentage,
    to_decimal,
)
from ..core.validators import validate_currency_code

MAX_SIMULATION_MONTHS = 600
SEC_24B_MAX_DEDUCTION = Decimal("200000.00")
DEFAULT_CC_APR_PCT = Decimal("42.0")
DEFAULT_CC_GST_PCT = Decimal("18.0")
DEFAULT_CC_MIN_DUE_PCT = Decimal("5.0")
DEFAULT_CC_MIN_DUE_FLOOR = Decimal("200.00")
DEFAULT_LTCG_EQUITY_TAX_PCT = Decimal("12.5")
DEFAULT_MARGINAL_TAX_PCT = Decimal("30.0")


def _require_non_negative(val: Any, field_name: str, default: Optional[str] = None) -> Decimal:
    """Parses a monetary/rate Decimal strictly and rejects negative values."""
    if val is None and default is not None:
        dec = Decimal(default)
    else:
        dec = to_decimal(val, strict=True)
    if dec < Decimal("0"):
        raise OutOfRangeFinancialValueError(f"{field_name} cannot be negative (received {dec})")
    return dec


def _monthly_interest(balance: Decimal, apr_pct: Decimal) -> Decimal:
    """Computes one month's reducing-balance interest rounded to 2 decimal places."""
    if balance <= Decimal("0") or apr_pct <= Decimal("0"):
        return Decimal("0.00")
    return quantize_currency(balance * (apr_pct / Decimal("1200")))


def _parse_lump_sum_map(raw_lump_sums: Any) -> Dict[int, Decimal]:
    """Normalizes lump-sum prepayments from list[{month, amount}] or dict{month: amount}."""
    lump_map: Dict[int, Decimal] = {}
    if not raw_lump_sums:
        return lump_map

    if isinstance(raw_lump_sums, dict):
        items = [{"month": k, "amount": v} for k, v in raw_lump_sums.items()]
    elif isinstance(raw_lump_sums, list):
        items = raw_lump_sums
    else:
        raise InvalidFinancialDataError("lump_sum_prepayments must be a list or mapping")

    for entry in items:
        if not isinstance(entry, dict):
            raise InvalidFinancialDataError("Each lump-sum prepayment entry must be an object with month and amount")
        raw_m = entry.get("month")
        try:
            month_int = int(raw_m)
        except (TypeError, ValueError):
            raise InvalidFinancialDataError(f"Invalid lump-sum prepayment month: {raw_m}")
        if month_int < 1:
            raise OutOfRangeFinancialValueError(f"Lump-sum prepayment month must be >= 1 (received {month_int})")
        amt = quantize_currency(_require_non_negative(entry.get("amount", 0), "lump_sum_prepayment.amount"))
        if amt > Decimal("0"):
            lump_map[month_int] = lump_map.get(month_int, Decimal("0.00")) + amt

    return lump_map


def _run_amortization_loop(
    principal: Decimal,
    apr_pct: Decimal,
    monthly_emi: Decimal,
    extra_monthly: Decimal,
    lump_map: Dict[int, Decimal],
    max_months: int,
    include_schedule: bool,
    contractual_tenure: Optional[int] = None,
) -> Dict[str, Any]:
    """Executes deterministic month-by-month reducing-balance amortization."""
    balance = quantize_currency(principal)
    month = 0
    total_interest = Decimal("0.00")
    total_principal = Decimal("0.00")
    total_prepayments = Decimal("0.00")
    total_payment = Decimal("0.00")
    schedule: List[Dict[str, Any]] = []

    while balance > Decimal("0.00") and month < max_months:
        month += 1
        opening = balance
        interest = _monthly_interest(opening, apr_pct)
        due = opening + interest

        scheduled_emi = min(monthly_emi, due)
        # Absorb tiny EMI rounding residual in the final contractual tenure month
        if (
            contractual_tenure is not None
            and month == contractual_tenure
            and Decimal("0.00") < (due - scheduled_emi) <= Decimal("5.00")
        ):
            scheduled_emi = due
        remaining_due = due - scheduled_emi

        extra_m = min(extra_monthly, remaining_due) if remaining_due > Decimal("0.00") else Decimal("0.00")
        remaining_due -= extra_m

        lump_raw = lump_map.get(month, Decimal("0.00"))
        lump_m = min(lump_raw, remaining_due) if remaining_due > Decimal("0.00") else Decimal("0.00")

        prepayment_m = extra_m + lump_m
        payment_m = scheduled_emi + prepayment_m
        principal_m = payment_m - interest
        closing = opening - principal_m

        total_interest += interest
        total_principal += principal_m
        total_prepayments += prepayment_m
        total_payment += payment_m

        if include_schedule:
            schedule.append({
                "month": month,
                "opening_balance": str(quantize_currency(opening)),
                "emi": str(quantize_currency(scheduled_emi)),
                "prepayment": str(quantize_currency(prepayment_m)),
                "total_payment": str(quantize_currency(payment_m)),
                "principal_paid": str(quantize_currency(principal_m)),
                "interest_paid": str(quantize_currency(interest)),
                "closing_balance": str(quantize_currency(closing)),
            })

        balance = closing

    return {
        "months": month,
        "total_interest": quantize_currency(total_interest),
        "total_principal": quantize_currency(total_principal),
        "total_prepayments": quantize_currency(total_prepayments),
        "total_payment": quantize_currency(total_payment),
        "ending_balance": quantize_currency(balance),
        "capped_at_max_months": balance > Decimal("0.00"),
        "schedule": schedule,
    }


def calculate_amortization(loan_input: Dict[str, Any]) -> Dict[str, Any]:
    """
    Reducing-Balance EMI & Amortization Engine.
    Supports computing EMI from tenure_months OR deriving schedule from an explicit EMI,
    plus optional extra_monthly_prepayment and lump_sum_prepayments.
    """
    principal = quantize_currency(_require_non_negative(loan_input.get("principal"), "principal"))
    apr_pct = _require_non_negative(loan_input.get("apr_pct", 0), "apr_pct", default="0")
    extra_monthly = quantize_currency(
        _require_non_negative(loan_input.get("extra_monthly_prepayment", 0), "extra_monthly_prepayment", default="0")
    )
    lump_map = _parse_lump_sum_map(loan_input.get("lump_sum_prepayments"))
    include_schedule = bool(loan_input.get("include_schedule", True))

    raw_tenure = loan_input.get("tenure_months")
    raw_emi = loan_input.get("emi")

    if principal == Decimal("0.00"):
        return {
            "principal": "0.00",
            "apr_pct": float(quantize_rate(apr_pct)),
            "monthly_emi": "0.00",
            "tenure_months_actual": 0,
            "total_interest": "0.00",
            "total_principal": "0.00",
            "total_prepayments": "0.00",
            "total_payment": "0.00",
            "baseline_months": 0,
            "baseline_total_interest": "0.00",
            "interest_saved": "0.00",
            "months_saved": 0,
            "capped_at_max_months": False,
            "schedule": [],
        }

    tenure_months: Optional[int] = None
    if raw_tenure is not None:
        if isinstance(raw_tenure, bool):
            raise InvalidFinancialDataError("tenure_months must be a positive integer")
        try:
            tenure_months = int(raw_tenure)
        except (TypeError, ValueError):
            raise InvalidFinancialDataError(f"Invalid tenure_months: {raw_tenure}")
        if tenure_months <= 0:
            raise OutOfRangeFinancialValueError(f"tenure_months must be > 0 (received {tenure_months})")

    if raw_emi is not None:
        monthly_emi = quantize_currency(_require_non_negative(raw_emi, "emi"))
        if monthly_emi <= Decimal("0.00"):
            raise OutOfRangeFinancialValueError("emi must be > 0 for positive principal")
    elif tenure_months is not None:
        if apr_pct == Decimal("0"):
            monthly_emi = quantize_currency(principal / Decimal(tenure_months))
        else:
            r = apr_pct / Decimal("1200")
            factor = (Decimal("1") + r) ** tenure_months
            monthly_emi = quantize_currency((principal * r * factor) / (factor - Decimal("1")))
    else:
        raise InvalidFinancialDataError("Either tenure_months or emi must be provided")

    first_month_interest = _monthly_interest(principal, apr_pct)
    if raw_emi is not None and monthly_emi + extra_monthly <= first_month_interest and not lump_map:
        raise InvalidFinancialDataError(
            f"Monthly EMI ({monthly_emi}) + extra ({extra_monthly}) does not exceed "
            f"first month interest ({first_month_interest}); loan will not amortize"
        )

    contractual_tenure = tenure_months if raw_emi is None else None
    max_months = max(MAX_SIMULATION_MONTHS, (tenure_months or 0) + 12)
    actual = _run_amortization_loop(
        principal=principal,
        apr_pct=apr_pct,
        monthly_emi=monthly_emi,
        extra_monthly=extra_monthly,
        lump_map=lump_map,
        max_months=max_months,
        include_schedule=include_schedule,
        contractual_tenure=contractual_tenure,
    )

    has_prepayments = extra_monthly > Decimal("0.00") or bool(lump_map)
    if has_prepayments:
        if monthly_emi <= first_month_interest:
            baseline_months = max_months
            baseline_interest = actual["total_interest"]
        else:
            baseline = _run_amortization_loop(
                principal=principal,
                apr_pct=apr_pct,
                monthly_emi=monthly_emi,
                extra_monthly=Decimal("0.00"),
                lump_map={},
                max_months=max_months,
                include_schedule=False,
                contractual_tenure=contractual_tenure,
            )
            baseline_months = baseline["months"]
            baseline_interest = baseline["total_interest"]
    else:
        baseline_months = actual["months"]
        baseline_interest = actual["total_interest"]

    interest_saved = max(Decimal("0.00"), baseline_interest - actual["total_interest"])
    months_saved = max(0, baseline_months - actual["months"])

    return {
        "principal": str(principal),
        "apr_pct": float(quantize_rate(apr_pct)),
        "monthly_emi": str(monthly_emi),
        "tenure_months_actual": actual["months"],
        "total_interest": str(actual["total_interest"]),
        "total_principal": str(actual["total_principal"]),
        "total_prepayments": str(actual["total_prepayments"]),
        "total_payment": str(actual["total_payment"]),
        "baseline_months": baseline_months,
        "baseline_total_interest": str(baseline_interest),
        "interest_saved": str(quantize_currency(interest_saved)),
        "months_saved": months_saved,
        "capped_at_max_months": actual["capped_at_max_months"],
        "schedule": actual["schedule"],
    }


def _strategy_sort_key(strategy: str, debt_state: Dict[str, Any]) -> Tuple[Any, ...]:
    """Returns deterministic sort key for prioritizing active debts under a strategy."""
    bal = debt_state["balance"]
    apr = debt_state["apr_pct"]
    min_p = debt_state["min_payment"]
    debt_id = debt_state["id"]

    if strategy == "avalanche":
        return (-apr, bal, debt_id)
    if strategy == "snowball":
        return (bal, -apr, debt_id)
    if strategy == "cashflow_index":
        ratio = (min_p / bal) if bal > Decimal("0") else Decimal("0")
        return (-ratio, -apr, bal, debt_id)
    return (debt_id,)


def _simulate_single_strategy(
    debts: List[Dict[str, Any]],
    extra_monthly_budget: Decimal,
    strategy: str,
) -> Dict[str, Any]:
    """Simulates a single multi-debt payoff strategy up to MAX_SIMULATION_MONTHS."""
    states: List[Dict[str, Any]] = []
    payoff_order: List[str] = []
    payoff_month_by_debt: Dict[str, Optional[int]] = {}

    for d in debts:
        bal = d["balance"]
        states.append({
            "id": d["id"],
            "name": d["name"],
            "debt_type": d["debt_type"],
            "initial_balance": bal,
            "balance": bal,
            "apr_pct": d["apr_pct"],
            "min_payment": d["min_payment"],
            "interest_paid": Decimal("0.00"),
            "principal_paid": Decimal("0.00"),
            "payoff_month": 0 if bal == Decimal("0.00") else None,
        })
        if bal == Decimal("0.00"):
            payoff_order.append(d["id"])
            payoff_month_by_debt[d["id"]] = 0
        else:
            payoff_month_by_debt[d["id"]] = None

    active_initial_mins = sum((s["min_payment"] for s in states if s["initial_balance"] > Decimal("0.00")), Decimal("0.00"))
    monthly_pool = active_initial_mins + extra_monthly_budget

    month = 0
    total_interest = Decimal("0.00")
    total_principal = Decimal("0.00")
    total_paid = Decimal("0.00")

    while any(s["balance"] > Decimal("0.00") for s in states) and month < MAX_SIMULATION_MONTHS:
        month += 1
        dues: Dict[str, Decimal] = {}
        min_paid_map: Dict[str, Decimal] = {}

        # Step 1: Accrue monthly interest and pay contractual minimums
        for s in states:
            if s["balance"] <= Decimal("0.00"):
                continue
            interest = _monthly_interest(s["balance"], s["apr_pct"])
            due = s["balance"] + interest
            s["interest_paid"] += interest
            total_interest += interest

            min_pay = min(s["min_payment"], due)
            due_after_min = due - min_pay
            s["principal_paid"] += (min_pay - interest)
            total_paid += min_pay
            total_principal += (min_pay - interest)

            dues[s["id"]] = due_after_min
            min_paid_map[s["id"]] = min_pay

            if due_after_min == Decimal("0.00") and s["payoff_month"] is None:
                s["payoff_month"] = month
                payoff_order.append(s["id"])
                payoff_month_by_debt[s["id"]] = month

        # Step 2: Roll freed minimums + extra budget according to strategy
        if strategy != "baseline":
            total_min_paid = sum(min_paid_map.values(), Decimal("0.00"))
            surplus = max(Decimal("0.00"), monthly_pool - total_min_paid)

            if surplus > Decimal("0.00"):
                candidates = [s for s in states if dues.get(s["id"], Decimal("0.00")) > Decimal("0.00")]
                candidates.sort(key=lambda s: _strategy_sort_key(strategy, s))

                for s in candidates:
                    if surplus <= Decimal("0.00"):
                        break
                    rem_due = dues[s["id"]]
                    extra_pay = min(surplus, rem_due)
                    dues[s["id"]] = rem_due - extra_pay
                    surplus -= extra_pay
                    s["principal_paid"] += extra_pay
                    total_principal += extra_pay
                    total_paid += extra_pay

                    if dues[s["id"]] == Decimal("0.00") and s["payoff_month"] is None:
                        s["payoff_month"] = month
                        payoff_order.append(s["id"])
                        payoff_month_by_debt[s["id"]] = month

        for s in states:
            if s["id"] in dues:
                s["balance"] = dues[s["id"]]

    remaining_balance = sum((s["balance"] for s in states), Decimal("0.00"))
    capped = remaining_balance > Decimal("0.00")

    timelines = [
        {
            "id": s["id"],
            "name": s["name"],
            "debt_type": s["debt_type"],
            "initial_balance": str(quantize_currency(s["initial_balance"])),
            "apr_pct": float(quantize_rate(s["apr_pct"])),
            "min_payment": str(quantize_currency(s["min_payment"])),
            "payoff_month": s["payoff_month"],
            "paid_off": s["balance"] == Decimal("0.00"),
            "ending_balance": str(quantize_currency(s["balance"])),
            "total_interest_paid": str(quantize_currency(s["interest_paid"])),
        }
        for s in states
    ]

    return {
        "strategy": strategy,
        "total_months": month,
        "debt_free": not capped,
        "capped_at_600": capped,
        "total_interest_paid": str(quantize_currency(total_interest)),
        "total_principal_paid": str(quantize_currency(total_principal)),
        "total_paid": str(quantize_currency(total_paid)),
        "ending_balance": str(quantize_currency(remaining_balance)),
        "payoff_order": payoff_order,
        "payoff_month_by_debt": payoff_month_by_debt,
        "debt_timelines": timelines,
    }


def simulate_multi_debt_payoff(
    raw_debts: List[Dict[str, Any]],
    extra_monthly_budget: Any = "0.00",
) -> Dict[str, Any]:
    """
    Simulates baseline, avalanche, snowball, and cashflow_index strategies
    across multiple debts up to 600 months and recommends the optimal plan.
    """
    extra_budget = quantize_currency(_require_non_negative(extra_monthly_budget, "extra_monthly_budget", default="0"))
    debts: List[Dict[str, Any]] = []

    for idx, d in enumerate(raw_debts):
        debt_id = str(d.get("id") or f"debt_{idx + 1}")
        name = str(d.get("name") or debt_id)
        bal = quantize_currency(_require_non_negative(d.get("balance", 0), f"debts[{idx}].balance"))
        apr = _require_non_negative(d.get("apr_pct", 0), f"debts[{idx}].apr_pct", default="0")
        min_p = quantize_currency(_require_non_negative(d.get("min_payment", 0), f"debts[{idx}].min_payment"))
        debt_type = str(d.get("debt_type") or "other").lower()
        debts.append({
            "id": debt_id,
            "name": name,
            "balance": bal,
            "apr_pct": apr,
            "min_payment": min_p,
            "debt_type": debt_type,
        })

    if not debts or all(d["balance"] == Decimal("0.00") for d in debts):
        empty_strat = {
            "total_months": 0,
            "debt_free": True,
            "capped_at_600": False,
            "total_interest_paid": "0.00",
            "total_principal_paid": "0.00",
            "total_paid": "0.00",
            "ending_balance": "0.00",
            "payoff_order": [d["id"] for d in debts],
            "payoff_month_by_debt": {d["id"]: 0 for d in debts},
            "debt_timelines": [],
            "interest_saved_vs_baseline": "0.00",
            "months_saved_vs_baseline": 0,
        }
        return {
            "extra_monthly_budget": str(extra_budget),
            "total_initial_balance": "0.00",
            "total_monthly_minimums": "0.00",
            "strategies": {
                "baseline": {**empty_strat, "strategy": "baseline"},
                "avalanche": {**empty_strat, "strategy": "avalanche"},
                "snowball": {**empty_strat, "strategy": "snowball"},
                "cashflow_index": {**empty_strat, "strategy": "cashflow_index"},
            },
            "recommended_strategy": "none",
            "explanation": "No active debt balances to simulate.",
        }

    strategy_names = ("baseline", "avalanche", "snowball", "cashflow_index")
    results = {name: _simulate_single_strategy(debts, extra_budget, name) for name in strategy_names}

    base_interest = to_decimal(results["baseline"]["total_interest_paid"])
    base_months = int(results["baseline"]["total_months"])

    for name in strategy_names:
        s_interest = to_decimal(results[name]["total_interest_paid"])
        s_months = int(results[name]["total_months"])
        results[name]["interest_saved_vs_baseline"] = str(quantize_currency(max(Decimal("0.00"), base_interest - s_interest)))
        results[name]["months_saved_vs_baseline"] = max(0, base_months - s_months)

    # Pick recommended strategy among accelerated strategies
    accelerated = ("avalanche", "cashflow_index", "snowball")
    priority_rank = {"avalanche": 0, "cashflow_index": 1, "snowball": 2}
    best_name = min(
        accelerated,
        key=lambda n: (
            to_decimal(results[n]["total_interest_paid"]),
            int(results[n]["total_months"]),
            priority_rank[n],
        ),
    )

    best_saved = to_decimal(results[best_name]["interest_saved_vs_baseline"])
    best_months_saved = int(results[best_name]["months_saved_vs_baseline"])
    snowball_interest = to_decimal(results["snowball"]["total_interest_paid"])
    avalanche_vs_snowball = max(Decimal("0.00"), snowball_interest - to_decimal(results[best_name]["total_interest_paid"]))

    if best_name == "avalanche" and avalanche_vs_snowball > Decimal("0.00"):
        explanation = (
            f"Avalanche saves ₹{best_saved:,.2f} in interest and {best_months_saved} months vs baseline "
            f"(saving ₹{avalanche_vs_snowball:,.2f} more interest than Snowball)."
        )
    else:
        explanation = (
            f"{best_name.replace('_', ' ').title()} saves ₹{best_saved:,.2f} in interest "
            f"and {best_months_saved} months vs baseline."
        )
    if results["baseline"]["capped_at_600"]:
        explanation += " Note: baseline minimum payments alone do not clear all debt within 600 months."

    total_initial_balance = quantize_currency(sum((d["balance"] for d in debts), Decimal("0.00")))
    total_monthly_minimums = quantize_currency(sum((d["min_payment"] for d in debts if d["balance"] > Decimal("0.00")), Decimal("0.00")))

    return {
        "extra_monthly_budget": str(extra_budget),
        "total_initial_balance": str(total_initial_balance),
        "total_monthly_minimums": str(total_monthly_minimums),
        "strategies": results,
        "recommended_strategy": best_name,
        "explanation": explanation,
    }


def analyze_prepay_vs_invest(arb_input: Dict[str, Any]) -> Dict[str, Any]:
    """
    Prepayment vs Invest Arbitrage Analyzer.
    Compares after-tax loan cost (with Indian Sec 24(b) up to ₹2,00,000 when tax_regime == 'old'
    and is_home_loan == True) against post-tax investment return over horizon_years.
    """
    surplus = quantize_currency(_require_non_negative(arb_input.get("surplus_amount", 0), "surplus_amount"))
    loan_apr = _require_non_negative(arb_input.get("loan_apr_pct", 0), "loan_apr_pct")
    expected_return = _require_non_negative(
        arb_input.get("expected_investment_return_pct", 0),
        "expected_investment_return_pct",
    )
    is_home_loan = bool(arb_input.get("is_home_loan", False))
    tax_regime = str(arb_input.get("tax_regime") or "new").strip().lower()
    if tax_regime not in ("old", "new"):
        raise InvalidFinancialDataError(f"tax_regime must be 'old' or 'new' (received '{tax_regime}')")

    marginal_tax_pct = _require_non_negative(
        arb_input.get("marginal_tax_rate_pct", DEFAULT_MARGINAL_TAX_PCT),
        "marginal_tax_rate_pct",
        default=str(DEFAULT_MARGINAL_TAX_PCT),
    )

    raw_horizon = arb_input.get("horizon_years", 5)
    try:
        horizon_years = int(raw_horizon)
    except (TypeError, ValueError):
        raise InvalidFinancialDataError(f"Invalid horizon_years: {raw_horizon}")
    if horizon_years <= 0:
        raise OutOfRangeFinancialValueError(f"horizon_years must be > 0 (received {horizon_years})")

    # 1. After-tax loan cost factoring Sec 24(b) ₹2,00,000 cap
    sec24b_applicable = is_home_loan and tax_regime == "old" and marginal_tax_pct > Decimal("0")
    annual_tax_shield_lost = Decimal("0.00")
    after_tax_loan_pct = loan_apr

    if sec24b_applicable and surplus > Decimal("0.00") and loan_apr > Decimal("0"):
        saved_annual_interest = surplus * (loan_apr / Decimal("100"))
        raw_annual_interest = arb_input.get("annual_home_loan_interest")
        raw_loan_bal = arb_input.get("loan_balance")

        if raw_annual_interest is not None:
            current_annual_interest = _require_non_negative(raw_annual_interest, "annual_home_loan_interest")
        elif raw_loan_bal is not None:
            loan_bal = _require_non_negative(raw_loan_bal, "loan_balance")
            current_annual_interest = loan_bal * (loan_apr / Decimal("100"))
        else:
            current_annual_interest = saved_annual_interest

        shielded_before = min(current_annual_interest, SEC_24B_MAX_DEDUCTION)
        remaining_interest = max(Decimal("0.00"), current_annual_interest - saved_annual_interest)
        shielded_after = min(remaining_interest, SEC_24B_MAX_DEDUCTION)
        shield_reduction = max(Decimal("0.00"), shielded_before - shielded_after)

        annual_tax_shield_lost = quantize_currency(shield_reduction * (marginal_tax_pct / Decimal("100")))
        effective_annual_interest_saved = saved_annual_interest - annual_tax_shield_lost
        after_tax_loan_pct = (effective_annual_interest_saved / surplus) * Decimal("100")

    # 2. Post-tax investment return
    inv_tax_type = str(arb_input.get("investment_tax_type") or "ltcg_equity").strip().lower()
    raw_inv_tax_rate = arb_input.get("investment_tax_rate_pct")
    if raw_inv_tax_rate is not None:
        inv_tax_pct = _require_non_negative(raw_inv_tax_rate, "investment_tax_rate_pct")
    elif inv_tax_type == "ltcg_equity":
        inv_tax_pct = DEFAULT_LTCG_EQUITY_TAX_PCT
    elif inv_tax_type in ("slab", "debt_mf"):
        inv_tax_pct = marginal_tax_pct
    elif inv_tax_type == "tax_free":
        inv_tax_pct = Decimal("0")
    else:
        inv_tax_pct = DEFAULT_LTCG_EQUITY_TAX_PCT

    ltcg_exemption = quantize_currency(
        _require_non_negative(arb_input.get("ltcg_exemption_remaining", 0), "ltcg_exemption_remaining", default="0")
    )

    if surplus > Decimal("0.00"):
        r_inv = expected_return / Decimal("100")
        fv_pre = surplus * ((Decimal("1") + r_inv) ** horizon_years)
        gross_gain = max(Decimal("0.00"), fv_pre - surplus)
        taxable_gain = max(Decimal("0.00"), gross_gain - ltcg_exemption) if inv_tax_type == "ltcg_equity" else gross_gain
        inv_tax = taxable_gain * (inv_tax_pct / Decimal("100"))
        invest_net_gain = quantize_currency(gross_gain - inv_tax)

        # Post-tax effective annualized CAGR using exact Decimal exponentiation
        net_multiple = (surplus + invest_net_gain) / surplus
        if net_multiple > Decimal("0") and horizon_years > 0:
            post_tax_inv_pct = ((net_multiple.ln() / Decimal(horizon_years)).exp() - Decimal("1")) * Decimal("100")
        else:
            post_tax_inv_pct = Decimal("0")

        r_loan_net = after_tax_loan_pct / Decimal("100")
        prepay_net_saving = quantize_currency(surplus * (((Decimal("1") + r_loan_net) ** horizon_years) - Decimal("1")))
    else:
        invest_net_gain = Decimal("0.00")
        prepay_net_saving = Decimal("0.00")
        post_tax_inv_pct = expected_return * (Decimal("1") - inv_tax_pct / Decimal("100"))

    signed_invest_advantage = quantize_currency(invest_net_gain - prepay_net_saving)
    net_rupee_advantage = quantize_currency(abs(signed_invest_advantage))
    spread_pct = post_tax_inv_pct - after_tax_loan_pct

    if spread_pct <= Decimal("-1.0"):
        recommendation = "PREPAY_DEBT"
    elif spread_pct >= Decimal("2.0"):
        recommendation = "INVEST_SURPLUS"
    else:
        recommendation = "SPLIT"

    return {
        "surplus_amount": str(surplus),
        "horizon_years": horizon_years,
        "loan_apr_pct": float(quantize_rate(loan_apr)),
        "after_tax_loan_cost_pct": float(quantize_rate(after_tax_loan_pct)),
        "sec24b_shield_applied": sec24b_applicable,
        "sec24b_annual_tax_shield_lost": str(annual_tax_shield_lost),
        "expected_investment_return_pct": float(quantize_rate(expected_return)),
        "investment_tax_type": inv_tax_type,
        "investment_tax_rate_pct": float(quantize_rate(inv_tax_pct)),
        "post_tax_investment_return_pct": float(quantize_rate(post_tax_inv_pct)),
        "rate_spread_pct": float(quantize_rate(spread_pct)),
        "prepay_net_saving": str(prepay_net_saving),
        "invest_net_gain": str(invest_net_gain),
        "signed_invest_advantage": str(signed_invest_advantage),
        "net_rupee_advantage": str(net_rupee_advantage),
        "recommendation": recommendation,
    }


def _simulate_cc_min_due(
    outstanding: Decimal,
    apr_pct: Decimal,
    gst_pct: Decimal,
    min_due_pct: Decimal,
    min_due_floor: Decimal,
) -> Dict[str, Any]:
    """Simulates credit card payoff when paying only 5% minimum due (floor ₹200) with 18% GST on interest."""
    balance = quantize_currency(outstanding)
    month = 0
    total_base_interest = Decimal("0.00")
    total_gst = Decimal("0.00")
    total_paid = Decimal("0.00")

    while balance > Decimal("0.00") and month < MAX_SIMULATION_MONTHS:
        month += 1
        base_interest = _monthly_interest(balance, apr_pct)
        gst = quantize_currency(base_interest * (gst_pct / Decimal("100")))
        finance_charge = base_interest + gst
        total_due = balance + finance_charge

        raw_mad = quantize_currency(total_due * (min_due_pct / Decimal("100")))
        payment = min(total_due, max(min_due_floor, raw_mad))

        total_base_interest += base_interest
        total_gst += gst
        total_paid += payment
        balance = total_due - payment

    return {
        "months": month,
        "total_base_interest": quantize_currency(total_base_interest),
        "total_gst": quantize_currency(total_gst),
        "total_finance_cost": quantize_currency(total_base_interest + total_gst),
        "total_paid": quantize_currency(total_paid),
        "ending_balance": quantize_currency(balance),
        "capped_at_600": balance > Decimal("0.00"),
    }


def analyze_credit_cards(raw_cards: List[Dict[str, Any]]) -> Dict[str, Any]:
    """
    Credit Card Revolving Trap & Utilization Optimizer.
    Computes effective APR with 18% GST on finance charges, 5% min-due (floor ₹200)
    revolving cost, and exact pre-statement paydown to hit 30% and 10% utilization.
    """
    cards_out: List[Dict[str, Any]] = []
    total_limit = Decimal("0.00")
    total_outstanding = Decimal("0.00")
    total_paydown_30 = Decimal("0.00")
    total_paydown_10 = Decimal("0.00")
    total_revolving_finance_cost = Decimal("0.00")

    for idx, c in enumerate(raw_cards):
        card_id = str(c.get("id") or f"card_{idx + 1}")
        name = str(c.get("name") or card_id)
        credit_limit = quantize_currency(_require_non_negative(c.get("credit_limit", 0), f"credit_cards[{idx}].credit_limit"))
        outstanding = quantize_currency(_require_non_negative(c.get("outstanding", 0), f"credit_cards[{idx}].outstanding"))
        apr_pct = _require_non_negative(c.get("apr_pct", DEFAULT_CC_APR_PCT), f"credit_cards[{idx}].apr_pct", default=str(DEFAULT_CC_APR_PCT))
        gst_pct = _require_non_negative(c.get("gst_on_interest_pct", DEFAULT_CC_GST_PCT), f"credit_cards[{idx}].gst_on_interest_pct", default=str(DEFAULT_CC_GST_PCT))
        min_due_pct = _require_non_negative(c.get("min_due_pct", DEFAULT_CC_MIN_DUE_PCT), f"credit_cards[{idx}].min_due_pct", default=str(DEFAULT_CC_MIN_DUE_PCT))
        min_due_floor = quantize_currency(_require_non_negative(c.get("min_due_floor", DEFAULT_CC_MIN_DUE_FLOOR), f"credit_cards[{idx}].min_due_floor", default=str(DEFAULT_CC_MIN_DUE_FLOOR)))

        gst_mult = Decimal("1") + (gst_pct / Decimal("100"))
        effective_apr_with_gst = apr_pct * gst_mult
        effective_monthly_rate_pct = (apr_pct / Decimal("12")) * gst_mult
        monthly_dec = effective_monthly_rate_pct / Decimal("100")
        effective_ear_with_gst = (((Decimal("1") + monthly_dec) ** 12) - Decimal("1")) * Decimal("100")

        revolving = _simulate_cc_min_due(outstanding, apr_pct, gst_pct, min_due_pct, min_due_floor)

        util_pct = safe_percentage(outstanding, credit_limit) if credit_limit > Decimal("0.00") else Decimal("0.00")
        if util_pct > Decimal("70"):
            util_level = "high"
        elif util_pct > Decimal("30"):
            util_level = "moderate"
        else:
            util_level = "low"

        target_30 = quantize_currency(credit_limit * Decimal("0.30"))
        target_10 = quantize_currency(credit_limit * Decimal("0.10"))
        paydown_30 = max(Decimal("0.00"), outstanding - target_30)
        paydown_10 = max(Decimal("0.00"), outstanding - target_10)

        total_limit += credit_limit
        total_outstanding += outstanding
        total_paydown_30 += paydown_30
        total_paydown_10 += paydown_10
        total_revolving_finance_cost += revolving["total_finance_cost"]

        cards_out.append({
            "id": card_id,
            "name": name,
            "credit_limit": str(credit_limit),
            "outstanding": str(outstanding),
            "apr_pct": float(quantize_rate(apr_pct)),
            "gst_on_interest_pct": float(quantize_rate(gst_pct)),
            "effective_apr_with_gst_pct": float(quantize_rate(effective_apr_with_gst)),
            "effective_ear_with_gst_pct": float(quantize_rate(effective_ear_with_gst)),
            "effective_monthly_rate_pct": float(quantize_rate(effective_monthly_rate_pct)),
            "utilization_pct": float(util_pct),
            "utilization_level": util_level,
            "paydown_for_30_pct": str(quantize_currency(paydown_30)),
            "paydown_for_10_pct": str(quantize_currency(paydown_10)),
            "min_due_payoff_months": revolving["months"],
            "min_due_total_base_interest": str(revolving["total_base_interest"]),
            "min_due_total_gst": str(revolving["total_gst"]),
            "min_due_total_finance_cost": str(revolving["total_finance_cost"]),
            "min_due_total_paid": str(revolving["total_paid"]),
            "min_due_capped_at_600": revolving["capped_at_600"],
        })

    agg_util_pct = safe_percentage(total_outstanding, total_limit) if total_limit > Decimal("0.00") else Decimal("0.00")

    return {
        "cards_count": len(cards_out),
        "total_credit_limit": str(quantize_currency(total_limit)),
        "total_outstanding": str(quantize_currency(total_outstanding)),
        "aggregate_utilization_pct": float(agg_util_pct),
        "total_paydown_for_30_pct": str(quantize_currency(total_paydown_30)),
        "total_paydown_for_10_pct": str(quantize_currency(total_paydown_10)),
        "total_revolving_finance_cost": str(quantize_currency(total_revolving_finance_cost)),
        "cards": cards_out,
    }


def calculate_foir_metrics(total_monthly_emis: Any, monthly_net_income: Any) -> Dict[str, Any]:
    """
    Computes Fixed Obligations to Income Ratio (FOIR / DTI) and risk band:
    HEALTHY <= 35%, MODERATE <= 50%, STRESSED > 50%.
    """
    emis = quantize_currency(_require_non_negative(total_monthly_emis, "total_monthly_emis", default="0"))
    income = quantize_currency(_require_non_negative(monthly_net_income, "monthly_net_income", default="0"))

    if income == Decimal("0.00"):
        if emis == Decimal("0.00"):
            return {
                "total_monthly_emis": "0.00",
                "monthly_net_income": "0.00",
                "foir_pct": 0.0,
                "risk_band": "HEALTHY",
                "remaining_disposable_income": "0.00",
                "max_healthy_emi_headroom": "0.00",
            }
        return {
            "total_monthly_emis": str(emis),
            "monthly_net_income": "0.00",
            "foir_pct": None,
            "risk_band": "STRESSED",
            "remaining_disposable_income": str(quantize_currency(-emis)),
            "max_healthy_emi_headroom": "0.00",
            "note": "Zero monthly net income with active EMI obligations.",
        }

    foir_pct = safe_percentage(emis, income)
    exact_ratio_pct = (emis * Decimal("100")) / income
    if exact_ratio_pct <= Decimal("35"):
        risk_band = "HEALTHY"
    elif exact_ratio_pct <= Decimal("50"):
        risk_band = "MODERATE"
    else:
        risk_band = "STRESSED"

    disposable = quantize_currency(income - emis)
    healthy_cap = quantize_currency(income * Decimal("0.35"))
    headroom = quantize_currency(max(Decimal("0.00"), healthy_cap - emis))

    return {
        "total_monthly_emis": str(emis),
        "monthly_net_income": str(income),
        "foir_pct": float(foir_pct),
        "risk_band": risk_band,
        "remaining_disposable_income": str(disposable),
        "max_healthy_emi_headroom": str(headroom),
    }


class DebtOptimizationEngine(BaseCalculator):
    """
    Institutional Debt & Liability Optimization Engine.
    """

    CALCULATION_TYPE = "DEBT_OPTIMIZATION"
    ENGINE_VERSION = "1.0.0"

    def calculate(self, inputs: Dict[str, Any], context: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        currency = validate_currency_code(inputs.get("currency") or DEFAULT_CURRENCY)

        # 1. Reducing-Balance EMI & Amortization
        loan_cfg = inputs.get("loan")
        if loan_cfg is None and inputs.get("principal") is not None:
            loan_cfg = {
                "principal": inputs.get("principal"),
                "apr_pct": inputs.get("apr_pct", 0),
                "tenure_months": inputs.get("tenure_months"),
                "emi": inputs.get("emi"),
                "extra_monthly_prepayment": inputs.get("extra_monthly_prepayment", 0),
                "lump_sum_prepayments": inputs.get("lump_sum_prepayments"),
                "include_schedule": inputs.get("include_schedule", True),
            }
        amortization = calculate_amortization(loan_cfg) if loan_cfg is not None else None

        # 2. Multi-Debt Payoff Simulator
        raw_debts = inputs.get("debts")
        payoff_simulation = (
            simulate_multi_debt_payoff(raw_debts, inputs.get("extra_monthly_budget", 0))
            if raw_debts is not None
            else None
        )

        # 3. Prepayment vs Invest Arbitrage
        arb_cfg = inputs.get("arbitrage")
        prepay_vs_invest = analyze_prepay_vs_invest(arb_cfg) if arb_cfg is not None else None

        # 4. Credit Card Revolving Trap & Utilization Optimizer
        raw_cards = inputs.get("credit_cards")
        credit_card_analysis = analyze_credit_cards(raw_cards) if raw_cards is not None else None

        # 5. FOIR / DTI Health Metrics
        foir_metrics: Optional[Dict[str, Any]] = None
        if inputs.get("monthly_net_income") is not None or inputs.get("total_monthly_emis") is not None:
            if inputs.get("total_monthly_emis") is not None:
                emis_val: Any = inputs.get("total_monthly_emis")
            elif payoff_simulation is not None:
                emis_val = payoff_simulation["total_monthly_minimums"]
            elif amortization is not None:
                emis_val = amortization["monthly_emi"]
            else:
                emis_val = "0.00"
            foir_metrics = calculate_foir_metrics(emis_val, inputs.get("monthly_net_income", 0))

        # Summary aggregation
        total_debt = Decimal("0.00")
        weighted_apr_num = Decimal("0.00")

        if raw_debts:
            for d in raw_debts:
                bal = quantize_currency(_require_non_negative(d.get("balance", 0), "debt.balance"))
                apr = _require_non_negative(d.get("apr_pct", 0), "debt.apr_pct", default="0")
                total_debt += bal
                weighted_apr_num += bal * apr
        elif credit_card_analysis is not None:
            for c in credit_card_analysis["cards"]:
                bal = to_decimal(c["outstanding"])
                apr = to_decimal(c["apr_pct"])
                total_debt += bal
                weighted_apr_num += bal * apr
        elif amortization is not None:
            total_debt = to_decimal(amortization["principal"])
            weighted_apr_num = total_debt * to_decimal(amortization["apr_pct"])

        weighted_avg_apr = (
            float(quantize_rate(weighted_apr_num / total_debt))
            if total_debt > Decimal("0.00")
            else 0.0
        )

        return {
            "currency": currency,
            "amortization": amortization,
            "payoff_simulation": payoff_simulation,
            "prepay_vs_invest": prepay_vs_invest,
            "credit_card_analysis": credit_card_analysis,
            "foir_metrics": foir_metrics,
            "summary": {
                "total_debt_outstanding": str(quantize_currency(total_debt)),
                "weighted_average_apr_pct": weighted_avg_apr,
                "recommended_strategy": payoff_simulation["recommended_strategy"] if payoff_simulation else None,
                "arbitrage_recommendation": prepay_vs_invest["recommendation"] if prepay_vs_invest else None,
                "foir_risk_band": foir_metrics["risk_band"] if foir_metrics else None,
            },
        }

    def summarize_result(self, result: Any) -> Dict[str, Any]:
        if isinstance(result, dict) and isinstance(result.get("summary"), dict):
            return {k: str(v) for k, v in result["summary"].items() if v is not None}
        return {}
