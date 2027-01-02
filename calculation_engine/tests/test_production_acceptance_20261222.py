"""
Production acceptance audit (2026-12-22) Python regression tests:
- XLSX reader bounded chunk streaming (defends against spoofed ZIP file_size headers)
- XLSX XML DOCTYPE / ENTITY rejection (XXE / entity expansion protection)
- Bond YTM solver convergence status accuracy
- NetWorthEngine liability classification parity with TypeScript
"""

import io
import zipfile
from decimal import Decimal
from unittest.mock import MagicMock

import pytest

from calculation_engine.investment_ingestion.xlsx_reader import (
    _read_zip_member_bounded,
    extract_xlsx_rows,
)
from calculation_engine.modules.fixed_income_engine import solve_bond_ytm
from calculation_engine.modules.networth_engine import NetWorthEngine


def _build_minimal_xlsx_bytes(sheet_xml: bytes) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("xl/worksheets/sheet1.xml", sheet_xml)
    return buf.getvalue()


def test_xlsx_reader_rejects_doctype_or_entity_xml():
    malicious_sheet = (
        b'<?xml version="1.0" encoding="UTF-8"?>'
        b'<!DOCTYPE foo [<!ENTITY xxe "boom">]>'
        b'<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        b"<sheetData><row r=\"1\"><c r=\"A1\" t=\"inlineStr\"><is><t>&xxe;</t></is></c></row></sheetData>"
        b"</worksheet>"
    )
    xlsx_bytes = _build_minimal_xlsx_bytes(malicious_sheet)
    with pytest.raises(ValueError, match="DOCTYPE or ENTITY"):
        extract_xlsx_rows(xlsx_bytes)


def test_xlsx_reader_streams_bounded_even_when_zip_header_spoofs_small_size():
    # Spoof header info.file_size = 10 bytes while actual decompressed member stream is 150_000 bytes
    fake_stream = io.BytesIO(b"A" * 150_000)
    mock_zf = MagicMock(spec=zipfile.ZipFile)
    mock_info = MagicMock()
    mock_info.file_size = 10
    mock_zf.getinfo.return_value = mock_info
    mock_zf.open.return_value.__enter__.return_value = fake_stream
    mock_zf.open.return_value.__exit__.return_value = False

    budget = [100_000]
    with pytest.raises(ValueError, match="uncompressed size safety limit"):
        _read_zip_member_bounded(mock_zf, "xl/worksheets/sheet1.xml", budget)


def test_solve_bond_ytm_reports_not_converged_for_unreachable_price():
    bad = solve_bond_ytm(
        clean_or_dirty_price=1.0,
        face_value=100000.0,
        coupon_rate_pct=10.0,
        years_to_maturity=5.0,
        frequency_per_year=2,
    )
    assert bad["status"] == "NOT_CONVERGED"

    good = solve_bond_ytm(
        clean_or_dirty_price=950.0,
        face_value=1000.0,
        coupon_rate_pct=7.5,
        years_to_maturity=5.0,
        frequency_per_year=2,
    )
    assert good["status"] == "CONVERGED"
    assert good["ytm_pct"] > 7.5


def test_networth_engine_classifies_credit_named_account_as_liability():
    result = NetWorthEngine().calculate(
        {
            "accounts": [
                {"name": "HDFC Savings", "type": "bank", "classification": "", "balance": 100000},
                {"name": "Axis Credit Card", "type": "bank", "classification": "", "balance": 15000},
            ]
        }
    )
    assert Decimal(str(result["total_assets"])) == Decimal("100000.00")
    assert Decimal(str(result["total_liabilities"])) == Decimal("15000.00")
    assert Decimal(str(result["net_worth"])) == Decimal("85000.00")
