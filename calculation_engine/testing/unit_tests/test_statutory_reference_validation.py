"""
Independent Statutory, Broker Contract-Note & Indian Bank Reference Validation Suite.

Covers real-world reference calculations across:
1. Indian FD Cumulative Quarterly Compounding vs Monthly/Quarterly/Annual Non-Cumulative Payouts & Premature Penalty
2. Corporate Actions: Demerger Sec 49(2C) + Resulting Security Sec 2(42A) tacking, Merger Sec 47(vii)/49(1) carryover
3. Indian Statutory Capital Gains: AY 2024-25 vs 2025-26/2026-27 rates, Sec 70 STCL/LTCL set-off asymmetry, Sec 115BBH VDA, Surcharge Marginal Relief + 15% Equity Cap
4. Date-effective NSE/Zerodha F&O statutory charges (Pre-Oct 2024, Oct 1 2024 SEBI True-to-Label, Apr 1 2026 Finance Act 2026)
"""

from datetime import date
from decimal import Decimal
import pytest
from calculation_engine.core.exceptions import CalculationEngineException
from calculation_engine.modules.fixed_income_engine import (
    calculate_accrued_interest,
    calculate_fd_maturity,
    calculate_fd_premature_withdrawal,
)
from calculation_engine.modules.wealth_modules_engine import (
    analyze_insurance,
    analyze_real_estate,
    analyze_retirement,
)
from calculation_engine.modules.wealth_forecast_engine import (
    _remaining_tenure_after_prepayment,
    forecast_wealth_scenarios,
    simulate_what_if_scenario,
)
from calculation_engine.modules.goal_engine import (
    GoalPlanningEngine,
    _decimal_inflation_adjusted_target,
    _solve_exact_fixed_sip_dec,
    _solve_step_up_initial_sip_dec,
)
from calculation_engine.modules.portfolio_engine import (
    _exact_calendar_years,
    calculate_cagr,
    calculate_twr,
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


def test_zerodha_round_trip_contract_note_parity_and_brokerage_caps():
    # Contract note verification: NIFTY 100 qty CE BUY @ 150, SELL @ 200 on 2025-06-15
    # BUY turnover = 15,000:
    #   Brokerage = min(20, 0.03% of 15,000) = 4.50
    #   STT = 0.00
    #   Exchange = 15,000 * 0.0003503 = 5.25
    #   SEBI = 15,000 * 0.000001 = 0.02
    #   Stamp duty (BUY 0.003% Options) = 15,000 * 0.00003 = 0.45
    #   GST = 18% * (4.50 + 5.25 + 0.02 = 9.77) = 1.76
    #   BUY Total Charges = 11.98
    buy_leg = calculate_zerodha_charges("CE", "BUY", 100, 150, trade_date="2025-06-15")
    assert buy_leg["brokerage"] == Decimal("4.50")
    assert buy_leg["stt"] == Decimal("0.00")
    assert buy_leg["exchange_charges"] == Decimal("5.25")
    assert buy_leg["sebi_charges"] == Decimal("0.02")
    assert buy_leg["stamp_duty"] == Decimal("0.45")
    assert buy_leg["gst"] == Decimal("1.76")
    assert buy_leg["total_charges"] == Decimal("11.98")

    # SELL turnover = 20,000: brokerage = 6.00, STT = 20.00, exchange = 7.01, SEBI = 0.02, GST = 18%*(13.03)=2.35 => 35.38
    sell_leg = calculate_zerodha_charges("CE", "SELL", 100, 200, trade_date="2025-06-15")
    assert sell_leg["brokerage"] == Decimal("6.00")
    assert sell_leg["stt"] == Decimal("20.00")
    assert sell_leg["exchange_charges"] == Decimal("7.01")
    assert sell_leg["sebi_charges"] == Decimal("0.02")
    assert sell_leg["stamp_duty"] == Decimal("0.00")
    assert sell_leg["gst"] == Decimal("2.35")
    assert sell_leg["total_charges"] == Decimal("35.38")

    # Large order (turnover 80,000 -> 0.03% = 24, capped at flat Rs 20)
    capped_leg = calculate_zerodha_charges("CE", "BUY", 400, 200, trade_date="2025-06-15")
    assert capped_leg["brokerage"] == Decimal("20.00")

    turn = calculate_icai_fno_turnover(
        [
            {"instrument_type": "CE", "side": "BUY", "quantity": 100, "entry_price": 150, "exit_price": 200, "trade_date": "2025-06-15"},
        ]
    )
    assert Decimal(turn["gross_pnl"]) == Decimal("5000.00")
    assert Decimal(turn["total_charges"]) == Decimal("47.36")
    assert Decimal(turn["net_pnl"]) == Decimal("4952.64")
    assert Decimal(turn["total_turnover"]) == Decimal("5000.00")


def test_income_tax_slabs_87a_marginal_relief_and_surcharge_reference():
    engine = TaxEngine()
    # Case 1: AY 2026-27 (FY 2025-26) Budget 2025 New Regime:
    # Gross salary 12,75,000 - 75,000 std ded = 12,00,000 taxable -> 0 tax u/s 87A
    res_12l = engine.compare_regimes(Decimal("1275000"), assessment_year="2026-27")
    assert res_12l["newRegime"]["taxableIncome"] == 1200000.0
    assert res_12l["newRegime"]["taxAfterRebate"] == 0.0
    assert res_12l["newRegime"]["totalTax"] == 0.0

    # Case 2: Sec 87A marginal relief cliff: Gross 12,85,000 -> taxable 12,10,000
    # Slab tax on 12.1L = 4L@0 + 4L@5%(20k) + 4L@10%(40k) + 10k@15%(1.5k) = 61,500
    # Marginal relief caps normal tax to excess over 12L = 10,000 (+4% cess = 10,400)
    res_cliff = engine.compare_regimes(Decimal("1285000"), assessment_year="2026-27")
    assert res_cliff["newRegime"]["baseIncomeTax"] == 61500.0
    assert res_cliff["newRegime"]["section87aMarginalRelief"] == 51500.0
    assert res_cliff["newRegime"]["taxAfterRebate"] == 10000.0
    assert res_cliff["newRegime"]["cess"] == 400.0
    assert res_cliff["newRegime"]["totalTax"] == 10400.0

    # Case 3: Surcharge > 50L marginal relief + 15% cap on Equity Sec 112A/111A
    # Normal income 50,00,000 + Equity STCG 2,00,000 (total 52,00,000 > 50L -> 10% surcharge)
    sur = engine.calculate_surcharge_with_marginal_relief(
        taxable_income=Decimal("5200000"),
        normal_income=Decimal("5000000"),
        equity_stcg_income=Decimal("200000"),
        is_new_regime=True,
        assessment_year="2026-27",
    )
    assert sur["normalSurchargeRate"] == 0.1
    assert sur["equitySurchargeRate"] == 0.1
    assert sur["surcharge"] > 0.0
    assert sur["totalTaxWithSurchargeAndCess"] > sur["normalTax"] + sur["equitySpecialTax"]


def test_decimal_precision_across_fixed_income_and_wealth_engines():
    # Sub-cent precision test (avoids 0.1 + 0.2 binary float drift on large aggregates)
    accrued = calculate_accrued_interest(100000.0, 8.25, date(2026, 1, 1), date(2026, 4, 1), 2, day_count="30_360")
    assert accrued["accrued_interest"] == 2062.5

    re = analyze_real_estate({
        "properties": [
            {"name": "P1", "purchase_cost": "10000000.10", "current_valuation": "12500000.20", "outstanding_loan": "2500000.05", "monthly_rental_income": "35000.05", "monthly_maintenance_expense": "2500.02"},
            {"name": "P2", "purchase_cost": "5000000.20", "current_valuation": "6000000.10", "outstanding_loan": "0", "monthly_rental_income": "15000.05", "monthly_maintenance_expense": "1000.01"},
        ]
    })
    assert re["total_purchase_cost"] == 15000000.30
    assert re["total_current_valuation"] == 18500000.30
    assert re["total_outstanding_loan"] == 2500000.05
    assert re["net_real_estate_equity"] == 16000000.25

    ins = analyze_insurance({
        "annual_income": 2400000,
        "dependents_count": 2,
        "policies": [
            {"policy_name": "Term", "policy_type": "TERM", "coverage_amount": "20000000.10", "annual_premium": "1500.10", "premium_frequency": "MONTHLY"},
            {"policy_name": "Health", "policy_type": "HEALTH", "coverage_amount": "1500000.20", "annual_premium": "18000.10", "premium_frequency": "ANNUAL"},
        ],
    })
    assert ins["total_annual_premium"] == 36001.30

    ret = analyze_retirement({"current_age": 30, "retirement_age": 60, "epf_balance": 500000, "monthly_epf_contribution": 15000})
    assert ret["projected_total_corpus_at_retirement"] > 500000

    wf = forecast_wealth_scenarios({"current_net_worth": 1000000, "current_investments": 800000, "monthly_investment": 25000, "horizon_years": 10})
    assert wf["summary"]["base_case_end_nominal"] > 1000000


def test_fixed_income_decimal_boundary_and_validation():
    # Unrounded Decimal subtraction avoids 2-step rounding drift on premature withdrawal penalty
    prem_180 = calculate_fd_premature_withdrawal(
        principal=Decimal("100000.55"),
        contracted_rate_pct=Decimal("7.25"),
        penalty_pct=Decimal("1.00"),
        elapsed_days=180,
        total_tenure_days=365,
        compounding_frequency=4,
    )
    assert prem_180["effective_rate_pct"] == 6.25
    # Verify exact consistency with independent unrounded Decimal computation
    p = Decimal("100000.55")
    t = Decimal(180) / Decimal(365)
    c_raw = p * ((Decimal("1") + Decimal("0.0725") / Decimal(4)) ** (Decimal(4) * t))
    e_raw = p * ((Decimal("1") + Decimal("0.0625") / Decimal(4)) ** (Decimal(4) * t))
    expected_foregone = float((c_raw - e_raw).quantize(Decimal("0.01")))
    assert prem_180["penalty_foregone_interest"] == expected_foregone

    # Large principal (Rs 100 Cr + 0.05) preserves paisa accuracy
    large_fd = calculate_fd_maturity(Decimal("1000000000.05"), Decimal("7.00"), 365, compounding_frequency=4)
    assert large_fd["interest_earned"] > 70000000.0

    # Zero and negative principals return clean zeroed schedules (1:1 TS parity)
    for non_positive in (0, -1000):
        zero_fd = calculate_fd_maturity(non_positive, 7.25, 365)
        assert zero_fd["maturity_value"] == 0.0
        assert zero_fd["interest_earned"] == 0.0
        neg_prem = calculate_fd_premature_withdrawal(non_positive, 7.25, 1.0, 180, 365)
        assert neg_prem["premature_value"] == 0.0
        assert neg_prem["penalty_foregone_interest"] == 0.0

    neg_accrued = calculate_accrued_interest(100000, -5.0, date(2026, 1, 1), date(2026, 4, 1))
    assert neg_accrued["accrued_interest"] == 0.0

    # Non-finite monetary inputs must fail loudly via CalculationEngineException (strict Decimal guard)
    for bad_val in (float("nan"), float("inf")):
        with pytest.raises((CalculationEngineException, ValueError)):
            calculate_fd_maturity(bad_val, 7.25, 365)
        with pytest.raises((CalculationEngineException, ValueError)):
            calculate_fd_premature_withdrawal(100000, bad_val, 1.0, 180, 365)
        with pytest.raises((CalculationEngineException, ValueError)):
            calculate_accrued_interest(bad_val, 7.25, date(2026, 1, 1), date(2026, 4, 1))


def test_decimal_precision_in_prepayment_and_goal_engines():
    # Pure Decimal loan prepayment trajectory preserves sub-paisa precision
    prep = _remaining_tenure_after_prepayment(
        Decimal("2500000.55"),
        Decimal("8.75"),
        Decimal("31250.25"),
        Decimal("400000.15"),
        120,
    )
    assert prep["new_principal"] == 2100000.40
    assert 0 < prep["new_tenure_months"] < 120
    assert prep["months_saved"] > 0
    assert prep["interest_saved"] > 0

    sim = simulate_what_if_scenario({
        "liquid_cash": Decimal("600000"),
        "invested_market_assets": Decimal("1200000"),
        "monthly_income": Decimal("180000"),
        "monthly_expense": Decimal("75000"),
        "loan_principal": Decimal("1000000"),
        "loan_interest_rate_pct": Decimal("9.0"),
        "loan_remaining_months": 60,
        "loan_prepayment_amount": Decimal("200000"),
    })
    assert sim["loan_prepayment_impact"]["new_principal"] == 800000.0
    assert sim["loan_prepayment_impact"]["months_saved"] > 0

    # Pure Decimal inflation target matches exact compound formula
    adj = _decimal_inflation_adjusted_target(Decimal("1000000.50"), Decimal("7.50"), 120)
    expected_adj = (Decimal("1000000.50") * ((Decimal("1.075").ln() * Decimal("10")).exp())).quantize(Decimal("0.01"))
    assert adj == expected_adj
    goal_res = GoalPlanningEngine().calculate({
        "target_amount": 1000000.50,
        "current_amount": 100000,
        "months_remaining": 120,
        "inflation_rate_pct": 7.5,
        "expected_return_pct": 12.0,
        "random_seed": 7,
    })
    assert goal_res["inflation_adjusted_target"] == float(expected_adj)


def test_decimal_precision_in_goal_solvers_and_portfolio_annualization():
    # Pure Decimal fixed & step-up SIP solvers preserve fractional-paisa & high-value accuracy
    sip_dec = _solve_exact_fixed_sip_dec(
        Decimal("10000000000.75"),  # Rs 1000 Cr + 75 paise
        Decimal("250000.25"),
        240,
        Decimal("12.0"),
    )
    assert isinstance(sip_dec, Decimal)
    assert sip_dec > Decimal("0")

    # Verify 1-paisa quantized SIP reproduces ₹1000 Cr target within exact half-paisa annuity-due quantization bound
    monthly_r = Decimal("0.01")
    fv_check = Decimal("250000.25") * ((Decimal("1") + monthly_r) ** 240)
    annuity_due_factor = ((((Decimal("1") + monthly_r) ** 240) - Decimal("1")) / monthly_r) * (Decimal("1") + monthly_r)
    fv_check += sip_dec * annuity_due_factor
    assert abs(fv_check - Decimal("10000000000.75")) <= (Decimal("0.005") * annuity_due_factor + Decimal("0.01"))

    # Zero return rate solver branch (pure linear division, no div-by-zero)
    zero_rate_sip = _solve_exact_fixed_sip_dec(
        Decimal("123456.789"),
        Decimal("23456.789"),
        10,
        Decimal("0"),
    )
    assert zero_rate_sip == Decimal("10000.00")

    # Already achieved goal returns 0
    achieved_sip = _solve_exact_fixed_sip_dec(Decimal("100000"), Decimal("150000"), 60, Decimal("10"))
    assert achieved_sip == Decimal("0.00")

    # Step-up SIP solver with long horizon (360 months) converges accurately in Decimal
    step_up_sip = _solve_step_up_initial_sip_dec(
        Decimal("50000000.50"),
        Decimal("500000"),
        360,
        Decimal("11.5"),
        Decimal("8.0"),
    )
    assert isinstance(step_up_sip, Decimal)
    assert step_up_sip > Decimal("0")

    # Step-up 0% annual step-up matches fixed SIP solver closely
    step_zero = _solve_step_up_initial_sip_dec(
        Decimal("5000000"),
        Decimal("100000"),
        120,
        Decimal("12.0"),
        Decimal("0"),
    )
    fixed_same = _solve_exact_fixed_sip_dec(
        Decimal("5000000"),
        Decimal("100000"),
        120,
        Decimal("12.0"),
    )
    assert abs(step_zero - fixed_same) <= Decimal("0.05")

    # Negative inputs in GoalPlanningEngine fail loudly instead of propagating negative math
    with pytest.raises((CalculationEngineException, ValueError)):
        GoalPlanningEngine().calculate({
            "target_amount": -1000,
            "current_amount": 0,
            "months_remaining": 12,
            "expected_return_pct": 10,
        })

    # Portfolio CAGR & TWR pure Decimal annualization across leap year (2024: 366 days)
    exact_yr = _exact_calendar_years(date(2024, 1, 1), date(2025, 1, 1))
    assert exact_yr == Decimal("1")

    cagr = calculate_cagr(Decimal("100000000.00"), Decimal("121000000.00"), Decimal("2"))
    assert cagr is not None
    assert abs(cagr - Decimal("0.10")) < Decimal("0.000001")

    twr_res = calculate_twr(
        [
            {"start_date": "2024-01-01", "end_date": "2024-07-01", "period_return": 0.10},
            {"start_date": "2024-07-01", "end_date": "2025-01-01", "period_return": 0.10},
        ],
        annualize=True,
    )
    assert twr_res["status"] == "CONVERGED"
    assert isinstance(twr_res["twr_rate"], Decimal)
    assert twr_res["twr_rate"] == Decimal("0.2100")
    assert twr_res["annualized_twr_rate"] == Decimal("0.2100")
