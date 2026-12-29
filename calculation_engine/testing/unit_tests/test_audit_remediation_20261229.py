from decimal import Decimal
import json
from unittest.mock import MagicMock, patch

from calculation_engine.bank_ingestion.credit_card_adapter import (
    CreditCardStatementAdapter,
    validate_credit_card_math,
)
from calculation_engine.bank_ingestion.gemini_pdf_fallback import try_gemini_pdf_fallback
from calculation_engine.bank_ingestion.generic_pdf_adapter import GenericPdfBankAdapter
from calculation_engine.bank_ingestion.xlsx_reader import _parse_xml_safe
from calculation_engine.modules.tax_engine import TaxEngine


def test_credit_card_adapter_missing_tad_requires_review_and_tight_tolerance():
    res_missing = validate_credit_card_math(
        Decimal("1000.00"),
        Decimal("500.00"),
        Decimal("200.00"),
        None,
        transaction_count=2,
        opening_balance_source="EXPLICIT",
    )
    assert res_missing.is_valid is False
    assert res_missing.reconciliation_tier == "REVIEW_REQUIRED"
    assert "CREDIT_CARD_TAD_MISSING" in res_missing.errors

    res_mismatch = validate_credit_card_math(
        Decimal("1000.00"),
        Decimal("500.00"),
        Decimal("200.00"),
        Decimal("1300.50"),
        transaction_count=2,
    )
    assert res_mismatch.is_valid is False
    assert "CREDIT_CARD_TAD_MISMATCH" in res_mismatch.errors

    csv_bytes = (
        "Credit Card Statement\n"
        "Previous Balance: 0.00\n"
        "Date,Description,Amount,Type\n"
        "2026-12-01,SWIGGY,450.00,DR\n"
    ).encode("utf-8")
    adapter = CreditCardStatementAdapter()
    parsed = adapter.parse(csv_bytes, "credit_card_dec.csv")
    assert parsed.success is False
    assert parsed.status == "REVIEW_REQUIRED"
    assert "CREDIT_CARD_TAD_MISSING" in parsed.errors


def test_gemini_fallback_missing_balances_cannot_auto_reconcile():
    import pymupdf

    pdf = pymupdf.open()
    page = pdf.new_page()
    page.insert_text((72, 72), "Scanned Statement Mock")
    pdf_bytes = pdf.tobytes()
    pdf.close()

    payload = {
        "bank_name": "HDFC",
        "period_start": "2026-11-01",
        "period_end": "2026-11-30",
        "transactions": [
            {"date": "2026-11-05", "direction": "DEBIT", "amount": 500.0, "narration": "ATM"},
            {"date": "2026-11-06", "direction": "CREDIT", "amount": 500.0, "narration": "REFUND"},
        ],
    }
    mock_resp = MagicMock()
    mock_resp.status_code = 200
    mock_resp.json.return_value = {
        "candidates": [{"content": {"parts": [{"text": json.dumps(payload)}]}}]
    }
    with patch.dict("os.environ", {"GEMINI_API_KEY": "test-key"}), patch("httpx.Client") as mc:
        mc.return_value.__enter__.return_value.post.return_value = mock_resp
        res = try_gemini_pdf_fallback(pdf_bytes, "scan.pdf", "h1")
        assert res is not None
        assert res.validation_passed is False
        assert res.import_eligible is False
        assert res.reconciliation_status == "REVIEW_REQUIRED"
        assert "MISSING_EXPLICIT_BALANCES" in res.errors


def test_generic_pdf_conflicting_debit_credit_cues_require_review():
    from datetime import date

    adapter = GenericPdfBankAdapter()
    tx = adapter._finalize_generic_tx(
        {
            "date": date(2026, 12, 10),
            "raw_idx": 1,
            "has_leading_date": False,
            "lines": ["INTEREST DEBITED 250.00"],
        }
    )
    assert tx is not None
    assert tx.direction == "DEBIT"
    assert tx.requires_review is True


def test_xlsx_reader_blocks_utf16_doctype_xxe():
    utf16_xml = '<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe "boom">]><root/>'.encode("utf-16-le")
    try:
        _parse_xml_safe(utf16_xml)
        assert False, "Expected ValueError on UTF-16 DOCTYPE"
    except ValueError as exc:
        assert "DOCTYPE" in str(exc)


def test_tax_engine_includes_non_equity_gains_in_surcharge_and_exposes_cess():
    engine = TaxEngine()
    res = engine.execute(
        {
            "assessment_year": "2026-2027",
            "tax_regime": "new",
            "gross_salary": 2000000,
            "tax_slab_rate": 0.30,
            "transactions": [
                {
                    "symbol": "DEBTFUND",
                    "type": "BUY",
                    "quantity": 100,
                    "price": 1000.0,
                    "date": "2026-01-01",
                    "asset_class": "debt_fund",
                },
                {
                    "symbol": "DEBTFUND",
                    "type": "SELL",
                    "quantity": 100,
                    "price": 45000.0,
                    "date": "2026-06-01",
                    "asset_class": "debt_fund",
                },
            ],
        }
    )["data"]
    assert res["surchargeAnalysis"]["totalIncome"] > 5000000
    assert res["surchargeAnalysis"]["surcharge"] > 0
    assert res["realized"]["totalEstimatedTaxWithCess"] > res["realized"]["totalEstimatedTax"]


def test_expense_and_income_engines_preserve_identical_idless_transactions():
    from calculation_engine.modules.expense_engine import ExpenseEngine
    from calculation_engine.modules.income_engine import IncomeEngine

    exp_res = ExpenseEngine().calculate({
        "transactions": [
            {"title": "Coffee", "amount": "120.00", "category": "Food & Dining", "expense_date": "2026-12-10"},
            {"title": "Coffee", "amount": "120.00", "category": "Food & Dining", "expense_date": "2026-12-10"},
        ]
    })
    assert exp_res["total_net_expense"] == "240.00"
    assert exp_res["duplicate_transactions_prevented"] == 0

    inc_res = IncomeEngine().calculate({
        "income_records": [
            {"title": "Bonus", "amount": "5000.00", "category": "Salary", "received_date": "2026-12-10"},
            {"title": "Bonus", "amount": "5000.00", "category": "Salary", "received_date": "2026-12-10"},
        ],
        "expense_records": [],
    })
    assert inc_res["total_income"] == "10000.00"


def test_gmail_service_supports_xlsx_and_caps_oversized_inline_attachments():
    import base64
    from calculation_engine.bank_ingestion.gmail_service import GmailStatementIngestor
    from calculation_engine.bank_ingestion.pdf_decryptor import MAX_PDF_SIZE_BYTES

    svc = GmailStatementIngestor("dummy-access-token")
    huge_b64 = base64.urlsafe_b64encode(b"x" * (MAX_PDF_SIZE_BYTES + 2048)).decode("ascii")
    atts = svc.extract_attachment_parts({
        "payload": {
            "parts": [
                {"filename": "stmt.xlsx", "mimeType": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "body": {"attachmentId": "att-xlsx", "size": 1024}},
                {"filename": "macro.xlsm", "mimeType": "application/vnd.ms-excel.sheet.macroEnabled.12", "body": {"attachmentId": "att-xlsm", "size": 1024}},
                {"filename": "huge.pdf", "mimeType": "application/pdf", "body": {"data": huge_b64, "size": 10}},
            ]
        }
    })
    assert [a["filename"] for a in atts] == ["stmt.xlsx"]
