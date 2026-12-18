"""
Unit Tests: Portfolio Engine
Tests CAGR, XIRR with dated cash flows, and weighted average price calculations.
"""

from datetime import date
from decimal import Decimal
import pytest
from calculation_engine.modules.portfolio_engine import (
    PortfolioEngine,
    calculate_cagr,
    calculate_modified_dietz,
    calculate_twr,
    calculate_xirr,
    calculate_xirr_with_status,
)


@pytest.fixture
def engine():
    return PortfolioEngine()


def test_calculate_cagr():
    # 100,000 to 200,000 in 3 years
    # (200000 / 100000) ** (1/3) - 1 = 2 ** 0.3333333 - 1 = 0.25992 (25.99%)
    cagr = calculate_cagr(Decimal("100000.00"), Decimal("200000.00"), Decimal("3.0"))
    assert cagr is not None
    assert round(float(cagr) * 100, 2) == 25.99

    # Edge cases
    assert calculate_cagr(Decimal("0"), Decimal("100"), Decimal("1")) is None
    assert calculate_cagr(Decimal("100"), Decimal("0"), Decimal("1")) is None
    assert calculate_cagr(Decimal("100"), Decimal("200"), Decimal("0")) is None


def test_calculate_xirr():
    # Simple case: invest 100,000 on 2024-01-01, receive 110,000 on 2025-01-01 (exactly 366 leap year days or ~1 year)
    flows = [
        (date(2024, 1, 1), Decimal("-100000.00")),
        (date(2025, 1, 1), Decimal("110000.00")),
    ]
    rate = calculate_xirr(flows)
    assert rate is not None
    # Approx 9.97% - 10.0% annualized
    assert 9.9 <= float(rate) * 100 <= 10.1

    # Multi-period SIP flows
    sip_flows = [
        (date(2024, 1, 1), Decimal("-10000.00")),
        (date(2024, 2, 1), Decimal("-10000.00")),
        (date(2024, 3, 1), Decimal("-10000.00")),
        (date(2024, 12, 31), Decimal("35000.00")),  # Current terminal value
    ]
    sip_xirr = calculate_xirr(sip_flows)
    assert sip_xirr is not None
    assert float(sip_xirr) > 0.10  # Healthy positive IRR


def test_portfolio_engine_execution(engine):
    holdings = [
        {"symbol": "TCS", "quantity": "10", "avg_price": "3500.00", "current_price": "4200.00", "purchase_date": "2024-01-01"},
    ]
    transactions = [
        {"type": "BUY", "amount": "35000.00", "transaction_date": "2024-01-01"},
    ]
    res = engine.calculate({
        "holdings": holdings,
        "transactions": transactions,
        "current_valuation": "42000.00",
    })

    assert res["total_invested"] == "35000.00"
    assert res["current_valuation"] == "42000.00"
    assert res["total_pnl"] == "7000.00"
    assert res["absolute_return_percent"] == 20.00
    assert res["xirr_percent"] is not None
    assert res["xirr_status"] == "CONVERGED"
    assert res["cagr_applicable"] is True


def test_xirr_extreme_returns_same_day_invalid_and_cagr_guard(engine):
    # 1. Extreme short-term annualized return > 1000% (e.g., 100 -> 150 in 14 days)
    extreme = calculate_xirr_with_status([
        (date(2025, 1, 1), Decimal("-100.00")),
        (date(2025, 1, 15), Decimal("150.00")),
    ])
    assert extreme["status"] == "CONVERGED"
    assert extreme["rate"] is not None
    assert float(extreme["rate"]) > 10.0

    # 2. Same-day offsetting flows converge cleanly without distortion
    same_day = calculate_xirr_with_status([
        (date(2024, 1, 1), Decimal("-10000.00")),
        (date(2024, 1, 1), Decimal("2000.00")),
        (date(2025, 1, 1), Decimal("8800.00")),
    ])
    assert same_day["status"] == "CONVERGED"
    assert 0.095 <= float(same_day["rate"]) <= 0.105

    # 3. Invalid cash flows (no sign flip)
    invalid = calculate_xirr_with_status([
        (date(2024, 1, 1), Decimal("-1000.00")),
        (date(2025, 1, 1), Decimal("-500.00")),
    ])
    assert invalid["rate"] is None
    assert invalid["status"] == "INVALID_CASHFLOWS"

    # 4. Multiple roots detection (+1000 / -3000 / +2200 -> quadratic flips)
    multi = calculate_xirr_with_status([
        (date(2020, 1, 1), Decimal("1000.00")),
        (date(2021, 1, 1), Decimal("-3000.00")),
        (date(2022, 1, 1), Decimal("2200.00")),
    ])
    assert multi["multiple_roots"] is True
    assert multi["status"] == "MULTIPLE_ROOTS"

    # 5. CAGR inapplicable on irregular multi-date SIP cash flows + zero-qty exited holding ignored in invested
    sip_res = engine.calculate({
        "holdings": [
            {"symbol": "RELIANCE", "asset_class": "equity", "quantity": "10", "avg_price": "1000", "current_price": "1200", "purchase_date": "2024-01-01"},
            {"symbol": "EXITED", "asset_class": "equity", "quantity": "0", "avg_price": "500", "invested_amount": "5000", "current_price": "600"},
            {"symbol": "GOLD", "asset_class": "bullion", "quantity": "1", "avg_price": "5000", "current_price": "5500", "purchase_date": "2025-06-01"},
            {"symbol": "UNKNOWNMF", "asset_class": "mutual_fund", "quantity": "10", "avg_price": "100", "current_price": "110", "purchase_date": "2024-01-01", "classification_source": "USER_DECLARED"},
        ],
        "transactions": [
            {"type": "SIP", "amount": "5000", "transaction_date": "2024-01-01"},
            {"type": "SIP", "amount": "5000", "transaction_date": "2024-07-01"},
        ],
    })
    assert sip_res["cagr_applicable"] is False
    assert sip_res["cagr_percent"] is None
    assert sip_res["cagr_inapplicable_reason"] == "IRREGULAR_CASHFLOWS_USE_XIRR"
    # Zero-qty holding should contribute 0 invested cost
    assert sip_res["holdings"][1]["invested_amount"] == "0.00"
    # Unverified MF -> REVIEW_REQUIRED, Bullion -> uses bullion rules rather than equity 365
    assert sip_res["holdings"][2]["tax_holding_status"] in ("STCG_ACTIVE", "LTCG_QUALIFIED")
    assert sip_res["holdings"][3]["tax_holding_status"] == "REVIEW_REQUIRED"


def test_fully_exited_holdings_reconcile_realized_profit_and_xirr(engine):
    # Audit Finding #5 canonical case: ₹10,000 invested, ₹12,000 sale proceeds, ₹0 open holdings -> ₹2,000 profit
    for holdings in (
        [],
        [{"symbol": "TCS", "quantity": "0", "avg_price": "100.00", "invested_amount": "10000.00", "current_price": "120.00"}],
    ):
        res = engine.calculate({
            "valuation_date": "2026-01-01",
            "holdings": holdings,
            "transactions": [
                {"symbol": "TCS", "type": "BUY", "quantity": "100", "price": "100.00", "amount": "10000.00", "transaction_date": "2025-01-01"},
                {"symbol": "TCS", "type": "SELL", "quantity": "100", "price": "120.00", "amount": "12000.00", "transaction_date": "2025-07-02"},
            ],
        })
        assert res["total_invested"] == "0.00"
        assert res["current_valuation"] == "0.00"
        assert res["unrealized_pnl"] == "0.00"
        assert res["realized_pnl"] == "2000.00"
        assert res["total_contributions"] == "10000.00"
        assert res["total_capital_invested"] == "10000.00"
        assert res["total_withdrawals"] == "12000.00"
        assert res["total_pnl"] == "2000.00"
        assert res["absolute_return_percent"] == 20.00
        assert res["cashflow_reconciliation"]["reconciliation_mode"] == "COMPLETE_CASHFLOW_HISTORY"
        assert res["cashflow_reconciliation"]["reconciled_total_pnl"] == "2000.00"
        # XIRR remains a separate time-weighted-by-cash-flow annualized return (>20% over ~6 months)
        assert res["xirr_status"] == "CONVERGED"
        assert res["xirr_percent"] is not None
        assert res["xirr_percent"] > 40.0


def test_partial_exit_reconciles_unrealized_realized_and_capital_deployed(engine):
    # Buy 100 @ 100 = 10,000; sell 40 @ 120 = 4,800 (+800 realized); 60 remaining @ 130 = 7,800 (+1,800 unrealized)
    res = engine.calculate({
        "valuation_date": "2026-01-01",
        "holdings": [
            {"symbol": "INFY", "quantity": "60", "avg_price": "100.00", "invested_amount": "6000.00", "current_price": "130.00", "purchase_date": "2025-01-01"},
        ],
        "transactions": [
            {"symbol": "INFY", "type": "BUY", "quantity": "100", "price": "100.00", "amount": "10000.00", "transaction_date": "2025-01-01"},
            {"symbol": "INFY", "type": "SELL", "quantity": "40", "price": "120.00", "amount": "4800.00", "transaction_date": "2025-07-01"},
        ],
    })
    assert res["total_invested"] == "6000.00"
    assert res["current_valuation"] == "7800.00"
    assert res["unrealized_pnl"] == "1800.00"
    assert res["realized_pnl"] == "800.00"
    assert res["total_contributions"] == "10000.00"
    assert res["total_capital_invested"] == "10000.00"
    assert res["total_withdrawals"] == "4800.00"
    assert res["total_pnl"] == "2600.00"
    assert res["absolute_return_percent"] == 26.00
    assert res["xirr_status"] == "CONVERGED"
    assert res["xirr_percent"] is not None


def test_dividend_receipts_reconciled_across_open_exited_and_snapshot_portfolios(engine):
    # 1. Open holding + dividend receipts
    res_open = engine.calculate({
        "valuation_date": "2026-01-01",
        "holdings": [
            {"symbol": "ITC", "quantity": "100", "avg_price": "400.00", "invested_amount": "40000.00", "current_price": "440.00", "purchase_date": "2025-01-01"},
        ],
        "transactions": [
            {"symbol": "ITC", "type": "BUY", "quantity": "100", "price": "400.00", "amount": "40000.00", "transaction_date": "2025-01-01"},
            {"symbol": "ITC", "type": "DIVIDEND", "amount": "1500.00", "transaction_date": "2025-06-15"},
            {"symbol": "ITC", "type": "INTEREST", "amount": "500.00", "transaction_date": "2025-12-01"},
        ],
    })
    assert res_open["unrealized_pnl"] == "4000.00"
    assert res_open["dividends_interest"] == "2000.00"
    assert res_open["total_pnl"] == "6000.00"
    assert res_open["absolute_return_percent"] == 15.00
    assert res_open["xirr_status"] == "CONVERGED"

    # 2. Snapshot holding (no BUY tx) + dividend tx still injects initial cost for XIRR and reconciles P&L
    res_snap = engine.calculate({
        "valuation_date": "2026-01-01",
        "holdings": [
            {"symbol": "COALINDIA", "quantity": "100", "avg_price": "400.00", "invested_amount": "40000.00", "current_price": "400.00", "purchase_date": "2025-01-01"},
        ],
        "transactions": [
            {"symbol": "COALINDIA", "type": "DIVIDEND", "amount": "2400.00", "transaction_date": "2025-07-01"},
        ],
    })
    assert res_snap["total_capital_invested"] == "40000.00"
    assert res_snap["unrealized_pnl"] == "0.00"
    assert res_snap["dividends_interest"] == "2400.00"
    assert res_snap["total_pnl"] == "2400.00"
    assert res_snap["absolute_return_percent"] == 6.00
    assert res_snap["cashflow_reconciliation"]["reconciliation_mode"] == "HOLDINGS_SNAPSHOT_ONLY"
    assert res_snap["xirr_status"] == "CONVERGED"


def test_charges_taxes_and_standalone_fees_reconciled_without_double_counting(engine):
    # Buy 100 @ 100 = 10,000 + 50 charges; Sell 100 @ 120 = 12,000 + 60 charges; AMC fee = 90; Dividend = 300
    # Realized P&L (trade-level) = 12000 - 10050 - 60 = 1890.00
    # Complete cashflow total P&L = 0 + 12000 + 300 - 10000 - (50 + 60 + 90) = 2100.00
    res = engine.calculate({
        "valuation_date": "2026-01-01",
        "holdings": [],
        "transactions": [
            {"symbol": "HDFC", "type": "BUY", "quantity": "100", "price": "100.00", "amount": "10000.00", "charges": "40.00", "taxes": "10.00", "transaction_date": "2025-01-01"},
            {"symbol": "HDFC", "type": "DIVIDEND", "amount": "300.00", "transaction_date": "2025-04-01"},
            {"symbol": "HDFC", "type": "AMC", "amount": "90.00", "transaction_date": "2025-05-01"},
            {"symbol": "HDFC", "type": "SELL", "quantity": "100", "price": "120.00", "amount": "12000.00", "charges": "45.00", "taxes": "15.00", "transaction_date": "2025-07-01"},
        ],
    })
    assert res["total_charges"] == "200.00"
    assert res["realized_pnl"] == "1890.00"
    assert res["dividends_interest"] == "300.00"
    assert res["total_pnl"] == "2100.00"
    assert res["absolute_return_percent"] == 21.00
    assert res["xirr_status"] == "CONVERGED"

    # Compare XIRR against same flows without charges: charges must lower XIRR
    res_no_charges = engine.calculate({
        "valuation_date": "2026-01-01",
        "holdings": [],
        "transactions": [
            {"symbol": "HDFC", "type": "BUY", "quantity": "100", "price": "100.00", "amount": "10000.00", "transaction_date": "2025-01-01"},
            {"symbol": "HDFC", "type": "DIVIDEND", "amount": "300.00", "transaction_date": "2025-04-01"},
            {"symbol": "HDFC", "type": "SELL", "quantity": "100", "price": "120.00", "amount": "12000.00", "transaction_date": "2025-07-01"},
        ],
    })
    assert res["xirr_percent"] < res_no_charges["xirr_percent"]


def test_contributions_withdrawals_mixed_snapshot_and_incomplete_cost_basis_guard(engine):
    # 1. Mixed: snapshot holding RELIANCE (no buy tx) + fully exited TCS (buy+sell txs) + cash contribution/withdrawal
    mixed = engine.calculate({
        "valuation_date": "2026-01-01",
        "holdings": [
            {"symbol": "RELIANCE", "quantity": "10", "avg_price": "2500.00", "invested_amount": "25000.00", "current_price": "3000.00", "purchase_date": "2024-01-01"},
        ],
        "transactions": [
            {"symbol": "TCS", "type": "BUY", "quantity": "10", "price": "1000.00", "amount": "10000.00", "transaction_date": "2025-01-01"},
            {"symbol": "TCS", "type": "SELL", "quantity": "10", "price": "1200.00", "amount": "12000.00", "transaction_date": "2025-06-01"},
            {"type": "CONTRIBUTION", "amount": "5000.00", "transaction_date": "2025-02-01"},
            {"type": "WITHDRAWAL", "amount": "5500.00", "transaction_date": "2025-08-01"},
        ],
    })
    # RELIANCE (+5,000) + TCS (+2,000) + cash contribution/withdrawal (+500) = +7,500 on 40,000 total capital
    assert mixed["total_contributions"] == "15000.00"
    assert mixed["total_capital_invested"] == "40000.00"
    assert mixed["unrealized_pnl"] == "5000.00"
    assert mixed["realized_pnl"] == "2000.00"
    assert mixed["total_pnl"] == "7500.00"
    assert mixed["absolute_return_percent"] == 18.75
    assert mixed["cashflow_reconciliation"]["reconciliation_mode"] == "MIXED_HOLDINGS_AND_CASHFLOWS"

    # 2. Incomplete cost basis guard: SELL without any prior BUY must NOT count 100% of proceeds as profit
    incomplete = engine.calculate({
        "valuation_date": "2026-01-01",
        "holdings": [],
        "transactions": [
            {"symbol": "WIPRO", "type": "SELL", "quantity": "100", "price": "500.00", "amount": "50000.00", "transaction_date": "2025-06-01"},
        ],
    })
    assert incomplete["realized_pnl_incomplete"] is True
    assert incomplete["realized_pnl"] == "0.00"
    assert incomplete["total_pnl"] == "0.00"
    assert incomplete["cashflow_reconciliation"]["reconciliation_mode"] == "INCOMPLETE_COST_BASIS"
    assert incomplete["calculation_status"] == "INCOMPLETE_COST_BASIS"
    assert incomplete["absolute_return_percent_defined"] is None
    assert incomplete["absolute_return_status"] == "INCOMPLETE_COST_BASIS"

    # 3. Zero-investment portfolio exposes ZERO_DENOMINATOR status instead of genuine 0%
    zero_inv = engine.calculate({"holdings": [], "transactions": []})
    assert zero_inv["calculation_status"] == "ZERO_DENOMINATOR"
    assert zero_inv["absolute_return_status"] == "ZERO_DENOMINATOR"
    assert zero_inv["absolute_return_percent_defined"] is None


def test_cross_key_fifo_alias_unification_and_split_fallback(engine):
    res = engine.calculate({
        "valuation_date": "2026-01-01",
        "holdings": [],
        "transactions": [
            {
                "symbol": "INFY",
                "isin": "INE009A01021",
                "type": "BUY",
                "quantity": "10",
                "price": "1000.00",
                "amount": "10000.00",
                "transaction_date": "2025-01-01",
            },
            {
                "isin": "INE009A01021",
                "type": "SPLIT",
                "quantity": "10",
                "transaction_date": "2025-03-01",
            },
            {
                "symbol": "INFY",
                "type": "SELL",
                "quantity": "20",
                "price": "700.00",
                "amount": "14000.00",
                "transaction_date": "2025-06-01",
            },
        ],
    })
    assert res["realized_pnl_incomplete"] is False
    assert res["realized_pnl"] == "4000.00"
    assert res["total_pnl"] == "4000.00"


def test_modified_dietz_hand_verified_formula(engine):
    # Period = 100 days (2025-01-01 to 2025-04-11); V0 = 100,000; CF = +50,000 on day 50 (2025-02-20, W = 0.5); V1 = 175,000
    # R_MD = (175000 - 100000 - 50000) / (100000 + 0.5 * 50000) = 25000 / 125000 = 20.00%
    md = calculate_modified_dietz(
        start_value="100000.00",
        end_value="175000.00",
        cash_flows=[{"date": "2025-02-20", "amount": "50000.00"}],
        start_date="2025-01-01",
        end_date="2025-04-11",
    )
    assert md["status"] == "CONVERGED"
    assert md["period_days"] == 100
    assert md["net_gain"] == "25000.00"
    assert md["average_capital"] == "125000.00"
    assert md["return_percent"] == 20.00

    res = engine.calculate({
        "valuation_date": "2025-04-11",
        "holdings": [{"symbol": "TEST", "quantity": "100", "avg_price": "1000", "current_price": "1750", "purchase_date": "2025-01-01"}],
        "modified_dietz_inputs": {
            "start_value": "100000.00",
            "end_value": "175000.00",
            "cash_flows": [{"date": "2025-02-20", "amount": "50000.00"}],
            "start_date": "2025-01-01",
            "end_date": "2025-04-11",
        },
    })
    assert res["modified_dietz"]["return_percent"] == 20.00


def test_twr_subperiods_start_and_end_cashflows_hand_verified():
    # Subperiod 1 (end cashflow): (160000 - 50000 - 100000) / 100000 = +10%
    # Subperiod 2 (start cashflow): base = 160000 - 60000 = 100000 -> (120000 - 100000) / 100000 = +20%
    # Chained TWR = 1.10 * 1.20 - 1 = 32.00%
    twr = calculate_twr(
        sub_periods=[
            {"start_value": "100000", "end_value": "160000", "cash_flow": "50000", "cash_flow_timing": "end"},
            {"start_value": "160000", "end_value": "120000", "cash_flow": "-60000", "cash_flow_timing": "start"},
        ],
        annualize=False,
    )
    assert twr["status"] == "CONVERGED"
    assert twr["sub_period_returns"] == [10.0, 20.0]
    assert twr["twr_percent"] == 32.0


def test_xirr_multi_root_detection_and_bonus_split_partial_sale_charges(engine):
    # Sign-flipping cash flows: -1000, +2300 (0.5 yr), -1320 (1.0 yr) have roots r=0.10 and r=0.20 (multiple_roots)
    diag = calculate_xirr_with_status([
        (date(2025, 1, 1), Decimal("-1000.00")),
        (date(2025, 7, 2), Decimal("2300.00")),
        (date(2026, 1, 1), Decimal("-1320.00")),
    ])
    assert diag["status"] in ("CONVERGED", "MULTIPLE_ROOTS")
    assert diag["multiple_roots"] is True

    # True FIFO Bonus (1:1) + Split (2:1) + Partial Sale spanning paid lot then zero-cost bonus lot
    # BUY 100 @ 100 (charges 50 -> Lot 1 cost 10,050) -> BONUS +100 (Lot 2 cost 0) -> SPLIT 2:1 (+200 -> Lot 1=200 @ 50.25, Lot 2=200 @ 0)
    # SELL #1: 160 @ 40 = 6,400 (charges 20) -> strictly consumes 160 from Lot 1 (cost 160 * 50.25 = 8,040) -> realized = -1,660.00
    # SELL #2: 100 @ 40 = 4,000 (charges 10) -> consumes remaining 40 of Lot 1 (cost 2,010) + 60 of Bonus Lot 2 (cost 0) -> realized = +1,980.00
    # Total realized = -1,660 + 1,980 = +320.00; remaining 140 bonus shares carry cost 0.00 -> unrealized @ 50 = 7,000.00
    res = engine.calculate({
        "valuation_date": "2026-01-01",
        "holdings": [
            {"symbol": "RELIANCE", "quantity": "140", "avg_price": "0.00", "invested_amount": "0.00", "current_price": "50.00", "purchase_date": "2025-03-01"},
        ],
        "transactions": [
            {"symbol": "RELIANCE", "type": "BUY", "quantity": "100", "price": "100.00", "amount": "10000.00", "charges": "50.00", "transaction_date": "2025-01-01"},
            {"symbol": "RELIANCE", "type": "BONUS", "quantity": "100", "transaction_date": "2025-03-01"},
            {"symbol": "RELIANCE", "type": "SPLIT", "quantity": "200", "transaction_date": "2025-06-01"},
            {"symbol": "RELIANCE", "type": "SELL", "quantity": "160", "price": "40.00", "amount": "6400.00", "charges": "20.00", "transaction_date": "2025-09-01"},
            {"symbol": "RELIANCE", "type": "SELL", "quantity": "100", "price": "40.00", "amount": "4000.00", "charges": "10.00", "transaction_date": "2025-10-01"},
        ],
    })
    assert res["realized_pnl_incomplete"] is False
    assert res["realized_pnl"] == "320.00"
    assert res["total_invested"] == "0.00"
    assert res["unrealized_pnl"] == "7000.00"
    assert res["total_charges"] == "80.00"


def test_calculation_metadata_formula_version_and_market_timestamp_separation(engine):
    # When only valuation_date is passed, market_data_timestamp must stay None (never spoofed by valuation_date)
    exec_only_vd = engine.execute({
        "valuation_date": "2026-12-18",
        "holdings": [{"symbol": "TCS", "quantity": "10", "avg_price": "3500", "current_price": "4000", "purchase_date": "2025-01-01"}],
        "transactions": [{"symbol": "TCS", "type": "BUY", "quantity": "10", "price": "3500", "amount": "35000", "transaction_date": "2025-01-01"}],
    })
    meta1 = exec_only_vd["metadata"]
    assert meta1["version"] == "1.0.0"
    assert meta1["formula_version"] == "PORTFOLIO_FIFO_XIRR-2.1.0"
    assert meta1["formula_version"] != meta1["version"]
    assert meta1["valuation_date"] == "2026-12-18"
    assert meta1["market_data_timestamp"] is None

    # When actual market_data_timestamp is observed, both are preserved distinctly
    exec_with_md = engine.execute({
        "valuation_date": "2026-12-18",
        "market_data_timestamp": "2026-12-18T10:15:30Z",
        "holdings": [{"symbol": "TCS", "quantity": "10", "avg_price": "3500", "current_price": "4000", "purchase_date": "2025-01-01"}],
        "transactions": [{"symbol": "TCS", "type": "BUY", "quantity": "10", "price": "3500", "amount": "35000", "transaction_date": "2025-01-01"}],
    })
    meta2 = exec_with_md["metadata"]
    assert meta2["valuation_date"] == "2026-12-18"
    assert meta2["market_data_timestamp"] == "2026-12-18T10:15:30Z"
