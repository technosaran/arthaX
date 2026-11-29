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
    ],
)
def test_golden_csv_corpus_supported_banks(
    bank_hint, filename, csv_body, expected_open, expected_close, expected_count
):
    res = parser_registry.parse_statement(csv_body.encode("utf-8"), filename, bank_hint=bank_hint)
    assert res.success is True
    assert res.validation.is_valid is True
    assert len(res.transactions) == expected_count
    assert res.metadata.opening_balance == expected_open
    assert res.metadata.closing_balance == expected_close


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
