"""
Unit tests for CAMS / KFintech / MFCentral CAS PDF parser adapter.
"""

from datetime import date
from decimal import Decimal
import pymupdf

from calculation_engine.investment_ingestion import (
    AssetClass,
    StatementSource,
    investment_parser_registry,
)


def _make_pdf(text: str, password: str | None = None) -> bytes:
    doc = pymupdf.open()
    page = doc.new_page(width=800, height=1100)
    page.insert_text((40, 40), text, fontsize=9)
    if password:
        buf = doc.tobytes(
            encryption=pymupdf.PDF_ENCRYPT_AES_256,
            user_pw=password,
            owner_pw=f"{password}_owner",
            permissions=pymupdf.PDF_PERM_PRINT,
        )
    else:
        buf = doc.tobytes()
    doc.close()
    return buf


SAMPLE_CAMS_CAS = """Consolidated Account Statement
01-Jan-2026 To 30-Nov-2026
Email Id: investor@example.com
PAN: ABCDE1234F
CAMS + KFintech + MFCentral

PPFAS Mutual Fund
Folio No: 12345678 / 90
PPLF-Parag Parikh Flexi Cap Fund - Direct Plan - Growth - ISIN: INF879O01027
05-Oct-2026  Systematic Investment (1/12)     5,000.00    62.5000   80.0000    62.5000
05-Oct-2026  *** Stamp Duty ***                 0.25
05-Oct-2026  Systematic Investment (2/12)     5,000.00    62.5000   80.0000   125.0000
05-Oct-2026  *** Stamp Duty ***                 0.25
10-Nov-2026  Redemption                      (2,125.00)  (25.0000)  85.0000   100.0000
15-Nov-2026  Dividend Payout                    150.00     0.0000    0.0000   100.0000
Closing Unit Balance: 100.0000  Total Cost Value: 8,000.50  Market Value on 30-Nov-2026: INR 8,650.00  NAV on 30-Nov-2026: INR 86.5000

HDFC Mutual Fund
Folio No: 99887766
HDFC Mid-Cap Opportunities Fund - Regular Plan - IDCW - ISIN: INF179K01CR2
12-Nov-2026  Switch-In From Liquid           10,000.00   50.0000  200.0000    50.0000
Closing Unit Balance: 50.0000  Total Cost Value: 10,000.00  Market Value on 30-Nov-2026: INR 10,500.00  NAV on 30-Nov-2026: INR 210.0000
"""


def test_cams_cas_extracts_folios_isin_holdings_and_transactions():
    pdf_bytes = _make_pdf(SAMPLE_CAMS_CAS, password="ABCDE1234F")
    res = investment_parser_registry.parse_statement(
        content=pdf_bytes,
        filename="CAS_Nov2026.pdf",
        passwords=["ABCDE1234F"],
    )
    assert res.parsing_success is True
    assert res.source_type == StatementSource.CAMS_CAS
    assert res.period_start == date(2026, 1, 1)
    assert res.period_end == date(2026, 11, 30)
    assert res.statement_date == date(2026, 11, 30)
    assert res.pan_masked == "AB***1234F"

    assert len(res.holdings) == 2
    ppfas = res.holdings[0]
    assert ppfas.asset_class == AssetClass.MUTUAL_FUND
    assert ppfas.isin == "INF879O01027"
    assert ppfas.folio_number == "12345678 / 90"
    assert ppfas.plan_type == "Direct"
    assert ppfas.dividend_option == "Growth"
    assert ppfas.quantity == Decimal("100.0000")
    assert ppfas.invested_amount == Decimal("8000.50")
    assert ppfas.current_price == Decimal("86.5000")
    assert ppfas.current_value == Decimal("8650.00")

    hdfc = res.holdings[1]
    assert hdfc.isin == "INF179K01CR2"
    assert hdfc.plan_type == "Regular"
    assert hdfc.dividend_option == "IDCW"
    assert hdfc.quantity == Decimal("50.0000")

    txs = res.transactions
    assert len(txs) == 5
    assert [t.tx_type for t in txs] == ["SIP", "SIP", "SELL", "DIVIDEND", "SWITCH_IN"]
    assert txs[0].charges == Decimal("0.25")
    assert txs[1].charges == Decimal("0.25")
    assert txs[2].units == Decimal("25.0000")
    assert txs[2].amount == Decimal("2125.00")


def test_cams_cas_same_day_duplicate_sips_preserve_distinct_occurrence_hashes():
    pdf_bytes = _make_pdf(SAMPLE_CAMS_CAS)
    res = investment_parser_registry.parse_statement(content=pdf_bytes, filename="CAS.pdf")
    sip_hashes = [t.dedup_hash for t in res.transactions if t.tx_type == "SIP"]
    assert len(sip_hashes) == 2
    assert sip_hashes[0] is not None
    assert sip_hashes[0] != sip_hashes[1]


def test_cams_cas_rejects_malformed_unit_balance_without_coercing_to_zero():
    from calculation_engine.investment_ingestion import IngestionStatus

    corrupted_cas = """Consolidated Account Statement
01-Nov-2026 To 30-Nov-2026
PAN: ABCDE1234F
CAMS + KFintech
PPFAS Mutual Fund
Folio No: 12345678 / 90
Parag Parikh Flexi Cap Fund - Direct Plan - Growth - ISIN: INF879O01027
05-Nov-2026  Systematic Investment             4,000.00    BAD_UNITS  80.0000    50.0000
10-Nov-2026  Systematic Investment             4,000.00    50.0000    80.0000    100.0000
Closing Unit Balance: 100.0000  Total Cost Value: 8,000.00  Market Value on 30-Nov-2026: INR 8,650.00  NAV on 30-Nov-2026: INR 86.5000
"""
    res = investment_parser_registry.parse_statement(_make_pdf(corrupted_cas), "corrupted_cas.pdf")
    assert res.parsing_success is True
    assert res.status == IngestionStatus.PARTIAL_SUCCESS
    assert res.rejected_count >= 1
    assert any(r.get("raw_value") == "BAD_UNITS" and r.get("field") == "units" for r in res.rejected_rows)
    assert len(res.transactions) == 1


def test_cams_cas_supports_integer_summary_balances():
    integer_cas = """Consolidated Account Statement
01-Nov-2026 To 30-Nov-2026
PAN: ABCDE1234F
CAMS + KFintech
PPFAS Mutual Fund
Folio No: 12345678 / 90
Parag Parikh Flexi Cap Fund - Direct Plan - Growth - ISIN: INF879O01027
05-Nov-2026  Systematic Investment             8,000.00    100.0000   80.0000    100.0000
Closing Unit Balance: 100  Total Cost Value: 8,000  Market Value on 30-Nov-2026: INR 8,650  NAV on 30-Nov-2026: INR 86
"""
    res = investment_parser_registry.parse_statement(_make_pdf(integer_cas), "integer_cas.pdf")
    assert res.parsing_success is True
    assert len(res.holdings) == 1
    assert res.holdings[0].quantity == Decimal("100")
    assert res.holdings[0].invested_amount == Decimal("8000")
    assert res.holdings[0].current_value == Decimal("8650")
    assert res.holdings[0].current_price == Decimal("86")


def test_cams_cas_switch_out_and_switch_in_reconcile_portfolio_cost_basis():
    """Verify Switch-Out redemption & Switch-In acquisition preserve folio/ISIN cost basis across AssetClasses."""
    from calculation_engine.modules.portfolio_engine import PortfolioEngine

    switch_cas = """Consolidated Account Statement
01-Apr-2025 To 31-Dec-2025
Email Id: investor@example.com
PAN: ABCDE1234F
CAMS + KFintech + MFCentral

PPFAS Mutual Fund
Folio No: 77889900
Parag Parikh Liquid Fund - Direct Plan - Growth - ISIN: INF879O01092
10-Apr-2025  Purchase                        100,000.00    100.0000   1,000.0000   100.0000
10-Oct-2025  Switch-Out To Flexi Cap        (105,000.00)  (100.0000)  1,050.0000     0.0000
Closing Unit Balance: 0.0000  Total Cost Value: 0.00  Market Value on 31-Dec-2025: INR 0.00  NAV on 31-Dec-2025: INR 1,055.0000

PPFAS Mutual Fund
Folio No: 77889900
Parag Parikh Flexi Cap Fund - Direct Plan - Growth - ISIN: INF879O01027
10-Oct-2025  Switch-In From Liquid           105,000.00   1,050.0000   100.0000   1,050.0000
Closing Unit Balance: 1,050.0000  Total Cost Value: 105,000.00  Market Value on 31-Dec-2025: INR 115,500.00  NAV on 31-Dec-2025: INR 110.0000
"""
    res = investment_parser_registry.parse_statement(_make_pdf(switch_cas), "switch_cas.pdf")
    assert res.parsing_success is True
    assert len(res.holdings) == 2
    tx_types = [t.tx_type for t in res.transactions]
    assert "BUY" in tx_types
    assert "SWITCH_OUT" in tx_types
    assert "SWITCH_IN" in tx_types

    # Feed parsed holdings + BUY/SWITCH_OUT/SWITCH_IN into PortfolioEngine to verify end-to-end cost basis & P&L parity
    pe = PortfolioEngine()
    engine_res = pe.calculate({
        "valuation_date": "2025-12-31",
        "holdings": [
            {
                "symbol": h.name,
                "isin": h.isin,
                "quantity": str(h.quantity),
                "avg_price": str(h.invested_amount / h.quantity) if h.quantity > 0 else "0",
                "invested_amount": str(h.invested_amount),
                "current_price": str(h.current_price),
                "current_value": str(h.current_value),
            }
            for h in res.holdings
        ],
        "transactions": [
            {
                "symbol": t.symbol_or_scheme,
                "isin": t.isin,
                "type": "SELL" if t.tx_type == "SWITCH_OUT" else ("BUY" if t.tx_type == "SWITCH_IN" else t.tx_type),
                "quantity": str(t.units),
                "price": str(t.price_or_nav),
                "amount": str(t.amount),
                "transaction_date": t.tx_date.isoformat(),
            }
            for t in res.transactions
        ],
    })
    assert engine_res["realized_pnl"] == "5000.00"
    assert engine_res["unrealized_pnl"] == "10500.00"
    assert engine_res["total_invested"] == "105000.00"
    assert engine_res["current_valuation"] == "115500.00"

