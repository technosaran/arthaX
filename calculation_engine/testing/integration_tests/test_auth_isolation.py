"""
Integration Tests: FastAPI User Identity Binding & Multi-Tenant Isolation
Tests strict JWT subject enforcement across calculation routes, history, and validation endpoints.
"""

import base64
import hashlib
import hmac
import json
from datetime import datetime, timedelta, timezone
import pytest
from fastapi.testclient import TestClient

from api.index import app


TEST_JWT_SECRET = "test-supabase-jwt-secret-key-min-32-chars-long"


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _make_jwt(
    sub: str,
    secret: str = TEST_JWT_SECRET,
    *,
    role: str = "authenticated",
    aud: str = "authenticated",
    iss: str | None = None,
    exp_offset_sec: int | None = 3600,
) -> str:
    now = datetime.now(timezone.utc)
    header = _b64url(json.dumps({"alg": "HS256", "typ": "JWT"}, separators=(",", ":")).encode("utf-8"))
    claims: dict = {
        "sub": sub,
        "aud": aud,
        "role": role,
        "iat": int(now.timestamp()),
    }
    if exp_offset_sec is not None:
        claims["exp"] = int((now + timedelta(seconds=exp_offset_sec)).timestamp())
    if iss is not None:
        claims["iss"] = iss
    payload = _b64url(json.dumps(claims, separators=(",", ":")).encode("utf-8"))
    sig = _b64url(hmac.new(secret.encode("utf-8"), f"{header}.{payload}".encode("ascii"), hashlib.sha256).digest())
    return f"{header}.{payload}.{sig}"


@pytest.fixture
def client():
    return TestClient(app)


def test_two_user_jwt_history_and_spoofing_isolation(client, monkeypatch):
    monkeypatch.setenv("SUPABASE_JWT_SECRET", TEST_JWT_SECRET)
    monkeypatch.setenv("SUPABASE_JWT_ISSUER", "https://example.supabase.co/auth/v1")
    monkeypatch.setenv("NODE_ENV", "production")

    token_a = _make_jwt("user-alpha-111", iss="https://example.supabase.co/auth/v1")
    token_b = _make_jwt("user-beta-222", iss="https://example.supabase.co/auth/v1")

    # Seed one calculation each for User A and User B using their respective valid JWTs
    res_seed_a = client.post(
        "/api/calculations/expenses",
        headers={"Authorization": f"Bearer {token_a}"},
        json={"transactions": [{"id": "a1", "title": "Alpha Coffee", "amount": 150.0, "category": "Food"}]},
    )
    assert res_seed_a.status_code == 200

    res_seed_b = client.post(
        "/api/calculations/expenses",
        headers={"Authorization": f"Bearer {token_b}"},
        json={"transactions": [{"id": "b1", "title": "Beta Secret Expense", "amount": 9500.0, "category": "Rent"}]},
    )
    assert res_seed_b.status_code == 200

    # 1. User A requests own history -> 200
    own_hist = client.get(
        "/api/calculations/history?user_id=user-alpha-111",
        headers={"Authorization": f"Bearer {token_a}"},
    )
    assert own_hist.status_code == 200
    assert len(own_hist.json()["history"]) >= 1
    assert all(item["user_id"] == "user-alpha-111" for item in own_hist.json()["history"])

    # 2. User A requests User B history via query param -> 403
    spoof_query = client.get(
        "/api/calculations/history?user_id=user-beta-222",
        headers={"Authorization": f"Bearer {token_a}"},
    )
    assert spoof_query.status_code == 403

    # 3. User A sends User B's X-User-Id header -> 403 (history and calculation POST)
    spoof_header_hist = client.get(
        "/api/calculations/history",
        headers={"Authorization": f"Bearer {token_a}", "X-User-Id": "user-beta-222"},
    )
    assert spoof_header_hist.status_code == 403

    spoof_header_post = client.post(
        "/api/calculations/expenses",
        headers={"Authorization": f"Bearer {token_a}", "X-User-Id": "user-beta-222"},
        json={"transactions": [{"id": "x1", "title": "Spoof", "amount": 100.0, "category": "Food"}]},
    )
    assert spoof_header_post.status_code == 403

    spoof_payload_post = client.post(
        "/api/calculations/expenses",
        headers={"Authorization": f"Bearer {token_a}"},
        json={
            "user_id": "user-beta-222",
            "transactions": [{"id": "x2", "title": "Spoof Payload", "amount": 100.0, "category": "Food"}],
        },
    )
    assert spoof_payload_post.status_code == 403

    # 4. User A omits user ID -> Only User A's data returned (never global / User B)
    omitted_uid_hist = client.get(
        "/api/calculations/history",
        headers={"Authorization": f"Bearer {token_a}"},
    )
    assert omitted_uid_hist.status_code == 200
    rows = omitted_uid_hist.json()["history"]
    assert len(rows) >= 1
    assert all(r["user_id"] == "user-alpha-111" for r in rows)
    assert not any(r["user_id"] == "user-beta-222" for r in rows)

    # 5. Unauthenticated request -> 401
    unauth_hist = client.get("/api/calculations/history")
    assert unauth_hist.status_code == 401
    unauth_post = client.post("/api/calculations/expenses", json={"transactions": []})
    assert unauth_post.status_code == 401

    # 6. Regular user cannot read global validation metrics -> 403
    reg_val = client.get(
        "/api/calculations/validation",
        headers={"Authorization": f"Bearer {token_a}"},
    )
    assert reg_val.status_code == 403

    # 7. Scope separation: INTERNAL_SERVICE_KEY vs SERVICE_DELEGATION_SECRET vs CRON_SECRET vs ADMIN_API_KEY
    monkeypatch.setenv("INTERNAL_SERVICE_KEY", "test-internal-key-secret")
    monkeypatch.setenv("SERVICE_DELEGATION_SECRET", "test-distinct-delegation-secret-32b")
    monkeypatch.setenv("CRON_SECRET", "test-cron-secret")
    monkeypatch.setenv("ADMIN_API_KEY", "test-admin-api-key")

    # CRON_SECRET cannot impersonate internal service or read validation/history or invoke calculation endpoints
    assert (
        client.get("/api/calculations/validation", headers={"X-Internal-Service-Key": "test-cron-secret"}).status_code
        == 401
    )
    assert client.get("/api/calculations/validation", headers={"X-Cron-Secret": "test-cron-secret"}).status_code == 403
    assert client.get("/api/calculations/history", headers={"X-Cron-Secret": "test-cron-secret"}).status_code == 403
    assert (
        client.post(
            "/api/calculations/expenses",
            headers={"X-Cron-Secret": "test-cron-secret", "X-User-Id": "user-alpha-111"},
            json={"transactions": []},
        ).status_code
        == 403
    )

    # INTERNAL_SERVICE_KEY requires signed short-lived per-user delegation token;
    # static key alone cannot query validation, global history, or impersonate a tenant!
    from calculation_engine.api.auth import create_service_delegation_token

    assert (
        client.get("/api/calculations/validation", headers={"X-Internal-Service-Key": "test-internal-key-secret"}).status_code
        == 403
    )
    assert (
        client.get("/api/calculations/history", headers={"X-Internal-Service-Key": "test-internal-key-secret"}).status_code
        == 403
    )
    # Bare INTERNAL_SERVICE_KEY + X-User-Id without signed delegation token -> 403
    assert (
        client.get(
            "/api/calculations/history?user_id=user-alpha-111",
            headers={"X-Internal-Service-Key": "test-internal-key-secret", "X-User-Id": "user-alpha-111"},
        ).status_code
        == 403
    )
    assert (
        client.post(
            "/api/calculations/expenses",
            headers={"X-Internal-Service-Key": "test-internal-key-secret", "X-User-Id": "user-beta-222"},
            json={"user_id": "user-beta-222", "transactions": []},
        ).status_code
        == 403
    )

    # Signed delegation token bound to user-alpha-111 works ONLY for user-alpha-111
    alpha_delegation = create_service_delegation_token("user-alpha-111")
    scoped_svc_hist = client.get(
        "/api/calculations/history?user_id=user-alpha-111",
        headers={
            "X-Internal-Service-Key": "test-internal-key-secret",
            "X-Service-Delegation-Token": alpha_delegation,
            "X-User-Id": "user-alpha-111",
        },
    )
    assert scoped_svc_hist.status_code == 200
    assert all(r["user_id"] == "user-alpha-111" for r in scoped_svc_hist.json()["history"])

    # Delegation token signed with INTERNAL_SERVICE_KEY instead of SERVICE_DELEGATION_SECRET is rejected (401)
    forged_with_internal_key = create_service_delegation_token("user-alpha-111", "test-internal-key-secret")
    assert (
        client.get(
            "/api/calculations/history?user_id=user-alpha-111",
            headers={
                "X-Internal-Service-Key": "test-internal-key-secret",
                "X-Service-Delegation-Token": forged_with_internal_key,
                "X-User-Id": "user-alpha-111",
            },
        ).status_code
        == 401
    )

    # Replaying the exact same delegation token is rejected (401)
    assert (
        client.get(
            "/api/calculations/history?user_id=user-alpha-111",
            headers={
                "X-Internal-Service-Key": "test-internal-key-secret",
                "X-Service-Delegation-Token": alpha_delegation,
                "X-User-Id": "user-alpha-111",
            },
        ).status_code
        == 401
    )

    # Cannot use fresh user-alpha-111 delegation token to access user-beta-222 (403)
    alpha_delegation_2 = create_service_delegation_token("user-alpha-111")
    assert (
        client.post(
            "/api/calculations/expenses",
            headers={
                "X-Internal-Service-Key": "test-internal-key-secret",
                "X-Service-Delegation-Token": alpha_delegation_2,
                "X-User-Id": "user-beta-222",
            },
            json={"user_id": "user-beta-222", "transactions": []},
        ).status_code
        == 403
    )

    # Tampered or expired delegation token -> 401
    expired_delegation = create_service_delegation_token("user-alpha-111", ttl_seconds=-30)
    # Manually build an expired JWT cleanly for verification
    import base64 as _b64, hmac as _hmac, hashlib as _hl, json as _json, time as _time
    _dk = _hmac.new(b"test-distinct-delegation-secret-32b", b"arthax-service-delegation-v1", _hl.sha256).digest()
    _hb = _b64.urlsafe_b64encode(b'{"alg":"HS256","typ":"JWT"}').rstrip(b"=").decode("ascii")
    _pb = _b64.urlsafe_b64encode(
        _json.dumps({
            "sub": "user-alpha-111",
            "iss": "arthax-nextjs",
            "aud": "arthax-calc-engine",
            "scope": "service:tenant_act",
            "iat": int(_time.time()) - 300,
            "exp": int(_time.time()) - 60,
        }).encode("utf-8")
    ).rstrip(b"=").decode("ascii")
    _sb = _b64.urlsafe_b64encode(_hmac.new(_dk, f"{_hb}.{_pb}".encode("ascii"), _hl.sha256).digest()).rstrip(b"=").decode("ascii")
    _expired_jwt = f"{_hb}.{_pb}.{_sb}"
    assert (
        client.get(
            "/api/calculations/history?user_id=user-alpha-111",
            headers={
                "X-Internal-Service-Key": "test-internal-key-secret",
                "X-Service-Delegation-Token": _expired_jwt,
            },
        ).status_code
        == 401
    )
    assert alpha_delegation != expired_delegation

    # ADMIN_API_KEY grants access to validation metrics and global history
    assert client.get("/api/calculations/validation", headers={"X-Admin-Key": "test-admin-api-key"}).status_code == 200
    assert client.get("/api/calculations/history", headers={"X-Admin-Key": "test-admin-api-key"}).status_code == 200


def test_jwt_strict_claims_and_all_routes_require_auth(client, monkeypatch):
    monkeypatch.setenv("SUPABASE_JWT_SECRET", TEST_JWT_SECRET)
    monkeypatch.setenv("SUPABASE_JWT_ISSUER", "https://example.supabase.co/auth/v1")
    monkeypatch.setenv("NODE_ENV", "production")

    valid_tok = _make_jwt("user-alpha-111", iss="https://example.supabase.co/auth/v1")
    wrong_iss = _make_jwt("user-alpha-111", iss="https://evil.example.com/auth/v1")
    missing_iss = _make_jwt("user-alpha-111", iss=None)
    wrong_aud = _make_jwt("user-alpha-111", aud="anon", iss="https://example.supabase.co/auth/v1")
    anon_role = _make_jwt("user-alpha-111", role="anon", iss="https://example.supabase.co/auth/v1")
    no_exp = _make_jwt("user-alpha-111", exp_offset_sec=None, iss="https://example.supabase.co/auth/v1")
    expired = _make_jwt("user-alpha-111", exp_offset_sec=-120, iss="https://example.supabase.co/auth/v1")
    bad_sig = _make_jwt("user-alpha-111", secret="wrong-secret-000", iss="https://example.supabase.co/auth/v1")

    assert (
        client.get("/api/calculations/history", headers={"Authorization": f"Bearer {valid_tok}"}).status_code == 200
    )
    for bad in (wrong_iss, missing_iss, wrong_aud, anon_role, no_exp, expired, bad_sig):
        r = client.get("/api/calculations/history", headers={"Authorization": f"Bearer {bad}"})
        assert r.status_code == 401

    # Verify all non-health POST endpoints reject unauthenticated requests in production
    protected_posts = [
        ("/api/calculations/expenses", {"transactions": []}),
        ("/api/calculations/income", {"income_records": []}),
        ("/api/calculations/budget", {"budgets": [], "expenses": []}),
        ("/api/calculations/networth", {"accounts": []}),
        ("/api/calculations/investments", {"holdings": []}),
        ("/api/calculations/portfolio", {"holdings": []}),
        ("/api/calculations/reconciliation", {"accounts": [], "expenses": [], "income": []}),
        ("/api/calculations/tax", {"transactions": []}),
        ("/api/calculations/tax/regimes", {"gross_income": 1000000}),
        ("/api/calculations/portfolio-risk", {"holdings": []}),
        ("/api/calculations/debt", {"debts": []}),
        ("/api/calculations/goals", {"target_amount": 100000, "months_remaining": 12}),
        ("/api/calculations/fno", {"trades": []}),
        ("/api/calculations/health-score", {}),
        ("/api/calculations/forecast/cashflow", {}),
        ("/api/calculations/wealth-forecast", {}),
        ("/api/calculations/scenario-simulate", {}),
        ("/api/calculations/fixed-income", {"instruments": []}),
        ("/api/calculations/wealth-modules", {}),
        ("/api/transactions/classify", {"transactions": []}),
        ("/api/statements/parse", {"filename": "a.csv", "content_base64": "YQ=="}),
        ("/api/investments/parse-statement", {"filename": "a.csv", "content_base64": "YQ=="}),
        ("/api/statements/gmail/sync", {"access_token": "tok"}),
        ("/api/py/forecast/runway", {"liquid_cash": 1000, "monthly_expenses": [100]}),
        ("/api/py/categorize", {"title": "coffee"}),
        ("/api/py/analytics/anomalies", {"transactions": [{"amount": 100}]}),
        ("/api/py/analytics/recurring-predict", {"transactions": []}),
        ("/api/py/analytics/tax", {"realized_trades": []}),
    ]
    for path, body in protected_posts:
        assert client.post(path, json=body).status_code == 401

    # Health endpoint remains publicly accessible without auth even when NODE_ENV=production
    assert client.get("/api/calculations/health").status_code == 200
    assert client.get("/api/py/calculations/health").status_code == 200

    # Spoofed X-User-Id on /api/py/* endpoints is blocked with 403
    assert (
        client.post(
            "/api/py/forecast/runway",
            headers={"Authorization": f"Bearer {valid_tok}", "X-User-Id": "victim-999"},
            json={"liquid_cash": 1000, "monthly_expenses": [100]},
        ).status_code
        == 403
    )
