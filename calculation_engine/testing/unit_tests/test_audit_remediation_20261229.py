from decimal import Decimal
import json
from unittest.mock import MagicMock, patch

from calculation_engine.investment_ingestion.xlsx_reader import _parse_xml_safe
from calculation_engine.modules.tax_engine import TaxEngine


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
    from calculation_engine.gmail_ingestion.gmail_service import GmailStatementIngestor
    from calculation_engine.investment_ingestion.pdf_decryptor import MAX_PDF_SIZE_BYTES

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
