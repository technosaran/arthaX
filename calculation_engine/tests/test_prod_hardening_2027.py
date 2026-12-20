import os
from fastapi.testclient import TestClient

import api.index as py_app_module
from calculation_engine.api import rate_limit as rl_module
from calculation_engine.audit import calculation_logger as logger_module


def test_health_endpoints_use_memory_rate_limiter_without_upstash_io(monkeypatch):
    """Render/keepalive health probes must never call Upstash Redis REST commands."""
    calls = []

    def _forbidden_redis(*args, **kwargs):
        calls.append((args, kwargs))
        raise AssertionError("Upstash Redis must not be called on health endpoints")

    monkeypatch.setattr(rl_module, "_consume_upstash_redis", _forbidden_redis)
    monkeypatch.setenv("UPSTASH_REDIS_REST_URL", "https://example.upstash.io")
    monkeypatch.setenv("UPSTASH_REDIS_REST_TOKEN", "fake-token")
    monkeypatch.setenv("ARTHAX_RATE_LIMIT_ENABLED", "1")
    monkeypatch.setenv("ARTHAX_RATE_LIMIT_TEST_REDIS_ENABLED", "1")

    client = TestClient(py_app_module.app)
    r1 = client.get("/api/py/health")
    r2 = client.get("/health")

    assert r1.status_code == 200
    assert r2.status_code == 200
    assert "X-RateLimit-Limit" in r1.headers
    assert "X-RateLimit-Remaining" in r1.headers
    assert calls == []


def test_calculation_logger_and_rate_limit_stay_isolated_in_non_pytest_test_mode(monkeypatch):
    """Vitest Python child processes set NODE_ENV=test / ARTHAX_DISABLE_DOTENV=1 without PYTEST_CURRENT_TEST."""
    monkeypatch.delenv("PYTEST_CURRENT_TEST", raising=False)
    monkeypatch.delenv("ARTHAX_AUDIT_TEST_DB_ENABLED", raising=False)
    monkeypatch.delenv("ARTHAX_AUDIT_TEST_REDIS_ENABLED", raising=False)
    monkeypatch.delenv("ARTHAX_RATE_LIMIT_TEST_REDIS_ENABLED", raising=False)
    monkeypatch.setenv("NODE_ENV", "test")
    monkeypatch.setenv("ARTHAX_DISABLE_DOTENV", "1")
    monkeypatch.setenv("NEXT_PUBLIC_SUPABASE_URL", "https://prod.supabase.co")
    monkeypatch.setenv("SUPABASE_SERVICE_ROLE_KEY", "prod-service-key")
    monkeypatch.setenv("UPSTASH_REDIS_REST_URL", "https://prod.upstash.io")
    monkeypatch.setenv("UPSTASH_REDIS_REST_TOKEN", "prod-redis-token")

    assert logger_module._get_supabase_audit_creds() is None
    assert logger_module._get_redis_dlq_creds() is None
    assert rl_module._get_upstash_redis_creds() is None
    assert os.getenv("ARTHAX_DISABLE_DOTENV") == "1"
