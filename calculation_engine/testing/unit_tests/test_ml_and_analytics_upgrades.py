"""
Unit tests for Hybrid ML Transaction Classifier, Category-Stratified Anomaly Detection,
and EWMA/Income-Aware Cash Runway Forecasting.
"""

from datetime import date
from decimal import Decimal
from unittest.mock import MagicMock, patch

from calculation_engine.intelligence.classifier import classifier
from calculation_engine.intelligence.ml_classifier import ml_classifier
from calculation_engine.intelligence.models import TransactionClassificationInput
from calculation_engine.intelligence.recurring_predictor import predict_recurring_subscriptions
from calculation_engine.modules.portfolio_engine import PortfolioEngine
from calculation_engine.bank_ingestion.gemini_pdf_fallback import try_gemini_pdf_fallback
from api.index import calculate_runway_logic, detect_anomalies_logic


def test_ml_classifier_predicts_unseen_indian_merchants_and_abstains_on_gibberish():
    chai = classifier.classify(
        TransactionClassificationInput(
            amount=Decimal("120.00"),
            direction="DEBIT",
            original_narration="UPI/P2M/918273645511/CHAI SUTTA BAR/paytmqr998@ptybl/SNACKS",
            transaction_date=date(2026, 12, 1),
        )
    )
    assert chai.category == "Food & Dining"

    # Unseen merchant missing from entity_database & exact regexes -> classified by ML_HYBRID
    saravana = classifier.classify(
        TransactionClassificationInput(
            amount=Decimal("240.00"),
            direction="DEBIT",
            original_narration="UPI/P2M/771234567890/SARAVANA BHAVAN/paytmqr11@ptybl/IDLI DOSA",
            transaction_date=date(2026, 12, 2),
        )
    )
    assert saravana.category == "Food & Dining"
    assert saravana.reason == "ML_HYBRID:NB_TFIDF_INDIAN_PRIOR"

    cult = classifier.classify(
        TransactionClassificationInput(
            amount=Decimal("1500.00"),
            direction="DEBIT",
            original_narration="UPI/P2M/771234567899/ANYTIME CROSSFIT/paytmqr22@ptybl/PASS",
            transaction_date=date(2026, 12, 2),
        )
    )
    assert cult.category == "Healthcare & Fitness"
    assert cult.reason == "ML_HYBRID:NB_TFIDF_INDIAN_PRIOR"

    gibberish = ml_classifier.predict("XYZ9182 ALPHABETA QWER1234", amount=450.0)
    assert gibberish is None


def test_ml_classifier_personalizes_from_user_history_without_global_leakage():
    labeled = [
        {"narration": "UPI/P2P/111222333444/RAMESH MILKMAN/ramesh@okicici/MONTHLY", "category": "Groceries", "amount": 1800},
        {"narration": "UPI/P2P/111222333555/RAMESH MILKMAN/ramesh@okicici/MILK", "category": "Groceries", "amount": 1800},
    ]
    personalized = classifier.classify(
        TransactionClassificationInput(
            amount=Decimal("1850.00"),
            direction="DEBIT",
            original_narration="UPI/P2P/998877665544/RAMESH MILKMAN/ramesh@okicici/DEC",
            transaction_date=date(2026, 12, 5),
            labeled_examples=labeled,
        )
    )
    assert personalized.category == "Groceries"
    assert personalized.reason == "ML_HYBRID:NB_TFIDF_USER_ADAPTED"
    assert personalized.needs_review is False

    # Ensure zero cross-tenant leakage when labeled_examples is not passed
    isolated = classifier.classify(
        TransactionClassificationInput(
            amount=Decimal("1850.00"),
            direction="DEBIT",
            original_narration="UPI/P2P/998877665544/RAMESH/ramesh@okicici/DEC",
            transaction_date=date(2026, 12, 5),
        )
    )
    assert isolated.category == "Person-to-Person"


def test_category_stratified_anomaly_detection_and_duplicate_guard():
    txs = [
        # Rent cluster around 25,000 (should NOT be flagged as anomalies)
        {"id": "r1", "title": "House Rent", "category": "Rent & Housing", "amount": 25000, "date": "2026-09-01"},
        {"id": "r2", "title": "House Rent", "category": "Rent & Housing", "amount": 25000, "date": "2026-10-01"},
        {"id": "r3", "title": "House Rent", "category": "Rent & Housing", "amount": 25000, "date": "2026-11-01"},
        {"id": "r4", "title": "House Rent", "category": "Rent & Housing", "amount": 25000, "date": "2026-12-01"},
        # Food cluster around 200-250, plus a 3500 Food spike (smaller than Rent, but huge for Food!)
        {"id": "f1", "title": "Swiggy", "category": "Food & Dining", "amount": 210, "date": "2026-12-02"},
        {"id": "f2", "title": "Zomato", "category": "Food & Dining", "amount": 230, "date": "2026-12-03"},
        {"id": "f3", "title": "Chai Point", "category": "Food & Dining", "amount": 180, "date": "2026-12-04"},
        {"id": "f4", "title": "Darshini", "category": "Food & Dining", "amount": 220, "date": "2026-12-05"},
        {"id": "f_spike", "title": "Fine Dining Party", "category": "Food & Dining", "amount": 3500, "date": "2026-12-06"},
        # Same-day duplicate charge
        {"id": "d1", "title": "Apollo Pharmacy", "category": "Health & Medical", "amount": 640, "date": "2026-12-07"},
        {"id": "d2", "title": "Apollo Pharmacy", "category": "Health & Medical", "amount": 640, "date": "2026-12-07"},
    ]

    res = detect_anomalies_logic(txs)
    assert res["detection_mode"] == "category_stratified_mad"
    flagged = {item["id"]: item for item in res["items"]}

    assert "f_spike" in flagged
    assert flagged["f_spike"]["anomaly_type"] == "category_spike"
    assert "Food & Dining" in flagged["f_spike"]["anomaly_reason"]

    assert "d2" in flagged
    assert flagged["d2"]["anomaly_type"] == "duplicate_charge"

    for rent_id in ("r1", "r2", "r3", "r4"):
        assert rent_id not in flagged


def test_runway_logic_computes_ewma_net_burn_and_insight():
    res = calculate_runway_logic(
        liquid_cash=400000,
        monthly_expenses=[40000, 45000, 55000, 60000],
        monthly_income=[80000, 80000, 80000, 80000],
        recurring_monthly_commitments=25000,
        random_seed=42,
    )
    assert res.average_monthly_burn == 50000.0
    assert res.ewma_monthly_burn is not None and res.ewma_monthly_burn > 50000.0
    assert res.net_monthly_burn is not None and res.net_monthly_burn < 0
    assert res.committed_burn_ratio == 0.5
    assert res.forecast_insight is not None
    assert "Cashflow-positive" in res.forecast_insight


def test_recurring_cadence_predictor_detects_subscriptions_and_ignores_irregular_spend():
    txs = [
        {"id": "n1", "title": "UPI/NETFLIX INDIA", "amount": 649, "date": "2026-09-15", "category": "Entertainment"},
        {"id": "n2", "title": "UPI/NETFLIX INDIA", "amount": 649, "date": "2026-10-15", "category": "Entertainment"},
        {"id": "n3", "title": "UPI/NETFLIX INDIA", "amount": 649, "date": "2026-11-15", "category": "Entertainment"},
        {"id": "j1", "title": "JIOFIBER BROADBAND", "amount": 1178, "date": "2026-10-05", "category": "Utilities", "is_recurring": True},
        {"id": "j2", "title": "JIOFIBER BROADBAND", "amount": 1178, "date": "2026-11-05", "category": "Utilities", "is_recurring": True},
        # Irregular shopping should NOT be detected as recurring
        {"id": "s1", "title": "Amazon Order", "amount": 499, "date": "2026-10-01", "category": "Shopping"},
        {"id": "s2", "title": "Amazon Order", "amount": 8500, "date": "2026-10-03", "category": "Shopping"},
        # Transfer should be ignored
        {"id": "t1", "title": "Self Transfer", "amount": 10000, "date": "2026-10-01", "transaction_type": "INTERNAL_TRANSFER", "is_transfer": True},
        {"id": "t2", "title": "Self Transfer", "amount": 10000, "date": "2026-11-01", "transaction_type": "INTERNAL_TRANSFER", "is_transfer": True},
    ]

    pred = predict_recurring_subscriptions(txs, reference_date=date(2026, 12, 1), horizon_days=30)
    assert pred["subscriptions_detected"] == 2
    assert pred["untracked_count"] == 1
    assert pred["upcoming_horizon_total"] == 1827.0
    keys = {item["merchant_key"]: item for item in pred["items"]}
    assert keys["netflix india"]["cadence"] == "MONTHLY"
    assert keys["netflix india"]["next_expected_date"] == "2026-12-15"
    assert keys["netflix india"]["is_already_tracked"] is False


def test_portfolio_engine_emits_allocation_concentration_and_tax_harvesting_signals():
    engine = PortfolioEngine()
    res = engine.calculate({
        "valuation_date": "2026-12-11",
        "holdings": [
            {
                "symbol": "TCS",
                "asset_class": "equity",
                "quantity": 20,
                "avg_price": 3000,
                "current_price": 4500,
                "purchase_date": "2024-06-01",  # LTCG gain: +30,000
            },
            {
                "symbol": "PAYTM",
                "asset_class": "equity",
                "quantity": 10,
                "avg_price": 1000,
                "current_price": 700,
                "purchase_date": "2026-06-01",  # STCG loss: -3,000
            },
            {
                "symbol": "SGB2030",
                "asset_class": "bullion",
                "quantity": 2,
                "avg_price": 5000,
                "current_price": 7000,
                "purchase_date": "2025-11-01",
            },
        ],
    })

    assert len(res["asset_class_allocation"]) == 2
    assert len(res["concentration_analytics"]["single_position_risk_alerts"]) == 1
    assert res["concentration_analytics"]["single_position_risk_alerts"][0]["symbol"] == "TCS"

    harvest = res["tax_harvesting_signals"]
    assert Decimal(harvest["ltcg_unrealized_gains"]) == Decimal("30000.00")
    assert Decimal(harvest["ltcg_125k_exemption_harvestable"]) == Decimal("30000.00")
    assert Decimal(harvest["stcl_harvestable_losses"]) == Decimal("3000.00")


def test_gemini_pdf_fallback_validates_math_and_blocks_discrepancy():
    import pymupdf

    pdf = pymupdf.open()
    page = pdf.new_page()
    page.insert_text((72, 72), "Scanned Statement Mock")
    pdf_bytes = pdf.tobytes()
    pdf.close()

    mock_json_valid = {
        "bank_name": "HDFC",
        "period_start": "2026-11-01",
        "period_end": "2026-11-30",
        "opening_balance": 10000.0,
        "closing_balance": 9550.0,
        "transactions": [
            {"date": "2026-11-05", "direction": "DEBIT", "amount": 450.0, "narration": "UPI SWIGGY", "reference": "123"}
        ],
    }
    mock_resp = MagicMock()
    mock_resp.status_code = 200
    mock_resp.json.return_value = {
        "candidates": [{"content": {"parts": [{"text": __import__("json").dumps(mock_json_valid)}]}}]
    }

    with patch.dict("os.environ", {"GEMINI_API_KEY": "test-key"}), patch("httpx.Client") as mock_client:
        mock_client.return_value.__enter__.return_value.post.return_value = mock_resp
        res_ok = try_gemini_pdf_fallback(pdf_bytes, "scan.pdf", "hash1")
        assert res_ok is not None
        assert res_ok.validation_passed is True
        assert res_ok.import_eligible is True
        assert res_ok.reconciliation_status == "RECONCILED"

        # Now corrupt closing balance to verify strict mathematical gating rejects silent import
        mock_json_bad = dict(mock_json_valid, closing_balance=9999.0)
        mock_resp.json.return_value = {
            "candidates": [{"content": {"parts": [{"text": __import__("json").dumps(mock_json_bad)}]}}]
        }
        res_bad = try_gemini_pdf_fallback(pdf_bytes, "scan.pdf", "hash2")
        assert res_bad is not None
        assert res_bad.validation_passed is False
        assert res_bad.import_eligible is False
        assert res_bad.reconciliation_status == "REVIEW_REQUIRED"


def test_ml_classifier_abstains_on_personal_p2p_names_and_predicts_insurance_emi():
    # Personal names without /P2P/ tag must abstain rather than collide on char n-grams
    for p2p_narr in (
        "UPI/412345678901/ANKIT VERMA/ankit@oksbi",
        "UPI/412345678901/RAHUL SHARMA/rahul@okicici",
    ):
        assert ml_classifier.predict(p2p_narr, amount=500.0) is None
        cls_res = classifier.classify(
            TransactionClassificationInput(
                amount=Decimal("500.00"),
                direction="DEBIT",
                original_narration=p2p_narr,
                transaction_date=date(2026, 12, 10),
            )
        )
        assert cls_res.category == "Other Expense"
        assert cls_res.needs_review is True

    ins = ml_classifier.predict("UPI/lic@icici/LIC Insurance Premium/412345678923", amount=12000.0)
    assert ins is not None
    assert ins.category == "Insurance"

    emi = ml_classifier.predict("NACH-DR-BAJAJ FINANCE LOAN EMI-998877", amount=8500.0)
    assert emi is not None
    assert emi.category == "Loans & EMIs"

    # Concatenated merchant token (>=8 chars) still works and flags confirmation when word_hits==0
    concat = ml_classifier.predict("APOLLOPHARMACY RETAIL CHENNAI", amount=640.0)
    assert concat is not None
    assert concat.category == "Healthcare & Fitness"
    assert concat.needs_user_confirmation is True

