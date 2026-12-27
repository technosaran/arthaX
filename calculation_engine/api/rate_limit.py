"""
Sliding-Window Rate Limiter for ArthaX FastAPI Services.
- Uses Upstash Redis REST (atomic ZSET sliding-window via Lua EVAL) when configured.
- Falls back cleanly to a thread-safe, bounded in-memory sliding-window store.
- Enforces per-user and per-IP rate limits with normalized route buckets so
  `/api`, `/api/py`, and root mount aliases share the same budget.
"""

from __future__ import annotations

import asyncio
from collections import deque
from dataclasses import dataclass
import hashlib
import ipaddress
import json
import logging
import math
import os
import re
import threading
import time
from typing import Any, Deque, Dict, Optional, Tuple
import urllib.request
import uuid

from fastapi import Depends, HTTPException, Request, Response
import anyio

from .auth import is_production_env, verify_auth_dependency

_LOG = logging.getLogger("arthax.rate_limit")

_MAX_MEMORY_KEYS = 10_000
_DEFAULT_WINDOW_SECONDS = 60
_SAFE_KEY_PART_RE = re.compile(r"^[A-Za-z0-9._@-]{1,128}$")

_LUA_SLIDING_WINDOW = (
    "local key = KEYS[1] "
    "local now_ms = tonumber(ARGV[1]) "
    "local window_ms = tonumber(ARGV[2]) "
    "local limit = tonumber(ARGV[3]) "
    "local member = ARGV[4] "
    "local cutoff = now_ms - window_ms "
    "redis.call('ZREMRANGEBYSCORE', key, '-inf', cutoff) "
    "local count = redis.call('ZCARD', key) "
    "if count >= limit then "
    "  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES') "
    "  local oldest_score = tonumber(oldest[2]) or now_ms "
    "  return {0, count, oldest_score} "
    "end "
    "redis.call('ZADD', key, now_ms, member) "
    "redis.call('PEXPIRE', key, window_ms) "
    "local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES') "
    "local oldest_score = tonumber(oldest[2]) or now_ms "
    "return {1, count + 1, oldest_score}"
)


@dataclass(frozen=True)
class RateLimitPolicy:
    bucket: str
    limit: int
    window_seconds: int
    fail_closed_when_redis_unavailable: bool = False


@dataclass(frozen=True)
class RateLimitDecision:
    allowed: bool
    limit: int
    remaining: int
    reset_at: int
    retry_after: int
    backend: str


def _env_int(name: str, default: int, minimum: int = 1) -> int:
    raw = (os.getenv(name) or "").strip()
    if not raw:
        return default
    try:
        return max(minimum, int(raw))
    except ValueError:
        return default


def is_rate_limiting_enabled() -> bool:
    if is_production_env():
        return True
    if os.getenv("ARTHAX_RATE_LIMIT_DISABLED") == "1":
        return False
    if os.getenv("ARTHAX_RATE_LIMIT_ENABLED") == "0":
        return False
    return True


def _is_test_runtime_isolated() -> bool:
    if os.getenv("ARTHAX_RATE_LIMIT_TEST_REDIS_ENABLED") == "1":
        return False
    return bool(
        os.getenv("PYTEST_CURRENT_TEST")
        or os.getenv("ARTHAX_DISABLE_DOTENV") == "1"
        or (os.getenv("NODE_ENV") or "").strip().lower() == "test"
        or (os.getenv("ARTHAX_ENV") or "").strip().lower() == "test"
    )


def _get_upstash_redis_creds() -> Optional[Tuple[str, str]]:
    if _is_test_runtime_isolated():
        return None
    url = (os.getenv("UPSTASH_REDIS_REST_URL") or "").strip().rstrip("/")
    token = (os.getenv("UPSTASH_REDIS_REST_TOKEN") or "").strip()
    if (
        url
        and token
        and "dummy" not in url.lower()
        and (url.startswith("https://") or url.startswith("http://"))
    ):
        return url, token
    return None


def _is_distributed_rate_limit_required(fail_closed: bool, *, has_creds: bool = False) -> bool:
    if os.getenv("ARTHAX_RATE_LIMIT_REQUIRE_DISTRIBUTED") == "1":
        return True
    if is_production_env() and not _is_test_runtime_isolated():
        if os.getenv("ARTHAX_RATE_LIMIT_ALLOW_MEMORY_FALLBACK") == "1":
            return bool(fail_closed)
        return True
    return bool(fail_closed and has_creds)


def validate_rate_limit_configuration() -> list[str]:
    """Validates production distributed rate-limiter prerequisites at startup."""
    if not is_production_env() or _is_test_runtime_isolated():
        return []
    if _get_upstash_redis_creds() is not None:
        return []
    msg = (
        "Production rate limiting requires UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN; "
        "refusing silent process-local fallback (requests will fail closed with 503)."
    )
    _LOG.critical(msg)
    if os.getenv("ARTHAX_RATE_LIMIT_STRICT_STARTUP") == "1":
        raise RuntimeError(msg)
    return ["missing:UPSTASH_REDIS_REST_URL|UPSTASH_REDIS_REST_TOKEN"]


def _sanitize_key_part(raw: str) -> str:
    clean = str(raw or "").strip()
    if _SAFE_KEY_PART_RE.fullmatch(clean):
        return clean
    digest = hashlib.sha256(clean.encode("utf-8", errors="replace")).hexdigest()[:32]
    return f"sha256_{digest}"


def _normalize_rate_limit_key(key: str) -> str:
    parts = str(key or "").split(":", 2)
    if len(parts) == 3:
        return f"{_sanitize_key_part(parts[0])}:{_sanitize_key_part(parts[1])}:{_sanitize_key_part(parts[2])}"
    return _sanitize_key_part(key)


class _InMemorySlidingWindowStore:
    """Thread-safe, bounded sliding-window rate-limit store (dev/test fallback only)."""

    def __init__(self, max_keys: int = _MAX_MEMORY_KEYS) -> None:
        self._lock = threading.Lock()
        self._entries: Dict[str, Deque[float]] = {}
        self._max_keys = max_keys

    def _prune_locked(self, now: float, window_seconds: int) -> None:
        cutoff = now - window_seconds
        expired_keys = [
            k for k, dq in self._entries.items() if not dq or dq[-1] <= cutoff
        ]
        for k in expired_keys:
            self._entries.pop(k, None)
        while len(self._entries) >= self._max_keys:
            oldest_key = min(
                self._entries,
                key=lambda k: self._entries[k][-1] if self._entries[k] else float("-inf"),
            )
            self._entries.pop(oldest_key, None)

    def consume(
        self,
        key: str,
        limit: int,
        window_seconds: int,
        now: Optional[float] = None,
    ) -> RateLimitDecision:
        ts = time.time() if now is None else float(now)
        cutoff = ts - window_seconds
        with self._lock:
            dq = self._entries.get(key)
            if dq is None:
                self._prune_locked(ts, window_seconds)
                dq = deque()
                self._entries[key] = dq

            while dq and dq[0] <= cutoff:
                dq.popleft()

            if len(dq) >= limit:
                oldest = dq[0] if dq else ts
                reset_at = math.ceil(oldest + window_seconds)
                retry_after = max(1, math.ceil(oldest + window_seconds - ts))
                return RateLimitDecision(
                    allowed=False,
                    limit=limit,
                    remaining=0,
                    reset_at=reset_at,
                    retry_after=retry_after,
                    backend="memory",
                )

            dq.append(ts)
            oldest = dq[0]
            reset_at = math.ceil(oldest + window_seconds)
            remaining = max(0, limit - len(dq))
            return RateLimitDecision(
                allowed=True,
                limit=limit,
                remaining=remaining,
                reset_at=reset_at,
                retry_after=0,
                backend="memory",
            )

    def clear(self) -> None:
        with self._lock:
            self._entries.clear()


_MEMORY_STORE = _InMemorySlidingWindowStore()


def reset_rate_limiter_for_testing() -> None:
    """Clears in-memory sliding-window buckets for deterministic unit tests."""
    _MEMORY_STORE.clear()


def _consume_upstash_redis(
    creds: Tuple[str, str],
    key: str,
    limit: int,
    window_seconds: int,
    now: float,
) -> Optional[RateLimitDecision]:
    url, token = creds
    now_ms = int(now * 1000)
    window_ms = int(window_seconds * 1000)
    redis_key = f"arthax:py:rl:{_normalize_rate_limit_key(key)}"
    member = f"{now_ms}:{uuid.uuid4().hex[:12]}"
    raw_timeout = (os.getenv("ARTHAX_RATE_LIMIT_REDIS_TIMEOUT_SECONDS") or "1.0").strip()
    try:
        timeout = max(0.1, min(5.0, float(raw_timeout)))
    except ValueError:
        timeout = 1.0
    cmd = [
        "EVAL",
        _LUA_SLIDING_WINDOW,
        1,
        redis_key,
        str(now_ms),
        str(window_ms),
        str(int(limit)),
        member,
    ]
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
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            status = getattr(resp, "status", 200)
            if not (200 <= status < 300):
                _LOG.warning("Upstash rate limit HTTP %s", status)
                return None
            raw = resp.read().decode("utf-8")
            body = json.loads(raw) if raw else {}
            if not isinstance(body, dict) or body.get("error"):
                _LOG.warning("Upstash rate limit protocol error: %s", body.get("error") if isinstance(body, dict) else "invalid")
                return None
            result = body.get("result")
            if not isinstance(result, list) or len(result) < 3:
                return None
            allowed = int(result[0]) == 1
            count = int(result[1])
            oldest_ms = float(result[2])
            reset_at = math.ceil((oldest_ms + window_ms) / 1000.0)
            if not allowed:
                retry_after = max(1, math.ceil((oldest_ms + window_ms - now_ms) / 1000.0))
                return RateLimitDecision(
                    allowed=False,
                    limit=limit,
                    remaining=0,
                    reset_at=reset_at,
                    retry_after=retry_after,
                    backend="redis",
                )
            return RateLimitDecision(
                allowed=True,
                limit=limit,
                remaining=max(0, limit - count),
                reset_at=reset_at,
                retry_after=0,
                backend="redis",
            )
    except Exception as exc:
        _LOG.warning("Upstash rate limit error: %s", exc)
        return None


def _fail_closed_decision(limit: int, window_seconds: int, ts: float) -> RateLimitDecision:
    return RateLimitDecision(
        allowed=False,
        limit=limit,
        remaining=0,
        reset_at=math.ceil(ts + window_seconds),
        retry_after=5,
        backend="fail_closed",
    )


def check_rate_limit(
    key: str,
    limit: int,
    window_seconds: int = _DEFAULT_WINDOW_SECONDS,
    now: Optional[float] = None,
    *,
    fail_closed: bool = False,
) -> RateLimitDecision:
    """Checks and records one request against the sliding-window rate limiter."""
    ts = time.time() if now is None else float(now)
    norm_key = _normalize_rate_limit_key(key)
    creds = _get_upstash_redis_creds()
    require_distributed = _is_distributed_rate_limit_required(fail_closed, has_creds=creds is not None)
    if creds is not None:
        redis_decision = _consume_upstash_redis(creds, norm_key, limit, window_seconds, ts)
        if redis_decision is not None:
            return redis_decision
        if require_distributed:
            return _fail_closed_decision(limit, window_seconds, ts)
    elif require_distributed:
        return _fail_closed_decision(limit, window_seconds, ts)
    return _MEMORY_STORE.consume(norm_key, limit, window_seconds, now=ts)


async def check_rate_limit_async(
    key: str,
    limit: int,
    window_seconds: int = _DEFAULT_WINDOW_SECONDS,
    now: Optional[float] = None,
    *,
    fail_closed: bool = False,
) -> RateLimitDecision:
    """Async sliding-window rate limit check offloading blocking Upstash Redis I/O off the event loop."""
    ts = time.time() if now is None else float(now)
    norm_key = _normalize_rate_limit_key(key)
    creds = _get_upstash_redis_creds()
    require_distributed = _is_distributed_rate_limit_required(fail_closed, has_creds=creds is not None)
    if creds is not None:
        redis_decision = await anyio.to_thread.run_sync(
            _consume_upstash_redis, creds, norm_key, limit, window_seconds, ts
        )
        if redis_decision is not None:
            return redis_decision
        if require_distributed:
            return _fail_closed_decision(limit, window_seconds, ts)
    elif require_distributed:
        return _fail_closed_decision(limit, window_seconds, ts)
    return _MEMORY_STORE.consume(norm_key, limit, window_seconds, now=ts)


def normalize_rate_limit_path(path: str) -> str:
    clean = "/" + (path or "/").strip().strip("/")
    if clean.startswith("/api/py/"):
        return "/" + clean[len("/api/py/"):]
    if clean == "/api/py":
        return "/"
    if clean.startswith("/api/"):
        return "/" + clean[len("/api/"):]
    if clean == "/api":
        return "/"
    return clean


def resolve_rate_limit_policy(path: str) -> RateLimitPolicy:
    norm = normalize_rate_limit_path(path)
    window = _env_int("ARTHAX_RATE_LIMIT_WINDOW_SECONDS", _DEFAULT_WINDOW_SECONDS)
    prod_fail_closed = (
        (is_production_env() and not _is_test_runtime_isolated())
        or os.getenv("ARTHAX_RATE_LIMIT_REQUIRE_DISTRIBUTED") == "1"
    )

    if norm == "/statements/gmail/sync":
        return RateLimitPolicy(
            bucket="gmail_sync",
            limit=_env_int("ARTHAX_RATE_LIMIT_GMAIL_SYNC_MAX", 10),
            window_seconds=window,
            fail_closed_when_redis_unavailable=True,
        )
    if norm == "/statements/parse":
        return RateLimitPolicy(
            bucket="statements_parse",
            limit=_env_int("ARTHAX_RATE_LIMIT_STATEMENTS_PARSE_MAX", 15),
            window_seconds=window,
            fail_closed_when_redis_unavailable=True,
        )
    if norm == "/investments/parse-statement":
        return RateLimitPolicy(
            bucket="investments_parse",
            limit=_env_int("ARTHAX_RATE_LIMIT_INVESTMENTS_PARSE_MAX", 15),
            window_seconds=window,
            fail_closed_when_redis_unavailable=True,
        )
    if norm == "/calculations/goals":
        return RateLimitPolicy(
            bucket="calculations_goals",
            limit=_env_int("ARTHAX_RATE_LIMIT_GOALS_MAX", 30),
            window_seconds=window,
            fail_closed_when_redis_unavailable=prod_fail_closed,
        )
    if norm in (
        "/calculations/fno",
        "/calculations/portfolio",
        "/calculations/portfolio-risk",
        "/calculations/reconciliation",
        "/calculations/debt",
        "/calculations/tax",
        "/calculations/tax/regimes",
        "/calculations/wealth-forecast",
        "/calculations/scenario-simulate",
        "/analytics/tax",
        "/analytics/anomalies",
        "/analytics/recurring-predict",
        "/forecast/runway",
        "/categorize",
        "/transactions/classify",
    ):
        return RateLimitPolicy(
            bucket="calculations_heavy",
            limit=_env_int("ARTHAX_RATE_LIMIT_HEAVY_CALC_MAX", 60),
            window_seconds=window,
            fail_closed_when_redis_unavailable=prod_fail_closed,
        )
    if norm in ("/health", "/calculations/health"):
        return RateLimitPolicy(
            bucket="health",
            limit=_env_int("ARTHAX_RATE_LIMIT_HEALTH_MAX", 300),
            window_seconds=window,
            fail_closed_when_redis_unavailable=False,
        )
    return RateLimitPolicy(
        bucket="calculations_standard",
        limit=_env_int("ARTHAX_RATE_LIMIT_STANDARD_CALC_MAX", 120),
        window_seconds=window,
        fail_closed_when_redis_unavailable=prod_fail_closed,
    )


_INTERNAL_PROXY_NETS = (
    ipaddress.ip_network("10.0.0.0/8"),
    ipaddress.ip_network("172.16.0.0/12"),
    ipaddress.ip_network("192.168.0.0/16"),
    ipaddress.ip_network("100.64.0.0/10"),
    ipaddress.ip_network("127.0.0.0/8"),
    ipaddress.ip_network("169.254.0.0/16"),
    ipaddress.ip_network("::1/128"),
    ipaddress.ip_network("fc00::/7"),
    ipaddress.ip_network("fe80::/10"),
)


def _parse_valid_ip(raw: Optional[str]) -> Optional[str]:
    if not raw or not isinstance(raw, str):
        return None
    candidate = raw.strip()
    if not candidate or len(candidate) > 64:
        return None
    if candidate.startswith("[") and "]" in candidate:
        candidate = candidate[1 : candidate.index("]")]
    elif candidate.count(":") == 1 and "." in candidate:
        candidate = candidate.split(":", 1)[0]
    try:
        return str(ipaddress.ip_address(candidate))
    except ValueError:
        return None


def _is_internal_proxy_ip(candidate: str) -> bool:
    try:
        ip_obj = ipaddress.ip_address(candidate)
        return any(ip_obj in net for net in _INTERNAL_PROXY_NETS)
    except ValueError:
        return True


def extract_client_ip(request: Request) -> str:
    if os.getenv("VERCEL"):
        v_xff = (request.headers.get("x-vercel-forwarded-for") or "").strip()
        if v_xff:
            for hop in reversed([p.strip() for p in v_xff.split(",") if p.strip()]):
                parsed = _parse_valid_ip(hop)
                if parsed and not _is_internal_proxy_ip(parsed):
                    return parsed
            for hop in [p.strip() for p in v_xff.split(",") if p.strip()]:
                parsed = _parse_valid_ip(hop)
                if parsed:
                    return parsed
        if request.client and request.client.host:
            parsed_client = _parse_valid_ip(str(request.client.host))
            if parsed_client:
                return parsed_client
        return "unknown"

    if (
        os.getenv("RENDER")
        or os.getenv("RENDER_SERVICE_ID")
        or os.getenv("TRUST_PROXY_HEADERS") == "1"
    ):
        xff = (request.headers.get("x-forwarded-for") or "").strip()
        if xff:
            parts = [p.strip() for p in xff.split(",") if p.strip()]
            # Walk right-to-left skipping internal proxy hops so spoofed leftmost XFF entries cannot bypass limits
            for hop in reversed(parts):
                parsed = _parse_valid_ip(hop)
                if parsed and not _is_internal_proxy_ip(parsed):
                    return parsed
        real_ip = _parse_valid_ip(request.headers.get("x-real-ip"))
        if real_ip and not _is_internal_proxy_ip(real_ip):
            return real_ip

    if request.client and request.client.host:
        parsed_client = _parse_valid_ip(str(request.client.host))
        if parsed_client:
            return parsed_client
    return "unknown"


def _rate_limit_headers(decision: RateLimitDecision, include_retry: bool = False) -> Dict[str, str]:
    headers = {
        "X-RateLimit-Limit": str(decision.limit),
        "X-RateLimit-Remaining": str(decision.remaining),
        "X-RateLimit-Reset": str(decision.reset_at),
    }
    if include_retry:
        headers["Retry-After"] = str(max(1, decision.retry_after))
    return headers


def enforce_request_rate_limit(
    request: Request,
    response: Optional[Response] = None,
    auth: Optional[Dict[str, Any]] = None,
) -> None:
    """
    Applies per-user and per-IP sliding-window limits to the incoming FastAPI request.
    Raises HTTPException(429) with Retry-After and X-RateLimit-* headers when exceeded.
    """
    if not is_rate_limiting_enabled():
        return
    if getattr(request.state, "_rate_limit_checked", False):
        return
    request.state._rate_limit_checked = True

    policy = resolve_rate_limit_policy(request.url.path)
    client_ip = extract_client_ip(request)
    decisions = []

    user_id = str((auth or {}).get("user_id") or "").strip()
    auth_method = str((auth or {}).get("auth_method") or "")
    has_delegated_user = bool(auth_method == "internal_service" and (auth or {}).get("delegated_user_id"))

    if user_id:
        user_decision = check_rate_limit(
            f"user:{policy.bucket}:{user_id}",
            limit=policy.limit,
            window_seconds=policy.window_seconds,
            fail_closed=policy.fail_closed_when_redis_unavailable,
        )
        decisions.append(user_decision)
        if not user_decision.allowed:
            if user_decision.backend == "fail_closed":
                raise HTTPException(
                    status_code=503,
                    detail="Distributed rate limiter temporarily unavailable for sensitive endpoint.",
                    headers={"Retry-After": str(max(1, user_decision.retry_after))},
                )
            raise HTTPException(
                status_code=429,
                detail="Rate limit exceeded. Please retry after a short cooldown.",
                headers=_rate_limit_headers(user_decision, include_retry=True),
            )

    # For trusted internal_service proxies acting on behalf of distinct users, apply a higher
    # shared-proxy IP ceiling so separate tenants do not throttle one another on the proxy IP.
    ip_limit = policy.limit * 10 if has_delegated_user else policy.limit
    ip_decision = check_rate_limit(
        f"ip:{policy.bucket}:{client_ip}",
        limit=ip_limit,
        window_seconds=policy.window_seconds,
        fail_closed=policy.fail_closed_when_redis_unavailable,
    )
    decisions.append(ip_decision)
    if not ip_decision.allowed:
        if ip_decision.backend == "fail_closed":
            raise HTTPException(
                status_code=503,
                detail="Distributed rate limiter temporarily unavailable for sensitive endpoint.",
                headers={"Retry-After": str(max(1, ip_decision.retry_after))},
            )
        raise HTTPException(
            status_code=429,
            detail="Rate limit exceeded for client IP. Please retry after a short cooldown.",
            headers=_rate_limit_headers(ip_decision, include_retry=True),
        )

    if response is not None and decisions:
        # Expose the tightest remaining budget across user/IP buckets
        tightest = min(decisions, key=lambda d: d.remaining)
        for k, v in _rate_limit_headers(tightest, include_retry=False).items():
            response.headers[k] = v


async def enforce_request_rate_limit_async(
    request: Request,
    response: Optional[Response] = None,
    auth: Optional[Dict[str, Any]] = None,
) -> None:
    """
    Async version of `enforce_request_rate_limit` running user and IP Redis checks
    concurrently without blocking the FastAPI event loop.
    """
    if not is_rate_limiting_enabled():
        return
    if getattr(request.state, "_rate_limit_checked", False):
        return
    request.state._rate_limit_checked = True

    policy = resolve_rate_limit_policy(request.url.path)
    client_ip = extract_client_ip(request)

    user_id = str((auth or {}).get("user_id") or "").strip()
    auth_method = str((auth or {}).get("auth_method") or "")
    has_delegated_user = bool(auth_method == "internal_service" and (auth or {}).get("delegated_user_id"))
    ip_limit = policy.limit * 10 if has_delegated_user else policy.limit

    tasks = []
    if user_id:
        tasks.append(
            check_rate_limit_async(
                f"user:{policy.bucket}:{user_id}",
                limit=policy.limit,
                window_seconds=policy.window_seconds,
                fail_closed=policy.fail_closed_when_redis_unavailable,
            )
        )
    tasks.append(
        check_rate_limit_async(
            f"ip:{policy.bucket}:{client_ip}",
            limit=ip_limit,
            window_seconds=policy.window_seconds,
            fail_closed=policy.fail_closed_when_redis_unavailable,
        )
    )

    decisions = list(await asyncio.gather(*tasks))
    if user_id:
        user_decision = decisions[0]
        if not user_decision.allowed:
            if user_decision.backend == "fail_closed":
                raise HTTPException(
                    status_code=503,
                    detail="Distributed rate limiter temporarily unavailable for sensitive endpoint.",
                    headers={"Retry-After": str(max(1, user_decision.retry_after))},
                )
            raise HTTPException(
                status_code=429,
                detail="Rate limit exceeded. Please retry after a short cooldown.",
                headers=_rate_limit_headers(user_decision, include_retry=True),
            )
        ip_decision = decisions[1]
    else:
        ip_decision = decisions[0]

    if not ip_decision.allowed:
        if ip_decision.backend == "fail_closed":
            raise HTTPException(
                status_code=503,
                detail="Distributed rate limiter temporarily unavailable for sensitive endpoint.",
                headers={"Retry-After": str(max(1, ip_decision.retry_after))},
            )
        raise HTTPException(
            status_code=429,
            detail="Rate limit exceeded for client IP. Please retry after a short cooldown.",
            headers=_rate_limit_headers(ip_decision, include_retry=True),
        )

    if response is not None and decisions:
        tightest = min(decisions, key=lambda d: d.remaining)
        for k, v in _rate_limit_headers(tightest, include_retry=False).items():
            response.headers[k] = v


def _get_preauth_ip_bucket(request: Request) -> Optional[Tuple[str, int, int]]:
    if not is_rate_limiting_enabled():
        return None
    norm = normalize_rate_limit_path(request.url.path)
    if norm in ("/health", "/calculations/health"):
        return None
    window = _env_int("ARTHAX_RATE_LIMIT_WINDOW_SECONDS", _DEFAULT_WINDOW_SECONDS)
    global_ip_max = _env_int("ARTHAX_RATE_LIMIT_GLOBAL_IP_MAX", 300)
    client_ip = extract_client_ip(request)
    return f"ip:global:{client_ip}", global_ip_max, window


async def check_preauth_ip_rate_limit_async(request: Request) -> Optional[RateLimitDecision]:
    """
    Async per-IP pre-auth guard for HTTP middleware so blocking Redis REST calls never stall the event loop.
    Returns a blocked RateLimitDecision if rejected, or None when allowed.
    """
    bucket = _get_preauth_ip_bucket(request)
    if bucket is None:
        return None
    key, limit, window = bucket
    decision = await check_rate_limit_async(
        key,
        limit=limit,
        window_seconds=window,
        fail_closed=_is_distributed_rate_limit_required(False),
    )
    return decision if not decision.allowed else None


async def rate_limit_dependency(
    request: Request,
    response: Response,
    auth: dict = Depends(verify_auth_dependency),
) -> None:
    """FastAPI dependency enforcing authenticated per-user + per-IP sliding-window limits."""
    await enforce_request_rate_limit_async(request, response=response, auth=auth)


async def rate_limit_ip_dependency(
    request: Request,
    response: Response,
) -> None:
    """FastAPI dependency enforcing per-IP sliding-window limits for unauthenticated endpoints."""
    await enforce_request_rate_limit_async(request, response=response, auth=None)


async def rate_limit_health_memory_dependency(
    request: Request,
    response: Response,
) -> None:
    """In-memory per-IP rate limiter for health checks so Render/keepalive probes never burn Upstash quota."""
    if not is_rate_limiting_enabled():
        return
    if getattr(request.state, "_rate_limit_checked", False):
        return
    request.state._rate_limit_checked = True

    policy = resolve_rate_limit_policy(request.url.path)
    client_ip = extract_client_ip(request)
    decision = _MEMORY_STORE.consume(
        f"ip:{policy.bucket}:{client_ip}",
        limit=policy.limit,
        window_seconds=policy.window_seconds,
    )
    if not decision.allowed:
        raise HTTPException(
            status_code=429,
            detail="Rate limit exceeded for client IP. Please retry after a short cooldown.",
            headers=_rate_limit_headers(decision, include_retry=True),
        )
    if response is not None:
        for k, v in _rate_limit_headers(decision, include_retry=False).items():
            response.headers[k] = v
