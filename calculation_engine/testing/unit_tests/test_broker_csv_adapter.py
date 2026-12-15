"""
Unit tests for Broker CSV adapters (Zerodha Console, Groww, Generic Investment CSV)
and FastAPI endpoint /api/py/investments/parse-statement.
"""

import base64
import os
from datetime import date
from decimal import Decimal
import pymupdf
from fastapi.testclient import TestClient

from calculation_engine.investment_ingestion import (
    AssetClass,
    StatementSource,
    investment_parser_registry,
)


ZERODHA_HOLDINGS_CSV = """Instrument,Qty.,Avg. cost,LTP,Cur. val,P&L,Net chg.,Day chg.
RELIANCE,10,2450.00,2900.00,29000.00,4500.00,18.37%,0.50%
INFY,5,1500.00,1800.00,9000.00,1500.00,20.00%,-0.20%
"""

ZERODHA_TRADEBOOK_CSV = """symbol,isin,trade_date,exchange,segment,series,trade_type,auction,quantity,price,trade_id,order_id,order_execution_time
RELIANCE,INE002A01018,2026-11-10,NSE,EQ,EQ,buy,false,5,2800.00,1001,2001,2026-11-10T10:15:00
RELIANCE,INE002A01018,2026-11-18,NSE,EQ,EQ,sell,false,2,2920.00,1002,2002,2026-11-18T14:20:00
"""

GROWW_MF_CSV = """Scheme Name,Folio Number,ISIN,Order Type,Units,NAV,Amount,Execution Date
Parag Parikh Flexi Cap Fund Direct Growth,123456/78,INF879O01027,SIP,58.1395,86.00,5000.00,2026-11-05
"""

GENERIC_INVESTMENT_CSV = """asset_class,symbol,name,isin,demat_account,date,type,quantity,price,amount,charges
BOND,,PFC 7.50% 2033,INE134E08KJ9,INDIABONDS,2026-11-12,BUY,5,10000.00,50000.00,0.00
"""


def test_zerodha_holdings_and_tradebook_csv():
    res_hold = investment_parser_registry.parse_statement(
        ZERODHA_HOLDINGS_CSV.encode("utf-8"),
        "holdings.csv",
    )
    assert res_hold.parsing_success is True
    assert res_hold.source_type == StatementSource.ZERODHA_CSV
    assert len(res_hold.holdings) == 2
    assert res_hold.holdings[0].symbol == "RELIANCE"
    assert res_hold.holdings[0].demat_account == "ZERODHA"
    assert res_hold.holdings[0].quantity == Decimal("10")
    assert res_hold.holdings[0].avg_cost == Decimal("2450.00")

    res_tb = investment_parser_registry.parse_statement(
        ZERODHA_TRADEBOOK_CSV.encode("utf-8"),
        "tradebook-EQ.csv",
    )
    assert res_tb.parsing_success is True
    assert res_tb.source_type == StatementSource.ZERODHA_CSV
    assert len(res_tb.transactions) == 2
    assert res_tb.transactions[0].tx_type == "BUY"
    assert res_tb.transactions[0].isin == "INE002A01018"
    assert res_tb.transactions[1].tx_type == "SELL"
    assert res_tb.transactions[0].dedup_hash is not None


def test_groww_and_generic_investment_csv():
    res_groww = investment_parser_registry.parse_statement(
        GROWW_MF_CSV.encode("utf-8"),
        "groww_mf_orders.csv",
    )
    assert res_groww.parsing_success is True
    assert res_groww.source_type == StatementSource.GROWW_CSV
    assert len(res_groww.transactions) == 1
    assert res_groww.transactions[0].asset_class == AssetClass.MUTUAL_FUND
    assert res_groww.transactions[0].tx_type == "SIP"
    assert res_groww.transactions[0].isin == "INF879O01027"

    res_gen = investment_parser_registry.parse_statement(
        GENERIC_INVESTMENT_CSV.encode("utf-8"),
        "bonds_export.csv",
    )
    assert res_gen.parsing_success is True
    assert res_gen.source_type == StatementSource.GENERIC_INVESTMENT_CSV
    assert len(res_gen.transactions) == 1
    assert res_gen.transactions[0].asset_class == AssetClass.BOND
    assert res_gen.transactions[0].isin == "INE134E08KJ9"


def test_fastapi_parse_investment_statement_endpoint(monkeypatch):
    from calculation_engine.api.auth import create_service_delegation_token
    from api.index import app

    test_key = "test-internal-key-123456"
    delegation_secret = "test-delegation-secret-123456-distinct"
    monkeypatch.setenv("INTERNAL_SERVICE_KEY", test_key)
    monkeypatch.setenv("SERVICE_DELEGATION_SECRET", delegation_secret)
    delegation_token = create_service_delegation_token("user-test-123")

    client = TestClient(app)
    headers = {
        "X-Internal-Service-Key": test_key,
        "X-Service-Delegation-Token": delegation_token,
        "X-User-Id": "user-test-123",
    }

    payload = {
        "filename": "tradebook.csv",
        "content_base64": base64.b64encode(ZERODHA_TRADEBOOK_CSV.encode("utf-8")).decode("ascii"),
    }
    resp = client.post("/api/py/investments/parse-statement", json=payload, headers=headers)
    assert resp.status_code == 200
    body = resp.json()
    assert body["parsing_success"] is True
    assert body["source_type"] == "ZERODHA_CSV"
    assert len(body["transactions"]) == 2

    # Encrypted PDF without passwords returns 422 with PASSWORD_REQUIRED
    doc = pymupdf.open()
    p = doc.new_page()
    p.insert_text((40, 40), "NSDL Consolidated Account Statement")
    enc_bytes = doc.tobytes(encryption=pymupdf.PDF_ENCRYPT_AES_256, user_pw="ABCDE1234F", owner_pw="owner")
    doc.close()

    resp_locked = client.post(
        "/api/py/investments/parse-statement",
        json={
            "filename": "NSDL_CAS.pdf",
            "content_base64": base64.b64encode(enc_bytes).decode("ascii"),
        },
        headers=headers,
    )
    assert resp_locked.status_code == 422
    detail = resp_locked.json()["detail"]
    assert detail["error_code"] == "PASSWORD_REQUIRED"


def test_broker_csv_rejects_malformed_dates_and_bad_isin_with_review_precedence():
    from calculation_engine.investment_ingestion import (
        CompletenessStatus,
        ImportStatus,
        IngestionStatus,
        ParsingStatus,
        ReconciliationStatus,
        validate_isin,
    )

    bad_csv = """Scheme Name,Folio Number,ISIN,Order Type,Units,NAV,Amount,Execution Date
Parag Parikh Flexi Cap Fund Direct Growth,123/45,INF879O01027,SIP,50.0,100.0,5000.0,2026-11-05
Broken Date Fund,123/46,INF879O01027,SIP,20.0,100.0,2000.0,NOT_A_DATE
Malformed ISIN Fund,123/47,BAD_ISIN,BUY,10.0,100.0,1000.0,2026-11-06
"""
    res = investment_parser_registry.parse_statement(bad_csv.encode("utf-8"), "groww_partial.csv")
    assert res.parsing_success is True
    # REVIEW_REQUIRED takes precedence over PARTIAL_SUCCESS when review_reasons exist (e.g. INVALID_ISIN)
    assert res.status == IngestionStatus.REVIEW_REQUIRED
    assert res.parsing_status == ParsingStatus.PARTIAL_SUCCESS
    assert res.completeness_status == CompletenessStatus.PARTIAL
    assert res.import_status == ImportStatus.QUARANTINED
    assert res.rejected_count == 2
    assert len(res.holdings) == 0  # Malformed date row must NEVER silently become a holding
    assert len(res.transactions) == 1
    assert validate_isin("INF879O01027") == (True, True, "INF879O01027")
    assert validate_isin("INE134E08KJ9") == (True, False, "INE134E08KJ9")
    assert validate_isin("BAD_ISIN") == (False, False, "BAD_ISIN")

    partial_only_csv = """Scheme Name,Folio Number,ISIN,Order Type,Units,NAV,Amount,Execution Date
Parag Parikh Flexi Cap Fund Direct Growth,123/45,INF879O01027,SIP,50.0,100.0,5000.0,2026-11-05
Broken Date Fund,123/46,INF879O01027,SIP,20.0,100.0,2000.0,NOT_A_DATE
"""
    res_partial = investment_parser_registry.parse_statement(partial_only_csv.encode("utf-8"), "groww_date_only.csv")
    assert res_partial.parsing_success is True
    assert res_partial.status == IngestionStatus.PARTIAL_SUCCESS
    assert res_partial.parsing_status == ParsingStatus.PARTIAL_SUCCESS
    assert res_partial.import_status == ImportStatus.IMPORTED
    assert res_partial.reconciliation_status == ReconciliationStatus.PARTIAL_SNAPSHOT
    assert res_partial.rejected_count == 1
    assert len(res_partial.transactions) == 1


def test_strict_indian_decimal_parser_and_csv_malformed_number_rejection():
    from decimal import Decimal
    from calculation_engine.investment_ingestion import (
        DecimalParseStatus,
        IngestionStatus,
        parse_indian_decimal_strict,
    )

    assert parse_indian_decimal_strict("₹ 1,23,456.78").status == DecimalParseStatus.VALID
    assert parse_indian_decimal_strict("₹ 1,23,456.78").value == Decimal("123456.78")
    assert parse_indian_decimal_strict("(1,250.50)", allow_negative=True).value == Decimal("-1250.50")
    assert parse_indian_decimal_strict("500.25-", allow_negative=True).value == Decimal("-500.25")
    assert parse_indian_decimal_strict("-50", allow_negative=False).status == DecimalParseStatus.INVALID
    assert parse_indian_decimal_strict("").status == DecimalParseStatus.MISSING
    assert parse_indian_decimal_strict("N/A").status == DecimalParseStatus.MISSING
    assert parse_indian_decimal_strict("abc").status == DecimalParseStatus.INVALID
    assert parse_indian_decimal_strict("12.3.4").status == DecimalParseStatus.INVALID
    assert parse_indian_decimal_strict("=SUM(A1)").status == DecimalParseStatus.UNSUPPORTED_FORMAT
    assert parse_indian_decimal_strict("1e6").status == DecimalParseStatus.UNSUPPORTED_FORMAT
    assert parse_indian_decimal_strict("$100.00").status == DecimalParseStatus.UNSUPPORTED_FORMAT

    bad_num_csv = """symbol,isin,quantity,price,amount,date,type
RELIANCE,INE002A01018,10,2500.00,25000.00,2026-11-01,BUY
TCS,INE467B01029,bad_qty,3500.00,35000.00,2026-11-02,BUY
INFY,INE009A01021,5,1e4,50000.00,2026-11-03,BUY
"""
    res = investment_parser_registry.parse_statement(bad_num_csv.encode("utf-8"), "generic_holdings.csv")
    assert res.parsing_success is True
    assert res.status == IngestionStatus.PARTIAL_SUCCESS
    assert res.rejected_count == 2
    assert len(res.transactions) == 1
    assert any(r.get("raw_value") == "bad_qty" and r.get("parse_status") == "INVALID" and r.get("row") == 3 for r in res.rejected_rows)
    assert any(r.get("raw_value") == "1e4" and r.get("parse_status") == "UNSUPPORTED_FORMAT" and r.get("row") == 4 for r in res.rejected_rows)


def test_broker_csv_skips_preamble_metadata_and_blank_rows():
    preamble_csv = """Client Name,Investor Demo
Client ID,ZD1234
Generated On,2026-11-30

Instrument,Qty.,Avg. cost,LTP,Cur. val,P&L,Net chg.,Day chg.
RELIANCE,10,2450.00,2900.00,29000.00,4500.00,18.37%,0.50%

,,,,
INFY,5,1500.00,1800.00,9000.00,1500.00,20.00%,-0.20%
"""
    res = investment_parser_registry.parse_statement(
        preamble_csv.encode("utf-8"),
        "zerodha_holdings_with_preamble.csv",
    )
    assert res.parsing_success is True
    assert res.source_type == StatementSource.ZERODHA_CSV
    assert len(res.holdings) == 2
    assert res.rejected_count == 0
    assert res.rejected_rows == []

