"""
Unit tests for Advanced Cashflow Forecasting, Anomaly Detection,
Recurring Subscription Cadence/Price-Hike/Overdue Prediction,
and Hybrid NB + Cosine Prototype ML Classifier.
"""

from datetime import date
import pytest

from calculation_engine.core.exceptions import InvalidFinancialDataError
from calculation_engine.intelligence.forecast_anomaly_engine import (
    calculate_advanced_runway,
    detect_advanced_anomalies,
)
from calculation_engine.intelligence.recurring_predictor import (
    predict_recurring_subscriptions,
)
from calculation_engine.intelligence.ml_classifier import (
    ml_classifier,
    extract_ml_features,
    normalize_merchant_text,
)


def test_advanced_runway_holt_damped_net_cashflow_mc_and_safe_daily():
    res = calculate_advanced_runway(
        liquid_cash=180000.0,
        monthly_expenses=[35000.0, 42000.0, 48000.0, 55000.0],
        monthly_income=[50000.0, 65000.0, 52000.0, 61000.0],
        recurring_monthly_commitments=22000.0,
        random_seed=42,
    )

    assert res["average_monthly_burn"] == 45000.0
    assert res["median_monthly_burn"] == 45000.0
    assert res["ewma_monthly_burn"] > 45000.0
    assert res["holt_projected_burn"] > 55000.0
    assert res["burn_trend"] == "increasing_burn"
    assert res["trend_slope"] > 0

    # Safe daily discretionary spend = max(0, (avg_income - recurring_commitments) / 30)
    # avg_income = 57,000; (57000 - 22000) / 30 = 1166.67
    assert res["safe_daily_discretionary_spend"] == pytest.approx(1166.67, abs=0.01)

    mc = res["monte_carlo"]
    assert mc is not None
    assert mc["models_income_volatility"] is True
    assert "cashflow_at_risk_95_monthly" in mc
    assert mc["p10_conservative_months"] <= mc["p50_median_months"] <= mc["p90_optimistic_months"]
    assert 0.0 <= mc["probability_depleted_6m"] <= 1.0
    assert 0.0 <= mc["probability_depleted_12m"] <= 1.0


def test_advanced_runway_zero_burn_and_validation():
    zero_res = calculate_advanced_runway(
        liquid_cash=100000.0,
        monthly_expenses=[0.0, 0.0],
        monthly_income=[60000.0, 60000.0],
        recurring_monthly_commitments=15000.0,
    )
    assert zero_res["status"] == "infinite"
    assert zero_res["runway_months"] == 999.0
    assert zero_res["safe_daily_discretionary_spend"] == 1500.0

    with pytest.raises(InvalidFinancialDataError):
        calculate_advanced_runway(liquid_cash=-100.0, monthly_expenses=[1000.0])

    with pytest.raises(InvalidFinancialDataError):
        calculate_advanced_runway(liquid_cash=10000.0, monthly_expenses=[])


def test_detect_advanced_anomalies_merchant_velocity_and_price_creep():
    txs = [
        # High legitimate Food & Dining spends so category baseline alone misses a Chai Point spike
        {"id": "fd1", "title": "Fine Dine", "category": "Food & Dining", "amount": 2800, "date": "2026-11-01"},
        {"id": "fd2", "title": "Hotel Buffet", "category": "Food & Dining", "amount": 3200, "date": "2026-11-02"},
        {"id": "fd3", "title": "Team Dinner", "category": "Food & Dining", "amount": 2900, "date": "2026-11-03"},
        {"id": "fd4", "title": "Family Feast", "category": "Food & Dining", "amount": 2700, "date": "2026-11-04"},
        # Per-merchant spike (>=4 txns at Chai Point around 200, sudden 1950)
        {"id": "cp1", "title": "Chai Point", "category": "Food & Dining", "amount": 200, "date": "2026-11-05"},
        {"id": "cp2", "title": "Chai Point", "category": "Food & Dining", "amount": 210, "date": "2026-11-08"},
        {"id": "cp3", "title": "Chai Point", "category": "Food & Dining", "amount": 195, "date": "2026-11-11"},
        {"id": "cp4", "title": "Chai Point", "category": "Food & Dining", "amount": 205, "date": "2026-11-14"},
        {"id": "cp_spike", "title": "Chai Point", "category": "Food & Dining", "amount": 1950, "date": "2026-11-20"},
        # Velocity burst: 3 transactions to QuickMart within 48h totaling > 2x median
        {"id": "qm_base", "title": "QuickMart", "category": "Groceries", "amount": 400, "date": "2026-11-01"},
        {"id": "qm_b1", "title": "QuickMart", "category": "Groceries", "amount": 380, "date": "2026-11-25"},
        {"id": "qm_b2", "title": "QuickMart", "category": "Groceries", "amount": 410, "date": "2026-11-26"},
        {"id": "qm_b3", "title": "QuickMart", "category": "Groceries", "amount": 420, "date": "2026-11-27"},
        # Subscription price creep (>12% jump over prior median)
        {"id": "nf1", "title": "Netflix India", "category": "Entertainment", "amount": 499, "date": "2026-09-15", "is_recurring": True},
        {"id": "nf2", "title": "Netflix India", "category": "Entertainment", "amount": 499, "date": "2026-10-15", "is_recurring": True},
        {"id": "nf3", "title": "Netflix India", "category": "Entertainment", "amount": 649, "date": "2026-11-15", "is_recurring": True},
    ]

    res = detect_advanced_anomalies(txs)
    assert res["detection_mode"] == "category_stratified_mad"
    flagged = {item["id"]: item for item in res["items"]}

    assert "cp_spike" in flagged
    assert flagged["cp_spike"]["anomaly_type"] == "merchant_spike"

    assert any(flagged[k]["anomaly_type"] == "velocity_burst" for k in ("qm_b1", "qm_b2", "qm_b3") if k in flagged)

    assert "nf3" in flagged
    assert flagged["nf3"]["anomaly_type"] == "price_creep"
    assert flagged["nf3"]["baseline_median"] == 499.0


def test_recurring_predictor_cadences_price_hike_and_overdue():
    txs = [
        # BIMONTHLY (60d) with overdue within grace window (ref_date = 2026-12-10, next_due = 2026-12-05 -> 5d overdue)
        {"id": "bm1", "title": "Mahanagar Gas Bill", "amount": 1200, "date": "2026-08-06", "category": "Utilities"},
        {"id": "bm2", "title": "Mahanagar Gas Bill", "amount": 1200, "date": "2026-10-06", "category": "Utilities"},
        # SEMI_ANNUAL (180d)
        {"id": "sa1", "title": "Society Water Tax", "amount": 3600, "date": "2026-06-01", "category": "Housing"},
        {"id": "sa2", "title": "Society Water Tax", "amount": 3600, "date": "2026-11-28", "category": "Housing"},
        # ANNUAL (365d)
        {"id": "an1", "title": "Amazon Prime Yearly", "amount": 1499, "date": "2025-12-20", "category": "Entertainment"},
        {"id": "an2", "title": "Amazon Prime Yearly", "amount": 1499, "date": "2026-12-20", "category": "Entertainment"},
        # MONTHLY with price hike (+30%)
        {"id": "sp1", "title": "Spotify Premium", "amount": 119, "date": "2026-09-20", "category": "Entertainment"},
        {"id": "sp2", "title": "Spotify Premium", "amount": 119, "date": "2026-10-20", "category": "Entertainment"},
        {"id": "sp3", "title": "Spotify Premium", "amount": 159, "date": "2026-11-20", "category": "Entertainment"},
    ]

    pred = predict_recurring_subscriptions(txs, reference_date=date(2026, 12, 10), horizon_days=30)
    by_key = {item["merchant_key"]: item for item in pred["items"]}

    assert by_key["mahanagar gas bill"]["cadence"] == "BIMONTHLY"
    assert by_key["mahanagar gas bill"]["is_overdue"] is True
    assert by_key["mahanagar gas bill"]["days_overdue"] == 4

    assert by_key["society water tax"]["cadence"] == "SEMI_ANNUAL"
    assert by_key["amazon prime yearly"]["cadence"] == "ANNUAL"

    sp = by_key["spotify premium"]
    assert sp["is_price_hike"] is True
    assert sp["previous_median_amount"] == 119.0
    assert sp["latest_amount"] == 159.0
    assert sp["price_change_pct"] == pytest.approx(33.61, abs=0.1)

    assert pred["overdue_count"] >= 1
    assert pred["price_hikes_detected"] >= 1
    assert pred["annualized_commitment_total"] == pytest.approx(
        pred["estimated_monthly_recurring_burn"] * 12.0, abs=0.1
    )


def test_ml_classifier_normalization_subwords_margin_and_entropy():
    norm = normalize_merchant_text("UPI/P2M/918273645511/SARAVANA BHAVAN/paytmqr998@ptybl/SBIN0001234")
    assert "saravana" in norm
    assert "bhavan" in norm
    assert "ptybl" not in norm
    assert "918273645511" not in norm
    assert "sbin0001234" not in norm

    feats = extract_ml_features("APOLLOPHARMACY", amount=640.0)
    assert any(f.startswith("c5:") for f in feats)

    pred = ml_classifier.predict("UPI/P2M/771234567890/SARAVANA BHAVAN/paytmqr11@ptybl/IDLI DOSA", amount=240.0)
    assert pred is not None
    assert pred.category == "Food & Dining"
    assert pred.margin_top2 == pred.margin
    assert 0.0 <= pred.entropy <= 1.0
    assert isinstance(pred.needs_user_confirmation, bool)

    assert ml_classifier.predict("XYZ9182 QWER9912 ABCD1234", amount=500.0) is None
    assert ml_classifier.predict("Bank Debit", amount=35.0) is None
    assert ml_classifier.predict("Bank Credit", amount=110.0) is None


def test_detect_advanced_anomalies_ignores_generic_placeholders_and_micro_bursts():
    txs = [
        {"id": "b1", "title": "Bank Debit", "category": "Other Expense", "amount": 1.0, "date": "2026-11-02"},
        {"id": "b2", "title": "Bank Debit", "category": "Other Expense", "amount": 20.0, "date": "2026-11-02"},
        {"id": "b3", "title": "Bank Debit", "category": "Other Expense", "amount": 24.0, "date": "2026-11-02"},
        {"id": "b4", "title": "Bank Debit", "category": "Other Expense", "amount": 35.0, "date": "2026-11-02"},
        {"id": "b5", "title": "Bank Debit", "category": "Other Expense", "amount": 60.0, "date": "2026-11-02"},
        {"id": "b6", "title": "Bank Debit", "category": "Other Expense", "amount": 130.0, "date": "2026-11-02"},
    ]
    res = detect_advanced_anomalies(txs)
    flagged = {item["id"]: item for item in res["items"]}
    assert "b1" not in flagged
    assert "b2" not in flagged
    assert "b3" not in flagged
    assert "b4" not in flagged
    assert "b5" not in flagged
