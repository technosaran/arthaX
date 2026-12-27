"""
Financial Calculation Engine - Deterministic Financial Health Score Engine
Computes a transparent, explainable 0-100 Financial Health Score across 7 weighted
dimensions without fabricating missing inputs or returning opaque AI-only scores.
"""

import math
from decimal import Decimal
from typing import Any, Dict, List, Optional, Tuple

from ..core.base_calculator import BaseCalculator
from ..core.precision import (
    DEFAULT_CURRENCY,
    quantize_currency,
    to_decimal,
)
from ..core.validators import validate_currency_code


COMPONENT_WEIGHTS: Dict[str, int] = {
    "savings_rate": 20,
    "debt_to_income": 15,
    "emergency_fund": 20,
    "liquidity": 10,
    "diversification": 15,
    "expense_stability": 10,
    "obligations_utilization": 10,
}


def _clamp_score(val: float) -> float:
    return round(max(0.0, min(100.0, val)), 1)


def _grade_for_score(score: float) -> str:
    if score >= 80.0:
        return "EXCELLENT"
    if score >= 65.0:
        return "STRONG"
    if score >= 50.0:
        return "FAIR"
    if score >= 35.0:
        return "NEEDS_ATTENTION"
    return "CRITICAL"


class HealthScoreEngine(BaseCalculator):
    """
    Transparent, deterministic Financial Health Score engine.
    Each component reports its raw metric, normalized 0-100 sub-score, weight,
    completeness status ('OBSERVED' or 'MISSING'), and human-readable explanation.
    """

    CALCULATION_TYPE = "FINANCIAL_HEALTH_SCORE"
    ENGINE_VERSION = "1.0.0"
    FORMULA_VERSION = "1.0.0"

    def calculate(self, inputs: Dict[str, Any], context: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        currency = validate_currency_code(inputs.get("currency") or DEFAULT_CURRENCY)

        monthly_income = inputs.get("monthly_income")
        monthly_expense = inputs.get("monthly_expense")
        monthly_emi = inputs.get("monthly_emi_obligations")
        liquid_cash = inputs.get("liquid_cash")
        total_assets = inputs.get("total_assets")
        total_liabilities = inputs.get("total_liabilities")
        hhi_score = inputs.get("hhi_score")
        asset_sleeves_count = inputs.get("asset_sleeves_count")
        monthly_expense_history = inputs.get("monthly_expense_history")
        credit_limit = inputs.get("credit_limit")
        credit_used = inputs.get("credit_used")
        upcoming_obligations_30d = inputs.get("upcoming_obligations_30d")
        passive_income_monthly = inputs.get("passive_income_monthly")

        previous_score = inputs.get("previous_score")

        components: List[Dict[str, Any]] = []
        positive_drivers: List[str] = []
        negative_drivers: List[str] = []
        action_items: List[str] = []

        inc_dec = to_decimal(monthly_income) if monthly_income is not None else None
        exp_dec = to_decimal(monthly_expense) if monthly_expense is not None else None
        emi_dec = to_decimal(monthly_emi) if monthly_emi is not None else None
        liq_dec = to_decimal(liquid_cash) if liquid_cash is not None else None
        assets_dec = to_decimal(total_assets) if total_assets is not None else None
        liab_dec = to_decimal(total_liabilities) if total_liabilities is not None else None

        # 1. Savings Rate (weight 20)
        if inc_dec is not None and exp_dec is not None and inc_dec > Decimal("0"):
            savings_rate_pct = float(((inc_dec - exp_dec) / inc_dec) * Decimal("100"))
            if savings_rate_pct >= 30.0:
                sr_score = 90.0 + min(10.0, (savings_rate_pct - 30.0) * 0.5)
            elif savings_rate_pct >= 20.0:
                sr_score = 75.0 + (savings_rate_pct - 20.0) * 1.5
            elif savings_rate_pct >= 10.0:
                sr_score = 55.0 + (savings_rate_pct - 10.0) * 2.0
            elif savings_rate_pct >= 0.0:
                sr_score = 25.0 + savings_rate_pct * 3.0
            else:
                sr_score = max(0.0, 25.0 + savings_rate_pct * 1.0)
            sr_score = _clamp_score(sr_score)
            sr_status = "OBSERVED"
            sr_reason = f"Monthly savings rate is {savings_rate_pct:.1f}% (target >= 20%)."
            if savings_rate_pct >= 20.0:
                positive_drivers.append(f"Strong savings rate of {savings_rate_pct:.1f}%")
            else:
                negative_drivers.append(f"Low savings rate of {savings_rate_pct:.1f}% (<20% target)")
                action_items.append("Increase monthly surplus toward >=20% savings rate by trimming discretionary spend.")
        else:
            savings_rate_pct = None
            sr_score = None
            sr_status = "MISSING"
            sr_reason = "Requires positive monthly income and monthly expense."

        components.append({
            "key": "savings_rate",
            "label": "Savings Rate",
            "weight": COMPONENT_WEIGHTS["savings_rate"],
            "score": sr_score,
            "metric_value": round(savings_rate_pct, 2) if savings_rate_pct is not None else None,
            "metric_unit": "%",
            "status": sr_status,
            "explanation": sr_reason,
        })

        # 2. Debt-to-Income / FOIR (weight 15)
        if inc_dec is not None and inc_dec > Decimal("0") and emi_dec is not None:
            dti_pct = float((max(Decimal("0"), emi_dec) / inc_dec) * Decimal("100"))
            if dti_pct <= 15.0:
                dti_score = 95.0 - (dti_pct * 0.3)
            elif dti_pct <= 35.0:
                dti_score = 90.0 - (dti_pct - 15.0) * 1.25
            elif dti_pct <= 50.0:
                dti_score = 65.0 - (dti_pct - 35.0) * 2.0
            else:
                dti_score = max(0.0, 35.0 - (dti_pct - 50.0) * 1.0)
            dti_score = _clamp_score(dti_score)
            dti_status = "OBSERVED"
            dti_reason = f"Debt/EMI obligations consume {dti_pct:.1f}% of monthly income (safe threshold <= 35%)."
            if dti_pct <= 30.0:
                positive_drivers.append(f"Healthy debt-to-income ratio ({dti_pct:.1f}%)")
            elif dti_pct > 40.0:
                negative_drivers.append(f"Elevated EMI burden at {dti_pct:.1f}% of income")
                action_items.append("Prioritize high-APR debt paydown or refinancing to keep FOIR below 35%.")
        elif liab_dec is not None and liab_dec == Decimal("0") and inc_dec is not None and inc_dec > Decimal("0"):
            dti_pct = 0.0
            dti_score = 100.0
            dti_status = "OBSERVED"
            dti_reason = "Zero debt liabilities reported against positive income."
            positive_drivers.append("Debt-free balance sheet (0% FOIR)")
        else:
            dti_pct = None
            dti_score = None
            dti_status = "MISSING"
            dti_reason = "Requires monthly income and EMI / liability obligation data."

        components.append({
            "key": "debt_to_income",
            "label": "Debt-to-Income Ratio",
            "weight": COMPONENT_WEIGHTS["debt_to_income"],
            "score": dti_score,
            "metric_value": round(dti_pct, 2) if dti_pct is not None else None,
            "metric_unit": "%",
            "status": dti_status,
            "explanation": dti_reason,
        })

        # 3. Emergency Fund Coverage (weight 20)
        if liq_dec is not None and exp_dec is not None and exp_dec > Decimal("0"):
            runway_months = float(max(Decimal("0"), liq_dec) / exp_dec)
            if runway_months >= 6.0:
                ef_score = 90.0 + min(10.0, (runway_months - 6.0) * 1.5)
            elif runway_months >= 3.0:
                ef_score = 60.0 + (runway_months - 3.0) * 10.0
            else:
                ef_score = runway_months * 20.0
            ef_score = _clamp_score(ef_score)
            ef_status = "OBSERVED"
            ef_reason = f"Liquid cash covers {runway_months:.1f} months of expenses (target >= 6 months)."
            if runway_months >= 6.0:
                positive_drivers.append(f"Solid {runway_months:.1f}-month emergency runway")
            else:
                negative_drivers.append(f"Emergency fund covers only {runway_months:.1f} months (<6m target)")
                action_items.append("Build liquid savings/overnight reserves to at least 6 months of essential burn.")
        else:
            runway_months = None
            ef_score = None
            ef_status = "MISSING"
            ef_reason = "Requires liquid cash balance and monthly expense baseline."

        components.append({
            "key": "emergency_fund",
            "label": "Emergency Fund Coverage",
            "weight": COMPONENT_WEIGHTS["emergency_fund"],
            "score": ef_score,
            "metric_value": round(runway_months, 2) if runway_months is not None else None,
            "metric_unit": "months",
            "status": ef_status,
            "explanation": ef_reason,
        })

        # 4. Liquidity Ratio (weight 10)
        if liq_dec is not None and assets_dec is not None and assets_dec > Decimal("0"):
            liq_pct = float((max(Decimal("0"), liq_dec) / assets_dec) * Decimal("100"))
            # Sweet spot 10% - 35% liquid; <5% illiquid; >70% excessive cash drag
            if 10.0 <= liq_pct <= 35.0:
                liq_score = 95.0
            elif 5.0 <= liq_pct < 10.0:
                liq_score = 70.0 + (liq_pct - 5.0) * 5.0
            elif liq_pct < 5.0:
                liq_score = max(15.0, liq_pct * 14.0)
            elif 35.0 < liq_pct <= 60.0:
                liq_score = 95.0 - (liq_pct - 35.0) * 0.8
            else:
                liq_score = max(45.0, 75.0 - (liq_pct - 60.0) * 0.75)
            liq_score = _clamp_score(liq_score)
            liq_status = "OBSERVED"
            liq_reason = f"Liquid assets represent {liq_pct:.1f}% of total assets (balanced target 10%-35%)."
            if liq_pct < 5.0:
                negative_drivers.append(f"Low asset liquidity ({liq_pct:.1f}% liquid)")
            elif liq_pct > 65.0:
                action_items.append("Deploy surplus idle cash above emergency needs into productive inflation-beating assets.")
        else:
            liq_pct = None
            liq_score = None
            liq_status = "MISSING"
            liq_reason = "Requires liquid cash and total assets."

        components.append({
            "key": "liquidity",
            "label": "Portfolio Liquidity",
            "weight": COMPONENT_WEIGHTS["liquidity"],
            "score": liq_score,
            "metric_value": round(liq_pct, 2) if liq_pct is not None else None,
            "metric_unit": "%",
            "status": liq_status,
            "explanation": liq_reason,
        })

        # 5. Investment Diversification (weight 15)
        if hhi_score is not None:
            hhi_val = max(0.0, min(10000.0, float(hhi_score)))
            # HHI <= 1500 -> 90..100, 1500..2500 -> 70..90, >2500 -> drops toward 20
            if hhi_val <= 1500.0:
                div_score = 90.0 + ((1500.0 - hhi_val) / 1500.0) * 10.0
            elif hhi_val <= 2500.0:
                div_score = 70.0 + ((2500.0 - hhi_val) / 1000.0) * 20.0
            else:
                div_score = max(15.0, 70.0 - ((hhi_val - 2500.0) / 7500.0) * 55.0)
            if asset_sleeves_count is not None and int(asset_sleeves_count) >= 3:
                div_score = min(100.0, div_score + 5.0)
            div_score = _clamp_score(div_score)
            div_status = "OBSERVED"
            div_reason = f"Portfolio HHI is {hhi_val:.0f} (<1500 diversified, >2500 concentrated)."
            if hhi_val < 1500.0:
                positive_drivers.append(f"Well-diversified investments (HHI {hhi_val:.0f})")
            elif hhi_val > 2500.0:
                negative_drivers.append(f"Concentrated portfolio exposure (HHI {hhi_val:.0f})")
                action_items.append("Rebalance new inflows across underrepresented sleeves to reduce concentration risk.")
        elif asset_sleeves_count is not None and int(asset_sleeves_count) > 0:
            sleeves_n = int(asset_sleeves_count)
            div_score = _clamp_score(min(95.0, 35.0 + sleeves_n * 18.0))
            div_status = "OBSERVED"
            div_reason = f"Investments span {sleeves_n} distinct asset sleeve(s)."
            hhi_val = None
        else:
            hhi_val = None
            div_score = None
            div_status = "MISSING"
            div_reason = "Requires portfolio HHI score or asset sleeve count."

        components.append({
            "key": "diversification",
            "label": "Investment Diversification",
            "weight": COMPONENT_WEIGHTS["diversification"],
            "score": div_score,
            "metric_value": round(hhi_val, 1) if hhi_val is not None else (int(asset_sleeves_count) if asset_sleeves_count is not None else None),
            "metric_unit": "HHI" if hhi_val is not None else "sleeves",
            "status": div_status,
            "explanation": div_reason,
        })

        # 6. Expense Stability (weight 10)
        if isinstance(monthly_expense_history, list) and len(monthly_expense_history) >= 3:
            vals = [float(to_decimal(v)) for v in monthly_expense_history if to_decimal(v) >= Decimal("0")]
            if len(vals) >= 3:
                mean_v = sum(vals) / len(vals)
                if mean_v > 0:
                    var_v = sum((x - mean_v) ** 2 for x in vals) / len(vals)
                    cv_pct = ((var_v ** 0.5) / mean_v) * 100.0
                    # CV <= 15% very stable (95), 15-35% moderate (70-90), >50% volatile
                    if cv_pct <= 15.0:
                        stab_score = 95.0 - cv_pct * 0.3
                    elif cv_pct <= 35.0:
                        stab_score = 90.0 - (cv_pct - 15.0) * 1.25
                    else:
                        stab_score = max(20.0, 65.0 - (cv_pct - 35.0) * 1.0)
                    stab_score = _clamp_score(stab_score)
                    stab_status = "OBSERVED"
                    stab_reason = f"Monthly expense coefficient of variation is {cv_pct:.1f}% over {len(vals)} months."
                    if cv_pct <= 20.0:
                        positive_drivers.append("Consistent monthly spending discipline")
                    elif cv_pct > 35.0:
                        negative_drivers.append(f"Volatile monthly spending (CV {cv_pct:.1f}%)")
                else:
                    cv_pct = 0.0
                    stab_score = 100.0
                    stab_status = "OBSERVED"
                    stab_reason = "Zero variable expenses recorded."
            else:
                cv_pct = None
                stab_score = None
                stab_status = "MISSING"
                stab_reason = "Requires at least 3 months of expense history."
        else:
            cv_pct = None
            stab_score = None
            stab_status = "MISSING"
            stab_reason = "Requires at least 3 months of expense history."

        components.append({
            "key": "expense_stability",
            "label": "Expense Stability",
            "weight": COMPONENT_WEIGHTS["expense_stability"],
            "score": stab_score,
            "metric_value": round(cv_pct, 2) if cv_pct is not None else None,
            "metric_unit": "CV %",
            "status": stab_status,
            "explanation": stab_reason,
        })

        # 7. Financial Obligations & Credit Utilization (weight 10)
        if credit_limit is not None and to_decimal(credit_limit) > Decimal("0") and credit_used is not None:
            lim_dec = to_decimal(credit_limit)
            used_dec = max(Decimal("0"), to_decimal(credit_used))
            util_pct = float((used_dec / lim_dec) * Decimal("100"))
            if util_pct <= 10.0:
                ob_score = 98.0
            elif util_pct <= 30.0:
                ob_score = 95.0 - (util_pct - 10.0) * 0.75
            elif util_pct <= 60.0:
                ob_score = 80.0 - (util_pct - 30.0) * 1.3
            else:
                ob_score = max(10.0, 41.0 - (util_pct - 60.0) * 0.9)
            if upcoming_obligations_30d is not None and liq_dec is not None:
                ob_dec = max(Decimal("0"), to_decimal(upcoming_obligations_30d))
                if ob_dec > liq_dec:
                    ob_score = max(10.0, ob_score - 25.0)
                    negative_drivers.append("30-day upcoming obligations exceed current liquid cash")
                    action_items.append("Ensure liquid balance covers upcoming 30-day bills and EMIs before statement due dates.")
            ob_score = _clamp_score(ob_score)
            ob_status = "OBSERVED"
            ob_reason = f"Credit utilization is {util_pct:.1f}% (recommended < 30%)."
            if util_pct > 30.0:
                negative_drivers.append(f"High credit utilization ({util_pct:.1f}% > 30% threshold)")
                action_items.append("Pay down card balances below 30% utilization before statement cut-off.")
        elif upcoming_obligations_30d is not None and liq_dec is not None:
            ob_dec = max(Decimal("0"), to_decimal(upcoming_obligations_30d))
            cov = float(liq_dec / ob_dec) if ob_dec > Decimal("0") else 3.0
            ob_score = _clamp_score(min(100.0, 50.0 + cov * 25.0) if ob_dec > Decimal("0") else 95.0)
            ob_status = "OBSERVED"
            util_pct = None
            ob_reason = (
                f"Liquid cash covers {cov:.2f}x of 30-day obligations."
                if ob_dec > Decimal("0")
                else "No upcoming 30-day obligations pending."
            )
        else:
            util_pct = None
            ob_score = None
            ob_status = "MISSING"
            ob_reason = "Requires credit limit/utilization or 30-day upcoming obligations."

        components.append({
            "key": "obligations_utilization",
            "label": "Obligations & Credit Utilization",
            "weight": COMPONENT_WEIGHTS["obligations_utilization"],
            "score": ob_score,
            "metric_value": round(util_pct, 2) if util_pct is not None else None,
            "metric_unit": "%" if util_pct is not None else "coverage",
            "status": ob_status,
            "explanation": ob_reason,
        })

        observed = [c for c in components if c["status"] == "OBSERVED" and c["score"] is not None]
        observed_weight = sum(c["weight"] for c in observed)
        total_weight = sum(COMPONENT_WEIGHTS.values())
        completeness_pct = round((observed_weight / total_weight) * 100.0, 1) if total_weight > 0 else 0.0

        if observed_weight > 0:
            weighted_sum = sum(c["score"] * c["weight"] for c in observed)
            overall_score = _clamp_score(weighted_sum / observed_weight)
            grade = _grade_for_score(overall_score)
        else:
            overall_score = None
            grade = "INSUFFICIENT_DATA"

        score_delta: Optional[float] = None
        change_explanation: Optional[str] = None
        safe_prev_score: Optional[float] = None
        if previous_score is not None:
            try:
                cand_prev = float(previous_score)
                if math.isfinite(cand_prev):
                    safe_prev_score = cand_prev
            except (TypeError, ValueError):
                safe_prev_score = None
        if overall_score is not None and safe_prev_score is not None:
            score_delta = round(overall_score - safe_prev_score, 1)
            direction = "improved" if score_delta > 0 else ("declined" if score_delta < 0 else "remained unchanged")
            change_explanation = (
                f"Score {direction} by {abs(score_delta):.1f} points vs previous reading ({safe_prev_score:.1f} -> {overall_score:.1f})."
            )

        passive_income_ratio_pct: Optional[float] = None
        if passive_income_monthly is not None and exp_dec is not None and exp_dec > Decimal("0"):
            pas_val = max(Decimal("0"), to_decimal(passive_income_monthly))
            passive_income_ratio_pct = round(float((pas_val / exp_dec) * Decimal("100")), 2)
            if passive_income_ratio_pct >= 25.0:
                positive_drivers.append(f"Passive income covers {passive_income_ratio_pct:.1f}% of monthly expenses")

        return {
            "currency": currency,
            "overall_score": overall_score,
            "grade": grade,
            "data_completeness_pct": completeness_pct,
            "observed_weight": observed_weight,
            "total_weight": total_weight,
            "previous_score": safe_prev_score,
            "score_delta": score_delta,
            "change_explanation": change_explanation,
            "passive_income_ratio_pct": passive_income_ratio_pct,
            "components": components,
            "positive_drivers": positive_drivers,
            "negative_drivers": negative_drivers,
            "action_items": action_items,
            "methodology": "Deterministic weighted composite across observed financial ratios; missing dimensions are excluded rather than fabricated.",
        }
