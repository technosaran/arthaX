"""
Golden Bank Statement Test Corpus
Parameterized fixture suite verifying SBI, HDFC, ICICI, Axis, Kotak, Indian Bank,
and Generic Indian banks across edge cases: newest-first ordering, same-day multiple
transactions, zero/negative balances, UPI P2P/P2M, NEFT/IMPS/RTGS, refunds, and missing opening balance.
"""

from decimal import Decimal
import pymupdf
import pytest

from calculation_engine.bank_ingestion.parser_registry import parser_registry


def _make_pdf(lines: list[str], password: str | None = None) -> bytes:
    doc = pymupdf.open()
    page = doc.new_page()
    y = 45
    for ln in lines:
        page.insert_text((40, y), ln, fontsize=9)
        y += 16
    if password:
        raw = doc.tobytes(
            encryption=pymupdf.PDF_ENCRYPT_AES_256,
            owner_pw=password,
            user_pw=password,
            permissions=pymupdf.PDF_PERM_ACCESSIBILITY | pymupdf.PDF_PERM_PRINT,
        )
    else:
        raw = doc.tobytes()
    doc.close()
    return raw


@pytest.mark.parametrize(
    "bank_hint,filename,csv_body,expected_open,expected_close,expected_count",
    [
        (
            "SBI",
            "sbi_same_day_zero.csv",
            "Account No: 000012345678\n"
            "Txn Date,Value Date,Description,Ref No./Cheque No.,Branch Code,Debit,Credit,Balance\n"
            "01/11/2026,01/11/2026,UPI/P2M/111111111111/SWIGGY,UPI/111,0,500.00,,500.00\n"
            "01/11/2026,01/11/2026,UPI/P2P/222222222222/RAHUL,UPI/222,0,500.00,,0.00\n"
            "02/11/2026,02/11/2026,REFUND AMAZON ORDER,REF333,0,,500.00,500.00\n",
            Decimal("1000.00"),
            Decimal("500.00"),
            3,
        ),
        (
            "HDFC",
            "hdfc_golden.csv",
            "HDFC BANK LTD\nOpening Balance: 10000.00\n"
            "Date,Narration,Chq/Ref No,Value Dt,Withdrawal Amt,Deposit Amt,Closing Balance\n"
            "03/11/2026,NEFT/12345678/CLIENT,REF1,03/11/2026,,15000.00,25000.00\n"
            "04/11/2026,IMPS/98765432/VENDOR,REF2,04/11/2026,5000.00,,20000.00\n",
            Decimal("10000.00"),
            Decimal("20000.00"),
            2,
        ),
        (
            "ICICI",
            "icici_negative_od.csv",
            "ICICI Bank Statement\nOpening Balance: -1000.00\n"
            "Transaction Date,Value Date,Cheque Number,Transaction Remarks,Withdrawal Amount (INR ),Deposit Amount (INR ),Balance (INR )\n"
            "01/11/2026,01/11/2026,CHQ1,RTGS PAYMENT OUT,2000.00,,-3000.00\n"
            "05/11/2026,05/11/2026,CHQ2,SALARY DEPOSIT,,5000.00,2000.00\n",
            Decimal("-1000.00"),
            Decimal("2000.00"),
            2,
        ),
        (
            "AXIS",
            "axis_golden.csv",
            "AXIS BANK STATEMENT\nOpening Balance: 5000.00\n"
            "Tran Date,Value Date,Transaction Particulars,Chq No,Amount,DR/CR,Balance\n"
            "01/11/2026,01/11/2026,UPI/ZOMATO,R1,250.00,DR,4750.00\n"
            "02/11/2026,02/11/2026,INTEREST CREDIT,R2,50.00,CR,4800.00\n",
            Decimal("5000.00"),
            Decimal("4800.00"),
            2,
        ),
        (
            "INDIAN_BANK",
            "indian_bank_golden.csv",
            "INDIAN BANK\nAccount No: XXXXXX4333\n"
            "Date,Particulars,Cheque No,Withdrawals(Dr),Deposits(Cr),Balance\n"
            "10/11/2026,NEFT CR SETTLEMENT,,0.00,8000.00,18000.00\n"
            "11/11/2026,UPI/DR/ZERODHA,,1000.00,0.00,17000.00\n",
            Decimal("10000.00"),
            Decimal("17000.00"),
            2,
        ),
        (
            "KOTAK",
            "kotak_golden_refund_reversal.csv",
            "KOTAK MAHINDRA BANK\nCRN: 99887766\nOpening Balance: 12000.00\n"
            "Date,Description,Chq / Ref No,Amount,Dr / Cr,Balance\n"
            "01/11/2026,POS/FLIPKART PURCHASE,R10,2500.00,DR,9500.00\n"
            "02/11/2026,FLIPKART REFUND REVERSAL,R11,2500.00,CR,12000.00\n",
            Decimal("12000.00"),
            Decimal("12000.00"),
            2,
        ),
    ],
)
def test_golden_csv_corpus_supported_banks(
    bank_hint, filename, csv_body, expected_open, expected_close, expected_count
):
    res = parser_registry.parse_statement(csv_body.encode("utf-8"), filename, bank_hint=bank_hint)
    assert res.success is True
    assert res.import_eligible is True
    assert res.validation.is_valid is True
    assert len(res.transactions) == expected_count
    assert res.metadata.opening_balance == expected_open
    assert res.metadata.closing_balance == expected_close


def _make_multipage_pdf(pages_lines: list[list[str]]) -> bytes:
    doc = pymupdf.open()
    for page_lines in pages_lines:
        page = doc.new_page()
        y = 45
        for ln in page_lines:
            page.insert_text((40, y), ln, fontsize=9)
            y += 16
    raw = doc.tobytes()
    doc.close()
    return raw


@pytest.mark.parametrize(
    "bank_name,filename,lines",
    [
        (
            "SBI",
            "sbi_golden.pdf",
            [
                "STATE BANK OF INDIA - ACCOUNT STATEMENT",
                "Account Number: 12345678901   IFSC: SBIN0001234",
                "Opening Balance: 10,000.00   Closing Balance: 14,500.00",
                "01/11/2026 01/11/2026 UPI/DR/SWIGGY 500.00 Dr 9,500.00",
                "05/11/2026 05/11/2026 SALARY CREDIT 5,000.00 Cr 14,500.00",
            ],
        ),
        (
            "HDFC",
            "hdfc_golden.pdf",
            [
                "HDFC BANK STATEMENT",
                "Account Number: 50100412345678   HDFC0000001",
                "Opening Balance: 20,000.00   Closing Balance: 18,500.00",
                "02/11/2026 UPI AMAZON PURCHASE 1500.00 18500.00 DR",
            ],
        ),
        (
            "ICICI",
            "icici_golden.pdf",
            [
                "ICICI BANK STATEMENT",
                "Account Number: 001105123456   ICIC0000011",
                "Opening Balance: 5,000.00   Closing Balance: 7,500.00",
                "03/11/2026 REFUND REVERSAL CREDIT 2500.00 7500.00 CR",
            ],
        ),
        (
            "AXIS",
            "axis_golden.pdf",
            [
                "AXIS BANK STATEMENT",
                "Account Number: 918010012345678   UTIB0000001",
                "Opening Balance: 15,000.00   Closing Balance: 13,800.00",
                "04/11/2026 UPI ZOMATO 1200.00 13800.00 DR",
            ],
        ),
        (
            "KOTAK",
            "kotak_golden.pdf",
            [
                "KOTAK MAHINDRA BANK STATEMENT",
                "CRN: 123456789   KKBK0000001",
                "Opening Balance: 10,000.00   Closing Balance: 10,500.00",
                "06/11/2026 INTEREST CREDIT 500.00 10500.00 CR",
            ],
        ),
        (
            "INDIAN_BANK",
            "indian_bank_golden.pdf",
            [
                "INDIAN BANK e-Statement",
                "Account No: XXXXXXXX5678   IFSC: IDIB000C001",
                "Opening Balance: 10,000.00   Closing Balance: 14,500.00",
                "10 Nov 2026 BY NEFT CR SALARY - - 5,000.00 15,000.00",
                "12 Nov 2026 TRANSFER TO UPI/DR/ZOMATO - 500.00 - 14,500.00",
            ],
        ),
    ],
)
def test_golden_pdf_all_6_major_banks_and_duplicate_hash(bank_name, filename, lines):
    pdf_bytes = _make_pdf(lines)
    res1 = parser_registry.parse_statement(pdf_bytes, filename)
    res2 = parser_registry.parse_statement(pdf_bytes, filename)
    assert res1.success is True
    assert res1.import_eligible is True
    assert res1.bank_name == bank_name
    assert res1.file_hash == res2.file_hash
    assert all(tx.raw_metadata for tx in res1.transactions)
    assert all(0.0 <= tx.direction_confidence <= 1.0 for tx in res1.transactions)


def test_narration_cannot_override_contradictory_running_balance():
    # Narration contains 'SALARY' (a credit cue), yet running balance strictly drops from 10,000 to 9,000
    pdf_bytes = _make_pdf(
        [
            "HDFC BANK STATEMENT",
            "Account Number: 50100412345678   HDFC0000001",
            "Opening Balance: 10000.00   Closing Balance: 9000.00",
            "05/11/2026 SALARY REVERSAL CLAWBACK 1000.00 9000.00",
        ]
    )
    res = parser_registry.parse_statement(pdf_bytes, "hdfc_contra.pdf")
    assert res.success is True
    assert res.transactions[0].direction == "DEBIT"
    assert "RUNNING_BALANCE" in res.transactions[0].direction_reason


def test_explicit_contradictory_running_balance_fails_validation():
    csv_bytes = (
        "HDFC BANK LTD\nOpening Balance: 10000.00\n"
        "Date,Narration,Chq/Ref No,Value Dt,Withdrawal Amt,Deposit Amt,Closing Balance\n"
        "10/11/2026,DEBIT ENTRY,R1,10/11/2026,500.00,,10500.00\n"  # Explicit Withdrawal raised balance!
    ).encode("utf-8")
    res = parser_registry.parse_statement(csv_bytes, "hdfc_broken_chain.csv")
    assert res.success is False
    assert res.import_eligible is False
    assert res.validation.is_valid is False


def test_missing_balances_hdfc_pdf_never_manufactures_opening_balance():
    pdf_bytes = _make_pdf(
        [
            "HDFC BANK STATEMENT",
            "Account Number: 50100412345678   HDFC0000001",
            "Closing Balance: 15000.00",
            "10/11/2026 UPI SWIGGY 500.00 DR",
            "12/11/2026 SALARY CREDIT 5500.00 CR",
        ]
    )
    res = parser_registry.parse_statement(pdf_bytes, "hdfc_no_open.pdf")
    assert res.success is False
    assert res.import_eligible is False
    assert res.reconciliation_status == "REVIEW_REQUIRED"
    assert res.validation.opening_balance_source == "UNVERIFIED"


def test_multipage_statement_across_pages_reconciles():
    pdf_bytes = _make_multipage_pdf(
        [
            [
                "HDFC BANK STATEMENT",
                "Account Number: 50100412345678   HDFC0000001",
                "Opening Balance: 10000.00",
                "01/11/2026 UPI ZOMATO 500.00 9500.00 DR",
                "05/11/2026 SALARY DEPOSIT 20000.00 29500.00 CR",
            ],
            [
                "HDFC BANK STATEMENT (Page 2)",
                "10/11/2026 AMAZON PURCHASE 4500.00 25000.00 DR",
                "12/11/2026 REFUND AMAZON 500.00 25500.00 CR",
                "Closing Balance: 25500.00",
            ],
        ]
    )
    res = parser_registry.parse_statement(pdf_bytes, "hdfc_multipage.pdf")
    assert res.success is True
    assert res.import_eligible is True
    assert len(res.transactions) == 4
    assert res.metadata.opening_balance == Decimal("10000.00")
    assert res.metadata.closing_balance == Decimal("25500.00")


@pytest.mark.parametrize(
    "bank_label,filename",
    [
        ("PUNJAB NATIONAL BANK", "pnb_stmt.pdf"),
        ("BANK OF BARODA", "bob_stmt.pdf"),
        ("CANARA BANK", "canara_stmt.pdf"),
        ("UNION BANK OF INDIA", "union_stmt.pdf"),
        ("FEDERAL BANK", "federal_stmt.pdf"),
    ],
)
def test_golden_generic_pdf_psu_and_private_banks_newest_first_with_password(bank_label, filename):
    pdf_bytes = _make_pdf(
        [
            f"{bank_label} - e-Statement",
            "Account Number: XXXXXX7890",
            "Opening Balance: 10,000.00   Closing Balance: 14,250.00",
            "15 Nov 2026 UPI/DR/RENT 5,000.00 Dr 14,250.00",
            "12 Nov 2026 NEFT DEPOSIT 9,250.00 Cr 19,250.00",
        ],
        password="secret123",
    )
    res = parser_registry.parse_statement(pdf_bytes, filename, passwords=["secret123"])
    assert res.success is True
    assert res.validation.is_valid is True
    assert res.status == "RECONCILED"
    assert res.metadata.opening_balance == Decimal("10000.00")
    assert res.metadata.closing_balance == Decimal("14250.00")
    assert len(res.transactions) == 2
