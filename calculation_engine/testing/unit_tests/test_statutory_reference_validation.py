"""
Independent Statutory, Broker Contract-Note & Indian Bank Reference Validation Suite.

Covers real-world reference calculations across:
1. Indian FD Cumulative Quarterly Compounding vs Monthly/Quarterly/Annual Non-Cumulative Payouts & Premature Penalty
2. Corporate Actions: Demerger Sec 49(2C) + Resulting Security Sec 2(42A) tacking, Merger Sec 47(vii)/49(1) carryover
3. Indian Statutory Capital Gains: AY 2024-25 vs 2025-26/2026-27 rates, Sec 70 STCL/LTCL set-off asymmetry, Sec 115BBH VDA, Surcharge Marginal Relief + 15% Equity Cap
4. Date-effective NSE/Zerodha F&O statutory charges (Pre-Oct 2024, Oct 1 2024 SEBI True-to-Label, Apr 1 2026 Finance Act 2026)
"""

from decimal import Decimal
from calculation_engine.modules.fixed_income_engine import (
    calculate_fd_maturity,
    calculate_fd_premature_withdrawal,
)
from calculation_engine.modules.fno_engine import (
    calculate_icai_fno_turnover,
    calculate_zerodha_charges,
    evaluate_fno_portfolio,
    resolve_fno_stt_schedule,
)
from calculation_engine.modules.investment_engine import InvestmentEngine
from calculation_engine.modules.tax_engine import TaxEngine


def test_fd_bank_product_conventions_reference_cases():
    # Reference 1: SBI / HDFC 3-Year Cumulative Quarterly FD of Rs 10,00,000 @ 7.25% p.a. (1095 days)
    # Formula: A = 1000000 * (1 + 0.0725/4)^(4*3) = 1240546.99 (rounded half-up to paise)
    cum = calculate_fd_maturity(1_000_000, 7.25, 1095, compounding_frequency=4, payout_method="CUMULATIVE")
    assert cum["compounding_applied"] is True
    assert cum["maturity_value"] == 1240546.99
    assert cum["interest_earned"] == 240546.99

    # Reference 2: Monthly Non-Cumulative Income FD of Rs 10,00,000 @ 7.25% p.a. for 3 years
    # Periodic monthly payout = (10,00,000 * 7.25%) / 12 = 6041.67; principal returned intact = 10,00,000
    monthly = calculate_fd_maturity(1_000_000, 7.25, 1095, compounding_frequency=4, payout_method="MONTHLY_PAYOUT")
    assert monthly["compounding_applied"] is False
    assert monthly["maturity_value"] == 1_000_000.0
    assert monthly["periodic_payout_amount"] == 6041.67
    assert monthly["interest_earned"] == 217500.0

    # Reference 3: Quarterly Non-Cumulative FD payout = (10,00,000 * 7.25%) / 4 = 18125.00
    quarterly = calculate_fd_maturity(1_000_000, 7.25, 1095, compounding_frequency=4, payout_method="QUARTERLY_PAYOUT")
    assert quarterly["compounding_applied"] is False
    assert quarterly["periodic_payout_amount"] == 18125.0
    assert quarterly["maturity_value"] == 1_000_000.0

    # Reference 4: Premature closure after 365 days with 1.00% penalty on 7.25% => 6.25% effective
    prem = calculate_fd_premature_withdrawal(
        principal=1_000_000,
        contracted_rate_pct=7.25,
        penalty_pct=1.0,
        elapsed_days=365,
        total_tenure_days=1095,
        compounding_frequency=4,
    )
    assert prem["effective_rate_pct"] == 6.25
    # 10,00,000 * (1 + 0.0625/4)^4 = 10,63,980.16
    assert prem["premature_value"] == 1063980.16


def test_demerger_and_merger_holding_period_and_cost_allocation_statutory():
    # Statutory Sec 49(2C)/(2D) + Sec 2(42A) reference test:
    # Original buy: 100 shares of PARENT on 2023-01-10 @ 1000 = 1,00,000
    # Demerger on 2025-02-01 with 30% cost allocated to resulting company RESULT_CO (cost_split_ratio=0.30)
    # -> PARENT retains 70% = 70,000 (700/share)
    # -> RESULT_CO receives 100 shares (`DEMERGER_IN`) with cost = 30,000 (300/share) & original_acquisition_date = 2023-01-10
    # Sell 50 shares of RESULT_CO on 2025-06-15 @ 450 = 22,500 proceeds (only 4.5 months after demerger, >28 months after original buy!)
    # Must classify as LTCG (holding_days = 887 >= 365), gain = 22,500 - (50 * 300) = 7,500
    txs = [
        {"symbol": "PARENT", "type": "BUY", "quantity": 100, "price": 1000, "amount": 100000, "transaction_date": "2023-01-10"},
        {"symbol": "PARENT", "type": "DEMERGER", "cost_split_ratio": 0.30, "transaction_date": "2025-02-01"},
        {
            "symbol": "RESULT_CO",
            "type": "DEMERGER_IN",
            "quantity": 100,
            "price": 300,
            "amount": 30000,
            "transaction_date": "2025-02-01",
            "original_acquisition_date": "2023-01-10",
        },
        {"symbol": "RESULT_CO", "type": "SELL", "quantity": 50, "price": 450, "amount": 22500, "transaction_date": "2025-06-15"},
    ]
    tax = TaxEngine().calculate({"assessment_year": "2026-27", "transactions": txs})
    assert tax["realized"]["equityLtcgGain"] == 7500.0
    assert tax["realized"]["equityStcgGain"] == 0.0

    # Sec 47(vii) Amalgamation: OLD_CO merged into NEW_CO (100 shares @ 500 = 50,000 carried over)
    merger_txs = [
        {"symbol": "OLD_CO", "type": "BUY", "quantity": 100, "price": 500, "amount": 50000, "transaction_date": "2022-05-01"},
        {"symbol": "OLD_CO", "type": "MERGER_OUT", "quantity": 100, "transaction_date": "2025-01-15"},
        {
            "symbol": "NEW_CO",
            "type": "MERGER_IN",
            "quantity": 50,
            "price": 1000,
            "amount": 50000,
            "transaction_date": "2025-01-15",
            "original_acquisition_date": "2022-05-01",
        },
        {"symbol": "NEW_CO", "type": "SELL", "quantity": 50, "price": 1400, "amount": 70000, "transaction_date": "2025-07-01"},
    ]
    inv = InvestmentEngine().calculate({"holdings": [], "transactions": merger_txs})
    assert Decimal(str(inv["total_realized_pnl"])) == Decimal("20000.00")

    tax_m = TaxEngine().calculate({"assessment_year": "2026-27", "transactions": merger_txs})
    assert tax_m["realized"]["equityLtcgGain"] == 20000.0
    assert tax_m["realized"]["equityStcgGain"] == 0.0


def test_statutory_indian_cap_gains_setoff_and_vda_isolation():
    engine = TaxEngine()
    # Sec 70 Set-off asymmetry:
    # - Equity LTCG = +2,00,000
    # - Equity LTCL = -50,000 -> reduces LTCG to +1,50,000; CANNOT offset STCG
    # - Equity STCG = +1,00,000 -> stays +1,00,000 (if LTCL were -2,50,000, excess -50,000 still CANNOT offset STCG!)
    # - Crypto VDA gain = +50,000, loss = -30,000 -> Sec 115BBH disallows loss setoff; taxable crypto = +50,000 @ 31.2% = 15,600
    res = engine.calculate(
        {
            "assessment_year": "2025-26",
            "realized_trades": [
                {"symbol": "A", "asset_class": "equity", "gain": 200000, "holding_days": 500, "sell_date": "2024-09-01"},
                {"symbol": "B", "asset_class": "equity", "gain": -250000, "holding_days": 500, "sell_date": "2024-09-10"},
                {"symbol": "C", "asset_class": "equity", "gain": 100000, "holding_days": 90, "sell_date": "2024-09-15"},
                {"symbol": "BTC", "asset_class": "crypto", "gain": 50000, "holding_days": 100, "sell_date": "2024-09-20"},
                {"symbol": "ETH", "asset_class": "crypto", "gain": -30000, "holding_days": 100, "sell_date": "2024-09-25"},
            ],
        }
    )
    # Net equity LTCG <= 0 -> 0 taxable; STCG remains full 1,00,000 @ 20% = 20,000
    assert res["realized"]["equityLtcgTax"] == 0.0
    assert res["realized"]["equityStcgGain"] == 100000.0
    assert res["realized"]["equityStcgTax"] == 20000.0
    # Crypto VDA: 50,000 * 31.2% = 15,600
    assert res["realized"]["cryptoTax"] == 15600.0


def test_fno_date_effective_statutory_and_exchange_charge_validation():
    # Turnover: 100 qty * 200 = 20,000 (Options SELL); 50 qty * 24,000 = 12,00,000 (Futures SELL)
    # 1. Pre-Oct 1, 2024:
    #    OPT exchange = 20,000 * 0.000495 = 9.90, STT = 20,000 * 0.000625 = 12.50
    #    FUT exchange = 12,00,000 * 0.000019 = 22.80, STT = 12,00,000 * 0.000125 = 150.00
    pre_opt = calculate_zerodha_charges("CE", "SELL", 100, 200, trade_date="2024-09-15")
    pre_fut = calculate_zerodha_charges("FUT", "SELL", 50, 24000, trade_date="2024-09-15")
    assert resolve_fno_stt_schedule("2024-09-15")["version"] == "PRE_OCT_2024"
    assert pre_opt["exchange_charges"] == Decimal("9.90")
    assert pre_opt["stt"] == Decimal("12.50")
    assert pre_fut["exchange_charges"] == Decimal("22.80")
    assert pre_fut["stt"] == Decimal("150.00")

    # 2. Oct 1, 2024 - Mar 31, 2026 (SEBI True-to-Label + Finance (No. 2) Act 2024):
    #    OPT exchange = 20,000 * 0.0003503 = 7.01, STT = 20,000 * 0.0010 = 20.00
    #    FUT exchange = 12,00,000 * 0.0000173 = 20.76, STT = 12,00,000 * 0.0002 = 240.00
    mid_opt = calculate_zerodha_charges("CE", "SELL", 100, 200, trade_date="2025-06-15")
    mid_fut = calculate_zerodha_charges("FUT", "SELL", 50, 24000, trade_date="2025-06-15")
    assert mid_opt["exchange_charges"] == Decimal("7.01")
    assert mid_opt["stt"] == Decimal("20.00")
    assert mid_fut["exchange_charges"] == Decimal("20.76")
    assert mid_fut["stt"] == Decimal("240.00")

    # 3. Apr 1, 2026+ (Finance Act 2026 STT + SEBI True-to-Label exchange):
    #    OPT exchange = 7.01, STT = 20,000 * 0.0015 = 30.00
    #    FUT exchange = 20.76, STT = 12,00,000 * 0.0005 = 600.00
    #    SEBI = 12,00,000 * 0.000001 = 1.20; GST = 18% of (20 + 20.76 + 1.20 = 41.96) = 7.55
    cur_opt = calculate_zerodha_charges("CE", "SELL", 100, 200, trade_date="2026-06-15")
    cur_fut = calculate_zerodha_charges("FUT", "SELL", 50, 24000, trade_date="2026-06-15")
    assert cur_opt["exchange_charges"] == Decimal("7.01")
    assert cur_opt["stt"] == Decimal("30.00")
    assert cur_fut["exchange_charges"] == Decimal("20.76")
    assert cur_fut["stt"] == Decimal("600.00")
    assert cur_fut["sebi_charges"] == Decimal("1.20")
    assert cur_fut["gst"] == Decimal("7.55")
    assert cur_fut["total_charges"] == Decimal("649.51")  # 20 + 600 + 20.76 + 1.20 + 0 + 7.55

    # 4. Separate gross P&L vs statutory charges via calculate_icai_fno_turnover + duplicate execution protection in evaluate_fno_portfolio
    turn = calculate_icai_fno_turnover(
        [
            {
                "instrument_type": "FUT",
                "side": "BUY",
                "quantity": 50,
                "entry_price": 24000,
                "exit_price": 24200,
                "trade_date": "2026-06-15",
            }
        ]
    )
    assert Decimal(turn["gross_pnl"]) == Decimal("10000.00")
    assert Decimal(turn["total_charges"]) > Decimal("700.00")
    assert Decimal(turn["net_pnl"]) == Decimal("10000.00") - Decimal(turn["total_charges"])

    port = evaluate_fno_portfolio(
        positions=[
            {
                "id": "p1",
                "symbol": "NIFTY",
                "instrument_type": "FUT",
                "side": "BUY",
                "quantity": 0,
                "avg_entry_price": 24000,
                "status": "CLOSED",
                "realized_pnl": 10000,
            }
        ],
        executions=[
            {"execution_id": "ex-1", "position_id": "p1", "instrument_type": "FUT", "side": "BUY", "quantity": 50, "price": 24000},
            {"execution_id": "ex-1", "position_id": "p1", "instrument_type": "FUT", "side": "BUY", "quantity": 50, "price": 24000},
        ],
    )
    assert port["reconciliation"]["duplicate_executions_skipped"] == 1
