"""
Financial Calculation Engine - Hardened Gmail Service Unit Tests
Verifies pagination with pageToken, exponential retry on 429/503 errors,
and accurate partial/failed status reporting when statements fail.
"""

from unittest.mock import MagicMock, patch
import urllib.error

from calculation_engine.bank_ingestion.gmail_service import GmailStatementIngestor


def test_search_messages_page_with_token():
    ingestor = GmailStatementIngestor(access_token="test_token")
    mock_response = {
        "messages": [{"id": "msg_1"}, {"id": "msg_2"}],
        "nextPageToken": "page_token_abc123",
        "resultSizeEstimate": 2,
    }

    with patch.object(ingestor, "_make_api_request", return_value=mock_response) as mock_req:
        msgs, next_token = ingestor.search_messages_page(max_results=2, page_token="prev_token_xyz")
        assert len(msgs) == 2
        assert next_token == "page_token_abc123"
        # Verify pageToken was passed in URL
        assert "pageToken=prev_token_xyz" in mock_req.call_args[0][0]


def test_search_all_messages_pagination():
    ingestor = GmailStatementIngestor(access_token="test_token")

    def mock_page(max_results=15, query=None, page_token=None):
        if page_token is None:
            return [{"id": "m1"}, {"id": "m2"}], "token_page_2"
        elif page_token == "token_page_2":
            return [{"id": "m3"}], None
        return [], None

    with patch.object(ingestor, "search_messages_page", side_effect=mock_page):
        all_msgs = ingestor.search_all_messages(max_total_messages=10)
        assert len(all_msgs) == 3
        assert [m["id"] for m in all_msgs] == ["m1", "m2", "m3"]


def test_make_api_request_retries_on_http_429():
    ingestor = GmailStatementIngestor(access_token="test_token")

    # Simulate 429 HTTPError twice, then 200 Success
    error_429 = urllib.error.HTTPError(
        url="http://gmail.test",
        code=429,
        msg="Too Many Requests",
        hdrs={},
        fp=MagicMock(read=lambda: b'{"error": "rate_limited"}'),
    )

    success_resp = MagicMock()
    success_resp.read.return_value = b'{"messages": [{"id": "msg_ok"}]}'
    success_resp.__enter__.return_value = success_resp

    with patch("urllib.request.urlopen", side_effect=[error_429, error_429, success_resp]) as mock_open:
        with patch("time.sleep") as mock_sleep:
            res = ingestor._make_api_request("http://gmail.test")
            assert "messages" in res
            assert mock_open.call_count == 3
            assert mock_sleep.call_count == 2


def test_sync_statements_reports_partial_failure_when_statement_fails():
    ingestor = GmailStatementIngestor(access_token="test_token")

    with patch.object(ingestor, "search_all_messages", return_value=[{"id": "msg_fail"}]):
        with patch.object(ingestor, "fetch_message_detail", return_value={
            "payload": {
                "headers": [{"name": "Subject", "value": "SBI Statement"}],
                "parts": [{
                    "filename": "sbi_protected.pdf",
                    "mimeType": "application/pdf",
                    "body": {"attachmentId": "att_fail_1", "size": 1000},
                }]
            }
        }):
            with patch.object(ingestor, "download_attachment", return_value=b"mock_pdf_bytes"):
                # Mock parser_registry to return a password required failure
                mock_failed_res = MagicMock()
                mock_failed_res.success = False
                mock_failed_res.errors = ["PASSWORD_REQUIRED", "Password missing"]
                mock_failed_res.transactions = []
                mock_failed_res.model_dump.return_value = {
                    "success": False,
                    "bank_name": "SBI",
                    "errors": ["PASSWORD_REQUIRED", "Password missing"],
                    "transactions": [],
                }

                with patch("calculation_engine.bank_ingestion.gmail_service.parser_registry.parse_statement", return_value=mock_failed_res):
                    result = ingestor.sync_statements()
                    # Sync must NOT be marked successful when statement failed!
                    assert result["success"] is False
                    assert result["status"] in ("FAILED", "PARTIAL_FAILURE")
                    assert result["has_failures"] is True
                    assert result["failed_count"] == 1
                    assert result["checkpoint"]["status"] in ("FAILED", "PARTIAL_FAILURE")


def test_make_api_request_fails_fast_on_minute_quota_403():
    import pytest
    from calculation_engine.bank_ingestion.gmail_service import GmailRateLimitError

    ingestor = GmailStatementIngestor(access_token="test_token", min_request_interval_sec=0)
    quota_body = (
        b'{"error": {"code": 403, "details": [{"metadata": '
        b'{"quota_metric": "gmail.googleapis.com/total_query_cost", '
        b'"quota_limit": "totalQueryCostPerMinutePerUser"}}]}}'
    )
    error_403 = urllib.error.HTTPError(
        url="http://gmail.test",
        code=403,
        msg="Forbidden",
        hdrs={},
        fp=MagicMock(read=lambda: quota_body),
    )

    with patch("urllib.request.urlopen", side_effect=[error_403]) as mock_open:
        with patch("time.sleep") as mock_sleep:
            with pytest.raises(GmailRateLimitError) as exc_info:
                ingestor._make_api_request("http://gmail.test")
            assert exc_info.value.is_minute_quota is True
            assert exc_info.value.retry_after_seconds >= 15
            # Must NOT retry doomed 0.25s/0.55s bursts when minute quota is exhausted
            assert mock_open.call_count == 1
            assert mock_sleep.call_count == 0


def test_sync_statements_skips_cached_ids_broker_funds_pdfs_and_halts_on_quota():
    from calculation_engine.bank_ingestion.gmail_service import GmailRateLimitError

    ingestor = GmailStatementIngestor(access_token="test_token", min_request_interval_sec=0)

    def mock_search(max_total_messages=15, query=None):
        if query and "CDSL CAS" in query:
            return [{"id": "msg_funds"}, {"id": "msg_cached"}]
        return [{"id": "msg_limit_1"}, {"id": "msg_limit_2"}]

    fetched_msgs = []
    downloaded_atts = []

    def mock_detail(mid):
        fetched_msgs.append(mid)
        if mid == "msg_funds":
            return {
                "payload": {
                    "headers": [
                        {"name": "From", "value": "no-reply@reportsmailer.zerodha.net"},
                        {"name": "Subject", "value": "Quarterly Retention"},
                    ],
                    "parts": [
                        {"filename": "HXH648-funds.pdf", "mimeType": "application/pdf", "body": {"attachmentId": "att_funds"}},
                        {"filename": "HXH648-securities.pdf", "mimeType": "application/pdf", "body": {"attachmentId": "att_sec"}},
                    ],
                }
            }
        return {
            "payload": {
                "headers": [
                    {"name": "From", "value": "alerts@hdfcbank.net"},
                    {"name": "Subject", "value": "Statement"},
                ],
                "parts": [
                    {"filename": "hdfc.pdf", "mimeType": "application/pdf", "body": {"attachmentId": f"att_{mid}"}},
                ],
            }
        }

    def mock_download(mid, att_id):
        downloaded_atts.append((mid, att_id))
        raise GmailRateLimitError("Quota exceeded totalQueryCostPerMinutePerUser", retry_after_seconds=65)

    with (
        patch.object(ingestor, "search_all_messages", side_effect=mock_search),
        patch.object(ingestor, "fetch_message_detail", side_effect=mock_detail),
        patch.object(ingestor, "download_attachment", side_effect=mock_download),
    ):
        res = ingestor.sync_statements(
            include_cas=True,
            skip_message_ids=["msg_cached"],
        )

    assert "msg_cached" not in fetched_msgs
    assert res["messages_skipped_cached"] == 1
    # Broker retention -funds.pdf / -securities.pdf were skipped without downloading
    assert all(att_id not in ("att_funds", "att_sec") for _, att_id in downloaded_atts)
    # Stopped immediately after hitting quota on msg_limit_1 (did not hammer msg_limit_2)
    assert downloaded_atts == [("msg_limit_1", "att_msg_limit_1")]
    assert res["rate_limited"] is True
    assert res["retry_after_seconds"] == 65
    assert res["success"] is False


def test_skips_monthly_broker_txn_pdf_without_failing():
    ingestor = GmailStatementIngestor(access_token="test_token", min_request_interval_sec=0)
    downloaded_atts = []

    with (
        patch.object(ingestor, "search_all_messages", return_value=[{"id": "msg_txn_1"}]),
        patch.object(
            ingestor,
            "fetch_message_detail",
            return_value={
                "payload": {
                    "headers": [
                        {"name": "From", "value": "noreply@groww.in"},
                        {"name": "Subject", "value": "Monthly Demat Transaction Statement"},
                    ],
                    "parts": [
                        {
                            "filename": "MAR2026_AA60899868_TXN.pdf",
                            "mimeType": "application/pdf",
                            "body": {"attachmentId": "att_txn_1", "size": 25000},
                        }
                    ],
                }
            },
        ),
        patch.object(ingestor, "download_attachment", side_effect=lambda mid, aid: downloaded_atts.append((mid, aid))),
    ):
        res = ingestor.sync_statements(include_cas=True)

    assert downloaded_atts == []
    assert res["failed_count"] == 0
    assert res["failed_statements"] == []
    assert res["success"] is True


def test_sync_statements_honors_time_budget_and_returns_partial():
    ingestor = GmailStatementIngestor(access_token="test_token", min_request_interval_sec=0)
    downloaded_atts = []

    def mock_detail(mid):
        return {
            "payload": {
                "headers": [
                    {"name": "From", "value": "alerts@hdfcbank.net"},
                    {"name": "Subject", "value": "Statement"},
                ],
                "parts": [
                    {
                        "filename": f"{mid}.pdf",
                        "mimeType": "application/pdf",
                        "body": {"attachmentId": f"att_{mid}", "size": 5000},
                    }
                ],
            }
        }

    # Simulated monotonic clock: 0.0 at start -> 10.0 after msg_1 finishes (exceeds budget 5.0)
    clock_ticks = iter([0.0, 1.0, 10.0, 10.0, 10.0])

    with (
        patch.object(ingestor, "search_all_messages", return_value=[{"id": "msg_1"}, {"id": "msg_2"}]),
        patch.object(ingestor, "fetch_message_detail", side_effect=mock_detail),
        patch.object(ingestor, "download_attachment", side_effect=lambda mid, aid: downloaded_atts.append((mid, aid)) or b""),
        patch("calculation_engine.bank_ingestion.gmail_service.time.monotonic", side_effect=lambda: next(clock_ticks, 10.0)),
    ):
        res = ingestor.sync_statements(
            include_cas=False,
            include_alerts=False,
            time_budget_seconds=5.0,
        )

    assert downloaded_atts == [("msg_1", "att_msg_1")]
    assert res["time_budget_exceeded"] is True
    assert res["status"] == "PARTIAL"
    assert res["success"] is True


def test_sync_statements_fetches_details_lazily_without_preloading_skipped_messages():
    ingestor = GmailStatementIngestor(access_token="test_token", min_request_interval_sec=0)
    fetched_ids = []

    def mock_detail(mid):
        fetched_ids.append(mid)
        return {
            "payload": {
                "headers": [
                    {"name": "From", "value": "alerts@hdfcbank.net"},
                    {"name": "Subject", "value": "Statement"},
                ],
                "parts": [],
            }
        }

    clock_ticks = iter([0.0, 10.0, 10.0])

    with (
        patch.object(ingestor, "search_all_messages", return_value=[{"id": "msg_1"}, {"id": "msg_2"}, {"id": "msg_3"}]),
        patch.object(ingestor, "fetch_message_detail", side_effect=mock_detail),
        patch("calculation_engine.bank_ingestion.gmail_service.time.monotonic", side_effect=lambda: next(clock_ticks, 10.0)),
    ):
        res = ingestor.sync_statements(
            include_cas=False,
            include_alerts=False,
            time_budget_seconds=5.0,
        )

    assert fetched_ids == ["msg_1"]
    assert res["time_budget_exceeded"] is True
    assert res["status"] == "PARTIAL"
