"""
Unit tests for Zerodha PDF adapter (Combined Equity Contract Note & Monthly Demat SoT).
"""

from datetime import date
from decimal import Decimal
import pymupdf

from calculation_engine.investment_ingestion import (
    AssetClass,
    StatementSource,
    investment_parser_registry,
)


def _make_pdf(text: str) -> bytes:
    doc = pymupdf.open()
    page = doc.new_page(width=850, height=1400)
    page.insert_text((40, 40), text, fontsize=9)
    buf = doc.tobytes()
    doc.close()
    return buf


SAMPLE_CONTRACT_NOTE = """CONTRACT NOTE CUM TAX INVOICE
Zerodha Broking Limited, Bengaluru
Trade Date: 28/10/2026
PAN: ABCDE1234F
UCC: ZT1234

ISIN
Security Name / Symbol
INE002A01018
RELIANCE
0
0.0000
0.0000
0.0000
0.00
10
1350.0000
0.0000
1350.0000
13500.00
-10
13500.00

Pay in/Pay out obligation (INR)
13500.00
Net amount receivable/(payable by client) (INR)
13485.25
"""

SAMPLE_DEMAT_SOT = """Transaction with Holding Statement
From Date: 2026-10-01
To Date: 2026-10-31
Zerodha Broking Limited
DP ID
BO Client ID
Trading ID
PAN No
Demat A/C No.
12081601
55443322
ZT1234
ABCDE1234F
1208160155443322

ISIN: INE002A01018
Symbol: RELIANCE-EQ
Date
Transaction Description
Buy/Cr
Sell/Dr
Balance
Opening balance
0.000
2026-10-22
IPO 1208160155443322
10.000
0.000
10.000
2026-10-28
Irreversible Delivery Out Instruction / Early Pay-in 2026203
0.000
10.000
0.000
Closing balance
0.000
Holdings as on 2026-10-31:
NA
"""


def test_zerodha_contract_note_extracts_sell_price_and_charges():
    res = investment_parser_registry.parse_statement(
        _make_pdf(SAMPLE_CONTRACT_NOTE),
        "28-10-2026-contract-notes_ZT1234.pdf",
    )
    assert res.parsing_success is True
    assert res.source_type == StatementSource.ZERODHA_CONTRACT_NOTE
    assert res.is_partial_snapshot is True
    assert res.period_start == date(2026, 10, 28)
    assert res.pan_masked == "AB***1234F"
    assert len(res.transactions) == 1
    tx = res.transactions[0]
    assert tx.asset_class == AssetClass.STOCK
    assert tx.isin == "INE002A01018"
    assert tx.symbol_or_scheme == "RELIANCE"
    assert tx.tx_type == "SELL"
    assert tx.units == Decimal("10")
    assert tx.price_or_nav == Decimal("1350.0000")
    assert tx.amount == Decimal("13500.00")
    assert tx.charges == Decimal("14.75")

    # Also verify Unicode minus (\u2212) as emitted by real Zerodha PDFs
    from calculation_engine.investment_ingestion.zerodha_pdf_adapter import ZerodhaPdfAdapter
    unicode_res = ZerodhaPdfAdapter().parse_text(
        SAMPLE_CONTRACT_NOTE.replace("\n-10\n", "\n\u221210\n"),
        "28-10-2026-contract-notes_ZT1234.pdf",
        "hash_u",
    )
    assert unicode_res.parsing_success is True
    assert unicode_res.transactions[0].units == Decimal("10")


def test_zerodha_demat_sot_extracts_buy_and_sell():
    res = investment_parser_registry.parse_statement(
        _make_pdf(SAMPLE_DEMAT_SOT),
        "ZT1234-1208160155443322-sot.pdf",
    )
    assert res.parsing_success is True
    assert res.source_type == StatementSource.ZERODHA_DEMAT_SOT
    assert res.period_start == date(2026, 10, 1)
    assert res.period_end == date(2026, 10, 31)
    assert len(res.transactions) == 2
    assert res.transactions[0].tx_type == "BUY"
    assert res.transactions[0].units == Decimal("10.000")
    assert res.transactions[0].demat_account == "12081601-55443322"
    assert res.transactions[1].tx_type == "SELL"
    assert res.transactions[1].units == Decimal("10.000")
