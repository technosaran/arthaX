"""
Golden Bank Statement Test Corpus
Parameterized fixture suite verifying SBI, HDFC, ICICI, Axis, Kotak, Indian Bank,
and Generic Indian banks across edge cases: newest-first ordering, same-day multiple
transactions, zero/negative balances, UPI P2P/P2M, NEFT/IMPS/RTGS, refunds, and missing opening balance.
"""

from datetime import date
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


def test_golden_csv_semicolon_and_cp1252_encoding_reconciles():
    csv_text = (
        "HDFC BANK LTD\n"
        "Opening Balance: 5000.00\n"
        "Date;Narration;Chq/Ref No;Withdrawal Amt;Deposit Amt;Closing Balance\n"
        "01/11/2026;UPI/SWIGGY ORDER – café;REF101;450.50;;4549.50\n"
        "02/11/2026;NEFT/SALARY CREDIT;REF102;;10000.00;14549.50\n"
        "03/11/2026;SMS CHARGES;REF103;18.00;;14531.50\n"
    )
    res = parser_registry.parse_statement(csv_text.encode("cp1252"), "hdfc_semicolon.csv", bank_hint="HDFC")
    assert res.success is True
    assert res.import_eligible is True
    assert len(res.transactions) == 3
    assert res.metadata.opening_balance == Decimal("5000.00")
    assert res.metadata.closing_balance == Decimal("14531.50")


def test_candidate_scoring_prefers_accurate_reconciled_parse_over_noisy_high_count_parse():
    from calculation_engine.bank_ingestion.base_adapter import BaseBankAdapter
    from calculation_engine.bank_ingestion.models import ParsedTransactionItem, StatementMetadata, StatementParseResult
    from calculation_engine.bank_ingestion.parser_registry import StatementParserRegistry
    from calculation_engine.bank_ingestion.statement_validator import validate_statement_math

    class NoisyHighCountAdapter(BaseBankAdapter):
        BANK_NAME = "NOISY_MOCK"
        def can_parse(self, content: bytes, filename: str) -> bool:
            return filename == "ambiguous.stmt"
        def parse(self, content: bytes, filename: str, passwords=None) -> StatementParseResult:
            meta = StatementMetadata(
                bank_name="NOISY_MOCK",
                statement_period_start=date(2026, 11, 1),
                statement_period_end=date(2026, 11, 30),
                opening_balance=Decimal("1000.00"),
                closing_balance=Decimal("900.00"),
            )
            # 5 duplicate/invalid rows with huge discrepancy (fails reconciliation)
            txs = [
                ParsedTransactionItem(
                    transaction_date=date(2026, 11, 2),
                    amount=Decimal("500.00"),
                    direction="DEBIT",
                    original_narration="DUP ROW",
                    normalized_narration="DUP ROW",
                    raw_row_index=i + 1,
                    direction_confidence=0.4,
                )
                for i in range(5)
            ]
            val = validate_statement_math(meta, txs)
            return StatementParseResult(
                success=False,
                bank_name="NOISY_MOCK",
                metadata=meta,
                transactions=txs,
                validation=val,
                file_hash="mockhash",
                file_name=filename,
            )

    class CleanFewerRowsAdapter(BaseBankAdapter):
        BANK_NAME = "CLEAN_MOCK"
        def can_parse(self, content: bytes, filename: str) -> bool:
            return filename == "ambiguous.stmt"
        def parse(self, content: bytes, filename: str, passwords=None) -> StatementParseResult:
            meta = StatementMetadata(
                bank_name="CLEAN_MOCK",
                statement_period_start=date(2026, 11, 1),
                statement_period_end=date(2026, 11, 30),
                opening_balance=Decimal("1000.00"),
                closing_balance=Decimal("900.00"),
            )
            txs = [
                ParsedTransactionItem(
                    transaction_date=date(2026, 11, 2),
                    amount=Decimal("100.00"),
                    direction="DEBIT",
                    original_narration="UPI/ZOMATO",
                    normalized_narration="UPI/ZOMATO",
                    transaction_reference="RRN123456",
                    balance_after_transaction=Decimal("900.00"),
                    raw_row_index=1,
                    direction_confidence=1.0,
                )
            ]
            val = validate_statement_math(meta, txs)
            return StatementParseResult(
                success=True,
                bank_name="CLEAN_MOCK",
                metadata=meta,
                transactions=txs,
                validation=val,
                file_hash="mockhash",
                file_name=filename,
            )

    # Even if BOTH failed math (e.g. slightly off closing), clean low-discrepancy non-duplicate candidate must win
    # Test candidate selection when BOTH fail full reconciliation (discrepancy + duplicate penalty beats raw count)
    class NearValidCleanAdapter(BaseBankAdapter):
        BANK_NAME = "NEAR_CLEAN_MOCK"
        def can_parse(self, content: bytes, filename: str) -> bool:
            return filename == "ambiguous2.stmt"
        def parse(self, content: bytes, filename: str, passwords=None) -> StatementParseResult:
            meta = StatementMetadata(
                bank_name="NEAR_CLEAN_MOCK",
                statement_period_start=date(2026, 11, 1),
                statement_period_end=date(2026, 11, 30),
                opening_balance=Decimal("1000.00"),
                closing_balance=Decimal("899.00"),  # tiny 1.00 discrepancy
            )
            txs = [
                ParsedTransactionItem(
                    transaction_date=date(2026, 11, 2),
                    amount=Decimal("100.00"),
                    direction="DEBIT",
                    original_narration="UPI/ZOMATO",
                    normalized_narration="UPI/ZOMATO",
                    transaction_reference="RRN123456",
                    balance_after_transaction=Decimal("900.00"),
                    raw_row_index=1,
                    direction_confidence=1.0,
                )
            ]
            val = validate_statement_math(meta, txs)
            return StatementParseResult(
                success=False,
                bank_name="NEAR_CLEAN_MOCK",
                metadata=meta,
                transactions=txs,
                validation=val,
                file_hash="mockhash2",
                file_name=filename,
            )

    class NoisyManyAdapter(NoisyHighCountAdapter):
        def can_parse(self, content: bytes, filename: str) -> bool:
            return filename == "ambiguous2.stmt"

    reg2 = StatementParserRegistry()
    reg2.adapters = [NoisyManyAdapter(), NearValidCleanAdapter()]
    res2 = reg2.parse_statement(b"dummy-non-pdf", "ambiguous2.stmt")
    assert res2.bank_name == "NEAR_CLEAN_MOCK"
    assert res2.raw_metadata["candidate_score_breakdown"]["duplicate_penalty"] == 0.0

    reg = StatementParserRegistry()
    reg.adapters = [NoisyHighCountAdapter(), CleanFewerRowsAdapter()]
    res = reg.parse_statement(b"dummy-non-pdf", "ambiguous.stmt")
    assert res.bank_name == "CLEAN_MOCK"
    assert res.import_eligible is True


def test_generic_pdf_preserves_page_level_extraction_diagnostics():
    pdf_bytes = _make_multipage_pdf(
        [
            [
                "FEDERAL BANK - e-Statement",
                "Account Number: XXXXXX7890",
                "Opening Balance: 1000.00",
                "01/11/2026 UPI/DR/TEA 50.00 Dr 950.00",
            ],
            [
                "FEDERAL BANK - e-Statement (Page 2)",
                "02/11/2026 NEFT CR REFUND 150.00 Cr 1100.00",
                "Closing Balance: 1100.00",
            ],
        ]
    )
    res = parser_registry.parse_statement(pdf_bytes, "federal_multipage.pdf")
    assert res.success is True
    page_confs = res.raw_metadata.get("ocr_page_confidences")
    assert isinstance(page_confs, list) and len(page_confs) == 2
    assert page_confs[0]["page"] == 1 and page_confs[0]["method"] == "embedded_text"
    assert page_confs[1]["page"] == 2 and page_confs[1]["confidence"] == 1.0


def test_golden_multi_channel_imps_neft_rtgs_card_and_refund_reversal():
    """Golden CSV covering IMPS, NEFT, RTGS, ATM/POS, bank charges, and refund exclusion."""
    csv_text = (
        "AXIS BANK STATEMENT\n"
        "Opening Balance: 100000.00\n"
        "Tran Date,Chq No,Particulars,Debit,Credit,Balance\n"
        "01-11-2026,NEFT001,NEFT/SAL/ACME CORP,,75000.00,175000.00\n"
        "02-11-2026,IMPS002,IMPS/P2A/9876543210/RENT,25000.00,,150000.00\n"
        "03-11-2026,RTGS003,RTGS/HDFC/HOME LOAN DOWNPAY,50000.00,,100000.00\n"
        "04-11-2026,POS004,POS 4111XXXXXXXX1234 AMAZON PAY,4500.00,,95500.00\n"
        "05-11-2026,REV005,POS REV REFUND AMAZON PAY,,4500.00,100000.00\n"
        "06-11-2026,ATM006,ATM WDL HDFC KORAMANGALA,5000.00,,95000.00\n"
        "07-11-2026,CHG007,CONSOLIDATED IMPS CHARGES + GST,59.00,,94941.00\n"
    )
    res = parser_registry.parse_statement(csv_text.encode("utf-8"), "axis_multichannel.csv", bank_hint="AXIS")
    assert res.success is True
    assert res.import_eligible is True
    assert len(res.transactions) == 7
    assert res.validation.total_credits == Decimal("79500.00")
    assert res.validation.total_debits == Decimal("84559.00")
    assert res.metadata.closing_balance == Decimal("94941.00")
    # Verify refund credit row and classification pipeline does not treat it as ordinary income
    from calculation_engine.intelligence.classifier import classifier
    from calculation_engine.intelligence.models import TransactionClassificationInput
    refund_tx = [t for t in res.transactions if "REFUND" in t.original_narration][0]
    assert refund_tx.direction == "CREDIT"
    assert refund_tx.amount == Decimal("4500.00")
    classified = classifier.classify(
        TransactionClassificationInput(
            original_narration=refund_tx.original_narration,
            transaction_date=refund_tx.transaction_date,
            amount=refund_tx.amount,
            direction=refund_tx.direction,
        )
    )
    assert "REFUND" in classified.transaction_type.upper() or "REFUND" in classified.category.upper()


def test_golden_distinct_references_same_amount_and_date_preserved():
    """Two genuine same-day same-amount UPI purchases with distinct RRNs must not collapse into 1."""
    csv_text = (
        "HDFC BANK LTD\n"
        "Opening Balance: 2000.00\n"
        "Date,Narration,Chq/Ref No,Value Dt,Withdrawal Amt.,Deposit Amt.,Closing Balance\n"
        "10/11/2026,UPI-CAFE CO-cafe@okaxis-RRN1001,1001,10/11/2026,150.00,,1850.00\n"
        "10/11/2026,UPI-CAFE CO-cafe@okaxis-RRN1002,1002,10/11/2026,150.00,,1700.00\n"
    )
    res = parser_registry.parse_statement(csv_text.encode("utf-8"), "hdfc_same_day.csv", bank_hint="HDFC")
    assert res.success is True
    assert res.import_eligible is True
    assert len(res.transactions) == 2
    assert res.metadata.closing_balance == Decimal("1700.00")


def test_golden_malformed_and_corrupt_bytes_quarantined_safely():
    """Corrupt/truncated non-table documents must fail safely without claiming import eligibility."""
    res = parser_registry.parse_statement(b"%PDF-1.4\n%%CORRUPT_TRUNCATED_STREAM\x00\xff", "broken.pdf")
    assert res.import_eligible is False
    assert len(res.transactions) == 0


def test_golden_wrong_password_pdf_returns_password_required():
    """Encrypted PDF with wrong password must report failure safely and block import."""
    pdf_bytes = _make_pdf(
        [
            "ICICI BANK STATEMENT",
            "Opening Balance: 5000.00",
            "01/11/2026 UPI/SWIGGY 250.00 Dr 4750.00",
            "Closing Balance: 4750.00",
        ],
        password="CORRECT_PASS_2026",
    )
    wrong = parser_registry.parse_statement(pdf_bytes, "icici_locked.pdf", passwords=["WRONG_PASS"])
    assert wrong.success is False
    assert wrong.import_eligible is False

    right = parser_registry.parse_statement(pdf_bytes, "icici_locked.pdf", passwords=["CORRECT_PASS_2026"])
    assert right.success is True
    assert right.import_eligible is True
    assert len(right.transactions) == 1
    assert right.metadata.closing_balance == Decimal("4750.00")


def _make_multipage_pdf(pages: list[list[str]], password: str | None = None) -> bytes:
    doc = pymupdf.open()
    for page_lines in pages:
        page = doc.new_page()
        y = 45
        for ln in page_lines:
            page.insert_text((36, y), ln, fontsize=9)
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


def test_golden_kotak_multipage_wrapped_cr_dr_pdf():
    """Golden anonymized multi-page Kotak PDF with wrapped narrations and Dr/Cr markers."""
    pdf_bytes = _make_multipage_pdf([
        [
            "KOTAK MAHINDRA BANK STATEMENT",
            "Account No: XXXX9012 CRN: 55110022 IFSC: KKBK0000421",
            "Period: 01/11/2026 to 15/11/2026",
            "Opening Balance: 45,000.00",
            "Date Description Chq / Ref No Amount Dr / Cr Balance",
            "01/11/2026 UPI/ZOMATO MEDIA/329100112233 UPI-1001 645.00 (Dr) 44,355.00",
            "03/11/2026 NEFT CR-HDFC0000123-ACME PAYROLL NEFT-8821 85,000.00 (Cr) 1,29,355.00",
            "SALARY NOV 2026",
        ],
        [
            "KOTAK MAHINDRA BANK STATEMENT - PAGE 2",
            "Date Description Chq / Ref No Amount Dr / Cr Balance",
            "06/11/2026 MB: SELF TRANSFER TO RD 550022 MB-9910 20,000.00 (Dr) 1,09,355.00",
            "10/11/2026 IMPS/9911882277/HOUSE RENT NOV IMPS-4421 28,000.00 (Dr) 81,355.00",
            "Closing Balance: 81,355.00",
        ],
    ])
    res = parser_registry.parse_statement(pdf_bytes, "kotak_nov_2026.pdf", bank_hint="KOTAK")
    assert res.success is True
    assert res.import_eligible is True
    assert res.bank_name == "KOTAK"
    assert len(res.transactions) == 4
    assert res.metadata.opening_balance == Decimal("45000.00")
    assert res.metadata.closing_balance == Decimal("81355.00")
    assert res.validation.total_credits == Decimal("85000.00")
    assert res.validation.total_debits == Decimal("48645.00")
    assert res.validation.reconciliation_tier == "RECONCILED"


def test_golden_indian_bank_lakh_format_multipage_pdf():
    """Golden anonymized Indian Bank multi-page PDF with Indian comma notation (1,25,000.00)."""
    pdf_bytes = _make_multipage_pdf([
        [
            "INDIAN BANK ACCOUNT STATEMENT",
            "A/c No: XXXXXXXX4321 IFSC: IDIB000C018",
            "Opening Balance: 1,25,000.00",
            "Date Particulars Cheque No Withdrawals(Dr) Deposits(Cr) Balance",
            "01/11/2026 BY SALARY NEFT/ICIC0000102/ACME - - 95,000.00 2,20,000.00",
            "05/11/2026 TO UPI/411122223333/BIGBASKET - 3,450.50 - 2,16,549.50",
        ],
        [
            "INDIAN BANK ACCOUNT STATEMENT (Contd.)",
            "Date Particulars Cheque No Withdrawals(Dr) Deposits(Cr) Balance",
            "08/11/2026 TO ATM WDL CHENNAI ADYAR - 10,000.00 - 2,06,549.50",
            "12/11/2026 BY INTEREST CREDIT OCT-NOV - - 450.50 2,07,000.00",
            "Closing Balance: 2,07,000.00",
        ],
    ])
    res = parser_registry.parse_statement(pdf_bytes, "indian_bank_nov_2026.pdf", bank_hint="INDIAN_BANK")
    assert res.success is True
    assert res.import_eligible is True
    assert res.bank_name == "INDIAN_BANK"
    assert len(res.transactions) == 4
    assert res.metadata.opening_balance == Decimal("125000.00")
    assert res.metadata.closing_balance == Decimal("207000.00")
    assert res.validation.total_credits == Decimal("95450.50")
    assert res.validation.total_debits == Decimal("13450.50")


def test_golden_sbi_multipage_repeated_headers_and_self_transfer_csv():
    """Golden SBI 2-page PDF with repeated header noise plus SBI self-transfer CSV classification check."""
    pdf_bytes = _make_multipage_pdf([
        [
            "STATE BANK OF INDIA",
            "Account Number: 00000038123456789 IFSC: SBIN0000691",
            "Opening Balance: 50000.00",
            "Txn Date Value Date Description Ref No./Cheque No. Debit Credit Balance",
            "02/11/2026 02/11/2026 TO TRANSFER-UPI/DR/430112233/AIRTEL UPI-901 799.00 - 49201.00",
            "04/11/2026 04/11/2026 BY TRANSFER-NEFT*SBIN0001*SELF FUND NEFT-902 - 15000.00 64201.00",
        ],
        [
            "STATE BANK OF INDIA Page 2 of 2",
            "Txn Date Value Date Description Ref No./Cheque No. Debit Credit Balance",
            "07/11/2026 07/11/2026 TO TRANSFER-INB/SELF TRANSFER OWN A/C INB-903 10000.00 - 54201.00",
            "Closing Balance: 54201.00",
        ],
    ])
    res = parser_registry.parse_statement(pdf_bytes, "sbi_multipage_nov2026.pdf", bank_hint="SBI")
    assert res.success is True
    assert res.import_eligible is True
    assert res.bank_name == "SBI"
    assert len(res.transactions) == 3
    assert res.metadata.closing_balance == Decimal("54201.00")
    assert res.validation.total_credits == Decimal("15000.00")
    assert res.validation.total_debits == Decimal("10799.00")

    from calculation_engine.intelligence.classifier import classifier
    from calculation_engine.intelligence.models import TransactionClassificationInput
    self_tx = [t for t in res.transactions if "SELF" in t.original_narration.upper() and t.direction == "DEBIT"][0]
    cls_self = classifier.classify(
        TransactionClassificationInput(
            original_narration=self_tx.original_narration,
            transaction_date=self_tx.transaction_date,
            amount=self_tx.amount,
            direction=self_tx.direction,
        )
    )
    assert cls_self.transaction_type.upper() == "INTERNAL_TRANSFER"
    assert cls_self.is_transfer is True
