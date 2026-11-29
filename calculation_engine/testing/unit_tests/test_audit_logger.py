"""
Unit Tests: Durable Audit Logger Persistence, Retry Recovery, Failure Logging & Metrics Separation
"""

import io
import json
import os
import urllib.error
import pytest

from calculation_engine.audit.calculation_logger import (
    record_calculation_audit,
    flush_pending_audit_logs,
    get_calculation_history,
    get_validation_metrics,
    clear_audit_history_for_testing,
)
from calculation_engine.core.base_calculator import BaseCalculator


class _DummyHTTPResp:
    def __init__(self, status: int = 201, body: str = ""):
        self.status = status
        self._body = body.encode("utf-8")

    def read(self):
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


def test_durable_write_completes_synchronously_and_retries_transient_db_failures(tmp_path, monkeypatch):
    spool_file = tmp_path / "audit_spool.jsonl"
    monkeypatch.setenv("ARTHAX_AUDIT_SPOOL_PATH", str(spool_file))
    monkeypatch.setenv("ARTHAX_AUDIT_TEST_DB_ENABLED", "1")
    monkeypatch.setenv("NEXT_PUBLIC_SUPABASE_URL", "https://real-project.supabase.co")
    monkeypatch.setenv("SUPABASE_SERVICE_ROLE_KEY", "test-service-role-key")
    clear_audit_history_for_testing()

    attempts = {"post": 0}
    posted_rows = []

    def fake_urlopen(req, timeout=2.0):
        if req.get_method() == "POST":
            attempts["post"] += 1
            if attempts["post"] < 3:
                raise urllib.error.URLError("transient database connection reset")
            posted_rows.extend(json.loads(req.data.decode("utf-8")))
            return _DummyHTTPResp(201)
        return _DummyHTTPResp(200, json.dumps([]))

    monkeypatch.setattr("urllib.request.urlopen", fake_urlopen)

    rec = record_calculation_audit(
        calculation_id="calc-retry-1",
        calculation_type="TAX",
        user_id="user-1",
        version="2.0.0",
        execution_time_ms=12.4,
        status="SUCCESS",
        result_summary={"total_tax": "5000.00"},
    )

    assert rec["persisted"] is True
    assert attempts["post"] == 3
    assert len(posted_rows) == 1
    assert posted_rows[0]["calculation_id"] == "calc-retry-1"
    assert not os.path.exists(spool_file)


def test_spool_recovery_across_serverless_cold_start_and_metrics_separation(tmp_path, monkeypatch):
    spool_file = tmp_path / "audit_spool.jsonl"
    monkeypatch.setenv("ARTHAX_AUDIT_SPOOL_PATH", str(spool_file))
    monkeypatch.setenv("ARTHAX_AUDIT_TEST_DB_ENABLED", "1")
    monkeypatch.setenv("NEXT_PUBLIC_SUPABASE_URL", "https://real-project.supabase.co")
    monkeypatch.setenv("SUPABASE_SERVICE_ROLE_KEY", "test-service-role-key")
    clear_audit_history_for_testing()

    db_rows = []
    db_online = {"up": False}

    def fake_urlopen(req, timeout=2.0):
        if not db_online["up"]:
            raise urllib.error.URLError("database outage")
        if req.get_method() == "POST":
            for row in json.loads(req.data.decode("utf-8")):
                if not any(r["calculation_id"] == row["calculation_id"] for r in db_rows):
                    db_rows.append(row)
            return _DummyHTTPResp(201)
        return _DummyHTTPResp(200, json.dumps(db_rows))

    monkeypatch.setattr("urllib.request.urlopen", fake_urlopen)

    # Execute a failing calculation during DB outage (persisted to local durable spool)
    class _FailingCalc(BaseCalculator):
        CALCULATION_TYPE = "NETWORTH"

        def calculate(self, inputs, context=None):
            raise ValueError("Missing valuation price")

    with pytest.raises(ValueError, match="Missing valuation price"):
        _FailingCalc().execute({}, user_id="user-outage")

    assert os.path.exists(spool_file)
    metrics_during_outage = get_validation_metrics()
    assert metrics_during_outage["pending_spool_count"] == 1
    assert metrics_during_outage["metrics_scope"] == "in_memory_ephemeral"
    assert metrics_during_outage["persistent_metrics"]["available"] is False
    assert metrics_during_outage["in_memory_metrics"]["failed_calculations"] == 1

    # Simulate serverless termination / cold start wiping in-memory ring buffer & counters,
    # keeping ONLY the durable spool file on disk, then bring DB back online
    from calculation_engine.audit import calculation_logger as cl
    with cl._AUDIT_LOCK:
        cl._CALCULATION_HISTORY.clear()
        cl._METRICS["total_executed"] = 0
        cl._METRICS["successful"] = 0
        cl._METRICS["failed"] = 0
        cl._METRICS["module_counts"].clear()

    # Spooled record is still visible before flush
    hist_before_flush = get_calculation_history(user_id="user-outage")
    assert len(hist_before_flush) == 1
    assert hist_before_flush[0]["status"] == "FAILED"
    assert hist_before_flush[0]["source"] == "local_spool"

    db_online["up"] = True
    flush_res = flush_pending_audit_logs()
    assert flush_res == {"flushed": 1, "remaining": 0}
    assert len(db_rows) == 1
    assert db_rows[0]["status"] == "FAILED"

    metrics_recovered = get_validation_metrics()
    assert metrics_recovered["metrics_scope"] == "persistent_postgres"
    assert metrics_recovered["persistent_metrics"]["available"] is True
    assert metrics_recovered["persistent_metrics"]["failed_calculations"] == 1
    assert metrics_recovered["in_memory_metrics"]["total_calculations_executed"] == 0
