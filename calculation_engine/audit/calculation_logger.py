"""
Financial Calculation Engine - Audit Logger & History Store
Maintains a versioned, append-only calculation audit trail backed by PostgreSQL
(when configured) with an in-memory ring buffer fallback for low-latency dev/testing.
"""

from datetime import datetime, timezone
from typing import List, Dict, Any, Optional
from collections import deque
import json
import os
import threading
import urllib.request
import urllib.parse

# Thread-safe in-memory ring buffer for recent calculations (last 2000 events)
_AUDIT_LOCK = threading.Lock()
_MAX_AUDIT_HISTORY = 2000
_CALCULATION_HISTORY: deque = deque(maxlen=_MAX_AUDIT_HISTORY)

# Metrics counters
_METRICS = {
    "total_executed": 0,
    "successful": 0,
    "failed": 0,
    "module_counts": {},
}


def _get_supabase_audit_creds() -> Optional[tuple[str, str]]:
    if os.getenv("PYTEST_CURRENT_TEST"):
        return None
    url = (os.getenv("NEXT_PUBLIC_SUPABASE_URL") or "").strip().rstrip("/")
    key = (os.getenv("SUPABASE_SERVICE_ROLE_KEY") or "").strip()
    if url and key and "dummy" not in url:
        return url, key
    return None


def _persist_audit_async(record: Dict[str, Any]) -> None:
    creds = _get_supabase_audit_creds()
    if not creds:
        return
    url, key = creds
    payload = {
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

    def _send():
        try:
            req = urllib.request.Request(
                f"{url}/rest/v1/calculation_audit_logs",
                data=json.dumps(payload).encode("utf-8"),
                headers={
                    "apikey": key,
                    "Authorization": f"Bearer {key}",
                    "Content-Type": "application/json",
                    "Prefer": "return=minimal",
                },
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=2.0):
                pass
        except Exception:
            pass

    threading.Thread(target=_send, daemon=True).start()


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
    Appends an immutable audit record to persistent storage and the local ring buffer.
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

    _persist_audit_async(record)
    return record


def get_calculation_history(
    limit: int = 50,
    calculation_type: Optional[str] = None,
    status: Optional[str] = None,
    user_id: Optional[str] = None,
) -> List[Dict[str, Any]]:
    """
    Retrieves filtered calculation history entries, newest first.
    Queries PostgreSQL when configured; falls back cleanly to the local ring buffer.
    """
    creds = _get_supabase_audit_creds()
    if creds:
        url, key = creds
        try:
            params: List[tuple[str, str]] = [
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
                    return [
                        {
                            "calculation_id": r["calculation_id"],
                            "calculation_type": r["calculation_type"],
                            "user_id": r["user_id"],
                            "version": r["version"],
                            "execution_time_ms": float(r.get("execution_time_ms") or 0),
                            "status": r["status"],
                            "error": r.get("error"),
                            "result_summary": r.get("result_summary") or {},
                            "timestamp": r.get("created_at"),
                        }
                        for r in rows
                    ]
        except Exception:
            pass

    with _AUDIT_LOCK:
        records = list(_CALCULATION_HISTORY)

    results = []
    for r in reversed(records):
        if calculation_type and r["calculation_type"].upper() != calculation_type.upper():
            continue
        if status and r["status"].upper() != status.upper():
            continue
        if user_id and r["user_id"] != user_id:
            continue
        results.append(r)
        if len(results) >= limit:
            break

    return results


def get_validation_metrics() -> Dict[str, Any]:
    """
    Returns global validation summary for the developer/admin dashboard.
    """
    with _AUDIT_LOCK:
        total = _METRICS["total_executed"]
        succ = _METRICS["successful"]
        fail = _METRICS["failed"]
        pass_rate = round((succ / total * 100.0), 2) if total > 0 else 100.0

        recent_times = [r["execution_time_ms"] for r in list(_CALCULATION_HISTORY)[-100:]]
        avg_time = round(sum(recent_times) / len(recent_times), 2) if recent_times else 0.0

        return {
            "total_calculations_executed": total,
            "successful_calculations": succ,
            "failed_calculations": fail,
            "validation_pass_rate_percent": pass_rate,
            "average_execution_time_ms": avg_time,
            "module_wise_breakdown": dict(_METRICS["module_counts"]),
            "latest_validation_timestamp": datetime.now(timezone.utc).isoformat(),
            "history_buffer_size": len(_CALCULATION_HISTORY),
            "storage_backend": "postgres_with_memory_buffer" if _get_supabase_audit_creds() else "memory_buffer",
        }


def clear_audit_history_for_testing():
    """Testing helper to reset metrics and buffer."""
    with _AUDIT_LOCK:
        _CALCULATION_HISTORY.clear()
        _METRICS["total_executed"] = 0
        _METRICS["successful"] = 0
        _METRICS["failed"] = 0
        _METRICS["module_counts"].clear()
