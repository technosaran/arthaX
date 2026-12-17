"""
Regression Tests: Investment Cost-Basis Integrity (Section 2 Audit Remediation)
Tests missing FIFO purchase lots, unmatched sell tracking, REVIEW_REQUIRED status,
corporate actions (split/reverse-split/bonus/redemption/dividends), fractional lot
precision, return denominator edge cases, and fully exited holdings.
"""

from decimal import Decimal
import pytest

from calculation_engine.core.exceptions import InvalidFinancialDataError
from calculation_engine.modules.investment_engine import InvestmentEngine


@pytest.fixture
def engine():
    return InvestmentEngine()


def test_missing_fifo_lots_never_invent_proceeds_as_cost_basis(engine):
    res = engine.calculate({
        "holdings": [],
        "transactions": [
            {
                "symbol": "WIPRO",
                "type": "SELL",
                "quantity": "100",
                "price": "500.00",
                "amount": "50000.00",
                "transaction_date": "2025-06-01",
            }
        ],
    })

    # Must NEVER set realized_cost_basis = proceeds (50000.00) or assert zero-gain completeness
    assert res["realized_cost_basis"] == "0.00"
    assert res["total_capital_deployed"] == "0.00"
    assert res["total_realized_pnl"] == "0.00"
    assert res["total_absolute_return"] == "0.00"
    assert res["realized_return_percent"] == 0.0
    assert res["total_return_percent"] == 0.0
    assert res["is_profit"] is False

    assert res["status"] == "REVIEW_REQUIRED"
    assert res["cost_basis_status"] == "REVIEW_REQUIRED"
    assert res["review_required"] is True
    assert res["realized_pnl_incomplete"] is True
    assert res["authoritative_realized_gains"] is False
    assert "MISSING_FIFO_PURCHASE_LOTS" in res["review_reasons"]

    assert res["unmatched_sell_quantity"] == "100.0000"
    assert res["unmatched_sell_proceeds"] == "50000.00"
    assert len(res["unmatched_sell_lots"]) == 1
    lot = res["unmatched_sell_lots"][0]
    assert lot["symbol"] == "WIPRO"
    assert lot["sold_quantity"] == "100.0000"
    assert lot["matched_quantity"] == "0.0000"
    assert lot["unmatched_quantity"] == "100.0000"
    assert lot["unmatched_proceeds"] == "50000.00"
    assert lot["status"] == "REVIEW_REQUIRED"

    assert len(res["holdings"]) == 1
    h = res["holdings"][0]
    assert h["symbol"] == "WIPRO"
    assert h["status"] == "REVIEW_REQUIRED"
    assert h["review_required"] is True
    assert h["unmatched_sell_quantity"] == "100.0000"
    assert h["unmatched_sell_proceeds"] == "50000.00"
    assert h["is_profit"] is False
    assert res["return_breakdown"]["realized"]["status"] == "REVIEW_REQUIRED"
    assert res["return_breakdown"]["realized"]["is_profit"] is False
    assert res["return_breakdown"]["total"]["status"] == "REVIEW_REQUIRED"


def test_partial_fifo_match_tracks_unmatched_quantity_and_prorates_charges(engine):
    # Buy 40 @ 100 (+20 charges = 4020 cost), Sell 100 @ 150 (= 15000, charges=100)
    # Only 40% matched: matched proceeds=6000, matched charges=40, realized_pnl=1940.00; 60 unmatched!
    res = engine.calculate({
        "holdings": [],
        "transactions": [
            {"symbol": "INFY", "type": "BUY", "quantity": "40", "price": "100.00", "amount": "4000.00", "charges": "20.00", "transaction_date": "2025-01-01"},
            {"symbol": "INFY", "type": "SELL", "quantity": "100", "price": "150.00", "amount": "15000.00", "charges": "100.00", "transaction_date": "2025-06-01"},
        ],
    })

    assert res["realized_cost_basis"] == "4020.00"
    assert res["total_realized_pnl"] == "1940.00"
    assert res["unmatched_sell_quantity"] == "60.0000"
    assert res["unmatched_sell_proceeds"] == "9000.00"
    assert res["status"] == "REVIEW_REQUIRED"
    assert res["review_required"] is True
    assert res["realized_pnl_incomplete"] is True
    assert res["authoritative_realized_gains"] is False
    assert res["is_profit"] is False
    assert "UNMATCHED_SELL_INSUFFICIENT_FIFO_INVENTORY" in res["review_reasons"]

    h = res["holdings"][0]
    assert h["symbol"] == "INFY"
    assert h["realized_cost_basis"] == "4020.00"
    assert h["realized_pnl"] == "1940.00"
    assert h["unmatched_sell_quantity"] == "60.0000"
    assert h["unmatched_sell_proceeds"] == "9000.00"
    assert h["status"] == "REVIEW_REQUIRED"
    assert h["is_profit"] is False
    assert res["portfolio_health"]["review_required_holdings_count"] == 1
    assert res["portfolio_health"]["profitable_holdings_count"] == 0


def test_chronological_sell_before_buy_is_not_matched_retroactively(engine):
    res = engine.calculate({
        "holdings": [
            {"id": "h-tcs", "symbol": "TCS", "quantity": "10", "avg_price": "1000.00", "current_price": "1200.00"},
        ],
        "transactions": [
            {"symbol": "TCS", "type": "SELL", "quantity": "10", "price": "1500.00", "amount": "15000.00", "transaction_date": "2025-01-10"},
            {"symbol": "TCS", "type": "BUY", "quantity": "10", "price": "1000.00", "amount": "10000.00", "transaction_date": "2025-06-15"},
        ],
    })

    assert res["status"] == "REVIEW_REQUIRED"
    assert res["unmatched_sell_quantity"] == "10.0000"
    assert res["realized_cost_basis"] == "0.00"
    assert res["total_realized_pnl"] == "0.00"
    h = res["holdings"][0]
    assert h["remaining_fifo_quantity"] == "10.0000"
    assert h["remaining_fifo_cost_basis"] == "10000.00"
    assert h["status"] == "REVIEW_REQUIRED"


def test_uncosted_non_bonus_buy_preserves_fifo_order_and_flags_review(engine):
    # Lot 1 has missing buy price/amount (NOT bonus); Lot 2 has valid price=200.
    # Selling 15 must consume uncosted Lot 1 (10 units -> unmatched) + 5 from Lot 2 (cost 1000, gain 500).
    res = engine.calculate({
        "holdings": [],
        "transactions": [
            {"symbol": "ABC", "type": "BUY", "quantity": "10", "price": "0", "amount": "0", "transaction_date": "2025-01-01"},
            {"symbol": "ABC", "type": "BUY", "quantity": "10", "price": "200.00", "amount": "2000.00", "transaction_date": "2025-02-01"},
            {"symbol": "ABC", "type": "SELL", "quantity": "15", "price": "300.00", "amount": "4500.00", "transaction_date": "2025-06-01"},
        ],
    })

    assert res["status"] == "REVIEW_REQUIRED"
    assert "MISSING_BUY_COST_BASIS" in res["review_reasons"]
    assert res["unmatched_sell_quantity"] == "10.0000"
    assert res["unmatched_sell_proceeds"] == "3000.00"
    assert res["realized_cost_basis"] == "1000.00"
    assert res["total_realized_pnl"] == "500.00"
    assert res["is_profit"] is False


def test_mixed_complete_and_review_required_holdings_isolation(engine):
    res = engine.calculate({
        "holdings": [
            {"id": "h-1", "symbol": "TCS", "quantity": "10", "avg_price": "3000.00", "current_price": "3500.00"},
        ],
        "transactions": [
            {"symbol": "ZOMATO", "type": "SELL", "quantity": "25", "price": "200.00", "amount": "5000.00", "transaction_date": "2025-05-01"},
        ],
    })

    assert res["status"] == "REVIEW_REQUIRED"
    assert res["unmatched_sell_quantity"] == "25.0000"
    assert res["unmatched_sell_proceeds"] == "5000.00"
    assert res["total_unrealized_pnl"] == "5000.00"
    assert res["total_realized_pnl"] == "0.00"
    assert res["realized_cost_basis"] == "0.00"
    assert res["is_profit"] is False
    assert res["return_breakdown"]["unrealized"]["is_profit"] is True
    assert res["return_breakdown"]["realized"]["is_profit"] is False

    by_sym = {h["symbol"]: h for h in res["holdings"]}
    assert by_sym["TCS"]["status"] == "COMPLETE"
    assert by_sym["TCS"]["is_profit"] is True
    assert by_sym["TCS"]["unmatched_sell_quantity"] == "0.0000"

    assert by_sym["ZOMATO"]["status"] == "REVIEW_REQUIRED"
    assert by_sym["ZOMATO"]["is_profit"] is False
    assert by_sym["ZOMATO"]["unmatched_sell_quantity"] == "25.0000"
    assert res["portfolio_health"]["profitable_holdings_count"] == 1
    assert res["portfolio_health"]["review_required_holdings_count"] == 1


def test_split_reverse_split_fractional_split_and_bonus_ratio_precision(engine):
    # 1. 3:1 split across repeating decimal 1000/3 preserves total cost basis exactly to the paise
    split_3_1 = engine.calculate({
        "holdings": [],
        "transactions": [
            {"symbol": "BAJFIN", "type": "BUY", "quantity": "10", "price": "100.00", "amount": "1000.00", "transaction_date": "2025-01-01"},
            # Duplicate same-date split must be deduplicated cleanly
            {"symbol": "BAJFIN", "type": "SPLIT", "split_ratio": "3", "transaction_date": "2025-03-01"},
            {"symbol": "BAJFIN", "type": "SPLIT", "split_ratio": "3", "transaction_date": "2025-03-01"},
            {"symbol": "BAJFIN", "type": "SELL", "quantity": "10", "price": "120.00", "amount": "1200.00", "transaction_date": "2025-05-01"},
            {"symbol": "BAJFIN", "type": "SELL", "quantity": "20", "price": "130.00", "amount": "2600.00", "transaction_date": "2025-07-01"},
        ],
    })
    assert split_3_1["status"] == "COMPLETE"
    assert split_3_1["realized_cost_basis"] == "1000.00"
    assert split_3_1["total_realized_pnl"] == "2800.00"
    assert split_3_1["unmatched_sell_quantity"] == "0.0000"

    # 2. Reverse split 1:5 (ratio=0.2): 100 @ 10 -> 20 @ 50; sell 10 @ 60 -> cost 500, gain 100
    rev_split = engine.calculate({
        "holdings": [],
        "transactions": [
            {"symbol": "REV", "type": "BUY", "quantity": "100", "price": "10.00", "amount": "1000.00", "transaction_date": "2025-01-01"},
            {"symbol": "REV", "type": "SPLIT", "split_ratio": "0.2", "transaction_date": "2025-02-01"},
            {"symbol": "REV", "type": "SELL", "quantity": "10", "price": "60.00", "amount": "600.00", "transaction_date": "2025-03-01"},
        ],
    })
    assert rev_split["status"] == "COMPLETE"
    assert rev_split["realized_cost_basis"] == "500.00"
    assert rev_split["total_realized_pnl"] == "100.00"
    assert rev_split["holdings"][0]["remaining_fifo_quantity"] == "10.0000"
    assert rev_split["holdings"][0]["remaining_fifo_cost_basis"] == "500.00"

    # 3. Fractional 3:2 split (ratio=1.5): 5 @ 150 (750) -> 7.5 @ 100; sell 3.75 @ 120 -> cost 375, gain 75
    frac_split = engine.calculate({
        "holdings": [],
        "transactions": [
            {"symbol": "FRAC", "type": "BUY", "quantity": "5", "price": "150.00", "amount": "750.00", "transaction_date": "2025-01-01"},
            {"symbol": "FRAC", "type": "SPLIT", "split_ratio": "1.5", "transaction_date": "2025-02-01"},
            {"symbol": "FRAC", "type": "SELL", "quantity": "3.75", "price": "120.00", "amount": "450.00", "transaction_date": "2025-04-01"},
        ],
    })
    assert frac_split["status"] == "COMPLETE"
    assert frac_split["realized_cost_basis"] == "375.00"
    assert frac_split["total_realized_pnl"] == "75.00"
    assert frac_split["holdings"][0]["remaining_fifo_quantity"] == "3.7500"

    # 4. Bonus via bonus_ratio (1:2 = 0.5): 10 @ 100 + 5 bonus @ 0; sell 12 @ 100 -> consumes 10 @ 100 + 2 @ 0 -> cost 1000, gain 200
    bonus_res = engine.calculate({
        "holdings": [],
        "transactions": [
            {"symbol": "BON", "type": "BUY", "quantity": "10", "price": "100.00", "amount": "1000.00", "transaction_date": "2025-01-01"},
            {"symbol": "BON", "type": "BONUS", "bonus_ratio": "0.5", "transaction_date": "2025-03-01"},
            {"symbol": "BON", "type": "SELL", "quantity": "12", "price": "100.00", "amount": "1200.00", "transaction_date": "2025-06-01"},
        ],
    })
    assert bonus_res["status"] == "COMPLETE"
    assert bonus_res["realized_cost_basis"] == "1000.00"
    assert bonus_res["total_realized_pnl"] == "200.00"
    assert bonus_res["holdings"][0]["remaining_fifo_quantity"] == "3.0000"
    assert bonus_res["holdings"][0]["remaining_fifo_cost_basis"] == "0.00"


def test_mutual_fund_redemption_swp_and_dividends_preserve_cost_basis(engine):
    # SIP purchases + partial REDEEM + final SWP + DIVIDEND (with TDS taxes)
    # Lot 1: 30.1234 units, cost = 1000.00 + 0.05 = 1000.05
    # Lot 2: 25.5000 units, cost = 1020.00 + 0.05 = 1020.05
    # Total invested in buys = 2020.10
    # Dividend: 300.00 - 30.00 TDS = 270.00 (must NOT reduce capital cost basis!)
    # Partial REDEEM: 35.1234 units -> proceeds 1756.17 - 15.00 exit_load
    # Final SWP: 20.5000 units -> proceeds 1127.50 - 0.00 charges
    res = engine.calculate({
        "holdings": [],
        "transactions": [
            {"isin": "INF879O01027", "scheme_name": "PPFAS Flexi Cap", "type": "SIP", "units": "30.1234", "amount": "1000.00", "charges": "0.05", "transaction_date": "2025-01-05"},
            {"isin": "INF879O01027", "type": "SIP", "units": "25.5000", "amount": "1020.00", "charges": "0.05", "transaction_date": "2025-02-05"},
            {"isin": "INF879O01027", "type": "DIVIDEND", "amount": "300.00", "taxes": "30.00", "transaction_date": "2025-04-01"},
            {"isin": "INF879O01027", "type": "REDEEM", "units": "35.1234", "amount": "1756.17", "exit_load": "15.00", "transaction_date": "2025-06-01"},
            {"isin": "INF879O01027", "type": "SWP", "units": "20.5000", "amount": "1127.50", "transaction_date": "2025-08-01"},
        ],
    })

    assert res["status"] == "COMPLETE"
    assert res["unmatched_sell_quantity"] == "0.0000"
    assert res["realized_cost_basis"] == "2020.10"
    # Net proceeds = (1756.17 - 15.00) + 1127.50 = 2868.67; realized PnL = 2868.67 - 2020.10 = 848.57
    assert res["total_realized_pnl"] == "848.57"
    assert res["total_dividends_interest"] == "270.00"
    assert res["total_absolute_return"] == "1118.57"
    assert res["is_profit"] is True

    h = res["holdings"][0]
    assert h["symbol"] == "PPFAS Flexi Cap"
    assert h["is_fully_exited"] is True
    assert h["quantity"] == "0.0000"
    assert h["current_value"] == "0.00"
    assert h["realized_cost_basis"] == "2020.10"
    assert h["realized_pnl"] == "848.57"
    assert h["dividends_interest"] == "270.00"
    assert h["total_return"] == "1118.57"
    assert h["remaining_fifo_quantity"] == "0.0000"
    assert h["remaining_fifo_cost_basis"] == "0.00"


def test_fully_exited_holdings_preserve_realized_metrics_status_and_health(engine):
    # Holding 1 (in holdings with quantity=0): realized loss -8000, dividend +500 -> net -7500 (is_profit=False!)
    # Holding 2 (omitted from holdings, transactions only): realized gain +4000 -> net +4000 (is_profit=True!)
    res = engine.calculate({
        "holdings": [
            {"id": "h-loss", "symbol": "PAYTM", "quantity": "0", "avg_price": "1000.00", "current_price": "200.00", "invested_amount": "10000.00"},
        ],
        "transactions": [
            {"holding_id": "h-loss", "type": "BUY", "quantity": "10", "price": "1000.00", "amount": "10000.00", "transaction_date": "2024-01-01"},
            {"holding_id": "h-loss", "type": "SELL", "quantity": "10", "price": "200.00", "amount": "2000.00", "transaction_date": "2024-09-01"},
            {"holding_id": "h-loss", "type": "DIVIDEND", "amount": "500.00", "transaction_date": "2024-06-01"},
            {"symbol": "TCS", "isin": "INE467B01029", "type": "BUY", "quantity": "10", "price": "3000.00", "amount": "30000.00", "transaction_date": "2024-02-01"},
            {"isin": "INE467B01029", "type": "SELL", "quantity": "10", "price": "3400.00", "amount": "34000.00", "transaction_date": "2024-11-01"},
        ],
    })

    assert res["status"] == "COMPLETE"
    assert res["total_invested"] == "0.00"
    assert res["total_current_value"] == "0.00"
    assert res["total_unrealized_pnl"] == "0.00"
    assert res["unrealized_return_percent"] == 0.0
    assert res["realized_cost_basis"] == "40000.00"
    assert res["total_realized_pnl"] == "-4000.00"
    assert res["total_dividends_interest"] == "500.00"
    assert res["total_absolute_return"] == "-3500.00"
    assert res["total_return_percent"] == -8.75
    assert res["is_profit"] is False

    by_sym = {h["symbol"]: h for h in res["holdings"]}
    paytm = by_sym["PAYTM"]
    assert paytm["is_fully_exited"] is True
    assert paytm["position_status"] == "EXITED"
    assert paytm["quantity"] == "0.0000"
    assert paytm["invested_amount"] == "0.00"
    assert paytm["current_value"] == "0.00"
    assert paytm["realized_pnl"] == "-8000.00"
    assert paytm["dividends_interest"] == "500.00"
    assert paytm["total_return"] == "-7500.00"
    assert paytm["total_return_percent"] == -75.0
    assert paytm["return_percent"] == -75.0
    assert paytm["is_profit"] is False
    assert paytm["status"] == "COMPLETE"

    tcs = by_sym["TCS"]
    assert tcs["is_fully_exited"] is True
    assert tcs["realized_pnl"] == "4000.00"
    assert tcs["total_return"] == "4000.00"
    assert tcs["total_return_percent"] == 13.33
    assert tcs["is_profit"] is True

    health = res["portfolio_health"]
    assert health["exited_holdings_count"] == 2
    assert health["profitable_holdings_count"] == 1
    assert health["loss_making_holdings_count"] == 1
    assert health["win_rate_percent"] == 50.0
    assert health["profit_factor"] == 0.53  # 4000 / 7500 = 0.5333 -> 0.53


def test_zero_capital_bonus_sale_empty_portfolio_missing_proceeds_and_bad_dates(engine):
    # 1. Pure bonus shares sold: zero capital deployed -> zero division guarded cleanly (no NaN)
    bonus_only = engine.calculate({
        "holdings": [],
        "transactions": [
            {"symbol": "ITC", "type": "BONUS", "quantity": "10", "transaction_date": "2025-01-01"},
            {"symbol": "ITC", "type": "SELL", "quantity": "10", "price": "450.00", "amount": "4500.00", "transaction_date": "2025-06-01"},
        ],
    })
    assert bonus_only["status"] == "COMPLETE"
    assert bonus_only["realized_cost_basis"] == "0.00"
    assert bonus_only["total_realized_pnl"] == "4500.00"
    assert bonus_only["realized_return_percent"] == 0.0
    assert bonus_only["total_return_percent"] == 0.0
    assert bonus_only["is_profit"] is True

    # 2. Empty portfolio: safe zeros, is_profit=False
    empty = engine.calculate({"holdings": [], "transactions": []})
    assert empty["status"] == "COMPLETE"
    assert empty["total_return_percent"] == 0.0
    assert empty["is_profit"] is False

    # 3. SELL with missing proceeds/price must NOT invent -100% loss
    missing_proceeds = engine.calculate({
        "holdings": [],
        "transactions": [
            {"symbol": "SBIN", "type": "BUY", "quantity": "10", "price": "500.00", "amount": "5000.00", "transaction_date": "2025-01-01"},
            {"symbol": "SBIN", "type": "SELL", "quantity": "10", "price": "0", "amount": "0", "transaction_date": "2025-06-01"},
        ],
    })
    assert missing_proceeds["status"] == "REVIEW_REQUIRED"
    assert "MISSING_SELL_PROCEEDS" in missing_proceeds["review_reasons"]
    assert missing_proceeds["total_realized_pnl"] == "0.00"
    assert missing_proceeds["is_profit"] is False

    # 4. Invalid transaction date + split without FIFO lots trigger REVIEW_REQUIRED
    invalid_meta = engine.calculate({
        "holdings": [],
        "transactions": [
            {"symbol": "HDFC", "type": "SPLIT", "split_ratio": "2", "transaction_date": "2025-99-99"},
        ],
    })
    assert invalid_meta["status"] == "REVIEW_REQUIRED"
    assert "INVALID_TRANSACTION_DATE" in invalid_meta["review_reasons"]
    assert "SPLIT_WITHOUT_FIFO_LOTS" in invalid_meta["review_reasons"]

    # 5. Non-finite monetary values still raise InvalidFinancialDataError via core.precision
    with pytest.raises(InvalidFinancialDataError):
        engine.calculate({
            "holdings": [{"symbol": "BAD", "quantity": "NaN", "avg_price": "100"}],
            "transactions": [],
        })


def test_cross_key_unification_across_holdings_splits_sells_and_dividends(engine):
    # Holding uses id+symbol, BUY uses holding_id, SPLIT uses ISIN, SELL uses symbol, DIVIDEND uses ISIN
    res = engine.calculate({
        "holdings": [
            {"id": "h-infy", "symbol": "INFY", "isin": "INE009A01021", "quantity": "10", "avg_price": "500.00", "current_price": "700.00"},
        ],
        "transactions": [
            {"holding_id": "h-infy", "type": "BUY", "quantity": "10", "price": "1000.00", "amount": "10000.00", "transaction_date": "2025-01-01"},
            {"isin": "INE009A01021", "type": "SPLIT", "quantity": "10", "transaction_date": "2025-03-01"},
            {"symbol": "INFY", "type": "SELL", "quantity": "10", "price": "650.00", "amount": "6500.00", "transaction_date": "2025-06-01"},
            {"isin": "INE009A01021", "type": "DIVIDEND", "amount": "200.00", "transaction_date": "2025-08-01"},
        ],
    })

    assert res["status"] == "COMPLETE"
    assert res["unmatched_sell_quantity"] == "0.0000"
    # Remaining open: 10 @ 500 -> curr 700 (+2000 unrealized)
    # Realized: 10 sold @ 650 vs 500 split-adjusted cost (+1500 realized, cost basis 5000)
    # Dividend: +200 -> total return = 3700 on 10000 deployed = 37.0%
    h = res["holdings"][0]
    assert h["id"] == "h-infy"
    assert h["symbol"] == "INFY"
    assert h["unrealized_pnl"] == "2000.00"
    assert h["realized_cost_basis"] == "5000.00"
    assert h["realized_pnl"] == "1500.00"
    assert h["dividends_interest"] == "200.00"
    assert h["total_capital_deployed"] == "10000.00"
    assert h["total_return"] == "3700.00"
    assert h["total_return_percent"] == 37.0
    assert h["remaining_fifo_quantity"] == "10.0000"
    assert h["remaining_fifo_cost_basis"] == "5000.00"
