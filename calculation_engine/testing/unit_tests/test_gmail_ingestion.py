"""
Financial Calculation Engine - Gmail Statement Ingestion Unit Tests
Tests Gmail search query building, bank detection, MIME attachment extraction,
URL-safe base64 decoding, password decryptor, and error handling.
"""


from calculation_engine.bank_ingestion.gmail_service import (
    GmailStatementIngestor,
    detect_bank_from_metadata,
)


def test_build_query_default_and_after_date():
    ingestor = GmailStatementIngestor()
    default_q = ingestor.build_query()
    assert "from:sbi.co.in" in default_q
    assert "has:attachment" in default_q

    dated_q = ingestor.build_query(after_date="2026/11/01")
    assert "after:2026/11/01" in dated_q


def test_detect_bank_from_headers_and_filename():
    assert detect_bank_from_metadata("donotreply@sbi.co.in", "SBI e-Statement for Nov 2026") == "SBI"
    assert detect_bank_from_metadata("alerts@indianbank.co.in", "Monthly Statement") == "INDIAN_BANK"
    assert detect_bank_from_metadata("ebank@hdfcbank.net", "Account Statement") == "HDFC"
    assert detect_bank_from_metadata("statements@camsonline.com", "Consolidated Account Statement (eCAS)") == "MUTUAL_FUND_CAS"
    assert detect_bank_from_metadata("unknown@company.com", "Invoice 123", "sbi_statement.pdf") == "SBI"
    assert detect_bank_from_metadata("unknown@company.com", "Random Document", "data.csv") == "GENERIC"


def test_extract_attachment_parts_from_multipart_mime():
    ingestor = GmailStatementIngestor(access_token="mock-token")
    mock_payload = {
        "payload": {
            "parts": [
                {
                    "partId": "0",
                    "mimeType": "text/html",
                    "filename": "",
                    "body": {"size": 200},
                },
                {
                    "partId": "1",
                    "mimeType": "multipart/mixed",
                    "filename": "",
                    "parts": [
                        {
                            "partId": "1.0",
                            "mimeType": "application/pdf",
                            "filename": "SBI_Statement_Nov2026.pdf",
                            "body": {
                                "attachmentId": "att_sbi_12345",
                                "size": 150000,
                            },
                        },
                        {
                            "partId": "1.1",
                            "mimeType": "image/png",
                            "filename": "logo.png",
                            "body": {
                                "attachmentId": "att_logo_999",
                                "size": 5000,
                            },
                        },
                    ],
                },
            ]
        }
    }

    attachments = ingestor.extract_attachment_parts(mock_payload)
    assert len(attachments) == 1
    assert attachments[0]["filename"] == "SBI_Statement_Nov2026.pdf"
    assert attachments[0]["attachmentId"] == "att_sbi_12345"
    assert attachments[0]["mimeType"] == "application/pdf"


def test_process_raw_csv_attachments():
    ingestor = GmailStatementIngestor()
    csv_content = (
        "Date,Description,Debit,Credit,Balance\n"
        "01/11/2026,Opening Balance,,,10000.00\n"
        "05/11/2026,Salary Credit,,25000.00,35000.00\n"
        "10/11/2026,Swiggy UPI,500.00,,34500.00\n"
    ).encode("utf-8")

    attachments = [
        {
            "filename": "generic_bank.csv",
            "content_bytes": csv_content,
        }
    ]

    results = ingestor.process_raw_attachments(attachments)
    assert len(results) == 1
    res = results[0]
    assert res.success is True
    assert len(res.transactions) >= 2


def test_checkpoint_state_structure():
    ingestor = GmailStatementIngestor()
    chk = ingestor.compute_sync_checkpoint("hist_123456", 2)
    assert chk["status"] == "COMPLETED"
    assert chk["history_id"] == "hist_123456"
    assert chk["items_processed"] == 2
    assert "last_sync_timestamp" in chk


def test_indian_bank_new_domain_discovery_and_detection():
    ingestor = GmailStatementIngestor()
    default_q = ingestor.build_query()
    assert "from:indianbank.bank.in" in default_q
    assert "from:indianbank.co.in" in default_q
    assert detect_bank_from_metadata("alerts@indianbank.bank.in", "Notification", "statement.pdf") == "INDIAN_BANK"
    assert detect_bank_from_metadata("noreply@bank.com", "Statement", "idib_dec26.pdf") == "INDIAN_BANK"


def test_parse_sbi_debit_card_and_cdm_alert_emails():
    from calculation_engine.bank_ingestion.gmail_service import parse_transaction_alert_email
    from calculation_engine.bank_ingestion.pdf_decryptor import prioritize_passwords_by_hint

    sbi_pos_html = """
    <html><head><style>.x{color:red}</style></head><body>
    <p>Dear Customer,</p>
    <table>
      <tr><td>Transaction Amount</td><td>Rs.8,324.00</td></tr>
      <tr><td>Date</td><td>11/12/26</td></tr>
      <tr><td>Card Number</td><td>X3028</td></tr>
      <tr><td>Merchant Name</td><td>M S SRI SAKTHI AMMA HEA</td></tr>
      <tr><td>City</td><td>VELLORE</td></tr>
      <tr><td>Reference Number</td><td>634513793001</td></tr>
      <tr><td>Transaction Type</td><td>PURCHASE</td></tr>
      <tr><td>Channel</td><td>POS / ECOM</td></tr>
    </table></body></html>
    """
    parsed = parse_transaction_alert_email(
        sender="donotreply.sbionline@alerts.sbi.co.in",
        subject="Transaction alert for your State Bank of India Debit Card",
        email_date="Fri, 11 Dec 2026 13:14:22 +0530",
        body=sbi_pos_html,
    )
    assert parsed is not None
    assert parsed["bank_name"] == "SBI"
    assert parsed["direction"] == "DEBIT"
    assert parsed["amount"] == 8324.0
    assert parsed["transaction_date"] == "2026-12-11"
    assert parsed["account_last_four"] == "3028"
    assert parsed["is_card"] is True
    assert parsed["card_type"] == "DEBIT_CARD"
    assert parsed["transaction_reference"] == "634513793001"
    assert "SRI SAKTHI AMMA HEA" in parsed["original_narration"].upper()

    cdm_text = (
        "Your A/C XXXXX443722 Credited INR 2,500.00 on 04/12/26 "
        "-Deposit of Cash at S5NL014619622 CDM. Clear Bal INR 3,151.00 -SBI"
    )
    cdm_parsed = parse_transaction_alert_email(
        sender="cbsalerts.sbi@alerts.sbi.bank.in",
        subject="CBSSBI ALERT",
        email_date="Fri, 04 Dec 2026 12:56:10 +0530",
        body=cdm_text,
    )
    assert cdm_parsed is not None
    assert cdm_parsed["direction"] == "CREDIT"
    assert cdm_parsed["amount"] == 2500.0
    assert cdm_parsed["account_last_four"] == "3722"
    assert cdm_parsed["transaction_date"] == "2026-12-04"

    # SBI CBSSBI UPI alert with bare amount (no INR/Rs) and compact 'on date 10Dec26' + 'Refno'
    upi_sbi_text = (
        "Dear UPI user A/C X3722 debited by 1500.00 on date 10Dec26 "
        "trf to SRI SAKTHI AMMA Refno 634412345678 If not u? call1800111109. -SBI"
    )
    upi_parsed = parse_transaction_alert_email(
        sender="cbsalerts.sbi@alerts.sbi.bank.in",
        subject="CBSSBI ALERT",
        email_date="Thu, 10 Dec 2026 14:20:00 +0530",
        body=upi_sbi_text,
    )
    assert upi_parsed is not None
    assert upi_parsed["direction"] == "DEBIT"
    assert upi_parsed["amount"] == 1500.0
    assert upi_parsed["account_last_four"] == "3722"
    assert upi_parsed["transaction_date"] == "2026-12-10"
    assert upi_parsed["transaction_reference"] == "634412345678"
    assert "UPI/DR/634412345678/SRI SAKTHI AMMA" in upi_parsed["original_narration"]

    # OTP / Limit / Declined emails must never be imported as transactions
    assert (
        parse_transaction_alert_email(
            sender="donotreply.sbionline@alerts.sbi.co.in",
            subject="Transaction alert for your State Bank of India Debit Card",
            body="Your OTP for Rs.5,000.00 transaction is 482910. Valid for 5 mins.",
        )
        is None
    )

    # YONO SBI 2.0 11-digit numeric password (mobile_last5 + DDMMYY) must rank at the top
    ranked = prioritize_passwords_by_hint(
        ["01011990", "0101@54321", "54321160982"],
        {"is_dob_mobile": True},
    )
    assert ranked is not None
    assert ranked[0] == "54321160982"


def test_demat_sot_and_broker_funds_pdfs_rejected_never_create_bank_accounts():
    """
    Regression test for bogus 'BANK Account •••• 7346' creation from
    Zerodha/CDSL demat SoT & funds PDFs (HXH648-1208160146717346-sot.pdf).
    """
    import pymupdf
    from calculation_engine.bank_ingestion.base_adapter import is_demat_or_broker_document
    from calculation_engine.bank_ingestion.generic_pdf_adapter import GenericPdfBankAdapter
    from calculation_engine.bank_ingestion.indian_bank_adapter import IndianBankAdapter
    from calculation_engine.bank_ingestion.gmail_service import is_non_statement_attachment

    # Synthesize a Demat Statement of Transactions PDF resembling HXH648-1208160146717346-sot.pdf
    doc_sot = pymupdf.open()
    p1 = doc_sot.new_page()
    for idx, ln in enumerate([
        "Zerodha Broking Ltd - Monthly Demat Transaction with Holding Statement",
        "Account Number: 1208160146717346   BO ID: 1208160146717346   DP ID: 12081601",
        "Central Depository Services (India) Limited (CDSL)",
        "Opening Balance: 0.00   Closing Balance: 0.00",
        "22 Oct 2026 IPO 1208160146717346 25.00 Cr",
        "26 Oct 2026 Irreversible Delivery Out Instruction / Early Pay-in 2026200 25.00 Dr",
    ]):
        p1.insert_text((40, 50 + idx * 18), ln, fontsize=9)
    sot_bytes = doc_sot.tobytes()
    doc_sot.close()

    res_sot = GenericPdfBankAdapter().parse(sot_bytes, "HXH648-1208160146717346-sot.pdf")
    assert res_sot.success is False
    assert "NON_BANK_INVESTMENT_DOCUMENT" in res_sot.errors
    assert res_sot.transactions == []

    # Synthesize a broker funds PDF mentioning client bank 'INDIAN BANK'
    doc_funds = pymupdf.open()
    p2 = doc_funds.new_page()
    for idx, ln in enumerate([
        "ZERODHA BROKING LTD - Weekly Funds Statement (UCC: HXH648)",
        "Registered Bank: INDIAN BANK Account: XXXXXXX333",
        "Opening Balance: 13,182.30   Closing Balance: 0.01",
        "01 Dec 2026 Pay-in 13,182.29 Dr",
    ]):
        p2.insert_text((40, 50 + idx * 18), ln, fontsize=9)
    funds_bytes = doc_funds.tobytes()
    doc_funds.close()

    assert IndianBankAdapter().can_parse(funds_bytes, "HXH648-funds.pdf") is False
    res_funds = IndianBankAdapter().parse(funds_bytes, "HXH648-funds.pdf")
    assert res_funds.success is False
    assert "NON_BANK_INVESTMENT_DOCUMENT" in res_funds.errors

    # Genuine Indian Bank statement mentioning ZERODHA in a UPI narration must NOT be blocked
    genuine_bank_text = (
        "INDIAN BANK Statement for Account Number XXXXXXX333\n"
        "IFSC: IDIB000A001 Branch: CHENNAI\n"
        "05 Dec 2026 UPI/DR/123456789012/ZERODHA BROKING/HDFC 5000.00 20000.00\n"
    )
    assert is_demat_or_broker_document(genuine_bank_text, "Statement_for_Account_XXXXXXX333.pdf") is False

    # Non-statement bank attachments (nominee additions, newsletters) must be skipped
    assert is_non_statement_attachment("00000091452236398_Nominee_Addition.pdf") is True
    assert is_non_statement_attachment("IndNavya_Newsletter_Oct2026.pdf") is True
    assert is_non_statement_attachment("Email_Statement_11122026.pdf") is False


def test_parse_upi_app_and_extended_bank_alert_emails():
    from calculation_engine.bank_ingestion.gmail_service import (
        DEFAULT_GMAIL_ALERT_QUERY,
        parse_transaction_alert_email,
    )

    for domain in ("idfcfirstbank.com", "indusind.com", "yesbank.in", "rblbank.com", "federalbank.co.in"):
        assert f"from:{domain}" in DEFAULT_GMAIL_ALERT_QUERY

    gpay_paid = parse_transaction_alert_email(
        sender="payments-noreply@google.com",
        subject="Payment alert",
        email_date="Mon, 14 Dec 2026 09:30:00 +0530",
        body="You paid ₹450.00 to Swiggy on 14-12-2026 via UPI Ref No 634800112233.",
    )
    assert gpay_paid is not None
    assert gpay_paid["bank_name"] == "GOOGLE_PAY"
    assert gpay_paid["direction"] == "DEBIT"
    assert gpay_paid["amount"] == 450.0
    assert gpay_paid["transaction_reference"] == "634800112233"

    phonepe_recv = parse_transaction_alert_email(
        sender="noreply@phonepe.com",
        subject="Payment Received",
        email_date="Mon, 14 Dec 2026 11:00:00 +0530",
        body="Received Rs.1,200.00 from Ankit Verma on 14/12/2026 UTR 634899887766.",
    )
    assert phonepe_recv is not None
    assert phonepe_recv["bank_name"] == "PHONEPE"
    assert phonepe_recv["direction"] == "CREDIT"
    assert phonepe_recv["amount"] == 1200.0

    yes_debit = parse_transaction_alert_email(
        sender="alerts@yesbank.in",
        subject="Transaction Alert",
        email_date="Mon, 14 Dec 2026 15:10:00 +0530",
        body="INR 2,150.00 has been debited from your A/C X9012 on 14-12-2026 at Amazon. Avl Bal INR 40,000.00.",
    )
    assert yes_debit is not None
    assert yes_debit["bank_name"] == "YES_BANK"
    assert yes_debit["direction"] == "DEBIT"
    assert yes_debit["amount"] == 2150.0
    assert yes_debit["account_last_four"] == "9012"



