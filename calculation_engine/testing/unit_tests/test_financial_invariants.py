"""
Financial Logic Regression & Property-Based Invariant Test Suite (Hypothesis)
Verifies mathematical invariants across statement validation, net worth conservation,
reconciliation flows, refunds/reversals, tax rules, timestamped FX rates, and incomplete cost basis.
"""

from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
import pytest
from hypothesis import HealthCheck, given, settings, strategies as st

from calculation_engine.bank_ingestion.models import ParsedTransactionItem, StatementMetadata
from calculation_engine.bank_ingestion.statement_validator import validate_statement_math
from calculation_engine.modules.expense_engine import ExpenseEngine
from calculation_engine.modules.networth_engine import NetWorthEngine
from calculation_engine.modules.reconciliation_engine import ReconciliationEngine
from calculation_engine.modules.tax_engine import TaxEngine


# Use exact integer-paise mapping rather than rejection-sampled st.decimals(places=2)
# so Hypothesis never triggers HealthCheck.too_slow under CI / Windows CPU contention.
_money_amt = st.integers(min_value=1, max_value=100_000_000).map(
    lambda paise: Decimal(paise) / Decimal("100")
)
_balance = st.integers(min_value=-50_000_000, max_value=500_000_000).map(
    lambda paise: Decimal(paise) / Decimal("100")
)


@given(
    opening=_balance,
    entries=st.lists(
        st.tuples(st.sampled_from(["CREDIT", "DEBIT"]), _money_amt),
        min_size=1,
        max_size=20,
    ),
)
@settings(max_examples=50, suppress_health_check=[HealthCheck.too_slow], deadline=None)
def test_invariant_statement_opening_plus_credits_minus_debits_equals_closing(opening, entries):
    txs = []
    credits = Decimal("0.00")
    debits = Decimal("0.00")
    running = opening
    for idx, (direction, amt) in enumerate(entries):
        if direction == "CREDIT":
            credits += amt
            running += amt
        else:
            debits += amt
            running -= amt
        txs.append(
            ParsedTransactionItem(
                transaction_date=date(2026, 11, min(28, idx + 1)),
                amount=amt,
                direction=direction,
                original_narration=f"TX {idx} {direction}",
                normalized_narration=f"TX {idx} {direction}",
                balance_after_transaction=running,
                raw_row_index=idx + 1,
            )
        )

    meta = StatementMetadata(
        bank_name="SBI",
        statement_period_start=date(2026, 11, 1),
        statement_period_end=date(2026, 11, 30),
        opening_balance=opening,
        closing_balance=running,
    )
    res = validate_statement_math(meta, txs)
    assert res.is_valid is True
    assert res.discrepancy_amount == Decimal("0.00")
    assert res.calculated_closing_balance == opening + credits - debits


@given(
    savings_bal=_money_amt,
    checking_bal=_money_amt,
    card_debt=_money_amt,
    transfer_amt=_money_amt,
)
@settings(max_examples=50)
def test_invariant_internal_transfers_preserve_consolidated_net_worth(
    savings_bal, checking_bal, card_debt, transfer_amt
):
    nw = NetWorthEngine()

    before = nw.calculate(
        {
            "accounts": [
                {"id": "a1", "name": "Savings", "type": "Savings Account", "classification": "asset", "balance": str(savings_bal)},
                {"id": "a2", "name": "Checking", "type": "Current Account", "classification": "asset", "balance": str(checking_bal)},
                {"id": "l1", "name": "Card", "type": "Credit Card", "classification": "liability", "balance": str(card_debt)},
            ]
        }
    )

    # Asset-to-asset transfer (Savings -> Checking): savings may go into overdraft cleanly
    after_asset_transfer = nw.calculate(
        {
            "accounts": [
                {"id": "a1", "name": "Savings", "type": "Savings Account", "classification": "asset", "balance": str(savings_bal - transfer_amt)},
                {"id": "a2", "name": "Checking", "type": "Current Account", "classification": "asset", "balance": str(checking_bal + transfer_amt)},
                {"id": "l1", "name": "Card", "type": "Credit Card", "classification": "liability", "balance": str(card_debt)},
            ]
        }
    )
    assert Decimal(after_asset_transfer["net_worth"]) == Decimal(before["net_worth"])

    # Asset-to-liability repayment capped at card_debt preserves consolidated net worth identically
    pay_amt = min(card_debt, transfer_amt)
    after_card_repay = nw.calculate(
        {
            "accounts": [
                {"id": "a1", "name": "Savings", "type": "Savings Account", "classification": "asset", "balance": str(savings_bal - pay_amt)},
                {"id": "a2", "name": "Checking", "type": "Current Account", "classification": "asset", "balance": str(checking_bal)},
                {"id": "l1", "name": "Card", "type": "Credit Card", "classification": "liability", "balance": str(card_debt - pay_amt)},
            ]
        }
    )
    assert Decimal(after_card_repay["net_worth"]) == Decimal(before["net_worth"])


@given(
    open_asset=st.decimals(min_value=Decimal("2000000.00"), max_value=Decimal("5000000.00"), places=2, allow_nan=False, allow_infinity=False),
    income_amt=_money_amt,
    expense_amt=_money_amt,
    open_card=_money_amt,
    card_expense=_money_amt,
)
@settings(max_examples=40)
def test_invariant_income_and_expenses_affect_asset_and_liability_balances_accurately(
    open_asset, income_amt, expense_amt, open_card, card_expense
):
    rec = ReconciliationEngine()
    expected_asset_close = open_asset + income_amt - expense_amt
    expected_card_close = open_card + card_expense

    audit = rec.calculate(
        {
            "accounts": [
                {"id": "bank-1", "name": "HDFC Savings", "classification": "asset", "opening_balance": str(open_asset), "balance": str(expected_asset_close)},
                {"id": "card-1", "name": "Axis Card", "classification": "liability", "opening_balance": str(open_card), "balance": str(expected_card_close)},
            ],
            "income": [
                {"id": "inc-1", "amount": str(income_amt), "category": "Salary", "account_id": "bank-1", "transaction_type": "income"}
            ],
            "expenses": [
                {"id": "exp-1", "amount": str(expense_amt), "category": "Food", "account_id": "bank-1", "transaction_type": "expense"},
                {"id": "exp-2", "amount": str(card_expense), "category": "Shopping", "account_id": "card-1", "transaction_type": "expense"},
            ],
            "transfers": [],
        }
    )
    assert audit["reconciliation_status"] == "PASS"
    assert audit["discrepancies_count"] == 0


@given(
    purchase_amt=st.decimals(min_value=Decimal("100.00"), max_value=Decimal("50000.00"), places=2, allow_nan=False, allow_infinity=False),
    refund_amt=st.decimals(min_value=Decimal("1.00"), max_value=Decimal("100.00"), places=2, allow_nan=False, allow_infinity=False),
)
@settings(max_examples=30)
def test_invariant_refunds_and_reversals_reduce_net_expense(purchase_amt, refund_amt):
    eng = ExpenseEngine()
    res = eng.calculate(
        {
            "transactions": [
                {"id": "e1", "title": "Amazon Order", "amount": str(purchase_amt), "category": "Shopping", "transaction_date": "2026-11-01"},
                {"id": "r1", "title": "Merchant Reversal", "amount": str(refund_amt), "category": "Shopping", "transaction_date": "2026-11-02", "is_refund": True},
            ]
        }
    )
    assert Decimal(res["total_gross_expense"]) == purchase_amt
    assert Decimal(res["total_refunds"]) == refund_amt
    assert Decimal(res["total_net_expense"]) == purchase_amt - refund_amt


@pytest.mark.parametrize(
    "bad_ay",
    ["bad", "2025", "2025-2027", "2027-2026", "2025-24", "AY 2025/2026"],
)
def test_invariant_tax_rejects_unsupported_assessment_years(bad_ay):
    tax = TaxEngine()
    with pytest.raises(ValueError):
        tax.execute({"assessment_year": bad_ay, "realized_trades": []})


def test_invariant_fx_conversion_requires_fresh_timestamp_or_flags_stale():
    nw = NetWorthEngine()
    fresh_ts = datetime.now(timezone.utc).isoformat()
    fresh = nw.calculate(
        {
            "accounts": [],
            "crypto": [{"asset": "ETH", "total_quantity": "1", "total_value_usd": "1000.00"}],
            "usd_inr_rate": "86.00",
            "usd_inr_rate_source": "LIVE_VERIFIED",
            "usd_inr_rate_timestamp": fresh_ts,
        }
    )
    assert fresh["valuation_metadata"]["fx_valuation"]["is_stale"] is False
    assert fresh["valuation_metadata"]["pricing_fidelity"] == "FULL_MARKET"

    stale_ts = (datetime.now(timezone.utc) - timedelta(hours=72)).isoformat()
    stale = nw.calculate(
        {
            "accounts": [],
            "crypto": [{"asset": "ETH", "total_quantity": "1", "total_value_usd": "1000.00"}],
            "usd_inr_rate": "86.00",
            "usd_inr_rate_source": "LIVE_VERIFIED",
            "usd_inr_rate_timestamp": stale_ts,
        }
    )
    assert stale["valuation_metadata"]["fx_valuation"]["is_stale"] is True
    assert stale["valuation_metadata"]["pricing_fidelity"] == "PARTIAL_FALLBACK"


def test_invariant_missing_cost_basis_never_produces_definitive_tax():
    tax = TaxEngine()
    out = tax.execute(
        {
            "assessment_year": "2026-2027",
            "transactions": [
                {"symbol": "UNMATCHED_SYM", "type": "SELL", "quantity": 10, "price": 500.0, "date": "2025-09-01", "asset_class": "equity"}
            ],
        }
    )["data"]
    assert out["costBasisStatus"] == "INCOMPLETE_COST_BASIS"
    assert out["verifiedTaxReady"] is False
    assert out["realized"]["totalEstimatedTax"] == 0.0
    assert len(out["unmatchedSellLots"]) == 1


@given(
    from_bal=st.decimals(min_value=Decimal("0.00"), max_value=Decimal("1000000.00"), places=2),
    to_bal=st.decimals(min_value=Decimal("0.00"), max_value=Decimal("1000000.00"), places=2),
    transfer_amt=st.decimals(min_value=Decimal("0.01"), max_value=Decimal("50000.00"), places=2),
)
def test_property_internal_transfer_conserves_net_worth_and_cashflow(from_bal, to_bal, transfer_amt):
    """Transferring between two asset accounts must strictly conserve total assets and leave genuine cashflow unchanged."""
    from calculation_engine.modules.networth_engine import NetWorthEngine
    from calculation_engine.modules.expense_engine import ExpenseEngine

    nw = NetWorthEngine()
    before = nw.calculate({
        "accounts": [
            {"name": "Bank A", "classification": "asset", "balance": str(from_bal)},
            {"name": "Bank B", "classification": "asset", "balance": str(to_bal)},
        ]
    })
    after = nw.calculate({
        "accounts": [
            {"name": "Bank A", "classification": "asset", "balance": str(from_bal - transfer_amt)},
            {"name": "Bank B", "classification": "asset", "balance": str(to_bal + transfer_amt)},
        ]
    })
    assert Decimal(before["net_worth"]) == Decimal(after["net_worth"])

    exp = ExpenseEngine().calculate({
        "transactions": [
            {"amount": str(transfer_amt), "category": "Transfer", "transaction_type": "transfer_out", "date": "2026-11-15"}
        ]
    })
    assert Decimal(exp["total_net_expense"]) == Decimal("0.00")


@given(
    buy_qty=st.integers(min_value=10, max_value=500),
    buy_price=st.decimals(min_value=Decimal("10.00"), max_value=Decimal("5000.00"), places=2),
    sell_fraction=st.decimals(min_value=Decimal("0.10"), max_value=Decimal("0.90"), places=2),
    sell_price=st.decimals(min_value=Decimal("10.00"), max_value=Decimal("5000.00"), places=2),
    cur_price=st.decimals(min_value=Decimal("10.00"), max_value=Decimal("5000.00"), places=2),
    charges=st.decimals(min_value=Decimal("0.00"), max_value=Decimal("100.00"), places=2),
)
def test_property_investment_fifo_order_invariance_and_conservation(
    buy_qty, buy_price, sell_fraction, sell_price, cur_price, charges
):
    from calculation_engine.modules.investment_engine import InvestmentEngine

    sell_qty = max(1, int(Decimal(buy_qty) * sell_fraction))
    rem_qty = buy_qty - sell_qty
    inv = InvestmentEngine()

    buy_tx = {
        "symbol": "TCS",
        "type": "BUY",
        "quantity": str(buy_qty),
        "price": str(buy_price),
        "amount": str(Decimal(buy_qty) * buy_price),
        "transaction_date": "2025-01-05",
    }
    sell_tx = {
        "symbol": "TCS",
        "type": "SELL",
        "quantity": str(sell_qty),
        "price": str(sell_price),
        "amount": str(Decimal(sell_qty) * sell_price),
        "charges": str(charges),
        "transaction_date": "2025-06-10",
    }
    holdings = [{"symbol": "TCS", "quantity": str(rem_qty), "avg_price": str(buy_price), "current_price": str(cur_price)}]

    fwd = inv.calculate({"holdings": holdings, "transactions": [buy_tx, sell_tx]})
    rev = inv.calculate({"holdings": holdings, "transactions": [sell_tx, buy_tx]})
    assert fwd["total_realized_pnl"] == rev["total_realized_pnl"]
    assert fwd["realized_cost_basis"] == rev["realized_cost_basis"]

    expected_realized = (Decimal(sell_qty) * (sell_price - buy_price)) - charges
    assert Decimal(fwd["total_realized_pnl"]) == expected_realized.quantize(Decimal("0.01"))


@given(
    inc_amt=st.decimals(min_value=Decimal("1000.00"), max_value=Decimal("200000.00"), places=2),
    exp_amt=st.decimals(min_value=Decimal("10.00"), max_value=Decimal("50000.00"), places=2),
)
def test_property_income_engine_deduplicates_duplicate_expense_rows(inc_amt, exp_amt):
    from calculation_engine.modules.income_engine import IncomeEngine

    eng = IncomeEngine()
    single = eng.calculate({
        "income_records": [{"id": "inc-1", "source": "Salary", "amount": str(inc_amt), "date": "2026-11-01"}],
        "expense_records": [{"id": "exp-1", "title": "Rent", "amount": str(exp_amt), "expense_date": "2026-11-05"}],
        "target_month": "2026-11",
    })
    duplicated = eng.calculate({
        "income_records": [{"id": "inc-1", "source": "Salary", "amount": str(inc_amt), "date": "2026-11-01"}],
        "expense_records": [
            {"id": "exp-1", "title": "Rent", "amount": str(exp_amt), "expense_date": "2026-11-05"},
            {"id": "exp-1", "title": "Rent", "amount": str(exp_amt), "expense_date": "2026-11-05"},
        ],
        "target_month": "2026-11",
    })
    assert single["cash_flow_analysis"]["total_expense"] == duplicated["cash_flow_analysis"]["total_expense"]
    assert single["cash_flow_analysis"]["net_cash_flow"] == duplicated["cash_flow_analysis"]["net_cash_flow"]


@given(
    spend=st.decimals(min_value=Decimal("100.00"), max_value=Decimal("20000.00"), places=2),
    refund=st.decimals(min_value=Decimal("0.00"), max_value=Decimal("30000.00"), places=2),
)
def test_property_budget_refund_non_negative_and_monotonic(spend, refund):
    from calculation_engine.modules.budget_engine import BudgetEngine

    res = BudgetEngine().calculate({
        "target_month": "2026-11",
        "budgets": [{"category": "Shopping", "amount": "15000.00", "month_year": "2026-11"}],
        "expenses": [
            {"category": "Shopping", "amount": str(spend), "expense_date": "2026-11-02"},
            {"category": "Shopping", "amount": str(refund), "is_refund": True, "expense_date": "2026-11-04"},
        ],
    })
    spent_out = Decimal(res["total_spent_budgeted"])
    expected_clamped = max(Decimal("0.00"), spend - refund).quantize(Decimal("0.01"))
    assert spent_out == expected_clamped
    assert spent_out >= Decimal("0.00")


@given(
    qty=st.integers(min_value=20, max_value=200),
    buy_px=st.decimals(min_value=Decimal("50.00"), max_value=Decimal("2000.00"), places=2),
    sell_px=st.decimals(min_value=Decimal("50.00"), max_value=Decimal("2000.00"), places=2),
    cur_px=st.decimals(min_value=Decimal("50.00"), max_value=Decimal("2000.00"), places=2),
    div_amt=st.decimals(min_value=Decimal("0.00"), max_value=Decimal("5000.00"), places=2),
)
def test_property_portfolio_cashflow_reconciliation_conservation(qty, buy_px, sell_px, cur_px, div_amt):
    from calculation_engine.modules.portfolio_engine import PortfolioEngine

    sold = qty // 2
    rem = qty - sold
    res = PortfolioEngine().calculate({
        "valuation_date": "2026-01-01",
        "holdings": [
            {
                "symbol": "HDFC",
                "quantity": rem,
                "avg_buy_price": float(buy_px),
                "invested_amount": float(Decimal(rem) * buy_px),
                "current_price": float(cur_px),
                "purchase_date": "2025-01-01",
            }
        ],
        "transactions": [
            {"symbol": "HDFC", "type": "BUY", "quantity": qty, "price": float(buy_px), "amount": float(Decimal(qty) * buy_px), "transaction_date": "2025-01-01"},
            {"symbol": "HDFC", "type": "SELL", "quantity": sold, "price": float(sell_px), "amount": float(Decimal(sold) * sell_px), "transaction_date": "2025-06-01"},
            {"symbol": "HDFC", "type": "DIVIDEND", "amount": float(div_amt), "transaction_date": "2025-09-01"},
        ],
    })
    lhs = Decimal(res["total_pnl"])
    rhs = (
        Decimal(res["current_valuation"])
        + Decimal(res["total_withdrawals"])
        + Decimal(res["dividends_interest"])
        - Decimal(res["total_capital_invested"])
        - Decimal(res["total_charges"])
    )
    assert lhs == rhs
    assert Decimal(res["realized_pnl"]) + Decimal(res["unrealized_pnl"]) + Decimal(res["dividends_interest"]) - Decimal(res["total_charges"]) == lhs
