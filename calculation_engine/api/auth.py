"""
Shared FastAPI Authentication & Scoped Tenant Authorization Helpers.
- Validates Supabase JWTs via PyJWT (HS256 shared secret and RS256/ES256 JWKS).
- Enforces strict claims (signature, exp, nbf, aud, iss, sub, authenticated role).
- Enforces strict privilege separation between ADMIN_API_KEY, INTERNAL_SERVICE_KEY, and CRON_SECRET.
- Binds user_id strictly to verified JWT claims unless called by a scoped service principal.
"""

import hashlib
import hmac
import math
import os
import re
import ssl
import sys
import threading
import time
from typing import Any, Dict, FrozenSet, Iterable, Optional, Set
from fastapi import Depends, Header, HTTPException
import jwt

from .env_isolation import resolve_arthax_env, validate_python_environment


ALLOWED_JWT_ROLES: FrozenSet[str] = frozenset({"authenticated"})
ALLOWED_SYMMETRIC_ALGS: FrozenSet[str] = frozenset({"HS256"})
ALLOWED_ASYMMETRIC_ALGS: FrozenSet[str] = frozenset({"RS256", "ES256"})
ALLOWED_JWT_ALGS: FrozenSet[str] = ALLOWED_SYMMETRIC_ALGS | ALLOWED_ASYMMETRIC_ALGS
_MAX_DELEGATION_TTL_SECONDS = 300
_MAX_CONSUMED_DELEGATION_JTIS = 20_000
_DELEGATION_JTI_RE = re.compile(r"^[A-Za-z0-9._-]{8,128}$")

_JWKS_CLIENTS: Dict[str, jwt.PyJWKClient] = {}
_JWKS_CLIENTS_LOCK = threading.Lock()
_CONSUMED_DELEGATION_JTIS: Dict[str, float] = {}
_CONSUMED_DELEGATION_JTIS_LOCK = threading.Lock()


class DelegationReplayError(ValueError):
    """Raised when a delegation token jti has already been consumed."""


class DelegationStorageUnavailableError(RuntimeError):
    """Raised when distributed delegation replay storage is required in production but unavailable."""


def reset_delegation_replay_cache_for_testing() -> None:
    """Clears in-memory consumed delegation token jti registry (for test isolation)."""
    with _CONSUMED_DELEGATION_JTIS_LOCK:
        _CONSUMED_DELEGATION_JTIS.clear()


def _is_delegation_test_runtime() -> bool:
    return bool(
        os.getenv("PYTEST_CURRENT_TEST")
        or os.getenv("ARTHAX_DISABLE_DOTENV") == "1"
        or (os.getenv("NODE_ENV") or "").strip().lower() == "test"
        or (os.getenv("ARTHAX_ENV") or "").strip().lower() == "test"
    )


def _is_delegation_redis_required() -> bool:
    if os.getenv("ARTHAX_DELEGATION_TEST_REDIS_ENABLED") == "1":
        return True
    if os.getenv("ARTHAX_DELEGATION_REQUIRE_REDIS") == "1":
        return True
    return is_production_env() and not _is_delegation_test_runtime()


def _is_delegation_local_fallback_allowed() -> bool:
    if _is_delegation_redis_required():
        return False
    if _is_delegation_test_runtime():
        return True
    if os.getenv("ARTHAX_ALLOW_LOCAL_DELEGATION_FALLBACK") == "1":
        return True
    return not is_production_env()


def _get_delegation_redis_creds() -> Optional[tuple[str, str]]:
    url = (os.getenv("UPSTASH_REDIS_REST_URL") or "").strip().rstrip("/")
    token = (os.getenv("UPSTASH_REDIS_REST_TOKEN") or "").strip()
    if not url or not token or "dummy" in url.lower():
        return None
    if not (url.startswith("https://") or url.startswith("http://")):
        return None
    return url, token


def _consume_delegation_jti_redis(jti: str, ttl_seconds: int) -> Optional[bool]:
    """
    Attempts atomic one-time claim of delegation jti in Upstash Redis via SET NX EX.
    Returns True if newly claimed, False if replayed, or None only in non-Redis dev/test fallback.
    Raises DelegationStorageUnavailableError when distributed replay protection is required and Redis fails/is missing.
    """
    redis_required = _is_delegation_redis_required()
    if _is_delegation_test_runtime() and not redis_required:
        return None

    creds = _get_delegation_redis_creds()
    if creds is None:
        if redis_required:
            raise DelegationStorageUnavailableError(
                "Distributed delegation replay storage credentials missing or invalid"
            )
        return None

    url, token = creds
    try:
        import json
        import urllib.request

        raw_timeout = (os.getenv("ARTHAX_DELEGATION_REDIS_TIMEOUT_SECONDS") or "1.5").strip()
        try:
            timeout = max(0.1, min(5.0, float(raw_timeout)))
        except ValueError:
            timeout = 1.5

        bounded_ttl = max(1, min(int(ttl_seconds), _MAX_DELEGATION_TTL_SECONDS + 30))
        cmd = ["SET", f"arthax:py:delegation:jti:{jti}", "1", "NX", "EX", str(bounded_ttl)]
        req = urllib.request.Request(
            url,
            data=json.dumps(cmd).encode("utf-8"),
            headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            status = getattr(resp, "status", 200)
            if not (200 <= status < 300):
                if redis_required:
                    raise DelegationStorageUnavailableError(
                        f"Delegation replay store returned HTTP {status}"
                    )
                return None
            body = json.loads(resp.read().decode("utf-8") or "{}")
            if not isinstance(body, dict) or body.get("error"):
                if redis_required:
                    raise DelegationStorageUnavailableError(
                        "Delegation replay store returned protocol error"
                    )
                return None
            result = body.get("result")
            if result == "OK":
                return True
            if result is None:
                return False
            if redis_required:
                raise DelegationStorageUnavailableError(
                    "Delegation replay store returned unexpected result"
                )
            return None
    except DelegationStorageUnavailableError:
        raise
    except Exception as exc:
        if redis_required:
            raise DelegationStorageUnavailableError(
                f"Distributed delegation replay storage unavailable: {exc}"
            ) from exc
        return None


def _consume_delegation_jti(jti: str, exp_ts: float) -> None:
    now = time.time()
    ttl = max(1, min(int(math.ceil(exp_ts - now)) + 5, _MAX_DELEGATION_TTL_SECONDS + 30))

    redis_claimed = _consume_delegation_jti_redis(jti, ttl)
    if redis_claimed is False:
        raise DelegationReplayError("Delegation token replay detected")
    if redis_claimed is True:
        return

    if not _is_delegation_local_fallback_allowed():
        raise DelegationStorageUnavailableError(
            "Distributed delegation replay storage unavailable in production"
        )

    with _CONSUMED_DELEGATION_JTIS_LOCK:
        expired = [k for k, v in _CONSUMED_DELEGATION_JTIS.items() if v <= now]
        for k in expired:
            _CONSUMED_DELEGATION_JTIS.pop(k, None)

        if jti in _CONSUMED_DELEGATION_JTIS:
            raise DelegationReplayError("Delegation token replay detected")

        if len(_CONSUMED_DELEGATION_JTIS) >= _MAX_CONSUMED_DELEGATION_JTIS:
            raise DelegationStorageUnavailableError(
                "Local delegation replay registry capacity exceeded"
            )

        _CONSUMED_DELEGATION_JTIS[jti] = exp_ts + 5.0


def is_production_env() -> bool:
    """
    Fail-closed environment classifier:
    Returns True for production and staging/preview deployments, and False for
    local development (`NODE_ENV=development`, `ARTHAX_ENV=development`) or active pytest execution.
    """
    if (
        os.getenv("NODE_ENV") == "production"
        or os.getenv("VERCEL_ENV") in ("production", "preview")
        or bool(os.getenv("VERCEL"))
    ):
        return True
    if os.getenv("PYTEST_CURRENT_TEST"):
        return False
    try:
        resolved = resolve_arthax_env()
        return resolved in ("production", "staging")
    except ValueError:
        return True


def _is_dev_bypass_enabled() -> bool:
    """
    Only allow unauthenticated development bypass under pytest or when explicitly opted in
    for local development (`ARTHAX_ALLOW_DEV_BYPASS=1` or `DISABLE_AUTH=1` in non-prod).
    """
    if is_production_env():
        return False
    if os.getenv("PYTEST_CURRENT_TEST"):
        return True
    return os.getenv("ARTHAX_ALLOW_DEV_BYPASS") == "1" or os.getenv("DISABLE_AUTH") == "1"


def _get_supabase_base_url() -> Optional[str]:
    supa_url = (
        os.getenv("SUPABASE_URL")
        or os.getenv("NEXT_PUBLIC_SUPABASE_URL")
        or ""
    ).strip().rstrip("/")
    if supa_url and "dummy" not in supa_url.lower():
        return supa_url
    return None


def _get_expected_jwt_issuer() -> Optional[str]:
    explicit = (os.getenv("SUPABASE_JWT_ISSUER") or "").strip().rstrip("/")
    if explicit:
        return explicit
    supa_url = _get_supabase_base_url()
    if supa_url:
        return f"{supa_url}/auth/v1"
    return None


def _get_jwks_url() -> Optional[str]:
    explicit = (os.getenv("SUPABASE_JWKS_URL") or "").strip()
    if explicit:
        return explicit
    supa_url = _get_supabase_base_url()
    if supa_url:
        return f"{supa_url}/auth/v1/.well-known/jwks.json"
    return None


def _get_expected_jwt_audience() -> str:
    return (os.getenv("SUPABASE_JWT_AUDIENCE") or "authenticated").strip() or "authenticated"


def _build_ssl_context() -> Optional[ssl.SSLContext]:
    try:
        import certifi

        return ssl.create_default_context(cafile=certifi.where())
    except Exception:
        return None


def _get_jwk_client(jwks_url: str) -> jwt.PyJWKClient:
    normalized = jwks_url.strip()
    with _JWKS_CLIENTS_LOCK:
        client = _JWKS_CLIENTS.get(normalized)
        if client is None:
            client = jwt.PyJWKClient(
                normalized,
                cache_keys=True,
                cache_jwk_set=True,
                lifespan=300,
                timeout=5,
                ssl_context=_build_ssl_context(),
            )
            _JWKS_CLIENTS[normalized] = client
        return client


def reset_jwks_client_cache() -> None:
    """Clears cached PyJWKClient instances (primarily for test isolation)."""
    with _JWKS_CLIENTS_LOCK:
        _JWKS_CLIENTS.clear()


_PLACEHOLDER_SECRET_EXACT = frozenset({
    "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff",
    "00112233445566778899aabbccddeeff",
    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "test-master-encryption-key-32-chars-long!",
    "dev-testing-oauth-state-secret-32-chars-long!",
    "changeme",
    "change-me",
    "change_me",
    "placeholder",
    "secret",
    "default",
    "default-secret",
    "test-secret",
    "dummy",
    "example",
})


def is_placeholder_secret(value: Optional[str]) -> bool:
    if not value or not isinstance(value, str):
        return True
    normalized = value.strip().lower()
    if not normalized:
        return True
    if normalized in _PLACEHOLDER_SECRET_EXACT:
        return True
    if normalized.startswith((
        "replace_with_",
        "replace-with-",
        "your-",
        "your_",
        "placeholder",
        "example-",
        "example_",
        "dummy-",
        "dummy_",
    )) or any(marker in normalized for marker in ("changeme", "change-me", "change_me")):
        return True
    if len(set(normalized)) == 1:
        return True
    return False


def _is_usable_prod_secret(value: Optional[str], is_prod: bool) -> bool:
    clean = (value or "").strip()
    if not clean:
        return False
    if is_prod and is_placeholder_secret(clean):
        return False
    return True


def _get_delegation_signing_key(delegation_secret: Optional[str] = None) -> Optional[bytes]:
    secret = (
        delegation_secret
        or os.getenv("SERVICE_DELEGATION_SECRET")
        or ""
    ).strip()
    if not _is_usable_prod_secret(secret, is_production_env() and delegation_secret is None):
        return None
    return hmac.new(secret.encode("utf-8"), b"arthax-service-delegation-v1", hashlib.sha256).digest()


def create_service_delegation_token(
    user_id: str,
    delegation_secret: Optional[str] = None,
    ttl_seconds: int = 120,
) -> str:
    """Mints a short-lived HS256 per-user service delegation JWT signed strictly by SERVICE_DELEGATION_SECRET."""
    clean_uid = (user_id or "").strip()
    key = _get_delegation_signing_key(delegation_secret)
    if not clean_uid or not key:
        return ""
    now = int(time.time())
    bounded_ttl = min(max(10, int(ttl_seconds)), _MAX_DELEGATION_TTL_SECONDS)
    payload = {
        "sub": clean_uid,
        "iss": "arthax-nextjs",
        "aud": "arthax-calc-engine",
        "scope": "service:tenant_act",
        "iat": now,
        "exp": now + bounded_ttl,
        "jti": os.urandom(12).hex(),
    }
    return jwt.encode(payload, key, algorithm="HS256")


def _verify_service_delegation_token(token: str, delegation_secret: Optional[str] = None) -> str:
    key = _get_delegation_signing_key(delegation_secret)
    if not key:
        raise ValueError("Service delegation signing secret unavailable")
    clean_token = token.strip()
    header = jwt.get_unverified_header(clean_token)
    if str(header.get("alg") or "").strip().upper() != "HS256":
        raise ValueError("Unsupported delegation token algorithm")

    try:
        payload = jwt.decode(
            clean_token,
            key,
            algorithms=["HS256"],
            audience="arthax-calc-engine",
            issuer="arthax-nextjs",
            options={
                "require": ["exp", "iat", "sub", "iss", "aud", "scope", "jti"],
                "verify_signature": True,
                "verify_exp": True,
                "verify_nbf": True,
                "verify_aud": True,
                "verify_iss": True,
            },
        )
    except jwt.MissingRequiredClaimError as exc:
        if "jti" in str(exc).lower():
            raise ValueError("Delegation token missing required 'jti' claim") from exc
        raise

    exp = payload.get("exp")
    iat = payload.get("iat")
    if exp is None or iat is None:
        raise ValueError("Delegation token missing iat/exp claims")
    now = time.time()
    if float(iat) > now + 30.0:
        raise ValueError("Delegation token issued-at timestamp is in the future")
    if float(exp) <= now:
        raise ValueError("Delegation token expired")
    if float(exp) - float(iat) > _MAX_DELEGATION_TTL_SECONDS:
        raise ValueError("Delegation token TTL exceeds maximum allowed window")
    if payload.get("scope") != "service:tenant_act":
        raise ValueError("Invalid delegation token scope")
    raw_jti = payload.get("jti")
    if not isinstance(raw_jti, str):
        raise ValueError("Delegation token missing valid jti claim")
    jti = raw_jti.strip()
    if not _DELEGATION_JTI_RE.fullmatch(jti):
        raise ValueError("Delegation token jti claim has invalid format")

    sub = str(payload.get("sub") or "").strip()
    if not sub or sub in ("internal_service", "admin_service", "cron_service", "*"):
        raise ValueError("Invalid delegation token subject")
    _consume_delegation_jti(jti, float(exp))
    return sub


def _decode_supabase_jwt(
    token: str,
    *,
    jwt_secret: Optional[str] = None,
    jwks_url: Optional[str] = None,
    verify_signature: bool = True,
    expected_audience: Optional[str] = "authenticated",
    expected_issuer: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Decodes and verifies a Supabase JWT via PyJWT.
    Supports HS256 (shared secret) and RS256/ES256 (asymmetric JWKS via PyJWKClient).
    Validates signature, exp, nbf, aud, iss (when configured), sub, and role.
    """
    clean_token = token.strip()
    if not verify_signature:
        return jwt.decode(
            clean_token,
            options={
                "verify_signature": False,
                "verify_exp": True,
                "verify_nbf": True,
            },
            algorithms=list(ALLOWED_JWT_ALGS),
        )

    header = jwt.get_unverified_header(clean_token)
    alg = str(header.get("alg") or "").strip().upper()
    if alg not in ALLOWED_JWT_ALGS:
        raise ValueError(f"Unsupported JWT algorithm: {alg or 'missing'}")

    if alg in ALLOWED_SYMMETRIC_ALGS:
        if not jwt_secret:
            raise ValueError("HS256 JWT secret required")
        verification_key: Any = jwt_secret
    else:
        if not jwks_url:
            raise ValueError("JWKS URL required for asymmetric JWT verification")
        signing_key = _get_jwk_client(jwks_url).get_signing_key_from_jwt(clean_token)
        verification_key = signing_key.key

    required_claims = ["exp", "sub", "aud"]
    if expected_issuer:
        required_claims.append("iss")

    options: Dict[str, Any] = {
        "verify_signature": True,
        "verify_exp": True,
        "verify_nbf": True,
        "verify_aud": bool(expected_audience),
        "verify_iss": bool(expected_issuer),
        "require": required_claims,
    }
    payload = jwt.decode(
        clean_token,
        verification_key,
        algorithms=[alg],
        audience=expected_audience if expected_audience else None,
        issuer=expected_issuer if expected_issuer else None,
        options=options,
    )

    role = str(payload.get("role") or "").strip().lower()
    if role not in ALLOWED_JWT_ROLES:
        raise ValueError(f"Unsupported JWT role: {role or 'missing'}")

    sub = str(payload.get("sub") or "").strip()
    if not sub:
        raise ValueError("Invalid token: missing subject claim")

    return payload


def _decode_hs256_jwt(
    token: str,
    secret: Optional[str],
    verify_signature: bool = True,
    expected_audience: Optional[str] = "authenticated",
    expected_issuer: Optional[str] = None,
) -> Dict[str, Any]:
    """Backwards-compatible HS256 decoder helper backed by PyJWT."""
    if verify_signature:
        header = jwt.get_unverified_header(token.strip())
        if str(header.get("alg") or "").strip().upper() != "HS256":
            raise ValueError("Unsupported JWT algorithm")
    return _decode_supabase_jwt(
        token,
        jwt_secret=secret,
        jwks_url=None,
        verify_signature=verify_signature,
        expected_audience=expected_audience,
        expected_issuer=expected_issuer,
    )


def _build_jwt_auth_result(sub: str, role: str, auth_method: str) -> dict:
    admin_uid = (os.getenv("ADMIN_USER_ID") or "").strip()
    is_admin = bool(admin_uid and sub == admin_uid)
    scopes = ["tenant:self"]
    if is_admin:
        scopes.extend(["admin", "metrics:read", "history:global"])
    return {
        "user_id": sub,
        "auth_method": auth_method,
        "role": role,
        "is_admin": is_admin,
        "scopes": scopes,
    }


def verify_auth_dependency(
    authorization: Optional[str] = Header(None),
    x_internal_service_key: Optional[str] = Header(None),
    x_service_delegation_token: Optional[str] = Header(None),
    x_admin_key: Optional[str] = Header(None),
    x_cron_secret: Optional[str] = Header(None),
) -> dict:
    is_prod = is_production_env()

    # 1. Administrator API Key (strictly via X-Admin-Key -> admin + global scopes)
    admin_key = (os.getenv("ADMIN_API_KEY") or "").strip()
    if x_admin_key:
        if _is_usable_prod_secret(admin_key, is_prod) and hmac.compare_digest(x_admin_key.strip(), admin_key):
            return {
                "user_id": "admin_service",
                "auth_method": "admin_api_key",
                "is_admin": True,
                "scopes": ["admin", "metrics:read", "history:global"],
            }
        raise HTTPException(status_code=401, detail="Unauthorized: Invalid admin API key")

    # 2. Internal Service Key (strictly via X-Internal-Service-Key -> requires signed per-user delegation)
    #    CRON_SECRET and ADMIN_API_KEY are never accepted here.
    internal_key = (os.getenv("INTERNAL_SERVICE_KEY") or "").strip()
    if x_internal_service_key:
        if _is_usable_prod_secret(internal_key, is_prod) and hmac.compare_digest(x_internal_service_key.strip(), internal_key):
            delegated_uid: Optional[str] = None
            if x_service_delegation_token:
                try:
                    delegated_uid = _verify_service_delegation_token(x_service_delegation_token)
                except DelegationStorageUnavailableError:
                    raise HTTPException(
                        status_code=503,
                        detail="Service unavailable: Distributed delegation replay protection unavailable",
                    )
                except Exception:
                    raise HTTPException(status_code=401, detail="Unauthorized: Invalid or expired service delegation token")
            return {
                "user_id": delegated_uid or "internal_service",
                "delegated_user_id": delegated_uid,
                "auth_method": "internal_service",
                "is_admin": False,
                "scopes": ["service:tenant_act"],
            }
        raise HTTPException(status_code=401, detail="Unauthorized: Invalid internal service key")

    # 3. Cron Secret (isolated strictly to cron execution scope)
    cron_secret = (os.getenv("CRON_SECRET") or "").strip()
    if x_cron_secret:
        if _is_usable_prod_secret(cron_secret, is_prod) and hmac.compare_digest(x_cron_secret.strip(), cron_secret):
            return {
                "user_id": "cron_service",
                "auth_method": "cron_service",
                "is_admin": False,
                "scopes": ["cron:execute"],
            }
        raise HTTPException(status_code=401, detail="Unauthorized: Invalid cron secret")

    # 4. Bearer Supabase User JWT (HS256 via SUPABASE_JWT_SECRET or RS256/ES256 via JWKS)
    if authorization and authorization.lower().startswith("bearer "):
        token = authorization[7:].strip()
        try:
            raw_jwt_secret = (os.getenv("SUPABASE_JWT_SECRET") or "").strip()
            jwt_secret = raw_jwt_secret if _is_usable_prod_secret(raw_jwt_secret, is_prod) else ""
            jwks_url = _get_jwks_url()
            if not jwt_secret and not jwks_url and is_prod:
                raise HTTPException(
                    status_code=500,
                    detail="Server configuration error: SUPABASE_JWT_SECRET or SUPABASE_JWKS_URL is required for authenticated verification",
                )

            if jwt_secret or jwks_url:
                payload = _decode_supabase_jwt(
                    token,
                    jwt_secret=jwt_secret or None,
                    jwks_url=jwks_url,
                    verify_signature=True,
                    expected_audience=_get_expected_jwt_audience(),
                    expected_issuer=_get_expected_jwt_issuer(),
                )
                sub = str(payload.get("sub") or "").strip()
                role = str(payload.get("role") or "").strip().lower()
                return _build_jwt_auth_result(sub, role, "supabase_jwt_verified")
            elif _is_dev_bypass_enabled() and (
                os.getenv("PYTEST_CURRENT_TEST") or os.getenv("ARTHAX_ALLOW_UNVERIFIED_DEV_JWT") == "1"
            ):
                payload = _decode_supabase_jwt(
                    token,
                    verify_signature=False,
                    expected_audience=None,
                    expected_issuer=None,
                )
                sub = str(payload.get("sub") or "").strip()
                if sub:
                    role = str(payload.get("role") or "authenticated")
                    return _build_jwt_auth_result(sub, role, "dev_unverified_jwt")
        except HTTPException:
            raise
        except Exception:
            raise HTTPException(status_code=401, detail="Invalid or expired authentication token")

    # 5. Local pytest / explicit opt-in dev bypass (never active in deployed/container envs)
    if _is_dev_bypass_enabled() and not authorization:
        is_pytest = bool(os.getenv("PYTEST_CURRENT_TEST"))
        return {
            "user_id": "dev_user",
            "auth_method": "development_bypass",
            "is_admin": False,
            "scopes": (
                ["tenant:self", "service:tenant_act", "metrics:read", "history:global"]
                if is_pytest
                else ["tenant:self"]
            ),
        }

    raise HTTPException(
        status_code=401,
        detail="Unauthorized: Valid authentication token or service key required",
    )


def has_scope(auth: dict, required: Iterable[str]) -> bool:
    auth_scopes: Set[str] = set(auth.get("scopes") or [])
    if "admin" in auth_scopes or auth.get("is_admin"):
        return True
    return any(scope in auth_scopes for scope in required)


def resolve_authorized_user_id(
    auth: dict,
    payload_user_id: Optional[str] = None,
    x_user_id: Optional[str] = None,
) -> Optional[str]:
    """
    Binds execution user_id strictly to authenticated identity.
    - Cron-scoped tokens cannot access user calculation endpoints.
    - Regular JWT users cannot spoof another user via X-User-Id or payload user_id.
    - Verified internal_service / admin_api_key callers may specify a target user_id (without conflicting headers).
    """
    auth_method = auth.get("auth_method")
    if auth_method == "cron_service":
        raise HTTPException(status_code=403, detail="Forbidden: Cron credential cannot invoke user-scoped routes")

    if x_user_id and payload_user_id and x_user_id != payload_user_id:
        raise HTTPException(status_code=403, detail="Forbidden: Conflicting user IDs supplied")

    auth_uid = auth.get("user_id")

    if auth_method == "internal_service":
        delegated_uid = auth.get("delegated_user_id")
        if not delegated_uid:
            raise HTTPException(
                status_code=403,
                detail="Forbidden: Signed per-user X-Service-Delegation-Token is required for tenant delegation",
            )
        if x_user_id and x_user_id != delegated_uid:
            raise HTTPException(status_code=403, detail="Forbidden: X-User-Id does not match signed service delegation subject")
        if payload_user_id and payload_user_id != delegated_uid:
            raise HTTPException(status_code=403, detail="Forbidden: Payload user_id does not match signed service delegation subject")
        return delegated_uid

    if auth_method == "admin_api_key" and has_scope(auth, ("admin",)):
        return x_user_id or payload_user_id or auth_uid

    if auth_method == "development_bypass" and not is_production_env():
        return x_user_id or payload_user_id or auth_uid

    if x_user_id and x_user_id != auth_uid:
        raise HTTPException(status_code=403, detail="Forbidden: Cannot override authenticated user ID")
    if payload_user_id and payload_user_id != auth_uid:
        raise HTTPException(status_code=403, detail="Forbidden: Payload user_id does not match authenticated user")

    return auth_uid


def require_admin_or_service(auth: dict = Depends(verify_auth_dependency)) -> dict:
    """Restricts global dashboard metrics / unscoped administrative views strictly to admin principals."""
    auth_method = auth.get("auth_method")
    if auth_method == "cron_service":
        raise HTTPException(status_code=403, detail="Forbidden: Cron credential cannot access admin metrics")
    if auth.get("is_admin") or has_scope(auth, ("admin", "metrics:read")):
        return auth
    raise HTTPException(status_code=403, detail="Forbidden: Administrator API key or admin privileges required")


def check_startup_env_alignment() -> list[str]:
    """Enforce centralized environment isolation and emit startup warnings when prod vars are missing."""
    validate_python_environment()
    if not is_production_env() or os.getenv("PYTEST_CURRENT_TEST") or "pytest" in sys.modules:
        return []
    import logging

    log = logging.getLogger("arthax.startup")
    warnings: list[str] = []
    for name in ("INTERNAL_SERVICE_KEY", "SERVICE_DELEGATION_SECRET", "NEXT_PUBLIC_SUPABASE_URL"):
        if not (os.getenv(name) or "").strip():
            warnings.append(f"missing:{name}")
    if not (
        (os.getenv("SUPABASE_JWT_SECRET") or "").strip()
        or (os.getenv("SUPABASE_JWKS_URL") or "").strip()
        or (os.getenv("NEXT_PUBLIC_SUPABASE_URL") or "").strip()
    ):
        warnings.append("missing:SUPABASE_JWT_SECRET|SUPABASE_JWKS_URL")
    isk = (os.getenv("INTERNAL_SERVICE_KEY") or "").strip()
    sds = (os.getenv("SERVICE_DELEGATION_SECRET") or "").strip()
    if isk and sds and isk == sds:
        warnings.append("unseparated:SERVICE_DELEGATION_SECRET==INTERNAL_SERVICE_KEY")
    if not (os.getenv("UPSTASH_REDIS_REST_URL") or "").strip() or not (os.getenv("UPSTASH_REDIS_REST_TOKEN") or "").strip():
        warnings.append("missing:UPSTASH_REDIS_REST_URL|UPSTASH_REDIS_REST_TOKEN")
    if warnings:
        log.warning("Python service env alignment warnings: %s", ", ".join(warnings))
    return warnings


check_startup_env_alignment()
