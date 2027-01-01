from datetime import date
from decimal import Decimal
from unittest.mock import MagicMock

from calculation_engine.bank_ingestion.base_adapter import (
    detect_account_type_from_text,
    extract_pdf_table_transactions,
)
from calculation_engine.bank_ingestion.sbi_adapter import InvalidAmountError, parse_amount, parse_date
from calculation_engine.bank_ingestion.credit_card_adapter import CreditCardStatementAdapter


def test_savings_statement_with_credit_card_narration_is_not_misclassified():
    sbi_savings_text = "\n".join(
        [
            "STATE BANK OF INDIA",
            "Account Statement",
            "Account Number : 00000038123456789",
            "Account Description : REGULAR SB CHQ-INDIVIDUAL",
            "IFS Code : SBIN0001234",
            "Txn Date Value Date Description Ref No Debit Credit Balance",
            "01/01/2027 01/01/2027 TO TRANSFER-UPI/DR/123456789012/SBI CARD/CRED CREDIT CARD 5000.00 - 14230.57",
            "02/01/2027 02/01/2027 TO TRANSFER-UPI/DR/123456789013/PREMIER RETAIL/LOAN EMI 1200.00 - 13030.57",
        ]
    )
    assert detect_account_type_from_text(sbi_savings_text) == "SAVINGS"


def test_savings_header_with_card_footer_promo_stays_savings():
    savings_with_promo = "\n".join(
        [
            "STATE BANK OF INDIA",
            "Savings Bank Account Statement",
            "Apply for SBI Card / Credit Card online!",
            "05/01/2027 ATM WDL 1000.00 - 14230.57",
        ]
    )
    assert detect_account_type_from_text(savings_with_promo) == "SAVINGS"


def test_genuine_credit_card_statement_is_detected():
    cc_text = "\n".join(
        [
            "SBI Card",
            "Credit Card Statement",
            "Statement Date: 01 Jan 2027",
            "Total Amount Due: Rs. 14,230.57",
            "Minimum Amount Due: Rs. 710.00",
            "Payment Due Date: 20 Jan 2027",
        ]
    )
    assert detect_account_type_from_text(cc_text) == "CREDIT_CARD"


def test_credit_card_adapter_rejects_savings_statement_with_debit_card_no():
    adapter = CreditCardStatementAdapter()
    savings_csv = (
        "State Bank of India Savings Account Statement\n"
        "Debit Card No.: XXXX-XXXX-XXXX-4333\n"
        "Date,Description,Debit,Credit,Balance\n"
        "2027-01-01,CRED Credit Card Payment,5000.00,,14230.57\n"
    ).encode("utf-8")
    assert adapter.can_parse(savings_csv, "sbi_jan2027.csv") is False


def test_extract_pdf_table_recovers_upi_narration_when_narration_cell_is_blank():
    fake_table = MagicMock()
    fake_table.bbox = (0, 0, 500, 500)
    fake_table.extract.return_value = [
        ["Txn Date", "Transaction Reference", "Details", "Chq No", "Credit", "Debit", "Balance"],
        [
            "02-11-26",
            "UPI/DR/630621335868/JAM JAM /YESB/q468500705/UPI",
            "",
            "-",
            "0",
            "35.00",
            "12611.04",
        ],
    ]
    fake_finder = MagicMock()
    fake_finder.tables = [fake_table]
    fake_page = MagicMock()
    fake_page.find_tables.return_value = fake_finder

    items = extract_pdf_table_transactions([fake_page], parse_date, parse_amount, InvalidAmountError)
    assert len(items) == 1
    assert items[0].original_narration == "UPI/DR/630621335868/JAM JAM /YESB/q468500705/UPI"
    assert items[0].transaction_reference == "630621335868"
    assert items[0].amount == Decimal("35.00")
    assert items[0].direction == "DEBIT"
