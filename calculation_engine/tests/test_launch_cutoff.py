import pytest

from calculation_engine.bank_ingestion.gmail_service import GmailStatementIngestor
from calculation_engine.utils.launch_cutoff import (
    LAUNCH_CUTOFF_GMAIL_DATE,
    clamp_after_date,
    enforce_query_after_cutoff,
    is_before_launch_cutoff,
)


def test_launch_cutoff_disabled_by_default_and_unrestricted(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("ENFORCE_LAUNCH_CUTOFF", raising=False)
    monkeypatch.setenv("NODE_ENV", "production")
    monkeypatch.setenv("ARTHAX_ENV", "production")

    assert is_before_launch_cutoff("2024-06-15") is False
    assert clamp_after_date("2024/01/01") == "2024/01/01"

    ingestor = GmailStatementIngestor(access_token="dummy-token")
    assert "after:2027/01/01" not in ingestor.build_query(after_date=None)
    assert "after:2024/01/01" in ingestor.build_query(after_date="2024/01/01")
    assert "after:2024/01/01" in ingestor.build_cas_query(after_date="2024/01/01")
    assert "after:2024/01/01" in ingestor.build_alert_query(after_date="2024/01/01")


def test_launch_cutoff_clamps_gmail_queries_and_dates(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ENFORCE_LAUNCH_CUTOFF", "1")

    assert is_before_launch_cutoff("2026-12-31") is True
    assert is_before_launch_cutoff("2027-01-01") is False
    assert is_before_launch_cutoff("2027-05-10") is False

    assert clamp_after_date(None) == LAUNCH_CUTOFF_GMAIL_DATE
    assert clamp_after_date("2026/01/01") == "2027/01/01"
    assert clamp_after_date("2026-12-20") == "2027-01-01"
    assert clamp_after_date("2027/02/01") == "2027/02/01"

    ingestor = GmailStatementIngestor(access_token="dummy-token")
    q_default = ingestor.build_query(after_date="2026/01/01")
    assert "after:2027/01/01" in q_default
    assert "after:2026/01/01" not in q_default

    q_cas = ingestor.build_cas_query(after_date="2025/12/20")
    assert "after:2027/01/01" in q_cas

    q_alert = ingestor.build_alert_query(after_date="2026/12/31")
    assert "after:2027/01/01" in q_alert

    q_custom = enforce_query_after_cutoff("has:attachment newer_than:1y after:2026/03/01")
    assert "newer_than:1y" not in q_custom
    assert "after:2027/01/01" in q_custom
