"""
Shared FastAPI Authentication & Tenant Authorization Helpers.
Ensures route handlers bind user_id strictly to verified JWT claims and only allow
header/payload user_id overrides for verified internal service-key callers.
"""

import base64
import hashlib
import hmac
import json
import os
import time
from typing import Any, Dict, Optional
from fastapi import Depends, Header, HTTPException


def is_production_env() -> bool:
    return (
        os.getenv("NODE_ENV") == "production"
        or os.getenv("VERCEL_ENV") in ("production", "preview")
    )


def _b64url_decode(segment: str) -> bytes:
    pad = "=" * ((4 - len(segment) % 4) % 4)
    return base64.urlsafe_b64decode(segment + pad)


def _decode_hs256_jwt(
    token: str,
    secret: Optional[str],
    verify_signature: bool = True,
    expected_audience: Optional[str] = "authenticated",
) -> Dict[str, Any]:
    """
    Decodes and verifies an HS256 JWT. Uses PyJWT when available and falls back to
    constant-time stdlib HMAC-SHA256 verification so cryptographic checks work reliably
    across all Python runtimes.
    """
    try:
        import jwt  # type: ignore

        if verify_signature:
            return jwt.decode(
                token,
                secret,
                algorithms=["HS256"],
                audience=expected_audience,
                options={"verify_exp": True, "verify_signature": True},
            )
        return jwt.decode(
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
        exp = payload.get("exp")
        if exp is not None and float(exp) < time.time():
            raise ValueError("JWT expired")

        if verify_signature and expected_audience:
            aud = payload.get("aud")
            if isinstance(aud, list):
                if expected_audience not in aud:
                    raise ValueError("Invalid JWT audience")
            elif aud != expected_audience:
                raise ValueError("Invalid JWT audience")

        return payload


def verify_auth_dependency(
    authorization: Optional[str] = Header(None),
    x_internal_service_key: Optional[str] = Header(None),
) -> dict:
    is_prod = is_production_env()

    valid_internal_keys = [
        k.strip()
        for k in (
            os.getenv("INTERNAL_SERVICE_KEY"),
            os.getenv("CRON_SECRET"),
            os.getenv("ADMIN_API_KEY"),
        )
        if k and k.strip()
    ]
    if x_internal_service_key and valid_internal_keys:
        provided = x_internal_service_key.strip()
        for key in valid_internal_keys:
            if hmac.compare_digest(provided, key):
                return {
                    "user_id": "internal_service",
                    "auth_method": "internal_service",
                    "is_admin": True,
                }

    if authorization and authorization.lower().startswith("bearer "):
        token = authorization[7:].strip()
        try:
            jwt_secret = os.getenv("SUPABASE_JWT_SECRET")
            if not jwt_secret and is_prod:
                raise HTTPException(
                    status_code=500,
                    detail="Server configuration error: SUPABASE_JWT_SECRET is required for authenticated verification",
                )

            if jwt_secret:
                payload = _decode_hs256_jwt(token, jwt_secret, verify_signature=True)
                sub = payload.get("sub")
                if not sub:
                    raise HTTPException(status_code=401, detail="Invalid token: missing subject claim")
                admin_uid = (os.getenv("ADMIN_USER_ID") or "").strip()
                return {
                    "user_id": str(sub),
                    "auth_method": "supabase_jwt_verified",
                    "is_admin": bool(admin_uid and str(sub) == admin_uid),
                }
            elif not is_prod:
                payload = _decode_hs256_jwt(token, secret=None, verify_signature=False, expected_audience=None)
                sub = payload.get("sub")
                if sub:
                    admin_uid = (os.getenv("ADMIN_USER_ID") or "").strip()
                    return {
                        "user_id": str(sub),
                        "auth_method": "dev_unverified_jwt",
                        "is_admin": bool(admin_uid and str(sub) == admin_uid),
                    }
        except HTTPException:
            raise
        except Exception:
            raise HTTPException(status_code=401, detail="Invalid or expired authentication token")

    if not is_prod and (os.getenv("DISABLE_AUTH") == "1" or not authorization):
        return {
            "user_id": "dev_user",
            "auth_method": "development_bypass",
            "is_admin": False,
        }

    raise HTTPException(
        status_code=401,
        detail="Unauthorized: Valid authentication token or service key required",
    )


def resolve_authorized_user_id(
    auth: dict,
    payload_user_id: Optional[str] = None,
    x_user_id: Optional[str] = None,
) -> Optional[str]:
    """
    Binds execution user_id strictly to authenticated identity.
    - Regular JWT users cannot spoof another user via X-User-Id or payload user_id.
    - Verified internal_service callers may specify a target user_id (without conflicting headers).
    """
    if x_user_id and payload_user_id and x_user_id != payload_user_id:
        raise HTTPException(status_code=403, detail="Forbidden: Conflicting user IDs supplied")

    auth_method = auth.get("auth_method")
    auth_uid = auth.get("user_id")

    if auth_method == "internal_service":
        return x_user_id or payload_user_id or auth_uid

    if auth_method == "development_bypass" and not is_production_env():
        return x_user_id or payload_user_id or auth_uid

    if x_user_id and x_user_id != auth_uid:
        raise HTTPException(status_code=403, detail="Forbidden: Cannot override authenticated user ID")
    if payload_user_id and payload_user_id != auth_uid:
        raise HTTPException(status_code=403, detail="Forbidden: Payload user_id does not match authenticated user")

    return auth_uid


def require_admin_or_service(auth: dict = Depends(verify_auth_dependency)) -> dict:
    """Restricts global dashboard metrics / unscoped administrative views."""
    auth_method = auth.get("auth_method")
    if auth_method == "internal_service" or auth.get("is_admin"):
        return auth
    if auth_method == "development_bypass" and not is_production_env():
        return auth
    raise HTTPException(status_code=403, detail="Forbidden: Administrator or internal service access required")
