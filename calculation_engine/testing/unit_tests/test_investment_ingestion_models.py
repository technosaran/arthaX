"""
Unit tests for investment_ingestion models, dedup hashing, and registry decryption errors.
"""

from datetime import date
from decimal import Decimal
import pymupdf
import pytest

from calculation_engine.investment_ingestion import (
    AssetClass,
    StatementSource,
    ParsedInvestmentHolding,
    ParsedInvestmentTransaction,
    InvestmentStatementParseResult,
    investment_parser_registry,
)
from calculation_engine.investment_ingestion.models import compute_investment_tx_dedup_hash


def _make_encrypted_pdf(text: str, password: str) -> bytes:
    doc = pymupdf.open()
    page = doc.new_page()
    page.insert_text((72, 72), text)
    buf = doc.tobytes(
        encryption=pymupdf.PDF_ENCRYPT_AES_256,
        user_pw=password,
        owner_pw=f"{password}_owner",
        permissions=pymupdf.PDF_PERM_PRINT,
    )
    doc.close()
    return buf


def test_investment_parse_result_models():
    holding = ParsedInvestmentHolding(
        asset_class=AssetClass.STOCK,
        isin="INE002A01018",
        name="Reliance Industries Ltd",
        symbol="RELIANCE",
        exchange="NSE",
        quantity=Decimal("10.0000"),
        avg_cost=Decimal("2450.50"),
        invested_amount=Decimal("24505.00"),
        current_price=Decimal("2900.00"),
        current_value=Decimal("29000.00"),
        demat_account="IN300000-12345678",
    )
    tx = ParsedInvestmentTransaction(
        asset_class=AssetClass.STOCK,
        isin="INE002A01018",
        symbol_or_scheme="RELIANCE",
        demat_account="IN300000-12345678",
        tx_date=date(2026, 11, 15),
        tx_type="BUY",
        units=Decimal("10.0000"),
        price_or_nav=Decimal("2450.50"),
        amount=Decimal("24505.00"),
        charges=Decimal("25.00"),
        dedup_hash=compute_investment_tx_dedup_hash(
            asset_class="STOCK",
            identifier="INE002A01018",
            demat_or_folio="IN300000-12345678",
            tx_date="2026-11-15",
            tx_type="BUY",
            units="10.0000",
            price_or_nav="2450.50",
            amount="24505.00",
            occurrence_index=0,
        ),
    )
    res = InvestmentStatementParseResult(
        parsing_success=True,
        source_type=StatementSource.NSDL_CAS,
        file_name="nsdl_cas.pdf",
        file_hash="abc123",
        statement_date=date(2026, 11, 30),
        holdings=[holding],
        transactions=[tx],
    )
    assert res.parsing_success is True
    assert res.holdings[0].isin == "INE002A01018"
    assert res.transactions[0].dedup_hash is not None
    assert len(res.transactions[0].dedup_hash) == 64


def test_dedup_hash_distinguishes_occurrence_index():
    h0 = compute_investment_tx_dedup_hash(
        asset_class="MUTUAL_FUND",
        identifier="INF209K01157",
        demat_or_folio="1234567/89",
        tx_date="2026-11-05",
        tx_type="SIP",
        units="10.5000",
        price_or_nav="100.0000",
        amount="1050.00",
        occurrence_index=0,
    )
    h1 = compute_investment_tx_dedup_hash(
        asset_class="MUTUAL_FUND",
        identifier="INF209K01157",
        demat_or_folio="1234567/89",
        tx_date="2026-11-05",
        tx_type="SIP",
        units="10.5000",
        price_or_nav="100.0000",
        amount="1050.00",
        occurrence_index=1,
    )
    assert h0 != h1


def test_password_required_surfaces_cas_format_hint():
    pdf_bytes = _make_encrypted_pdf("Consolidated Account Statement NSDL", "ABCDE1234F")
    res = investment_parser_registry.parse_statement(
        content=pdf_bytes,
        filename="NSDL_CAS_Nov2026.pdf",
        passwords=None,
    )
    assert res.parsing_success is False
    assert res.error_code == "PASSWORD_REQUIRED"
    assert any("PAN" in err for err in res.errors)
