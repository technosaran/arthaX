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

# Explicitly mark local runner as development unless production env vars are set
if not (os.getenv("NODE_ENV") == "production" or os.getenv("VERCEL_ENV") in ("production", "preview") or os.getenv("VERCEL")):
    os.environ.setdefault("ARTHAX_ENV", "development")

from api.index import app

if __name__ == "__main__":
    host = os.getenv("PYTHON_SERVICE_HOST", "127.0.0.1")
    port = int(os.getenv("PYTHON_SERVICE_PORT", "8000"))
    reload_enabled = os.getenv("PYTHON_SERVICE_RELOAD", "1") == "1"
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
