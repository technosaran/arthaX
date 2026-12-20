import base64
import json
import pytest

from calculation_engine.api.auth import check_startup_env_alignment
from calculation_engine.api.env_isolation import (
    PRODUCTION_SUPABASE_PROJECT_REF,
    PRODUCTION_SUPABASE_URL,
    STAGING_SUPABASE_PROJECT_REF,
    STAGING_SUPABASE_URL,
    resolve_arthax_env,
    validate_python_environment,
)
from calculation_engine.audit import calculation_logger


def _make_jwt(payload: dict) -> str:
    h = base64.urlsafe_b64encode(json.dumps({"alg": "HS256"}).encode()).decode().rstrip("=")
    b = base64.urlsafe_b64encode(json.dumps(payload).encode()).decode().rstrip("=")
    return f"{h}.{b}.sig"


STAGING_ANON_JWT = _make_jwt({"role": "anon", "ref": STAGING_SUPABASE_PROJECT_REF})
STAGING_SERVICE_JWT = _make_jwt({"role": "service_role", "ref": STAGING_SUPABASE_PROJECT_REF})
PROD_ANON_JWT = _make_jwt({"role": "anon", "ref": PRODUCTION_SUPABASE_PROJECT_REF})
PROD_SERVICE_JWT = _make_jwt({"role": "service_role", "ref": PRODUCTION_SUPABASE_PROJECT_REF})


def test_python_dev_allows_staging_and_rejects_production_url():
    res = validate_python_environment({
        "NODE_ENV": "development",
        "ARTHAX_ENV": "development",
        "NEXT_PUBLIC_SUPABASE_URL": STAGING_SUPABASE_URL,
        "NEXT_PUBLIC_SUPABASE_ANON_KEY": STAGING_ANON_JWT,
        "SUPABASE_SERVICE_ROLE_KEY": STAGING_SERVICE_JWT,
    })
    assert res.arthax_env == "development"
    assert res.project_ref == STAGING_SUPABASE_PROJECT_REF

    with pytest.raises(ValueError, match="strictly forbidden in development mode"):
        validate_python_environment({
            "NODE_ENV": "development",
            "ARTHAX_ENV": "development",
            "NEXT_PUBLIC_SUPABASE_URL": PRODUCTION_SUPABASE_URL,
            "NEXT_PUBLIC_SUPABASE_ANON_KEY": PROD_ANON_JWT,
        })


def test_python_test_mode_rejects_real_production_ref_and_isolates_audit_db(monkeypatch):
    with pytest.raises(ValueError, match="strictly forbidden in test mode"):
        validate_python_environment({
            "NODE_ENV": "test",
            "ARTHAX_ENV": "test",
            "NEXT_PUBLIC_SUPABASE_URL": PRODUCTION_SUPABASE_URL,
        })

    monkeypatch.setenv("ARTHAX_ENV", "test")
    monkeypatch.setenv("NEXT_PUBLIC_SUPABASE_URL", STAGING_SUPABASE_URL)
    monkeypatch.setenv("SUPABASE_SERVICE_ROLE_KEY", STAGING_SERVICE_JWT)
    monkeypatch.delenv("ARTHAX_AUDIT_TEST_DB_ENABLED", raising=False)
    assert calculation_logger._get_supabase_audit_creds() is None


def test_python_rejects_invalid_and_conflicting_env_identifiers():
    with pytest.raises(ValueError, match="Invalid ARTHAX_ENV"):
        resolve_arthax_env({"ARTHAX_ENV": "prod-unknown"})

    with pytest.raises(ValueError, match="conflicts with NEXT_PUBLIC_ARTHAX_ENV"):
        resolve_arthax_env({"ARTHAX_ENV": "development", "NEXT_PUBLIC_ARTHAX_ENV": "production"})

    with pytest.raises(ValueError, match="VERCEL_ENV=production conflicts"):
        resolve_arthax_env({"VERCEL_ENV": "production", "ARTHAX_ENV": "staging"})


def test_python_rejects_credential_mismatch_and_service_role_in_public_key():
    with pytest.raises(ValueError, match="service_role / sb_secret"):
        validate_python_environment({
            "ARTHAX_ENV": "development",
            "NEXT_PUBLIC_SUPABASE_URL": STAGING_SUPABASE_URL,
            "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY": STAGING_SERVICE_JWT,
        })

    with pytest.raises(ValueError, match="STAGING_SUPABASE_URL must never point to production"):
        validate_python_environment({
            "ARTHAX_ENV": "staging",
            "NEXT_PUBLIC_SUPABASE_URL": STAGING_SUPABASE_URL,
            "STAGING_SUPABASE_URL": PRODUCTION_SUPABASE_URL,
        })

    with pytest.raises(ValueError, match="Staging Supabase project .* must not be used in production"):
        validate_python_environment({
            "ARTHAX_ENV": "production",
            "NODE_ENV": "production",
            "NEXT_PUBLIC_SUPABASE_URL": STAGING_SUPABASE_URL,
        })

    with pytest.raises(ValueError, match="does not match production"):
        validate_python_environment({
            "ARTHAX_ENV": "production",
            "NODE_ENV": "production",
            "NEXT_PUBLIC_SUPABASE_URL": PRODUCTION_SUPABASE_URL,
            "SUPABASE_SERVICE_ROLE_KEY": STAGING_SERVICE_JWT,
        })


def test_python_startup_alignment_rejects_production_in_dev(monkeypatch):
    monkeypatch.setenv("ARTHAX_ENV", "development")
    monkeypatch.setenv("NODE_ENV", "development")
    monkeypatch.setenv("NEXT_PUBLIC_SUPABASE_URL", PRODUCTION_SUPABASE_URL)
    with pytest.raises(ValueError, match="strictly forbidden in development mode"):
        check_startup_env_alignment()
