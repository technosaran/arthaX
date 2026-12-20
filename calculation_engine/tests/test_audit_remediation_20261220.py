import jwt
import pytest
from starlette.requests import Request

from calculation_engine.api.auth import (
    _get_delegation_signing_key,
    _verify_service_delegation_token,
    create_service_delegation_token,
)
from calculation_engine.api.rate_limit import extract_client_ip
from calculation_engine.bank_ingestion.base_adapter import extract_pdf_text_with_ocr_fallback
from calculation_engine.modules.goal_engine import GoalPlanningEngine


def test_goal_engine_handles_explicit_none_num_simulations():
    engine = GoalPlanningEngine()
    res = engine.calculate({
        "target_amount": 100000,
        "months_remaining": 12,
        "num_simulations": None,
        "random_seed": 42,
    })
    assert res["target_amount"] == 100000.0
    assert res["monte_carlo"]["num_simulations"] > 0


def test_delegation_token_requires_jti(monkeypatch):
    monkeypatch.setenv("SERVICE_DELEGATION_SECRET", "test-delegation-secret-at-least-32-chars")
    valid = create_service_delegation_token("user-1")
    assert _verify_service_delegation_token(valid) == "user-1"

    key = _get_delegation_signing_key()
    assert key is not None
    import time

    now = int(time.time())
    token_without_jti = jwt.encode(
        {
            "sub": "user-1",
            "iss": "arthax-nextjs",
            "aud": "arthax-calc-engine",
            "scope": "service:tenant_act",
            "iat": now,
            "exp": now + 60,
        },
        key,
        algorithm="HS256",
    )
    with pytest.raises(ValueError, match="jti"):
        _verify_service_delegation_token(token_without_jti)


def test_extract_client_ip_prefers_vercel_and_render_edge_hops(monkeypatch):
    scope_vercel = {
        "type": "http",
        "headers": [
            (b"x-vercel-forwarded-for", b"198.51.100.7"),
            (b"x-forwarded-for", b"1.2.3.4, 198.51.100.7"),
        ],
    }
    monkeypatch.setenv("VERCEL", "1")
    assert extract_client_ip(Request(scope_vercel)) == "198.51.100.7"

    monkeypatch.delenv("VERCEL", raising=False)
    monkeypatch.setenv("RENDER", "true")
    scope_render = {
        "type": "http",
        "headers": [(b"x-forwarded-for", b"1.2.3.4, 203.0.113.55")],
    }
    assert extract_client_ip(Request(scope_render)) == "203.0.113.55"


def test_ocr_fallback_clamps_dpi_on_oversized_mediabox():
    recorded_dpis = []

    class _Rect:
        width = 14400.0
        height = 14400.0

    class _FakePage:
        rect = _Rect()

        def get_text(self, textpage=None):
            if textpage is None:
                return ""
            return "Statement Transaction Line 1\nStatement Transaction Line 2\nTotal Debit 500.00"

        def get_textpage_ocr(self, language="eng", dpi=150):
            recorded_dpis.append(dpi)
            return object()

    class _FakeDoc:
        page_count = 1

        def __getitem__(self, idx):
            return _FakePage()

    text, is_ocr, _conf = extract_pdf_text_with_ocr_fallback(_FakeDoc(), dpi=150)
    assert is_ocr is True
    assert "Statement Transaction" in text
    assert recorded_dpis and recorded_dpis[0] < 150
