"""
CI Tests for Synthetic Statement Benchmark, AI Figure Verification Harness,
Cash-Flow Forecasting Backtest, and Local ML Transaction Categorizer Benchmark.
"""

from decimal import Decimal

from calculation_engine.benchmarks import (
    benchmark_transaction_categorizer,
    evaluate_ai_response_figures,
    run_cashflow_forecast_backtest,
    run_statement_parsing_benchmark,
)
from calculation_engine.modules.debt_engine import calculate_amortization
from calculation_engine.modules.networth_engine import NetWorthEngine
from calculation_engine.modules.tax_engine import TaxEngine


def test_synthetic_statement_parsing_benchmark_ci():
    report = run_statement_parsing_benchmark()
    assert report["total_cases"] >= 7
    assert set(["SBI", "HDFC", "ICICI", "AXIS", "KOTAK", "INDIAN_BANK"]).issubset(
        set(report["banks_evaluated"])
    )
    assert report["aggregate_field_accuracy"] == 1.0
    assert report["aggregate_reconciliation_rate"] == 1.0
    for bank, score in report["per_bank"].items():
        assert score["overall_field_score"] == 1.0, f"{bank} failed benchmark: {score}"


def test_ai_assistant_figure_verification_harness_with_real_afce_outputs():
    nw = NetWorthEngine().calculate(
        {
            "accounts": [
                {"id": "a1", "name": "HDFC Savings", "type": "Savings", "balance": 120000, "classification": "asset"},
                {"id": "a2", "name": "ICICI Card", "type": "Credit Card", "balance": 15000, "classification": "liability"},
            ],
            "stocks": [{"symbol": "TCS", "quantity": 10, "current_price": 4000, "avg_buy_price": 3500}],
        }
    )
    tax = TaxEngine().compare_regimes(
        gross_income=Decimal("1800000"),
        deductions_80c=Decimal("150000"),
        deductions_80d=Decimal("25000"),
        assessment_year="2026-2027",
    )
    loan = calculate_amortization(
        {"principal": 1_000_000, "apr_pct": 9.0, "tenure_months": 120}
    )

    truth = {
        "net_worth": nw["net_worth"],
        "total_assets": nw["total_assets"],
        "total_liabilities": nw["total_liabilities"],
        "liquid_cash": nw["total_liquid_accounts"],
        "new_regime_tax": tax["newRegime"]["totalTax"],
        "old_regime_tax": tax["oldRegime"]["totalTax"],
        "monthly_emi": loan["monthly_emi"],
    }

    faithful_ai = (
        f"Your Net Worth is ₹{float(truth['net_worth']):,.2f} with Total Assets of ₹{float(truth['total_assets']):,.2f} "
        f"and Total Liabilities of ₹{float(truth['total_liabilities']):,.2f}. "
        f"Under the New Regime Tax is ₹{float(truth['new_regime_tax']):,.2f} vs Old Regime Tax of ₹{float(truth['old_regime_tax']):,.2f}. "
        f"Your Monthly EMI is ₹{float(truth['monthly_emi']):,.2f}."
    )
    ok_eval = evaluate_ai_response_figures(faithful_ai, truth)
    assert ok_eval["passed"] is True
    assert ok_eval["hallucination_rate"] == 0.0
    assert ok_eval["verified_claims"] == 6

    hallucinated_ai = (
        f"Your Net Worth is ₹9,99,999.00 and Monthly EMI is ₹25,400.00. Also ₹42,000 fee applies."
    )
    bad_eval = evaluate_ai_response_figures(hallucinated_ai, truth)
    assert bad_eval["passed"] is False
    assert len(bad_eval["mismatched_claims"]) == 2
    assert len(bad_eval["ungrounded_claims"]) == 1
    assert bad_eval["hallucination_rate"] == 1.0


def test_cashflow_forecast_backtest_beats_simple_moving_average():
    report = run_cashflow_forecast_backtest()
    summary = report["summary"]
    assert summary["holt_beats_sma3"] is True
    assert summary["holt_beats_sma_all"] is True
    assert summary["holt_mae_improvement_vs_sma3_pct"] > 20.0
    assert summary["holt_mae_improvement_vs_sma_all_pct"] > 40.0
    for regime_name, metrics in report["regimes"].items():
        assert metrics["holt_beats_sma3_mae"] is True, f"{regime_name} failed Holt > SMA3"
        assert metrics["ewma_beats_sma_all_mae"] is True, f"{regime_name} failed EWMA > SMA_all"

    # Accounting identity check across 30 / 60 / 90 horizons
    for h in report["forecast_sample_horizons"]:
        expected_bal = round(
            h["starting_liquid_balance"] + h["expected_income"] - h["total_projected_outflows"],
            2,
        )
        assert round(h["projected_cash_balance"], 2) == expected_bal


def test_local_categorizer_benchmark_outperforms_heuristic_baseline():
    report = benchmark_transaction_categorizer()
    assert report["corpus_size"] >= 20
    models = report["models"]
    assert report["ml_beats_heuristic_accuracy"] is True
    assert report["hybrid_beats_heuristic_accuracy"] is True
    assert models["hybrid_production_classifier"]["accuracy"] >= 0.95
    assert models["local_tfidf_nb_ml"]["marginal_cost_per_1k_tx_usd"] == 0.0
    assert models["hybrid_production_classifier"]["p95_latency_ms"] < 25.0
