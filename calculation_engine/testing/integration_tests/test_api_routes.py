"""
Integration Tests: FastAPI Calculation Endpoints
Verifies end-to-end HTTP request processing, response validation, audit history, and health.
"""

import pytest
from fastapi.testclient import TestClient
from api.index import app


@pytest.fixture
def client():
    return TestClient(app)


def test_health_endpoint(client):
    res = client.get("/api/calculations/health")
    assert res.status_code == 200
    data = res.json()
    assert data["status"] == "healthy"
    assert "ExpenseEngine" in data["active_modules"]


def test_expenses_api(client):
    payload = {
        "user_id": "test_user_1",
        "transactions": [
            {"id": "t-1", "title": "Coffee", "amount": 250.0, "category": "Food"},
            {"id": "t-2", "title": "Fuel", "amount": 1500.0, "category": "Transport"},
        ],
    }
    res = client.post("/api/calculations/expenses", json=payload)
    assert res.status_code == 200
    json_data = res.json()
    assert "data" in json_data
    assert "metadata" in json_data
    assert json_data["data"]["total_net_expense"] == "1750.00"
    assert json_data["metadata"]["calculation_type"] == "EXPENSE"
    assert json_data["metadata"]["status"] == "SUCCESS"


def test_networth_api(client):
    payload = {
        "user_id": "test_user_1",
        "accounts": [
            {"id": "acc-1", "name": "Savings", "balance": 100000.0, "classification": "asset"},
            {"id": "acc-2", "name": "Loan", "balance": 15000.0, "classification": "liability"},
        ],
    }
    res = client.post("/api/calculations/networth", json=payload)
    assert res.status_code == 200
    json_data = res.json()
    assert json_data["data"]["net_worth"] == "85000.00"


def test_networth_api_with_internal_service_key(client, monkeypatch):
    from calculation_engine.api.auth import create_service_delegation_token

    test_key = "test-service-key-999"
    delegation_secret = "test-delegation-secret-999-distinct"
    monkeypatch.setenv("INTERNAL_SERVICE_KEY", test_key)
    monkeypatch.setenv("SERVICE_DELEGATION_SECRET", delegation_secret)
    delegation_token = create_service_delegation_token("test_user_1")
    payload = {
        "user_id": "test_user_1",
        "accounts": [
            {"id": "acc-1", "name": "Savings", "balance": 100000.0, "classification": "asset"},
            {"id": "acc-2", "name": "Loan", "balance": 15000.0, "classification": "liability"},
        ],
    }
    res = client.post(
        "/api/calculations/networth",
        json=payload,
        headers={
            "X-Internal-Service-Key": test_key,
            "X-Service-Delegation-Token": delegation_token,
            "X-User-Id": "test_user_1",
        },
    )
    assert res.status_code == 200
    json_data = res.json()
    assert json_data["data"]["net_worth"] == "85000.00"


def test_tax_api(client):
    payload = {
        "user_id": "test_user_1",
        "assessment_year": "2025-2026",
        "tax_slab_rate": 0.30,
        "transactions": [
            {"symbol": "TCS", "type": "BUY", "quantity": 10, "price": 3000.0, "date": "2023-01-01", "asset_class": "equity"},
            {"symbol": "TCS", "type": "SELL", "quantity": 10, "price": 4000.0, "date": "2024-05-01", "asset_class": "equity"},
        ],
    }
    res = client.post("/api/calculations/tax", json=payload)
    assert res.status_code == 200
    json_data = res.json()
    assert "data" in json_data
    assert json_data["data"]["realized"]["equityLtcgGain"] == 10000.00
    assert json_data["metadata"]["calculation_type"] == "TAX"


def test_validation_dashboard_and_history_api(client):
    # Validation metrics
    val_res = client.get("/api/calculations/validation")
    assert val_res.status_code == 200
    val_data = val_res.json()
    assert "total_calculations_executed" in val_data
    assert val_data["total_calculations_executed"] > 0
    assert val_data["validation_pass_rate_percent"] == 100.0

    # History audit trail
    hist_res = client.get("/api/calculations/history?limit=10")
    assert hist_res.status_code == 200
    hist_data = hist_res.json()
    assert "history" in hist_data
    assert len(hist_data["history"]) > 0
    first_event = hist_data["history"][0]
    assert "calculation_id" in first_event
    assert "calculation_type" in first_event


def test_statement_parse_api(client):
    import base64
    sbi_csv = b"""Account Name : Tech Pro
Account Number : 00000012345678901
IFS Code : SBIN0001234
Txn Date,Value Date,Description,Ref No./Cheque No.,Branch Code,Debit,Credit,Balance
01/11/2026,01/11/2026,TRANSFER TO UPI/SWIGGY/swiggy@icici,UPI/112233,0,500.00,,49500.00
05/11/2026,05/11/2026,SALARY CREDIT NOV 2026 CMS/998877,CMS/998877,0,,100000.00,149500.00
"""
    b64_payload = base64.b64encode(sbi_csv).decode("utf-8")
    payload = {
        "user_id": "test_user_1",
        "filename": "sbi_statement.csv",
        "content_base64": b64_payload,
    }
    res = client.post("/api/statements/parse", json=payload)
    assert res.status_code == 200
    json_data = res.json()
    assert json_data["success"] is True
    assert json_data["parsing_success"] is True
    assert json_data["validation_passed"] is True
    assert json_data["import_eligible"] is True
    assert json_data["reconciliation_status"] in ("RECONCILED", "VALIDATED_CHAIN")
    result = json_data["result"]
    assert result["bank_name"] == "SBI"
    assert len(result["transactions"]) == 2
    # Verify enrichment
    tx_swiggy = result["transactions"][0]
    assert tx_swiggy["merchant_name"] == "Swiggy"
    assert tx_swiggy["category"] == "Food & Dining"
    tx_sal = result["transactions"][1]
    assert tx_sal["category"] == "Salary"
    assert tx_sal["transaction_type"] == "SALARY"


def test_statement_parse_api_validation_failure_outer_success_false(client):
    import base64
    import pymupdf

    doc = pymupdf.open()
    page = doc.new_page()
    y = 50
    for ln in [
        "CANARA BANK - Account Statement",
        "Account Number: XXXXXX4321",
        "Opening Balance: 10,000.00   Closing Balance: 25,000.00",
        "05 Nov 2026 Miscellaneous Transfer 5,000.00",
    ]:
        page.insert_text((40, y), ln, fontsize=10)
        y += 18
    pdf_bytes = doc.tobytes()
    doc.close()

    res = client.post(
        "/api/statements/parse",
        json={
            "user_id": "test_user_1",
            "filename": "canara_unverified.pdf",
            "content_base64": base64.b64encode(pdf_bytes).decode("utf-8"),
        },
    )
    assert res.status_code == 200
    body = res.json()
    assert body["success"] is False
    assert body["parsing_success"] is True
    assert body["validation_passed"] is False
    assert body["import_eligible"] is False
    assert body["reconciliation_status"] in ("REVIEW_REQUIRED", "DISCREPANCY")
    assert body["result"]["success"] is False
    assert body["result"]["import_eligible"] is False


def test_transactions_classify_batch_api(client):
    payload = {
        "user_id": "test_user_1",
        "transactions": [
            {
                "id": "tx-1",
                "account_id": "acc-sbi",
                "amount": 25000.0,
                "direction": "DEBIT",
                "date": "2026-11-01",
                "original_narration": "TRANSFER TO HDFC INTER ACCOUNT",
            },
            {
                "id": "tx-2",
                "account_id": "acc-hdfc",
                "amount": 25000.0,
                "direction": "CREDIT",
                "date": "2026-11-01",
                "original_narration": "TRANSFER FROM SBI SAVINGS",
            },
            {
                "id": "tx-3",
                "account_id": "acc-sbi",
                "amount": 499.0,
                "direction": "DEBIT",
                "date": "2026-11-03",
                "original_narration": "UPI/P2M/12345/ZOMATO/zomato@axis/ORDER",
            },
        ],
    }
    res = client.post("/api/transactions/classify", json=payload)
    assert res.status_code == 200
    data = res.json()
    assert data["success"] is True
    # Matching amounts and generic transfer words are not enough to prove an internal transfer.
    assert data["transfers_detected"] == 0
    classified = data["classified_transactions"]
    assert len(classified) == 3
    # Zomato check
    assert classified[2]["merchant_name"] == "Zomato"
    assert classified[2]["category"] == "Food & Dining"


def test_calculation_health_readiness_and_extended_request_schemas(client):
    health = client.get("/api/calculations/health")
    assert health.status_code == 200
    h_json = health.json()
    assert h_json["status"] == "healthy"
    assert h_json["ready"] is True
    assert h_json["engine_provenance"] == "python_fastapi_afce"
    assert h_json["checks"]["engines_loaded"] is True
    assert h_json["checks"]["fx_policy_loaded"] is True

    port_res = client.post(
        "/api/calculations/portfolio",
        json={
            "holdings": [
                {
                    "symbol": "TCS",
                    "quantity": 10,
                    "avg_buy_price": 3000,
                    "current_price": 3600,
                    "purchase_date": "2025-01-01",
                }
            ],
            "transactions": [],
            "valuation_date": "2026-01-01",
            "sub_periods": [
                {"start_value": 10000, "end_value": 11000, "cash_flow": 0},
                {"start_value": 11000, "end_value": 12100, "cash_flow": 0},
            ],
        },
    )
    assert port_res.status_code == 200
    port_data = port_res.json()["data"]
    assert port_data["twr"]["twr_percent"] == 21.0
    assert port_data["portfolio_holding_years"] == 1.0

    tax_res = client.post(
        "/api/calculations/tax",
        json={
            "assessment_year": "2026-2027",
            "buy_lots": [
                {
                    "symbol": "INFY",
                    "asset_class": "equity",
                    "quantity": 10,
                    "price": 1000,
                    "buy_date": "2024-01-01",
                }
            ],
            "sell_orders": [
                {
                    "symbol": "INFY",
                    "asset_class": "equity",
                    "quantity": 10,
                    "price": 1500,
                    "sell_date": "2025-08-01",
                }
            ],
        },
    )
    assert tax_res.status_code == 200
    assert tax_res.json()["data"]["realized"]["equityStcgGain"] == 0.0
    assert tax_res.json()["data"]["realized"]["equityLtcgGain"] == 5000.0


def test_py_health_reports_render_runtime_and_ocr_flag(client, monkeypatch):
    monkeypatch.setenv("RENDER", "true")
    res = client.get("/api/py/health")
    assert res.status_code == 200
    data = res.json()
    assert data["status"] == "healthy"
    assert data["runtime"] == "render-container-python"
    assert isinstance(data["ocr_available"], bool)


def test_fastapi_openapi_schema_contract():
    from api.index import app

    spec = app.openapi()
    paths = spec.get("paths", {})
    for expected in (
        "/api/py/health",
        "/api/py/statements/parse",
        "/api/py/investments/parse-statement",
        "/api/py/analytics/tax",
        "/api/py/forecast/runway",
    ):
        assert expected in paths, f"Missing OpenAPI route {expected}"
    assert "schemas" in spec.get("components", {})

