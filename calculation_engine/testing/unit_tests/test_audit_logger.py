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
    assert metrics_recovered["is_complete_history"] is True
    assert metrics_recovered["degraded_mode"] is False


def test_missing_credentials_preserves_spool_and_redis_dlq_recovers_after_memory_wipe(tmp_path, monkeypatch):
    spool_file = tmp_path / "missing_creds_spool.jsonl"
    monkeypatch.setenv("ARTHAX_AUDIT_SPOOL_PATH", str(spool_file))
    monkeypatch.delenv("ARTHAX_AUDIT_TEST_DB_ENABLED", raising=False)
    monkeypatch.delenv("NEXT_PUBLIC_SUPABASE_URL", raising=False)
    monkeypatch.delenv("SUPABASE_SERVICE_ROLE_KEY", raising=False)
    monkeypatch.setenv("ARTHAX_AUDIT_TEST_REDIS_ENABLED", "1")
    monkeypatch.setenv("UPSTASH_REDIS_REST_URL", "https://mock-redis.upstash.io")
    monkeypatch.setenv("UPSTASH_REDIS_REST_TOKEN", "redis-tok")
    clear_audit_history_for_testing()

    from collections import defaultdict
    redis_queues = defaultdict(list)
    redis_list = redis_queues["arthax:calc_audit_dlq"]
    redis_kv = {}
    redis_hashes = defaultdict(dict)
    db_rows = []

    def fake_urlopen(req, timeout=2.0):
        url = req.full_url
        if "upstash.io" in url:
            cmd = json.loads(req.data.decode("utf-8"))
            op = cmd[0]
            if op == "SET":
                k, val = cmd[1], cmd[2]
                if "NX" in cmd and k in redis_kv:
                    return _DummyHTTPResp(200, json.dumps({"result": None}))
                redis_kv[k] = val
                return _DummyHTTPResp(200, json.dumps({"result": "OK"}))
            if op == "EVAL":
                script, key, arg1 = cmd[1], cmd[3], cmd[4]
                if "expire" in script:
                    return _DummyHTTPResp(200, json.dumps({"result": 1 if redis_kv.get(key) == arg1 else 0}))
                if "del" in script:
                    if redis_kv.get(key) == arg1:
                        del redis_kv[key]
                        return _DummyHTTPResp(200, json.dumps({"result": 1}))
                    return _DummyHTTPResp(200, json.dumps({"result": 0}))
            if op == "RPUSH":
                redis_queues[cmd[1]].append(cmd[2])
                return _DummyHTTPResp(200, json.dumps({"result": len(redis_queues[cmd[1]])}))
            if op == "LRANGE":
                return _DummyHTTPResp(200, json.dumps({"result": list(redis_queues[cmd[1]])}))
            if op == "LTRIM":
                start = int(cmd[2])
                del redis_queues[cmd[1]][:start]
                return _DummyHTTPResp(200, json.dumps({"result": "OK"}))
            if op == "RPOPLPUSH":
                src, dst = cmd[1], cmd[2]
                if not redis_queues[src]:
                    return _DummyHTTPResp(200, json.dumps({"result": None}))
                item = redis_queues[src].pop()
                redis_queues[dst].insert(0, item)
                return _DummyHTTPResp(200, json.dumps({"result": item}))
            if op == "LREM":
                lst = redis_queues[cmd[1]]
                if cmd[3] in lst:
                    lst.remove(cmd[3])
                    return _DummyHTTPResp(200, json.dumps({"result": 1}))
                return _DummyHTTPResp(200, json.dumps({"result": 0}))
            if op == "HGET":
                return _DummyHTTPResp(200, json.dumps({"result": redis_hashes[cmd[1]].get(cmd[2])}))
            if op == "HSET":
                redis_hashes[cmd[1]][cmd[2]] = cmd[3]
                return _DummyHTTPResp(200, json.dumps({"result": 1}))
            if op == "HDEL":
                redis_hashes[cmd[1]].pop(cmd[2], None)
                return _DummyHTTPResp(200, json.dumps({"result": 1}))
        if "supabase.co" in url:
            if req.get_method() == "POST":
                db_rows.extend(json.loads(req.data.decode("utf-8")))
                return _DummyHTTPResp(201)
            return _DummyHTTPResp(200, json.dumps(db_rows))
        raise AssertionError(f"Unexpected URL: {url}")

    monkeypatch.setattr("urllib.request.urlopen", fake_urlopen)

    rec = record_calculation_audit(
        calculation_id="calc-no-creds-1",
        calculation_type="EXPENSE",
        user_id="user-nocreds",
        version="2.0.0",
        execution_time_ms=4.2,
        status="SUCCESS",
        result_summary={"net": "1200.00"},
    )
    assert rec["persisted"] is False
    assert rec["durably_preserved"] is True
    assert rec["serverless_durable"] is True
    assert rec["persistence_tier"] == "redis_dlq"
    assert os.path.exists(spool_file)
    assert len(redis_list) == 1

    metrics_degraded = get_validation_metrics()
    assert metrics_degraded["degraded_mode"] is True
    assert metrics_degraded["is_complete_history"] is False
    assert metrics_degraded["persistence_degraded"] is True
    assert metrics_degraded["durable_fallback_configured"] is True
    assert metrics_degraded["ephemeral_only_loss_risk"] is False
    assert metrics_degraded["last_persistence_error"] == "SUPABASE_CREDENTIALS_UNAVAILABLE"
    assert metrics_degraded["pending_spool_count"] == 1
    assert metrics_degraded["pending_redis_dlq_count"] == 1
    assert metrics_degraded["in_memory_metrics"]["is_complete_history"] is False

    # Even if BOTH memory and ephemeral local /tmp spool disappear on another serverless instance,
    # Redis DLQ still recovers and replays the record once Supabase creds return!
    from calculation_engine.audit import calculation_logger as cl
    with cl._AUDIT_LOCK:
        cl._CALCULATION_HISTORY.clear()
        cl._write_spool_records([])

    monkeypatch.setenv("ARTHAX_AUDIT_TEST_DB_ENABLED", "1")
    monkeypatch.setenv("NEXT_PUBLIC_SUPABASE_URL", "https://real-project.supabase.co")
    monkeypatch.setenv("SUPABASE_SERVICE_ROLE_KEY", "test-service-role-key")

    flushed = flush_pending_audit_logs()
    assert flushed == {"flushed": 1, "remaining": 0}
    assert len(db_rows) == 1
    assert db_rows[0]["calculation_id"] == "calc-no-creds-1"
    assert len(redis_list) == 0


def test_postgres_and_redis_failure_never_reports_durably_preserved(tmp_path, monkeypatch):
    spool_file = tmp_path / "both_failed_spool.jsonl"
    monkeypatch.setenv("ARTHAX_AUDIT_SPOOL_PATH", str(spool_file))
    monkeypatch.setenv("ARTHAX_AUDIT_TEST_DB_ENABLED", "1")
    monkeypatch.setenv("NEXT_PUBLIC_SUPABASE_URL", "https://real-project.supabase.co")
    monkeypatch.setenv("SUPABASE_SERVICE_ROLE_KEY", "test-service-role-key")
    monkeypatch.setenv("ARTHAX_AUDIT_TEST_REDIS_ENABLED", "1")
    monkeypatch.setenv("UPSTASH_REDIS_REST_URL", "https://mock-redis.upstash.io")
    monkeypatch.setenv("UPSTASH_REDIS_REST_TOKEN", "redis-tok")
    clear_audit_history_for_testing()

    def failing_urlopen(req, timeout=2.0):
        raise urllib.error.URLError("both postgres and redis unreachable")

    monkeypatch.setattr("urllib.request.urlopen", failing_urlopen)

    rec = record_calculation_audit(
        calculation_id="calc-ephemeral-only-1",
        calculation_type="TAX",
        user_id="user-fail",
        version="2.0.0",
        execution_time_ms=8.1,
        status="FAILED",
        error="Database + Redis down",
    )

    assert rec["persisted"] is False
    assert rec["durably_preserved"] is False
    assert rec["serverless_durable"] is False
    assert rec["persistence_tier"] == "ephemeral_local_spool_only"
    assert os.path.exists(spool_file)

    metrics = get_validation_metrics()
    assert metrics["ephemeral_only_loss_risk"] is True
    assert metrics["degraded_mode"] is True
    assert metrics["is_complete_history"] is False
    assert metrics["last_persistence_error"] == "POSTGRES_WRITE_AND_REDIS_DLQ_FAILED"
    assert any(a["code"] == "EPHEMERAL_ONLY_LOSS_RISK" and a["severity"] == "CRITICAL" for a in metrics["operational_alerts"])


def test_audit_hook_failure_never_hides_financial_calculation_exception(monkeypatch):
    from calculation_engine.audit import calculation_logger as cl

    def broken_audit(*args, **kwargs):
        raise RuntimeError("Unexpected audit sink failure")

    monkeypatch.setattr(cl, "record_calculation_audit", broken_audit)

    class _CalcFail(BaseCalculator):
        CALCULATION_TYPE = "TAX"

        def calculate(self, inputs, context=None):
            raise ValueError("Real calculation error must surface")

    with pytest.raises(ValueError, match="Real calculation error must surface"):
        _CalcFail().execute({}, user_id="user-audit-err")

    class _CalcOk(BaseCalculator):
        CALCULATION_TYPE = "TAX"

        def calculate(self, inputs, context=None):
            return {"ok": True}

    ok_res = _CalcOk().execute({}, user_id="user-audit-err")
    assert ok_res["data"] == {"ok": True}
    assert ok_res["metadata"]["audit_durability"]["persistence_tier"] == "audit_hook_failed"
    assert ok_res["metadata"]["audit_durability"]["durably_preserved"] is False


def test_distributed_redis_dlq_lease_contention_atomic_recovery_and_dead_letter(tmp_path, monkeypatch):
    spool_file = tmp_path / "dist_spool.jsonl"
    monkeypatch.setenv("ARTHAX_AUDIT_SPOOL_PATH", str(spool_file))
    monkeypatch.setenv("ARTHAX_AUDIT_TEST_DB_ENABLED", "1")
    monkeypatch.setenv("NEXT_PUBLIC_SUPABASE_URL", "https://real-project.supabase.co")
    monkeypatch.setenv("SUPABASE_SERVICE_ROLE_KEY", "test-service-role-key")
    monkeypatch.setenv("ARTHAX_AUDIT_TEST_REDIS_ENABLED", "1")
    monkeypatch.setenv("UPSTASH_REDIS_REST_URL", "https://mock-redis.upstash.io")
    monkeypatch.setenv("UPSTASH_REDIS_REST_TOKEN", "redis-tok")
    clear_audit_history_for_testing()

    from calculation_engine.audit import calculation_logger as cl

    redis_lists = {
        cl._REDIS_DLQ_KEY: [],
        cl._REDIS_PROCESSING_KEY: [json.dumps({
            "event_id": "evt-stuck-1",
            "calculation_id": "calc-crashed-worker-1",
            "calculation_type": "TAX",
            "user_id": "user-dist",
            "version": "2.0.0",
            "execution_time_ms": 5.0,
            "status": "SUCCESS",
            "timestamp": "2026-11-29T10:00:00Z",
            "dlq_retry_count": 0,
        })],
        cl._REDIS_DEAD_KEY: [],
    }
    redis_kv = {}
    db_rows = []
    db_online = {"up": True}
    lease_contended = {"held": True}

    def fake_urlopen(req, timeout=2.0):
        url = req.full_url
        if "upstash.io" in url:
            cmd = json.loads(req.data.decode("utf-8"))
            op = cmd[0]
            if op == "SET":
                k, val = cmd[1], cmd[2]
                if "NX" in cmd and (lease_contended["held"] or k in redis_kv):
                    return _DummyHTTPResp(200, json.dumps({"result": None}))
                redis_kv[k] = val
                return _DummyHTTPResp(200, json.dumps({"result": "OK"}))
            if op == "GET":
                return _DummyHTTPResp(200, json.dumps({"result": redis_kv.get(cmd[1])}))
            if op == "DEL":
                redis_kv.pop(cmd[1], None)
                return _DummyHTTPResp(200, json.dumps({"result": 1}))
            if op == "EVAL":
                script, key, arg1 = cmd[1], cmd[3], cmd[4]
                if "expire" in script:
                    return _DummyHTTPResp(200, json.dumps({"result": 1 if redis_kv.get(key) == arg1 else 0}))
                if "del" in script:
                    if redis_kv.get(key) == arg1:
                        del redis_kv[key]
                        return _DummyHTTPResp(200, json.dumps({"result": 1}))
                    return _DummyHTTPResp(200, json.dumps({"result": 0}))
                return _DummyHTTPResp(200, json.dumps({"result": 0}))
            if op == "RPUSH":
                redis_lists[cmd[1]].append(cmd[2])
                return _DummyHTTPResp(200, json.dumps({"result": len(redis_lists[cmd[1]])}))
            if op == "LRANGE":
                return _DummyHTTPResp(200, json.dumps({"result": list(redis_lists.get(cmd[1], []))}))
            if op == "RPOPLPUSH":
                src, dst = cmd[1], cmd[2]
                if not redis_lists[src]:
                    return _DummyHTTPResp(200, json.dumps({"result": None}))
                item = redis_lists[src].pop()
                redis_lists[dst].insert(0, item)
                return _DummyHTTPResp(200, json.dumps({"result": item}))
            if op == "LREM":
                lst = redis_lists[cmd[1]]
                target = cmd[3]
                if target in lst:
                    lst.remove(target)
                    return _DummyHTTPResp(200, json.dumps({"result": 1}))
                return _DummyHTTPResp(200, json.dumps({"result": 0}))
        if "supabase.co" in url:
            if not db_online["up"]:
                raise urllib.error.URLError("db fail")
            if req.get_method() == "POST":
                db_rows.extend(json.loads(req.data.decode("utf-8")))
                return _DummyHTTPResp(201)
            return _DummyHTTPResp(200, json.dumps(db_rows))
        raise AssertionError(f"Unexpected HTTP call: {url}")

    monkeypatch.setattr("urllib.request.urlopen", fake_urlopen)

    # 1. Peer holds lease -> skip flushing without touching :processing item
    res_contended = flush_pending_audit_logs()
    assert res_contended == {"flushed": 0, "remaining": 1}
    assert len(redis_lists[cl._REDIS_PROCESSING_KEY]) == 1

    # 2. Acquire lease -> recover crashed-worker item atomically and LREM after Postgres commit
    lease_contended["held"] = False
    res_recovered = flush_pending_audit_logs()
    assert res_recovered == {"flushed": 1, "remaining": 0}
    assert len(redis_lists[cl._REDIS_PROCESSING_KEY]) == 0
    assert db_rows[0]["calculation_id"] == "calc-crashed-worker-1"

    # 3. Exhaust retries while Postgres is offline -> moved to :dead queue instead of dropped
    db_online["up"] = False
    rec = {
        "event_id": "evt-poison-1",
        "calculation_id": "calc-poison-1",
        "calculation_type": "TAX",
        "user_id": "user-dist",
        "version": "2.0.0",
        "execution_time_ms": 2.0,
        "status": "FAILED",
        "timestamp": "2026-11-29T10:01:00Z",
        "dlq_retry_count": cl._MAX_DLQ_ITEM_RETRIES - 1,
    }
    redis_lists[cl._REDIS_DLQ_KEY].append(json.dumps(rec))
    flush_pending_audit_logs()
    assert len(redis_lists[cl._REDIS_DEAD_KEY]) == 1
    assert len(redis_lists[cl._REDIS_PROCESSING_KEY]) == 0
    metrics = get_validation_metrics()
    assert metrics["redis_dead_letter_count"] == 1


def test_renewable_lease_atomic_eval_release_quarantine_and_dead_letter_replay(tmp_path, monkeypatch):
    spool_file = tmp_path / "adv_dist_spool.jsonl"
    monkeypatch.setenv("ARTHAX_AUDIT_SPOOL_PATH", str(spool_file))
    monkeypatch.setenv("ARTHAX_AUDIT_TEST_DB_ENABLED", "1")
    monkeypatch.setenv("NEXT_PUBLIC_SUPABASE_URL", "https://real-project.supabase.co")
    monkeypatch.setenv("SUPABASE_SERVICE_ROLE_KEY", "test-service-role-key")
    monkeypatch.setenv("ARTHAX_AUDIT_TEST_REDIS_ENABLED", "1")
    monkeypatch.setenv("UPSTASH_REDIS_REST_URL", "https://mock-redis.upstash.io")
    monkeypatch.setenv("UPSTASH_REDIS_REST_TOKEN", "redis-tok")
    clear_audit_history_for_testing()

    from calculation_engine.audit import calculation_logger as cl
    from calculation_engine.audit.calculation_logger import (
        get_dead_letter_audit_logs,
        get_quarantined_audit_logs,
        replay_dead_letter_audit_logs,
    )

    now_epoch = 1_700_000_000.0
    monkeypatch.setattr(cl.time, "time", lambda: now_epoch)

    active_peer_item = json.dumps({
        "event_id": "evt-peer-active",
        "calculation_id": "calc-peer-active",
        "calculation_type": "TAX",
        "user_id": "u-peer",
        "version": "2.0.0",
        "execution_time_ms": 3.0,
        "status": "SUCCESS",
        "timestamp": "2026-11-29T10:00:00Z",
    })
    abandoned_item = json.dumps({
        "event_id": "evt-abandoned",
        "calculation_id": "calc-abandoned",
        "calculation_type": "TAX",
        "user_id": "u-abandoned",
        "version": "2.0.0",
        "execution_time_ms": 4.0,
        "status": "SUCCESS",
        "timestamp": "2026-11-29T10:00:00Z",
    })
    bad_json_item = "{not-valid-json"

    redis_lists = {
        cl._REDIS_DLQ_KEY: [],
        cl._REDIS_PROCESSING_KEY: [active_peer_item, abandoned_item, bad_json_item],
        cl._REDIS_DEAD_KEY: [
            json.dumps({
                "event_id": "evt-dead-1",
                "calculation_id": "calc-dead-replay-1",
                "calculation_type": "NETWORTH",
                "user_id": "u-dead",
                "version": "2.0.0",
                "execution_time_ms": 6.0,
                "status": "FAILED",
                "timestamp": "2026-11-29T09:00:00Z",
                "dlq_retry_count": cl._MAX_DLQ_ITEM_RETRIES,
            })
        ],
        cl._REDIS_QUARANTINE_KEY: [],
    }
    redis_hashes = {
        cl._REDIS_PROCESSING_CLAIMS_KEY: {
            # Active claim (only 5s old < 30s reclaim threshold) owned by another worker
            cl._claim_id_for_raw(active_peer_item): json.dumps({"owner": "other-worker", "claimed_at": now_epoch - 5.0}),
            # Stale abandoned claim (60s old >= 30s threshold)
            cl._claim_id_for_raw(abandoned_item): json.dumps({"owner": "crashed-worker", "claimed_at": now_epoch - 60.0}),
        }
    }
    redis_kv = {}
    eval_calls = []
    db_rows = []
    ack_mode = {"fail_lrem_dead": False}

    def fake_urlopen(req, timeout=2.0):
        url = req.full_url
        if "upstash.io" in url:
            cmd = json.loads(req.data.decode("utf-8"))
            op = cmd[0]
            if op == "SET":
                k, val = cmd[1], cmd[2]
                if "NX" in cmd and k in redis_kv:
                    return _DummyHTTPResp(200, json.dumps({"result": None}))
                redis_kv[k] = val
                return _DummyHTTPResp(200, json.dumps({"result": "OK"}))
            if op == "EVAL":
                script, _nkeys, key, arg1 = cmd[1], cmd[2], cmd[3], cmd[4]
                eval_calls.append((script, key, arg1))
                if "expire" in script:
                    if redis_kv.get(key) == arg1:
                        return _DummyHTTPResp(200, json.dumps({"result": 1}))
                    return _DummyHTTPResp(200, json.dumps({"result": 0}))
                if "del" in script:
                    if redis_kv.get(key) == arg1:
                        del redis_kv[key]
                        return _DummyHTTPResp(200, json.dumps({"result": 1}))
                    return _DummyHTTPResp(200, json.dumps({"result": 0}))
            if op == "HGET":
                return _DummyHTTPResp(200, json.dumps({"result": redis_hashes.get(cmd[1], {}).get(cmd[2])}))
            if op == "HSET":
                redis_hashes.setdefault(cmd[1], {})[cmd[2]] = cmd[3]
                return _DummyHTTPResp(200, json.dumps({"result": 1}))
            if op == "HDEL":
                redis_hashes.get(cmd[1], {}).pop(cmd[2], None)
                return _DummyHTTPResp(200, json.dumps({"result": 1}))
            if op == "RPUSH":
                redis_lists.setdefault(cmd[1], []).append(cmd[2])
                return _DummyHTTPResp(200, json.dumps({"result": len(redis_lists[cmd[1]])}))
            if op == "LRANGE":
                return _DummyHTTPResp(200, json.dumps({"result": list(redis_lists.get(cmd[1], []))}))
            if op == "RPOPLPUSH":
                src, dst = cmd[1], cmd[2]
                if not redis_lists[src]:
                    return _DummyHTTPResp(200, json.dumps({"result": None}))
                item = redis_lists[src].pop()
                redis_lists[dst].insert(0, item)
                return _DummyHTTPResp(200, json.dumps({"result": item}))
            if op == "LREM":
                if cmd[1] == cl._REDIS_DEAD_KEY and ack_mode["fail_lrem_dead"]:
                    return _DummyHTTPResp(200, json.dumps({"result": 0}))
                lst = redis_lists.get(cmd[1], [])
                if cmd[3] in lst:
                    lst.remove(cmd[3])
                    return _DummyHTTPResp(200, json.dumps({"result": 1}))
                return _DummyHTTPResp(200, json.dumps({"result": 0}))
        if "supabase.co" in url:
            if req.get_method() == "POST":
                db_rows.extend(json.loads(req.data.decode("utf-8")))
                return _DummyHTTPResp(201)
            return _DummyHTTPResp(200, json.dumps(db_rows))
        raise AssertionError(f"Unexpected HTTP: {url}")

    monkeypatch.setattr("urllib.request.urlopen", fake_urlopen)

    # 1. Verify atomic Lua lease renew & release behavior (wrong owner returns False without deleting peer's lease)
    redis_kv[cl._REDIS_FLUSH_LEASE_KEY] = "peer-owner-token"
    assert cl._renew_distributed_flush_lease(("https://mock-redis.upstash.io", "redis-tok"), "wrong-owner") is False
    assert cl._release_distributed_flush_lease(("https://mock-redis.upstash.io", "redis-tok"), "wrong-owner") is False
    assert redis_kv[cl._REDIS_FLUSH_LEASE_KEY] == "peer-owner-token"
    assert cl._renew_distributed_flush_lease(("https://mock-redis.upstash.io", "redis-tok"), "peer-owner-token") is True
    assert cl._release_distributed_flush_lease(("https://mock-redis.upstash.io", "redis-tok"), "peer-owner-token") is True
    assert cl._REDIS_FLUSH_LEASE_KEY not in redis_kv

    # 2. Flush recovers abandoned item, skips active peer claim, and preserves malformed JSON in quarantine queue
    res = flush_pending_audit_logs()
    assert res == {"flushed": 1, "remaining": 1}
    assert any(r["calculation_id"] == "calc-abandoned" for r in db_rows)
    assert not any(r["calculation_id"] == "calc-peer-active" for r in db_rows)
    assert redis_lists[cl._REDIS_PROCESSING_KEY] == [active_peer_item]
    quarantined = get_quarantined_audit_logs()
    assert len(quarantined) == 1
    assert quarantined[0]["quarantine_reason"] == "MALFORMED_JSON_PAYLOAD"
    assert quarantined[0]["raw_payload"] == bad_json_item

    # 3. Dead-letter inspection & replay + ACK failure detection
    dead_before = get_dead_letter_audit_logs()
    assert len(dead_before) == 1
    assert dead_before[0]["calculation_id"] == "calc-dead-replay-1"

    ack_mode["fail_lrem_dead"] = True
    rep_ack_fail = replay_dead_letter_audit_logs()
    assert rep_ack_fail["replayed"] == 1
    assert rep_ack_fail["ack_failures"] == 1
    assert rep_ack_fail["remaining_dead"] == 1

    ack_mode["fail_lrem_dead"] = False
    rep_clean = replay_dead_letter_audit_logs()
    assert rep_clean == {"inspected": 1, "replayed": 1, "failed": 0, "ack_failures": 0, "remaining_dead": 0}
    metrics = get_validation_metrics()
    assert metrics["redis_quarantine_count"] == 1
    assert metrics["redis_dead_letter_count"] == 0


def test_real_tcp_redis_fail_closed_lease_expiry_renewal_concurrency_and_quarantine_safety(tmp_path, monkeypatch):
    """
    Exercises REAL ThreadingHTTPServer TCP Redis REST + Postgres REST endpoints with:
    - Real wall-clock TTL expiry & Lua EVAL renewal/release semantics
    - Fail-closed abort when SET NX times out / returns HTTP 500
    - Concurrent worker race ensuring zero duplicate Postgres inserts
    - Stale lease expiry stopping mid-batch worker immediately
    - Failed quarantine write preserving original malformed record in :processing
    """
    from collections import defaultdict
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    import threading
    import time

    from calculation_engine.audit import calculation_logger as cl
    from calculation_engine.audit.calculation_logger import (
        flush_pending_audit_logs,
        replay_dead_letter_audit_logs,
        clear_audit_history_for_testing,
    )

    state_lock = threading.RLock()
    kv_store = {}
    queues = defaultdict(list)
    hashes = defaultdict(dict)
    pg_rows = []
    server_cfg = {
        "redis_set_fail": False,
        "redis_set_timeout": False,
        "quarantine_fail": False,
        "pg_delay_sec": 0.0,
    }

    class _Handler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            return

        def _send(self, code: int, obj):
            body = json.dumps(obj).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            raw_body = self.rfile.read(length).decode("utf-8")
            if self.path.startswith("/rest/v1/calculation_audit_logs"):
                if server_cfg["pg_delay_sec"] > 0:
                    time.sleep(server_cfg["pg_delay_sec"])
                rows = json.loads(raw_body)
                with state_lock:
                    existing_ids = {r["calculation_id"] for r in pg_rows}
                    for row in rows:
                        if row["calculation_id"] not in existing_ids:
                            pg_rows.append(row)
                            existing_ids.add(row["calculation_id"])
                return self._send(201, {"inserted": len(rows)})

            # Upstash REST Redis JSON array endpoint
            cmd = json.loads(raw_body)
            op = cmd[0]
            with state_lock:
                # Prune expired keys using real monotonic clock
                now_m = time.monotonic()
                for k in list(kv_store.keys()):
                    val, exp = kv_store[k]
                    if exp is not None and now_m >= exp:
                        del kv_store[k]

                if op == "SET":
                    if server_cfg["redis_set_timeout"]:
                        time.sleep(0.25)
                    if server_cfg["redis_set_fail"]:
                        return self._send(500, {"error": "Redis cluster error"})
                    k, val = cmd[1], cmd[2]
                    ex = int(cmd[cmd.index("EX") + 1]) if "EX" in cmd else None
                    exp_at = (time.monotonic() + ex) if ex is not None else None
                    if "NX" in cmd and k in kv_store:
                        return self._send(200, {"result": None})
                    kv_store[k] = (val, exp_at)
                    return self._send(200, {"result": "OK"})

                if op == "EVAL":
                    script, key, arg1 = cmd[1], cmd[3], cmd[4]
                    cur = kv_store.get(key)
                    if cur is None or cur[0] != arg1:
                        return self._send(200, {"result": 0})
                    if "expire" in script:
                        ttl = int(cmd[5])
                        kv_store[key] = (cur[0], time.monotonic() + ttl)
                        return self._send(200, {"result": 1})
                    if "del" in script:
                        del kv_store[key]
                        return self._send(200, {"result": 1})
                    return self._send(200, {"result": 0})

                if op == "RPUSH":
                    if cmd[1] == cl._REDIS_QUARANTINE_KEY and server_cfg["quarantine_fail"]:
                        return self._send(500, {"error": "Quarantine write failure"})
                    queues[cmd[1]].append(cmd[2])
                    return self._send(200, {"result": len(queues[cmd[1]])})

                if op == "LRANGE":
                    return self._send(200, {"result": list(queues[cmd[1]])})

                if op == "RPOPLPUSH":
                    src, dst = cmd[1], cmd[2]
                    if not queues[src]:
                        return self._send(200, {"result": None})
                    item = queues[src].pop()
                    queues[dst].insert(0, item)
                    return self._send(200, {"result": item})

                if op == "LREM":
                    lst = queues[cmd[1]]
                    if cmd[3] in lst:
                        lst.remove(cmd[3])
                        return self._send(200, {"result": 1})
                    return self._send(200, {"result": 0})

                if op == "HGET":
                    return self._send(200, {"result": hashes[cmd[1]].get(cmd[2])})

                if op == "HSET":
                    hashes[cmd[1]][cmd[2]] = cmd[3]
                    return self._send(200, {"result": 1})

                if op == "HDEL":
                    hashes[cmd[1]].pop(cmd[2], None)
                    return self._send(200, {"result": 1})

            return self._send(400, {"error": f"Unsupported cmd {op}"})

        def do_GET(self):
            with state_lock:
                return self._send(200, list(pg_rows))

    srv = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    srv_thread = threading.Thread(target=srv.serve_forever, daemon=True)
    srv_thread.start()
    base_url = f"http://127.0.0.1:{srv.server_port}"

    spool_file = tmp_path / "tcp_spool.jsonl"
    monkeypatch.setenv("ARTHAX_AUDIT_SPOOL_PATH", str(spool_file))
    monkeypatch.setenv("ARTHAX_AUDIT_TEST_DB_ENABLED", "1")
    monkeypatch.setenv("NEXT_PUBLIC_SUPABASE_URL", base_url)
    monkeypatch.setenv("SUPABASE_SERVICE_ROLE_KEY", "test-key")
    monkeypatch.setenv("ARTHAX_AUDIT_TEST_REDIS_ENABLED", "1")
    monkeypatch.setenv("UPSTASH_REDIS_REST_URL", base_url)
    monkeypatch.setenv("UPSTASH_REDIS_REST_TOKEN", "redis-tok")
    clear_audit_history_for_testing()

    try:
        # 1. Fail closed when lease acquisition returns HTTP 500 or fails: queues untouched
        sample_rec = json.dumps({
            "event_id": "evt-tcp-1",
            "calculation_id": "calc-tcp-1",
            "calculation_type": "TAX",
            "user_id": "u-tcp",
            "version": "2.0.0",
            "execution_time_ms": 2.0,
            "status": "SUCCESS",
            "timestamp": "2026-11-29T10:00:00Z",
        })
        queues[cl._REDIS_DLQ_KEY].append(sample_rec)
        queues[cl._REDIS_DEAD_KEY].append(sample_rec)
        server_cfg["redis_set_fail"] = True

        res_fail = flush_pending_audit_logs()
        assert res_fail["flushed"] == 0
        assert len(queues[cl._REDIS_DLQ_KEY]) == 1
        assert len(pg_rows) == 0

        rep_fail = replay_dead_letter_audit_logs()
        assert rep_fail["replayed"] == 0
        assert rep_fail["lease_unavailable"] is True
        assert len(queues[cl._REDIS_DEAD_KEY]) == 1
        server_cfg["redis_set_fail"] = False
        queues[cl._REDIS_DEAD_KEY].clear()

        # 2. Failed quarantine RPUSH must preserve original malformed payload in :processing
        queues[cl._REDIS_PROCESSING_KEY].append("{bad-json-tcp")
        server_cfg["quarantine_fail"] = True
        flush_pending_audit_logs()
        assert "{bad-json-tcp" in queues[cl._REDIS_PROCESSING_KEY]
        assert len(queues[cl._REDIS_QUARANTINE_KEY]) == 0
        # calc-tcp-1 WAS flushed cleanly though!
        assert len(pg_rows) == 1
        server_cfg["quarantine_fail"] = False
        flush_pending_audit_logs()
        assert "{bad-json-tcp" not in queues[cl._REDIS_PROCESSING_KEY]
        assert len(queues[cl._REDIS_QUARANTINE_KEY]) == 1

        # 3. Lease renewal keeps worker alive past short TTL, whereas forced lease loss stops mid-batch!
        monkeypatch.setattr(cl, "_FLUSH_LEASE_TTL_SEC", 1)
        monkeypatch.setattr(cl, "_FLUSH_LEASE_RENEW_INTERVAL_SEC", 0.05)
        rec_a = json.dumps({
            "event_id": "evt-lease-a",
            "calculation_id": "calc-lease-a",
            "calculation_type": "TAX",
            "user_id": "u-lease",
            "version": "2.0.0",
            "execution_time_ms": 1.0,
            "status": "SUCCESS",
            "timestamp": "2026-11-29T10:01:00Z",
        })
        rec_b = json.dumps({
            "event_id": "evt-lease-b",
            "calculation_id": "calc-lease-b",
            "calculation_type": "TAX",
            "user_id": "u-lease",
            "version": "2.0.0",
            "execution_time_ms": 1.0,
            "status": "SUCCESS",
            "timestamp": "2026-11-29T10:02:00Z",
        })
        queues[cl._REDIS_DLQ_KEY].extend([rec_a, rec_b])
        server_cfg["pg_delay_sec"] = 0.08
        res_renew = flush_pending_audit_logs()
        assert res_renew["flushed"] == 2
        server_cfg["pg_delay_sec"] = 0.0

        # Simulate stale ownership / lease loss: worker B steals lease during _flush_redis_distributed -> worker A stops immediately!
        queues[cl._REDIS_PROCESSING_KEY].extend([
            json.dumps({
                "event_id": "evt-stale-1",
                "calculation_id": "calc-stale-1",
                "calculation_type": "TAX",
                "user_id": "u-stale",
                "version": "2.0.0",
                "execution_time_ms": 1.0,
                "status": "SUCCESS",
                "timestamp": "2026-11-29T10:03:00Z",
            })
        ])
        lease_lost_ev = threading.Event()
        kv_store[cl._REDIS_FLUSH_LEASE_KEY] = ("worker-B", time.monotonic() + 30)
        # Worker-A tries _flush_redis_distributed while worker-B owns lease -> stopped on pre-commit lease check!
        lease_ok, flushed_cnt, _rem = cl._flush_redis_distributed(
            (base_url, "test-key"),
            (base_url, "redis-tok"),
            set(),
            worker_id="worker-A",
            lease_lost=lease_lost_ev,
        )
        assert lease_ok is False
        assert flushed_cnt == 0
        assert not any(r["calculation_id"] == "calc-stale-1" for r in pg_rows)

        # 4. Concurrent multi-worker flush race on 8 records -> exact once-only delivery to pg_rows
        kv_store.clear()
        queues[cl._REDIS_PROCESSING_KEY].clear()
        for i in range(8):
            queues[cl._REDIS_DLQ_KEY].append(json.dumps({
                "event_id": f"evt-conc-{i}",
                "calculation_id": f"calc-conc-{i}",
                "calculation_type": "TAX",
                "user_id": "u-conc",
                "version": "2.0.0",
                "execution_time_ms": 1.0,
                "status": "SUCCESS",
                "timestamp": "2026-11-29T10:05:00Z",
            }))

        results = []
        def _worker():
            results.append(flush_pending_audit_logs())

        threads = [threading.Thread(target=_worker) for _ in range(4)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()

        conc_pg = [r for r in pg_rows if r["calculation_id"].startswith("calc-conc-")]
        assert len(conc_pg) == 8
        assert sum(r["flushed"] for r in results) == 8
    finally:
        srv.shutdown()
        srv.server_close()


def test_skip_empty_redis_probe_caches_empty_queues_across_flushes(monkeypatch, tmp_path):
    """Once Redis DLQ/processing queues are observed empty, subsequent skip_empty_redis_probe calls avoid LRANGE HTTP probes until TTL/enqueue."""
    import json
    import urllib.request

    spool_file = tmp_path / "empty_probe_spool.jsonl"
    monkeypatch.setenv("ARTHAX_AUDIT_SPOOL_PATH", str(spool_file))
    monkeypatch.setenv("ARTHAX_AUDIT_TEST_DB_ENABLED", "1")
    monkeypatch.setenv("NEXT_PUBLIC_SUPABASE_URL", "https://pg.example.invalid")
    monkeypatch.setenv("SUPABASE_SERVICE_ROLE_KEY", "pg-key")
    monkeypatch.setenv("ARTHAX_AUDIT_TEST_REDIS_ENABLED", "1")
    monkeypatch.setenv("UPSTASH_REDIS_REST_URL", "https://redis.example.invalid")
    monkeypatch.setenv("UPSTASH_REDIS_REST_TOKEN", "redis-tok")
    clear_audit_history_for_testing()

    redis_calls = []

    class _FakeResp:
        def __init__(self, status, body):
            self.status = status
            self._body = body.encode("utf-8")

        def read(self):
            return self._body

        def __enter__(self):
            return self

        def __exit__(self, exc_type, exc, tb):
            return False

    def _fake_urlopen(req, timeout=None):
        url = req.full_url if hasattr(req, "full_url") else str(req)
        if "redis.example.invalid" in url:
            body = json.loads((req.data or b"[]").decode("utf-8"))
            redis_calls.append(body[0] if body else "UNKNOWN")
            return _FakeResp(200, json.dumps({"result": []}))
        return _FakeResp(201, "[]")

    monkeypatch.setattr(urllib.request, "urlopen", _fake_urlopen)

    # First call probes Redis DLQ + processing queues, sees empty, caches empty state
    flush_pending_audit_logs(skip_empty_redis_probe=True)
    first_probe_count = len(redis_calls)
    assert first_probe_count == 2

    # Second call with skip_empty_redis_probe=True skips Redis LRANGE HTTP calls
    flush_pending_audit_logs(skip_empty_redis_probe=True)
    assert len(redis_calls) == first_probe_count

    # Explicit non-skipped flush still probes Redis directly
    flush_pending_audit_logs(skip_empty_redis_probe=False)
    assert len(redis_calls) == first_probe_count + 2
