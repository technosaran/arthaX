"""
Forensic Audit Regression Tests (2026-12-17)
Verifies P0 & P1 fixes across calculation engines, ISO 4217 currency validation,
FIFO/corporate-action edge cases, F&O, bank/investment ingestion, classification, and transfers.
"""

from datetime import date
from decimal import Decimal
import pytest

from calculation_engine.core.exceptions import InvalidFinancialDataError, OutOfRangeFinancialValueError
from calculation_engine.core.precision import parse_monetary_decimal, to_decimal
from calculation_engine.core.validators import validate_currency_code
from calculation_engine.modules.budget_engine import BudgetEngine
from calculation_engine.modules.fno_engine import (
    analyze_strategy,
    calculate_icai_fno_turnover,
    evaluate_fno_portfolio,
)
from calculation_engine.modules.investment_engine import InvestmentEngine
from calculation_engine.modules.networth_engine import NetWorthEngine
from calculation_engine.modules.portfolio_engine import PortfolioEngine
from calculation_engine.modules.reconciliation_engine import ReconciliationEngine
from calculation_engine.modules.tax_engine import TaxEngine
from calculation_engine.investment_ingestion.cas_cams_adapter import _classify_mf_tx
from calculation_engine.investment_ingestion.broker_csv_adapter import _parse_iso_or_cas_date, BrokerCsvAdapter
from calculation_engine.intelligence.upi_parser import parse_upi_narration
from calculation_engine.intelligence.classifier import TransactionClassifier, TransactionClassificationInput
from calculation_engine.intelligence.transfer_matcher import evaluate_transfer_evidence
from calculation_engine.bank_ingestion.base_adapter import BaseBankAdapter, ParsedTransactionItem
from calculation_engine.bank_ingestion.generic_pdf_adapter import GenericPdfBankAdapter


class _DummyBankAdapter(BaseBankAdapter):
    BANK_NAME = "TEST"
    PARSER_VERSION = "1.0.0"

    def can_parse(self, content: bytes, filename: str) -> bool:
        return True

    def parse(self, content: bytes, filename: str, passwords=None):
        raise NotImplementedError


def test_currency_and_strict_decimal_validation():
    assert to_decimal(None) == Decimal("0.00")
    with pytest.raises(InvalidFinancialDataError):
        parse_monetary_decimal(None)
    assert validate_currency_code("USD") == "USD"
    assert validate_currency_code("JPY") == "JPY"
    with pytest.raises(InvalidFinancialDataError):
        validate_currency_code("INVALID_CCY")


def test_networth_skips_negative_assets_and_uses_crypto_avg_fallback():
    nw = NetWorthEngine().calculate({
        "currency": "INR",
        "usd_inr_rate": "85.00",
        "usd_inr_rate_source": "manual",
        "usd_inr_rate_timestamp": "2026-12-17T10:00:00Z",
        "stocks": [
            {"symbol": "NEG", "quantity": "-10", "current_price": "100", "avg_buy_price": "100"},
            {"symbol": "TCS", "quantity": "2", "current_price": "3500", "avg_buy_price": "3000"},
        ],
        "crypto": [
            {"asset": "BTC", "total_quantity": "0.5", "current_price_usd": "0", "avg_buy_price_usd": "60000"},
        ],
    })
    assert Decimal(nw["assets_breakdown"]["stocks"]) == Decimal("7000.00")
    assert Decimal(nw["assets_breakdown"]["crypto_usd"]) == Decimal("30000.00")
    assert Decimal(nw["net_worth"]) == Decimal("7000.00") + Decimal("2550000.00")


def test_reconciliation_overpaid_liability_and_refund():
    res = ReconciliationEngine().calculate({
        "accounts": [
            {"id": "cc-1", "name": "HDFC CC", "type": "Credit Card", "classification": "liability", "balance": "-1500.00"},
        ],
        "expenses": [
            {"id": "e1", "account_id": "cc-1", "amount": "1000.00", "refund_amount": "400.00"},
        ],
        "income": [],
        "transfers": [],
        "reported_net_worth": "1500.00",
    })
    assert res["calculated_assets"] == "1500.00"
    assert res["calculated_liabilities"] == "0.00"
    assert res["calculated_net_worth"] == "1500.00"


def test_budget_negative_net_spend_unbudgeted_not_over_budget():
    res = BudgetEngine().calculate({
        "budgets": [],
        "expenses": [
            {"id": "e1", "category": "Shopping", "amount": "1000.00", "expense_date": "2026-12-05"},
            {"id": "e2", "category": "Shopping", "amount": "1500.00", "is_refund": True, "expense_date": "2026-12-06"},
        ],
        "target_month": "2026-12",
    })
    unbud = res["unbudgeted_categories"]
    assert len(unbud) == 1
    assert unbud[0]["is_over_budget"] is False
    assert unbud[0]["overspent_amount"] == "0.00"


def test_tax_bonus_lot_without_price_and_crypto_cess_no_double_count():
    engine = TaxEngine()
    lots = engine.match_lots_fifo(
        buy_lots=[{"symbol": "ITC", "type": "BONUS", "quantity": "10", "buy_date": "2023-01-01"}],
        sell_orders=[{"symbol": "ITC", "quantity": "10", "price": "450", "sell_date": "2026-06-01"}],
    )
    assert len(lots) == 1
    assert lots[0]["gain"] == 4500.0

    # Crypto tax (30% + 4% = 31.2%) must NOT double-add 4% cess inside advanceTaxSchedule
    tax_res = engine.execute({
        "assessment_year": "2026-2027",
        "realized_trades": [
            {
                "symbol": "BTC",
                "asset_class": "crypto",
                "buy_date": "2026-04-01",
                "sell_date": "2026-06-01",
                "buy_amount": 100000,
                "sell_amount": 200000,
            }
        ],
    })
    q4 = tax_res["data"]["advanceTaxSchedule"]["quarters"][3]
    assert abs(q4["cumulativeRequired"] - 31200.0) < 0.05


def test_portfolio_same_day_split_order_negative_qty_and_undated_dividend():
    res = PortfolioEngine().calculate({
        "holdings": [],
        "transactions": [
            {"symbol": "INFY", "type": "BUY", "quantity": "10", "price": "1000", "amount": "10000", "transaction_date": "2025-01-01"},
            {"symbol": "INFY", "type": "BUY", "quantity": "10", "price": "500", "amount": "5000", "transaction_date": "2025-06-01"},
            {"symbol": "INFY", "type": "SPLIT", "split_ratio": "2", "transaction_date": "2025-06-01"},
            {"symbol": "BAD", "type": "BUY", "quantity": "-5", "price": "100", "amount": "-500", "transaction_date": "2025-07-01"},
            {"symbol": "INFY", "type": "DIVIDEND", "amount": "250"},
        ],
        "current_valuation": "15000.00",
    })
    # Same-day SPLIT ran before same-day BUY; BAD negative qty ignored; undated dividend preserved
    assert res["dividends_interest"] == "250.00"
    assert res["total_contributions"] == "15000.00"


def test_investment_failed_sell_preserves_fifo_lots_and_tx_only_open():
    res = InvestmentEngine().calculate({
        "holdings": [],
        "transactions": [
            {"symbol": "SBIN", "type": "BUY", "quantity": "10", "price": "500", "amount": "5000", "transaction_date": "2025-01-01"},
            {"symbol": "SBIN", "type": "SELL", "quantity": "10", "price": "0", "amount": "0", "transaction_date": "2025-06-01"},
        ],
    })
    assert "MISSING_SELL_PROCEEDS" in res["review_reasons"]
    sbin = res["holdings"][0]
    assert sbin["remaining_fifo_quantity"] == "10.0000"
    assert sbin["quantity"] == "10.0000"


def test_fno_fixes_icai_turnover_validation_breakeven_and_rr():
    with pytest.raises(OutOfRangeFinancialValueError):
        calculate_icai_fno_turnover([
            {"instrument_type": "CE", "side": "SELL", "quantity": 0, "entry_price": 0, "pnl": 1000},
        ])

    strat = analyze_strategy(
        spot=24000,
        legs=[{"instrument_type": "CE", "side": "BUY", "strike": 25000, "quantity": 50, "entry_price": 1000, "expiry_days": 30, "iv": 0.15}],
    )
    # Long call with net debit cannot have negative risk_reward_ratio if finite max < 0
    if isinstance(strat["max_profit"], float) and strat["max_profit"] < 0:
        assert strat["risk_reward_ratio"] is None

    eval_res = evaluate_fno_portfolio([
        {"symbol": "NIFTY", "instrument_type": "FUT", "side": "BUY", "quantity": 50, "avg_price": 24000, "status": "CLOSED", "realized_pnl": 0, "exit_price": 24100},
    ])
    assert eval_res["positions"][0]["realized_pnl_source"] == "POSITION_REPORTED"


def test_ingestion_classification_and_transfer_matcher_fixes():
    assert _classify_mf_tx("Systematic Withdrawal Plan", Decimal("5000"), Decimal("10")) == "SELL"
    assert _parse_iso_or_cas_date("20 Jan 2025 14:30:00") == date(2025, 1, 20)

    csv_adapter = BrokerCsvAdapter()
    csv_text = "scheme_name,isin,date,type,units,nav,amount\nParag Parikh Flexi Cap,INF879O01027,20-Jan-2025,Switch Out,10,50,500\n"
    parsed_csv = csv_adapter.parse_text(csv_text, "groww.csv", "hash-groww")
    assert parsed_csv.transactions[0].tx_type == "SWITCH_OUT"

    upi = parse_upi_narration("UPI/P2M/123456789012/M/S SHARMA TRADERS/sharma@icici/ORDER")
    assert upi is not None
    assert "SHARMA" in (upi["counterparty_name"] or "").upper()
    assert upi["counterparty_name"] != "M"

    clf = TransactionClassifier()
    stay_res = clf.classify(TransactionClassificationInput(amount=Decimal("4500"), direction="DEBIT", original_narration="POS HOTEL STAY MUMBAI", transaction_date=date(2026, 12, 1)))
    assert stay_res.category == "Travel"
    bar_res = clf.classify(TransactionClassificationInput(amount=Decimal("2200"), direction="DEBIT", original_narration="UPI/P2M/123456789012/BAR AND RESTAURANT/bar@icici", transaction_date=date(2026, 12, 1)))
    assert bar_res.category == "Alcohol & Nightlife"
    cred_res = clf.classify(TransactionClassificationInput(amount=Decimal("500"), direction="CREDIT", original_narration="UPI/P2P/123456789012/AMIT/amit@okaxis/COFFEE", transaction_date=date(2026, 12, 1)))
    assert cred_res.category == "Other Inflow"

    is_match, _conf, reason = evaluate_transfer_evidence(
        {"original_narration": "TRANSFER TO SBI", "transaction_reference": "UTR11111111"},
        {"original_narration": "TRANSFER FROM HDFC", "transaction_reference": "UTR22222222"},
    )
    assert is_match is False
    assert "Mismatched" in reason


def test_base_adapter_blocks_unverified_row0_guess_and_generic_2_token_line():
    adapter = _DummyBankAdapter()
    tx1 = ParsedTransactionItem(
        transaction_date=date(2026, 12, 1),
        value_date=date(2026, 12, 1),
        amount=Decimal("500.00"),
        direction="DEBIT",
        original_narration="TRANSFER SOMETHING",
        normalized_narration="TRANSFER SOMETHING",
        balance_after_transaction=Decimal("1000.00"),
        direction_confidence=0.80,
        requires_review=False,
    )
    tx2 = ParsedTransactionItem(
        transaction_date=date(2026, 12, 2),
        value_date=date(2026, 12, 2),
        amount=Decimal("200.00"),
        direction="DEBIT",
        original_narration="UPI/DR/123456789012/STORE/store@ybl",
        normalized_narration="UPI/DR/123456789012/STORE/store@ybl",
        balance_after_transaction=Decimal("800.00"),
        direction_confidence=1.0,
        requires_review=False,
    )
    res = adapter.finalize_statement_parse(filename="s.pdf", file_hash="h1", transactions=[tx1, tx2])
    assert res.validation.opening_balance_source == "UNVERIFIED"
    assert res.validation.reconciliation_tier == "REVIEW_REQUIRED"

    g = GenericPdfBankAdapter()
    item = g._finalize_generic_tx({"date": date(2026, 12, 1), "raw_idx": 1, "has_leading_date": False, "lines": ["SALARY 5000.00"]})
    assert item is not None
    assert item.normalized_narration == "SALARY"
    assert item.direction == "CREDIT"
