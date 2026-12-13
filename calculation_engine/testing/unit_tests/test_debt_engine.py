"""
Unit Tests: Debt Optimization & Liability Intelligence Engine
Tests reducing-balance EMI & amortization, multi-debt payoff simulator,
prepayment vs invest arbitrage (Sec 24(b) & LTCG), credit card revolving trap & utilization,
FOIR/DTI metrics, strict validation, and BaseCalculator integration.
"""

from decimal import Decimal
import pytest

from calculation_engine.core.exceptions import (
    InvalidFinancialDataError,
    OutOfRangeFinancialValueError,
)
from calculation_engine.modules.debt_engine import (
    DebtOptimizationEngine,
    analyze_credit_cards,
    analyze_prepay_vs_invest,
    calculate_amortization,
    calculate_foir_metrics,
    simulate_multi_debt_payoff,
)


@pytest.fixture
def engine():
    return DebtOptimizationEngine()


def test_reducing_balance_emi_and_amortization_invariants():
    # Golden vector: ₹10,00,000 at 9.0% APR for 24 months
    res = calculate_amortization({
        "principal": "1000000.00",
        "apr_pct": "9.0",
        "tenure_months": 24,
    })

    assert res["monthly_emi"] == "45684.74"
    assert res["tenure_months_actual"] == 24
    assert res["capped_at_max_months"] is False
    assert len(res["schedule"]) == 24
    assert res["schedule"][0]["month"] == 1
    assert res["schedule"][0]["opening_balance"] == "1000000.00"
    assert res["schedule"][0]["interest_paid"] == "7500.00"
    assert res["schedule"][-1]["closing_balance"] == "0.00"

    sum_principal = sum(Decimal(r["principal_paid"]) for r in res["schedule"])
    sum_interest = sum(Decimal(r["interest_paid"]) for r in res["schedule"])
    assert sum_principal == Decimal("1000000.00")
    assert str(sum_interest) == res["total_interest"]
    assert Decimal(res["total_payment"]) == sum_principal + sum_interest

    for row in res["schedule"]:
        opening = Decimal(row["opening_balance"])
        principal_paid = Decimal(row["principal_paid"])
        interest_paid = Decimal(row["interest_paid"])
        closing = Decimal(row["closing_balance"])
        total_pmt = Decimal(row["total_payment"])
        assert opening - principal_paid == closing
        assert total_pmt == principal_paid + interest_paid


def test_amortization_with_prepayments_and_zero_apr():
    # Zero APR loan
    zero_apr = calculate_amortization({
        "principal": 120000,
        "apr_pct": 0,
        "tenure_months": 12,
    })
    assert zero_apr["monthly_emi"] == "10000.00"
    assert zero_apr["total_interest"] == "0.00"
    assert zero_apr["tenure_months_actual"] == 12

    # Prepayment (extra monthly + lump sum) reduces tenure & saves interest
    prepay = calculate_amortization({
        "principal": 1000000,
        "apr_pct": 9.0,
        "tenure_months": 24,
        "extra_monthly_prepayment": 5000,
        "lump_sum_prepayments": [{"month": 6, "amount": 100000}],
    })
    assert prepay["tenure_months_actual"] < 24
    assert prepay["months_saved"] == 24 - prepay["tenure_months_actual"]
    assert Decimal(prepay["interest_saved"]) > Decimal("0.00")
    assert prepay["schedule"][-1]["closing_balance"] == "0.00"

    # Explicit EMI mode
    by_emi = calculate_amortization({
        "principal": 100000,
        "apr_pct": 12.0,
        "emi": 5000,
    })
    assert by_emi["monthly_emi"] == "5000.00"
    assert by_emi["tenure_months_actual"] == 23
    assert by_emi["schedule"][-1]["closing_balance"] == "0.00"


def test_amortization_non_amortizing_emi_and_zero_principal():
    zero_p = calculate_amortization({"principal": 0, "apr_pct": 10, "tenure_months": 12})
    assert zero_p["tenure_months_actual"] == 0
    assert zero_p["total_interest"] == "0.00"

    with pytest.raises(InvalidFinancialDataError):
        calculate_amortization({"principal": 100000, "apr_pct": 12.0, "emi": 1000})


def test_multi_debt_payoff_strategies_avalanche_snowball_cashflow_index():
    debts = [
        {"id": "cc1", "name": "Credit Card", "balance": 100000, "apr_pct": 42.0, "min_payment": 5000, "debt_type": "credit_card"},
        {"id": "pl1", "name": "Personal Loan", "balance": 150000, "apr_pct": 14.0, "min_payment": 8000, "debt_type": "personal_loan"},
        {"id": "al1", "name": "Small Bike Loan", "balance": 30000, "apr_pct": 11.0, "min_payment": 3000, "debt_type": "auto_loan"},
    ]
    # Initial min/balance ratios:
    # cc1 = 5000/100000 = 0.05
    # pl1 = 8000/150000 = 0.0533
    # al1 = 3000/30000 = 0.10 (highest cashflow_index AND lowest balance!)
    sim = simulate_multi_debt_payoff(debts, extra_monthly_budget=10000)

    av = sim["strategies"]["avalanche"]
    sb = sim["strategies"]["snowball"]
    cf = sim["strategies"]["cashflow_index"]
    bl = sim["strategies"]["baseline"]

    assert av["debt_free"] is True
    assert sb["debt_free"] is True
    assert cf["debt_free"] is True

    # Avalanche targets highest APR (cc1 = 42%) first, then pl1 (14%) or al1
    assert Decimal(av["total_interest_paid"]) <= Decimal(sb["total_interest_paid"])
    assert Decimal(av["total_interest_paid"]) <= Decimal(cf["total_interest_paid"])
    assert Decimal(av["total_interest_paid"]) < Decimal(bl["total_interest_paid"])
    assert Decimal(av["interest_saved_vs_baseline"]) > Decimal("0.00")
    assert av["months_saved_vs_baseline"] > 0

    # Snowball targets lowest balance (al1 = 30k) first
    assert sb["payoff_order"][0] == "al1"
    # Cashflow index targets highest min_payment/balance (al1 = 0.10) first
    assert cf["payoff_order"][0] == "al1"

    assert sim["recommended_strategy"] == "avalanche"
    assert "₹" in sim["explanation"]


def test_multi_debt_cashflow_index_distinct_from_snowball_and_600_cap():
    # Construct debts where highest min/balance ratio is NOT lowest balance and NOT highest APR
    debts = [
        {"id": "d_high_apr", "name": "High APR", "balance": 60000, "apr_pct": 24.0, "min_payment": 2500},
        {"id": "d_low_bal", "name": "Low Bal", "balance": 35000, "apr_pct": 10.0, "min_payment": 1000},
        {"id": "d_high_cf", "name": "High CF", "balance": 80000, "apr_pct": 12.0, "min_payment": 10000},
    ]
    sim = simulate_multi_debt_payoff(debts, extra_monthly_budget=10000)
    assert sim["strategies"]["avalanche"]["payoff_order"][0] == "d_high_apr"
    assert sim["strategies"]["snowball"]["payoff_order"][0] == "d_low_bal"
    assert sim["strategies"]["cashflow_index"]["payoff_order"][0] == "d_high_cf"

    # Baseline 600-month cap when min_payment < monthly interest
    capped_sim = simulate_multi_debt_payoff(
        [{"id": "trap", "name": "Trap", "balance": 100000, "apr_pct": 36.0, "min_payment": 2000}],
        extra_monthly_budget=5000,
    )
    assert capped_sim["strategies"]["baseline"]["capped_at_600"] is True
    assert capped_sim["strategies"]["baseline"]["debt_free"] is False
    assert capped_sim["strategies"]["avalanche"]["debt_free"] is True


def test_prepay_vs_invest_arbitrage_sec24b_and_ltcg():
    # 1. Old regime home loan within ₹2L Sec 24(b) cap: 8.5% -> 5.95% after-tax vs 12% equity LTCG (12.5%)
    res_invest = analyze_prepay_vs_invest({
        "surplus_amount": 500000,
        "loan_apr_pct": 8.5,
        "expected_investment_return_pct": 12.0,
        "is_home_loan": True,
        "tax_regime": "old",
        "marginal_tax_rate_pct": 30.0,
        "loan_balance": 2000000,  # annual interest 1.7L <= 2L cap
        "horizon_years": 5,
    })
    assert res_invest["sec24b_shield_applied"] is True
    assert res_invest["after_tax_loan_cost_pct"] == 5.95
    assert res_invest["recommendation"] == "INVEST_SURPLUS"
    assert Decimal(res_invest["signed_invest_advantage"]) > Decimal("0.00")

    # 2. High-interest personal loan (15%) vs 12% equity -> PREPAY_DEBT
    res_prepay = analyze_prepay_vs_invest({
        "surplus_amount": 500000,
        "loan_apr_pct": 15.0,
        "expected_investment_return_pct": 12.0,
        "is_home_loan": False,
        "tax_regime": "old",
        "horizon_years": 5,
    })
    assert res_prepay["sec24b_shield_applied"] is False
    assert res_prepay["after_tax_loan_cost_pct"] == 15.0
    assert res_prepay["recommendation"] == "PREPAY_DEBT"
    assert Decimal(res_prepay["signed_invest_advantage"]) < Decimal("0.00")

    # 3. Sec 24(b) cap saturation: ₹60L loan at 8.5% = ₹5.1L annual interest >> ₹2L cap
    # Prepaying ₹5L reduces interest by ₹42.5k, remaining ₹4.675L still > ₹2L cap -> 0 shield lost!
    res_saturated = analyze_prepay_vs_invest({
        "surplus_amount": 500000,
        "loan_apr_pct": 8.5,
        "expected_investment_return_pct": 10.5,
        "is_home_loan": True,
        "tax_regime": "old",
        "marginal_tax_rate_pct": 30.0,
        "loan_balance": 6000000,
        "horizon_years": 5,
    })
    assert res_saturated["sec24b_annual_tax_shield_lost"] == "0.00"
    assert res_saturated["after_tax_loan_cost_pct"] == 8.5
    assert res_saturated["recommendation"] == "SPLIT"


def test_credit_card_revolving_trap_and_utilization_optimizer():
    res = analyze_credit_cards([
        {"id": "hdfc", "name": "HDFC Regalia", "credit_limit": 200000, "outstanding": 120000},
        {"id": "icici", "name": "ICICI Amazon", "credit_limit": 100000, "outstanding": 25000, "apr_pct": 36.0},
    ])

    hdfc = res["cards"][0]
    assert hdfc["apr_pct"] == 42.0
    assert hdfc["gst_on_interest_pct"] == 18.0
    assert hdfc["effective_apr_with_gst_pct"] == 49.56
    assert hdfc["effective_monthly_rate_pct"] == 4.13
    assert hdfc["utilization_pct"] == 60.0
    assert hdfc["utilization_level"] == "moderate"
    # 30% of 2,00,000 = 60,000 -> paydown = 60,000; 10% = 20,000 -> paydown = 1,00,000
    assert hdfc["paydown_for_30_pct"] == "60000.00"
    assert hdfc["paydown_for_10_pct"] == "100000.00"
    assert hdfc["min_due_payoff_months"] > 60
    assert Decimal(hdfc["min_due_total_finance_cost"]) > Decimal("120000.00")

    icici = res["cards"][1]
    assert icici["utilization_pct"] == 25.0
    assert icici["utilization_level"] == "low"
    assert icici["paydown_for_30_pct"] == "0.00"
    assert icici["paydown_for_10_pct"] == "15000.00"


def test_foir_metrics_and_full_engine_execution(engine):
    assert calculate_foir_metrics(35000, 100000)["risk_band"] == "HEALTHY"
    assert calculate_foir_metrics(35001, 100000)["risk_band"] == "MODERATE"
    assert calculate_foir_metrics(50000, 100000)["risk_band"] == "MODERATE"
    assert calculate_foir_metrics(50001, 100000)["risk_band"] == "STRESSED"
    zero_inc = calculate_foir_metrics(10000, 0)
    assert zero_inc["risk_band"] == "STRESSED"
    assert zero_inc["foir_pct"] is None

    out = engine.execute({
        "loan": {"principal": 500000, "apr_pct": 10.5, "tenure_months": 36},
        "debts": [
            {"id": "d1", "name": "Card", "balance": 50000, "apr_pct": 42.0, "min_payment": 2500},
            {"id": "d2", "name": "Auto", "balance": 200000, "apr_pct": 9.5, "min_payment": 6500},
        ],
        "extra_monthly_budget": 5000,
        "arbitrage": {
            "surplus_amount": 100000,
            "loan_apr_pct": 9.5,
            "expected_investment_return_pct": 12.0,
        },
        "credit_cards": [
            {"id": "c1", "credit_limit": 100000, "outstanding": 50000},
        ],
        "monthly_net_income": 80000,
    })

    assert out["metadata"]["calculation_type"] == "DEBT_OPTIMIZATION"
    assert out["metadata"]["version"] == "1.0.0"
    data = out["data"]
    assert data["amortization"]["monthly_emi"] == "16251.22"
    assert data["payoff_simulation"]["recommended_strategy"] == "avalanche"
    assert data["prepay_vs_invest"]["recommendation"] == "SPLIT"
    assert data["credit_card_analysis"]["cards"][0]["paydown_for_30_pct"] == "20000.00"
    assert data["foir_metrics"]["risk_band"] == "HEALTHY"
    assert data["summary"]["total_debt_outstanding"] == "250000.00"


def test_strict_validation_rejects_invalid_inputs():
    with pytest.raises((InvalidFinancialDataError, OutOfRangeFinancialValueError)):
        calculate_amortization({"principal": -1000, "apr_pct": 10, "tenure_months": 12})

    with pytest.raises(InvalidFinancialDataError):
        calculate_amortization({"principal": "NaN", "apr_pct": 10, "tenure_months": 12})

    with pytest.raises(OutOfRangeFinancialValueError):
        calculate_foir_metrics(1000, -50000)
