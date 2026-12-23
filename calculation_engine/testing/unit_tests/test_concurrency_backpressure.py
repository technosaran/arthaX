"""
Unit & Integration Tests for Python Engine Concurrency Backpressure & Timeouts.
Verifies bounded in-flight execution, structured 503 overload responses, 504 timeouts,
health-probe bypass, and telemetry snapshot accuracy on api.index:app.
"""

import asyncio
import time
import httpx
import pytest

import api.index as py_api
from calculation_engine.api.concurrency import reset_concurrency_state_for_testing


@pytest.fixture(autouse=True)
def _reset_limiter():
    reset_concurrency_state_for_testing()
    yield
    reset_concurrency_state_for_testing()


def test_health_exposes_concurrency_snapshot():
    async def _run():
        transport = httpx.ASGITransport(app=py_api.app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            res = await client.get("/api/py/health")
            assert res.status_code == 200
            body = res.json()
            assert body["status"] == "healthy"
            conc = body["concurrency"]
            assert conc["active_requests"] == 0
            assert conc["max_concurrent_requests"] >= 1
            assert conc["rejected_overload_total"] == 0
            assert conc["timed_out_total"] == 0

    asyncio.run(_run())


def test_concurrency_backpressure_returns_503_and_bypasses_health(monkeypatch):
    monkeypatch.setenv("ARTHAX_PY_MAX_CONCURRENT_REQUESTS", "1")
    monkeypatch.setenv("ARTHAX_PY_QUEUE_WAIT_SECONDS", "0.02")
    monkeypatch.setenv("ARTHAX_PY_REQUEST_TIMEOUT_SECONDS", "5.0")

    orig = py_api.calculate_runway_logic

    def slow_runway(*args, **kwargs):
        time.sleep(0.25)
        return orig(*args, **kwargs)

    monkeypatch.setattr(py_api, "calculate_runway_logic", slow_runway)

    payload = {"liquid_cash": 100000, "monthly_expenses": [10000, 12000, 11000]}

    async def _run():
        transport = httpx.ASGITransport(app=py_api.app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            t1 = asyncio.create_task(client.post("/api/py/forecast/runway", json=payload))
            await asyncio.sleep(0.05)

            # Health probe must bypass the compute concurrency gate and succeed immediately
            health_res = await client.get("/api/py/health")
            assert health_res.status_code == 200
            assert health_res.json()["concurrency"]["active_requests"] == 1

            # Concurrent compute request beyond capacity must fail fast with structured 503
            r2 = await client.post("/api/py/forecast/runway", json=payload)
            assert r2.status_code == 503
            assert r2.headers.get("retry-after") == "1"
            assert r2.headers.get("x-request-id")
            assert r2.json()["code"] == "ENGINE_OVERLOADED"

            r1 = await t1
            assert r1.status_code == 200

            post_health = await client.get("/api/py/health")
            assert post_health.json()["concurrency"]["active_requests"] == 0
            assert post_health.json()["concurrency"]["rejected_overload_total"] == 1

    asyncio.run(_run())


def test_request_timeout_returns_504_and_releases_slot(monkeypatch):
    monkeypatch.setenv("ARTHAX_PY_MAX_CONCURRENT_REQUESTS", "1")
    monkeypatch.setenv("ARTHAX_PY_QUEUE_WAIT_SECONDS", "0.25")
    monkeypatch.setenv("ARTHAX_PY_REQUEST_TIMEOUT_SECONDS", "0.08")

    orig = py_api.calculate_runway_logic
    should_block = True

    def controlled_runway(*args, **kwargs):
        if should_block:
            time.sleep(0.30)
        return orig(*args, **kwargs)

    monkeypatch.setattr(py_api, "calculate_runway_logic", controlled_runway)
    payload = {"liquid_cash": 100000, "monthly_expenses": [10000, 12000, 11000]}

    async def _run():
        nonlocal should_block
        transport = httpx.ASGITransport(app=py_api.app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            res_timeout = await client.post("/api/py/forecast/runway", json=payload)
            assert res_timeout.status_code == 504
            assert res_timeout.headers.get("retry-after") == "2"
            assert res_timeout.headers.get("x-request-id")
            assert res_timeout.json()["code"] == "ENGINE_TIMEOUT"

            # Wait for the timed-out worker thread to finish, then verify slot was released
            await asyncio.sleep(0.30)
            should_block = False
            res_ok = await client.post("/api/py/forecast/runway", json=payload)
            assert res_ok.status_code == 200

            health_res = await client.get("/api/py/health")
            conc = health_res.json()["concurrency"]
            assert conc["active_requests"] == 0
            assert conc["timed_out_total"] == 1

    asyncio.run(_run())
