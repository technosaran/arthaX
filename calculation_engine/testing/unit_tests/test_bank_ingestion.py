"""
Financial Calculation Engine - Bank Ingestion Unit Tests
Tests SBI, Indian Bank, Generic CSV parsers, password generators, and validation formulas.
"""

from decimal import Decimal
from datetime import date

from calculation_engine.bank_ingestion.models import (
    StatementMetadata,
    ParsedTransactionItem,
)
from calculation_engine.bank_ingestion.statement_validator import (
    validate_statement_math,
    validate_statement_continuity,
)
from calculation_engine.bank_ingestion.pdf_decryptor import (
    generate_candidate_passwords,
)
from calculation_engine.bank_ingestion.sbi_adapter import SbiBankAdapter
from calculation_engine.bank_ingestion.indian_bank_adapter import IndianBankAdapter
from calculation_engine.bank_ingestion.parser_registry import parser_registry


# ---------------------------------------------------------------------------
# 1. Statement Mathematical Validation Tests
# ---------------------------------------------------------------------------
def test_statement_math_validation_success():
    meta = StatementMetadata(
        bank_name="SBI",
        statement_period_start=date(2026, 11, 1),
        statement_period_end=date(2026, 11, 30),
        opening_balance=Decimal("10000.00"),
        closing_balance=Decimal("25000.00"),
    )
    txs = [
        ParsedTransactionItem(
            transaction_date=date(2026, 11, 5),
            amount=Decimal("20000.00"),
            direction="CREDIT",
            original_narration="Salary Nov",
            normalized_narration="Salary Nov",
        ),
        ParsedTransactionItem(
            transaction_date=date(2026, 11, 10),
            amount=Decimal("5000.00"),
            direction="DEBIT",
            original_narration="Rent payment",
            normalized_narration="Rent payment",
        ),
    ]
    val = validate_statement_math(meta, txs)
    assert val.is_valid is True
    assert val.calculated_closing_balance == Decimal("25000.00")
    assert val.discrepancy_amount == Decimal("0.00")
    assert len(val.errors) == 0


def test_statement_math_validation_discrepancy_detected():
    meta = StatementMetadata(
        bank_name="SBI",
        statement_period_start=date(2026, 11, 1),
        statement_period_end=date(2026, 11, 30),
        opening_balance=Decimal("10000.00"),
        closing_balance=Decimal("30000.00"),  # Intentionally incorrect
    )
    txs = [
        ParsedTransactionItem(
            transaction_date=date(2026, 11, 5),
            amount=Decimal("20000.00"),
            direction="CREDIT",
            original_narration="Salary Nov",
            normalized_narration="Salary Nov",
        ),
        ParsedTransactionItem(
            transaction_date=date(2026, 11, 10),
            amount=Decimal("5000.00"),
            direction="DEBIT",
            original_narration="Rent payment",
            normalized_narration="Rent payment",
        ),
    ]
    val = validate_statement_math(meta, txs)
    assert val.is_valid is False
    assert val.discrepancy_amount == Decimal("5000.00")
    assert len(val.errors) > 0


def test_statement_out_of_period_transaction_blocks_import():
    meta = StatementMetadata(
        bank_name="SBI",
        statement_period_start=date(2026, 11, 1),
        statement_period_end=date(2026, 11, 30),
        opening_balance=Decimal("1000.00"),
        closing_balance=Decimal("1100.00"),
    )
    tx = ParsedTransactionItem(
        transaction_date=date(2026, 12, 1),
        amount=Decimal("100.00"),
        direction="CREDIT",
        original_narration="Credit outside statement period",
        normalized_narration="Credit outside statement period",
    )

    val = validate_statement_math(meta, [tx])

    assert val.is_valid is False
    assert any("outside declared period" in error for error in val.errors)


def test_statement_reported_summary_mismatch_blocks_import():
    meta = StatementMetadata(
        bank_name="SBI",
        statement_period_start=date(2026, 11, 1),
        statement_period_end=date(2026, 11, 30),
        opening_balance=Decimal("1000.00"),
        closing_balance=Decimal("1100.00"),
        total_credits=Decimal("200.00"),
        total_debits=Decimal("0.00"),
    )
    tx = ParsedTransactionItem(
        transaction_date=date(2026, 11, 5),
        amount=Decimal("100.00"),
        direction="CREDIT",
        original_narration="Credit",
        normalized_narration="Credit",
    )

    val = validate_statement_math(meta, [tx])

    assert val.is_valid is False
    assert any("Reported total credits" in error for error in val.errors)


def test_statement_continuity_check():
    valid, err = validate_statement_continuity(Decimal("25000.00"), Decimal("25000.00"))
    assert valid is True
    assert err is None

    broken, err2 = validate_statement_continuity(Decimal("25000.00"), Decimal("26000.00"))
    assert broken is False
    assert "continuity break" in err2


# ---------------------------------------------------------------------------
# 2. Password Generation Rule Tests
# ---------------------------------------------------------------------------
def test_candidate_password_generation():
    # SBI: DOB 15/08/1995 -> 1508 + last 5 mobile 98765 -> 150898765
    cands = generate_candidate_passwords(
        dob_ddmmyyyy="15081995",
        mobile_last5="98765",
        pan="ABCDE1234F",
        account_number="12345678901",
    )
    assert "150898765" in cands
    assert "ABCDE1234F" in cands
    assert "12345678901" in cands
    assert "150819958765" in cands


# ---------------------------------------------------------------------------
# 3. SBI CSV Adapter Tests
# ---------------------------------------------------------------------------
def test_sbi_csv_parsing():
    sbi_csv_content = b"""Account Name : Tech Professional
Account Number : 00000012345678901
IFS Code : SBIN0001234
Txn Date,Value Date,Description,Ref No./Cheque No.,Branch Code,Debit,Credit,Balance
01/11/2026,01/11/2026,TRANSFER TO UPI/SWIGGY/swiggy@icici,UPI/998877,0,450.00,,49550.00
05/11/2026,05/11/2026,SALARY CREDIT NOV 2026 CMS/112233,CMS/112233,0,,100000.00,149550.00
10/11/2026,10/11/2026,TRANSFER TO HDFC SAVINGS INTER_ACCOUNT,NEFT/4455,0,25000.00,,124550.00
"""
    adapter = SbiBankAdapter()
    assert adapter.can_parse(sbi_csv_content, "sbi_statement.csv") is True

    result = adapter.parse(sbi_csv_content, "sbi_statement.csv")
    assert result.success is True
    assert len(result.transactions) == 3
    assert result.metadata.bank_name == "SBI"
    assert result.metadata.opening_balance == Decimal("50000.00")
    assert result.metadata.closing_balance == Decimal("124550.00")
    assert result.validation.total_credits == Decimal("100000.00")
    assert result.validation.total_debits == Decimal("25450.00")
    # Verify math: 50000 + 100000 - 25450 = 124550
    assert result.validation.is_valid is True


# ---------------------------------------------------------------------------
# 4. Indian Bank CSV Adapter Tests
# ---------------------------------------------------------------------------
def test_indian_bank_csv_parsing():
    ind_csv_content = b"""INDIAN BANK
Account No : 9876543210
Date,Particulars,Cheque No,Withdrawals(Dr),Deposits(Cr),Balance
02/11/2026,TRANSFER TO UPI/ZOMATO/zomato@axis,UPI/112233,350.00,,19650.00
07/11/2026,INTEREST CREDIT QUARTERLY,,0.00,150.00,19800.00
"""
    adapter = IndianBankAdapter()
    assert adapter.can_parse(ind_csv_content, "indian_bank_nov.csv") is True

    result = adapter.parse(ind_csv_content, "indian_bank_nov.csv")
    assert result.success is True
    assert len(result.transactions) == 2
    assert result.metadata.bank_name == "INDIAN_BANK"
    assert result.metadata.opening_balance == Decimal("20000.00")
    assert result.metadata.closing_balance == Decimal("19800.00")
    assert result.validation.total_credits == Decimal("150.00")
    assert result.validation.total_debits == Decimal("350.00")
    assert result.validation.is_valid is True


# ---------------------------------------------------------------------------
# 5. Generic CSV Adapter & Registry Tests
# ---------------------------------------------------------------------------
def test_generic_csv_adapter_and_registry():
    hdfc_csv_content = b"""Date,Narration,Chq / Ref No,Debit Amount,Credit Amount,Closing Balance
2026-11-01,AMAZON INDIA SHOPPING,REF100,2499.00,,7501.00
2026-11-04,REFUND AMAZON RETURN,REF101,,2499.00,10000.00
"""
    result = parser_registry.parse_statement(hdfc_csv_content, "hdfc_export.csv")
    assert result.success is True
    assert len(result.transactions) == 2
    assert result.metadata.opening_balance == Decimal("10000.00")
    assert result.metadata.closing_balance == Decimal("10000.00")
    assert result.validation.is_valid is True


# ---------------------------------------------------------------------------
# 6. Indian Bank PDF Adapter Tests (Masked Account, Newest-First, Month-Name Dates)
# ---------------------------------------------------------------------------
def test_indian_bank_pdf_parsing_masked_account_and_multiline_dates():
    import pymupdf

    doc = pymupdf.open()
    page = doc.new_page()
    lines = [
        "INDIAN BANK e-Statement",
        "Branch: Chennai Main   IFSC: IDIB000C001",
        "Account No: XXXXXXXX5678",
        "Opening Balance: 10,000.00   Closing Balance: 14,500.00",
        "12 Nov 2026 TRANSFER TO UPI/DR/ZOMATO - 500.00 - 14,500.00",
        "10 Nov 2026 BY NEFT CR SALARY - - 5,000.00 15,000.00",
        "Terms and Conditions apply. Refer Schedule of Charges on indianbank.in",
    ]
    y = 50
    for ln in lines:
        page.insert_text((40, y), ln, fontsize=10)
        y += 18
    pdf_bytes = doc.tobytes()
    doc.close()

    adapter = IndianBankAdapter()
    assert adapter.can_parse(pdf_bytes, "Statement_Nov2026.pdf") is True

    result = adapter.parse(pdf_bytes, "Statement_Nov2026.pdf")
    assert result.success is True
    assert result.metadata.bank_name == "INDIAN_BANK"
    assert result.metadata.account_number_masked == "******5678"
    assert result.metadata.ifsc_code == "IDIB000C001"
    assert len(result.transactions) == 2
    assert result.transactions[0].direction == "CREDIT"
    assert result.transactions[0].amount == Decimal("5000.00")
    assert result.transactions[1].direction == "DEBIT"
    assert result.transactions[1].amount == Decimal("500.00")
    assert result.validation.is_valid is True


def test_indian_bank_pdf_bordered_table_and_masked_3digit_account():
    import pymupdf

    doc = pymupdf.open()
    page = doc.new_page(width=620, height=400)
    page.insert_text((40, 40), "INDIAN BANK - Statement for Account XXXXXXX333", fontsize=11)
    page.insert_text((40, 58), "IFSC: IDIB000A001   Opening Balance: 10,000.00   Closing Balance: 11,250.00", fontsize=9)

    # Draw bordered table grid: Sl | Date | Particulars | Withdrawal | Deposit | Balance
    col_x = [30, 65, 145, 345, 430, 515, 595]
    row_y = [80, 102, 132, 162]
    for y in row_y:
        page.draw_line((col_x[0], y), (col_x[-1], y))
    for x in col_x:
        page.draw_line((x, row_y[0]), (x, row_y[-1]))

    headers = ["Sl", "Date", "Particulars", "Withdrawal (Dr.)", "Deposit (Cr.)", "Balance"]
    for i, h in enumerate(headers):
        page.insert_text((col_x[i] + 4, row_y[0] + 15), h, fontsize=8)

    r1 = ["1", "05 Nov 2026", "UPI/CR/99887766/SALARY\nNOVEMBER PAY", "-", "INR 2,000.00", "12,000.00 Cr."]
    for i, val in enumerate(r1):
        page.insert_text((col_x[i] + 4, row_y[1] + 12), val, fontsize=8)

    r2 = ["2", "6/11/2026", "UPI/DR/11223344/SWIGGY", "750.00 Dr.", "-", "11,250.00 Cr."]
    for i, val in enumerate(r2):
        page.insert_text((col_x[i] + 4, row_y[2] + 14), val, fontsize=8)

    page.insert_text((40, 210), "Terms and Conditions apply. This is a computer generated statement.", fontsize=8)
    pdf_bytes = doc.tobytes()
    doc.close()

    result = parser_registry.parse_statement(
        pdf_bytes,
        "Statement_for_Account_XXXXXXX333.pdf",
        bank_hint="INDIAN_BANK",
    )
    assert result.success is True
    assert result.bank_name == "INDIAN_BANK"
    assert result.metadata.account_number_masked == "******333"
    assert len(result.transactions) == 2
    assert result.transactions[0].direction == "CREDIT"
    assert result.transactions[0].amount == Decimal("2000.00")
    assert result.transactions[1].direction == "DEBIT"
    assert result.transactions[1].amount == Decimal("750.00")
    assert result.validation.is_valid is True


def test_parser_registry_preserves_empty_or_scanned_diagnostic_error_code():
    import pymupdf

    doc = pymupdf.open()
    doc.new_page()
    empty_pdf = doc.tobytes()
    doc.close()

    result = parser_registry.parse_statement(
        empty_pdf,
        "Statement_for_Account_XXXXXXX333.pdf",
        bank_hint="INDIAN_BANK",
    )
    assert result.success is False
    assert any(code in result.errors for code in ("EMPTY_DOCUMENT_TEXT", "SCANNED_PDF_OCR_FAILED"))


def test_generic_pdf_missing_opening_balance_not_self_validating():
    import pymupdf
    from calculation_engine.bank_ingestion.generic_pdf_adapter import GenericPdfBankAdapter

    doc = pymupdf.open()
    page = doc.new_page()
    lines = [
        "FEDERAL BANK - Account Statement",
        "Account Number: XXXXXX9012   IFSC: FDRL0001001",
        "Closing Balance: 25,000.00",
        "05 Nov 2026 UPI/DR/SWIGGY 500.00 Dr",
        "10 Nov 2026 SALARY CREDIT 10,000.00 Cr",
    ]
    y = 50
    for ln in lines:
        page.insert_text((40, y), ln, fontsize=10)
        y += 18
    pdf_bytes = doc.tobytes()
    doc.close()

    res = GenericPdfBankAdapter().parse(pdf_bytes, "federal_statement.pdf")
    # Without explicit opening balance or complete running-balance chain, MUST NOT pass validation
    assert res.validation.is_valid is False
    assert res.success is False
    assert res.status == "REVIEW_REQUIRED"
    assert res.validation.opening_balance_source == "UNVERIFIED"
    assert any("OPENING_BALANCE_MISSING" in err for err in res.validation.errors)


def test_generic_pdf_ambiguous_row_rejected_instead_of_guessing_debit():
    import pymupdf
    from calculation_engine.bank_ingestion.generic_pdf_adapter import GenericPdfBankAdapter

    doc = pymupdf.open()
    page = doc.new_page()
    lines = [
        "CANARA BANK Statement",
        "Opening Balance: 10,000.00   Closing Balance: 15,000.00",
        "15 Nov 2026 Transfer xyz reference 5,000.00",  # No CR/DR, no running balance, no clear cue
    ]
    y = 50
    for ln in lines:
        page.insert_text((40, y), ln, fontsize=10)
        y += 18
    pdf_bytes = doc.tobytes()
    doc.close()

    res = GenericPdfBankAdapter().parse(pdf_bytes, "canara_ambig.pdf")
    assert res.validation.is_valid is False
    assert res.status == "REVIEW_REQUIRED"
    assert res.validation.ambiguous_rows_count == 1
    assert res.transactions[0].requires_review is True
    assert any("AMBIGUOUS_TRANSACTION_DIRECTION" in err for err in res.validation.errors)


def test_table_both_debit_and_credit_positive_flagged_ambiguous_without_running_balance():
    import pymupdf
    from calculation_engine.bank_ingestion.generic_pdf_adapter import GenericPdfBankAdapter

    doc = pymupdf.open()
    page = doc.new_page(width=620, height=320)
    page.insert_text((40, 40), "PNB Statement   Opening Balance: 10,000.00   Closing Balance: 11,000.00", fontsize=9)
    col_x = [30, 120, 320, 420, 520, 595]
    row_y = [70, 95, 130]
    for y in row_y:
        page.draw_line((col_x[0], y), (col_x[-1], y))
    for x in col_x:
        page.draw_line((x, row_y[0]), (x, row_y[-1]))

    for i, h in enumerate(["Date", "Particulars", "Debit", "Credit", "Balance"]):
        page.insert_text((col_x[i] + 4, row_y[0] + 15), h, fontsize=8)
    for i, val in enumerate(["15 Nov 2026", "NEFT Misc Entry", "1,000.00", "2,000.00", "-"]):
        page.insert_text((col_x[i] + 4, row_y[1] + 15), val, fontsize=8)

    pdf_bytes = doc.tobytes()
    doc.close()

    res = GenericPdfBankAdapter().parse(pdf_bytes, "pnb_both_cols.pdf")
    assert res.validation.is_valid is False
    assert res.validation.ambiguous_rows_count == 1
    assert res.transactions[0].direction_reason == "BOTH_DEBIT_AND_CREDIT_POSITIVE"


def test_generic_csv_value_date_only_header_fallback():
    from decimal import Decimal
    from calculation_engine.bank_ingestion.generic_csv_adapter import GenericCsvBankAdapter

    csv_content = """Opening Balance,10000.00,,,
Value Date,Particulars,Debit,Credit,Balance
10/11/2026,UPI/DR/123456789012/Swiggy,450.00,,9550.00
11/11/2026,NEFT/CR/SALARY,,5000.00,14550.00
"""
    res = GenericCsvBankAdapter().parse(csv_content.encode("utf-8"), "value_date_only.csv")
    assert res.parsing_success is True
    assert res.validation.is_valid is True
    assert len(res.transactions) == 2
    assert res.transactions[0].amount == Decimal("450.00")
    assert res.transactions[0].direction == "DEBIT"
    assert res.transactions[1].direction == "CREDIT"


def test_sbi_pdf_blank_debit_cell_with_rrn_never_reads_rrn_as_amount():
    import pymupdf

    doc = pymupdf.open()
    page = doc.new_page()
    lines = [
        "STATE BANK OF INDIA - ACCOUNT STATEMENT",
        "Account Number: 12345678901   IFSC: SBIN0001234",
        "Opening Balance: 10,000.00   Closing Balance: 14,550.00",
        "01/11/2026 01/11/2026 BY TRANSFER UPI/CR/430112345678/ALICE 430112345678 5,000.00 15,000.00",
        "02/11/2026 02/11/2026 TO TRANSFER UPI/DR/987654321/SWIGGY 987654321 450.00 - 14,550.00",
    ]
    y = 50
    for ln in lines:
        page.insert_text((40, y), ln, fontsize=9)
        y += 16
    pdf_bytes = doc.tobytes()
    doc.close()

    adapter = SbiBankAdapter()
    assert adapter.PARSER_VERSION == "2.2.0"
    res = adapter.parse(pdf_bytes, "sbi_rrn_blank_debit.pdf")

    assert res.success is True
    assert res.validation.is_valid is True
    assert res.reconciliation_status == "RECONCILED"
    assert len(res.transactions) == 2

    assert res.transactions[0].direction == "CREDIT"
    assert res.transactions[0].amount == Decimal("5000.00")
    assert res.transactions[0].balance_after_transaction == Decimal("15000.00")
    assert res.transactions[0].transaction_reference == "430112345678"

    assert res.transactions[1].direction == "DEBIT"
    assert res.transactions[1].amount == Decimal("450.00")
    assert res.transactions[1].balance_after_transaction == Decimal("14550.00")
    assert res.transactions[1].transaction_reference == "987654321"


def test_sbi_pdf_tabular_and_stacked_summary_does_not_swap_closing_with_opening():
    import pymupdf

    # Regression: tabular summary header ending with 'Closing Balance' followed by newline
    # caused regex '\s*' to cross the line break and read Opening Balance as Closing Balance.
    doc = pymupdf.open()
    page = doc.new_page()
    lines = [
        "STATE BANK OF INDIA",
        "Account Number: 00000012345678901   IFSC: SBIN0001234",
        "Statement Summary",
        "Opening Balance  Dr Count  Cr Count  Debits     Credits    Closing Balance",
        "12,774.04        1         1         1,000.00   2,456.53   14,230.57",
        "05/11/2026 05/11/2026 BY TRANSFER SALARY 0 2,456.53 15,230.57",
        "10/11/2026 10/11/2026 TO TRANSFER RENT 1,000.00 0 14,230.57",
    ]
    y = 50
    for ln in lines:
        page.insert_text((40, y), ln, fontsize=9)
        y += 16
    pdf_bytes = doc.tobytes()
    doc.close()

    res = SbiBankAdapter().parse(pdf_bytes, "Email_Statement_29112026140435867562.pdf")
    assert res.success is True
    assert res.reconciliation_status == "RECONCILED"
    assert res.metadata.opening_balance == Decimal("12774.04")
    assert res.metadata.closing_balance == Decimal("14230.57")
    assert len(res.transactions) == 2

    # Also test vertically stacked header labels (PyMuPDF cell-by-cell extraction)
    doc2 = pymupdf.open()
    page2 = doc2.new_page()
    stacked_lines = [
        "STATE BANK OF INDIA",
        "Account Number: 00000012345678901",
        "Opening Balance",
        "Closing Balance",
        "12,774.04",
        "14,230.57",
        "05/11/2026 05/11/2026 BY TRANSFER SALARY - 2,456.53 15,230.57",
        "10/11/2026 10/11/2026 TO TRANSFER RENT 1,000.00 - 14,230.57",
    ]
    y = 50
    for ln in stacked_lines:
        page2.insert_text((40, y), ln, fontsize=9)
        y += 16
    pdf_stacked = doc2.tobytes()
    doc2.close()

    res2 = SbiBankAdapter().parse(pdf_stacked, "Email_Statement_stacked.pdf")
    assert res2.success is True
    assert res2.reconciliation_status == "RECONCILED"
    assert res2.metadata.opening_balance == Decimal("12774.04")
    assert res2.metadata.closing_balance == Decimal("14230.57")


def test_parser_registry_tries_gemini_fallback_when_best_candidate_discrepant(monkeypatch):
    import pymupdf
    from calculation_engine.bank_ingestion.models import StatementParseResult
    from calculation_engine.bank_ingestion.pdf_decryptor import compute_file_hash

    doc = pymupdf.open()
    page = doc.new_page()
    lines = [
        "STATE BANK OF INDIA - ACCOUNT STATEMENT",
        "Account Number: 12345678901   IFSC: SBIN0001234",
        "Opening Balance: 10,000.00   Closing Balance: 20,000.00",
        "01/11/2026 01/11/2026 BY TRANSFER SALARY 5,000.00 15,000.00",
    ]
    y = 50
    for ln in lines:
        page.insert_text((40, y), ln, fontsize=9)
        y += 16
    pdf_bytes = doc.tobytes()
    doc.close()
    file_hash = compute_file_hash(pdf_bytes)

    calls = []

    def fake_gemini_fallback(**kwargs):
        calls.append(kwargs)
        meta = StatementMetadata(
            bank_name="SBI",
            account_number_masked="******8901",
            statement_period_start=date(2026, 11, 1),
            statement_period_end=date(2026, 11, 5),
            opening_balance=Decimal("10000.00"),
            closing_balance=Decimal("20000.00"),
        )
        txs = [
            ParsedTransactionItem(
                transaction_date=date(2026, 11, 1),
                amount=Decimal("10000.00"),
                direction="CREDIT",
                original_narration="BY TRANSFER SALARY",
                normalized_narration="BY TRANSFER SALARY",
                balance_after_transaction=Decimal("20000.00"),
                raw_row_index=1,
            )
        ]
        val = validate_statement_math(meta, txs)
        return StatementParseResult(
            success=val.is_valid,
            status="RECONCILED",
            bank_name="SBI",
            metadata=meta,
            transactions=txs,
            validation=val,
            parser_version="gemini-vision-fallback-1.0",
            file_hash=file_hash,
            file_name="sbi_discrepant.pdf",
        )

    monkeypatch.setattr(
        "calculation_engine.bank_ingestion.gemini_pdf_fallback.try_gemini_pdf_fallback",
        fake_gemini_fallback,
    )

    res = parser_registry.parse_statement(pdf_bytes, "sbi_discrepant.pdf")
    assert len(calls) == 1
    assert res.success is True
    assert res.parser_version == "gemini-vision-fallback-1.0"
    assert res.transactions[0].amount == Decimal("10000.00")
