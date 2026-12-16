"""
Financial Calculation Engine - Bank Adapters Hardening Unit Tests
Verifies that bank adapters (SBI, Indian Bank, Generic CSV) strictly reject NaN, Infinity,
and malformed amount formats, record parsing errors, and never silently convert corrupted
amounts into 0.00.
"""

from decimal import Decimal
import pytest

from calculation_engine.bank_ingestion.sbi_adapter import (
    parse_amount,
    InvalidAmountError,
    SbiBankAdapter,
)
from calculation_engine.bank_ingestion.indian_bank_adapter import IndianBankAdapter


def test_parse_amount_valid_values():
    assert parse_amount("100.50") == Decimal("100.50")
    assert parse_amount("₹1,25,000.75") == Decimal("125000.75")
    assert parse_amount("500.00 Cr") == Decimal("500.00")
    assert parse_amount("250.25 Dr") == Decimal("250.25")
    assert parse_amount(1500) == Decimal("1500.00")
    assert parse_amount(Decimal("99.99")) == Decimal("99.99")


def test_parse_amount_valid_placeholders():
    # Legitimate empty / placeholder cells return 0.00
    assert parse_amount(None) == Decimal("0.00")
    assert parse_amount("") == Decimal("0.00")
    assert parse_amount("-") == Decimal("0.00")
    assert parse_amount("--") == Decimal("0.00")
    assert parse_amount("NA") == Decimal("0.00")
    assert parse_amount("Nil") == Decimal("0.00")


def test_parse_amount_rejects_nan_and_infinity():
    with pytest.raises(InvalidAmountError):
        parse_amount("NaN")

    with pytest.raises(InvalidAmountError):
        parse_amount(float("nan"))

    with pytest.raises(InvalidAmountError):
        parse_amount("Infinity")

    with pytest.raises(InvalidAmountError):
        parse_amount("-Infinity")


def test_parse_amount_rejects_corrupted_strings():
    with pytest.raises(InvalidAmountError) as exc:
        parse_amount("CORRUPTED_AMOUNT_123XYZ")
    assert "Invalid monetary amount format" in str(exc.value)

    with pytest.raises(InvalidAmountError):
        parse_amount("12.34.56.78")


def test_parse_amount_rejects_reference_numbers_as_money():
    # Regression (Dec 2026 SBI e-statement): a reference number merged into
    # the credit cell parsed as Credits(91452627767.17), breaking reconciliation.
    with pytest.raises(InvalidAmountError):
        parse_amount("91452627767.17")
    with pytest.raises(InvalidAmountError):
        parse_amount("914526277671")  # bare 12-digit RRN, no decimal/grouping
    with pytest.raises(InvalidAmountError):
        parse_amount("123456789")  # 9-digit bare integer
    with pytest.raises(InvalidAmountError):
        parse_amount(91452627767.17)
    with pytest.raises(InvalidAmountError):
        parse_amount("91,45,26,27,767.17")  # grouped but above sane cap
    with pytest.raises(InvalidAmountError):
        parse_amount("1,2,3.45")  # invalid grouping
    # Legit large-but-sane amounts still parse.
    assert parse_amount("9,99,99,999.99") == Decimal("99999999.99")
    assert parse_amount("500000.00") == Decimal("500000.00")
    assert parse_amount("125000") == Decimal("125000.00")


def test_sbi_csv_detects_malformed_amount_in_row():
    adapter = SbiBankAdapter()
    # CSV where Row 1 has valid amount, but Row 2 has a corrupted debit amount
    corrupt_csv = (
        "Txn Date,Value Date,Description,Ref No./Cheque No.,Branch Code,Debit,Credit,Balance\n"
        "01/11/2026,01/11/2026,Valid Salary Credit,,0001,,50000.00,50000.00\n"
        "05/11/2026,05/11/2026,Corrupted ATM Wdl,,0001,CORRUPTED_AMOUNT,,45000.00\n"
        "10/11/2026,10/11/2026,Valid Grocery Debit,,0001,1500.00,,43500.00\n"
    ).encode("utf-8")

    result = adapter.parse(corrupt_csv, "sbi_statement.csv")
    assert result.success is False  # Marked invalid due to corrupted row
    assert result.validation.is_valid is False
    assert any("Row 2" in err and "CORRUPTED_AMOUNT" in err for err in result.validation.errors)
    # The valid transactions were still extracted safely
    assert len(result.transactions) == 2


def test_indian_bank_csv_detects_malformed_amount():
    adapter = IndianBankAdapter()
    corrupt_csv = (
        "Date,Particulars,Cheque No,Withdrawals(Dr),Deposits(Cr),Balance\n"
        "01/11/2026,Opening Deposit,, ,20000.00,20000.00\n"
        "03/11/2026,Corrupted Transfer,,,MALFORMED_VAL,20000.00\n"
    ).encode("utf-8")

    result = adapter.parse(corrupt_csv, "indian_bank_statement.csv")
    assert result.success is False
    assert result.validation.is_valid is False
    assert any("Row 2" in err and "MALFORMED_VAL" in err for err in result.validation.errors)


def test_hdfc_icici_axis_kotak_csv_sanitizes_formulas_handles_bom_and_flags_bad_rows():
    from calculation_engine.bank_ingestion.hdfc_adapter import HdfcBankAdapter
    from calculation_engine.bank_ingestion.icici_adapter import IciciBankAdapter
    from calculation_engine.bank_ingestion.axis_adapter import AxisBankAdapter
    from calculation_engine.bank_ingestion.kotak_adapter import KotakBankAdapter
    from calculation_engine.bank_ingestion.generic_csv_adapter import GenericCsvBankAdapter

    hdfc_csv = (
        "\ufeffDate,Narration,Chq/Ref No,Value Dt,Withdrawal Amt,Deposit Amt,Closing Balance\n"
        "01/11/2026,=CMD|'/C calc'!A0,REF1,01/11/2026,500.00,,9500.00\n"
        "99/99/2026,Bad Date Row,REF2,99/99/2026,200.00,,9300.00\n"
        "02/11/2026,+SUM(1+1),REF3,02/11/2026,,1000.00,10500.00\n"
    ).encode("utf-8")
    res_hdfc = HdfcBankAdapter().parse(hdfc_csv, "hdfc.csv")
    assert res_hdfc.success is False
    assert res_hdfc.validation.is_valid is False
    assert any("Invalid transaction date '99/99/2026'" in e for e in res_hdfc.validation.errors)
    assert not res_hdfc.transactions[0].original_narration.startswith("=")
    assert not res_hdfc.transactions[1].original_narration.startswith("+")

    icici_csv = (
        "\ufeffTransaction Date,Value Date,Cheque Number,Transaction Remarks,Withdrawal Amount (INR ),Deposit Amount (INR ),Balance (INR )\n"
        "01/11/2026,01/11/2026,REF1,@HYPERLINK(\"evil\"),BAD_NUM,,9500.00\n"
        "02/11/2026,02/11/2026,REF2,=1+1,,1000.00,11000.00\n"
    ).encode("utf-8")
    res_icici = IciciBankAdapter().parse(icici_csv, "icici.csv")
    assert res_icici.success is False
    assert any("BAD_NUM" in e for e in res_icici.validation.errors)
    assert not res_icici.transactions[0].original_narration.startswith("=")

    axis_csv = (
        "\ufeffTran Date,Value Date,Transaction Particulars,Chq No,Amount,DR/CR,Balance\n"
        "01/11/2026,01/11/2026,=CMD(),R1,500.00,DR,9500.00\n"
        "2026-02-30,2026-02-30,Bad Feb30,R2,100.00,DR,9400.00\n"
    ).encode("utf-8")
    res_axis = AxisBankAdapter().parse(axis_csv, "axis.csv")
    assert res_axis.success is False
    assert any("Invalid transaction date '2026-02-30'" in e for e in res_axis.validation.errors)
    assert not res_axis.transactions[0].original_narration.startswith("=")

    kotak_csv = (
        "\ufeffDate,Description,Chq / Ref No,Amount,Dr / Cr,Balance\n"
        "01/11/2026,=EXEC(),R1,BAD_AMT,DR,9500.00\n"
        "02/11/2026,Salary,R2,1000.00,CR,11000.00\n"
    ).encode("utf-8")
    res_kotak = KotakBankAdapter().parse(kotak_csv, "kotak.csv")
    assert res_kotak.success is False
    assert any("BAD_AMT" in e for e in res_kotak.validation.errors)

    gen_csv = (
        "\ufeffDate,Description,Amount,Balance\n"
        "99/99/2026,Bad Date,500.00,9500.00\n"
        "02/11/2026,Salary,1000.00 CR,11000.00\n"
    ).encode("utf-8")
    res_gen = GenericCsvBankAdapter().parse(gen_csv, "generic.csv")
    assert res_gen.success is False
    assert any("Invalid transaction date '99/99/2026'" in e for e in res_gen.validation.errors)


def test_visual_pdf_balance_cr_marker_never_overrides_debit_direction():
    import pymupdf
    from calculation_engine.bank_ingestion.parser_registry import parser_registry

    doc = pymupdf.open()
    page = doc.new_page()
    lines = [
        "HDFC BANK LIMITED",
        "Account Number: 50100123456789",
        "Opening Balance: 11,000.00",
        "01/01/2026 UPI-SWIGGY-SWIGGY@ICICI 450.00 10,550.00 CR",
        "02/01/2026 NEFT-SALARY-ACME CORP 50,000.00 CR 60,550.00 CR",
        "Closing Balance: 60,550.00",
    ]
    y = 50
    for ln in lines:
        page.insert_text((50, y), ln, fontsize=10)
        y += 14
    pdf_bytes = doc.tobytes()
    doc.close()

    res = parser_registry.parse_statement(pdf_bytes, "hdfc_cr_balance.pdf")
    assert res.success is True
    assert res.validation.is_valid is True
    assert res.reconciliation_status == "RECONCILED"
    assert res.transactions[0].direction == "DEBIT"
    assert res.transactions[0].amount == Decimal("450.00")
    assert res.transactions[1].direction == "CREDIT"
    assert res.transactions[1].amount == Decimal("50000.00")


def test_render_extract_client_ip_uses_forwarded_header(monkeypatch):
    from starlette.requests import Request
    from calculation_engine.api.rate_limit import extract_client_ip

    monkeypatch.delenv("VERCEL", raising=False)
    monkeypatch.delenv("TRUST_PROXY_HEADERS", raising=False)
    monkeypatch.setenv("RENDER", "true")

    scope = {
        "type": "http",
        "method": "GET",
        "path": "/api/py/health",
        "headers": [
            (b"x-forwarded-for", b"203.0.113.42, 10.237.26.192"),
        ],
        "client": ("10.237.26.192", 12345),
    }
    req = Request(scope)
    assert extract_client_ip(req) == "203.0.113.42"


def test_bank_adapters_reject_zerodha_demat_and_parse_bordered_hdfc_tables():
    import pymupdf
    from calculation_engine.bank_ingestion.hdfc_adapter import HdfcBankAdapter
    from calculation_engine.bank_ingestion.icici_adapter import IciciBankAdapter
    from calculation_engine.bank_ingestion.axis_adapter import AxisBankAdapter
    from calculation_engine.bank_ingestion.kotak_adapter import KotakBankAdapter
    from calculation_engine.bank_ingestion.sbi_adapter import SbiBankAdapter
    from calculation_engine.bank_ingestion.parser_registry import parser_registry

    doc = pymupdf.open()
    page = doc.new_page()
    for idx, line in enumerate([
        "Zerodha Broking Ltd - Retention Statement",
        "DP ID: 12081600  BO ID: 1208160012345678",
        "ISIN: INE002A01018  Client ID: HXH648",
        "HDFC BANK settlement reference",
    ]):
        page.insert_text((50, 50 + idx * 14), line, fontsize=10)
    demat_pdf = doc.tobytes()
    doc.close()

    for adapter in (HdfcBankAdapter(), IciciBankAdapter(), AxisBankAdapter(), KotakBankAdapter(), SbiBankAdapter()):
        res = adapter.parse(demat_pdf, "HXH648-funds.pdf")
        assert res.success is False
        assert "NON_BANK_INVESTMENT_DOCUMENT" in res.errors

    reg_res = parser_registry.parse_statement(demat_pdf, "HXH648-account.pdf")
    assert reg_res.success is False
    assert "NON_BANK_INVESTMENT_DOCUMENT" in reg_res.errors

    # Bordered HDFC table PDF (with leading Sr No column so line regex returns 0 -> table extractor runs)
    doc2 = pymupdf.open()
    p2 = doc2.new_page()
    p2.insert_text(
        (40, 36),
        "HDFC BANK LIMITED\nAccount Number: 50100123456789\nOpening Balance: 10,000.00  Closing Balance: 11,000.00",
        fontsize=9,
    )
    cols = [40, 80, 160, 310, 395, 480, 565]
    rows_y = [75, 100, 125, 150]
    for y in rows_y:
        p2.draw_line((cols[0], y), (cols[-1], y))
    for x in cols:
        p2.draw_line((x, rows_y[0]), (x, rows_y[-1]))
    headers = ["Sr", "Date", "Narration", "Withdrawal", "Deposit", "Balance"]
    r1 = ["1", "01/03/2026", "UPI/SWIGGY", "250.00", "", "9,750.00"]
    r2 = ["2", "02/03/2026", "NEFT/SALARY", "", "1,250.00", "11,000.00"]
    for c_idx, txt in enumerate(headers):
        p2.insert_text((cols[c_idx] + 4, rows_y[0] + 16), txt, fontsize=8)
    for c_idx, txt in enumerate(r1):
        p2.insert_text((cols[c_idx] + 4, rows_y[1] + 16), txt, fontsize=8)
    for c_idx, txt in enumerate(r2):
        p2.insert_text((cols[c_idx] + 4, rows_y[2] + 16), txt, fontsize=8)
    hdfc_table_pdf = doc2.tobytes()
    doc2.close()

    res_table = HdfcBankAdapter().parse(hdfc_table_pdf, "hdfc_bordered.pdf")
    assert res_table.success is True
    assert len(res_table.transactions) == 2
    assert res_table.reconciliation_status == "RECONCILED"


def test_gmail_service_skips_attachment_by_filename_when_attachment_id_rotates(monkeypatch):
    import calculation_engine.bank_ingestion.gmail_service as gs

    called = {"get_att": False}
    svc = gs.GmailStatementIngestor(access_token="tok")

    monkeypatch.setattr(svc, "search_all_messages", lambda **k: [{"id": "msg_rot_1"}])
    monkeypatch.setattr(
        svc,
        "fetch_message_detail",
        lambda mid: {
            "id": mid,
            "payload": {
                "headers": [
                    {"name": "Subject", "value": "Your e-Account Statement"},
                    {"name": "From", "value": "estatement@sbi.co.in"},
                    {"name": "Date", "value": "Wed, 16 Dec 2026 08:00:00 +0530"},
                ],
                "parts": [
                    {
                        "filename": "Email_Statement_14122026.pdf",
                        "body": {"attachmentId": "ROTATED_NEW_ATT_ID_999", "size": 12345},
                    }
                ],
            },
        },
    )

    def fail_if_downloaded(*a, **k):
        called["get_att"] = True
        return b""

    monkeypatch.setattr(svc, "download_attachment", fail_if_downloaded)
    out = svc.sync_statements(
        max_messages=5,
        include_cas=False,
        include_alerts=False,
        skip_message_ids=[],
        skip_attachment_keys=["msg_rot_1::filename:email_statement_14122026.pdf"],
    )
    assert called["get_att"] is False
    assert out["statements"] == []
