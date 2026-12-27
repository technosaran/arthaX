"""
ArthaX Python Service Runner
Consolidated runner re-exporting the canonical FastAPI application from api.index
Ensures single source of truth across Vercel serverless and local/container environments.
"""

import os
import sys

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if BASE_DIR not in sys.path:
    sys.path.insert(0, BASE_DIR)

import uvicorn

# Explicitly mark local runner as development unless production, container, or pytest env vars are active
_in_container = (
    os.path.exists("/.dockerenv")
    or bool(os.getenv("RENDER") or os.getenv("RENDER_SERVICE_ID") or os.getenv("FLY_APP_NAME") or os.getenv("RAILWAY_ENVIRONMENT"))
)
if (
    not os.getenv("PYTEST_CURRENT_TEST")
    and "pytest" not in sys.modules
    and (os.getenv("NODE_ENV") or "").strip().lower() != "test"
    and (os.getenv("ARTHAX_ENV") or "").strip().lower() != "test"
    and not _in_container
    and not (os.getenv("NODE_ENV") == "production" or os.getenv("VERCEL_ENV") in ("production", "preview") or os.getenv("VERCEL"))
):
    os.environ.setdefault("ARTHAX_ENV", "development")

from api.index import app
from calculation_engine.api.auth import check_startup_env_alignment, is_production_env

check_startup_env_alignment()


def resolve_reload_enabled() -> bool:
    """Default PYTHON_SERVICE_RELOAD to '0' in production and '1' in local dev."""
    default_reload = "0" if is_production_env() else "1"
    return os.getenv("PYTHON_SERVICE_RELOAD", default_reload).strip() == "1"


def resolve_service_host() -> str:
    """Resolve bind host: honor PYTHON_SERVICE_HOST, bind 0.0.0.0 on Render/prod PORT, else 127.0.0.1."""
    explicit = (os.getenv("PYTHON_SERVICE_HOST") or "").strip()
    if explicit:
        return explicit
    is_render = bool(os.getenv("RENDER") or os.getenv("RENDER_SERVICE_ID"))
    if is_render or (is_production_env() and os.getenv("PORT")):
        return "0.0.0.0"
    return "127.0.0.1"


def resolve_service_port() -> int:
    """Resolve listen port: prefer PYTHON_SERVICE_PORT locally so parent PORT=3000 cannot hijack port 8000."""
    is_render = bool(os.getenv("RENDER") or os.getenv("RENDER_SERVICE_ID"))
    if is_render and os.getenv("PORT"):
        return int(os.getenv("PORT") or "8000")
    explicit = (os.getenv("PYTHON_SERVICE_PORT") or "").strip()
    if explicit:
        return int(explicit)
    if is_production_env() and os.getenv("PORT"):
        return int(os.getenv("PORT") or "8000")
    return 8000


def resolve_forwarded_allow_ips() -> str:
    explicit = (os.getenv("FORWARDED_ALLOW_IPS") or "").strip()
    if explicit:
        return explicit
    if is_production_env() or os.getenv("RENDER") or os.getenv("RENDER_SERVICE_ID"):
        return "127.0.0.1,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,100.64.0.0/10,::1/128,fc00::/7,fe80::/10"
    return "127.0.0.1,::1"


if __name__ == "__main__":
    host = resolve_service_host()
    port = resolve_service_port()
    reload_enabled = resolve_reload_enabled()
    uvicorn.run(
        "api.index:app",
        host=host,
        port=port,
        reload=reload_enabled,
        proxy_headers=True,
        forwarded_allow_ips=resolve_forwarded_allow_ips(),
        reload_dirs=[
            os.path.join(BASE_DIR, "api"),
            os.path.join(BASE_DIR, "calculation_engine"),
            os.path.join(BASE_DIR, "python_service"),
        ],
        app_dir=BASE_DIR,
    )
