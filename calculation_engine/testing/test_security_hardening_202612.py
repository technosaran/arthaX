"""
Unit & Integration Tests for December 2026 Python Security Hardening:
1. Per-user / per-IP sliding-window rate limiting (Upstash Redis REST + thread-safe memory fallback)
2. Production CORS fallback excluding localhost origins
3. python_service/main.py reload default in production vs development
4. GenericCsvBankAdapter max row-count cap & CSV formula injection neutralization
5. Calculation audit spool private directory (0o700) & file permissions (0o600)
6. requirements.txt explicit certifi dependency
7. PyJWT HS256 & RS256/ES256 JWKS verification + invalid signature/alg rejection
"""

import base64
from concurrent.futures import ThreadPoolExecutor
from decimal import Decimal
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import stat
import threading
import time
import anyio
from cryptography.hazmat.primitives.asymmetric import ec, rsa
import jwt
import pytest
from fastapi.testclient import TestClient

from api.index import app, build_allowed_origins, _preauth_ip_rate_limit_middleware
from calculation_engine.api.auth import (
    _decode_supabase_jwt,
    _verify_service_delegation_token,
    create_service_delegation_token,
    reset_jwks_client_cache,
)
from calculation_engine.api.rate_limit import (
    _InMemorySlidingWindowStore,
    check_rate_limit,
    reset_rate_limiter_for_testing,
)
from calculation_engine.audit import calculation_logger
from calculation_engine.bank_ingestion import generic_csv_adapter
from calculation_engine.bank_ingestion.generic_csv_adapter import (
    GenericCsvBankAdapter,
    MAX_CSV_ROWS,
)
import python_service.main as py_main


@pytest.fixture(autouse=True)
def _clean_rate_limiter():
    reset_rate_limiter_for_testing()
    yield
    reset_rate_limiter_for_testing()


class _DummyHTTPResp:
    def __init__(self, status: int = 200, body: str = ""):
        self.status = status
        self._body = body.encode("utf-8")

    def read(self):
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


# ---------------------------------------------------------------------------
# 1. Sliding-Window Rate Limiting Tests
# ---------------------------------------------------------------------------
def test_in_memory_sliding_window_thread_safe_and_expires():
    store = _InMemorySlidingWindowStore()
    now = 1_700_000_000.0

    with ThreadPoolExecutor(max_workers=10) as pool:
        results = list(
            pool.map(
                lambda _: store.consume("user:goals:u1", limit=10, window_seconds=60, now=now),
                range(20),
            )
        )

    allowed = [r for r in results if r.allowed]
    blocked = [r for r in results if not r.allowed]
    assert len(allowed) == 10
    assert len(blocked) == 10
    assert all(r.backend == "memory" for r in results)
    assert all(r.retry_after >= 1 for r in blocked)

    # After sliding window elapses, requests are allowed again
    after_window = store.consume("user:goals:u1", limit=10, window_seconds=60, now=now + 60.1)
    assert after_window.allowed is True
    assert after_window.remaining == 9


def test_upstash_redis_sliding_window_and_memory_fallback(monkeypatch):
    monkeypatch.setenv("ARTHAX_RATE_LIMIT_TEST_REDIS_ENABLED", "1")
    monkeypatch.setenv("UPSTASH_REDIS_REST_URL", "https://mock-redis.upstash.io")
    monkeypatch.setenv("UPSTASH_REDIS_REST_TOKEN", "test-redis-token")

    redis_calls = []
    mode = {"fail": False, "count": 0}

    def fake_urlopen(req, timeout=1.0):
        cmd = json.loads(req.data.decode("utf-8"))
        redis_calls.append(cmd)
        if mode["fail"]:
            raise RuntimeError("Redis connection timeout")
        assert cmd[0] == "EVAL"
        limit = int(cmd[6])
        now_ms = int(cmd[4])
        mode["count"] += 1
        if mode["count"] > limit:
            return _DummyHTTPResp(200, json.dumps({"result": [0, limit, now_ms - 5000]}))
        return _DummyHTTPResp(200, json.dumps({"result": [1, mode["count"], now_ms]}))

    monkeypatch.setattr("urllib.request.urlopen", fake_urlopen)

    d1 = check_rate_limit("user:parse:u1", limit=2, window_seconds=60, now=1000.0)
    d2 = check_rate_limit("user:parse:u1", limit=2, window_seconds=60, now=1001.0)
    d3 = check_rate_limit("user:parse:u1", limit=2, window_seconds=60, now=1002.0)

    assert d1.allowed is True and d1.backend == "redis" and d1.remaining == 1
    assert d2.allowed is True and d2.backend == "redis" and d2.remaining == 0
    assert d3.allowed is False and d3.backend == "redis" and d3.retry_after >= 1
    assert len(redis_calls) == 3

    # Transient Redis outage falls back cleanly to in-memory store
    mode["fail"] = True
    fallback = check_rate_limit("user:parse:u2", limit=2, window_seconds=60, now=1003.0)
    assert fallback.allowed is True
    assert fallback.backend == "memory"


def test_preauth_ip_rate_limit_middleware_offloads_redis_off_event_loop(monkeypatch):
    monkeypatch.setenv("ARTHAX_RATE_LIMIT_TEST_REDIS_ENABLED", "1")
    monkeypatch.setenv("UPSTASH_REDIS_REST_URL", "https://mock-redis.upstash.io")
    monkeypatch.setenv("UPSTASH_REDIS_REST_TOKEN", "test-redis-token")
    monkeypatch.setenv("ARTHAX_RATE_LIMIT_GLOBAL_IP_MAX", "1")

    observed_threads = []
    call_count = {"n": 0}

    def fake_urlopen(req, timeout=1.0):
        observed_threads.append(threading.get_ident())
        cmd = json.loads(req.data.decode("utf-8"))
        now_ms = int(cmd[4])
        call_count["n"] += 1
        if call_count["n"] > 1:
            return _DummyHTTPResp(200, json.dumps({"result": [0, 1, now_ms - 5000]}))
        return _DummyHTTPResp(200, json.dumps({"result": [1, 1, now_ms]}))

    monkeypatch.setattr("urllib.request.urlopen", fake_urlopen)

    from starlette.requests import Request as StarletteRequest
    from starlette.responses import Response as StarletteResponse

    async def _run():
        loop_thread = threading.get_ident()
        scope = {
            "type": "http",
            "method": "GET",
            "path": "/api/calculations/expenses",
            "headers": [],
            "client": ("198.51.100.42", 12345),
        }
        req = StarletteRequest(scope)

        async def _next(_req):
            return StarletteResponse("ok", status_code=200)

        res1 = await _preauth_ip_rate_limit_middleware(req, _next)
        res2 = await _preauth_ip_rate_limit_middleware(req, _next)
        return loop_thread, res1, res2

    loop_thread, res1, res2 = anyio.run(_run)
    assert res1.status_code == 200
    assert res2.status_code == 429
    assert int(res2.headers["Retry-After"]) >= 1
    assert len(observed_threads) == 2
    assert all(tid != loop_thread for tid in observed_threads)


def test_fastapi_rate_limiting_across_expensive_and_calculation_routes(monkeypatch):
    monkeypatch.setenv("ARTHAX_RATE_LIMIT_STATEMENTS_PARSE_MAX", "2")
    monkeypatch.setenv("ARTHAX_RATE_LIMIT_INVESTMENTS_PARSE_MAX", "2")
    monkeypatch.setenv("ARTHAX_RATE_LIMIT_GMAIL_SYNC_MAX", "2")
    monkeypatch.setenv("ARTHAX_RATE_LIMIT_GOALS_MAX", "2")
    monkeypatch.setenv("ARTHAX_RATE_LIMIT_STANDARD_CALC_MAX", "3")

    client = TestClient(app)

    # 1. /statements/parse shares bucket across /api and /api/py prefixes
    bad_b64_payload = {"filename": "stmt.csv", "content_base64": "not-valid-base64!!!"}
    r1 = client.post("/api/statements/parse", json=bad_b64_payload)
    r2 = client.post("/api/py/statements/parse", json=bad_b64_payload)
    r3 = client.post("/api/statements/parse", json=bad_b64_payload)
    assert r1.status_code == 400
    assert r2.status_code == 400
    assert r3.status_code == 429
    assert int(r3.headers["Retry-After"]) >= 1
    assert r3.headers["X-RateLimit-Limit"] == "2"
    assert r3.headers["X-RateLimit-Remaining"] == "0"

    # 2. /investments/parse-statement is throttled
    assert client.post("/api/investments/parse-statement", json=bad_b64_payload).status_code == 400
    assert client.post("/api/py/investments/parse-statement", json=bad_b64_payload).status_code == 400
    assert client.post("/api/investments/parse-statement", json=bad_b64_payload).status_code == 429

    # 3. /statements/gmail/sync is throttled (ValueError on empty/invalid token -> 400, then 429)
    gmail_payload = {"access_token": ""}
    assert client.post("/api/statements/gmail/sync", json=gmail_payload).status_code in (400, 500)
    assert client.post("/api/statements/gmail/sync", json=gmail_payload).status_code in (400, 500)
    assert client.post("/api/statements/gmail/sync", json=gmail_payload).status_code == 429

    # 4. /calculations/goals per-user isolation: user_a throttled does not block user_b via proxy
    test_key = "test-rl-internal-key"
    delegation_secret = "test-rl-delegation-secret-distinct"
    monkeypatch.setenv("INTERNAL_SERVICE_KEY", test_key)
    monkeypatch.setenv("SERVICE_DELEGATION_SECRET", delegation_secret)
    tok_a = create_service_delegation_token("rl_user_a")
    tok_b = create_service_delegation_token("rl_user_b")
    goals_body = {"target_amount": 100000, "months_remaining": 12, "random_seed": 1}
    headers_b = {
        "X-Internal-Service-Key": test_key,
        "X-Service-Delegation-Token": tok_b,
        "X-User-Id": "rl_user_b",
    }

    g1 = client.post(
        "/api/calculations/goals",
        json=goals_body,
        headers={
            "X-Internal-Service-Key": test_key,
            "X-Service-Delegation-Token": tok_a,
            "X-User-Id": "rl_user_a",
        },
    )
    g2 = client.post(
        "/api/calculations/goals",
        json=goals_body,
        headers={
            "X-Internal-Service-Key": test_key,
            "X-Service-Delegation-Token": create_service_delegation_token("rl_user_a"),
            "X-User-Id": "rl_user_a",
        },
    )
    g3 = client.post(
        "/api/calculations/goals",
        json=goals_body,
        headers={
            "X-Internal-Service-Key": test_key,
            "X-Service-Delegation-Token": create_service_delegation_token("rl_user_a"),
            "X-User-Id": "rl_user_a",
        },
    )
    assert g1.status_code == 200
    assert g1.headers["X-RateLimit-Limit"] == "2"
    assert g2.status_code == 200
    assert g3.status_code == 429

    gb = client.post("/api/calculations/goals", json=goals_body, headers=headers_b)
    assert gb.status_code == 200

    # 5. Standard /calculations/* route is also rate limited
    exp_body = {"transactions": [{"id": "t1", "title": "Coffee", "amount": 100.0, "category": "Food"}]}
    for _ in range(3):
        assert client.post("/api/calculations/expenses", json=exp_body).status_code == 200
    assert client.post("/api/calculations/expenses", json=exp_body).status_code == 429


# ---------------------------------------------------------------------------
# 2. Production CORS Fallback Excludes Localhost
# ---------------------------------------------------------------------------
def test_prod_cors_excludes_localhost_fallbacks(monkeypatch):
    monkeypatch.delenv("ALLOWED_ORIGINS", raising=False)
    monkeypatch.delenv("NEXT_PUBLIC_APP_URL", raising=False)

    prod_origins = build_allowed_origins(is_prod=True)
    assert "http://localhost:3000" not in prod_origins
    assert "http://127.0.0.1:3000" not in prod_origins
    assert "https://arthax.vercel.app" in prod_origins

    dev_origins = build_allowed_origins(is_prod=False)
    assert "http://localhost:3000" in dev_origins
    assert "http://127.0.0.1:3000" in dev_origins
    assert "https://arthax.vercel.app" in dev_origins


# ---------------------------------------------------------------------------
# 3. python_service/main.py Reload Default in Production
# ---------------------------------------------------------------------------
def test_python_service_reload_defaults_false_in_prod(monkeypatch):
    monkeypatch.delenv("PYTHON_SERVICE_RELOAD", raising=False)
    monkeypatch.delenv("PYTEST_CURRENT_TEST", raising=False)
    monkeypatch.delenv("ARTHAX_ENV", raising=False)

    # Production environment defaults reload=False
    monkeypatch.setenv("NODE_ENV", "production")
    assert py_main.resolve_reload_enabled() is False

    # Explicit override still respected
    monkeypatch.setenv("PYTHON_SERVICE_RELOAD", "1")
    assert py_main.resolve_reload_enabled() is True

    # Development environment defaults reload=True
    monkeypatch.delenv("PYTHON_SERVICE_RELOAD", raising=False)
    monkeypatch.setenv("NODE_ENV", "development")
    assert py_main.resolve_reload_enabled() is True


def test_python_service_host_and_port_ignore_nextjs_dev_port(monkeypatch):
    monkeypatch.delenv("RENDER", raising=False)
    monkeypatch.delenv("RENDER_SERVICE_ID", raising=False)
    monkeypatch.delenv("PYTHON_SERVICE_HOST", raising=False)
    monkeypatch.delenv("PYTHON_SERVICE_PORT", raising=False)
    monkeypatch.delenv("PYTEST_CURRENT_TEST", raising=False)
    monkeypatch.delenv("VERCEL", raising=False)
    monkeypatch.delenv("VERCEL_ENV", raising=False)
    monkeypatch.setenv("ARTHAX_ENV", "development")
    monkeypatch.setenv("NODE_ENV", "development")
    monkeypatch.setenv("PORT", "3000")

    # Local dev must bind 127.0.0.1:8000 even if parent Next.js process passed PORT=3000
    assert py_main.resolve_service_host() == "127.0.0.1"
    assert py_main.resolve_service_port() == 8000

    # Explicit PYTHON_SERVICE_PORT overrides in local dev
    monkeypatch.setenv("PYTHON_SERVICE_PORT", "8123")
    assert py_main.resolve_service_port() == 8123

    # Render/production still honors platform PORT and 0.0.0.0
    monkeypatch.delenv("PYTHON_SERVICE_PORT", raising=False)
    monkeypatch.setenv("RENDER", "true")
    monkeypatch.setenv("PORT", "10000")
    assert py_main.resolve_service_host() == "0.0.0.0"
    assert py_main.resolve_service_port() == 10000


# ---------------------------------------------------------------------------
# 4. GenericCsvBankAdapter Row Cap & Formula Neutralization
# ---------------------------------------------------------------------------
def test_generic_csv_adapter_neutralizes_formula_injection_prefixes():
    csv_payload = (
        "Opening Balance: 10000.00\n"
        "Txn Date,Narration,Reference,Debit,Credit,Balance\n"
        "01/11/2026,=CMD|'/C calc'!A0,=HYPERLINK(\"http://evil\"),500.00,,9500.00\n"
        "02/11/2026,+SUM(1+1),+cmd|calc,100.00,,9400.00\n"
        "03/11/2026,-2+3+cmd,-REF100,,1000.00,10400.00\n"
        "04/11/2026,@SUM(A1:A2),@REF200,200.00,,10200.00\n"
        '05/11/2026,\t=1+1,"\r=2+2",200.00,,10000.00\n'
    ).encode("utf-8")

    res = GenericCsvBankAdapter().parse(csv_payload, "generic_formulas.csv")
    assert res.parsing_success is True
    assert len(res.transactions) == 5

    dangerous_prefixes = ("=", "+", "-", "@", "\t", "\r")
    for tx in res.transactions:
        assert not tx.original_narration.startswith(dangerous_prefixes)
        assert not tx.normalized_narration.startswith(dangerous_prefixes)
        if tx.transaction_reference:
            assert not tx.transaction_reference.startswith(dangerous_prefixes)
        for raw_cell in tx.raw_metadata["raw_row"]:
            assert not str(raw_cell).startswith(dangerous_prefixes)

    assert res.transactions[0].amount == Decimal("500.00")
    assert res.transactions[0].original_narration.startswith("CMD")


def test_generic_csv_adapter_enforces_max_row_count_cap(monkeypatch):
    assert MAX_CSV_ROWS == 50_000
    monkeypatch.setattr(generic_csv_adapter, "MAX_CSV_ROWS", 5)

    rows = ["Txn Date,Narration,Debit,Credit,Balance"]
    for i in range(6):
        rows.append(f"0{i + 1}/11/2026,Coffee {i + 1},100.00,,{9900 - i * 100}.00")
    csv_bytes = ("\n".join(rows)).encode("utf-8")

    res = GenericCsvBankAdapter().parse(csv_bytes, "too_many_rows.csv")
    assert res.success is False
    assert res.transactions == []
    assert "ROW_LIMIT_EXCEEDED" in res.errors
    assert any("maximum allowed limit" in err for err in res.errors)


# ---------------------------------------------------------------------------
# 5. Audit Spool Private Directory (0o700) & File Permissions (0o600)
# ---------------------------------------------------------------------------
def test_audit_spool_uses_private_dir_and_restricted_permissions(tmp_path, monkeypatch):
    monkeypatch.delenv("ARTHAX_AUDIT_SPOOL_PATH", raising=False)
    monkeypatch.setattr(calculation_logger.tempfile, "gettempdir", lambda: str(tmp_path))

    open_calls = []
    chmod_calls = []
    real_open = os.open
    real_chmod = os.chmod

    def spy_open(path, flags, mode=0o777, *args, **kwargs):
        open_calls.append((str(path), mode))
        return real_open(path, flags, mode, *args, **kwargs)

    def spy_chmod(path, mode, *args, **kwargs):
        chmod_calls.append((str(path), mode))
        return real_chmod(path, mode, *args, **kwargs)

    monkeypatch.setattr(calculation_logger.os, "open", spy_open)
    monkeypatch.setattr(calculation_logger.os, "chmod", spy_chmod)

    default_path = calculation_logger._get_spool_file_path()
    default_dir = os.path.dirname(default_path)
    assert os.path.dirname(default_dir) == str(tmp_path)
    assert os.path.basename(default_dir).startswith("arthax_audit_")

    calculation_logger._write_spool_records([
        {
            "calculation_id": "calc-perm-1",
            "user_id": "user-1",
            "calculation_type": "TAX",
            "version": "2.0.0",
            "status": "SUCCESS",
            "execution_time_ms": 1.2,
            "timestamp": "2026-12-14T00:00:00Z",
        }
    ])

    assert os.path.exists(default_path)
    assert any(mode == 0o600 and ".tmp." in p for p, mode in open_calls)
    assert (default_dir, 0o700) in chmod_calls
    assert (default_path, 0o600) in chmod_calls

    if os.name != "nt":
        assert stat.S_IMODE(os.stat(default_dir).st_mode) == 0o700
        assert stat.S_IMODE(os.stat(default_path).st_mode) == 0o600


# ---------------------------------------------------------------------------
# 6. requirements.txt Explicitly Includes certifi
# ---------------------------------------------------------------------------
def test_requirements_txt_includes_certifi():
    req_path = Path(__file__).resolve().parents[2] / "requirements.txt"
    content = req_path.read_text(encoding="utf-8")
    packages = [
        line.strip().split(">=")[0].split("==")[0].split("[")[0].lower()
        for line in content.splitlines()
        if line.strip() and not line.strip().startswith("#")
    ]
    assert "certifi" in packages


# ---------------------------------------------------------------------------
# 7. PyJWT HS256 & RS256/ES256 JWKS Verification & Algorithm Rejection
# ---------------------------------------------------------------------------
def _b64url_json(obj: dict) -> str:
    raw = json.dumps(obj, separators=(",", ":")).encode("utf-8")
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _start_jwks_server(jwks_payload: dict):
    class _JwksHandler(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path in ("/.well-known/jwks.json", "/auth/v1/.well-known/jwks.json"):
                body = json.dumps(jwks_payload).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(404)
            self.end_headers()

        def log_message(self, *args):
            pass

    server = HTTPServer(("127.0.0.1", 0), _JwksHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server


def test_pyjwt_hs256_strict_claims_and_alg_rejection(monkeypatch):
    secret = "test-pyjwt-hs256-secret-at-least-32-bytes!"
    issuer = "https://hs256.supabase.co/auth/v1"
    monkeypatch.setenv("NODE_ENV", "production")
    monkeypatch.setenv("SUPABASE_JWT_SECRET", secret)
    monkeypatch.setenv("SUPABASE_JWT_ISSUER", issuer)
    monkeypatch.delenv("SUPABASE_JWKS_URL", raising=False)
    monkeypatch.delenv("SUPABASE_URL", raising=False)
    monkeypatch.delenv("NEXT_PUBLIC_SUPABASE_URL", raising=False)

    now = int(time.time())
    valid_claims = {
        "sub": "user-hs256-1",
        "aud": "authenticated",
        "iss": issuer,
        "role": "authenticated",
        "iat": now,
        "nbf": now - 5,
        "exp": now + 600,
    }
    valid_token = jwt.encode(valid_claims, secret, algorithm="HS256")
    decoded = _decode_supabase_jwt(
        valid_token,
        jwt_secret=secret,
        expected_audience="authenticated",
        expected_issuer=issuer,
    )
    assert decoded["sub"] == "user-hs256-1"

    client = TestClient(app)
    ok_resp = client.get("/api/calculations/history", headers={"Authorization": f"Bearer {valid_token}"})
    assert ok_resp.status_code == 200

    # alg=none, unsupported HS512, wrong signature, future nbf, and bad role must all be rejected
    alg_none_token = f"{_b64url_json({'alg': 'none', 'typ': 'JWT'})}.{_b64url_json(valid_claims)}."
    hs512_secret = "test-pyjwt-hs512-secret-at-least-64-bytes-long-for-sha512-testing!"
    hs512_token = jwt.encode(valid_claims, hs512_secret, algorithm="HS512")
    wrong_sig_token = jwt.encode(valid_claims, "wrong-pyjwt-hs256-secret-32-bytes!", algorithm="HS256")
    future_nbf_token = jwt.encode({**valid_claims, "nbf": now + 300}, secret, algorithm="HS256")
    bad_role_token = jwt.encode({**valid_claims, "role": "anon"}, secret, algorithm="HS256")
    empty_sub_token = jwt.encode({**valid_claims, "sub": "   "}, secret, algorithm="HS256")

    for bad_token in (
        alg_none_token,
        hs512_token,
        wrong_sig_token,
        future_nbf_token,
        bad_role_token,
        empty_sub_token,
    ):
        with pytest.raises(Exception):
            _decode_supabase_jwt(
                bad_token,
                jwt_secret=secret,
                expected_audience="authenticated",
                expected_issuer=issuer,
            )
        resp = client.get("/api/calculations/history", headers={"Authorization": f"Bearer {bad_token}"})
        assert resp.status_code == 401


def test_pyjwt_rs256_and_es256_jwks_verification_and_confusion_rejection(monkeypatch):
    reset_jwks_client_cache()
    rsa_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    rogue_rsa_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    ec_key = ec.generate_private_key(ec.SECP256R1())

    rsa_jwk = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(rsa_key.public_key()))
    rsa_jwk["kid"] = "rsa-key-1"
    rsa_jwk["use"] = "sig"
    rsa_jwk["alg"] = "RS256"

    ec_jwk = json.loads(jwt.algorithms.ECAlgorithm.to_jwk(ec_key.public_key()))
    ec_jwk["kid"] = "ec-key-1"
    ec_jwk["use"] = "sig"
    ec_jwk["alg"] = "ES256"

    server = _start_jwks_server({"keys": [rsa_jwk, ec_jwk]})
    try:
        port = server.server_address[1]
        base_url = f"http://127.0.0.1:{port}"
        issuer = f"{base_url}/auth/v1"

        monkeypatch.setenv("NODE_ENV", "production")
        monkeypatch.delenv("SUPABASE_JWT_SECRET", raising=False)
        monkeypatch.delenv("SUPABASE_JWT_ISSUER", raising=False)
        monkeypatch.delenv("SUPABASE_JWKS_URL", raising=False)
        monkeypatch.delenv("NEXT_PUBLIC_SUPABASE_URL", raising=False)
        monkeypatch.setenv("SUPABASE_URL", base_url)

        now = int(time.time())
        base_claims = {
            "sub": "user-jwks-1",
            "aud": "authenticated",
            "iss": issuer,
            "role": "authenticated",
            "iat": now,
            "exp": now + 600,
        }

        rs256_token = jwt.encode(base_claims, rsa_key, algorithm="RS256", headers={"kid": "rsa-key-1"})
        es256_token = jwt.encode(
            {**base_claims, "sub": "user-jwks-ec-2"},
            ec_key,
            algorithm="ES256",
            headers={"kid": "ec-key-1"},
        )

        client = TestClient(app)

        # 1. Auto-discovered SUPABASE_URL -> <url>/auth/v1/.well-known/jwks.json + issuer
        r_rsa = client.get("/api/calculations/history", headers={"Authorization": f"Bearer {rs256_token}"})
        assert r_rsa.status_code == 200

        r_ec = client.get("/api/calculations/history", headers={"Authorization": f"Bearer {es256_token}"})
        assert r_ec.status_code == 200

        # 2. Explicit SUPABASE_JWKS_URL works as well
        monkeypatch.delenv("SUPABASE_URL", raising=False)
        monkeypatch.setenv("SUPABASE_JWKS_URL", f"{base_url}/.well-known/jwks.json")
        monkeypatch.setenv("SUPABASE_JWT_ISSUER", issuer)
        r_explicit = client.get("/api/calculations/history", headers={"Authorization": f"Bearer {rs256_token}"})
        assert r_explicit.status_code == 200

        # 3. Invalid signature (untrusted RSA key), unknown kid, wrong issuer, alg=none, and HS256 without secret
        untrusted_rsa = jwt.encode(base_claims, rogue_rsa_key, algorithm="RS256", headers={"kid": "rsa-key-1"})
        unknown_kid = jwt.encode(base_claims, rsa_key, algorithm="RS256", headers={"kid": "missing-kid"})
        wrong_iss = jwt.encode(
            {**base_claims, "iss": "https://evil.example.com/auth/v1"},
            rsa_key,
            algorithm="RS256",
            headers={"kid": "rsa-key-1"},
        )
        alg_none = f"{_b64url_json({'alg': 'none', 'typ': 'JWT'})}.{_b64url_json(base_claims)}."
        hs256_confusion = jwt.encode(
            base_claims,
            "some-arbitrary-hmac-secret-32-bytes!",
            algorithm="HS256",
        )

        for bad in (untrusted_rsa, unknown_kid, wrong_iss, alg_none, hs256_confusion):
            r_bad = client.get("/api/calculations/history", headers={"Authorization": f"Bearer {bad}"})
            assert r_bad.status_code == 401
    finally:
        reset_jwks_client_cache()
        server.shutdown()
        server.server_close()


def test_pyjwt_service_delegation_roundtrip_and_rejections(monkeypatch):
    monkeypatch.setenv("INTERNAL_SERVICE_KEY", "test-delegation-internal-key-32b")
    monkeypatch.delenv("SERVICE_DELEGATION_SECRET", raising=False)
    # Without distinct SERVICE_DELEGATION_SECRET, must NOT fall back to INTERNAL_SERVICE_KEY
    assert create_service_delegation_token("tenant-123", ttl_seconds=60) == ""
    with pytest.raises(ValueError, match="Service delegation signing secret unavailable"):
        _verify_service_delegation_token("a.b.c")

    monkeypatch.setenv("SERVICE_DELEGATION_SECRET", "test-distinct-delegation-secret-32b")
    tok = create_service_delegation_token("tenant-123", ttl_seconds=60)
    assert tok
    assert _verify_service_delegation_token(tok) == "tenant-123"
    with pytest.raises(ValueError):
        _verify_service_delegation_token(tok)

    # Tampered signature and alg=none must fail
    tampered = tok[:-4] + ("aaaa" if not tok.endswith("aaaa") else "bbbb")
    with pytest.raises(Exception):
        _verify_service_delegation_token(tampered)

    alg_none = f"{_b64url_json({'alg': 'none', 'typ': 'JWT'})}.{_b64url_json({'sub': 'tenant-123', 'iss': 'arthax-nextjs', 'aud': 'arthax-calc-engine', 'scope': 'service:tenant_act', 'iat': int(time.time()), 'exp': int(time.time()) + 60})}."
    with pytest.raises(Exception):
        _verify_service_delegation_token(alg_none)


def test_sensitive_rate_limit_policies_fail_closed_when_redis_errors(monkeypatch):
    from calculation_engine.api import rate_limit as rl_mod

    gmail_policy = rl_mod.resolve_rate_limit_policy("/api/py/statements/gmail/sync")
    parse_policy = rl_mod.resolve_rate_limit_policy("/api/py/statements/parse")
    calc_policy = rl_mod.resolve_rate_limit_policy("/api/py/calculations/expenses")
    assert gmail_policy.fail_closed_when_redis_unavailable is True
    assert parse_policy.fail_closed_when_redis_unavailable is True
    assert calc_policy.fail_closed_when_redis_unavailable is False

    # Simulate Upstash configured in production, but returning None (network/timeout failure)
    monkeypatch.setattr(rl_mod, "_get_upstash_redis_creds", lambda: ("https://redis.example.com", "tok"))
    monkeypatch.setattr(rl_mod, "_consume_upstash_redis", lambda *args, **kwargs: None)

    fail_closed_decision = rl_mod.check_rate_limit("user:gmail_sync:u1", 10, 60, fail_closed=True)
    assert fail_closed_decision.allowed is False
    assert fail_closed_decision.backend == "fail_closed"

    fail_open_decision = rl_mod.check_rate_limit("user:calculations_standard:u1", 120, 60, fail_closed=False)
    assert fail_open_decision.allowed is True
    assert fail_open_decision.backend == "memory"
