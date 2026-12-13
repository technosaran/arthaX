"""
Unit tests for NSDL / CDSL e-CAS Depository PDF parser adapter.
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
    page = doc.new_page(width=850, height=1200)
    page.insert_text((40, 40), text, fontsize=9)
    buf = doc.tobytes()
    doc.close()
    return buf


SAMPLE_NSDL_ECAS = """NSDL Consolidated Account Statement (e-CAS)
Statement for the period 01-Nov-2026 to 30-Nov-2026
PAN: ABCDE1234F

Demat Account: ZERODHA BROKING LIMITED  DP ID: IN300000  Client ID: 11223344
Equities (E)
INE002A01018  RELIANCE INDUSTRIES LTD          10.0000    2450.00    2900.00    29000.00
INE009A01021  INFOSYS LIMITED                   0.0000       0.00    1800.00        0.00

Demat Mutual Funds (M)
INF879O01027  PARAG PARIKH FLEXI CAP DIRECT    25.5000      75.00      86.50     2205.75

Corporate Bonds & Government Securities (B)
INE134E08KJ9  POWER FINANCE CORP 7.50% 2033     5.0000   10000.00   10150.00    50750.00

Demat Account: GROWW INVEST TECH  DP ID: 12088700  Client ID: 99887766
Equities (E)
INE002A01018  RELIANCE INDUSTRIES LTD           4.0000    2600.00    2900.00    11600.00
"""

SAMPLE_CDSL_ECAS = """CDSL e-CAS Consolidated Account Statement
Statement Period: 01-11-2026 to 30-11-2026
PAN: ABCDE1234F
DP ID: 12081600  Client ID: 55443322  ZERODHA BROKING

Demat Holdings
INE467B01029  TATA CONSULTANCY SERVICES LTD    12.0000   3500.00   4100.00   49200.00

Demat Transactions
10-Nov-2026  INE467B01029  TATA CONSULTANCY SERVICES  BUY       2.0000   4000.00   8000.00
15-Nov-2026  INE467B01029  TATA CONSULTANCY SERVICES  BONUS     4.0000      0.00      0.00
20-Nov-2026  INE002A01018  RELIANCE INDUSTRIES        SPLIT (1:2)  10.0000   0.00      0.00
25-Nov-2026  INE467B01029  TATA CONSULTANCY SERVICES  DIVIDEND  0.0000      0.00    360.00
"""


def test_nsdl_ecas_extracts_demat_stocks_mfs_and_bonds():
    pdf_bytes = _make_pdf(SAMPLE_NSDL_ECAS)
    res = investment_parser_registry.parse_statement(pdf_bytes, "NSDL_eCAS_Nov2026.pdf")
    assert res.parsing_success is True
    assert res.source_type == StatementSource.NSDL_CAS
    assert res.period_start == date(2026, 11, 1)
    assert res.period_end == date(2026, 11, 30)
    assert res.pan_masked == "AB***1234F"

    assert len(res.holdings) == 5
    stocks = [h for h in res.holdings if h.asset_class == AssetClass.STOCK]
    mfs = [h for h in res.holdings if h.asset_class == AssetClass.MUTUAL_FUND]
    bonds = [h for h in res.holdings if h.asset_class == AssetClass.BOND]

    assert len(stocks) == 3
    # Same ISIN across two different demat accounts preserved separately
    reliance_rows = [s for s in stocks if s.isin == "INE002A01018"]
    assert len(reliance_rows) == 2
    assert {r.demat_account for r in reliance_rows} == {"IN300000-11223344", "12088700-99887766"}
    # Zero-qty exited stock preserved
    infy = [s for s in stocks if s.isin == "INE009A01021"][0]
    assert infy.quantity == Decimal("0.0000")

    assert len(mfs) == 1
    assert mfs[0].isin == "INF879O01027"
    assert mfs[0].quantity == Decimal("25.5000")

    assert len(bonds) == 1
    assert bonds[0].isin == "INE134E08KJ9"
    assert bonds[0].quantity == Decimal("5.0000")
    assert bonds[0].current_value == Decimal("50750.00")


def test_cdsl_ecas_extracts_corporate_actions_bonus_split_dividend():
    pdf_bytes = _make_pdf(SAMPLE_CDSL_ECAS)
    res = investment_parser_registry.parse_statement(pdf_bytes, "CDSL_eCAS_Nov2026.pdf")
    assert res.parsing_success is True
    assert res.source_type == StatementSource.CDSL_CAS
    assert len(res.holdings) == 1
    assert res.holdings[0].demat_account == "12081600-55443322"

    txs = res.transactions
    assert len(txs) == 4
    assert [t.tx_type for t in txs] == ["BUY", "BONUS", "SPLIT", "DIVIDEND"]
    assert txs[1].units == Decimal("4.0000")
    assert txs[1].price_or_nav == Decimal("0.00")
    assert txs[2].split_ratio == Decimal("2")
    assert txs[3].units == Decimal("0.0000")
    assert txs[3].amount == Decimal("360.00")


def test_nsdl_ecas_conglomerates_integer_quantities_and_bond_tx_lines():
    sample = """NSDL Consolidated Account Statement (e-CAS)
Statement for the period 01-Nov-2026 to 30-Nov-2026
PAN: ABCDE1234F

Demat Account: ZERODHA  DP ID: 12081600  Client ID: 55443322
Equities (E)
INE155A01022  TATA MOTORS LIMITED        10    900.00   950.00   9500.00
INE081A01020  TATA STEEL LIMITED         25    150.00   160.00   4000.00

Demat Transactions
12-Nov-2026  INE134E08KJ9  PFC BOND 7.50% 2033  BUY  5  10000.00  50000.00
"""
    res = investment_parser_registry.parse_statement(_make_pdf(sample), "NSDL_Conglomerate.pdf")
    assert res.parsing_success is True
    assert len(res.holdings) == 2
    assert res.holdings[0].symbol != res.holdings[1].symbol
    assert res.holdings[0].quantity == Decimal("10")
    assert res.holdings[1].quantity == Decimal("25")
    assert len(res.transactions) == 1
    assert res.transactions[0].asset_class == AssetClass.BOND
    assert res.transactions[0].units == Decimal("5")


def test_cdsl_ecas_multiline_tables_and_empty_nsdl_section():
    multiline_cdsl = """Central Depository Services (India) Limited
CONSOLIDATED ACCOUNT STATEMENT (CAS) FOR SECURITIES HELD IN DEMAT
FORM AND INVESTMENTS IN MUTUAL FUNDS FOR THE PERIOD FROM 01-10-2026 TO 31-10-2026
PAN: ABCDE1234F
CDSL Demat Accounts
NSDL Demat Accounts
Mutual Fund Folios+

DEMAT ACCOUNTS HELD WITH CDSL
BO ID : 1208160155443322
DP Name : ZERODHA BROKING LIMITED
STATEMENT OF TRANSACTIONS FOR THE PERIOD FROM 01-10-2026 TO 31-10-2026
ISIN
Security
Transaction
Particulars
Date
Op. Bal
Credit
Debit
Cl. Bal
Stamp
Duty
(`)
INE002A01018
RELIANCE INDUSTRIES
LIMITED #
EQUITY SHARES
INITIAL PUBLIC
OFFERING
00141250 292762
CREDIT
22-10-2026
0.000
25.000
--
25.000
2.2
EP-DR Txn:29957956
CtBo:1208160000000061
26-10-2026
--
25.000
0.000
0
HOLDING STATEMENT AS ON 31-10-2026
ISIN
Security
Current
Bal
Frozen
Bal
Pledge
Bal
Pledge
Setup
Bal
Free Bal
Market
Price /
Face
Value
Value (`)
INE002A01018
RELIANCE INDUSTRIES
LIMITED # EQUITY SHARES
--
--
--
--
-- 1431.2000
0.00
Portfolio Value ` 0.00 as on 31-10-2026

DEMAT ACCOUNTS HELD WITH NSDL
DPID : IN30463311223344
DP Name : SAMPLE NSDL DP
STATEMENT OF TRANSACTIONS FOR THE PERIOD FROM 01-10-2026 TO 31-10-2026
No Transaction during the period
Nil Holding
"""
    res = investment_parser_registry.parse_statement(_make_pdf(multiline_cdsl), "OCT2026_CAS.pdf")
    assert res.parsing_success is True
    assert res.source_type == StatementSource.CDSL_CAS
    assert res.period_start == date(2026, 10, 1)
    assert res.period_end == date(2026, 10, 31)
    assert len(res.holdings) == 1
    assert res.holdings[0].asset_class == AssetClass.STOCK
    assert res.holdings[0].isin == "INE002A01018"
    assert res.holdings[0].quantity == Decimal("0")
    assert res.holdings[0].current_price == Decimal("1431.2000")
    assert res.holdings[0].demat_account == "12081601-55443322"

    assert len(res.transactions) == 2
    buy_tx, sell_tx = res.transactions
    assert buy_tx.tx_type == "BUY"
    assert buy_tx.asset_class == AssetClass.STOCK
    assert buy_tx.units == Decimal("25.000")
    assert buy_tx.charges == Decimal("2.2")
    assert buy_tx.tx_date == date(2026, 10, 22)

    assert sell_tx.tx_type == "SELL"
    assert sell_tx.asset_class == AssetClass.STOCK
    assert sell_tx.units == Decimal("25.000")
    assert sell_tx.tx_date == date(2026, 10, 26)

