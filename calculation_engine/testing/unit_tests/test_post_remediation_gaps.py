"""
Post-Remediation Final Gap Fix Tests
Verifies Modified Dietz strict date/period/weight handling (no silent 0.5 fallback or date clamping).
"""

from calculation_engine.modules.portfolio_engine import calculate_modified_dietz


# ---------------------------------------------------------------------------
# 1. Modified Dietz Strict Date, Boundary & Explicit Weight Tests
# ---------------------------------------------------------------------------
def test_modified_dietz_rejects_missing_and_invalid_dates_without_fallback():
    missing_date = calculate_modified_dietz(
        start_value="100000.00",
        end_value="120000.00",
        cash_flows=[{"amount": "10000.00"}],
        start_date="2025-01-01",
        end_date="2025-12-31",
    )
    assert missing_date["status"] == "REVIEW_REQUIRED"
    assert missing_date["rate"] is None
    assert missing_date["return_percent"] is None

    blank_date = calculate_modified_dietz(
        start_value="100000.00",
        end_value="120000.00",
        cash_flows=[{"date": "   ", "amount": "10000.00"}],
        start_date="2025-01-01",
        end_date="2025-12-31",
    )
    assert blank_date["status"] == "REVIEW_REQUIRED"
    assert blank_date["rate"] is None

    invalid_date = calculate_modified_dietz(
        start_value="100000.00",
        end_value="120000.00",
        cash_flows=[{"date": "2025-02-30", "amount": "10000.00"}],
        start_date="2025-01-01",
        end_date="2025-12-31",
    )
    assert invalid_date["status"] == "INVALID_CASH_FLOW_DATE"
    assert invalid_date["rate"] is None

    tuple_invalid_date = calculate_modified_dietz(
        start_value="100000.00",
        end_value="120000.00",
        cash_flows=[("not-a-date", "10000.00")],
        start_date="2025-01-01",
        end_date="2025-12-31",
    )
    assert tuple_invalid_date["status"] == "INVALID_CASH_FLOW_DATE"
    assert tuple_invalid_date["rate"] is None


def test_modified_dietz_rejects_out_of_period_dates_and_handles_boundaries_and_explicit_weights():
    before_start = calculate_modified_dietz(
        start_value="100000.00",
        end_value="120000.00",
        cash_flows=[{"date": "2024-12-31", "amount": "10000.00"}],
        start_date="2025-01-01",
        end_date="2025-12-31",
    )
    assert before_start["status"] == "OUT_OF_PERIOD_CASH_FLOW"
    assert before_start["rate"] is None

    after_end = calculate_modified_dietz(
        start_value="100000.00",
        end_value="120000.00",
        cash_flows=[{"date": "2026-01-01", "amount": "10000.00"}],
        start_date="2025-01-01",
        end_date="2025-12-31",
    )
    assert after_end["status"] == "OUT_OF_PERIOD_CASH_FLOW"
    assert after_end["rate"] is None

    dated_without_period = calculate_modified_dietz(
        start_value="100000.00",
        end_value="120000.00",
        cash_flows=[{"date": "2025-06-01", "amount": "10000.00"}],
    )
    assert dated_without_period["status"] == "INVALID_PERIOD"
    assert dated_without_period["rate"] is None

    # Exact inclusive boundary dates: start_date => weight 1.0, end_date => weight 0.0
    # Gain = 140000 - 100000 - 20000 - 10000 = 10000
    # Avg Capital = 100000 + 1.0*20000 + 0.0*10000 = 120000 => 8.33%
    boundaries = calculate_modified_dietz(
        start_value="100000.00",
        end_value="140000.00",
        cash_flows=[
            {"date": "2025-01-01", "amount": "20000.00"},
            {"date": "2025-12-31", "amount": "10000.00"},
        ],
        start_date="2025-01-01",
        end_date="2025-12-31",
    )
    assert boundaries["status"] == "CONVERGED"
    assert boundaries["average_capital"] == "120000.00"
    assert abs(boundaries["return_percent"] - 8.33) <= 0.01

    # Explicit weight works without period dates; out-of-range weight is rejected instead of clamped
    explicit_ok = calculate_modified_dietz(
        start_value="100000.00",
        end_value="121000.00",
        cash_flows=[{"weight": "0.5", "amount": "20000.00"}],
    )
    assert explicit_ok["status"] == "CONVERGED"
    assert explicit_ok["average_capital"] == "110000.00"

    explicit_out_of_range = calculate_modified_dietz(
        start_value="100000.00",
        end_value="121000.00",
        cash_flows=[{"weight": "1.5", "amount": "20000.00"}],
    )
    assert explicit_out_of_range["status"] == "REVIEW_REQUIRED"
    assert explicit_out_of_range["rate"] is None
