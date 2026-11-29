"""
Shared FastAPI Authentication & Scoped Tenant Authorization Helpers.
- Validates HS256 Supabase JWTs (signature, exp, nbf, aud, iss, sub, authenticated/service_role).
- Enforces strict privilege separation between ADMIN_API_KEY, INTERNAL_SERVICE_KEY, and CRON_SECRET.
- Binds user_id strictly to verified JWT claims unless called by a scoped service principal.
"""

import base64
import hashlib
import hmac
import json
import os
import time
from typing import Any, Dict, FrozenSet, Iterable, Optional, Set
from fastapi import Depends, Header, HTTPException


ALLOWED_JWT_ROLES: FrozenSet[str] = frozenset({"authenticated", "service_role"})


def is_production_env() -> bool:
    return (
        os.getenv("NODE_ENV") == "production"
        or os.getenv("VERCEL_ENV") in ("production", "preview")
        or bool(os.getenv("VERCEL"))
    )


def _get_expected_jwt_issuer() -> Optional[str]:
    explicit = (os.getenv("SUPABASE_JWT_ISSUER") or "").strip().rstrip("/")
    if explicit:
        return explicit
    supa_url = (os.getenv("NEXT_PUBLIC_SUPABASE_URL") or "").strip().rstrip("/")
    if supa_url and "dummy" not in supa_url.lower():
        return f"{supa_url}/auth/v1"
    return None


def _get_expected_jwt_audience() -> str:
    return (os.getenv("SUPABASE_JWT_AUDIENCE") or "authenticated").strip() or "authenticated"


def _b64url_decode(segment: str) -> bytes:
    pad = "=" * ((4 - len(segment) % 4) % 4)
    return base64.urlsafe_b64decode(segment + pad)


def _decode_hs256_jwt(
    token: str,
    secret: Optional[str],
    verify_signature: bool = True,
    expected_audience: Optional[str] = "authenticated",
    expected_issuer: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Decodes and verifies an HS256 JWT. Validates signature, expiration (required when
    verifying signature), not-before, audience, issuer (when configured), subject, and role.
    """
    try:
        import jwt  # type: ignore

        options: Dict[str, Any] = {
            "verify_signature": verify_signature,
            "verify_exp": True,
            "verify_nbf": True,
            "verify_aud": bool(verify_signature and expected_audience),
            "verify_iss": bool(verify_signature and expected_issuer),
        }
        if verify_signature:
            options["require"] = ["exp", "sub", "aud"]
            payload = jwt.decode(
                token,
                secret,
                algorithms=["HS256"],
                audience=expected_audience if expected_audience else None,
                issuer=expected_issuer if expected_issuer else None,
                options=options,
            )
        else:
            payload = jwt.decode(
                token,
                options={"verify_signature": False, "verify_exp": True},
                algorithms=["HS256"],
            )
    except ImportError:
        parts = token.split(".")
        if len(parts) != 3:
            raise ValueError("Invalid JWT structure")

        header_b64, payload_b64, sig_b64 = parts
        header = json.loads(_b64url_decode(header_b64).decode("utf-8"))
        if header.get("alg") != "HS256":
            raise ValueError("Unsupported JWT algorithm")

        if verify_signature:
            if not secret:
                raise ValueError("JWT secret required")
            signing_input = f"{header_b64}.{payload_b64}".encode("ascii")
            expected_sig = hmac.new(secret.encode("utf-8"), signing_input, hashlib.sha256).digest()
            actual_sig = _b64url_decode(sig_b64)
            if not hmac.compare_digest(expected_sig, actual_sig):
                raise ValueError("Invalid JWT signature")

        payload = json.loads(_b64url_decode(payload_b64).decode("utf-8"))
        now = time.time()

        exp = payload.get("exp")
        if verify_signature and exp is None:
            raise ValueError("JWT missing required exp claim")
        if exp is not None and float(exp) < now:
            raise ValueError("JWT expired")

        nbf = payload.get("nbf")
        if nbf is not None and float(nbf) > now + 30:
            raise ValueError("JWT not yet valid")

        if verify_signature and expected_audience:
            aud = payload.get("aud")
            if isinstance(aud, list):
                if expected_audience not in aud:
                    raise ValueError("Invalid JWT audience")
            elif aud != expected_audience:
                raise ValueError("Invalid JWT audience")

        if verify_signature and expected_issuer:
            iss = (payload.get("iss") or "").rstrip("/")
            if iss != expected_issuer.rstrip("/"):
                raise ValueError("Invalid JWT issuer")

    if verify_signature:
        role = str(payload.get("role") or "").strip().lower()
        if role not in ALLOWED_JWT_ROLES:
            raise ValueError(f"Unsupported JWT role: {role or 'missing'}")

    return payload


def verify_auth_dependency(
    authorization: Optional[str] = Header(None),
    x_internal_service_key: Optional[str] = Header(None),
    x_admin_key: Optional[str] = Header(None),
    x_cron_secret: Optional[str] = Header(None),
) -> dict:
    is_prod = is_production_env()

    # 1. Administrator API Key (strictly via X-Admin-Key -> admin + global scopes)
    admin_key = (os.getenv("ADMIN_API_KEY") or "").strip()
    if x_admin_key:
        if admin_key and hmac.compare_digest(x_admin_key.strip(), admin_key):
            return {
                "user_id": "admin_service",
                "auth_method": "admin_api_key",
                "is_admin": True,
                "scopes": ["admin", "metrics:read", "history:global", "service:tenant_act"],
            }
        raise HTTPException(status_code=401, detail="Unauthorized: Invalid admin API key")

    # 2. Internal Service Key (strictly via X-Internal-Service-Key -> tenant-scoped proxy only)
    #    CRON_SECRET and ADMIN_API_KEY are never accepted here.
    internal_key = (os.getenv("INTERNAL_SERVICE_KEY") or "").strip()
    if x_internal_service_key:
        if internal_key and hmac.compare_digest(x_internal_service_key.strip(), internal_key):
            return {
                "user_id": "internal_service",
                "auth_method": "internal_service",
                "is_admin": False,
                "scopes": ["service:tenant_act"],
            }
        raise HTTPException(status_code=401, detail="Unauthorized: Invalid internal service key")

    # 3. Cron Secret (isolated strictly to cron execution scope)
    cron_secret = (os.getenv("CRON_SECRET") or "").strip()
    if x_cron_secret:
        if cron_secret and hmac.compare_digest(x_cron_secret.strip(), cron_secret):
            return {
                "user_id": "cron_service",
                "auth_method": "cron_service",
                "is_admin": False,
                "scopes": ["cron:execute"],
            }
        raise HTTPException(status_code=401, detail="Unauthorized: Invalid cron secret")

    # 4. Bearer Supabase User JWT
    if authorization and authorization.lower().startswith("bearer "):
        token = authorization[7:].strip()
        try:
            jwt_secret = (os.getenv("SUPABASE_JWT_SECRET") or "").strip()
            if not jwt_secret and is_prod:
                raise HTTPException(
                    status_code=500,
                    detail="Server configuration error: SUPABASE_JWT_SECRET is required for authenticated verification",
                )

            if jwt_secret:
                payload = _decode_hs256_jwt(
                    token,
                    jwt_secret,
                    verify_signature=True,
                    expected_audience=_get_expected_jwt_audience(),
                    expected_issuer=_get_expected_jwt_issuer(),
                )
                sub = str(payload.get("sub") or "").strip()
                if not sub:
                    raise HTTPException(status_code=401, detail="Invalid token: missing subject claim")
                role = str(payload.get("role") or "").strip().lower()
                admin_uid = (os.getenv("ADMIN_USER_ID") or "").strip()
                is_admin = bool(admin_uid and sub == admin_uid)
                scopes = ["tenant:self"]
                if is_admin:
                    scopes.extend(["admin", "metrics:read", "history:global"])
                return {
                    "user_id": sub,
                    "auth_method": "supabase_jwt_verified",
                    "role": role,
                    "is_admin": is_admin,
                    "scopes": scopes,
                }
            elif not is_prod:
                payload = _decode_hs256_jwt(
                    token,
                    secret=None,
                    verify_signature=False,
                    expected_audience=None,
                    expected_issuer=None,
                )
                sub = str(payload.get("sub") or "").strip()
                if sub:
                    admin_uid = (os.getenv("ADMIN_USER_ID") or "").strip()
                    is_admin = bool(admin_uid and sub == admin_uid)
                    scopes = ["tenant:self"]
                    if is_admin:
                        scopes.extend(["admin", "metrics:read", "history:global"])
                    return {
                        "user_id": sub,
                        "auth_method": "dev_unverified_jwt",
                        "role": str(payload.get("role") or "authenticated"),
                        "is_admin": is_admin,
                        "scopes": scopes,
                    }
        except HTTPException:
            raise
        except Exception:
            raise HTTPException(status_code=401, detail="Invalid or expired authentication token")

    # 5. Non-production local dev/pytest fallback when no auth header provided
    if not is_prod and (os.getenv("DISABLE_AUTH") == "1" or not authorization):
        return {
            "user_id": "dev_user",
            "auth_method": "development_bypass",
            "is_admin": False,
            "scopes": ["tenant:self", "service:tenant_act", "metrics:read", "history:global"],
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


def require_scope(*required_scopes: str):
    def _dep(auth: dict = Depends(verify_auth_dependency)) -> dict:
        if has_scope(auth, required_scopes):
            return auth
        raise HTTPException(
            status_code=403,
            detail=f"Forbidden: Required scope ({', '.join(required_scopes)}) missing",
        )

    return _dep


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

    if auth_method in ("internal_service", "admin_api_key") and has_scope(auth, ("service:tenant_act", "admin")):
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
