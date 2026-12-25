"""
Integration Tests: Phase-2 Advanced Calculation & Intelligence Endpoints
Verifies FastAPI endpoints for RiskAllocationEngine, DebtOptimizationEngine,
GoalPlanningEngine, FnoQuantEngine, upgraded /forecast/runway and /analytics/anomalies,
/calculations/health, and service-delegation authentication.
"""

import pytest
from fastapi.testclient import TestClient

from api.index import app


@pytest.fixture
def client():
    return TestClient(app)


def test_health_lists_all_twelve_active_modules(client):
    res = client.get("/api/calculations/health")
    assert res.status_code == 200
    data = res.json()
    assert data["status"] == "healthy"
    for mod in (
        "ExpenseEngine",
        "IncomeEngine",
        "BudgetEngine",
        "NetWorthEngine",
        "InvestmentEngine",
        "PortfolioEngine",
        "ReconciliationEngine",
        "TaxEngine",
        "RiskAllocationEngine",
        "DebtOptimizationEngine",
        "GoalPlanningEngine",
        "FnoQuantEngine",
    ):
        assert mod in data["active_modules"]


def test_portfolio_risk_endpoint(client):
    payload = {
        "user_id": "integ_user_1",
        "holdings": [
            {"symbol": "NIFTY50", "asset_class": "equity", "current_value": "80000.00"},
            {"symbol": "GILT", "asset_class": "debt_bonds", "current_value": "15000.00"},
            {"symbol": "SGB", "asset_class": "bullion", "current_value": "5000.00"},
        ],
        "monthly_investment_surplus": "20000.00",
        "return_series": [0.02, 0.03, -0.04, 0.05, 0.01, -0.02, 0.03, 0.025],
        "periods_per_year": 12,
    }
    res = client.post("/api/calculations/portfolio-risk", json=payload)
    assert res.status_code == 200
    body = res.json()
    assert body["metadata"]["calculation_type"] == "RISK_ALLOCATION"
    assert body["metadata"]["status"] == "SUCCESS"
    data = body["data"]
    assert data["portfolio_value"] == "100000.00"
    assert data["concentration_risk"]["diversification_grade"] == "CONCENTRATED"
    assert data["asset_allocation"]["inflow_only_rebalance"]["applicable"] is True
    assert data["risk_adjusted_metrics"]["metrics_available"] is True
    assert data["risk_adjusted_metrics"]["sharpe_ratio"] is not None
    assert data["risk_adjusted_metrics"]["cvar_95_pct"] <= data["risk_adjusted_metrics"]["historical_var_95_pct"]


def test_debt_optimization_endpoint(client):
    payload = {
        "user_id": "integ_user_1",
        "loan": {"principal": 500000, "apr_pct": 10.5, "tenure_months": 36},
        "debts": [
            {"id": "cc1", "name": "Card", "balance": 50000, "apr_pct": 42.0, "min_payment": 2500},
            {"id": "auto1", "name": "Auto", "balance": 200000, "apr_pct": 9.5, "min_payment": 6500},
        ],
        "extra_monthly_budget": 5000,
        "arbitrage": {
            "surplus_amount": 100000,
            "loan_apr_pct": 9.5,
            "expected_investment_return_pct": 12.0,
        },
        "credit_cards": [
            {"id": "c1", "name": "HDFC Regalia", "credit_limit": 100000, "outstanding": 50000},
        ],
        "monthly_net_income": 80000,
    }
    res = client.post("/api/calculations/debt", json=payload)
    assert res.status_code == 200
    body = res.json()
    assert body["metadata"]["calculation_type"] == "DEBT_OPTIMIZATION"
    data = body["data"]
    assert data["amortization"]["monthly_emi"] == "16251.22"
    assert data["payoff_simulation"]["recommended_strategy"] == "avalanche"
    assert data["credit_card_analysis"]["cards"][0]["paydown_for_30_pct"] == "20000.00"
    assert data["foir_metrics"]["risk_band"] == "HEALTHY"


def test_goal_planning_endpoint(client):
    payload = {
        "user_id": "integ_user_1",
        "category": "Education",
        "target_amount": 1000000,
        "current_amount": 100000,
        "months_remaining": 84,
        "expected_return_pct": 12.0,
        "annual_step_up_pct": 10.0,
        "num_simulations": 300,
        "random_seed": 42,
        "goals": [
            {"id": "g1", "title": "Emergency", "priority": "critical", "target_date": "2027-03-01", "required_monthly_sip": 15000},
            {"id": "g2", "title": "Home", "priority": "high", "target_date": "2029-12-01", "required_monthly_sip": 25000},
        ],
        "available_monthly_surplus": 30000,
        "reference_date": "2026-12-01",
    }
    res = client.post("/api/calculations/goals", json=payload)
    assert res.status_code == 200
    body = res.json()
    assert body["metadata"]["calculation_type"] == "GOAL_PLANNING"
    data = body["data"]
    assert data["inflation_rate_pct"] == 9.0
    assert data["required_monthly_sip"] > 0
    assert 0 < data["required_step_up_initial_sip"] < data["required_monthly_sip"]
    assert data["glide_path"]["equity_pct"] == 75.0
    assert data["multi_goal_allocation"]["total_allocated_monthly_sip"] == 30000.0


def test_fno_quant_endpoint_and_missing_spot_guard(client):
    payload = {
        "user_id": "integ_user_1",
        "option": {
            "spot": 24000,
            "strike": 24200,
            "time_to_expiry_years": 30 / 365.0,
            "volatility": 0.16,
            "option_type": "CE",
        },
        "legs": [
            {"instrument_type": "PE", "side": "BUY", "strike": 23600, "quantity": 50, "entry_price": 50},
            {"instrument_type": "PE", "side": "SELL", "strike": 23800, "quantity": 50, "entry_price": 110},
            {"instrument_type": "CE", "side": "SELL", "strike": 24200, "quantity": 50, "entry_price": 105},
            {"instrument_type": "CE", "side": "BUY", "strike": 24400, "quantity": 50, "entry_price": 45},
        ],
        "spot": 24000,
        "trades": [
            {"instrument_type": "FUT", "side": "BUY", "quantity": 50, "entry_price": 24000, "exit_price": 24200},
        ],
    }
    res = client.post("/api/calculations/fno", json=payload)
    assert res.status_code == 200
    body = res.json()
    assert body["metadata"]["calculation_type"] == "FNO_QUANT"
    data = body["data"]
    assert data["option_greeks"]["moneyness"] == "OTM"
    assert data["strategy_analysis"]["strategy_name"] == "Iron Condor"
    assert data["strategy_analysis"]["breakevens"] == [23680.0, 24320.0]
    assert data["icai_turnover_audit"]["total_turnover"] == "10000.00"

    # Missing spot when legs are supplied must fail gracefully with 422 (never KeyError 500)
    bad_res = client.post(
        "/api/calculations/fno",
        json={
            "user_id": "integ_user_1",
            "legs": [
                {"instrument_type": "CE", "side": "BUY", "strike": 24000, "quantity": 50, "entry_price": 150},
            ],
        },
    )
    assert bad_res.status_code == 422

    # Engine-level guard also raises InvalidFinancialDataError instead of KeyError
    from calculation_engine.core.exceptions import InvalidFinancialDataError
    from calculation_engine.modules.fno_engine import FnoQuantEngine

    with pytest.raises(InvalidFinancialDataError, match="spot"):
        FnoQuantEngine().calculate({
            "legs": [{"instrument_type": "CE", "side": "BUY", "strike": 24000, "quantity": 50, "entry_price": 150}],
        })


def test_forecast_runway_and_anomalies_endpoints_wired_to_advanced_intelligence(client):
    runway_res = client.post(
        "/api/py/forecast/runway",
        json={
            "liquid_cash": 180000.0,
            "monthly_expenses": [35000.0, 42000.0, 48000.0, 55000.0],
            "monthly_income": [50000.0, 65000.0, 52000.0, 61000.0],
            "recurring_monthly_commitments": 22000.0,
        },
    )
    assert runway_res.status_code == 200
    rw = runway_res.json()
    assert rw["average_monthly_burn"] == 45000.0
    assert rw["holt_projected_burn"] is not None and rw["holt_projected_burn"] > 55000.0
    assert rw["safe_daily_discretionary_spend"] == pytest.approx(1166.67, abs=0.01)
    assert rw["cashflow_at_risk_95_monthly"] is not None
    assert rw["monte_carlo"]["models_income_volatility"] is True

    anom_res = client.post(
        "/api/py/analytics/anomalies",
        json={
            "transactions": [
                {"id": "fd1", "title": "Fine Dine", "category": "Food & Dining", "amount": 2800, "date": "2026-11-01"},
                {"id": "fd2", "title": "Hotel Buffet", "category": "Food & Dining", "amount": 3200, "date": "2026-11-02"},
                {"id": "fd3", "title": "Team Dinner", "category": "Food & Dining", "amount": 2900, "date": "2026-11-03"},
                {"id": "fd4", "title": "Family Feast", "category": "Food & Dining", "amount": 2700, "date": "2026-11-04"},
                {"id": "qm_base", "title": "QuickMart", "category": "Groceries", "amount": 400, "date": "2026-11-01"},
                {"id": "qm_b1", "title": "QuickMart", "category": "Groceries", "amount": 380, "date": "2026-11-25"},
                {"id": "qm_b2", "title": "QuickMart", "category": "Groceries", "amount": 410, "date": "2026-11-26"},
                {"id": "qm_b3", "title": "QuickMart", "category": "Groceries", "amount": 420, "date": "2026-11-27"},
                {"id": "nf1", "title": "Netflix India", "category": "Entertainment", "amount": 499, "date": "2026-09-15", "is_recurring": True},
                {"id": "nf2", "title": "Netflix India", "category": "Entertainment", "amount": 499, "date": "2026-10-15", "is_recurring": True},
                {"id": "nf3", "title": "Netflix India", "category": "Entertainment", "amount": 649, "date": "2026-11-15", "is_recurring": True},
            ]
        },
    )
    assert anom_res.status_code == 200
    anom = anom_res.json()
    types = {item["id"]: item["anomaly_type"] for item in anom["items"]}
    assert types.get("nf3") == "price_creep"
    assert any(types.get(k) == "velocity_burst" for k in ("qm_b1", "qm_b2", "qm_b3"))


def test_new_endpoints_honor_internal_service_auth_isolation(client, monkeypatch):
    from calculation_engine.api.auth import create_service_delegation_token

    test_key = "test-phase2-service-key"
    delegation_secret = "test-phase2-delegation-secret-distinct"
    monkeypatch.setenv("INTERNAL_SERVICE_KEY", test_key)
    monkeypatch.setenv("SERVICE_DELEGATION_SECRET", delegation_secret)
    token = create_service_delegation_token("user_a")

    ok_res = client.post(
        "/api/calculations/goals",
        json={"target_amount": 100000, "months_remaining": 12, "random_seed": 1},
        headers={
            "X-Internal-Service-Key": test_key,
            "X-Service-Delegation-Token": token,
            "X-User-Id": "user_a",
        },
    )
    assert ok_res.status_code == 200

    # Replaying the exact same delegation token is rejected with 401
    replay_res = client.post(
        "/api/calculations/goals",
        json={"target_amount": 100000, "months_remaining": 12, "random_seed": 1},
        headers={
            "X-Internal-Service-Key": test_key,
            "X-Service-Delegation-Token": token,
            "X-User-Id": "user_a",
        },
    )
    assert replay_res.status_code == 401

    # Fresh token for user_a still cannot impersonate user_b (403)
    fresh_token = create_service_delegation_token("user_a")
    denied_res = client.post(
        "/api/calculations/goals",
        json={"target_amount": 100000, "months_remaining": 12, "random_seed": 1},
        headers={
            "X-Internal-Service-Key": test_key,
            "X-Service-Delegation-Token": fresh_token,
            "X-User-Id": "user_b",
        },
    )
    assert denied_res.status_code == 403
