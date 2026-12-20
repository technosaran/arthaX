"""
Centralized Python Environment & Supabase Project-Ref Isolation Guard.

Mirrors `src/utils/envIsolation.ts` so FastAPI (`api/index.py`, `python_service/main.py`),
calculation audit logging, and distributed rate limiting reject production credentials
in development/test/staging, validate project references, and prevent server secret exposure.
"""

from __future__ import annotations

import base64
from dataclasses import dataclass
import json
import os
from typing import Mapping, Optional
from urllib.parse import urlparse


PRODUCTION_SUPABASE_PROJECT_REF = "fvpfzbuoizzjwgekuhot"
STAGING_SUPABASE_PROJECT_REF = "vpqsjvnfiilxxqpnfbqb"

PRODUCTION_SUPABASE_URL = f"https://{PRODUCTION_SUPABASE_PROJECT_REF}.supabase.co"
STAGING_SUPABASE_URL = f"https://{STAGING_SUPABASE_PROJECT_REF}.supabase.co"

PRODUCTION_APP_HOSTS = frozenset({"arthax.vercel.app", "arthax.technosaran.me"})
TEST_PLACEHOLDER_HOSTS = frozenset({
    "example.supabase.co",
    "dummy-supabase-project.supabase.co",
    "test.supabase.co",
})
VALID_ARTHAX_ENVS = frozenset({"development", "test", "staging", "production"})


@dataclass(frozen=True)
class SupabaseKeyClaims:
    kind: str  # empty | jwt | sb_publishable | sb_secret | opaque
    role: Optional[str] = None
    ref: Optional[str] = None


@dataclass(frozen=True)
class PythonEnvValidationResult:
    arthax_env: str
    supabase_url: str
    project_ref: Optional[str]
    is_test_runtime: bool


def _norm(val: Optional[str]) -> str:
    return val.strip() if isinstance(val, str) else ""


def _is_localhost(hostname: str) -> bool:
    return hostname.lower() in {"localhost", "127.0.0.1", "::1", "[::1]"}


def _is_placeholder_host(hostname: str) -> bool:
    h = hostname.lower()
    return h in TEST_PLACEHOLDER_HOSTS or h.startswith(("dummy-", "test-"))


def extract_supabase_project_ref(raw_url: Optional[str]) -> Optional[str]:
    clean = _norm(raw_url)
    if not clean:
        return None
    try:
        parsed = urlparse(clean)
        host = (parsed.hostname or "").lower()
        if host.endswith(".supabase.co"):
            ref = host[: -len(".supabase.co")]
            return ref or None
    except Exception:
        return None
    return None


def inspect_supabase_key_claims(raw_key: Optional[str]) -> SupabaseKeyClaims:
    key = _norm(raw_key)
    if not key:
        return SupabaseKeyClaims(kind="empty")
    if key.startswith("sb_secret_"):
        return SupabaseKeyClaims(kind="sb_secret", role="service_role")
    if key.startswith("sb_publishable_"):
        return SupabaseKeyClaims(kind="sb_publishable", role="anon")
    parts = key.split(".")
    if len(parts) == 3 and parts[0] and parts[1]:
        try:
            padded = parts[1] + "=" * ((4 - len(parts[1]) % 4) % 4)
            decoded = base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8")
            claims = json.loads(decoded)
            if isinstance(claims, dict):
                role = claims.get("role")
                ref = claims.get("ref")
                return SupabaseKeyClaims(
                    kind="jwt",
                    role=role.strip().lower() if isinstance(role, str) else None,
                    ref=ref.strip().lower() if isinstance(ref, str) else None,
                )
        except Exception:
            return SupabaseKeyClaims(kind="opaque")
    return SupabaseKeyClaims(kind="opaque")


def _parse_url(raw_url: str, label: str):
    try:
        parsed = urlparse(raw_url)
    except Exception as exc:
        raise ValueError(f"[Env Isolation] {label} is not a valid URL.") from exc
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError(f"[Env Isolation] {label} must be a valid http or https URL.")
    return parsed


def resolve_arthax_env(env: Optional[Mapping[str, str]] = None) -> str:
    source = os.environ if env is None else env
    explicit_server = _norm(source.get("ARTHAX_ENV")).lower()
    explicit_public = _norm(source.get("NEXT_PUBLIC_ARTHAX_ENV")).lower()
    node_env = _norm(source.get("NODE_ENV")).lower()
    vercel_env = _norm(source.get("VERCEL_ENV")).lower()
    is_pytest = bool(_norm(source.get("PYTEST_CURRENT_TEST")))

    if explicit_server and explicit_server not in VALID_ARTHAX_ENVS:
        raise ValueError(
            f"[Env Isolation] Invalid ARTHAX_ENV='{explicit_server}'. Expected one of: development, test, staging, production."
        )
    if explicit_public and explicit_public not in VALID_ARTHAX_ENVS:
        raise ValueError(
            f"[Env Isolation] Invalid NEXT_PUBLIC_ARTHAX_ENV='{explicit_public}'."
        )
    if explicit_server and explicit_public and explicit_server != explicit_public:
        raise ValueError(
            f"[Env Isolation] Ambiguous environment: ARTHAX_ENV='{explicit_server}' conflicts with NEXT_PUBLIC_ARTHAX_ENV='{explicit_public}'."
        )

    explicit = explicit_server or explicit_public
    if explicit:
        if explicit == "production" and (is_pytest or node_env == "test"):
            raise ValueError(
                "[Env Isolation] Refusing ARTHAX_ENV=production inside a test runtime."
            )
        if vercel_env == "production" and explicit != "production":
            raise ValueError(
                f"[Env Isolation] VERCEL_ENV=production conflicts with ARTHAX_ENV={explicit}."
            )
        if vercel_env == "preview" and explicit == "production":
            raise ValueError(
                "[Env Isolation] VERCEL_ENV=preview cannot declare ARTHAX_ENV=production."
            )
        return explicit

    if is_pytest or node_env == "test":
        return "test"
    if vercel_env == "production":
        return "production"
    if vercel_env == "preview":
        return "staging"
    if node_env == "production":
        return "production"
    if _norm(source.get("RENDER")) or _norm(source.get("RENDER_SERVICE_ID")) or _norm(source.get("VERCEL")):
        return "production"
    if node_env == "development":
        return "development"
    return "production"


def validate_python_environment(
    env: Optional[Mapping[str, str]] = None,
    *,
    require_supabase_url: bool = False,
) -> PythonEnvValidationResult:
    source = os.environ if env is None else env
    is_pytest = bool(_norm(source.get("PYTEST_CURRENT_TEST")))
    arthax_env = resolve_arthax_env(source)

    public_url = _norm(source.get("NEXT_PUBLIC_SUPABASE_URL"))
    server_url = _norm(source.get("SUPABASE_URL"))
    app_url = _norm(source.get("NEXT_PUBLIC_APP_URL"))
    staging_url = _norm(source.get("STAGING_SUPABASE_URL"))

    public_key = _norm(source.get("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY")) or _norm(
        source.get("NEXT_PUBLIC_SUPABASE_ANON_KEY")
    )
    service_key = (
        _norm(source.get("SUPABASE_SERVICE_ROLE_KEY"))
        or _norm(source.get("SUPABASE_SERVICE_KEY"))
        or _norm(source.get("SUPABASE_SECRET_KEY"))
    )

    if public_key:
        pub_claims = inspect_supabase_key_claims(public_key)
        if pub_claims.kind == "sb_secret" or pub_claims.role == "service_role":
            raise ValueError(
                "[Env Isolation] Server-only service_role / sb_secret key detected in NEXT_PUBLIC_SUPABASE_*."
            )

    if service_key and public_key and service_key == public_key and not is_pytest and arthax_env != "test":
        raise ValueError(
            "[Env Isolation] SUPABASE_SERVICE_ROLE_KEY must not match NEXT_PUBLIC_SUPABASE_ANON_KEY / PUBLISHABLE_KEY."
        )

    if service_key and not is_pytest and arthax_env != "test":
        svc_claims = inspect_supabase_key_claims(service_key)
        if svc_claims.kind == "sb_publishable" or svc_claims.role == "anon":
            raise ValueError(
                "[Env Isolation] SUPABASE_SERVICE_ROLE_KEY contains a public anon/publishable credential."
            )

    parsed_pub = _parse_url(public_url, "NEXT_PUBLIC_SUPABASE_URL") if public_url else None
    parsed_srv = _parse_url(server_url, "SUPABASE_URL") if server_url else None

    if parsed_pub and parsed_srv:
        pub_origin = f"{parsed_pub.scheme}://{parsed_pub.netloc}".lower()
        srv_origin = f"{parsed_srv.scheme}://{parsed_srv.netloc}".lower()
        if pub_origin != srv_origin:
            raise ValueError(
                f"[Env Isolation] Ambiguous Supabase configuration: SUPABASE_URL ({srv_origin}) conflicts with NEXT_PUBLIC_SUPABASE_URL ({pub_origin})."
            )

    active_parsed = parsed_pub or parsed_srv
    active_url = f"{active_parsed.scheme}://{active_parsed.netloc}" if active_parsed else ""
    active_host = (active_parsed.hostname or "").lower() if active_parsed else ""
    active_ref = extract_supabase_project_ref(active_url)

    if require_supabase_url and not active_url:
        raise ValueError("[Env Isolation] Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_URL.")

    if staging_url:
        parsed_staging = _parse_url(staging_url, "STAGING_SUPABASE_URL")
        staging_host = (parsed_staging.hostname or "").lower()
        staging_ref = extract_supabase_project_ref(staging_url)
        if staging_ref == PRODUCTION_SUPABASE_PROJECT_REF or staging_host in PRODUCTION_APP_HOSTS:
            raise ValueError(
                f"[Env Isolation] STAGING_SUPABASE_URL must never point to production ({PRODUCTION_SUPABASE_PROJECT_REF})."
            )
        if staging_ref and not _is_placeholder_host(staging_host) and staging_ref != STAGING_SUPABASE_PROJECT_REF:
            raise ValueError(
                f"[Env Isolation] STAGING_SUPABASE_URL ref '{staging_ref}' does not match '{STAGING_SUPABASE_PROJECT_REF}'."
            )
        if arthax_env == "production" and not is_pytest and active_url:
            staging_origin = f"{parsed_staging.scheme}://{parsed_staging.netloc}".lower()
            if staging_origin == active_url.lower():
                raise ValueError("[Env Isolation] Production Supabase URL cannot match STAGING_SUPABASE_URL.")

    staging_anon_key = _norm(source.get("STAGING_SUPABASE_ANON_KEY"))
    if staging_anon_key:
        st_claims = inspect_supabase_key_claims(staging_anon_key)
        if st_claims.kind == "sb_secret" or st_claims.role == "service_role":
            raise ValueError("[Env Isolation] STAGING_SUPABASE_ANON_KEY must not be a service_role key.")
        if st_claims.ref == PRODUCTION_SUPABASE_PROJECT_REF:
            raise ValueError(
                f"[Env Isolation] STAGING_SUPABASE_ANON_KEY belongs to production ({PRODUCTION_SUPABASE_PROJECT_REF})."
            )
        if st_claims.ref and st_claims.ref != STAGING_SUPABASE_PROJECT_REF and not is_pytest:
            raise ValueError(
                f"[Env Isolation] STAGING_SUPABASE_ANON_KEY JWT ref '{st_claims.ref}' does not match staging '{STAGING_SUPABASE_PROJECT_REF}'."
            )

    pub_ref = inspect_supabase_key_claims(public_key).ref
    svc_ref = inspect_supabase_key_claims(service_key).ref

    if arthax_env in ("development", "test", "staging"):
        if active_ref == PRODUCTION_SUPABASE_PROJECT_REF:
            raise ValueError(
                f"[Env Isolation] Production Supabase project ({PRODUCTION_SUPABASE_PROJECT_REF}) is strictly forbidden in {arthax_env} mode."
            )
        if pub_ref == PRODUCTION_SUPABASE_PROJECT_REF or svc_ref == PRODUCTION_SUPABASE_PROJECT_REF:
            raise ValueError(
                f"[Env Isolation] Production Supabase credentials ({PRODUCTION_SUPABASE_PROJECT_REF}) are forbidden in {arthax_env} mode."
            )
        if arthax_env == "development":
            if app_url:
                parsed_app = _parse_url(app_url, "NEXT_PUBLIC_APP_URL")
                if (parsed_app.hostname or "").lower() in PRODUCTION_APP_HOSTS:
                    raise ValueError(
                        "[Env Isolation] NEXT_PUBLIC_APP_URL must not point to production domain in development mode."
                    )
            if active_parsed and not is_pytest:
                if not (
                    _is_localhost(active_host)
                    or active_ref == STAGING_SUPABASE_PROJECT_REF
                    or _is_placeholder_host(active_host)
                ):
                    raise ValueError(
                        f"[Env Isolation] Development Supabase URL ({active_host}) must target staging ({STAGING_SUPABASE_PROJECT_REF}) or localhost."
                    )
        if arthax_env == "staging" and active_parsed and not is_pytest:
            if not _is_placeholder_host(active_host) and active_ref != STAGING_SUPABASE_PROJECT_REF:
                raise ValueError(
                    f"[Env Isolation] Staging environment must target project ref '{STAGING_SUPABASE_PROJECT_REF}', got '{active_ref or active_host}'."
                )
        if active_ref and pub_ref and pub_ref != active_ref:
            raise ValueError(
                f"[Env Isolation] Public key JWT ref '{pub_ref}' does not match Supabase URL ref '{active_ref}'."
            )
        if active_ref and svc_ref and svc_ref != active_ref:
            raise ValueError(
                f"[Env Isolation] SUPABASE_SERVICE_ROLE_KEY JWT ref '{svc_ref}' does not match Supabase URL ref '{active_ref}'."
            )
    elif arthax_env == "production" and not is_pytest:
        if active_ref == STAGING_SUPABASE_PROJECT_REF:
            raise ValueError(
                f"[Env Isolation] Staging Supabase project ({STAGING_SUPABASE_PROJECT_REF}) must not be used in production mode."
            )
        if active_parsed and not _is_placeholder_host(active_host):
            if _is_localhost(active_host) or active_ref != PRODUCTION_SUPABASE_PROJECT_REF:
                raise ValueError(
                    f"[Env Isolation] Production environment must target project ref '{PRODUCTION_SUPABASE_PROJECT_REF}', got '{active_ref or active_host}'."
                )
        if pub_ref and pub_ref != PRODUCTION_SUPABASE_PROJECT_REF:
            raise ValueError(
                f"[Env Isolation] Public key JWT ref '{pub_ref}' does not match production '{PRODUCTION_SUPABASE_PROJECT_REF}'."
            )
        if svc_ref and svc_ref != PRODUCTION_SUPABASE_PROJECT_REF:
            raise ValueError(
                f"[Env Isolation] SUPABASE_SERVICE_ROLE_KEY JWT ref '{svc_ref}' does not match production '{PRODUCTION_SUPABASE_PROJECT_REF}'."
            )

    return PythonEnvValidationResult(
        arthax_env=arthax_env,
        supabase_url=active_url,
        project_ref=active_ref,
        is_test_runtime=is_pytest or arthax_env == "test",
    )
