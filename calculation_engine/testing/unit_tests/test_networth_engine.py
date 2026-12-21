"""
Unit Tests: Net Worth Engine
Tests the core Net Worth = Total Assets - Total Liabilities formula,
multi-asset valuations, negative balances, and benchmark verification.
"""

from decimal import Decimal
import pytest
from fastapi.testclient import TestClient
from api.index import app
from calculation_engine.core.fx_policy import get_fx_policy
from calculation_engine.modules.networth_engine import NetWorthEngine
from calculation_engine.testing.test_fixtures.fixtures import (
    BENCHMARK_NET_WORTH_INPUT,
    EXPECTED_BENCHMARK_NET_WORTH,
)


@pytest.fixture
def engine():
    return NetWorthEngine()


def test_benchmark_net_worth(engine):
    """
    Benchmark Requirement from Master Prompt:
    Assets = ₹100,000, Liabilities = ₹15,000 -> Expected Net Worth = ₹85,000
    """
    res = engine.calculate(BENCHMARK_NET_WORTH_INPUT)
    assert res["total_assets"] == "100000.00"
    assert res["total_liabilities"] == "15000.00"
    assert res["net_worth"] == "85000.00"
    assert Decimal(res["net_worth"]) == EXPECTED_BENCHMARK_NET_WORTH
    assert res["is_solvent"] is True


def test_comprehensive_multi_asset_net_worth(engine):
    payload = {
        "accounts": [
            {"id": "a-1", "name": "HDFC Savings", "balance": "250000.00", "classification": "asset", "type": "Bank"},
            {"id": "a-2", "name": "Cash in Hand", "balance": "15000.00", "classification": "asset", "type": "Cash"},
            {"id": "a-3", "name": "HDFC Credit Card", "balance": "35000.00", "classification": "liability", "type": "Credit Card"},
        ],
        "stocks": [
            {"symbol": "RELIANCE", "quantity": "50", "current_price": "2950.00"},  # 147,500.00
            {"symbol": "TCS", "quantity": "25", "current_price": "4100.00"},       # 102,500.00
        ],
        "mutual_funds": [
            {"scheme_name": "Parag Parikh Flexi Cap", "units": "1500.25", "current_nav": "82.40"},  # 123,620.60
        ],
        "bonds": [
            {"name": "REC Bond", "quantity": "10", "current_price": "10500.00"},  # 105,000.00
        ],
        "bullion": [
            {"metal": "GOLD", "weight_grams": "20.000", "current_rate_per_gram": "8000.00"},  # 160,000.00
        ],
        "crypto": [
            {"asset": "BTC", "total_quantity": "0.05", "current_price_usd": "95000.00", "total_value_usd": "4750.00"}, # 4750 * 84 = 399,000
        ],
        "usd_inr_rate": "84.00",
    }

    res = engine.calculate(payload)

    # Liquid accounts: 250,000 + 15,000 = 265,000.00
    assert res["total_liquid_accounts"] == "265000.00"
    # Liabilities: 35,000.00
    assert res["total_liabilities"] == "35000.00"

    # Total investments:
    # Stocks: 147500 + 102500 = 250,000
    # MF: 1500.25 * 82.40 = 123,620.60
    # Bonds: 105,000
    # Bullion: 160,000
    # Crypto: 4750 * 84 = 399,000
    # Total investments = 250000 + 123620.60 + 105000 + 160000 + 399000 = 1,037,620.60
    assert res["total_investments"] == "1037620.60"

    # Total assets = 265000 + 1037620.60 = 1,302,620.60
    assert res["total_assets"] == "1302620.60"

    # Net worth = 1302620.60 - 35000 = 1,267,620.60
    assert res["net_worth"] == "1267620.60"
    assert res["is_solvent"] is True


def test_overdraft_negative_bank_balance(engine):
    payload = {
        "accounts": [
            # Overdrawn account
            {"name": "Checking Overdraft", "balance": "-5000.00", "classification": "asset", "type": "Bank"},
            {"name": "Cash", "balance": "10000.00", "classification": "asset", "type": "Cash"},
        ]
    }
    res = engine.calculate(payload)
    # Total assets: 10000 - 5000 = 5000.00
    assert res["total_assets"] == "5000.00"
    assert res["net_worth"] == "5000.00"


def test_negative_liability_balance_is_credit_surplus_not_debt(engine):
    res = engine.calculate({
        "accounts": [
            {"id": "a1", "name": "Savings", "type": "Bank", "classification": "asset", "balance": "10000.00"},
            {"id": "a2", "name": "ICICI Credit Card", "type": "Credit Card", "classification": "liability", "balance": "-500.00"},
            {"id": "a3", "name": "Axis Credit Card", "type": "Credit Card", "classification": "liability", "balance": "2000.00"},
        ]
    })
    assert res["total_assets"] == "10500.00"
    assert res["assets_breakdown"]["liquid_cash"] == "500.00"
    assert res["total_liabilities"] == "2000.00"
    assert res["liabilities_breakdown"]["credit_cards"] == "2000.00"
    assert res["net_worth"] == "8500.00"


def test_crypto_unavailable_or_stale_fx_degrades_pricing_fidelity(engine):
    payload_unavailable = {
        "accounts": [{"name": "Bank", "balance": "10000.00", "classification": "asset"}],
        "crypto": [{"asset": "BTC", "total_quantity": "0.1", "current_price_usd": "90000.00", "total_value_usd": "9000.00"}],
    }
    res_unavailable = engine.calculate(payload_unavailable)
    meta_unavailable = res_unavailable["valuation_metadata"]
    assert meta_unavailable["pricing_fidelity"] == "PARTIAL_FALLBACK"
    assert meta_unavailable["fx_available"] is False
    assert meta_unavailable["fx_unavailable"] is True
    assert meta_unavailable["usd_inr_exchange_rate"] is None
    assert meta_unavailable["fx_valuation"]["rate"] is None
    assert meta_unavailable["fx_valuation"]["available"] is False
    assert meta_unavailable["fx_valuation"]["source"] == "UNAVAILABLE"
    assert meta_unavailable["fx_valuation"]["is_stale"] is True
    assert meta_unavailable["fx_valuation"]["fallback_policy"] == "UNAVAILABLE"
    assert res_unavailable["assets_breakdown"]["crypto_usd"] == "9000.00"
    assert res_unavailable["assets_breakdown"]["crypto_inr"] == "0.00"
    assert res_unavailable["net_worth"] == "10000.00"
    assert len(meta_unavailable["valuation_warnings"]) >= 1

    payload_stale = {
        "accounts": [{"name": "Bank", "balance": "10000.00", "classification": "asset"}],
        "crypto": [{"asset": "BTC", "total_quantity": "0.1", "current_price_usd": "90000.00", "total_value_usd": "9000.00"}],
        "usd_inr_rate": "85.20",
        "usd_inr_rate_source": "LIVE_VERIFIED",
        "usd_inr_rate_timestamp": "2020-01-01T00:00:00Z",
    }
    res_stale = engine.calculate(payload_stale)
    assert res_stale["valuation_metadata"]["pricing_fidelity"] == "PARTIAL_FALLBACK"
    assert res_stale["valuation_metadata"]["fx_available"] is True
    assert res_stale["valuation_metadata"]["fx_valuation"]["is_stale"] is True


def test_fx_unavailable_without_crypto_keeps_full_market_fidelity(engine):
    res = engine.calculate({
        "accounts": [{"name": "Bank", "balance": "25000.00", "classification": "asset"}],
    })
    meta = res["valuation_metadata"]
    assert meta["pricing_fidelity"] == "FULL_MARKET"
    assert meta["fx_available"] is False
    assert meta["fx_unavailable"] is True
    assert meta["usd_inr_exchange_rate"] is None
    assert meta["fx_valuation"]["source"] == "UNAVAILABLE"
    assert meta["valuation_warnings"] == []


def test_fx_policy_config_rejects_hardcoded_fallback_and_handles_invalid_inputs(engine):
    policy = get_fx_policy()
    assert policy["fallback_policy"] == "UNAVAILABLE"
    assert policy["allow_hardcoded_fallback"] is False
    assert policy["hardcoded_fallback_rate"] is None

    for bad_fx in [None, 0, -85.0, "", "invalid", "NaN"]:
        res = engine.calculate({
            "accounts": [{"name": "Bank", "balance": "5000.00", "classification": "asset"}],
            "crypto": [{"asset": "ETH", "total_quantity": "1", "total_value_usd": "2000.00"}],
            "usd_inr_rate": bad_fx,
        })
        assert res["valuation_metadata"]["fx_available"] is False
        assert res["valuation_metadata"]["fx_valuation"]["source"] == "UNAVAILABLE"
        assert res["assets_breakdown"]["crypto_inr"] == "0.00"
        assert res["net_worth"] == "5000.00"

    explicit_unavail = engine.calculate({
        "accounts": [{"name": "Bank", "balance": "5000.00", "classification": "asset"}],
        "crypto": [{"asset": "ETH", "total_quantity": "1", "total_value_usd": "2000.00"}],
        "usd_inr_rate": "85.50",
        "usd_inr_rate_source": "UNAVAILABLE",
    })
    assert explicit_unavail["valuation_metadata"]["fx_available"] is False
    assert explicit_unavail["assets_breakdown"]["crypto_inr"] == "0.00"


def test_networth_api_route_does_not_default_hardcoded_fx():
    client = TestClient(app)
    res = client.post(
        "/api/calculations/networth",
        json={
            "user_id": "test_fx_user",
            "accounts": [{"name": "Savings", "balance": 10000.0, "classification": "asset"}],
            "crypto": [{"asset": "BTC", "total_quantity": 0.1, "total_value_usd": 9000.0}],
        },
    )
    assert res.status_code == 200
    data = res.json()["data"]
    assert data["valuation_metadata"]["fx_available"] is False
    assert data["valuation_metadata"]["fx_valuation"]["source"] == "UNAVAILABLE"
    assert data["valuation_metadata"]["usd_inr_exchange_rate"] is None
    assert data["assets_breakdown"]["crypto_inr"] == "0.00"
    assert data["net_worth"] == "10000.00"


def test_mutual_fund_and_bond_missing_price_marks_unavailable_never_substitutes_invested(engine):
    res = engine.calculate({
        "accounts": [{"name": "Savings", "balance": "10000.00", "classification": "asset"}],
        "mutual_funds": [
            {"scheme_name": "Unpriced MF", "units": "100", "current_nav": "0", "avg_nav": "0", "invested_amount": "50000.00"},
            {"scheme_name": "Cost-Basis MF", "units": "50", "current_nav": "0", "avg_nav": "120.00", "invested_amount": "6000.00"},
        ],
        "bonds": [
            {"name": "Unpriced Bond", "quantity": "2", "current_price": "0", "avg_buy_price": "0", "face_value": "0", "invested_amount": "2000.00"},
        ],
    })
    assert res["assets_breakdown"]["mutual_funds"] == "6000.00"
    assert res["assets_breakdown"]["bonds"] == "0.00"
    assert res["net_worth"] == "16000.00"
    assert res["calculation_status"] == "MISSING_INPUT"
    assert res["metric_statuses"]["holdings_valuation"] == "MISSING_INPUT"
    assert res["valuation_metadata"]["unavailable_holdings_count"] == 2
    assert res["valuation_metadata"]["unavailable_details"]["mutual_funds"] == 1
    assert res["valuation_metadata"]["unavailable_details"]["bonds"] == 1
    assert any("UNAVAILABLE" in w for w in res["valuation_metadata"]["valuation_warnings"])

