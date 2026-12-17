"""
Post-Remediation Final Gap Fix Tests
Verifies:
1. Modified Dietz strict date/period/weight handling (no silent 0.5 fallback or date clamping).
2. Generic CSV strict decoding (UTF-8 BOM, Windows-1252, malformed byte rejection, corrupted narration detection, original bytes preservation).
3. Statement reported totals distinguishing None (missing) vs explicit Decimal('0.00').
"""

import base64
from datetime import date
from decimal import Decimal

from calculation_engine.bank_ingestion.base_adapter import BaseBankAdapter
from calculation_engine.bank_ingestion.generic_csv_adapter import GenericCsvBankAdapter
from calculation_engine.bank_ingestion.models import ParsedTransactionItem, StatementMetadata
from calculation_engine.bank_ingestion.statement_validator import validate_statement_math
from calculation_engine.modules.portfolio_engine import calculate_modified_dietz


class _TestBankAdapter(BaseBankAdapter):
    BANK_NAME = "TEST_BANK"
    PARSER_VERSION = "1.0.0"

    def can_parse(self, content: bytes, filename: str) -> bool:
        return True

    def parse(self, content: bytes, filename: str, passwords=None):
        raise NotImplementedError


# ---------------------------------------------------------------------------
# 1. Modified Dietz Strict Date, Boundary & Explicit Weight Tests
# ---------------------------------------------------------------------------
def test_modified_dietz_rejects_missing_and_invalid_dates_without_fallback():
    missing_date = calculate_modified_dietz(
        start_value="100000.00",
        end_value="120000.00",
        cash_flows=[{"amount": "10000.00"}],
        start_date="2025-01-01",
        end_date="2025-12-31",
    )
    assert missing_date["status"] == "REVIEW_REQUIRED"
    assert missing_date["rate"] is None
    assert missing_date["return_percent"] is None

    blank_date = calculate_modified_dietz(
        start_value="100000.00",
        end_value="120000.00",
        cash_flows=[{"date": "   ", "amount": "10000.00"}],
        start_date="2025-01-01",
        end_date="2025-12-31",
    )
    assert blank_date["status"] == "REVIEW_REQUIRED"
    assert blank_date["rate"] is None

    invalid_date = calculate_modified_dietz(
        start_value="100000.00",
        end_value="120000.00",
        cash_flows=[{"date": "2025-02-30", "amount": "10000.00"}],
        start_date="2025-01-01",
        end_date="2025-12-31",
    )
    assert invalid_date["status"] == "INVALID_CASH_FLOW_DATE"
    assert invalid_date["rate"] is None

    tuple_invalid_date = calculate_modified_dietz(
        start_value="100000.00",
        end_value="120000.00",
        cash_flows=[("not-a-date", "10000.00")],
        start_date="2025-01-01",
        end_date="2025-12-31",
    )
    assert tuple_invalid_date["status"] == "INVALID_CASH_FLOW_DATE"
    assert tuple_invalid_date["rate"] is None


def test_modified_dietz_rejects_out_of_period_dates_and_handles_boundaries_and_explicit_weights():
    before_start = calculate_modified_dietz(
        start_value="100000.00",
        end_value="120000.00",
        cash_flows=[{"date": "2024-12-31", "amount": "10000.00"}],
        start_date="2025-01-01",
        end_date="2025-12-31",
    )
    assert before_start["status"] == "OUT_OF_PERIOD_CASH_FLOW"
    assert before_start["rate"] is None

    after_end = calculate_modified_dietz(
        start_value="100000.00",
        end_value="120000.00",
        cash_flows=[{"date": "2026-01-01", "amount": "10000.00"}],
        start_date="2025-01-01",
        end_date="2025-12-31",
    )
    assert after_end["status"] == "OUT_OF_PERIOD_CASH_FLOW"
    assert after_end["rate"] is None

    dated_without_period = calculate_modified_dietz(
        start_value="100000.00",
        end_value="120000.00",
        cash_flows=[{"date": "2025-06-01", "amount": "10000.00"}],
    )
    assert dated_without_period["status"] == "INVALID_PERIOD"
    assert dated_without_period["rate"] is None

    # Exact inclusive boundary dates: start_date => weight 1.0, end_date => weight 0.0
    # Gain = 140000 - 100000 - 20000 - 10000 = 10000
    # Avg Capital = 100000 + 1.0*20000 + 0.0*10000 = 120000 => 8.33%
    boundaries = calculate_modified_dietz(
        start_value="100000.00",
        end_value="140000.00",
        cash_flows=[
            {"date": "2025-01-01", "amount": "20000.00"},
            {"date": "2025-12-31", "amount": "10000.00"},
        ],
        start_date="2025-01-01",
        end_date="2025-12-31",
    )
    assert boundaries["status"] == "CONVERGED"
    assert boundaries["average_capital"] == "120000.00"
    assert abs(boundaries["return_percent"] - 8.33) <= 0.01

    # Explicit weight works without period dates; out-of-range weight is rejected instead of clamped
    explicit_ok = calculate_modified_dietz(
        start_value="100000.00",
        end_value="121000.00",
        cash_flows=[{"weight": "0.5", "amount": "20000.00"}],
    )
    assert explicit_ok["status"] == "CONVERGED"
    assert explicit_ok["average_capital"] == "110000.00"

    explicit_out_of_range = calculate_modified_dietz(
        start_value="100000.00",
        end_value="121000.00",
        cash_flows=[{"weight": "1.5", "amount": "20000.00"}],
    )
    assert explicit_out_of_range["status"] == "REVIEW_REQUIRED"
    assert explicit_out_of_range["rate"] is None


# ---------------------------------------------------------------------------
# 2. Generic CSV Decoding & Corrupted Narration Tests
# ---------------------------------------------------------------------------
def test_generic_csv_utf8_bom_and_cp1252_and_malformed_bytes_and_corrupted_narration():
    adapter = GenericCsvBankAdapter()

    # 2a. UTF-8 with BOM
    utf8_csv = (
        "Date,Narration,Debit,Credit,Balance\n"
        "01/12/2026,Opening Balance Check,0,1000.00,11000.00\n"
        "02/12/2026,Caf\u00e9 Mocha,100.00,0,10900.00\n"
    ).encode("utf-8-sig")
    assert utf8_csv.startswith(b"\xef\xbb\xbf")
    res_bom = adapter.parse(utf8_csv, "utf8_bom.csv")
    assert res_bom.success is True
    assert res_bom.raw_metadata["source_encoding"] == "utf-8-bom"
    assert res_bom.raw_metadata["encoding_fallback_used"] is False
    assert base64.b64decode(res_bom.raw_metadata["original_bytes_b64"]) == utf8_csv
    assert res_bom.transactions[1].original_narration == "Café Mocha"

    # 2b. Explicit Windows-1252 fallback (0x92 smart quote, 0xe9 e-acute, 0x96 en-dash)
    cp1252_csv = (
        "Opening Balance: 10000.00\n"
        "Date,Narration,Debit,Credit,Balance\n"
        "01/12/2026,McDonald\x92s Caf\xe9 \x96 Lunch,250.00,0,9750.00\n"
    ).encode("latin-1")
    res_cp1252 = adapter.parse(cp1252_csv, "windows1252.csv")
    assert res_cp1252.success is True
    assert res_cp1252.raw_metadata["source_encoding"] == "cp1252"
    assert res_cp1252.raw_metadata["encoding_fallback_used"] is True
    assert base64.b64decode(res_cp1252.raw_metadata["original_bytes_b64"]) == cp1252_csv
    assert res_cp1252.transactions[0].original_narration == "McDonald\u2019s Caf\u00e9 \u2013 Lunch"

    # 2c. Malformed byte sequences undefined in both UTF-8 and cp1252 (0x81, 0x8D, 0x8F, 0x90, 0x9D)
    malformed_bytes = (
        b"Date,Narration,Debit,Credit,Balance\n"
        b"01/12/2026,Bad\x81\x8d\x8fBytes,100.00,0,9900.00\n"
    )
    res_bad = adapter.parse(malformed_bytes, "malformed.csv")
    assert res_bad.success is False
    assert res_bad.status == "FAILED"
    assert "CSV_ENCODING_ERROR" in res_bad.errors
    assert any("cp1252" in e and "utf-8-sig" in e for e in res_bad.errors)
    assert base64.b64decode(res_bad.raw_metadata["original_bytes_b64"]) == malformed_bytes

    # 2d. Corrupted narration containing U+FFFD replacement characters
    corrupted_narration_bytes = (
        "Opening Balance: 10000.00\n"
        "Date,Narration,Debit,Credit,Balance\n"
        "01/12/2026,Payment \ufffd\ufffd Vendor,100.00,0,9900.00\n"
    ).encode("utf-8")
    res_corrupt = adapter.parse(corrupted_narration_bytes, "corrupted_narration.csv")
    assert res_corrupt.success is False
    assert res_corrupt.validation.is_valid is False
    assert res_corrupt.transactions[0].requires_review is True
    assert res_corrupt.transactions[0].raw_metadata.get("corrupted_narration") is True
    assert any("Corrupted character sequence" in e for e in res_corrupt.validation.errors)
    assert base64.b64decode(res_corrupt.raw_metadata["original_bytes_b64"]) == corrupted_narration_bytes


# ---------------------------------------------------------------------------
# 3. Statement Reported Totals (Missing None vs Explicit 0.00) Tests
# ---------------------------------------------------------------------------
def test_statement_reported_totals_distinguishes_missing_from_explicit_zero():
    credit_tx = ParsedTransactionItem(
        transaction_date=date(2026, 12, 5),
        amount=Decimal("1000.00"),
        direction="CREDIT",
        original_narration="Salary",
        normalized_narration="Salary",
        balance_after_transaction=Decimal("11000.00"),
    )
    debit_tx = ParsedTransactionItem(
        transaction_date=date(2026, 12, 5),
        amount=Decimal("500.00"),
        direction="DEBIT",
        original_narration="Groceries",
        normalized_narration="Groceries",
        balance_after_transaction=Decimal("9500.00"),
    )

    # Omitted reported totals => None (missing), not compared against sums
    meta_missing = StatementMetadata(
        bank_name="SBI",
        statement_period_start=date(2026, 12, 1),
        statement_period_end=date(2026, 12, 31),
        opening_balance=Decimal("10000.00"),
        closing_balance=Decimal("11000.00"),
    )
    assert meta_missing.total_credits is None
    assert meta_missing.reported_total_credits is None
    assert meta_missing.total_debits is None
    assert meta_missing.reported_total_debits is None
    val_missing = validate_statement_math(meta_missing, [credit_tx])
    assert val_missing.is_valid is True
    assert val_missing.reported_total_credits is None
    assert val_missing.reported_total_debits is None

    # Explicitly reported zero credits when statement extracted 1000 credit => FAILS
    meta_zero_credits = StatementMetadata(
        bank_name="SBI",
        statement_period_start=date(2026, 12, 1),
        statement_period_end=date(2026, 12, 31),
        opening_balance=Decimal("10000.00"),
        closing_balance=Decimal("11000.00"),
        total_credits=Decimal("0.00"),
    )
    val_zero_credits = validate_statement_math(meta_zero_credits, [credit_tx])
    assert val_zero_credits.is_valid is False
    assert val_zero_credits.reported_total_credits == Decimal("0.00")
    assert any("Reported total credits (0.00) differs from sum of transactions (1000.00)" in e for e in val_zero_credits.errors)

    # Explicitly reported zero debits when statement extracted 500 debit => FAILS
    meta_zero_debits = StatementMetadata(
        bank_name="SBI",
        statement_period_start=date(2026, 12, 1),
        statement_period_end=date(2026, 12, 31),
        opening_balance=Decimal("10000.00"),
        closing_balance=Decimal("9500.00"),
        reported_total_credits=Decimal("0.00"),
        reported_total_debits=Decimal("0.00"),
    )
    val_zero_debits = validate_statement_math(meta_zero_debits, [debit_tx])
    assert val_zero_debits.is_valid is False
    assert any("Reported total debits (0.00) differs from sum of transactions (500.00)" in e for e in val_zero_debits.errors)

    # Explicitly reported zero credits on all-debit statement => PASSES
    meta_valid_all_debit = StatementMetadata(
        bank_name="SBI",
        statement_period_start=date(2026, 12, 1),
        statement_period_end=date(2026, 12, 31),
        opening_balance=Decimal("10000.00"),
        closing_balance=Decimal("9500.00"),
        total_credits=Decimal("0.00"),
        total_debits=Decimal("500.00"),
    )
    assert validate_statement_math(meta_valid_all_debit, [debit_tx]).is_valid is True

    # BaseBankAdapter.finalize_statement_parse preserves explicit Decimal("0.00") vs None
    adapter = _TestBankAdapter()
    res_mismatch = adapter.finalize_statement_parse(
        filename="stmt.pdf",
        file_hash="abc",
        transactions=[credit_tx],
        explicit_opening_balance=Decimal("10000.00"),
        explicit_closing_balance=Decimal("11000.00"),
        reported_total_credits=Decimal("0.00"),
    )
    assert res_mismatch.metadata.reported_total_credits == Decimal("0.00")
    assert res_mismatch.validation.is_valid is False
    assert res_mismatch.status == "DISCREPANCY"

    res_missing_ok = adapter.finalize_statement_parse(
        filename="stmt.pdf",
        file_hash="abc",
        transactions=[credit_tx],
        explicit_opening_balance=Decimal("10000.00"),
        explicit_closing_balance=Decimal("11000.00"),
        reported_total_credits=None,
    )
    assert res_missing_ok.metadata.reported_total_credits is None
    assert res_missing_ok.validation.is_valid is True
    assert res_missing_ok.status == "RECONCILED"
