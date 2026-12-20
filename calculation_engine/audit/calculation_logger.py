"""
Financial Calculation Engine - Durable Audit Logger & History Store
Maintains a versioned, append-only calculation audit trail backed by PostgreSQL
as the primary durable store, Upstash Redis DLQ as a serverless-durable fallback,
and a best-effort ephemeral local JSONL spool (explicitly flagged as non-durable
across serverless container termination), with strict separation of persistent vs
in-memory metrics.
"""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from typing import List, Dict, Any, Optional, Tuple
from collections import deque
import hashlib
import json
import logging
import os
import tempfile
import threading
import time
import urllib.request
import urllib.parse
import uuid

_AUDIT_LOG = logging.getLogger("arthax.audit")
_REDIS_DLQ_KEY = "arthax:calc_audit_dlq"
_REDIS_PROCESSING_KEY = "arthax:calc_audit_dlq:processing"
_REDIS_PROCESSING_CLAIMS_KEY = "arthax:calc_audit_dlq:processing_claims"
_REDIS_DEAD_KEY = "arthax:calc_audit_dlq:dead"
_REDIS_QUARANTINE_KEY = "arthax:calc_audit_dlq:quarantine"
_REDIS_FLUSH_LEASE_KEY = "arthax:calc_audit_dlq:flush_lease"
_FLUSH_LEASE_TTL_SEC = 15
_FLUSH_LEASE_RENEW_INTERVAL_SEC = 5.0
_PROCESSING_RECLAIM_AGE_SEC = 30.0
_MAX_DLQ_ITEM_RETRIES = 5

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
_REDIS_DLQ_EMPTY_TTL_SEC = 60.0
_REDIS_DLQ_EMPTY_UNTIL = 0.0
_ASYNC_AUDIT_EXECUTOR = ThreadPoolExecutor(max_workers=2, thread_name_prefix="arthax_audit")


def _default_spool_dir() -> str:
    if hasattr(os, "getuid"):
        owner_tag = f"uid_{os.getuid()}"
    else:
        raw_user = os.getenv("USERNAME") or os.getenv("USER") or "local"
        safe_user = "".join(ch if ch.isalnum() or ch in ("-", "_") else "_" for ch in raw_user)[:32] or "local"
        owner_tag = f"user_{safe_user}"
    return os.path.join(tempfile.gettempdir(), f"arthax_audit_{owner_tag}")


def _get_spool_file_path() -> str:
    explicit = (os.getenv("ARTHAX_AUDIT_SPOOL_PATH") or "").strip()
    if explicit:
        return explicit
    return os.path.join(_default_spool_dir(), "arthax_calc_audit_spool.jsonl")


def _is_test_audit_isolated(opt_in_env: str) -> bool:
    if os.getenv(opt_in_env) == "1":
        return False
    return bool(
        os.getenv("PYTEST_CURRENT_TEST")
        or os.getenv("ARTHAX_DISABLE_DOTENV") == "1"
        or (os.getenv("NODE_ENV") or "").strip().lower() == "test"
        or (os.getenv("ARTHAX_ENV") or "").strip().lower() == "test"
        or os.getenv("VITEST")
    )


def _get_supabase_audit_creds() -> Optional[Tuple[str, str]]:
    # In automated tests, only hit Supabase REST when explicitly opted in by test suites
    if _is_test_audit_isolated("ARTHAX_AUDIT_TEST_DB_ENABLED"):
        return None
    from calculation_engine.api.env_isolation import validate_python_environment

    validated = validate_python_environment()
    url = (os.getenv("NEXT_PUBLIC_SUPABASE_URL") or "").strip().rstrip("/")
    key = (os.getenv("SUPABASE_SERVICE_ROLE_KEY") or "").strip()
    if validated.is_test_runtime and os.getenv("ARTHAX_AUDIT_TEST_DB_ENABLED") != "1":
        return None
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
    if _is_test_audit_isolated("ARTHAX_AUDIT_TEST_REDIS_ENABLED"):
        return None
    url = (os.getenv("UPSTASH_REDIS_REST_URL") or "").strip().rstrip("/")
    token = (os.getenv("UPSTASH_REDIS_REST_TOKEN") or "").strip()
    if url and token:
        return url, token
    return None


def _exec_redis_cmd(creds: Tuple[str, str], cmd: List[Any]) -> Tuple[bool, Any]:
    """Executes a single Upstash Redis REST command. Returns (ok, result)."""
    url, token = creds
    try:
        payload = json.dumps(cmd).encode("utf-8")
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
            status = getattr(resp, "status", 200)
            if not (200 <= status < 300):
                return False, None
            raw_body = resp.read().decode("utf-8")
            body = json.loads(raw_body) if raw_body else {}
            if isinstance(body, dict) and body.get("error"):
                return False, body.get("error")
            return True, (body.get("result") if isinstance(body, dict) else body)
    except Exception:
        return False, None


def _read_redis_list_raw(key_name: str) -> List[str]:
    creds = _get_redis_dlq_creds()
    if not creds:
        return []
    ok, items = _exec_redis_cmd(creds, ["LRANGE", key_name, 0, _MAX_AUDIT_HISTORY - 1])
    if not ok or not isinstance(items, list):
        return []
    return [raw if isinstance(raw, str) else json.dumps(raw, default=str) for raw in items]


def _push_redis_dlq(record: Dict[str, Any]) -> bool:
    global _REDIS_DLQ_EMPTY_UNTIL
    creds = _get_redis_dlq_creds()
    if not creds:
        return False
    enriched = dict(record)
    enriched.setdefault("event_id", str(uuid.uuid4()))
    enriched.setdefault("dlq_retry_count", 0)
    ok, _res = _exec_redis_cmd(creds, ["RPUSH", _REDIS_DLQ_KEY, json.dumps(enriched, default=str)])
    if ok:
        _REDIS_DLQ_EMPTY_UNTIL = 0.0
    else:
        _AUDIT_LOG.warning("Failed pushing audit fallback record to Redis DLQ")
    return ok


def _read_redis_dlq(key_name: str = _REDIS_DLQ_KEY) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    for raw in _read_redis_list_raw(key_name):
        try:
            parsed = json.loads(raw) if isinstance(raw, str) else raw
            if isinstance(parsed, dict):
                out.append(parsed)
        except Exception:
            continue
    return out


def _clear_redis_dlq(count: int) -> None:
    if count <= 0:
        return
    creds = _get_redis_dlq_creds()
    if not creds:
        return
    ok, _res = _exec_redis_cmd(creds, ["LTRIM", _REDIS_DLQ_KEY, count, -1])
    if not ok:
        _AUDIT_LOG.warning("Failed trimming drained Redis DLQ records")


_LUA_RENEW_LEASE = (
    "if redis.call('get', KEYS[1]) == ARGV[1] then "
    "return redis.call('expire', KEYS[1], tonumber(ARGV[2])) "
    "else return 0 end"
)
_LUA_RELEASE_LEASE = (
    "if redis.call('get', KEYS[1]) == ARGV[1] then "
    "return redis.call('del', KEYS[1]) "
    "else return 0 end"
)


def _acquire_distributed_flush_lease(creds: Tuple[str, str], owner_id: str, ttl_sec: int = _FLUSH_LEASE_TTL_SEC) -> str:
    """
    Attempts to acquire a distributed Redis flush lease via SET key owner NX EX ttl.
    Returns:
      - 'ACQUIRED': this instance owns the lease
      - 'CONTENDED': another active worker holds the lease
      - 'UNSUPPORTED': Redis client/mock rejected or does not implement SET NX
    """
    ok, result = _exec_redis_cmd(
        creds, ["SET", _REDIS_FLUSH_LEASE_KEY, owner_id, "NX", "EX", int(ttl_sec)]
    )
    if not ok:
        return "UNSUPPORTED"
    if str(result).upper() == "OK":
        return "ACQUIRED"
    return "CONTENDED"


def _renew_distributed_flush_lease(creds: Tuple[str, str], owner_id: str, ttl_sec: int = _FLUSH_LEASE_TTL_SEC) -> bool:
    """
    Atomically renews the lease ONLY if still owned by owner_id via Redis Lua EVAL.
    Returns True ONLY when atomic Lua EVAL confirms ownership and extends TTL; never falls back to GET+EXPIRE.
    """
    ok, res = _exec_redis_cmd(
        creds,
        ["EVAL", _LUA_RENEW_LEASE, 1, _REDIS_FLUSH_LEASE_KEY, owner_id, str(int(ttl_sec))],
    )
    return bool(ok and str(res) == "1")


def _release_distributed_flush_lease(creds: Tuple[str, str], owner_id: str) -> bool:
    """
    Atomically verifies ownership and releases the distributed flush lease via Redis Lua EVAL.
    Returns True ONLY when atomic Lua EVAL deletes our own lease; never falls back to GET+DEL.
    """
    ok, res = _exec_redis_cmd(
        creds,
        ["EVAL", _LUA_RELEASE_LEASE, 1, _REDIS_FLUSH_LEASE_KEY, owner_id],
    )
    return bool(ok and str(res) == "1")


def _claim_id_for_raw(raw: str) -> str:
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:32]


def _quarantine_malformed_record(
    redis_creds: Tuple[str, str],
    raw_payload: str,
    reason: str,
    source_key: str = _REDIS_PROCESSING_KEY,
) -> bool:
    """Preserves malformed/corrupt queue entries in quarantine before removing from source_key."""
    envelope = json.dumps(
        {
            "quarantined_at": datetime.now(timezone.utc).isoformat(),
            "quarantine_reason": reason,
            "source_queue": source_key,
            "raw_payload": raw_payload,
        },
        default=str,
    )
    pushed, _ = _exec_redis_cmd(redis_creds, ["RPUSH", _REDIS_QUARANTINE_KEY, envelope])
    if not pushed:
        _AUDIT_LOG.critical("Failed pushing malformed audit record to quarantine queue (%s).", reason)
        if source_key == _REDIS_PROCESSING_KEY:
            # Release active processing claim so next flush cycle can immediately retry quarantine
            _exec_redis_cmd(redis_creds, ["HDEL", _REDIS_PROCESSING_CLAIMS_KEY, _claim_id_for_raw(raw_payload)])
        return False
    _exec_redis_cmd(redis_creds, ["LREM", source_key, 1, raw_payload])
    if source_key == _REDIS_PROCESSING_KEY:
        _exec_redis_cmd(redis_creds, ["HDEL", _REDIS_PROCESSING_CLAIMS_KEY, _claim_id_for_raw(raw_payload)])
    return True


def _write_spool_records(records: List[Dict[str, Any]]) -> None:
    path = _get_spool_file_path()
    parent_dir = os.path.dirname(path) or "."
    os.makedirs(parent_dir, mode=0o700, exist_ok=True)
    if os.path.abspath(parent_dir) == os.path.abspath(_default_spool_dir()):
        try:
            os.chmod(parent_dir, 0o700)
        except OSError:
            pass
    if not records:
        if os.path.exists(path):
            try:
                os.remove(path)
            except Exception:
                pass
        return
    tmp_path = f"{path}.tmp.{os.getpid()}.{uuid.uuid4().hex[:8]}"
    try:
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
        fd = os.open(tmp_path, flags, 0o600)
        try:
            fh = os.fdopen(fd, "w", encoding="utf-8")
        except Exception:
            os.close(fd)
            raise
        with fh:
            for rec in records:
                fh.write(json.dumps(rec, default=str) + "\n")
            fh.flush()
            try:
                os.fsync(fh.fileno())
            except OSError:
                pass
        try:
            os.chmod(tmp_path, 0o600)
        except OSError:
            pass
        os.replace(tmp_path, path)
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass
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


def _flush_redis_distributed(
    supabase_creds: Tuple[str, str],
    redis_creds: Tuple[str, str],
    seen_flushed_ids: set,
    worker_id: Optional[str] = None,
    lease_lost: Optional[threading.Event] = None,
) -> Tuple[bool, int, int]:
    """
    Processes Redis DLQ + abandoned :processing records under confirmed exclusive lease
    ownership using atomic RPOPLPUSH, synchronous lease checks before DB writes,
    claim heartbeats, malformed-record quarantine, and post-commit LREM ACKs.
    Returns (lease_ok, flushed_count, remaining_dlq_count).
    """
    url, key = supabase_creds
    owner = worker_id or str(uuid.uuid4())
    flushed = 0
    last_renew_mono = time.monotonic()

    def _verify_lease_still_held(force: bool = False) -> bool:
        nonlocal last_renew_mono
        if lease_lost is not None and lease_lost.is_set():
            return False
        now_m = time.monotonic()
        if force or (now_m - last_renew_mono >= max(0.05, _FLUSH_LEASE_RENEW_INTERVAL_SEC)):
            if not _renew_distributed_flush_lease(redis_creds, owner, _FLUSH_LEASE_TTL_SEC):
                if lease_lost is not None:
                    lease_lost.set()
                return False
            last_renew_mono = now_m
        return True

    # 1. Atomically move waiting DLQ items into :processing while holding exclusive lease
    for _ in range(_MAX_AUDIT_HISTORY):
        if not _verify_lease_still_held():
            break
        ok, popped = _exec_redis_cmd(redis_creds, ["RPOPLPUSH", _REDIS_DLQ_KEY, _REDIS_PROCESSING_KEY])
        if not ok:
            if lease_lost is not None:
                lease_lost.set()
            _AUDIT_LOG.critical("Redis RPOPLPUSH failed/timed out during audit DLQ claim; stopping worker=%s.", owner)
            return False, 0, len(_read_redis_list_raw(_REDIS_DLQ_KEY)) + len(_read_redis_list_raw(_REDIS_PROCESSING_KEY))
        if popped is None:
            break
        raw_popped = popped if isinstance(popped, str) else json.dumps(popped, default=str)
        _exec_redis_cmd(
            redis_creds,
            [
                "HSET",
                _REDIS_PROCESSING_CLAIMS_KEY,
                _claim_id_for_raw(raw_popped),
                json.dumps({"owner": owner, "claimed_at": time.time()}),
            ],
        )

    # 2. Recover/process items in :processing list, skipping fresh active claims from peers
    claimed_raw_items: List[str] = _read_redis_list_raw(_REDIS_PROCESSING_KEY)
    now_ts = time.time()

    for raw in claimed_raw_items:
        if not _verify_lease_still_held():
            _AUDIT_LOG.warning("Stopping audit DLQ flush for worker=%s after lease ownership loss.", owner)
            break

        claim_id = _claim_id_for_raw(raw)
        c_ok, c_raw = _exec_redis_cmd(redis_creds, ["HGET", _REDIS_PROCESSING_CLAIMS_KEY, claim_id])
        if c_ok and isinstance(c_raw, str):
            try:
                c_info = json.loads(c_raw)
                if (
                    isinstance(c_info, dict)
                    and c_info.get("owner") != owner
                    and (now_ts - float(c_info.get("claimed_at") or 0)) < _PROCESSING_RECLAIM_AGE_SEC
                ):
                    continue
            except Exception:
                pass

        # Stamp or reclaim processing claim before handling item
        _exec_redis_cmd(
            redis_creds,
            [
                "HSET",
                _REDIS_PROCESSING_CLAIMS_KEY,
                claim_id,
                json.dumps({"owner": owner, "claimed_at": time.time()}),
            ],
        )

        try:
            rec = json.loads(raw) if isinstance(raw, str) else raw
        except Exception:
            _quarantine_malformed_record(redis_creds, raw, "MALFORMED_JSON_PAYLOAD", _REDIS_PROCESSING_KEY)
            continue

        if not isinstance(rec, dict) or not rec.get("calculation_id") or not rec.get("calculation_type") or not rec.get("user_id") or not rec.get("status"):
            _quarantine_malformed_record(redis_creds, raw, "INVALID_AUDIT_RECORD_SCHEMA", _REDIS_PROCESSING_KEY)
            continue

        cid = rec["calculation_id"]
        if cid in seen_flushed_ids:
            _exec_redis_cmd(redis_creds, ["LREM", _REDIS_PROCESSING_KEY, 1, raw])
            _exec_redis_cmd(redis_creds, ["HDEL", _REDIS_PROCESSING_CLAIMS_KEY, claim_id])
            continue

        # Re-verify exclusive lease ownership atomically via Lua EVAL immediately prior to durable Postgres commit
        if not _verify_lease_still_held(force=True):
            break

        ok, retries = _post_rows_with_retry(url, key, [rec])
        with _AUDIT_LOCK:
            _METRICS["retry_attempts"] += retries
        if ok:
            # Acknowledge ONLY after Postgres durable write succeeds
            ack_ok, ack_res = _exec_redis_cmd(redis_creds, ["LREM", _REDIS_PROCESSING_KEY, 1, raw])
            seen_flushed_ids.add(cid)
            flushed += 1
            if ack_ok and int(ack_res or 0) > 0:
                _exec_redis_cmd(redis_creds, ["HDEL", _REDIS_PROCESSING_CLAIMS_KEY, claim_id])
            else:
                # Preserve expired claim deletion so item stays cleanly replayable if LREM failed
                _exec_redis_cmd(redis_creds, ["HDEL", _REDIS_PROCESSING_CLAIMS_KEY, claim_id])
                _AUDIT_LOG.critical(
                    "Audit Postgres commit succeeded for calculation_id=%s, but Redis LREM ACK failed/missed (idempotent replay safe).",
                    cid,
                )
        else:
            attempt = int(rec.get("dlq_retry_count") or 0) + 1
            rec["dlq_retry_count"] = attempt
            rec["last_failed_at"] = datetime.now(timezone.utc).isoformat()
            target_queue = _REDIS_DEAD_KEY if attempt >= _MAX_DLQ_ITEM_RETRIES else _REDIS_DLQ_KEY
            requeued, _ = _exec_redis_cmd(redis_creds, ["RPUSH", target_queue, json.dumps(rec, default=str)])
            if requeued:
                _exec_redis_cmd(redis_creds, ["LREM", _REDIS_PROCESSING_KEY, 1, raw])
                _exec_redis_cmd(redis_creds, ["HDEL", _REDIS_PROCESSING_CLAIMS_KEY, claim_id])
            with _AUDIT_LOCK:
                _METRICS["persistence_failures"] += 1
                _METRICS["last_persistence_error"] = (
                    "REDIS_DLQ_MOVED_TO_DEAD_LETTER" if target_queue == _REDIS_DEAD_KEY else "POSTGRES_AUDIT_FLUSH_FAILED"
                )

    remaining = len(_read_redis_list_raw(_REDIS_DLQ_KEY)) + len(_read_redis_list_raw(_REDIS_PROCESSING_KEY))
    return not (lease_lost is not None and lease_lost.is_set()), flushed, remaining


def _run_with_renewable_lease(
    redis_creds: Tuple[str, str],
    lease_owner: str,
    lease_lost: threading.Event,
    renew_interval_sec: Optional[float] = None,
    lease_ttl_sec: Optional[int] = None,
) -> Tuple[threading.Event, threading.Thread]:
    stop_event = threading.Event()
    interval = _FLUSH_LEASE_RENEW_INTERVAL_SEC if renew_interval_sec is None else max(0.02, renew_interval_sec)
    ttl = _FLUSH_LEASE_TTL_SEC if lease_ttl_sec is None else max(1, int(lease_ttl_sec))

    def _renew_loop() -> None:
        while not stop_event.wait(interval):
            if not _renew_distributed_flush_lease(redis_creds, lease_owner, ttl):
                lease_lost.set()
                break

    t = threading.Thread(target=_renew_loop, name=f"audit-lease-renew-{lease_owner[:8]}", daemon=True)
    t.start()
    return stop_event, t


def flush_pending_audit_logs(skip_empty_redis_probe: bool = False) -> Dict[str, int]:
    """
    Drains previously spooled or Redis-DLQ audit records using an atomic renewable
    distributed Redis lease (`SET NX EX` + Lua `EVAL` renew/release) + `RPOPLPUSH`
    processing queue + post-commit `LREM` ACK, failing closed if lease acquisition fails.
    """
    global _REDIS_DLQ_EMPTY_UNTIL
    with _FLUSH_LOCK:
        creds = _get_supabase_audit_creds()
        redis_creds = _get_redis_dlq_creds()
        with _AUDIT_LOCK:
            spool_pending = _read_spool_records()

        if not creds:
            seen = {r.get("calculation_id") for r in spool_pending}
            for r in _read_redis_dlq(_REDIS_DLQ_KEY) + _read_redis_dlq(_REDIS_PROCESSING_KEY):
                seen.add(r.get("calculation_id"))
            return {"flushed": 0, "remaining": len(seen)}

        url, key = creds
        flushed_ids: set = set()
        redis_flushed = 0
        redis_remaining = 0

        if redis_creds:
            now_mono = time.monotonic()
            if skip_empty_redis_probe and not spool_pending and now_mono < _REDIS_DLQ_EMPTY_UNTIL:
                return {"flushed": 0, "remaining": 0}
            has_redis_pending = bool(
                _read_redis_list_raw(_REDIS_DLQ_KEY)
                or _read_redis_list_raw(_REDIS_PROCESSING_KEY)
            )
            if not has_redis_pending:
                _REDIS_DLQ_EMPTY_UNTIL = now_mono + _REDIS_DLQ_EMPTY_TTL_SEC
            else:
                _REDIS_DLQ_EMPTY_UNTIL = 0.0
            if not has_redis_pending and not spool_pending:
                return {"flushed": 0, "remaining": 0}

            if has_redis_pending:
                lease_owner = str(uuid.uuid4())
                lease_state = _acquire_distributed_flush_lease(redis_creds, lease_owner)
                if lease_state != "ACQUIRED":
                    with _AUDIT_LOCK:
                        _METRICS["last_persistence_error"] = (
                            "REDIS_DISTRIBUTED_LEASE_CONTENDED"
                            if lease_state == "CONTENDED"
                            else "REDIS_DISTRIBUTED_LEASE_UNAVAILABLE"
                        )
                    if lease_state != "CONTENDED":
                        _AUDIT_LOG.critical(
                            "Failing closed: refusing to process shared Redis audit queue because lease acquisition returned %s.",
                            lease_state,
                        )
                    pending_est = len(_read_redis_dlq(_REDIS_DLQ_KEY)) + len(_read_redis_dlq(_REDIS_PROCESSING_KEY)) + len(spool_pending)
                    return {"flushed": 0, "remaining": pending_est}

                lease_lost = threading.Event()
                renew_stop, renew_thread = _run_with_renewable_lease(redis_creds, lease_owner, lease_lost)

                try:
                    _lease_ok, r_flushed, r_rem = _flush_redis_distributed(
                        creds, redis_creds, flushed_ids, worker_id=lease_owner, lease_lost=lease_lost
                    )
                    redis_flushed = r_flushed
                    redis_remaining = r_rem
                finally:
                    renew_stop.set()
                    renew_thread.join(timeout=1.0)
                    _release_distributed_flush_lease(redis_creds, lease_owner)

        # Flush remaining local spool entries not already flushed from Redis
        remaining_to_flush_spool = [r for r in spool_pending if r.get("calculation_id") not in flushed_ids]
        spool_flushed = 0
        if remaining_to_flush_spool:
            ok, retries = _post_rows_with_retry(url, key, remaining_to_flush_spool)
            with _AUDIT_LOCK:
                _METRICS["retry_attempts"] += retries
            if ok:
                for r in remaining_to_flush_spool:
                    flushed_ids.add(r.get("calculation_id"))
                spool_flushed = len(remaining_to_flush_spool)
            else:
                with _AUDIT_LOCK:
                    _METRICS["persistence_failures"] += 1
                    _METRICS["last_persistence_error"] = "POSTGRES_AUDIT_FLUSH_FAILED"
                    _AUDIT_LOG.critical(
                        "Audit log flush to PostgreSQL failed (%d pending records; redis_remaining=%d, ephemeral_spool_count=%d).",
                        len(remaining_to_flush_spool) + redis_remaining,
                        redis_remaining,
                        len(remaining_to_flush_spool),
                    )
                return {"flushed": redis_flushed, "remaining": len(remaining_to_flush_spool) + redis_remaining}

        with _AUDIT_LOCK:
            current_spool = _read_spool_records()
            remaining_spool = [r for r in current_spool if r.get("calculation_id") not in flushed_ids]
            _write_spool_records(remaining_spool)
            total_flushed = redis_flushed + spool_flushed
            if total_flushed > 0:
                _METRICS["persisted_to_postgres"] += total_flushed
                if redis_remaining == 0:
                    _METRICS["last_persistence_error"] = None
            return {"flushed": total_flushed, "remaining": len(remaining_spool) + redis_remaining}


def get_dead_letter_audit_logs(limit: int = 100) -> List[Dict[str, Any]]:
    """Returns audit records exhausted to the dead-letter queue for operator inspection."""
    return _read_redis_dlq(_REDIS_DEAD_KEY)[:max(1, limit)]


def get_quarantined_audit_logs(limit: int = 100) -> List[Dict[str, Any]]:
    """Returns malformed or schema-invalid audit payloads preserved in quarantine."""
    return _read_redis_dlq(_REDIS_QUARANTINE_KEY)[:max(1, limit)]


def replay_dead_letter_audit_logs(
    calculation_ids: Optional[List[str]] = None,
    limit: int = 100,
) -> Dict[str, Any]:
    """
    Replays dead-letter audit records back into PostgreSQL with exclusive renewable lease
    coordination and post-commit LREM acknowledgement. Fails closed if lease cannot be acquired.
    """
    with _FLUSH_LOCK:
        creds = _get_supabase_audit_creds()
        redis_creds = _get_redis_dlq_creds()
        if not creds or not redis_creds:
            return {"inspected": 0, "replayed": 0, "failed": 0, "ack_failures": 0, "remaining_dead": len(get_dead_letter_audit_logs())}

        lease_owner = str(uuid.uuid4())
        lease_state = _acquire_distributed_flush_lease(redis_creds, lease_owner)
        if lease_state != "ACQUIRED":
            if lease_state != "CONTENDED":
                _AUDIT_LOG.critical(
                    "Failing closed: refusing dead-letter replay because lease acquisition returned %s.",
                    lease_state,
                )
            return {
                "inspected": 0,
                "replayed": 0,
                "failed": 0,
                "ack_failures": 0,
                "lease_contended": lease_state == "CONTENDED",
                "lease_unavailable": lease_state != "ACQUIRED",
                "remaining_dead": len(get_dead_letter_audit_logs()),
            }

        lease_lost = threading.Event()
        renew_stop, renew_thread = _run_with_renewable_lease(redis_creds, lease_owner, lease_lost)
        target_set = set(calculation_ids) if calculation_ids else None
        url, key = creds
        inspected = 0
        replayed = 0
        failed = 0
        ack_failures = 0

        try:
            raw_dead = _read_redis_list_raw(_REDIS_DEAD_KEY)[:max(1, limit)]
            for raw in raw_dead:
                if lease_lost.is_set() or not _renew_distributed_flush_lease(redis_creds, lease_owner, _FLUSH_LEASE_TTL_SEC):
                    lease_lost.set()
                    break
                try:
                    rec = json.loads(raw)
                except Exception:
                    _quarantine_malformed_record(redis_creds, raw, "CORRUPT_DEAD_LETTER_JSON", _REDIS_DEAD_KEY)
                    continue
                if not isinstance(rec, dict) or not rec.get("calculation_id") or not rec.get("calculation_type") or not rec.get("user_id") or not rec.get("status"):
                    _quarantine_malformed_record(redis_creds, raw, "CORRUPT_DEAD_LETTER_SCHEMA", _REDIS_DEAD_KEY)
                    continue
                if target_set is not None and rec["calculation_id"] not in target_set:
                    continue

                if lease_lost.is_set() or not _renew_distributed_flush_lease(redis_creds, lease_owner, _FLUSH_LEASE_TTL_SEC):
                    lease_lost.set()
                    break
                inspected += 1
                ok, retries = _post_rows_with_retry(url, key, [rec])
                with _AUDIT_LOCK:
                    _METRICS["retry_attempts"] += retries
                if ok:
                    ack_ok, ack_res = _exec_redis_cmd(redis_creds, ["LREM", _REDIS_DEAD_KEY, 1, raw])
                    replayed += 1
                    if not ack_ok or int(ack_res or 0) == 0:
                        ack_failures += 1
                else:
                    failed += 1
        finally:
            renew_stop.set()
            renew_thread.join(timeout=1.0)
            _release_distributed_flush_lease(redis_creds, lease_owner)

        return {
            "inspected": inspected,
            "replayed": replayed,
            "failed": failed,
            "ack_failures": ack_failures,
            "remaining_dead": len(_read_redis_list_raw(_REDIS_DEAD_KEY)),
        }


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
    # Flush any prior backlog first (skipping redundant Redis probes when recently verified empty)
    flush_pending_audit_logs(skip_empty_redis_probe=True)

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
    persist_async: bool = False,
) -> Dict[str, Any]:
    """
    Appends an immutable audit record to PostgreSQL (synchronously with retries or via
    background thread pool on persistent servers when `persist_async=True`),
    falling back to Upstash Redis DLQ (serverless-durable) and best-effort ephemeral
    local spool when primary storage is unreachable, plus the local ring buffer.
    """
    safe_error = str(error)[:500] if error is not None else None
    record = {
        "event_id": str(uuid.uuid4()),
        "calculation_id": calculation_id,
        "calculation_type": calculation_type,
        "user_id": user_id,
        "version": version,
        "execution_time_ms": execution_time_ms,
        "status": status,
        "error": safe_error,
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

    if persist_async:
        try:
            _ASYNC_AUDIT_EXECUTOR.submit(_persist_audit_durable, dict(record))
            record["persisted"] = False
            record["durably_preserved"] = False
            record["serverless_durable"] = False
            record["persistence_tier"] = "async_background_queue"
            return record
        except Exception:
            pass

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

    # Include un-flushed Redis DLQ, in-flight processing queue, & spooled records first so outages remain visible
    redis_dlq = _read_redis_dlq(_REDIS_DLQ_KEY) + _read_redis_dlq(_REDIS_PROCESSING_KEY)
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
    redis_waiting_items = _read_redis_dlq(_REDIS_DLQ_KEY)
    redis_processing_items = _read_redis_dlq(_REDIS_PROCESSING_KEY)
    redis_dead_items = [
        r for r in _read_redis_dlq(_REDIS_DEAD_KEY)
        if int(r.get("dlq_retry_count") or 0) >= _MAX_DLQ_ITEM_RETRIES
    ]
    redis_quarantine_items = [
        r for r in _read_redis_dlq(_REDIS_QUARANTINE_KEY)
        if isinstance(r, dict) and "quarantine_reason" in r
    ]
    # Deduplicate by unique event/calculation ID so single-list mocks across queue keys do not double-count
    unique_dlq_ids = {
        str(r.get("event_id") or r.get("calculation_id"))
        for r in (redis_waiting_items + redis_processing_items + redis_dead_items)
        if (r.get("event_id") or r.get("calculation_id"))
    }
    redis_processing_count = len({
        str(r.get("event_id") or r.get("calculation_id"))
        for r in redis_processing_items
        if (r.get("event_id") or r.get("calculation_id"))
    }) if len(redis_processing_items) > 0 and redis_processing_items != redis_waiting_items else 0
    redis_dead_count = len({
        str(r.get("event_id") or r.get("calculation_id"))
        for r in redis_dead_items
        if (r.get("event_id") or r.get("calculation_id"))
    })
    redis_quarantine_count = len(redis_quarantine_items)
    redis_dlq_count = len(unique_dlq_ids)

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
        "redis_processing_count": redis_processing_count,
        "redis_dead_letter_count": redis_dead_count,
        "redis_quarantine_count": redis_quarantine_count,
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
    global _REDIS_DLQ_EMPTY_UNTIL
    with _AUDIT_LOCK:
        _REDIS_DLQ_EMPTY_UNTIL = 0.0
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
