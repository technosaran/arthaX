"""
Regression tests covering the December 2026 security, financial precision,
and ingestion audit fixes in calculation_engine.
"""

import base64
from decimal import Decimal
from datetime import datetime, date
import pytest

from calculation_engine.api import auth as auth_mod
from calculation_engine.core.validators import parse_iso_date
from calculation_engine.modules.budget_engine import BudgetEngine
from calculation_engine.modules.networth_engine import NetWorthEngine
from calculation_engine.modules.tax_engine import TaxEngine
from calculation_engine.intelligence.transfer_matcher import evaluate_transfer_evidence, match_internal_transfers
from calculation_engine.bank_ingestion.gmail_service import GmailStatementIngestor
from calculation_engine.bank_ingestion.hdfc_adapter import HdfcBankAdapter
from calculation_engine.bank_ingestion.indian_bank_adapter import IndianBankAdapter


def test_parse_iso_date_handles_datetime_before_date():
    dt = datetime(2026, 4, 15, 14, 30, 0)
    assert parse_iso_date(dt) == date(2026, 4, 15)
    assert parse_iso_date("15-Apr-2026") == date(2026, 4, 15)
    assert parse_iso_date("2026-04-15T14:30:00Z") == date(2026, 4, 15)


def test_budget_engine_case_insensitive_and_word_boundary_allocation():
    engine = BudgetEngine()
    res = engine.calculate(
        {
            "target_month": "2026-04",
            "budgets": [
                {"category": "Dining", "amount": 5000, "month_year": "2026-04"},
                {"category": "Vegas Trip", "amount": 10000, "month_year": "2026-04"},
                {"category": "Rent", "amount": 20000, "month_year": "2026-04"},
            ],
            "expenses": [
                {"category": "dining", "amount": 1200, "expense_date": "10/04/2026"},
                {"category": "vegas trip", "amount": 2500, "expense_date": "2026-04-12T10:00:00Z"},
            ],
        }
    )
    dining_card = next(c for c in res["category_budgets"] if c["category"] == "Dining")
    vegas_card = next(c for c in res["category_budgets"] if c["category"] == "Vegas Trip")
    assert dining_card["spent_amount"] == "1200.00"
    assert dining_card["expense_count"] == 1
    assert vegas_card["spent_amount"] == "2500.00"
    assert res["unbudgeted_categories"] == []
    # "Vegas Trip" must NOT match "gas" as a Need in 50/30/20
    alloc = res["rule_50_30_20_allocation"]
    assert Decimal(alloc["needs_budgeted"]) == Decimal("20000.00")
    assert Decimal(alloc["wants_budgeted"]) == Decimal("15000.00")


def test_networth_does_not_misclassify_credit_named_asset_accounts():
    engine = NetWorthEngine()
    res = engine.calculate(
        {
            "accounts": [
                {
                    "id": "acc-cu",
                    "name": "Credit Union Savings",
                    "type": "savings",
                    "classification": "asset",
                    "balance": "100000.00",
                }
            ]
        }
    )
    assert res["total_assets"] == "100000.00"
    assert res["total_liabilities"] == "0.00"
    assert res["net_worth"] == "100000.00"


def test_networth_insolvent_leverage_does_not_report_one_x():
    engine = NetWorthEngine()
    res = engine.calculate(
        {
            "accounts": [
                {"id": "a1", "name": "Bank", "type": "bank", "classification": "asset", "balance": "10000.00"},
                {"id": "l1", "name": "Loan", "type": "loan", "classification": "liability", "balance": "50000.00"},
            ]
        }
    )
    assert res["is_solvent"] is False
    assert res["solvency_metrics"]["debt_to_net_worth_percent"] > 0
    assert res["solvency_metrics"]["leverage_multiplier"] > 1.0


def test_transfer_matcher_avoids_ft_substring_false_positives():
    matched, conf, _ = evaluate_transfer_evidence(
        {"original_narration": "MICROSOFT SUBSCRIPTION", "transaction_reference": ""},
        {"original_narration": "GIFT RECEIVED", "transaction_reference": ""},
    )
    assert matched is False
    assert conf == Decimal("0.0000")

    matches = match_internal_transfers(
        [
            {
                "id": "d1",
                "account_id": "acc1",
                "direction": "DEBIT",
                "amount": 5000,
                "transaction_date": "2026-04-10T10:00:00Z",
                "transaction_reference": "UTR98765432",
                "original_narration": "NEFT TRANSFER TO OWN ACCOUNT",
            },
            {
                "id": "c1",
                "account_id": "acc2",
                "direction": "CREDIT",
                "amount": 5000,
                "transaction_date": "2026-04-11T09:00:00Z",
                "transaction_reference": "UTR98765432",
                "original_narration": "NEFT TRANSFER FROM OWN ACCOUNT",
            },
        ]
    )
    assert len(matches) == 1


def test_tax_engine_inter_head_loss_setoff_and_bonus_lot():
    engine = TaxEngine()
    # 1. Bonus allotment with 0 cost basis
    matched = engine.match_lots_fifo(
        buy_lots=[
            {"symbol": "INFY", "quantity": 10, "price": 0.0, "is_bonus": True, "buy_date": "2023-01-01"},
        ],
        sell_orders=[
            {"symbol": "INFY", "quantity": 10, "price": 1500.0, "sell_date": "2025-05-01"},
        ],
    )
    assert len(matched) == 1
    assert matched[0]["gain"] == 15000.0

    # 2. Bullion STCL (-20k) offsets equity STCG (50k) -> 30k taxable equity STCG
    out = engine.calculate(
        {
            "assessment_year": "2026-2027",
            "tax_slab_rate": 0.30,
            "realized_trades": [
                {
                    "symbol": "GOLD_BAR",
                    "asset_class": "bullion",
                    "buy_date": "2025-06-01",
                    "sell_date": "2025-11-01",
                    "buy_amount": 100000,
                    "sell_amount": 80000,
                },
                {
                    "symbol": "TCS",
                    "asset_class": "equity",
                    "buy_date": "2025-06-01",
                    "sell_date": "2025-11-01",
                    "buy_amount": 100000,
                    "sell_amount": 150000,
                },
            ],
        }
    )
    assert out["realized"]["equityStcgTax"] == 6000.0  # (50,000 - 20,000) * 20%


def test_auth_fails_closed_when_env_vars_unset(monkeypatch):
    monkeypatch.delenv("ARTHAX_ENV", raising=False)
    monkeypatch.delenv("NODE_ENV", raising=False)
    monkeypatch.delenv("ENVIRONMENT", raising=False)
    monkeypatch.delenv("APP_ENV", raising=False)
    monkeypatch.delenv("PYTEST_CURRENT_TEST", raising=False)
    monkeypatch.delenv("ARTHAX_ALLOW_DEV_AUTH_BYPASS", raising=False)
    assert auth_mod.is_production_env() is True
    assert auth_mod._is_dev_bypass_enabled() is False


def test_gmail_service_unpadded_base64_and_raw_attachment_processing(monkeypatch):
    ingestor = GmailStatementIngestor(access_token="dummy")
    raw_bytes = b"%PDF-1.4\nhello"
    unpadded = base64.urlsafe_b64encode(raw_bytes).decode("ascii").rstrip("=")
    monkeypatch.setattr(ingestor, "_make_api_request", lambda _url: {"data": unpadded})
    assert ingestor.download_attachment("m1", "a1") == raw_bytes

    csv_content = (
        "Date,Description,Chq/Ref No,Withdrawal Amt,Deposit Amt,Closing Balance\n"
        "01/04/2026,Opening Balance,,, ,10000.00\n"
        "02/04/2026,ZOMATO,123,500.00,,9500.00\n"
    ).encode("utf-8")
    out = ingestor.process_raw_attachments(
        [{"filename": "hdfc_april.csv", "content_bytes": csv_content}],
        email_metadata={"subject": "HDFC Statement"},
    )
    assert len(out) == 1
    assert out[0].parsing_success is True
    assert out[0].raw_metadata["email_metadata"]["subject"] == "HDFC Statement"


def test_hdfc_description_header_and_indian_bank_empty_debit_csv():
    hdfc_csv = (
        "Date,Description,Withdrawal Amt.,Deposit Amt.,Closing Balance\n"
        "02/04/2026,SALARY CREDIT,,50000.00,60000.00\n"
        "01/04/2026,UPI SWIGGY,1000.00,,10000.00\n"
    ).encode("utf-8")
    res_hdfc = HdfcBankAdapter().parse(hdfc_csv, "hdfc_desc.csv")
    assert res_hdfc.metadata.closing_balance == Decimal("60000.00")
    assert res_hdfc.transactions[-1].direction == "CREDIT"
    assert res_hdfc.transactions[-1].amount == Decimal("50000.00")

    indian_csv = (
        "DATE,PARTICULARS,DEBIT,CREDIT,BALANCE\n"
        "01/04/2026,RENT,5000.00,,15000.00\n"
        "02/04/2026,INTEREST CREDIT,,250.00,15250.00\n"
    ).encode("utf-8")
    res_ib = IndianBankAdapter().parse(indian_csv, "indian_stmt.csv")
    assert len(res_ib.transactions) == 2
    assert res_ib.transactions[1].direction == "CREDIT"
    assert res_ib.transactions[1].amount == Decimal("250.00")
    assert res_ib.metadata.closing_balance == Decimal("15250.00")
