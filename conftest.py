"""
Root pytest configuration enforcing test environment isolation BEFORE test collection.

Pytest imports test modules before setting PYTEST_CURRENT_TEST, which previously
allowed `api.index` to load `.env.local` during collection. Setting
ARTHAX_DISABLE_DOTENV=1 and ARTHAX_ENV=test here keeps tests strictly isolated
from developer `.env.local` and production Supabase credentials.
"""

import os


def pytest_configure(config):
    os.environ.setdefault("ARTHAX_DISABLE_DOTENV", "1")
    os.environ.setdefault("NODE_ENV", "test")
    os.environ.setdefault("ARTHAX_ENV", "test")

    from calculation_engine.api.env_isolation import (
        PRODUCTION_SUPABASE_PROJECT_REF,
        extract_supabase_project_ref,
    )

    for var_name in ("NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_URL", "STAGING_SUPABASE_URL"):
        ref = extract_supabase_project_ref(os.environ.get(var_name))
        if ref == PRODUCTION_SUPABASE_PROJECT_REF:
            raise RuntimeError(
                f"[Pytest Isolation] Refusing to run tests with {var_name} pointing to production ({PRODUCTION_SUPABASE_PROJECT_REF})."
            )
