"""
Financial Calculation Engine - Durable Audit Logger & History Store
Maintains a versioned, append-only calculation audit trail backed by PostgreSQL
as the primary durable store, Upstash Redis DLQ as a serverless-durable fallback,
and a best-effort ephemeral local JSONL spool (explicitly flagged as non-durable
across serverless container termination), with strict separation of persistent vs
in-memory metrics.
"""

from datetime import datetime, timezone
from typing import List, Dict, Any, Optional, Tuple
from collections import deque
import json
import logging
import os
import tempfile
import threading
import time
import urllib.request
import urllib.parse

_AUDIT_LOG = logging.getLogger("arthax.audit")
_REDIS_DLQ_KEY = "arthax:calc_audit_dlq"

# Thread-safe in-memory ring buffer for recent calculations (last 2000 events)
_AUDIT_LOCK = threading.Lock()
_FLUSH_LOCK = threading.Lock()
_MAX_AUDIT_HISTORY = 2000
_CALCULATION_HISTORY: deque = deque(maxlen=_MAX_AUDIT_HISTORY)

# In-memory process-local metrics counters (explicitly labeled as ephemeral)
_METRICS: Dict[str, Any] = {
    "total_executed": 0,
    "successful": 0,
    "failed": 0,
    "module_counts": {},
    "persisted_to_postgres": 0,
    "persistence_failures": 0,
    "retry_attempts": 0,
    "last_persistence_error": None,
}

_MAX_WRITE_ATTEMPTS = 3
_RETRY_BACKOFF_BASE_SEC = 0.05


def _get_spool_file_path() -> str:
    explicit = (os.getenv("ARTHAX_AUDIT_SPOOL_PATH") or "").strip()
    if explicit:
        return explicit
    return os.path.join(tempfile.gettempdir(), "arthax_calc_audit_spool.jsonl")


def _get_supabase_audit_creds() -> Optional[Tuple[str, str]]:
    # In pytest, only hit Supabase REST when explicitly opted in by test suites
    if os.getenv("PYTEST_CURRENT_TEST") and os.getenv("ARTHAX_AUDIT_TEST_DB_ENABLED") != "1":
        return None
    url = (os.getenv("NEXT_PUBLIC_SUPABASE_URL") or "").strip().rstrip("/")
    key = (os.getenv("SUPABASE_SERVICE_ROLE_KEY") or "").strip()
    if url and key and "dummy" not in url.lower():
        return url, key
    return None


def _to_db_row(record: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "calculation_id": record["calculation_id"],
        "user_id": record["user_id"],
        "calculation_type": record["calculation_type"],
        "version": record["version"],
        "status": record["status"],
        "error": record.get("error"),
        "execution_time_ms": record["execution_time_ms"],
        "result_summary": record.get("result_summary") or {},
        "created_at": record["timestamp"],
    }


def _read_spool_records() -> List[Dict[str, Any]]:
    path = _get_spool_file_path()
    if not os.path.exists(path):
        return []
    records: List[Dict[str, Any]] = []
    try:
        with open(path, "r", encoding="utf-8") as fh:
            for line in fh:
                s = line.strip()
                if not s:
                    continue
                try:
                    records.append(json.loads(s))
                except Exception:
                    continue
    except Exception:
        return []
    return records


def _get_redis_dlq_creds() -> Optional[Tuple[str, str]]:
    if os.getenv("PYTEST_CURRENT_TEST") and os.getenv("ARTHAX_AUDIT_TEST_REDIS_ENABLED") != "1":
        return None
    url = (os.getenv("UPSTASH_REDIS_REST_URL") or "").strip().rstrip("/")
    token = (os.getenv("UPSTASH_REDIS_REST_TOKEN") or "").strip()
    if url and token:
        return url, token
    return None


def _push_redis_dlq(record: Dict[str, Any]) -> bool:
    creds = _get_redis_dlq_creds()
    if not creds:
        return False
    url, token = creds
    try:
        payload = json.dumps(["RPUSH", _REDIS_DLQ_KEY, json.dumps(record, default=str)]).encode("utf-8")
        req = urllib.request.Request(
            url,
            data=payload,
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": "application/json",
            },
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=1.5) as resp:
            return 200 <= getattr(resp, "status", 200) < 300
    except Exception as exc:
        _AUDIT_LOG.warning("Failed pushing audit fallback record to Redis DLQ: %s", exc)
        return False


def _read_redis_dlq() -> List[Dict[str, Any]]:
    creds = _get_redis_dlq_creds()
    if not creds:
        return []
    url, token = creds
    try:
        payload = json.dumps(["LRANGE", _REDIS_DLQ_KEY, 0, _MAX_AUDIT_HISTORY - 1]).encode("utf-8")
        req = urllib.request.Request(
            url,
            data=payload,
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": "application/json",
            },
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=1.5) as resp:
            body = json.loads(resp.read().decode("utf-8"))
            items = body.get("result") if isinstance(body, dict) else None
            if not isinstance(items, list):
                return []
            out: List[Dict[str, Any]] = []
            for raw in items:
                try:
                    out.append(json.loads(raw) if isinstance(raw, str) else raw)
                except Exception:
                    continue
            return out
    except Exception:
        return []


def _clear_redis_dlq(count: int) -> None:
    if count <= 0:
        return
    creds = _get_redis_dlq_creds()
    if not creds:
        return
    url, token = creds
    try:
        payload = json.dumps(["LTRIM", _REDIS_DLQ_KEY, count, -1]).encode("utf-8")
        req = urllib.request.Request(
            url,
            data=payload,
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": "application/json",
            },
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=1.5):
            pass
    except Exception as exc:
        _AUDIT_LOG.warning("Failed trimming drained Redis DLQ records: %s", exc)


def _write_spool_records(records: List[Dict[str, Any]]) -> None:
    path = _get_spool_file_path()
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    if not records:
        if os.path.exists(path):
            try:
                os.remove(path)
            except Exception:
                pass
        return
    tmp_path = f"{path}.tmp.{os.getpid()}"
    try:
        with open(tmp_path, "w", encoding="utf-8") as fh:
            for rec in records:
                fh.write(json.dumps(rec, default=str) + "\n")
            fh.flush()
            try:
                os.fsync(fh.fileno())
            except OSError:
                pass
        os.replace(tmp_path, path)
    except Exception:
        try:
            if os.path.exists(tmp_path):
                os.remove(tmp_path)
        except Exception:
            pass


def _append_spool_record(record: Dict[str, Any]) -> None:
    existing = _read_spool_records()
    seen = {r.get("calculation_id") for r in existing}
    if record.get("calculation_id") not in seen:
        existing.append(record)
        _write_spool_records(existing[-_MAX_AUDIT_HISTORY:])


def _post_rows_with_retry(url: str, key: str, rows: List[Dict[str, Any]]) -> Tuple[bool, int]:
    """
    Synchronously posts one or more audit rows to PostgreSQL with idempotent upsert
    (`on_conflict=calculation_id`) and bounded retries so serverless termination
    never loses completed/failed calculation logs.
    """
    if not rows:
        return True, 0
    payload = json.dumps([_to_db_row(r) for r in rows]).encode("utf-8")
    endpoint = f"{url}/rest/v1/calculation_audit_logs?on_conflict=calculation_id"
    attempts = 0
    for attempt in range(_MAX_WRITE_ATTEMPTS):
        attempts += 1
        try:
            req = urllib.request.Request(
                endpoint,
                data=payload,
                headers={
                    "apikey": key,
                    "Authorization": f"Bearer {key}",
                    "Content-Type": "application/json",
                    "Prefer": "resolution=ignore-duplicates,return=minimal",
                },
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=2.0) as resp:
                status_code = getattr(resp, "status", 200)
                if 200 <= status_code < 300:
                    return True, attempts - 1
        except Exception:
            if attempt + 1 < _MAX_WRITE_ATTEMPTS:
                delay = _RETRY_BACKOFF_BASE_SEC * (2 ** attempt)
                if os.getenv("PYTEST_CURRENT_TEST"):
                    delay = min(delay, 0.005)
                time.sleep(delay)
    return False, attempts - 1


def flush_pending_audit_logs() -> Dict[str, int]:
    """
    Drains any previously spooled or Redis-DLQ audit records that failed earlier DB writes.
    Serialized via _FLUSH_LOCK so concurrent callers cannot double-trim the Redis DLQ.
    Returns counts of flushed and remaining records.
    """
    with _FLUSH_LOCK:
        creds = _get_supabase_audit_creds()
        with _AUDIT_LOCK:
            spool_pending = _read_spool_records()
        redis_pending = _read_redis_dlq()

        # Merge unique pending records by calculation_id preserving insertion order
        merged_pending: List[Dict[str, Any]] = []
        seen_ids = set()
        for rec in redis_pending + spool_pending:
            cid = rec.get("calculation_id")
            if cid not in seen_ids:
                seen_ids.add(cid)
                merged_pending.append(rec)

        if not merged_pending:
            return {"flushed": 0, "remaining": 0}
        if not creds:
            return {"flushed": 0, "remaining": len(merged_pending)}

        url, key = creds
        ok, retries = _post_rows_with_retry(url, key, merged_pending)
        with _AUDIT_LOCK:
            _METRICS["retry_attempts"] += retries
            if ok:
                flushed_ids = {r.get("calculation_id") for r in merged_pending}
                current_spool = _read_spool_records()
                remaining_spool = [r for r in current_spool if r.get("calculation_id") not in flushed_ids]
                _write_spool_records(remaining_spool)
                _clear_redis_dlq(len(redis_pending))
                _METRICS["persisted_to_postgres"] += len(merged_pending)
                _METRICS["last_persistence_error"] = None
                return {"flushed": len(merged_pending), "remaining": len(remaining_spool)}
            else:
                _METRICS["persistence_failures"] += 1
                _METRICS["last_persistence_error"] = "POSTGRES_AUDIT_FLUSH_FAILED"
                _AUDIT_LOG.critical(
                    "Audit log flush to PostgreSQL failed (%d pending records; redis_dlq_count=%d, ephemeral_spool_count=%d).",
                    len(merged_pending),
                    len(redis_pending),
                    len(spool_pending),
                )
                return {"flushed": 0, "remaining": len(merged_pending)}


def _persist_audit_durable(record: Dict[str, Any]) -> Dict[str, Any]:
    """
    Synchronously persists the audit record to PostgreSQL with bounded retries,
    falling back to Upstash Redis DLQ (serverless-durable) and local spool.
    Never marks a record as durably_preserved when only ephemeral local storage succeeded.
    """
    creds = _get_supabase_audit_creds()
    if not creds:
        redis_ok = _push_redis_dlq(record)
        with _AUDIT_LOCK:
            _METRICS["persistence_failures"] += 1
            _METRICS["last_persistence_error"] = (
                "SUPABASE_CREDENTIALS_UNAVAILABLE"
                if redis_ok
                else "SUPABASE_AND_REDIS_DURABLE_FALLBACK_UNAVAILABLE"
            )
            _append_spool_record(record)
        if not os.getenv("PYTEST_CURRENT_TEST") or not redis_ok:
            _AUDIT_LOG.critical(
                "Audit persistence degraded for calculation_id=%s (postgres=unconfigured, redis_dlq=%s, durably_preserved=%s).",
                record.get("calculation_id"),
                redis_ok,
                redis_ok,
            )
        return {
            "persisted": False,
            "durably_preserved": bool(redis_ok),
            "serverless_durable": bool(redis_ok),
            "persistence_tier": "redis_dlq" if redis_ok else "ephemeral_local_spool_only",
        }

    url, key = creds
    # Flush any prior backlog first so records remain recoverable in order
    flush_pending_audit_logs()

    ok, retries = _post_rows_with_retry(url, key, [record])
    with _AUDIT_LOCK:
        _METRICS["retry_attempts"] += retries
        if ok:
            _METRICS["persisted_to_postgres"] += 1
            return {
                "persisted": True,
                "durably_preserved": True,
                "serverless_durable": True,
                "persistence_tier": "postgresql",
            }
        _METRICS["persistence_failures"] += 1
        _append_spool_record(record)
    redis_ok = _push_redis_dlq(record)
    with _AUDIT_LOCK:
        _METRICS["last_persistence_error"] = (
            "POSTGRES_AUDIT_WRITE_FAILED"
            if redis_ok
            else "POSTGRES_WRITE_AND_REDIS_DLQ_FAILED"
        )
    _AUDIT_LOG.critical(
        "Failed persisting calculation_id=%s to PostgreSQL after %d attempts; redis_dlq=%s, durably_preserved=%s.",
        record.get("calculation_id"),
        _MAX_WRITE_ATTEMPTS,
        redis_ok,
        redis_ok,
    )
    return {
        "persisted": False,
        "durably_preserved": bool(redis_ok),
        "serverless_durable": bool(redis_ok),
        "persistence_tier": "redis_dlq" if redis_ok else "ephemeral_local_spool_only",
    }


def record_calculation_audit(
    calculation_id: str,
    calculation_type: str,
    user_id: str,
    version: str,
    execution_time_ms: float,
    status: str,
    error: Optional[str] = None,
    result_summary: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """
    Appends an immutable audit record to PostgreSQL (synchronously with retries),
    falling back to Upstash Redis DLQ (serverless-durable) and best-effort ephemeral
    local spool when primary storage is unreachable, plus the local ring buffer.
    """
    record = {
        "calculation_id": calculation_id,
        "calculation_type": calculation_type,
        "user_id": user_id,
        "version": version,
        "execution_time_ms": execution_time_ms,
        "status": status,
        "error": error,
        "result_summary": result_summary or {},
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }

    with _AUDIT_LOCK:
        _CALCULATION_HISTORY.append(record)
        _METRICS["total_executed"] += 1
        if status == "SUCCESS":
            _METRICS["successful"] += 1
        else:
            _METRICS["failed"] += 1

        mod_counts = _METRICS["module_counts"]
        mod_counts[calculation_type] = mod_counts.get(calculation_type, 0) + 1

    durability = _persist_audit_durable(record)
    record["persisted"] = durability["persisted"]
    record["durably_preserved"] = durability["durably_preserved"]
    record["serverless_durable"] = durability["serverless_durable"]
    record["persistence_tier"] = durability["persistence_tier"]
    return record


def get_calculation_history(
    limit: int = 50,
    calculation_type: Optional[str] = None,
    status: Optional[str] = None,
    user_id: Optional[str] = None,
) -> List[Dict[str, Any]]:
    """
    Retrieves filtered calculation history entries, newest first.
    Queries PostgreSQL when configured and merges any un-flushed spooled entries;
    falls back cleanly to the local ring buffer.
    """
    merged: List[Dict[str, Any]] = []
    seen_ids = set()

    # Include un-flushed Redis DLQ & spooled records first so recent outages remain visible
    redis_dlq = _read_redis_dlq()
    for r in reversed(redis_dlq):
        if calculation_type and str(r.get("calculation_type", "")).upper() != calculation_type.upper():
            continue
        if status and str(r.get("status", "")).upper() != status.upper():
            continue
        if user_id and r.get("user_id") != user_id:
            continue
        cid = r.get("calculation_id")
        if cid not in seen_ids:
            seen_ids.add(cid)
            merged.append({**r, "source": "redis_dlq"})

    for r in reversed(_read_spool_records()):
        if calculation_type and str(r.get("calculation_type", "")).upper() != calculation_type.upper():
            continue
        if status and str(r.get("status", "")).upper() != status.upper():
            continue
        if user_id and r.get("user_id") != user_id:
            continue
        cid = r.get("calculation_id")
        if cid not in seen_ids:
            seen_ids.add(cid)
            merged.append({**r, "source": "local_spool"})

    creds = _get_supabase_audit_creds()
    if creds:
        url, key = creds
        try:
            params: List[Tuple[str, str]] = [
                ("select", "calculation_id,calculation_type,user_id,version,status,error,execution_time_ms,result_summary,created_at"),
                ("order", "created_at.desc"),
                ("limit", str(limit)),
            ]
            if calculation_type:
                params.append(("calculation_type", f"eq.{calculation_type.upper()}"))
            if status:
                params.append(("status", f"eq.{status.upper()}"))
            if user_id:
                params.append(("user_id", f"eq.{user_id}"))

            qs = urllib.parse.urlencode(params)
            req = urllib.request.Request(
                f"{url}/rest/v1/calculation_audit_logs?{qs}",
                headers={"apikey": key, "Authorization": f"Bearer {key}"},
                method="GET",
            )
            with urllib.request.urlopen(req, timeout=2.5) as resp:
                rows = json.loads(resp.read().decode("utf-8"))
                if isinstance(rows, list):
                    for r in rows:
                        cid = r["calculation_id"]
                        if cid in seen_ids:
                            continue
                        seen_ids.add(cid)
                        merged.append(
                            {
                                "calculation_id": cid,
                                "calculation_type": r["calculation_type"],
                                "user_id": r["user_id"],
                                "version": r["version"],
                                "execution_time_ms": float(r.get("execution_time_ms") or 0),
                                "status": r["status"],
                                "error": r.get("error"),
                                "result_summary": r.get("result_summary") or {},
                                "timestamp": r.get("created_at"),
                                "source": "postgresql",
                            }
                        )
                    return merged[:limit]
        except Exception:
            pass

    with _AUDIT_LOCK:
        records = list(_CALCULATION_HISTORY)

    for r in reversed(records):
        if calculation_type and r["calculation_type"].upper() != calculation_type.upper():
            continue
        if status and r["status"].upper() != status.upper():
            continue
        if user_id and r["user_id"] != user_id:
            continue
        cid = r.get("calculation_id")
        if cid not in seen_ids:
            seen_ids.add(cid)
            merged.append({**r, "source": "in_memory"})
        if len(merged) >= limit:
            break

    return merged[:limit]


def _fetch_persistent_metrics(url: str, key: str) -> Optional[Dict[str, Any]]:
    try:
        req = urllib.request.Request(
            f"{url}/rest/v1/calculation_audit_logs?select=calculation_type,status,execution_time_ms&order=created_at.desc&limit=2000",
            headers={"apikey": key, "Authorization": f"Bearer {key}"},
            method="GET",
        )
        with urllib.request.urlopen(req, timeout=2.5) as resp:
            rows = json.loads(resp.read().decode("utf-8"))
            if not isinstance(rows, list):
                return None
            total = len(rows)
            succ = sum(1 for r in rows if str(r.get("status", "")).upper() == "SUCCESS")
            fail = total - succ
            pass_rate = round((succ / total * 100.0), 2) if total > 0 else 100.0
            times = [float(r.get("execution_time_ms") or 0.0) for r in rows[:100]]
            avg_ms = round(sum(times) / len(times), 2) if times else 0.0
            breakdown: Dict[str, int] = {}
            for r in rows:
                t = str(r.get("calculation_type") or "UNKNOWN")
                breakdown[t] = breakdown.get(t, 0) + 1
            return {
                "available": True,
                "source": "postgresql",
                "total_calculations_executed": total,
                "successful_calculations": succ,
                "failed_calculations": fail,
                "validation_pass_rate_percent": pass_rate,
                "average_execution_time_ms": avg_ms,
                "module_wise_breakdown": breakdown,
            }
    except Exception:
        return None


def get_validation_metrics() -> Dict[str, Any]:
    """
    Returns validation summary strictly distinguishing persistent PostgreSQL metrics
    from ephemeral process-local memory counters and unsynced spool backlog.
    """
    creds = _get_supabase_audit_creds()
    redis_creds = _get_redis_dlq_creds()
    persistent = _fetch_persistent_metrics(*creds) if creds else None
    spool_count = len(_read_spool_records())
    redis_dlq_count = len(_read_redis_dlq())

    with _AUDIT_LOCK:
        mem_total = _METRICS["total_executed"]
        mem_succ = _METRICS["successful"]
        mem_fail = _METRICS["failed"]
        mem_pass_rate = round((mem_succ / mem_total * 100.0), 2) if mem_total > 0 else 100.0
        recent_times = [r["execution_time_ms"] for r in list(_CALCULATION_HISTORY)[-100:]]
        mem_avg_time = round(sum(recent_times) / len(recent_times), 2) if recent_times else 0.0
        last_err = _METRICS["last_persistence_error"]

        in_memory_summary = {
            "source": "in_memory_ephemeral",
            "is_complete_history": False,
            "note": "Ephemeral process-local diagnostic counters; not complete across serverless instances.",
            "total_calculations_executed": mem_total,
            "successful_calculations": mem_succ,
            "failed_calculations": mem_fail,
            "validation_pass_rate_percent": mem_pass_rate,
            "average_execution_time_ms": mem_avg_time,
            "module_wise_breakdown": dict(_METRICS["module_counts"]),
            "history_buffer_size": len(_CALCULATION_HISTORY),
            "persisted_to_postgres": _METRICS["persisted_to_postgres"],
            "persistence_failures": _METRICS["persistence_failures"],
            "retry_attempts": _METRICS["retry_attempts"],
        }

    is_complete_history = bool(persistent is not None and spool_count == 0 and redis_dlq_count == 0)
    degraded_mode = persistent is None
    persistence_degraded = bool(degraded_mode or spool_count > 0 or redis_dlq_count > 0 or in_memory_summary["persistence_failures"] > 0)

    if persistent:
        primary = persistent
        metrics_scope = "persistent_postgres" if (spool_count == 0 and redis_dlq_count == 0) else "hybrid_postgres_with_pending_spool"
        storage_backend = "postgres_durable_with_spool"
    else:
        primary = in_memory_summary
        metrics_scope = "in_memory_ephemeral"
        storage_backend = (
            "redis_dlq_and_spool_fallback"
            if redis_dlq_count > 0
            else ("postgres_unreachable_spool_fallback" if creds else "degraded_spool_and_ephemeral_memory")
        )

    durable_fallback_configured = bool(creds or redis_creds)
    ephemeral_only_loss_risk = bool(persistent is None and spool_count > 0 and redis_dlq_count == 0)

    operational_alerts: List[Dict[str, str]] = []
    if ephemeral_only_loss_risk:
        operational_alerts.append({
            "code": "EPHEMERAL_ONLY_LOSS_RISK",
            "severity": "CRITICAL",
            "message": (
                f"{spool_count} audit record(s) exist only in ephemeral local filesystem spool; "
                "both PostgreSQL and Redis DLQ are unavailable and records may be lost on serverless termination."
            ),
        })
    elif persistence_degraded:
        operational_alerts.append({
            "code": "AUDIT_PERSISTENCE_DEGRADED",
            "severity": "WARNING" if redis_dlq_count > 0 else "CRITICAL",
            "message": (
                f"Audit persistence degraded (degraded_mode={degraded_mode}, "
                f"redis_dlq={redis_dlq_count}, ephemeral_spool={spool_count}, last_error={last_err})."
            ),
        })

    return {
        "total_calculations_executed": primary["total_calculations_executed"],
        "successful_calculations": primary["successful_calculations"],
        "failed_calculations": primary["failed_calculations"],
        "validation_pass_rate_percent": primary["validation_pass_rate_percent"],
        "average_execution_time_ms": primary["average_execution_time_ms"],
        "module_wise_breakdown": primary["module_wise_breakdown"],
        "latest_validation_timestamp": datetime.now(timezone.utc).isoformat(),
        "history_buffer_size": in_memory_summary["history_buffer_size"],
        "pending_spool_count": spool_count,
        "pending_redis_dlq_count": redis_dlq_count,
        "storage_backend": storage_backend,
        "metrics_scope": metrics_scope,
        "degraded_mode": degraded_mode,
        "persistence_degraded": persistence_degraded,
        "durable_fallback_configured": durable_fallback_configured,
        "ephemeral_only_loss_risk": ephemeral_only_loss_risk,
        "operational_alerts": operational_alerts,
        "is_complete_history": is_complete_history,
        "last_persistence_error": last_err,
        "persistent_metrics": persistent or {"available": False, "source": "postgresql", "is_complete_history": False},
        "in_memory_metrics": in_memory_summary,
    }


def clear_audit_history_for_testing():
    """Testing helper to reset metrics, buffer, and spool file."""
    with _AUDIT_LOCK:
        _CALCULATION_HISTORY.clear()
        _METRICS["total_executed"] = 0
        _METRICS["successful"] = 0
        _METRICS["failed"] = 0
        _METRICS["module_counts"].clear()
        _METRICS["persisted_to_postgres"] = 0
        _METRICS["persistence_failures"] = 0
        _METRICS["retry_attempts"] = 0
        _METRICS["last_persistence_error"] = None
        _write_spool_records([])
