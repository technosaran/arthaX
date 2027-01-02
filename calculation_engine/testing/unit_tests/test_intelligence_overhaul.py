"""
Financial Calculation Engine - Parser, UPI, Classifier & Gmail Sync Overhaul Tests
"""

from datetime import date
from decimal import Decimal
from unittest.mock import patch

from calculation_engine.gmail_ingestion.gmail_service import GmailStatementIngestor
from calculation_engine.intelligence.classifier import classifier
from calculation_engine.intelligence.models import TransactionClassificationInput
from calculation_engine.intelligence.upi_parser import parse_upi_narration


def test_upi_parser_supports_sbi_hdfc_kotak_formats():
    sbi = parse_upi_narration("TO TRANSFER-UPI/DR/631982736122/ZOMATO/ICIC/zomato@icici/ORDER")
    assert sbi is not None
    assert sbi["channel"] == "UPI"
    assert sbi["reference_number"] == "631982736122"
    assert sbi["vpa"] == "zomato@icici"
    assert sbi["counterparty_name"] == "Zomato"

    hdfc = parse_upi_narration("UPI-BLINKIT-blinkit@icici-ICIC0000123-412345678901-GROCERIES")
    assert hdfc is not None
    assert hdfc["reference_number"] == "412345678901"
    assert hdfc["vpa"] == "blinkit@icici"
    assert hdfc["counterparty_name"] == "Blinkit"


def test_upi_parser_does_not_infer_p2p_from_payment_provider_domain():
    parsed = parse_upi_narration("UPI/631982736122/rahul@ybl")
    assert parsed is not None
    assert parsed["mode"] is None


def test_classifier_eliminates_return_false_positive_and_covers_indian_rules():
    ticket = classifier.classify(
        TransactionClassificationInput(
            amount=Decimal("6500.00"),
            direction="DEBIT",
            original_narration="POS DEBIT RETURN FLIGHT TICKET INDIGO",
            transaction_date=date(2026, 11, 12),
        )
    )
    assert ticket.is_refund is False
    assert ticket.transaction_type != "REFUND"
    assert ticket.category == "Travel"

    sip = classifier.classify(
        TransactionClassificationInput(
            amount=Decimal("10000.00"),
            direction="DEBIT",
            original_narration="ACH/PPFAS MUTUAL FUND SIP FOLIO 12345",
            transaction_date=date(2026, 11, 5),
        )
    )
    assert sip.category == "Investments"
    assert sip.transaction_type == "INVESTMENT_PURCHASE"

    interest = classifier.classify(
        TransactionClassificationInput(
            amount=Decimal("412.50"),
            direction="CREDIT",
            original_narration="INT.PD: 01-07-2026 TO 30-09-2026",
            transaction_date=date(2026, 10, 1),
            bank_name="SBI",
        )
    )
    assert interest.category == "Interest & Dividends"
    assert interest.transaction_type == "INTEREST_INCOME"


def test_gmail_service_deduplicates_mime_parts():
    ingestor = GmailStatementIngestor(access_token="mock-token")
    dup_payload = {
        "payload": {
            "parts": [
                {
                    "filename": "CAS.pdf",
                    "mimeType": "application/pdf",
                    "body": {"attachmentId": "att_1", "size": 1024},
                },
                {
                    "filename": "CAS.pdf",
                    "mimeType": "application/pdf",
                    "body": {"attachmentId": "att_1", "size": 1024},
                },
            ]
        }
    }
    parts = ingestor.extract_attachment_parts(dup_payload)
    assert len(parts) == 1


def test_gateway_never_shadows_underlying_merchant_and_qr_vpa_is_p2m():
    rzp_swiggy = classifier.classify(
        TransactionClassificationInput(
            amount=Decimal("520.00"),
            direction="DEBIT",
            original_narration="UPI/P2M/631982736122/RAZORPAY*SWIGGY/razorpay@icici/ORDER",
            transaction_date=date(2026, 11, 15),
        )
    )
    assert rzp_swiggy.merchant_name == "Swiggy"
    assert rzp_swiggy.category == "Food & Dining"

    payu_airtel = classifier.classify(
        TransactionClassificationInput(
            amount=Decimal("799.00"),
            direction="DEBIT",
            original_narration="UPI/P2M/631982736123/PAYU*AIRTEL/payu@hdfcbank/BILL",
            transaction_date=date(2026, 11, 16),
        )
    )
    assert payu_airtel.merchant_name == "Airtel"
    assert payu_airtel.category == "Utilities"

    qr_tx = parse_upi_narration("UPI/631982736124/paytmqr281005050101@paytm")
    assert qr_tx is not None
    assert qr_tx["mode"] == "P2M"

    gw_only = classifier.classify(
        TransactionClassificationInput(
            amount=Decimal("300.00"),
            direction="DEBIT",
            original_narration="UPI/P2M/631982736125/RAZORPAY/razorpay@icici/ORDER",
            transaction_date=date(2026, 11, 17),
        )
    )
    assert gw_only.category == "Payment Gateway"
    assert gw_only.confidence <= Decimal("0.7500")


def test_structured_neft_imps_and_expanded_categories():
    neft_res = classifier.classify(
        TransactionClassificationInput(
            amount=Decimal("95000.00"),
            direction="CREDIT",
            original_narration="NEFT CR-SBIN0001234-ACME CORP PVT LTD-SALARY",
            transaction_date=date(2026, 11, 1),
        )
    )
    assert neft_res.channel == "NEFT"
    assert neft_res.category == "Salary"

    nykaa_res = classifier.classify(
        TransactionClassificationInput(
            amount=Decimal("1850.00"),
            direction="DEBIT",
            original_narration="UPI/P2M/631982736126/NYKAA/nykaa@icici/ORDER",
            transaction_date=date(2026, 11, 18),
        )
    )
    assert nykaa_res.merchant_name == "Nykaa"
    assert nykaa_res.category == "Beauty & Skincare"

    pet_res = classifier.classify(
        TransactionClassificationInput(
            amount=Decimal("1400.00"),
            direction="DEBIT",
            original_narration="POS SUPERTAILS PET CARE BANGALORE",
            transaction_date=date(2026, 11, 19),
        )
    )
    assert pet_res.merchant_name == "Supertails"
    assert pet_res.category == "Pet Care & Vet"


def test_indian_bank_ifsc_slash_and_cdm_cash_deposit_extraction():
    from datetime import date
    from decimal import Decimal
    from calculation_engine.intelligence.upi_parser import parse_upi_narration, parse_bank_transfer_narration
    from calculation_engine.intelligence.classifier import classifier
    from calculation_engine.intelligence.models import TransactionClassificationInput

    upi_via = parse_upi_narration("SBIN0011942/ALBERT JOHN/albert@okaxis/Via Navi , Cr")
    assert upi_via is not None
    assert upi_via["counterparty_name"] == "Albert John"
    assert ", Cr" not in (upi_via["counterparty_name"] or "")
    assert "Via Navi" not in (upi_via["counterparty_name"] or "")

    transfer_cr = parse_bank_transfer_narration("SBIN0014619/R SARAN/9876543210, CR")
    assert transfer_cr is not None
    assert transfer_cr["counterparty_name"] == "R Saran"

    cdm_res = classifier.classify(
        TransactionClassificationInput(
            amount=Decimal("2500.00"),
            direction="CREDIT",
            original_narration="CSH DEP (CDM) SELF SBI S5NL01",
            transaction_date=date(2026, 12, 4),
        )
    )
    assert cdm_res.transaction_type == "CASH_DEPOSIT"
    assert cdm_res.counterparty_name == "Cash Deposit (CDM)"

    wdl_cls = classifier.classify(
        TransactionClassificationInput(
            amount=Decimal("990.00"),
            direction="DEBIT",
            original_narration="WDL TFR UPI/DR/634000482872/RAHUL SHARMA/SBIN/rahul@oksbi/UPI",
            transaction_date=date(2026, 12, 6),
        )
    )
    assert wdl_cls.counterparty_name == "Rahul Sharma"
    assert wdl_cls.merchant_name == "Rahul Sharma"

    vpa_only_cls = classifier.classify(
        TransactionClassificationInput(
            amount=Decimal("5000.00"),
            direction="DEBIT",
            original_narration="SBIN0014619/IAMSARAN.AI@OKAXIS",
            transaction_date=date(2026, 12, 5),
        )
    )
    assert vpa_only_cls.counterparty_name == "Iamsaran Ai"
    assert vpa_only_cls.merchant_name == "Iamsaran Ai"
