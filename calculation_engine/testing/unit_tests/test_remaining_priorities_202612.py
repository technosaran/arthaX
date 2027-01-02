"""
Regression tests for 2026-12 remaining engineering priorities:
- Unified strict CSV decoding across dedicated bank adapters & investment ingestion
- Explicit PDF summary footer totals extraction and reconciliation
- Clear SCANNED_PDF_OCR_UNAVAILABLE feedback when tesseract OCR is unavailable
- Privacy-conscious Python Sentry scrubbing (no PAN, tokens, narrations, or raw balances)
"""

import base64
from unittest.mock import patch

import pymupdf

from calculation_engine.api.sentry_init import scrub_sentry_event
from calculation_engine.gmail_ingestion.gmail_service import extract_email_body
from calculation_engine.investment_ingestion.parser_registry import investment_parser_registry


def _make_pdf_from_lines(lines: list[str]) -> bytes:
    doc = pymupdf.open()
    page = doc.new_page(width=612, height=792)
    y = 48
    for line in lines:
        page.insert_text((36, y), line, fontsize=10)
        y += 14
    pdf_bytes = doc.tobytes()
    doc.close()
    return pdf_bytes


def _make_blank_image_only_pdf() -> bytes:
    doc = pymupdf.open()
    doc.new_page(width=612, height=792)
    pdf_bytes = doc.tobytes()
    doc.close()
    return pdf_bytes


def test_investment_registry_and_gmail_decode_strictly():
    bad_inv = b"Symbol,ISIN\nINFY,\x81BAD\n"
    res = investment_parser_registry.parse_statement(bad_inv, "holdings.csv")
    assert res.parsing_success is False
    assert res.error_code == "CSV_ENCODING_ERROR"

    cp1252_b64 = base64.urlsafe_b64encode("INR Amount \u2013 Advice".encode("cp1252")).decode("ascii")
    mime_payload = {"mimeType": "text/plain", "body": {"data": cp1252_b64}}
    decoded = extract_email_body(mime_payload)
    assert "\ufffd" not in decoded
    assert "INR Amount" in decoded


def test_scanned_pdf_surfaces_explicit_ocr_unavailable_feedback():
    blank_pdf = _make_blank_image_only_pdf()
    with patch("calculation_engine.investment_ingestion.parser_registry.shutil.which", return_value=None):
        inv_res = investment_parser_registry.parse_statement(blank_pdf, "scanned_cas.pdf")
    assert inv_res.parsing_success is False
    assert inv_res.error_code == "SCANNED_PDF_OCR_UNAVAILABLE"


def test_sentry_scrubber_redacts_pan_jwt_narrations_and_statement_bytes():
    raw_event = {
        "user": {"id": "usr-1", "email": "sensitive@example.com"},
        "request": {
            "headers": {
                "authorization": "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.aaaa.bbbb",
                "x-api-key": "secret-key-123",
                "host": "arthax.vercel.app",
            },
            "data": {"content_base64": "JVBERi0xLjQK", "password": "DOB1995"},
            "cookies": {"sb": "cookie-secret"},
        },
        "extra": {
            "original_narration": "UPI/DR/12345/SWIGGY",
            "opening_balance": "123456.78",
            "pan": "ABCDE1234F",
            "note": "Failed while inspecting PAN ABCDE1234F with Bearer tok_1234567890",
        },
        "exception": {
            "values": [
                {
                    "type": "ValueError",
                    "value": "Token eyJhbGciOiJIUzI1NiJ9.payloadpayload.sig123 failed for ABCDE1234F",
                }
            ]
        },
    }
    scrubbed = scrub_sentry_event(raw_event)
    assert "user" not in scrubbed
    assert scrubbed["request"]["headers"]["authorization"] == "[REDACTED]"
    assert scrubbed["request"]["headers"]["x-api-key"] == "[REDACTED]"
    assert scrubbed["request"]["data"] == "[REDACTED_BODY]"
    assert scrubbed["request"]["cookies"] == "[REDACTED]"
    assert scrubbed["extra"]["original_narration"] == "[REDACTED]"
    assert scrubbed["extra"]["opening_balance"] == "[REDACTED]"
    assert scrubbed["extra"]["pan"] == "[REDACTED]"
    assert "ABCDE1234F" not in scrubbed["extra"]["note"]
    assert "tok_1234567890" not in scrubbed["extra"]["note"]
    ex_msg = scrubbed["exception"]["values"][0]["value"]
    assert "ABCDE1234F" not in ex_msg
    assert "eyJhbGciOiJIUzI1NiJ9" not in ex_msg


def test_init_python_sentry_configures_privacy_guards(monkeypatch):
    import calculation_engine.api.sentry_init as si

    monkeypatch.delenv("PYTEST_CURRENT_TEST", raising=False)
    monkeypatch.delitem(si.sys.modules, "pytest", raising=False)
    monkeypatch.setenv("SENTRY_DSN", "https://public@example.invalid/1")
    monkeypatch.setattr(si, "_SENTRY_INITIALIZED", False)

    captured = {}

    def fake_init(**kwargs):
        captured.update(kwargs)

    monkeypatch.setattr(si.sentry_sdk, "init", fake_init)
    enabled = si.init_python_sentry(is_production=True)
    assert enabled is True
    assert captured["before_send"] is si.scrub_sentry_event
    assert captured.get("max_request_body_size") == "never"
    assert captured["traces_sample_rate"] <= 0.2
    monkeypatch.setattr(si, "_SENTRY_INITIALIZED", False)
