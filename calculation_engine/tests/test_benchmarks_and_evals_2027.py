"""
CI Tests for Synthetic/Adversarial Statement Benchmark, Strict AI Figure Verification,
Validated Cash-Flow Forecasting Backtest, and Separated-Track ML Categorizer Benchmark.
"""

from decimal import Decimal
import pytest

from calculation_engine.benchmarks import (
    benchmark_transaction_categorizer,
    evaluate_ai_response_figures,
    run_cashflow_forecast_backtest,
    run_statement_parsing_benchmark,
)
from calculation_engine.benchmarks.statement_benchmark import (
    GroundTruthTx,
    score_parsed_vs_ground_truth,
)
from calculation_engine.bank_ingestion.models import ParsedTransactionItem
from calculation_engine.modules.debt_engine import calculate_amortization
from calculation_engine.modules.networth_engine import NetWorthEngine
from calculation_engine.modules.tax_engine import TaxEngine


def test_synthetic_statement_parsing_benchmark_identity_matching_ci():
    report = run_statement_parsing_benchmark()
    assert report["total_cases"] >= 7
    assert set(["SBI", "HDFC", "ICICI", "AXIS", "KOTAK", "INDIAN_BANK"]).issubset(
        set(report["banks_evaluated"])
    )
    assert report["aggregate_precision"] == 1.0
    assert report["aggregate_recall"] == 1.0
    assert report["aggregate_f1"] == 1.0
    assert report["aggregate_extra_transactions"] == 0
    assert report["aggregate_missing_transactions"] == 0
    assert report["aggregate_reconciliation_rate"] == 1.0
    for bank, score in report["per_bank"].items():
        assert score["f1"] == 1.0, f"{bank} F1 failed: {score}"
        assert score["reconciliation_rate"] == 1.0, f"{bank} recon failed: {score}"

    # Adversarial identity check: extra duplicate transaction must be penalized in precision & F1
    from datetime import date

    truth = [GroundTruthTx(date(2026, 11, 1), Decimal("500.00"), "DEBIT", "SWIGGY")]
    parsed_with_extra = [
        ParsedTransactionItem(
            transaction_date=date(2026, 11, 1),
            amount=Decimal("500.00"),
            direction="DEBIT",
            original_narration="UPI/SWIGGY",
            normalized_narration="SWIGGY",
        ),
        ParsedTransactionItem(
            transaction_date=date(2026, 11, 1),
            amount=Decimal("500.00"),
            direction="DEBIT",
            original_narration="UPI/SWIGGY PHANTOM DUP",
            normalized_narration="SWIGGY",
        ),
    ]
    penalized = score_parsed_vs_ground_truth(truth, parsed_with_extra)
    assert penalized["extra"] == 1
    assert penalized["precision"] == 0.5
    assert penalized["recall"] == 1.0
    assert penalized["f1"] < 0.7


def test_ai_assistant_figure_verification_harness_strict_metric_and_dimension():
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
    loan = calculate_amortization({"principal": 1_000_000, "apr_pct": 9.0, "tenure_months": 120})

    truth = {
        "net_worth": nw["net_worth"],
        "total_assets": nw["total_assets"],
        "total_liabilities": nw["total_liabilities"],
        "liquid_cash": nw["total_liquid_accounts"],
        "new_regime_tax": tax["newRegime"]["totalTax"],
        "old_regime_tax": tax["oldRegime"]["totalTax"],
        "monthly_emi": loan["monthly_emi"],
        "effective_tax_rate": tax["newRegime"]["effectiveRatePercent"],
    }

    faithful_ai = (
        f"Your Net Worth is ₹{float(truth['net_worth']):,.2f} with Total Assets of ₹{float(truth['total_assets']):,.2f} "
        f"and Total Liabilities of ₹{float(truth['total_liabilities']):,.2f}. "
        f"New Regime Tax is ₹{float(truth['new_regime_tax']):,.2f} (Effective Tax Rate {float(truth['effective_tax_rate']):.2f}%) "
        f"vs Old Regime Tax of ₹{float(truth['old_regime_tax']):,.2f}. "
        f"Your Monthly EMI is ₹{float(truth['monthly_emi']):,.2f}."
    )
    ok_eval = evaluate_ai_response_figures(faithful_ai, truth)
    assert ok_eval["passed"] is True
    assert ok_eval["hallucination_rate"] == 0.0
    assert ok_eval["verified_claims"] == 7

    # Adversarial 1: Cross-metric confusion (AI states monthly_income equals net_worth ₹145,000)
    # Must fail even if ₹145,000 exists in truth['net_worth']!
    cross_metric_ai = f"Your Monthly Income is ₹{float(truth['net_worth']):,.2f}."
    cross_eval = evaluate_ai_response_figures(
        cross_metric_ai,
        {**truth, "monthly_income": "20000.00"},
    )
    assert cross_eval["passed"] is False
    assert cross_eval["mismatched_claims"][0]["reason"] == "value_mismatch"

    # Adversarial 2: Missing authoritative metric mapping must be rejected (not matched arbitrarily)
    missing_key_ai = f"Your Monthly Income is ₹{float(truth['net_worth']):,.2f}."
    missing_eval = evaluate_ai_response_figures(missing_key_ai, truth)
    assert missing_eval["passed"] is False
    assert missing_eval["ungrounded_claims"][0]["reason"] == "missing_authoritative_metric"

    # Adversarial 3: Dimensional mismatch (INR expressed as %, or % expressed as INR)
    dim_swap_ai = (
        f"Your Net Worth is {float(truth['net_worth']):,.2f}%. "
        f"Your Effective Tax Rate is ₹{float(truth['effective_tax_rate']):.2f}."
    )
    dim_eval = evaluate_ai_response_figures(dim_swap_ai, truth)
    assert dim_eval["passed"] is False
    assert len(dim_eval["mismatched_claims"]) == 2
    assert all(m["reason"] == "dimensional_mismatch" for m in dim_eval["mismatched_claims"])

    # Adversarial 4: Unbound currency figure cannot pass by coincidence against truth.values()
    unbound_ai = f"Your portfolio fee is ₹{float(truth['total_liabilities']):,.2f}."
    unbound_eval = evaluate_ai_response_figures(unbound_ai, truth)
    assert unbound_eval["passed"] is False
    assert unbound_eval["ungrounded_claims"][0]["reason"] == "missing_metric_mapping"


def test_cashflow_forecast_backtest_validation_and_multi_regime_results():
    # Must fail explicitly instead of silently returning 0.0 when history is too short or invalid
    with pytest.raises(ValueError):
        run_cashflow_forecast_backtest({"too_short": [1000.0, 2000.0, 3000.0]}, min_train_len=4)
    with pytest.raises(ValueError):
        run_cashflow_forecast_backtest({"negative": [1000.0, 2000.0, -50.0, 3000.0, 4000.0]}, min_train_len=4)

    report = run_cashflow_forecast_backtest()
    summary = report["summary"]
    assert summary["regime_count"] >= 7
    assert summary["holt_beats_sma3"] is True
    assert summary["holt_beats_sma_all"] is True
    assert summary["holt_mae_improvement_vs_sma3_pct"] > 0.0
    assert summary["holt_mae_improvement_vs_sma_all_pct"] > 0.0

    for h in report["forecast_sample_horizons"]:
        expected_bal = round(
            h["starting_liquid_balance"] + h["expected_income"] - h["total_projected_outflows"],
            2,
        )
        assert round(h["projected_cash_balance"], 2) == expected_bal


def test_local_categorizer_benchmark_separated_tracks_and_abstention():
    report = benchmark_transaction_categorizer()
    tracks = report["tracks"]

    gen = tracks["generalization"]
    pers = tracks["personalization"]
    isolated = tracks["personalization_isolation_without_history"]
    abstain = tracks["abstention_and_ambiguity"]

    assert gen["corpus_size"] >= 30
    assert report["generalization_ml_beats_heuristic"] is True
    assert report["generalization_hybrid_beats_heuristic"] is True
    assert gen["hybrid_production_classifier"]["accuracy"] >= 0.93

    # Personalization works with history and does NOT leak when history is omitted
    assert pers["hybrid_production_classifier"]["accuracy"] == 1.0
    assert isolated["hybrid_production_classifier"]["accuracy"] == 0.0

    # Safe abstention on ambiguous P2P / gibberish strings
    assert abstain["safe_abstention_rate"] == 1.0
    assert abstain["false_positive_count"] == 0
