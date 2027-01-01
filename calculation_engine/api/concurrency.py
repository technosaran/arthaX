"""
Bounded Concurrency, Backpressure & Execution Timeout Guard for ArthaX FastAPI.
Protects CPU/memory-intensive Python analytics and OCR routes from threadpool
exhaustion during concurrent traffic spikes without requiring paid infrastructure.
"""

from __future__ import annotations

import asyncio
import os
import threading
import weakref
from typing import Dict, Set, Tuple
from fastapi import Request
from fastapi.responses import JSONResponse

_HEALTH_BYPASS_PATHS: Set[str] = {
    "/health",
    "/api/health",
    "/api/py/health",
    "/calculations/health",
    "/api/calculations/health",
    "/api/py/calculations/health",
}

_LONG_RUNNING_PATHS: Set[str] = {
    "/api/py/statements/gmail/sync",
    "/api/py/statements/parse",
    "/api/py/investments/statements/parse",
}


def _env_int(name: str, default: int, minimum: int = 1, maximum: int = 256) -> int:
    raw = (os.getenv(name) or "").strip()
    if not raw:
        return default
    try:
        return max(minimum, min(maximum, int(raw)))
    except ValueError:
        return default


def _env_float(name: str, default: float, minimum: float = 0.0, maximum: float = 300.0) -> float:
    raw = (os.getenv(name) or "").strip()
    if not raw:
        return default
    try:
        val = float(raw)
        if val != val:  # NaN
            return default
        return max(minimum, min(maximum, val))
    except ValueError:
        return default


class ConcurrencyLimiter:
    """Per-event-loop bounded semaphore with overload backpressure and execution timeout."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._loop_semaphores: "weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, Tuple[int, asyncio.Semaphore]]" = (
            weakref.WeakKeyDictionary()
        )
        self._active_requests = 0
        self._rejected_overload_total = 0
        self._timed_out_total = 0

    @staticmethod
    def max_concurrent_requests() -> int:
        return _env_int("ARTHAX_PY_MAX_CONCURRENT_REQUESTS", 16, minimum=1, maximum=256)

    @staticmethod
    def queue_wait_seconds() -> float:
        return _env_float("ARTHAX_PY_QUEUE_WAIT_SECONDS", 0.25, minimum=0.0, maximum=30.0)

    @staticmethod
    def request_timeout_seconds() -> float:
        return _env_float("ARTHAX_PY_REQUEST_TIMEOUT_SECONDS", 45.0, minimum=0.05, maximum=300.0)

    @staticmethod
    def long_request_timeout_seconds() -> float:
        # Honor explicit ARTHAX_PY_REQUEST_TIMEOUT_SECONDS overrides (used in tests/ops);
        # otherwise allow up to 105s for multi-PDF statement parsing and Gmail sync batches.
        if (os.getenv("ARTHAX_PY_REQUEST_TIMEOUT_SECONDS") or "").strip():
            return _env_float("ARTHAX_PY_REQUEST_TIMEOUT_SECONDS", 45.0, minimum=0.05, maximum=300.0)
        return _env_float("ARTHAX_PY_LONG_REQUEST_TIMEOUT_SECONDS", 105.0, minimum=0.05, maximum=300.0)

    def _prune_closed_loops_locked(self) -> None:
        closed = [k for k in self._loop_semaphores if k.is_closed()]
        for k in closed:
            self._loop_semaphores.pop(k, None)

    def _get_semaphore(self) -> asyncio.Semaphore:
        loop = asyncio.get_running_loop()
        limit = self.max_concurrent_requests()
        with self._lock:
            self._prune_closed_loops_locked()
            existing = self._loop_semaphores.get(loop)
            if existing is not None and existing[0] == limit:
                return existing[1]
            sem = asyncio.Semaphore(limit)
            self._loop_semaphores[loop] = (limit, sem)
            return sem

    def reset(self) -> None:
        with self._lock:
            self._loop_semaphores.clear()
            self._active_requests = 0
            self._rejected_overload_total = 0
            self._timed_out_total = 0

    def snapshot(self) -> Dict[str, float | int]:
        with self._lock:
            self._prune_closed_loops_locked()
            return {
                "active_requests": self._active_requests,
                "max_concurrent_requests": self.max_concurrent_requests(),
                "queue_wait_seconds": self.queue_wait_seconds(),
                "request_timeout_seconds": self.request_timeout_seconds(),
                "rejected_overload_total": self._rejected_overload_total,
                "timed_out_total": self._timed_out_total,
            }

    async def handle_request(self, request: Request, call_next, req_id: str):
        path = (request.url.path or "/").rstrip("/") or "/"
        if request.method == "OPTIONS" or path in _HEALTH_BYPASS_PATHS:
            return await call_next(request)

        sem = self._get_semaphore()
        wait_timeout = self.queue_wait_seconds()
        exec_timeout = (
            self.long_request_timeout_seconds()
            if path in _LONG_RUNNING_PATHS
            else self.request_timeout_seconds()
        )

        try:
            if wait_timeout <= 0:
                if sem.locked():
                    raise asyncio.TimeoutError()
                await sem.acquire()
            else:
                await asyncio.wait_for(sem.acquire(), timeout=wait_timeout)
        except (asyncio.TimeoutError, TimeoutError):
            with self._lock:
                self._rejected_overload_total += 1
            return JSONResponse(
                status_code=503,
                content={
                    "detail": "Calculation engine is at capacity. Please retry shortly.",
                    "code": "ENGINE_OVERLOADED",
                    "requestId": req_id,
                },
                headers={
                    "X-Request-Id": req_id,
                    "Retry-After": "1",
                },
            )

        with self._lock:
            self._active_requests += 1
        try:
            return await asyncio.wait_for(call_next(request), timeout=exec_timeout)
        except (asyncio.TimeoutError, TimeoutError):
            with self._lock:
                self._timed_out_total += 1
            return JSONResponse(
                status_code=504,
                content={
                    "detail": "Calculation request exceeded execution timeout.",
                    "code": "ENGINE_TIMEOUT",
                    "requestId": req_id,
                },
                headers={
                    "X-Request-Id": req_id,
                    "Retry-After": "2",
                },
            )
        finally:
            with self._lock:
                self._active_requests = max(0, self._active_requests - 1)
            sem.release()


_CONCURRENCY_LIMITER = ConcurrencyLimiter()


def get_concurrency_snapshot() -> Dict[str, float | int]:
    """Returns current in-flight concurrency, capacity limits, and backpressure counters."""
    return _CONCURRENCY_LIMITER.snapshot()


def reset_concurrency_state_for_testing() -> None:
    """Resets semaphores and counters for deterministic unit tests."""
    _CONCURRENCY_LIMITER.reset()


async def execute_with_backpressure(request: Request, call_next, req_id: str):
    """Middleware helper enforcing bounded concurrency and per-request timeouts."""
    return await _CONCURRENCY_LIMITER.handle_request(request, call_next, req_id)
