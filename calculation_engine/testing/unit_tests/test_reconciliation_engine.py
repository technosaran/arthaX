"""
Unit Tests: Reconciliation Engine
Tests forensic audit of financial data, detecting duplicate transactions,
category mismatches, negative asset balances, and net worth discrepancies.
"""

import pytest
from calculation_engine.modules.reconciliation_engine import ReconciliationEngine


@pytest.fixture
def engine():
    return ReconciliationEngine()


def test_clean_reconciliation_pass(engine):
    payload = {
        "accounts": [
            {"id": "a-1", "name": "Savings", "balance": "50000.00", "classification": "asset"},
        ],
        "expenses": [
            {"id": "e-1", "amount": "1200.00", "category": "Food", "account_id": "a-1"},
            {"id": "e-2", "amount": "800.00", "category": "Transport", "account_id": "a-1"},
        ],
        "income": [
            {"id": "i-1", "amount": "50000.00", "category": "Salary", "account_id": "a-1"},
        ],
        "reported_net_worth": "50000.00",
    }

    res = engine.calculate(payload)
    assert res["reconciliation_status"] == "PASS"
    assert res["discrepancies_count"] == 0
    assert res["warnings_count"] == 0


def test_detects_duplicates_and_net_worth_mismatch(engine):
    payload = {
        "accounts": [
            {"id": "a-1", "name": "Overdraft Checking", "balance": "-1500.00", "classification": "asset"},
            {"id": "a-2", "name": "Credit Card", "balance": "10000.00", "classification": "liability"},
        ],
        "expenses": [
            {"id": "dup-1", "amount": "1000.00", "category": "Food"},
            {"id": "dup-1", "amount": "1000.00", "category": "Food"},
        ],
        "income": [],
        "reported_net_worth": "50000.00",  # Dashboard mistakenly reports 50,000 when actual is negative
    }

    res = engine.calculate(payload)
    assert res["reconciliation_status"] == "FAIL"
    assert res["discrepancies_count"] >= 2
    # Verify warning on negative asset balance
    assert res["warnings_count"] >= 1
    assert any(w["check_name"] == "UNEXPECTED_NEGATIVE_ASSET_BALANCE" for w in res["warnings"])
    assert any(d["check_name"] == "REPORTED_VS_CALCULATED_NET_WORTH_MISMATCH" for d in res["discrepancies"])


def test_excludes_transfer_double_counting_and_reconciles_liability_sign(engine):
    payload = {
        "accounts": [
            {"id": "a-bank", "name": "HDFC Savings", "opening_balance": "20000.00", "balance": "15000.00", "classification": "asset"},
            {"id": "a-card", "name": "HDFC Card", "opening_balance": "10000.00", "balance": "7000.00", "classification": "liability"},
        ],
        "expenses": [
            # Transfer entry in expenses table must NOT be subtracted again when transfers list already has it
            {"id": "e-trf", "amount": "5000.00", "category": "Transfer", "account_id": "a-bank", "transaction_type": "transfer_out", "transfer_id": "tr-1"},
            {"id": "e-card", "amount": "2000.00", "category": "Food", "account_id": "a-card", "transaction_type": "expense"},
        ],
        "income": [],
        "transfers": [
            # Card payment of 5000: asset -5000 (20k -> 15k), liability -5000 + 2000 expense = 7k
            {"id": "tr-1", "from_account_id": "a-bank", "to_account_id": "a-card", "amount": "5000.00"},
        ],
        "reported_net_worth": "8000.00",  # 15000 - 7000 = 8000
    }

    res = engine.calculate(payload)
    assert res["reconciliation_status"] == "PASS"
    assert res["discrepancies_count"] == 0
    bank_rec = next(r for r in res["account_reconciliation"] if r["account_id"] == "a-bank")
    card_rec = next(r for r in res["account_reconciliation"] if r["account_id"] == "a-card")
    assert bank_rec["variance"] == "0.00"
    assert card_rec["variance"] == "0.00"


def test_detects_canonical_ledger_parity_mismatch_and_incomplete_transfer(engine):
    payload = {
        "accounts": [
            {"id": "a-1", "name": "Savings", "balance": "10000.00", "classification": "asset"},
        ],
        "expenses": [
            {"id": "e-1", "amount": "500.00", "category": "Food", "account_id": "a-1"},
        ],
        "income": [],
        "canonical_transactions": [
            {"id": "ct-1", "amount": "500.00", "direction": "DEBIT", "is_transfer": False},
            {"id": "ct-2", "amount": "1200.00", "direction": "DEBIT", "is_transfer": False},
        ],
        "transfers": [
            {"id": "tr-broken", "from_account_id": "a-1", "to_account_id": "", "amount": "1000.00"},
        ],
    }

    res = engine.calculate(payload)
    assert res["reconciliation_status"] == "FAIL"
    names = {d["check_name"] for d in res["discrepancies"]}
    assert "CANONICAL_VS_EXPENSE_LEDGER_MISMATCH" in names
    assert "INCOMPLETE_TRANSFER_LEGS" in names
    assert "INTER_ACCOUNT_TRANSFER_IMBALANCE" in names
