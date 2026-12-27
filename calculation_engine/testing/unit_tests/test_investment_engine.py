"""
Unit Tests: Investment Engine
Tests invested capital, valuation, realized & unrealized P&L, dividends, return consistency, and allocation.
"""

import pytest
from calculation_engine.modules.investment_engine import InvestmentEngine


@pytest.fixture
def engine():
    return InvestmentEngine()


def test_investment_metrics_and_dividends(engine):
    holdings = [
        {"id": "h-1", "symbol": "INFY", "quantity": "100", "avg_price": "1400.00", "current_price": "1850.00", "asset_class": "equity"},
        {"id": "h-2", "symbol": "HDFC MF", "quantity": "500", "avg_price": "40.00", "current_price": "35.00", "asset_class": "mutual_fund"},
    ]

    transactions = [
        # Dividend received
        {"type": "DIVIDEND", "amount": "2500.00"},
        # Past realized trade (proceeds 30,000, profit 5,000 => implied cost basis 25,000)
        {"type": "SELL", "pnl": "5000.00", "amount": "30000.00"},
    ]

    res = engine.calculate({"holdings": holdings, "transactions": transactions})

    # Holding 1: invested 140,000, current 185,000 (gain 45,000)
    # Holding 2: invested 20,000, current 17,500 (loss 2,500)
    # Open invested = 160,000.00; realized cost basis = 25,000.00; total deployed = 185,000.00
    assert res["total_invested"] == "160000.00"
    assert res["realized_cost_basis"] == "25000.00"
    assert res["total_capital_deployed"] == "185000.00"
    assert res["total_current_value"] == "202500.00"
    assert res["total_unrealized_pnl"] == "42500.00"
    assert res["total_realized_pnl"] == "5000.00"
    assert res["total_dividends_interest"] == "2500.00"

    # Total return = 42,500 + 5,000 + 2,500 = 50,000.00
    assert res["total_absolute_return"] == "50000.00"
    # Consistent total return % across all deployed capital: (50,000 / 185,000) * 100 = 27.03%
    assert res["total_return_percent"] == 27.03
    assert res["is_profit"] is True

    # Separate component return metrics
    assert res["unrealized_return_percent"] == 26.56
    assert res["realized_return_percent"] == 20.0
    assert res["dividend_yield_percent"] == 1.56
    assert res["dividend_return_percent"] == 1.35

    breakdown = res["return_breakdown"]
    assert breakdown["total"]["amount"] == "50000.00"
    assert breakdown["total"]["return_percent"] == 27.03
    assert breakdown["total"]["is_profit"] is True
    assert breakdown["unrealized"]["return_percent"] == 26.56
    assert breakdown["realized"]["return_percent"] == 20.0
    assert breakdown["dividend"]["yield_percent"] == 1.56


def test_unrealized_only_gain_and_loss(engine):
    gain_res = engine.calculate({
        "holdings": [
            {"id": "h-1", "symbol": "TCS", "quantity": "10", "avg_price": "3000.00", "current_price": "3600.00"},
        ],
        "transactions": [],
    })
    assert gain_res["total_invested"] == "30000.00"
    assert gain_res["total_unrealized_pnl"] == "6000.00"
    assert gain_res["total_realized_pnl"] == "0.00"
    assert gain_res["total_dividends_interest"] == "0.00"
    assert gain_res["total_absolute_return"] == "6000.00"
    assert gain_res["total_return_percent"] == 20.0
    assert gain_res["unrealized_return_percent"] == 20.0
    assert gain_res["realized_return_percent"] == 0.0
    assert gain_res["dividend_yield_percent"] == 0.0
    assert gain_res["is_profit"] is True

    loss_res = engine.calculate({
        "holdings": [
            {"id": "h-2", "symbol": "WIPRO", "quantity": "100", "avg_price": "500.00", "current_price": "425.00"},
        ],
        "transactions": [],
    })
    assert loss_res["total_unrealized_pnl"] == "-7500.00"
    assert loss_res["total_absolute_return"] == "-7500.00"
    assert loss_res["total_return_percent"] == -15.0
    assert loss_res["unrealized_return_percent"] == -15.0
    assert loss_res["is_profit"] is False


def test_fully_exited_realized_only_gain_and_loss(engine):
    # Fully exited with zero-quantity holding and explicit buy/sell prices + brokerage
    exited_gain = engine.calculate({
        "holdings": [
            {"id": "h-1", "symbol": "RELIANCE", "quantity": "0", "avg_price": "2000.00", "current_price": "2500.00", "invested_amount": "20000.00"},
        ],
        "transactions": [
            {"type": "SELL", "quantity": "10", "price": "2500.00", "buy_price": "2000.00", "brokerage_charges": "100.00"},
        ],
    })
    assert exited_gain["total_invested"] == "0.00"
    assert exited_gain["realized_cost_basis"] == "20000.00"
    assert exited_gain["total_capital_deployed"] == "20000.00"
    assert exited_gain["total_unrealized_pnl"] == "0.00"
    assert exited_gain["total_realized_pnl"] == "4900.00"
    assert exited_gain["total_absolute_return"] == "4900.00"
    assert exited_gain["total_return_percent"] == 24.5
    assert exited_gain["realized_return_percent"] == 24.5
    assert exited_gain["unrealized_return_percent"] == 0.0
    assert exited_gain["is_profit"] is True

    # Fully exited at a realized loss (empty holdings) must report is_profit=False and negative %
    exited_loss = engine.calculate({
        "holdings": [],
        "transactions": [
            {"type": "SELL", "pnl": "-8000.00", "amount": "2000.00"},
        ],
    })
    assert exited_loss["total_invested"] == "0.00"
    assert exited_loss["realized_cost_basis"] == "10000.00"
    assert exited_loss["total_unrealized_pnl"] == "0.00"
    assert exited_loss["total_realized_pnl"] == "-8000.00"
    assert exited_loss["total_absolute_return"] == "-8000.00"
    assert exited_loss["total_return_percent"] == -80.0
    assert exited_loss["realized_return_percent"] == -80.0
    assert exited_loss["is_profit"] is False

    # Fully exited where SELL only provides pnl and BUY provides historical cost basis
    buy_sell_fallback = engine.calculate({
        "holdings": [],
        "transactions": [
            {"type": "BUY", "quantity": "10", "price": "1000.00"},
            {"type": "SELL", "pnl": "2000.00"},
        ],
    })
    assert buy_sell_fallback["realized_cost_basis"] == "10000.00"
    assert buy_sell_fallback["total_absolute_return"] == "2000.00"
    assert buy_sell_fallback["total_return_percent"] == 20.0
    assert buy_sell_fallback["realized_return_percent"] == 20.0
    assert buy_sell_fallback["is_profit"] is True


def test_dividend_and_interest_bearing_cases(engine):
    # Flat open holdings whose entire return comes from dividends/coupons/interest
    open_div = engine.calculate({
        "holdings": [
            {"id": "h-1", "symbol": "ITC", "quantity": "100", "avg_price": "400.00", "current_price": "400.00"},
            {"id": "h-2", "symbol": "SGB", "quantity": "10", "avg_price": "6000.00", "current_price": "6000.00", "asset_class": "bullion"},
        ],
        "transactions": [
            {"type": "DIVIDEND", "amount": "2500.00"},
            {"type": "COUPON_PAYOUT", "amount": "1500.00"},
            {"type": "INTEREST", "amount": "1000.00"},
        ],
    })
    assert open_div["total_invested"] == "100000.00"
    assert open_div["total_unrealized_pnl"] == "0.00"
    assert open_div["total_realized_pnl"] == "0.00"
    assert open_div["total_dividends_interest"] == "5000.00"
    assert open_div["total_absolute_return"] == "5000.00"
    assert open_div["total_return_percent"] == 5.0
    assert open_div["dividend_yield_percent"] == 5.0
    assert open_div["dividend_return_percent"] == 5.0
    assert open_div["unrealized_return_percent"] == 0.0
    assert open_div["is_profit"] is True

    # Fully exited position that also earned dividends before exit
    exited_with_div = engine.calculate({
        "holdings": [],
        "transactions": [
            {"type": "SELL", "quantity": "10", "price": "1000.00", "buy_price": "1000.00"},
            {"type": "DIVIDEND", "amount": "500.00"},
        ],
    })
    assert exited_with_div["realized_cost_basis"] == "10000.00"
    assert exited_with_div["total_realized_pnl"] == "0.00"
    assert exited_with_div["total_dividends_interest"] == "500.00"
    assert exited_with_div["total_absolute_return"] == "500.00"
    assert exited_with_div["dividend_yield_percent"] == 5.0
    assert exited_with_div["dividend_return_percent"] == 5.0
    assert exited_with_div["total_return_percent"] == 5.0
    assert exited_with_div["is_profit"] is True


def test_mixed_gain_loss_consistency_and_partial_exit(engine):
    # 1. Unrealized loss (-5,000) outweighed by realized gain (+8,000) + dividend (+2,000) => +5,000 net profit
    net_profit_mixed = engine.calculate({
        "holdings": [
            {"id": "h-1", "symbol": "HDFCBANK", "quantity": "100", "avg_price": "1000.00", "current_price": "950.00"},
        ],
        "transactions": [
            {"type": "SELL", "quantity": "20", "price": "1400.00", "buy_price": "1000.00"},
            {"type": "DIVIDEND", "amount": "2000.00"},
        ],
    })
    assert net_profit_mixed["total_invested"] == "100000.00"
    assert net_profit_mixed["realized_cost_basis"] == "20000.00"
    assert net_profit_mixed["total_capital_deployed"] == "120000.00"
    assert net_profit_mixed["total_unrealized_pnl"] == "-5000.00"
    assert net_profit_mixed["total_realized_pnl"] == "8000.00"
    assert net_profit_mixed["total_dividends_interest"] == "2000.00"
    assert net_profit_mixed["total_absolute_return"] == "5000.00"
    assert net_profit_mixed["total_return_percent"] == 4.17
    assert net_profit_mixed["unrealized_return_percent"] == -5.0
    assert net_profit_mixed["realized_return_percent"] == 40.0
    assert net_profit_mixed["dividend_yield_percent"] == 2.0
    assert net_profit_mixed["dividend_return_percent"] == 1.67
    assert net_profit_mixed["is_profit"] is True
    assert net_profit_mixed["return_breakdown"]["unrealized"]["is_profit"] is False
    assert net_profit_mixed["return_breakdown"]["realized"]["is_profit"] is True
    assert net_profit_mixed["return_breakdown"]["total"]["is_profit"] is True

    # 2. Unrealized gain (+5,000) outweighed by realized loss (-10,000) + dividend (+1,000) => -4,000 net loss
    net_loss_mixed = engine.calculate({
        "holdings": [
            {"id": "h-1", "symbol": "ICICIBANK", "quantity": "100", "avg_price": "1000.00", "current_price": "1050.00"},
        ],
        "transactions": [
            {"type": "SELL", "quantity": "25", "price": "600.00", "buy_price": "1000.00"},
            {"type": "DIVIDEND", "amount": "1000.00"},
        ],
    })
    assert net_loss_mixed["total_unrealized_pnl"] == "5000.00"
    assert net_loss_mixed["total_realized_pnl"] == "-10000.00"
    assert net_loss_mixed["total_dividends_interest"] == "1000.00"
    assert net_loss_mixed["total_absolute_return"] == "-4000.00"
    assert net_loss_mixed["total_return_percent"] == -3.2
    assert net_loss_mixed["unrealized_return_percent"] == 5.0
    assert net_loss_mixed["realized_return_percent"] == -40.0
    assert net_loss_mixed["dividend_yield_percent"] == 1.0
    assert net_loss_mixed["dividend_return_percent"] == 0.8
    assert net_loss_mixed["is_profit"] is False
    assert net_loss_mixed["return_breakdown"]["unrealized"]["is_profit"] is True
    assert net_loss_mixed["return_breakdown"]["realized"]["is_profit"] is False
    assert net_loss_mixed["return_breakdown"]["total"]["is_profit"] is False

    # 3. Partial exit: bought 100 @ 100, sold 90 @ 120, holding 10 @ 120 -> exact 20% overall return
    partial_exit = engine.calculate({
        "holdings": [
            {"id": "h-1", "symbol": "TATASTEEL", "quantity": "10", "avg_price": "100.00", "current_price": "120.00"},
        ],
        "transactions": [
            {"type": "SELL", "quantity": "90", "price": "120.00", "buy_price": "100.00"},
        ],
    })
    assert partial_exit["total_invested"] == "1000.00"
    assert partial_exit["realized_cost_basis"] == "9000.00"
    assert partial_exit["total_capital_deployed"] == "10000.00"
    assert partial_exit["total_unrealized_pnl"] == "200.00"
    assert partial_exit["total_realized_pnl"] == "1800.00"
    assert partial_exit["total_absolute_return"] == "2000.00"
    assert partial_exit["total_return_percent"] == 20.0
    assert partial_exit["unrealized_return_percent"] == 20.0
    assert partial_exit["realized_return_percent"] == 20.0
    assert partial_exit["is_profit"] is True


def test_fifo_matching_for_out_of_order_buy_sell_without_buy_price_or_pnl(engine):
    # Separate BUY and SELL ledger rows without buy_price or precomputed pnl, delivered out of chronological order
    res = engine.calculate({
        "holdings": [
            {"id": "h-infy", "symbol": "INFY", "quantity": "5", "avg_price": "1200.00", "current_price": "1500.00"},
        ],
        "transactions": [
            {"symbol": "INFY", "type": "SELL", "quantity": "15", "price": "1500.00", "amount": "22500.00", "charges": "50.00", "transaction_date": "2025-06-15"},
            {"symbol": "INFY", "type": "BUY", "quantity": "10", "price": "1000.00", "amount": "10000.00", "charges": "20.00", "transaction_date": "2025-01-10"},
            {"symbol": "INFY", "type": "BUY", "quantity": "10", "price": "1200.00", "amount": "12000.00", "charges": "20.00", "transaction_date": "2025-03-10"},
        ],
    })
    # FIFO consumes 10 @ 1002.00 (=10020) + 5 @ 1202.00 (=6010) => cost 16030; proceeds 22500 - 50 sell charges - 16030 = 6420.00
    assert res["realized_cost_basis"] == "16030.00"
    assert res["total_realized_pnl"] == "6420.00"
    assert res["total_unrealized_pnl"] == "1500.00"
    assert res["total_absolute_return"] == "7920.00"


def test_explicit_zero_pnl_on_sell_is_preserved_not_recomputed(engine):
    res = engine.calculate({
        "holdings": [],
        "transactions": [
            {"symbol": "ABC", "type": "SELL", "quantity": "10", "price": "150.00", "buy_price": "100.00", "pnl": "0.00"},
        ],
    })
    assert res["total_realized_pnl"] == "0.00"
    assert res["realized_cost_basis"] == "1000.00"


def test_bonus_and_split_adjust_fifo_cost_basis(engine):
    res = engine.calculate({
        "holdings": [],
        "transactions": [
            {"symbol": "WIPRO", "type": "BUY", "quantity": "10", "price": "400.00", "amount": "4000.00", "transaction_date": "2025-01-01"},
            {"symbol": "WIPRO", "type": "SPLIT", "split_ratio": "2", "transaction_date": "2025-03-01"},
            {"symbol": "WIPRO", "type": "SELL", "quantity": "10", "price": "250.00", "amount": "2500.00", "transaction_date": "2025-06-01"},
        ],
    })
    # After 2:1 split, 20 shares @ 200. Selling 10 @ 250 -> cost 2000, realized PnL = +500.00
    assert res["realized_cost_basis"] == "2000.00"
    assert res["total_realized_pnl"] == "500.00"
    assert res["calculation_status"] == "VALID"
    assert res["total_return_percent_defined"] == 25.0


def test_zero_investment_exposes_zero_denominator_status(engine):
    res = engine.calculate({"holdings": [], "transactions": []})
    assert res["calculation_status"] == "ZERO_DENOMINATOR"
    assert res["metric_statuses"]["total_return"] == "ZERO_DENOMINATOR"
    assert res["total_return_percent_defined"] is None
    assert res["profit_factor_defined"] is None


def test_missing_market_price_flags_stale_market_data_explicitly(engine):
    res = engine.calculate({
        "holdings": [
            {"id": "h-unpriced", "symbol": "UNPRICED", "quantity": "10", "avg_price": "500.00", "current_price": "0"},
        ],
        "transactions": [],
    })
    assert res["calculation_status"] == "STALE_MARKET_DATA"
    assert res["valuation_metadata"]["pricing_fidelity"] == "PARTIAL_FALLBACK"
    assert res["valuation_metadata"]["unpriced_holdings_count"] == 1
    assert res["total_invested"] == "5000.00"
    assert res["total_current_value"] == "5000.00"
