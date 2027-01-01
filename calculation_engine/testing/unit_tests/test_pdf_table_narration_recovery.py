from datetime import date
from decimal import Decimal
import re

from calculation_engine.bank_ingestion.base_adapter import extract_pdf_table_transactions


class _FakeInvalidAmount(ValueError):
    pass


def _parse_date(val: str):
    m = re.match(r"^(\d{2})-(\d{2})-(\d{2})$", (val or "").strip())
    if not m:
        return None
    d, mo, y = int(m.group(1)), int(m.group(2)), 2000 + int(m.group(3))
    return date(y, mo, d)


def _parse_amount(val: str) -> Decimal:
    s = (val or "").strip().replace(",", "")
    if not s or s in ("-", "--"):
        return Decimal("0.00")
    try:
        return Decimal(s)
    except Exception as exc:
        raise _FakeInvalidAmount(str(exc)) from exc


class _FakeTable:
    def __init__(self, rows):
        self._rows = rows
        self.bbox = (0, 0, 500, 500)

    def extract(self):
        return self._rows


class _FakeFinder:
    def __init__(self, tables):
        self.tables = tables


class _FakePage:
    def __init__(self, rows):
        self._rows = rows

    def find_tables(self):
        return _FakeFinder([_FakeTable(self._rows)])


def test_split_yono_header_recovers_narration_from_transaction_reference():
    """When PDF header maps Transaction Reference to ref and Narration/Description is empty, recover real narration."""
    rows = [
        ["Txn Date", "Transaction Reference", "Description", "Ref No.", "Credit", "Debit", "Balance"],
        ["28-11-26", "UPI/CR/633258008342/R VALLI/SBIN/technosara/UPI", "", "-", "500.00", "0", "15730.57"],
        ["28-11-26", "UPI/DR/633258835498/R VALLI/SBIN/technosara/UPI", "", "-", "0", "1500.00", "14230.57"],
        ["27-11-26", "INTEREST", "", "-", "42.00", "0", "14272.57"],
    ]
    txs = extract_pdf_table_transactions([_FakePage(rows)], _parse_date, _parse_amount, _FakeInvalidAmount)
    assert len(txs) == 3
    assert txs[0].original_narration == "UPI/CR/633258008342/R VALLI/SBIN/technosara/UPI"
    assert txs[0].transaction_reference == "633258008342"
    assert txs[0].direction == "CREDIT"

    assert txs[1].original_narration == "UPI/DR/633258835498/R VALLI/SBIN/technosara/UPI"
    assert txs[1].transaction_reference == "633258835498"
    assert txs[1].direction == "DEBIT"

    assert txs[2].original_narration == "INTEREST"
    assert txs[2].direction == "CREDIT"


def test_six_column_collapsed_table_recovers_narration_without_bank_fallback():
    """6-column SBI YONO PDF rows where Description column collapsed still preserve narration."""
    rows = [
        ["Txn Date", "Transaction Reference", "Ref No.", "Credit", "Debit", "Balance"],
        ["05-11-26", "UPI/DR/630953856661/KALAI SE/UTIB/gpay-12203/UPI", "-", "0", "20.00", "11199.04"],
    ]
    txs = extract_pdf_table_transactions([_FakePage(rows)], _parse_date, _parse_amount, _FakeInvalidAmount)
    assert len(txs) == 1
    assert txs[0].original_narration == "UPI/DR/630953856661/KALAI SE/UTIB/gpay-12203/UPI"
    assert txs[0].normalized_narration == "UPI/DR/630953856661/KALAI SE/UTIB/gpay-12203/UPI"
    assert txs[0].transaction_reference == "630953856661"
