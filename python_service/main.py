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

# Explicitly mark local runner as development unless production env vars or pytest are active
if (
    not os.getenv("PYTEST_CURRENT_TEST")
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


if __name__ == "__main__":
    is_render = bool(os.getenv("RENDER") or os.getenv("RENDER_SERVICE_ID"))
    default_host = "0.0.0.0" if (is_render or os.getenv("PORT")) else "127.0.0.1"
    host = os.getenv("PYTHON_SERVICE_HOST", default_host)
    port = int(os.getenv("PORT") or os.getenv("PYTHON_SERVICE_PORT") or "8000")
    reload_enabled = resolve_reload_enabled()
    uvicorn.run(
        "api.index:app",
        host=host,
        port=port,
        reload=reload_enabled,
        reload_dirs=[
            os.path.join(BASE_DIR, "api"),
            os.path.join(BASE_DIR, "calculation_engine"),
            os.path.join(BASE_DIR, "python_service"),
        ],
        app_dir=BASE_DIR,
    )
