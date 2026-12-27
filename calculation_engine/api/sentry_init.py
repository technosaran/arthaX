"""
ArthaX Privacy-Conscious Python Error Monitoring (Sentry SDK)
Initializes Sentry only when a DSN is configured, with send_default_pii=False and
strict recursive scrubbing for financial narrations, balances, PAN/account IDs,
raw statement bytes, and authentication tokens.
"""

import os
import re
import sys
from typing import Any, Dict, Optional

try:
    import sentry_sdk
    from sentry_sdk.integrations.fastapi import FastApiIntegration
    from sentry_sdk.integrations.starlette import StarletteIntegration

    SENTRY_SDK_AVAILABLE = True
except ImportError:
    sentry_sdk = None  # type: ignore[assignment]
    FastApiIntegration = None  # type: ignore[assignment]
    StarletteIntegration = None  # type: ignore[assignment]
    SENTRY_SDK_AVAILABLE = False

_SENSITIVE_KEY_FRAGMENTS = (
    "password",
    "passphrase",
    "passwd",
    "secret",
    "token",
    "authorization",
    "cookie",
    "api_key",
    "apikey",
    "content_base64",
    "original_bytes",
    "narration",
    "raw_line",
    "raw_tokens",
    "raw_text",
    "transactions",
    "statement",
    "opening_balance",
    "closing_balance",
    "account_number",
    "ifsc",
    "pan",
    "aadhaar",
    "email",
    "phone",
)

_PAN_RE = re.compile(r"\b[A-Z]{5}[0-9]{4}[A-Z]\b")
_JWT_RE = re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b")
_BEARER_RE = re.compile(r"(?i)\bBearer\s+[A-Za-z0-9._\-]{10,}")

_SENTRY_INITIALIZED = False


def _scrub_string(val: str) -> str:
    cleaned = _BEARER_RE.sub("Bearer [REDACTED]", val)
    cleaned = _JWT_RE.sub("[REDACTED_JWT]", cleaned)
    cleaned = _PAN_RE.sub("[REDACTED_PAN]", cleaned)
    return cleaned


def _scrub_value(value: Any, depth: int = 0) -> Any:
    if depth > 6:
        return "[REDACTED_DEPTH]"
    if isinstance(value, str):
        return _scrub_string(value)
    if isinstance(value, list):
        return [_scrub_value(item, depth + 1) for item in value[:50]]
    if isinstance(value, dict):
        sanitized: Dict[Any, Any] = {}
        for k, v in value.items():
            key_low = str(k).lower()
            if any(frag in key_low for frag in _SENSITIVE_KEY_FRAGMENTS):
                sanitized[k] = "[REDACTED]"
            else:
                sanitized[k] = _scrub_value(v, depth + 1)
        return sanitized
    return value


def scrub_sentry_event(event: Dict[str, Any], _hint: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """Removes financial payloads, PII, PAN numbers, and secrets before telemetry leaves the host."""
    if not isinstance(event, dict):
        return event

    event.pop("user", None)

    req = event.get("request")
    if isinstance(req, dict):
        if "headers" in req and isinstance(req["headers"], dict):
            redacted_headers = {
                "authorization",
                "cookie",
                "x-service-delegation-token",
                "x-api-key",
                "x-internal-service-key",
                "x-admin-key",
                "x-cron-secret",
                "x-vercel-protection-bypass",
            }
            req["headers"] = {
                k: ("[REDACTED]" if str(k).lower() in redacted_headers else _scrub_value(v))
                for k, v in req["headers"].items()
            }
        if "data" in req:
            req["data"] = "[REDACTED_BODY]"
        if "cookies" in req:
            req["cookies"] = "[REDACTED]"

    for section in ("extra", "contexts", "tags"):
        if section in event:
            event[section] = _scrub_value(event[section])

    if "breadcrumbs" in event:
        b = event["breadcrumbs"]
        if isinstance(b, dict) and isinstance(b.get("values"), list):
            b["values"] = [_scrub_value(item) for item in b["values"]]
        elif isinstance(b, list):
            event["breadcrumbs"] = [_scrub_value(item) for item in b]

    if "exception" in event and isinstance(event["exception"], dict):
        vals = event["exception"].get("values")
        if isinstance(vals, list):
            for ex in vals:
                if isinstance(ex, dict) and isinstance(ex.get("value"), str):
                    ex["value"] = _scrub_string(ex["value"])

    return event


def init_python_sentry(is_production: bool = False) -> bool:
    """Initializes privacy-scrubbed Sentry instrumentation if DSN & sentry-sdk are available."""
    global _SENTRY_INITIALIZED
    if _SENTRY_INITIALIZED:
        return True

    if os.getenv("PYTEST_CURRENT_TEST") or "pytest" in sys.modules:
        return False

    dsn = (os.getenv("SENTRY_DSN") or os.getenv("PYTHON_SENTRY_DSN") or "").strip()
    if not dsn or not SENTRY_SDK_AVAILABLE or sentry_sdk is None:
        return False

    try:
        traces_rate = float(os.getenv("SENTRY_TRACES_SAMPLE_RATE", "0.05" if is_production else "0.0"))
    except ValueError:
        traces_rate = 0.05

    integrations = []
    if FastApiIntegration is not None:
        integrations.append(FastApiIntegration())
    if StarletteIntegration is not None:
        integrations.append(StarletteIntegration())

    init_kwargs: Dict[str, Any] = {
        "dsn": dsn,
        "environment": os.getenv("VERCEL_ENV") or os.getenv("ARTHAX_ENV") or ("production" if is_production else "development"),
        "release": os.getenv("VERCEL_GIT_COMMIT_SHA") or "local",
        "traces_sample_rate": max(0.0, min(traces_rate, 0.2)),
        "before_send": scrub_sentry_event,
        "integrations": integrations,
    }
    consts_mod = getattr(sentry_sdk, "consts", None)
    default_opts = getattr(consts_mod, "DEFAULT_OPTIONS", {}) if consts_mod is not None else {}
    if "max_request_body_size" in default_opts:
        init_kwargs["max_request_body_size"] = "never"
    if "send_default_pii" in default_opts:
        init_kwargs["send_default_pii"] = False

    sentry_sdk.init(**init_kwargs)
    _SENTRY_INITIALIZED = True
    return True
