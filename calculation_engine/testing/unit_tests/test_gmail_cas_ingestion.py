"""
Unit tests for Gmail CAS auto-sync discovery, routing, and family PAN guard.
"""

from unittest.mock import patch
import pymupdf

from calculation_engine.gmail_ingestion.gmail_service import (
    GmailStatementIngestor,
    evaluate_pan_match,
    pan_matches_masked,
)


def _make_pdf(text: str, password: str | None = None) -> bytes:
    doc = pymupdf.open()
    page = doc.new_page(width=800, height=1100)
    page.insert_text((40, 40), text, fontsize=9)
    if password:
        buf = doc.tobytes(
            encryption=pymupdf.PDF_ENCRYPT_AES_256,
            user_pw=password,
            owner_pw=f"{password}_owner",
            permissions=pymupdf.PDF_PERM_PRINT,
        )
    else:
        buf = doc.tobytes()
    doc.close()
    return buf


def test_build_cas_query_includes_rta_and_depositories():
    ingestor = GmailStatementIngestor(access_token="tok")
    q = ingestor.build_cas_query(after_date="2025/12/06")
    assert "camsonline.com" in q
    assert "kfintech.com" in q
    assert "nsdl.co.in" in q
    assert "cdslstatement.com" in q
    assert "mfcentral.com" in q
    assert "after:2025/12/06" in q


def test_pan_matches_masked_guard():
    assert evaluate_pan_match("ABCDE1234F", "AB***1234F") == "MATCHED"
    assert evaluate_pan_match("ABCDE1234F", "ABCDE****F") == "MATCHED"
    assert evaluate_pan_match("ABCDE1234F", "ABCDE1234F") == "MATCHED"
    assert evaluate_pan_match("ABCDE1234F", "XY***9999Z") == "MISMATCH"
    assert evaluate_pan_match("ABCDE1234F", None) == "UNVERIFIED"
    assert evaluate_pan_match(None, "AB***1234F") == "UNVERIFIED"
    assert evaluate_pan_match("BADPAN", "AB***1234F") == "UNVERIFIED"

    assert pan_matches_masked("ABCDE1234F", "AB***1234F") is True
    assert pan_matches_masked("ABCDE1234F", "XY***9999Z") is False
    assert pan_matches_masked("ABCDE1234F", None) is False


def test_sync_statements_routes_cas_and_skips_family_pan_mismatch():
    ingestor = GmailStatementIngestor(access_token="tok")

    own_cas_pdf = _make_pdf(
        """Consolidated Account Statement
01-Nov-2026 To 30-Nov-2026
PAN: ABCDE1234F
CAMS + KFintech
PPFAS Mutual Fund
Folio No: 12345/67
Parag Parikh Flexi Cap Fund Direct Growth - ISIN: INF879O01027
05-Nov-2026  Systematic Investment  5,000.00  50.0000  100.0000  50.0000
Closing Unit Balance: 50.0000  Total Cost Value: 5,000.00  Market Value on 30-Nov-2026: INR 5,200.00
""",
        password="ABCDE1234F",
    )

    family_cas_pdf = _make_pdf(
        """NSDL Consolidated Account Statement (e-CAS)
Statement for the period 01-Nov-2026 to 30-Nov-2026
PAN: XYZPQ9999Z
Demat Account: GROWW  DP ID: 12088700  Client ID: 11112222
Equities (E)
INE002A01018  RELIANCE INDUSTRIES LTD  10.0000  2500.00  2900.00  29000.00
""",
        password="XYZPQ9999Z",
    )

    def mock_search(max_total_messages=15, query=None):
        if query and "camsonline" in query:
            return [{"id": "cas_own"}, {"id": "cas_family"}]
        return []

    def mock_detail(msg_id):
        if msg_id == "cas_own":
            return {
                "payload": {
                    "headers": [
                        {"name": "From", "value": "donotreply@camsonline.com"},
                        {"name": "Subject", "value": "Consolidated Account Statement"},
                        {"name": "Date", "value": "Mon, 01 Dec 2026 08:00:00 +0530"},
                    ],
                    "parts": [
                        {
                            "filename": "CAS_Nov2026.pdf",
                            "mimeType": "application/pdf",
                            "body": {"attachmentId": "att_own"},
                        }
                    ],
                }
            }
        return {
            "payload": {
                "headers": [
                    {"name": "From", "value": "nsdl-cas@nsdl.co.in"},
                    {"name": "Subject", "value": "NSDL e-CAS Statement"},
                    {"name": "Date", "value": "Mon, 01 Dec 2026 09:00:00 +0530"},
                ],
                "parts": [
                    {
                        "filename": "NSDL_eCAS.pdf",
                        "mimeType": "application/pdf",
                        "body": {"attachmentId": "att_fam"},
                    }
                ],
            }
        }

    def mock_download(msg_id, att_id):
        return own_cas_pdf if att_id == "att_own" else family_cas_pdf

    with (
        patch.object(ingestor, "search_all_messages", side_effect=mock_search),
        patch.object(ingestor, "fetch_message_detail", side_effect=mock_detail),
        patch.object(ingestor, "download_attachment", side_effect=mock_download),
    ):
        res = ingestor.sync_statements(
            password_candidates=["ABCDE1234F", "XYZPQ9999Z"],
            saved_pan="ABCDE1234F",
            include_cas=True,
            cas_after_date="2025/12/06",
            max_messages=10,
        )

    assert len(res["investment_statements"]) == 1
    assert res["investment_statements"][0]["holdings"][0]["isin"] == "INF879O01027"
    assert res["investment_statements"][0]["pan_verification_status"] == "MATCHED"
    assert len(res["skipped_pan_mismatch"]) == 1
    assert res["skipped_pan_mismatch"][0]["status"] == "SKIPPED_PAN_MISMATCH"


def test_sync_statements_routes_unverified_pan_cas_to_review():
    ingestor = GmailStatementIngestor(access_token="tok")
    unverified_cas_pdf = _make_pdf(
        """Consolidated Account Statement
01-Nov-2026 To 30-Nov-2026
CAMS + KFintech
PPFAS Mutual Fund
Folio No: 12345/67
Parag Parikh Flexi Cap Fund Direct Growth - ISIN: INF879O01027
05-Nov-2026  Systematic Investment  5,000.00  50.0000  100.0000  50.0000
Closing Unit Balance: 50.0000  Total Cost Value: 5,000.00  Market Value on 30-Nov-2026: INR 5,200.00
"""
    )
    with (
        patch.object(ingestor, "search_all_messages", side_effect=lambda max_total_messages=15, query=None: [{"id": "cas_nopan"}] if query and "camsonline" in query else []),
        patch.object(ingestor, "fetch_message_detail", return_value={
            "payload": {
                "headers": [
                    {"name": "From", "value": "donotreply@camsonline.com"},
                    {"name": "Subject", "value": "Consolidated Account Statement"},
                    {"name": "Date", "value": "Mon, 01 Dec 2026 08:00:00 +0530"},
                ],
                "parts": [{"filename": "CAS_NoPan.pdf", "mimeType": "application/pdf", "body": {"attachmentId": "att_1"}}],
            }
        }),
        patch.object(ingestor, "download_attachment", return_value=unverified_cas_pdf),
    ):
        res = ingestor.sync_statements(
            password_candidates=[],
            saved_pan="ABCDE1234F",
            include_cas=True,
            max_messages=10,
        )
    assert len(res["investment_statements"]) == 0
    assert len(res["review_required_cas"]) == 1
    assert res["review_required_cas"][0]["error_code"] == "PAN_UNVERIFIED_REVIEW_REQUIRED"
    assert res["review_required_cas"][0]["status"] == "REVIEW_REQUIRED"
    payload = res["review_required_cas"][0]["statement_payload"]
    assert payload["identity_verification_status"] == "UNVERIFIED"
    assert payload["require_approval_for_unverified"] is True
    assert len(payload["holdings"]) == 1


def test_sync_statements_reports_detected_cas_password_required():
    ingestor = GmailStatementIngestor(access_token="tok")
    encrypted_cas_pdf = _make_pdf(
        "NSDL Consolidated Account Statement (e-CAS)\nPAN: ABCDE1234F\n",
        password="SECRET_USER_PWD",
    )
    with (
        patch.object(
            ingestor,
            "search_all_messages",
            side_effect=lambda max_total_messages=15, query=None: [{"id": "cas_locked"}] if query and "camsonline" in query else [],
        ),
        patch.object(
            ingestor,
            "fetch_message_detail",
            return_value={
                "payload": {
                    "headers": [
                        {"name": "From", "value": "nsdl-cas@nsdl.co.in"},
                        {"name": "Subject", "value": "NSDL e-CAS Statement"},
                        {"name": "Date", "value": "Mon, 01 Dec 2026 08:00:00 +0530"},
                    ],
                    "parts": [
                        {
                            "filename": "NSDL_CAS_Nov2026.pdf",
                            "mimeType": "application/pdf",
                            "body": {"attachmentId": "att_locked"},
                        }
                    ],
                }
            },
        ),
        patch.object(ingestor, "download_attachment", return_value=encrypted_cas_pdf),
    ):
        res = ingestor.sync_statements(
            password_candidates=[],
            saved_pan="ABCDE1234F",
            include_cas=True,
            max_messages=10,
        )

    assert res["success"] is False
    assert res["failed_count"] == 1
    failed = res["failed_statements"][0]
    assert failed["is_cas"] is True
    assert failed["error_code"] == "PASSWORD_REQUIRED"
    assert failed["bank_name"] == "NSDL e-CAS"
    assert failed["file_name"] == "NSDL_CAS_Nov2026.pdf"


def test_is_investment_cas_email_routes_broker_csv_and_skips_funds_pdf():
    from calculation_engine.gmail_ingestion.gmail_service import is_investment_cas_email

    assert is_investment_cas_email("reportsmailer@zerodha.net", "Tradebook report", "tradebook-eq.csv") is True
    assert is_investment_cas_email("noreply@groww.in", "Holdings Statement", "holdings.csv") is True
    assert is_investment_cas_email("reportsmailer@zerodha.net", "Quarterly Retention", "AB1234-funds.pdf") is False


