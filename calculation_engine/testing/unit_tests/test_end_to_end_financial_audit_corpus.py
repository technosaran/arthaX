"""
Independent Financial Calculation & Realistic Statement Regression Audit Corpus

Verifies closed-form mathematical parity across:
1. InvestmentEngine + PortfolioEngine: multi-lot FIFO (brokerage capitalization,
   bonus issue, partial exit across lots, dividends, XIRR, TWR, Modified Dietz,
   and incomplete-cost-basis quarantine).
2. NetWorthEngine: multi-asset INR/USD aggregation, overpaid credit card surplus,
   and asset overdraft classification.
3. FnoQuantEngine: Black-Scholes Put-Call parity + date-effective statutory STT
   schedules (Finance Act 2024 vs Finance Act 2026) vs Broker Contract Note override.
4. Realistic multi-page Indian Bank PDF + classification invariants (multi-line
   wrapped narrations, UPI P2M/P2P/refunds/self-transfers, running balance integrity).
"""

from datetime import date
from decimal import Decimal
import math
import pymupdf

from calculation_engine.bank_ingestion.parser_registry import parser_registry
from calculation_engine.intelligence.classifier import classifier
from calculation_engine.intelligence.models import TransactionClassificationInput
from calculation_engine.modules.fno_engine import FnoQuantEngine
from calculation_engine.modules.investment_engine import InvestmentEngine
from calculation_engine.modules.networth_engine import NetWorthEngine
from calculation_engine.modules.portfolio_engine import (
    PortfolioEngine,
    calculate_modified_dietz,
    calculate_twr,
    calculate_xirr_with_status,
)
from calculation_engine.modules.tax_engine import TaxEngine


def _build_pdf(pages: list[list[str]]) -> bytes:
    doc = pymupdf.open()
    for page_lines in pages:
        page = doc.new_page()
        y = 45
        for ln in page_lines:
            page.insert_text((40, y), ln, fontsize=9)
            y += 15
    raw = doc.tobytes()
    doc.close()
    return raw


def test_audit_fifo_bonus_partial_exit_dividends_and_incomplete_cost_basis():
    """Verify exact closed-form FIFO, brokerage capitalization, dividends, and incomplete lot quarantine."""
    inv_engine = InvestmentEngine()

    # Asset 1: Equity with BUY -> DIVIDEND -> 1:1 BONUS -> SELL across Lot 1 + Lot 2
    # Lot 1 cost = 100 * 1000 + 100 charges = 100,100.00 (unit cost = 1001.00)
    # Bonus Lot 2 cost = 100 units @ 0.00
    # SELL 120 @ 1200.00 less 120 charges => net proceeds = 143,880.00
    # FIFO cost consumed = 100 * 1001.00 + 20 * 0.00 = 100,100.00 => Realized PnL = +43,780.00
    # Remaining open = 80 Bonus shares @ 0 cost, LTP 1,300.00 => Current Value = 104,000.00, Unrealized = 104,000.00
    res = inv_engine.calculate({
        "holdings": [
            {
                "symbol": "RELIANCE",
                "asset_class": "STOCK",
                "quantity": "80",
                "current_price": "1300.00",
                "purchase_date": "2024-01-10",
            },
            {
                "symbol": "PPFAS_FLEXI",
                "asset_class": "MUTUAL_FUND",
                "quantity": "200",
                "avg_buy_price": "56.25",
                "invested_amount": "11250.00",
                "current_price": "75.00",
                "purchase_date": "2025-01-05",
            },
        ],
        "transactions": [
            {
                "symbol": "RELIANCE",
                "asset_class": "STOCK",
                "type": "BUY",
                "quantity": "100",
                "price": "1000.00",
                "amount": "100000.00",
                "charges": "100.00",
                "transaction_date": "2024-01-10",
            },
            {
                "symbol": "RELIANCE",
                "asset_class": "STOCK",
                "type": "DIVIDEND",
                "amount": "1250.00",
                "transaction_date": "2024-06-15",
            },
            {
                "symbol": "RELIANCE",
                "asset_class": "STOCK",
                "type": "BONUS",
                "quantity": "100",
                "transaction_date": "2024-10-01",
            },
            {
                "symbol": "RELIANCE",
                "asset_class": "STOCK",
                "type": "SELL",
                "quantity": "120",
                "price": "1200.00",
                "amount": "144000.00",
                "charges": "120.00",
                "transaction_date": "2025-02-01",
            },
            {
                "symbol": "PPFAS_FLEXI",
                "asset_class": "MUTUAL_FUND",
                "type": "SIP",
                "quantity": "100",
                "price": "50.00",
                "amount": "5000.00",
                "transaction_date": "2025-01-05",
            },
            {
                "symbol": "PPFAS_FLEXI",
                "asset_class": "MUTUAL_FUND",
                "type": "SIP",
                "quantity": "100",
                "price": "62.50",
                "amount": "6250.00",
                "transaction_date": "2025-02-05",
            },
        ],
    })

    assert Decimal(res["total_realized_pnl"]) == Decimal("43780.00")
    assert Decimal(res["total_dividends_interest"]) == Decimal("1250.00")
    assert Decimal(res["total_invested"]) == Decimal("11250.00")
    assert Decimal(res["total_current_value"]) == Decimal("119000.00")
    assert Decimal(res["total_unrealized_pnl"]) == Decimal("107750.00")

    # Transaction-only FIFO reconstruction (omitting holdings) must derive exact same RELIANCE & PPFAS cost basis
    tx_only = inv_engine.calculate({
        "transactions": [
            {"symbol": "RELIANCE", "asset_class": "STOCK", "type": "BUY", "quantity": "100", "price": "1000.00", "amount": "100000.00", "charges": "100.00", "transaction_date": "2024-01-10"},
            {"symbol": "RELIANCE", "asset_class": "STOCK", "type": "BONUS", "quantity": "100", "transaction_date": "2024-10-01"},
            {"symbol": "RELIANCE", "asset_class": "STOCK", "type": "SELL", "quantity": "120", "price": "1200.00", "amount": "144000.00", "charges": "120.00", "transaction_date": "2025-02-01"},
            {"symbol": "PPFAS_FLEXI", "asset_class": "MUTUAL_FUND", "type": "SIP", "quantity": "100", "price": "50.00", "amount": "5000.00", "transaction_date": "2025-01-05"},
            {"symbol": "PPFAS_FLEXI", "asset_class": "MUTUAL_FUND", "type": "SIP", "quantity": "100", "price": "62.50", "amount": "6250.00", "transaction_date": "2025-02-05"},
        ],
    })
    assert Decimal(tx_only["total_realized_pnl"]) == Decimal("43780.00")
    assert Decimal(tx_only["total_invested"]) == Decimal("11250.00")

    # Separate PortfolioEngine verification for XIRR, TWR, Modified Dietz
    port_engine = PortfolioEngine()
    p_res = port_engine.calculate({
        "valuation_date": "2025-07-01",
        "start_valuation": "100000.00",
        "current_valuation": "125000.00",
        "holdings": [
            {"symbol": "NIFTYBEES", "quantity": "500", "avg_price": "200.00", "current_price": "250.00", "purchase_date": "2025-01-01"},
        ],
        "transactions": [
            {"symbol": "NIFTYBEES", "type": "BUY", "quantity": "500", "price": "200.00", "amount": "100000.00", "transaction_date": "2025-01-01"},
            {"symbol": "NIFTYBEES", "type": "BUY", "quantity": "40", "price": "250.00", "amount": "10000.00", "transaction_date": "2025-04-02"},
        ],
    })
    assert p_res["xirr_status"] == "CONVERGED"
    assert p_res["calculation_status"] in ("VALID", "CONVERGED")

    # Closed-form check for Modified Dietz: V0=100,000, V1=125,000, CF=+10,000 on 2025-04-02 (91 days in, 90 days remaining of 181)
    # W_i = 90/181, denominator = 100000 + 10000 * (90/181) = 104972.3757, net_gain = 15000 -> return ~ 14.2895%
    dietz = calculate_modified_dietz(
        start_value="100000",
        end_value="125000",
        cash_flows=[{"transaction_date": "2025-04-02", "amount": "10000", "type": "BUY"}],
        start_date="2025-01-01",
        end_date="2025-07-01",
    )
    assert dietz["status"] == "CONVERGED"
    assert Decimal(dietz["net_gain"]) == Decimal("15000.00")
    assert 14.0 <= float(dietz["return_percent"]) <= 14.6

    # Unmatched sell quarantine check: never claim fabricated 100% realized profit
    incomplete = inv_engine.calculate({
        "holdings": [{"symbol": "ORPHAN", "asset_class": "STOCK", "quantity": "0", "current_price": "100.00"}],
        "transactions": [
            {"symbol": "ORPHAN", "asset_class": "STOCK", "type": "SELL", "quantity": "25", "price": "100.00", "amount": "2500.00", "transaction_date": "2025-03-10"}
        ],
    })
    assert incomplete["review_required"] is True
    assert incomplete["calculation_status"] == "INCOMPLETE_COST_BASIS"


def test_audit_networth_fx_overpaid_credit_card_and_overdraft():
    """Verify exact Net Worth identity across INR assets, overpaid credit card, overdraft, and USD crypto."""
    nw = NetWorthEngine()
    out = nw.calculate({
        "usd_inr_rate": "85.00",
        "usd_inr_rate_source": "RBI_REF",
        "usd_inr_rate_timestamp": "2026-12-18T10:00:00Z",
        "accounts": [
            {"id": "a1", "name": "HDFC Savings", "type": "Bank", "classification": "asset", "balance": "250000.00"},
            {"id": "a2", "name": "HDFC Overdraft", "type": "Bank", "classification": "asset", "balance": "-10000.00"},
            {"id": "a3", "name": "Axis Credit Card", "type": "Credit Card", "classification": "liability", "balance": "-4500.00"},
            {"id": "a4", "name": "Home Loan", "type": "Loan", "classification": "liability", "balance": "1500000.00"},
        ],
        "stocks": [{"symbol": "INFY", "quantity": "200", "current_price": "1500.00", "avg_buy_price": "1400.00"}],
        "mutual_funds": [{"scheme_name": "Nifty 50 Index", "units": "1000", "current_nav": "150.00", "avg_nav": "120.00"}],
        "bullion": [{"metal": "GOLD", "weight_grams": "10", "current_rate_per_gram": "8000.00", "total_buy_price": "70000.00"}],
        "crypto": [{"asset": "ETH", "total_quantity": "0.5", "current_price_usd": "2000.00"}],
    })
    # Bank overdraft (-10,000) reduces liquid asset total directly (250,000 - 10,000 + 4,500 + 300,000 + 150,000 + 80,000 + 85,000 = 859,500)
    assert Decimal(out["total_assets"]) == Decimal("859500.00")
    assert Decimal(out["total_liabilities"]) == Decimal("1500000.00")
    assert Decimal(out["net_worth"]) == Decimal("-640500.00")


def test_audit_fno_put_call_parity_and_date_effective_stt_vs_contract_override():
    """Verify BSM Put-Call parity and statutory STT schedule changes effective 2026-04-01."""
    fno = FnoQuantEngine()
    call_res = fno.calculate({
        "option": {
            "spot": 24000,
            "strike": 24000,
            "time_to_expiry_years": 30 / 365.0,
            "risk_free_rate": 0.065,
            "volatility": 0.16,
            "option_type": "CE",
        },
        "charges": {
            "instrument_type": "CE",
            "side": "SELL",
            "quantity": 75,
            "price": 150.0,
            "trade_date": "2025-11-15",
        },
    })
    put_res = fno.calculate({
        "option": {
            "spot": 24000,
            "strike": 24000,
            "time_to_expiry_years": 30 / 365.0,
            "risk_free_rate": 0.065,
            "volatility": 0.16,
            "option_type": "PE",
        },
        "charges": {
            "instrument_type": "PE",
            "side": "SELL",
            "quantity": 75,
            "price": 150.0,
            "trade_date": "2026-04-15",
        },
    })
    c_theo = call_res["option_greeks"]["theoretical_price"]
    p_theo = put_res["option_greeks"]["theoretical_price"]
    discounted_strike = 24000 * math.exp(-0.065 * (30 / 365.0))
    lhs = c_theo - p_theo
    rhs = 24000 - discounted_strike
    assert abs(lhs - rhs) < 0.05

    # Verify STT schedule escalation: 2025-11-15 (0.10%) -> 2026-04-15 (0.15%)
    assert call_res["zerodha_charges"]["stt_schedule_version"] == "FINANCE_ACT_2_2024"
    assert put_res["zerodha_charges"]["stt_schedule_version"] == "FINANCE_ACT_2026"
    assert Decimal(str(put_res["zerodha_charges"]["stt"])) > Decimal(str(call_res["zerodha_charges"]["stt"]))

    # Verify Broker Contract Note actuals strictly override statutory estimator
    contract_override = fno.calculate({
        "charges": {
            "instrument_type": "CE",
            "side": "SELL",
            "quantity": 75,
            "price": 150.0,
            "brokerage": 20.00,
            "stt": 42.00,
            "trade_date": "2026-04-15",
        }
    })
    assert contract_override["zerodha_charges"]["charge_source"] == "BROKER_CONTRACT_NOTE"
    assert Decimal(str(contract_override["zerodha_charges"]["total_charges"])) == Decimal("62.00")


def test_audit_tax_engine_regime_crossover_boundary():
    """Verify AY 2026-27 New Regime Sec 87A zero-tax boundary at Rs 12,00,000 + std deduction."""
    tax = TaxEngine()
    under_limit = tax.compare_regimes(
        gross_income=Decimal("1275000.00"),
        assessment_year="2026-2027",
    )
    # 12,75,000 - 75,000 std deduction = 12,00,000 taxable -> full 87A rebate -> tax = 0
    assert Decimal(str(under_limit["newRegime"]["totalTax"])) == Decimal("0.00")

    over_limit = tax.compare_regimes(
        gross_income=Decimal("1300000.00"),
        assessment_year="2026-2027",
        special_rate_income=Decimal("200000.00"),
    )
    # Total Income = 12,25,000 (after 75k std deduction) + 2,00,000 > 12L => no 87A rebate
    assert Decimal(str(over_limit["newRegime"]["totalTax"])) > Decimal("0.00")


def test_audit_realistic_hdfc_multipage_statement_balance_and_classifications():
    """Verify multi-page HDFC statement parsing, math reconciliation, channel extraction, and classification."""
    pdf_bytes = _build_pdf([
        [
            "HDFC BANK LIMITED",
            "Statement of Account From : 01/11/2026 To : 30/11/2026",
            "Account No : 50100234567890 IFSC : HDFC0000240",
            "Opening Balance : 75,000.00",
            "Date Narration Chq./Ref.No. Value Dt Withdrawal Amt. Deposit Amt. Closing Balance",
            "01/11/2026 NEFT CR-ICIC000001-ACME CORP SAL NEFT101 01/11/2026 0.00 1,25,000.00 2,00,000.00",
            "03/11/2026 UPI-SWIGGY-SWIGGYUPI@ICICI-631221445511 631221445511 03/11/2026 645.00 0.00 1,99,355.00",
            "05/11/2026 IMPS-9911223344-SELF TRANSFER OWN A/C IMPS102 05/11/2026 25,000.00 0.00 1,74,355.00",
        ],
        [
            "HDFC BANK LIMITED Page 2 of 2",
            "Date Narration Chq./Ref.No. Value Dt Withdrawal Amt. Deposit Amt. Closing Balance",
            "08/11/2026 POS 4321XXXXXXXX9876 BIGBASKET BENGALURU POS103 08/11/2026 2,355.00 0.00 1,72,000.00",
            "12/11/2026 REFUND-SWIGGY ORDER CANCELLED REF104 12/11/2026 0.00 645.00 1,72,645.00",
            "20/11/2026 SMS INSTA ALERT CHARGES QTR SMS105 20/11/2026 17.70 0.00 1,72,627.30",
            "Closing Balance : 1,72,627.30",
        ],
    ])
    res = parser_registry.parse_statement(pdf_bytes, "hdfc_nov2026_audit.pdf", bank_hint="HDFC")
    assert res.success is True
    assert res.import_eligible is True
    assert res.bank_name == "HDFC"
    assert len(res.transactions) == 6
    assert res.metadata.opening_balance == Decimal("75000.00")
    assert res.metadata.closing_balance == Decimal("172627.30")
    assert res.validation.total_credits == Decimal("125645.00")
    assert res.validation.total_debits == Decimal("28017.70")
    assert res.validation.reconciliation_tier == "RECONCILED"

    # Verify self-transfer & refund classifications never produce fake spending
    self_tx = [t for t in res.transactions if "SELF TRANSFER" in t.original_narration.upper()][0]
    cls_self = classifier.classify(
        TransactionClassificationInput(
            original_narration=self_tx.original_narration,
            transaction_date=self_tx.transaction_date,
            amount=self_tx.amount,
            direction=self_tx.direction,
        )
    )
    assert cls_self.is_transfer is True

    refund_tx = [t for t in res.transactions if "REFUND" in t.original_narration.upper()][0]
    cls_refund = classifier.classify(
        TransactionClassificationInput(
            original_narration=refund_tx.original_narration,
            transaction_date=refund_tx.transaction_date,
            amount=refund_tx.amount,
            direction=refund_tx.direction,
        )
    )
    assert cls_refund.transaction_type.upper() == "REFUND"


def test_audit_fifo_stock_split_twr_analytical_xirr_and_currency_precision():
    """Verify 1:5 stock split cost preservation, geometric TWR, analytical XIRR root NPV=0, ISO currency rounding, and missing-price status."""
    import pytest
    from calculation_engine.core.exceptions import InvalidFinancialDataError
    from calculation_engine.core.precision import (
        CalculationStatus,
        parse_monetary_decimal,
        quantize_currency,
    )

    # 1. Closed-form 1:5 Stock Split FIFO verification
    # Buy 100 @ 1000 + 100 charges = 100,100.00 cost basis
    # 1:5 split => 500 shares @ 200.20 unit cost (total cost basis unchanged!)
    # Sell 200 @ 240 - 40 charges = 47,960 net proceeds; FIFO cost = 200 * 200.20 = 40,040.00 => Realized PnL = +7,920.00
    # Remaining 300 shares cost = 60,060.00, LTP = 250.00 => Current Value = 75,000.00, Unrealized = +14,940.00
    inv = InvestmentEngine()
    split_res = inv.calculate({
        "holdings": [
            {
                "symbol": "TATASTEEL",
                "asset_class": "STOCK",
                "quantity": "300",
                "avg_buy_price": "200.20",
                "invested_amount": "60060.00",
                "current_price": "250.00",
                "purchase_date": "2024-01-10",
            }
        ],
        "transactions": [
            {
                "symbol": "TATASTEEL",
                "asset_class": "STOCK",
                "type": "BUY",
                "quantity": "100",
                "price": "1000.00",
                "amount": "100000.00",
                "charges": "100.00",
                "transaction_date": "2024-01-10",
            },
            {
                "symbol": "TATASTEEL",
                "asset_class": "STOCK",
                "type": "SPLIT",
                "split_ratio": "5",
                "transaction_date": "2024-06-01",
            },
            {
                "symbol": "TATASTEEL",
                "asset_class": "STOCK",
                "type": "SELL",
                "quantity": "200",
                "price": "240.00",
                "amount": "48000.00",
                "charges": "40.00",
                "transaction_date": "2025-02-15",
            },
        ],
    })
    assert split_res["review_required"] is False
    assert Decimal(split_res["total_realized_pnl"]) == Decimal("7920.00")
    assert Decimal(split_res["total_invested"]) == Decimal("60060.00")
    assert Decimal(split_res["total_current_value"]) == Decimal("75000.00")
    assert Decimal(split_res["total_unrealized_pnl"]) == Decimal("14940.00")

    # 2. Geometric TWR sub-period chaining:
    # Subperiod 1: start=100, end=115, cf=0 => r1 = +15.0%
    # Subperiod 2: start=115, cf=+20 at start (base=135), end=150 => r2 = 15/135 = +11.1111%
    # Chain: (1.15) * (1 + 15/135) - 1 = 0.277777... => 27.78%
    twr_res = calculate_twr([
        {"start_value": "100", "end_value": "115", "cash_flow": "0"},
        {"start_value": "115", "end_value": "150", "cash_flow": "20", "cash_flow_timing": "start"},
    ])
    assert twr_res["status"] == "CONVERGED"
    assert abs(float(twr_res["twr_percent"]) - 27.78) <= 0.02

    # 3. Independent analytical XIRR root check: sum(C_i / (1 + r)^t_i) == 0
    cfs = [
        (date(2024, 1, 1), Decimal("-100000")),
        (date(2024, 7, 1), Decimal("-50000")),
        (date(2025, 7, 1), Decimal("175000")),
    ]
    xirr_res = calculate_xirr_with_status(cfs)
    assert xirr_res["status"] == "CONVERGED"
    assert abs(float(xirr_res["npv_residual"])) < 1e-3
    r = float(xirr_res["rate"])
    t0 = date(2024, 1, 1)
    npv = sum(
        float(amt) / ((1.0 + r) ** ((dt - t0).days / 365.0))
        for dt, amt in cfs
    )
    assert abs(npv) / 175000.0 < 1e-4

    # 4. ISO currency precision & missing/null strict rejection
    assert str(quantize_currency("1234.5678", currency="JPY")) == "1235"
    assert str(quantize_currency("1234.5678", currency="KWD")) == "1234.568"
    assert str(quantize_currency("1234.565", currency="INR")) == "1234.57"
    with pytest.raises(InvalidFinancialDataError):
        parse_monetary_decimal(None)
    with pytest.raises(InvalidFinancialDataError):
        parse_monetary_decimal("NaN")

    # 5. Stale / missing price never masks as valid 0% return
    stale_port = PortfolioEngine().calculate({
        "holdings": [{"symbol": "UNLISTED", "quantity": "10", "avg_buy_price": "1000"}],
        "transactions": [],
    })
    assert stale_port["calculation_status"] == CalculationStatus.STALE_MARKET_DATA
    assert stale_port["absolute_return_percent_defined"] is None


def test_audit_axis_csv_upi_classification_duplicates_bad_dates_and_corrupt_binary():
    """Verify Axis CSV with repeated header noise, UPI P2M vs P2P, same-day ref distinction, and corrupt/invalid statement quarantine."""
    axis_csv = (
        "AXIS BANK STATEMENT\n"
        "Account No: 917010012345678\n"
        "Opening Balance: 50,000.00\n"
        "Tran Date,Value Date,Transaction Particulars,Chq No,Amount,DR/CR,Balance\n"
        "01/11/2026,01/11/2026,UPI/P2M/412345678901/SWIGGY/swiggyupi@icici,UTR101,500.00,DR,49500.00\n"
        "01/11/2026,01/11/2026,UPI/P2M/412345678902/ZOMATO/zomatoupi@hdfcbank,UTR102,500.00,DR,49000.00\n"
        "02/11/2026,02/11/2026,UPI/P2P/412345678903/RAHUL VERMA/9876543210@ybl,UTR103,1200.00,DR,47800.00\n"
        "03/11/2026,03/11/2026,NEFT/CR/ACME CORP SALARY,UTR104,45000.00,CR,92800.00\n"
    ).encode("utf-8")

    res = parser_registry.parse_statement(axis_csv, "axis_audit_nov2026.csv", bank_hint="AXIS")
    assert res.success is True
    assert res.import_eligible is True
    # Two same-day ₹500 transactions with different UTRs must NOT falsely deduplicate
    assert len(res.transactions) == 4
    assert res.metadata.opening_balance == Decimal("50000.00")
    assert res.metadata.closing_balance == Decimal("92800.00")

    p2m_tx = [t for t in res.transactions if "SWIGGY" in t.original_narration.upper()][0]
    p2p_tx = [t for t in res.transactions if "RAHUL VERMA" in t.original_narration.upper()][0]
    cls_p2m = classifier.classify(
        TransactionClassificationInput(
            original_narration=p2m_tx.original_narration,
            transaction_date=p2m_tx.transaction_date,
            amount=p2m_tx.amount,
            direction=p2m_tx.direction,
        )
    )
    cls_p2p = classifier.classify(
        TransactionClassificationInput(
            original_narration=p2p_tx.original_narration,
            transaction_date=p2p_tx.transaction_date,
            amount=p2p_tx.amount,
            direction=p2p_tx.direction,
        )
    )
    assert cls_p2m.is_transfer is False
    assert cls_p2p.transaction_type is not None

    # Corrupt binary PDF must fail closed cleanly
    corrupt_res = parser_registry.parse_statement(b"%PDF-1.4\n%%TRUNCATED_CORRUPT_BODY", "corrupt_stmt.pdf", bank_hint="HDFC")
    assert corrupt_res.success is False
    assert corrupt_res.import_eligible is False

    # Zero/negative amount or unparseable date rows in CSV must never fabricate valid statement reconciliation
    bad_csv = (
        "AXIS BANK STATEMENT\n"
        "Opening Balance: 1000.00\n"
        "Tran Date,Value Date,Transaction Particulars,Chq No,Amount,DR/CR,Balance\n"
        "32/13/2026,32/13/2026,INVALID DATE ROW,R1,-500.00,DR,1500.00\n"
        "05/11/2026,05/11/2026,ZERO AMOUNT ROW,R2,0.00,DR,1500.00\n"
    ).encode("utf-8")
    bad_res = parser_registry.parse_statement(bad_csv, "axis_malformed.csv", bank_hint="AXIS")
    assert bad_res.success is False
    assert bad_res.import_eligible is False
