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


def _make_jwt(sub: str, secret: str = TEST_JWT_SECRET) -> str:
    now = datetime.now(timezone.utc)
    header = _b64url(json.dumps({"alg": "HS256", "typ": "JWT"}, separators=(",", ":")).encode("utf-8"))
    payload = _b64url(
        json.dumps(
            {
                "sub": sub,
                "aud": "authenticated",
                "role": "authenticated",
                "iat": int(now.timestamp()),
                "exp": int((now + timedelta(hours=1)).timestamp()),
            },
            separators=(",", ":"),
        ).encode("utf-8")
    )
    sig = _b64url(hmac.new(secret.encode("utf-8"), f"{header}.{payload}".encode("ascii"), hashlib.sha256).digest())
    return f"{header}.{payload}.{sig}"


@pytest.fixture
def client():
    return TestClient(app)


def test_two_user_jwt_history_and_spoofing_isolation(client, monkeypatch):
    monkeypatch.setenv("SUPABASE_JWT_SECRET", TEST_JWT_SECRET)
    monkeypatch.setenv("NODE_ENV", "production")

    token_a = _make_jwt("user-alpha-111")
    token_b = _make_jwt("user-beta-222")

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

    # 6. Regular user cannot read global validation metrics -> 403; internal service key -> 200
    reg_val = client.get(
        "/api/calculations/validation",
        headers={"Authorization": f"Bearer {token_a}"},
    )
    assert reg_val.status_code == 403

    monkeypatch.setenv("INTERNAL_SERVICE_KEY", "test-internal-key-secret")
    svc_val = client.get(
        "/api/calculations/validation",
        headers={"X-Internal-Service-Key": "test-internal-key-secret"},
    )
    assert svc_val.status_code == 200
