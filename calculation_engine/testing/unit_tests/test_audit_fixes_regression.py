"""
Regression Tests for Core Logic, Math, Parser & API Audit Fixes.
"""

from datetime import date
from decimal import Decimal
import pymupdf
from fastapi.testclient import TestClient

from api.index import app
from calculation_engine.modules.expense_engine import ExpenseEngine
from calculation_engine.modules.income_engine import IncomeEngine
from calculation_engine.modules.budget_engine import BudgetEngine
from calculation_engine.modules.networth_engine import NetWorthEngine
from calculation_engine.modules.portfolio_engine import PortfolioEngine
from calculation_engine.modules.tax_engine import TaxEngine
from calculation_engine.bank_ingestion.models import ParsedTransactionItem
from calculation_engine.bank_ingestion.base_adapter import resolve_transaction_directions_and_balances
from calculation_engine.bank_ingestion.sbi_adapter import SbiBankAdapter
from calculation_engine.bank_ingestion.hdfc_adapter import HdfcBankAdapter
from calculation_engine.bank_ingestion.icici_adapter import IciciBankAdapter
from calculation_engine.bank_ingestion.axis_adapter import AxisBankAdapter
from calculation_engine.bank_ingestion.kotak_adapter import KotakBankAdapter


def _build_pdf_bytes(lines: list[str]) -> bytes:
    doc = pymupdf.open()
    page = doc.new_page()
    y = 45
    for ln in lines:
        page.insert_text((40, y), ln, fontsize=9)
        y += 16
    raw = doc.tobytes()
    doc.close()
    return raw


def test_expense_engine_refund_day_of_week_and_master_categories():
    engine = ExpenseEngine()
    res = engine.calculate({
        "transactions": [
            # Saturday mandatory expense using master category name
            {"id": "e1", "title": "DMart", "amount": "5000.00", "category": "Groceries & Essentials", "transaction_date": "2026-11-21"},
            # Saturday refund for same purchase -> must subtract from weekend and mandatory totals
            {"id": "e2", "title": "DMart Partial Reversal", "amount": "1500.00", "category": "Groceries & Essentials", "transaction_date": "2026-11-21", "is_refund": True},
            # Monday discretionary purchase
            {"id": "e3", "title": "Movie Tickets", "amount": "1000.00", "category": "Entertainment", "transaction_date": "2026-11-23"},
        ],
        "target_month": "2026-11",
    })
    assert res["total_gross_expense"] == "6000.00"
    assert res["total_refunds"] == "1500.00"
    assert res["total_net_expense"] == "4500.00"

    behavior = res["spending_behavior"]
    assert behavior["mandatory_needs_total"] == "3500.00"
    assert behavior["discretionary_wants_total"] == "1000.00"
    assert behavior["weekend_spending_total"] == "3500.00"
    assert behavior["weekday_spending_total"] == "1000.00"
    assert behavior["day_of_week_distribution"]["Saturday"] == "3500.00"


def test_income_engine_word_boundaries_dedup_date_and_expense_netting():
    engine = IncomeEngine()
    res = engine.calculate({
        "income_records": [
            # Same title & amount across two different 'date' values must NOT deduplicate
            {"title": "Freelance Milestone", "amount": "10000.00", "category": "Current Project", "date": "2026-11-01"},
            {"title": "Freelance Milestone", "amount": "10000.00", "category": "Refund Bonus", "date": "2026-11-15"},
            # Genuine passive income
            {"id": "inc-3", "title": "TCS Dividend", "amount": "5000.00", "category": "Dividend", "date": "2026-11-20"},
        ],
        "expense_records": [
            {"id": "x1", "title": "Groceries", "amount": "6000.00", "expense_date": "2026-11-05"},
            {"id": "x2", "title": "Merchant Refund", "amount": "1000.00", "is_refund": True, "expense_date": "2026-11-06"},
            # Family transfer must be excluded identically to ExpenseEngine
            {"id": "x3", "title": "Money sent to Mom", "amount": "15000.00", "tags": ["family"], "expense_date": "2026-11-07"},
        ],
        "target_month": "2026-11",
    })
    assert res["total_income"] == "25000.00"
    # "Current Project" and "Refund Bonus" contain "rent"/"fd" substrings but NOT passive words
    assert res["active_passive_split"]["active_earned_income"] == "20000.00"
    assert res["active_passive_split"]["passive_investment_income"] == "5000.00"
    # Net expense = 6000 - 1000 refund (family transfer excluded) = 5000
    assert res["cash_flow_analysis"]["total_expense"] == "5000.00"
    assert res["cash_flow_analysis"]["net_cash_flow"] == "20000.00"


def test_budget_engine_merges_alias_budgets_and_excludes_family_transfers():
    engine = BudgetEngine()
    res = engine.calculate({
        "budgets": [
            {"category": "Groceries", "amount": "4000.00", "month_year": "2026-11"},
            {"category": "Groceries & Essentials", "amount": "6000.00", "month_year": "2026-11"},
            {"category": "Investments & Wealth", "amount": "10000.00", "month_year": "2026-11"},
        ],
        "expenses": [
            {"category": "Groceries & Essentials", "amount": "7000.00", "expense_date": "2026-11-05"},
            {"category": "Groceries", "amount": "1000.00", "is_refund": True, "expense_date": "2026-11-06"},
            {"category": "Family & Child Care", "title": "Money sent to Dad", "tags": ["family"], "amount": "5000.00", "expense_date": "2026-11-10"},
        ],
        "target_month": "2026-11",
    })
    assert res["total_budgeted"] == "20000.00"
    # Net groceries spent is 7000 - 1000 = 6000 (must not double-count across alias budget cards)
    assert res["total_spent_budgeted"] == "6000.00"
    assert res["unbudgeted_spent"] == "0.00"
    assert len(res["category_budgets"]) == 2
    assert res["rule_50_30_20_allocation"]["needs_budgeted"] == "10000.00"
    assert res["rule_50_30_20_allocation"]["savings_budgeted"] == "10000.00"

    # Future target_month pacing sanity
    future_res = engine.calculate({
        "budgets": [{"category": "Food & Dining", "amount": "9000.00", "month_year": "2099-06"}],
        "expenses": [],
        "target_month": "2099-06",
    })
    assert future_res["pacing_analytics"]["days_elapsed"] == 0
    assert future_res["pacing_analytics"]["days_remaining"] == 30


def test_networth_bullion_quantity_and_portfolio_xirr_hhi():
    nw = NetWorthEngine().calculate({
        "bullion": [
            {"metal": "GOLD", "weight_grams": "10.0", "quantity": "5", "current_rate_per_gram": "8000.00", "total_buy_price": "350000.00"},
        ]
    })
    # 5 coins * 10g * 8000/g = 400,000.00
    assert nw["assets_breakdown"]["gold"] == "400000.00"
    assert nw["total_investments"] == "400000.00"

    port = PortfolioEngine().calculate({
        "holdings": [
            {"symbol": "HDFCBANK", "quantity": "10", "avg_price": "1500.00", "current_price": "1500.00"},
            {"symbol": "ICICIBANK", "quantity": "10", "avg_price": "1000.00", "current_price": "1500.00"},
        ],
        "transactions": [
            {"type": "PURCHASE", "quantity": "10", "price": "1500.00", "transaction_date": "2024-01-01"},
            {"type": "SIP", "total_amount": "10000.00", "transaction_date": "2024-06-01"},
        ],
        # External override valuation higher than sum(holdings) = 30,000 must not shrink HHI sum below 10,000
        "current_valuation": "60000.00",
    })
    assert port["xirr_percent"] is not None
    # Two equal 15,000 holdings out of 30,000 -> HHI = 50^2 + 50^2 = 5000.00
    assert port["concentration_analytics"]["herfindahl_index_hhi"] == 5000.0


def test_fastapi_tax_gain_none_and_runway_zero_std_and_classify_ddmmyyyy():
    client = TestClient(app)

    # 1. RealizedTradeInput omits gain -> Pydantic sets gain=None -> must compute sell - buy = 50,000
    tax_res = client.post(
        "/api/py/analytics/tax",
        json={
            "assessment_year": "2026-2027",
            "tax_slab_rate": 0.30,
            "realized_trades": [
                {
                    "symbol": "TCS",
                    "asset_class": "equity",
                    "buy_date": "2026-01-01",
                    "sell_date": "2026-06-01",
                    "buy_amount": 100000.0,
                    "sell_amount": 150000.0,
                }
            ],
        },
    )
    assert tax_res.status_code == 200
    realized = tax_res.json()["realized"]
    assert realized["equityStcgGain"] == 50000.0
    assert realized["equityStcgTax"] == 10000.0

    # 2. TaxEngine transactions supports SIP + REDEEM and advice uses post-setoff values
    tax_engine = TaxEngine()
    setoff_res = tax_engine.execute({
        "assessment_year": "2026-2027",
        "tax_slab_rate": 0.30,
        "transactions": [
            {"symbol": "PPFAS", "type": "SIP", "quantity": 100, "price": 50.0, "date": "2024-01-01", "asset_class": "equity"},
            {"symbol": "PPFAS", "type": "REDEEM", "quantity": 100, "price": 2000.0, "date": "2026-06-01", "asset_class": "equity"},
            {"symbol": "ZOMATO", "type": "PURCHASE", "quantity": 100, "price": 1000.0, "date": "2026-01-01", "asset_class": "equity"},
            {"symbol": "ZOMATO", "type": "REDEEM", "quantity": 100, "price": 100.0, "date": "2026-05-01", "asset_class": "equity"},
        ],
    })["data"]
    # Gross LTCG = 1,95,000; STCL = -90,000 -> adjusted LTCG = 1,05,000 <= 1,25,000 exemption!
    assert setoff_res["realized"]["equityLtcgTaxable"] == 0.0
    assert any("remaining tax-free LTCG exemption" in a and "20,000.00" in a for a in setoff_res["advice"])

    # 3. Runway preserves 0.0 std dev instead of turning into None
    runway_res = client.post(
        "/api/py/forecast/runway",
        json={"liquid_cash": 120000.0, "monthly_expenses": [20000.0, 20000.0, 20000.0]},
    )
    assert runway_res.status_code == 200
    r_json = runway_res.json()
    assert r_json["burn_volatility_std"] == 0.0
    assert r_json["median_monthly_burn"] == 20000.0

    # 4. Batch classify handles DD/MM/YYYY dates cleanly and matches normalized transfers
    cls_res = client.post(
        "/api/transactions/classify",
        json={
            "user_id": "test_user_1",
            "transactions": [
                {
                    "id": "tx-out",
                    "account_id": "acc-1",
                    "amount": 15000.0,
                    "direction": "debit",
                    "date": "14/11/2026",
                    "transaction_reference": "UTR998877665544",
                    "original_narration": "IMPS/UTR998877665544/SELF TRANSFER",
                },
                {
                    "id": "tx-in",
                    "account_id": "acc-2",
                    "amount": 15000.0,
                    "direction": "credit",
                    "date": "14/11/2026",
                    "transaction_reference": "UTR998877665544",
                    "original_narration": "IMPS/UTR998877665544/SELF TRANSFER",
                },
            ],
        },
    )
    assert cls_res.status_code == 200
    assert cls_res.json()["transfers_detected"] == 1


def test_bank_adapters_cr_dr_between_amount_and_balance_and_same_date_reverse_order():
    # 1. Trailing 'DR'/'CR' marker between amount and balance in HDFC/ICICI/Axis/Kotak PDF
    for bank_header, adapter_cls in [
        ("HDFC BANK STATEMENT\nAccount Number: 50100412345678 HDFC0000001", HdfcBankAdapter),
        ("ICICI BANK STATEMENT\nAccount Number: 001105123456 ICIC0000011", IciciBankAdapter),
        ("AXIS BANK STATEMENT\nAccount Number: 918010012345678 UTIB0000001", AxisBankAdapter),
        ("KOTAK MAHINDRA BANK STATEMENT\nCRN: 123456789 KKBK0000001", KotakBankAdapter),
    ]:
        pdf_bytes = _build_pdf_bytes([
            bank_header,
            "Opening Balance: 11,000.00   Closing Balance: 15,550.00",
            "04/11/2026 UPI AMAZON 450.00 DR 10,550.00 CR",
            "05/11/2026 SALARY DEPOSIT 5,000.00 CR 15,550.00 CR",
        ])
        res = adapter_cls().parse(pdf_bytes, "statement.pdf")
        assert res.success is True
        assert res.validation.is_valid is True
        assert len(res.transactions) == 2
        assert res.transactions[0].amount == Decimal("450.00")
        assert res.transactions[0].direction == "DEBIT"
        assert res.transactions[0].balance_after_transaction == Decimal("10550.00")
        assert res.transactions[1].amount == Decimal("5000.00")
        assert res.transactions[1].direction == "CREDIT"
        assert res.transactions[1].balance_after_transaction == Decimal("15550.00")

    # 2. SBI CSV empty DEBIT cell does not fall back to positional Credit/Balance column
    sbi_csv = (
        "Txn Date,Value Date,Description,Ref No./Cheque No.,Branch Code,Debit,Credit,Balance\n"
        "01/11/2026,01/11/2026,SALARY NOV,REF1,0001,,25000.00,25000.00\n"
    ).encode("utf-8")
    # Reordered SBI columns: Branch before Credit before Debit (Credit at col 5!)
    sbi_reordered = (
        "Txn Date,Value Date,Description,Ref No./Cheque No.,Branch Code,Credit,Debit,Balance\n"
        "01/11/2026,01/11/2026,SALARY NOV,REF1,0001,25000.00,,25000.00\n"
    ).encode("utf-8")
    res_sbi = SbiBankAdapter().parse(sbi_reordered, "sbi_reordered.csv")
    assert res_sbi.success is True
    assert res_sbi.transactions[0].direction == "CREDIT"
    assert res_sbi.transactions[0].requires_review is False

    # 3. SBI YONO vertical PDF supports Indian Lakh grouping (1,25,430.50)
    sbi_yono_pdf = _build_pdf_bytes([
        "STATE BANK OF INDIA",
        "Account Number: 00000012345678901",
        "IFSC: SBIN0001234",
        "01/11/2026",
        "01/11/2026",
        "NEFT CREDIT CLIENT",
        "1,25,430.50",
        "1,25,430.50",
    ])
    res_yono = SbiBankAdapter().parse(sbi_yono_pdf, "yono_lakh.pdf")
    assert res_yono.success is True
    assert res_yono.transactions[0].amount == Decimal("125430.50")

    # 4. Same-date reverse-chronological rows detected automatically via running balances
    tx_newer = ParsedTransactionItem(
        transaction_date=date(2026, 11, 1),
        amount=Decimal("200.00"),
        direction="DEBIT",
        original_narration="COFFEE",
        normalized_narration="COFFEE",
        balance_after_transaction=Decimal("9300.00"),
    )
    tx_older = ParsedTransactionItem(
        transaction_date=date(2026, 11, 1),
        amount=Decimal("500.00"),
        direction="DEBIT",
        original_narration="GROCERIES",
        normalized_narration="GROCERIES",
        balance_after_transaction=Decimal("9500.00"),
    )
    ordered, ambig, breaks, chain_ok = resolve_transaction_directions_and_balances(
        [tx_newer, tx_older],
        explicit_opening_balance=Decimal("10000.00"),
    )
    assert [t.original_narration for t in ordered] == ["GROCERIES", "COFFEE"]
    assert chain_ok is True
    assert len(breaks) == 0
    assert len(ambig) == 0
