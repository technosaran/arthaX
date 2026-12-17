"""
Regression tests for 2026-12 remaining engineering priorities:
- Unified strict CSV decoding across dedicated bank adapters & investment ingestion
- Explicit PDF summary footer totals extraction and reconciliation
- Clear SCANNED_PDF_OCR_UNAVAILABLE feedback when tesseract OCR is unavailable
- Privacy-conscious Python Sentry scrubbing (no PAN, tokens, narrations, or raw balances)
"""

import base64
from decimal import Decimal
from unittest.mock import patch

import pymupdf

from calculation_engine.api.sentry_init import scrub_sentry_event
from calculation_engine.bank_ingestion.axis_adapter import AxisBankAdapter
from calculation_engine.bank_ingestion.base_adapter import extract_pdf_reported_summary_totals
from calculation_engine.bank_ingestion.gmail_service import extract_email_body
from calculation_engine.bank_ingestion.hdfc_adapter import HdfcBankAdapter
from calculation_engine.bank_ingestion.icici_adapter import IciciBankAdapter
from calculation_engine.bank_ingestion.indian_bank_adapter import IndianBankAdapter
from calculation_engine.bank_ingestion.kotak_adapter import KotakBankAdapter
from calculation_engine.bank_ingestion.parser_registry import parser_registry
from calculation_engine.bank_ingestion.sbi_adapter import SbiBankAdapter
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


def test_dedicated_bank_adapters_reject_corrupted_bytes_and_preserve_raw_metadata():
    adapters = [
        (AxisBankAdapter(), "axis.csv", "Tran Date,Particulars,Debit,Credit,Balance\n"),
        (HdfcBankAdapter(), "hdfc.csv", "Date,Narration,Chq/Ref No,Value Dt,Withdrawal Amt,Deposit Amt,Closing Balance\n"),
        (IciciBankAdapter(), "icici.csv", "Transaction Date,Value Date,Cheque Number,Transaction Remarks,Withdrawal Amount (INR ),Deposit Amount (INR ),Balance (INR )\n"),
        (KotakBankAdapter(), "kotak.csv", "Date,Description,Chq / Ref No,Debit,Credit,Balance\n"),
        (IndianBankAdapter(), "indian_bank.csv", "Date,Particulars,Cheque No,Withdrawals,Deposits,Balance\n"),
        (SbiBankAdapter(), "sbi.csv", "Txn Date,Description,Ref No,Debit,Credit,Balance\n"),
    ]

    for adapter, fname, header in adapters:
        # Undecodable cp1252 control byte 0x81 must NEVER silently produce U+FFFD replacement char
        malformed = (header + "01/04/2026,Bad ").encode("utf-8") + b"\x81" + b",100.00,,900.00\n"
        res = adapter.parse(malformed, fname)
        assert res.success is False
        assert "CSV_ENCODING_ERROR" in res.errors
        assert res.raw_metadata.get("original_bytes_b64") == base64.b64encode(malformed).decode("ascii")

        # Valid cp1252 narration with EN DASH (\u2013 -> 0x96 in cp1252) must decode cleanly without U+FFFD
        cp1252_payload = (header + "01/04/2026,Vendor \u2013 Coffee,100.00,,900.00\n").encode("cp1252")
        res_cp = adapter.parse(cp1252_payload, fname)
        assert res_cp.errors == [] or "CSV_ENCODING_ERROR" not in res_cp.errors
        assert res_cp.raw_metadata.get("source_encoding") == "cp1252"
        assert res_cp.raw_metadata.get("encoding_fallback_used") is True
        for tx in res_cp.transactions:
            assert "\ufffd" not in tx.original_narration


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


def test_extract_pdf_reported_summary_totals_and_symmetric_missing_row_detection():
    summary_text = (
        "HDFC BANK STATEMENT\n"
        "Opening Balance: 10,000.00\n"
        "Total Credits: 5,000.00\n"
        "Total Debits: 2,000.00\n"
        "Closing Balance: 13,000.00\n"
    )
    cr, dr = extract_pdf_reported_summary_totals(summary_text)
    assert cr == Decimal("5000.00")
    assert dr == Decimal("2000.00")

    zero_text = "Total Deposits: 0.00\nTotal Withdrawals: 0.00\n"
    z_cr, z_dr = extract_pdf_reported_summary_totals(zero_text)
    assert z_cr == Decimal("0.00")
    assert z_dr == Decimal("0.00")

    tabular_text = (
        "Statement Summary\n"
        "Opening Balance  Dr Count  Cr Count  Debits     Credits    Closing Bal\n"
        "10,000.00        1         1         1,200.00   3,500.00   12,300.00\n"
    )
    t_cr, t_dr = extract_pdf_reported_summary_totals(tabular_text)
    assert t_cr == Decimal("3500.00")
    assert t_dr == Decimal("1200.00")

    # SBI PDF where parsed transactions sum to +5000/-2000? Simulate missing equal +500 Cr & -500 Dr:
    # Net balance still reconciles (10000 + 4500 - 1500 == 13000), ONLY reported footer totals catch the omitted pair!
    pdf_bytes = _make_pdf_from_lines([
        "STATE BANK OF INDIA",
        "Account Number : 00000012345678901",
        "Opening Balance: 10,000.00",
        "02/04/2026 Salary Credit 4,500.00 14,500.00",
        "05/04/2026 ATM WDL 1,500.00 - 13,000.00",
        "Statement Summary",
        "Total Credits: 5,000.00",
        "Total Debits: 2,000.00",
        "Closing Balance: 13,000.00",
    ])
    parsed = SbiBankAdapter().parse(pdf_bytes, "sbi_footer_mismatch.pdf")
    assert parsed.metadata.reported_total_credits == Decimal("5000.00")
    assert parsed.metadata.reported_total_debits == Decimal("2000.00")
    assert parsed.success is False
    assert any("credit" in e.lower() or "debit" in e.lower() or "mismatch" in e.lower() for e in parsed.errors)


def test_scanned_pdf_surfaces_explicit_ocr_unavailable_feedback():
    blank_pdf = _make_blank_image_only_pdf()
    with patch("calculation_engine.bank_ingestion.parser_registry.shutil.which", return_value=None):
        with patch("calculation_engine.bank_ingestion.gemini_pdf_fallback.try_gemini_pdf_fallback", return_value=None):
            bank_res = parser_registry.parse_statement(blank_pdf, "scanned_bank.pdf")
    assert bank_res.success is False
    assert "SCANNED_PDF_OCR_UNAVAILABLE" in bank_res.errors
    assert bank_res.raw_metadata.get("ocr_available") is False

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
