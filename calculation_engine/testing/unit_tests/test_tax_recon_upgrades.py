"""
Unit Tests for TaxEngine & ReconciliationEngine Upgrades:
- Surcharge + Marginal Relief Engine (10/15/25/37% slabs, 25% New cap, 15% Equity 111A/112A cap)
- Advance Tax Quarterly Schedule & Section 234C Interest
- Tax-Gain Harvesting Optimizer (Section 112A ₹1.25L Annual Exemption)
- Old vs New Regime Breakeven Deduction Solver
- Reconciliation: Cross-Statement Balance Continuity, Benford's Law Screen, Lot-Holding Parity
"""

import math
from datetime import datetime, timedelta
from decimal import Decimal

from calculation_engine.modules.tax_engine import TaxEngine
from calculation_engine.modules.reconciliation_engine import ReconciliationEngine


# ---------------------------------------------------------------------------
# 1. Surcharge + Marginal Relief Engine
# ---------------------------------------------------------------------------

def test_surcharge_slabs_15pct_equity_cap_and_marginal_relief():
    engine = TaxEngine()

    # 1. Below 50L -> 0% surcharge
    res_low = engine.calculate_surcharge_with_marginal_relief(
        taxable_income=5_000_000,
        is_new_regime=True,
        assessment_year="2027-2028",
    )
    assert res_low["surcharge"] == 0.0
    assert res_low["normalSurchargeRate"] == 0.0

    # 2. Marginal relief just above 50L (51L normal income, New Regime AY 2027-28)
    # Tax(50L) = 10,80,000; Tax(51L) = 11,10,000; Nominal 10% surcharge = 1,11,000 -> total 12,21,000
    # Max payable = 10,80,000 + 1,00,000 = 11,80,000 -> Relief = 41,000, Surcharge = 70,000
    res_51l = engine.calculate_surcharge_with_marginal_relief(
        taxable_income=5_100_000,
        is_new_regime=True,
        assessment_year="2027-2028",
    )
    assert res_51l["normalSurchargeRate"] == 0.10
    assert res_51l["surchargeMarginalRelief"] == 41000.0
    assert res_51l["surcharge"] == 70000.0

    # 3. > 2Cr to 5Cr: normal income 2.5Cr (25%) + Equity STCG 50L + Equity LTCG 50L (both capped at 15%!)
    res_3_5cr = engine.calculate_surcharge_with_marginal_relief(
        taxable_income=35_000_000,
        normal_income=25_000_000,
        equity_stcg_income=5_000_000,
        equity_ltcg_taxable=5_000_000,
        is_new_regime=True,
        assessment_year="2027-2028",
    )
    assert res_3_5cr["normalSurchargeRate"] == 0.25
    assert res_3_5cr["equitySurchargeRate"] == 0.15
    assert res_3_5cr["capApplied"] is True
    # Special tax = 50L * 20% + 50L * 12.5% = 10,00,000 + 6,25,000 = 16,25,000
    assert res_3_5cr["equitySpecialTax"] == 1625000.0

    # 4. Total income > 2Cr ONLY because of equity gains (normal 1.5Cr <= 2Cr, equity STCG 1Cr) -> BOTH capped at 15%!
    res_eq_pushed = engine.calculate_surcharge_with_marginal_relief(
        taxable_income=25_000_000,
        normal_income=15_000_000,
        equity_stcg_income=10_000_000,
        is_new_regime=True,
        assessment_year="2027-2028",
    )
    assert res_eq_pushed["normalSurchargeRate"] == 0.15
    assert res_eq_pushed["equitySurchargeRate"] == 0.15
    assert res_eq_pushed["capApplied"] is True

    # 5. > 5Cr: Old Regime 37% vs New Regime 25% cap on normal income, Equity still 15%
    res_old_6cr = engine.calculate_surcharge_with_marginal_relief(
        taxable_income=70_000_000,
        normal_income=60_000_000,
        equity_stcg_income=10_000_000,
        is_new_regime=False,
        assessment_year="2027-2028",
    )
    res_new_6cr = engine.calculate_surcharge_with_marginal_relief(
        taxable_income=70_000_000,
        normal_income=60_000_000,
        equity_stcg_income=10_000_000,
        is_new_regime=True,
        assessment_year="2027-2028",
    )
    assert res_old_6cr["normalSurchargeRate"] == 0.37
    assert res_old_6cr["equitySurchargeRate"] == 0.15
    assert res_new_6cr["normalSurchargeRate"] == 0.25
    assert res_new_6cr["equitySurchargeRate"] == 0.15
    assert res_old_6cr["surcharge"] > res_new_6cr["surcharge"]

    # 6. Marginal relief at 5Cr boundary in Old Regime (normal = 5.01Cr, 25% -> 37% jump)
    res_old_501l = engine.calculate_surcharge_with_marginal_relief(
        taxable_income=50_100_000,
        normal_income=50_100_000,
        is_new_regime=False,
        assessment_year="2027-2028",
    )
    assert res_old_501l["normalSurchargeRate"] == 0.37
    assert res_old_501l["surchargeMarginalRelief"] > 0.0


# ---------------------------------------------------------------------------
# 2. Advance Tax Quarterly Schedule (Sec 234C)
# ---------------------------------------------------------------------------

def test_advance_tax_schedule_sec_234c_and_cg_exemption():
    engine = TaxEngine()

    # 1. Below ₹10,000 net tax after TDS -> advance tax not applicable
    res_exempt = engine.calculate_advance_tax_schedule(
        net_tax_payable=25000,
        tds_tcs_paid=16000,  # net = 9,000 < 10,000
        assessment_year="2027-2028",
    )
    assert res_exempt["isAdvanceTaxApplicable"] is False
    assert res_exempt["netTaxPayable"] == 9000.0
    assert res_exempt["totalInterest234c"] == 0.0

    # 2. Standard 15/45/75/100 installments & shortfall interest (1% * 3m Q1-Q3, 1% * 1m Q4)
    # Net tax = 1,00,000; Paid: Q1=10,000 (req 15k -> short 5k -> 150), Q2=20,000 (cum 30k, req 45k -> short 15k -> 450),
    # Q3=45,000 (cum 75k -> short 0), Q4=15,000 (cum 90k, req 100k -> short 10k -> 1% * 1m = 100)
    res_std = engine.calculate_advance_tax_schedule(
        net_tax_payable=120000,
        tds_tcs_paid=20000,
        advance_tax_paid_by_quarter={"Q1": 10000, "Q2": 20000, "Q3": 45000, "Q4": 15000},
        assessment_year="2027-2028",
    )
    assert res_std["isAdvanceTaxApplicable"] is True
    assert res_std["netTaxPayable"] == 100000.0
    q1, q2, q3, q4 = res_std["quarters"]
    assert q1["cumulativeRequired"] == 15000.0 and q1["shortfall"] == 5000.0 and q1["interest234c"] == 150.0
    assert q2["cumulativeRequired"] == 45000.0 and q2["shortfall"] == 15000.0 and q2["interest234c"] == 450.0
    assert q3["cumulativeRequired"] == 75000.0 and q3["shortfall"] == 0.0 and q3["interest234c"] == 0.0
    assert q4["cumulativeRequired"] == 100000.0 and q4["shortfall"] == 10000.0 and q4["interest234c"] == 100.0
    assert res_std["totalInterest234c"] == 700.0

    # 3. Capital gains realized in Q3 are exempt from Q1/Q2 Sec 234C shortfall penalty
    res_cg = engine.calculate_advance_tax_schedule(
        net_tax_payable=160000,  # 1,00,000 normal + 60,000 CG realized in Q3
        capital_gains_tax_by_quarter={"Q3": 60000},
        advance_tax_paid_by_quarter={"Q1": 15000, "Q2": 30000, "Q3": 75000, "Q4": 40000},
        assessment_year="2027-2028",
    )
    assert res_cg["quarters"][0]["cumulativeRequired"] == 15000.0
    assert res_cg["quarters"][1]["cumulativeRequired"] == 45000.0
    assert res_cg["quarters"][2]["cumulativeRequired"] == 120000.0
    assert res_cg["quarters"][3]["cumulativeRequired"] == 160000.0
    assert res_cg["totalInterest234c"] == 0.0

    # 4. Via TaxEngine.execute with realized trade in Q3
    exec_res = engine.execute({
        "assessment_year": "2026-2027",
        "realized_trades": [
            {
                "symbol": "INFY",
                "asset_class": "equity",
                "buy_date": "2025-07-01",
                "sell_date": "2025-11-10",  # Q3 (Sep 16 - Dec 15)
                "buy_amount": 100000,
                "sell_amount": 200000,  # 1,00,000 STCG -> 20,000 tax
            }
        ],
        "advance_tax_paid_by_quarter": {"Q1": 0, "Q2": 0, "Q3": 15600, "Q4": 5200},
    })
    adv = exec_res["data"]["advanceTaxSchedule"]
    assert adv["quarters"][0]["shortfall"] == 0.0
    assert adv["quarters"][1]["shortfall"] == 0.0
    assert adv["totalInterest234c"] == 0.0


# ---------------------------------------------------------------------------
# 3. Tax-Gain Harvesting Optimizer (Sec 112A ₹1.25L Annual Exemption)
# ---------------------------------------------------------------------------

def test_tax_gain_harvesting_optimizer():
    engine = TaxEngine()
    ltcg_buy = (datetime.now() - timedelta(days=500)).strftime("%Y-%m-%d")
    stcg_buy = (datetime.now() - timedelta(days=100)).strftime("%Y-%m-%d")

    holdings = [
        {
            "id": "h1",
            "symbol": "TCS",
            "asset_class": "equity",
            "buy_date": ltcg_buy,
            "quantity": 500,
            "invested_amount": 1000000.0,  # ₹2,000/sh
            "current_value": 1200000.0,    # ₹2,400/sh -> ₹2,00,000 unrealized LTCG (₹400 gain/sh)
        },
        {
            "id": "h2",
            "symbol": "RELIANCE",
            "asset_class": "equity",
            "buy_date": stcg_buy,          # < 365 days -> ineligible for LTCG harvesting
            "quantity": 100,
            "invested_amount": 200000.0,
            "current_value": 250000.0,
        },
        {
            "id": "h3",
            "symbol": "GOLDBEES",
            "asset_class": "bullion",      # not equity 112A -> ineligible
            "buy_date": ltcg_buy,
            "invested_amount": 100000.0,
            "current_value": 140000.0,
        },
    ]

    # Case A: ₹0 realized LTCG -> full ₹1,25,000 exemption available -> 312.5 shares of TCS
    res_full = engine.analyze_tax_gain_harvesting(
        unrealized_holdings=holdings,
        realized_equity_ltcg=0,
        assessment_year="2027-2028",
    )
    assert res_full["remainingLtcgExemption"] == 125000.0
    assert res_full["tax_free_gain_harvestable"] == 125000.0
    assert res_full["future_tax_saved"] == 15625.0  # 12.5% of 1,25,000
    assert len(res_full["opportunities"]) == 1
    opp = res_full["opportunities"][0]
    assert opp["symbol"] == "TCS"
    assert opp["unitsToHarvest"] == 312.5
    assert opp["sellValueToHarvest"] == 750000.0

    # Case B: ₹50,000 realized LTCG -> ₹75,000 remaining -> 187.5 shares, ₹9,375 future tax saved
    res_partial = engine.analyze_tax_gain_harvesting(
        unrealized_holdings=holdings,
        realized_equity_ltcg=50000,
        assessment_year="2027-2028",
    )
    assert res_partial["remainingLtcgExemption"] == 75000.0
    assert res_partial["tax_free_gain_harvestable"] == 75000.0
    assert res_partial["future_tax_saved"] == 9375.0
    assert res_partial["opportunities"][0]["unitsToHarvest"] == 187.5

    # Case C: Exemption already exhausted via TaxEngine.execute
    exec_exhausted = engine.execute({
        "assessment_year": "2027-2028",
        "realized_trades": [
            {
                "symbol": "INFY",
                "asset_class": "equity",
                "buy_date": "2024-01-01",
                "sell_date": "2026-06-01",
                "buy_amount": 100000,
                "sell_amount": 250000,  # ₹1,50,000 LTCG > ₹1,25,000
            }
        ],
        "unrealized_holdings": holdings,
    })
    tgh = exec_exhausted["data"]["taxGainHarvesting"]
    assert tgh["remainingLtcgExemption"] == 0.0
    assert tgh["tax_free_gain_harvestable"] == 0.0
    assert tgh["future_tax_saved"] == 0.0


# ---------------------------------------------------------------------------
# 4. Old vs New Regime Breakeven Deduction Solver
# ---------------------------------------------------------------------------

def test_regime_breakeven_deduction_solver():
    engine = TaxEngine()

    # 1. Gross 12L in AY 2027-28 -> New Regime tax is ₹0 -> NEW_ALWAYS_BETTER
    res_12l = engine.solve_regime_breakeven_deductions(
        gross_income=1_200_000,
        assessment_year="2027-2028",
    )
    assert res_12l["status"] == "NEW_ALWAYS_BETTER"
    assert res_12l["breakeven_total_deductions"] is None
    assert res_12l["newRegimeTax"] == 0.0

    # 2. Gross 20L in AY 2027-28 -> Exact breakeven = 7,58,333.33
    res_20l = engine.solve_regime_breakeven_deductions(
        gross_income=2_000_000,
        assessment_year="2027-2028",
    )
    assert res_20l["status"] == "SOLVED"
    assert abs(res_20l["breakeven_total_deductions"] - 758333.33) < 0.05

    # Cross-check by passing solved additional deductions into compare_regimes
    addl = Decimal(str(res_20l["additional_deductions_above_standard"]))
    cmp = engine.compare_regimes(
        gross_income=Decimal("2000000"),
        other_deductions=addl,
        assessment_year="2027-2028",
    )
    assert abs(cmp["newRegime"]["totalTax"] - cmp["oldRegime"]["totalTax"]) <= 1.0

    # 3. Gross 5L -> both regimes have ₹0 tax -> EQUAL
    res_5l = engine.solve_regime_breakeven_deductions(
        gross_income=500_000,
        assessment_year="2027-2028",
    )
    assert res_5l["status"] == "EQUAL"

    # 4. Custom rules making Old Regime strictly better even with zero extra deductions
    res_old_always = engine.solve_regime_breakeven_deductions(
        gross_income=1_500_000,
        assessment_year="2027-2028",
        custom_rules={"oldRegime": {"standardDeduction": 800000}},
    )
    assert res_old_always["status"] == "OLD_ALWAYS_BETTER"
    assert res_old_always["breakeven_total_deductions"] is None


# ---------------------------------------------------------------------------
# 5. ReconciliationEngine Upgrades
# ---------------------------------------------------------------------------

def test_reconciliation_cross_statement_continuity_checks():
    recon = ReconciliationEngine()

    # Clean consecutive periods -> PASS
    clean = recon.calculate({
        "statements": [
            {"account_id": "hdfc-1", "period_start": "2026-01-01", "period_end": "2026-01-31", "opening_balance": "10000.00", "closing_balance": "12500.00"},
            {"account_id": "hdfc-1", "period_start": "2026-02-01", "period_end": "2026-02-28", "opening_balance": "12500.00", "closing_balance": "15000.00"},
        ]
    })
    assert clean["reconciliation_status"] == "PASS"
    assert clean["statement_continuity_summary"]["continuity_breaks"] == 0

    # Continuity break + date gap -> FAIL
    broken_gap = recon.calculate({
        "account_periods": [
            {"account_id": "hdfc-1", "period_start": "2026-01-01", "period_end": "2026-01-31", "opening_balance": "10000.00", "closing_balance": "12500.00"},
            {"account_id": "hdfc-1", "period_start": "2026-02-05", "period_end": "2026-02-28", "opening_balance": "12000.00", "closing_balance": "15000.00"},
        ]
    })
    assert broken_gap["reconciliation_status"] == "FAIL"
    names = {d["check_name"] for d in broken_gap["discrepancies"]}
    assert "STATEMENT_BALANCE_CONTINUITY_BREAK" in names
    assert "STATEMENT_PERIOD_GAP" in names

    # Overlapping periods -> FAIL
    overlap = recon.calculate({
        "statements": [
            {"account_id": "hdfc-1", "period_start": "2026-01-01", "period_end": "2026-01-31", "opening_balance": "10000.00", "closing_balance": "12500.00"},
            {"account_id": "hdfc-1", "period_start": "2026-01-25", "period_end": "2026-02-28", "opening_balance": "12500.00", "closing_balance": "15000.00"},
        ]
    })
    assert overlap["reconciliation_status"] == "FAIL"
    assert any(d["check_name"] == "STATEMENT_PERIOD_OVERLAP" for d in overlap["discrepancies"])


def test_reconciliation_benford_forensic_screen():
    recon = ReconciliationEngine()

    # 1. < 30 expenses -> not applicable
    small = recon.calculate({
        "expenses": [{"id": f"e-{i}", "amount": "950.00"} for i in range(10)],
    })
    assert small["forensic_benford_analysis"]["available"] is False
    assert small["reconciliation_status"] == "PASS"

    # 2. >= 30 skewed non-transfer expenses (all starting with 9) -> WARNING (never FAIL!)
    skewed_expenses = [{"id": f"e-{i}", "amount": f"9{100 + i}.00"} for i in range(40)]
    # Add transfer rows starting with 1 that must be excluded from Benford check
    skewed_expenses.extend([
        {"id": f"t-{i}", "amount": f"1{100 + i}.00", "is_transfer": True} for i in range(20)
    ])
    skewed_res = recon.calculate({"expenses": skewed_expenses})
    assert skewed_res["reconciliation_status"] == "WARNING"
    assert skewed_res["discrepancies_count"] == 0
    assert skewed_res["forensic_benford_analysis"]["available"] is True
    assert skewed_res["forensic_benford_analysis"]["sample_size"] == 40
    assert skewed_res["forensic_benford_analysis"]["chi_square"] > 20.09
    assert skewed_res["forensic_benford_analysis"]["anomaly_detected"] is True
    assert any(w["check_name"] == "BENFORD_LAW_ANOMALY_ADVISORY" for w in skewed_res["warnings"])

    # 3. >= 30 Benford-conforming expenses -> PASS
    benford_expenses = []
    idx = 0
    n_total = 100
    for d in range(1, 10):
        cnt = round(n_total * math.log10(1.0 + 1.0 / d))
        for _ in range(cnt):
            benford_expenses.append({"id": f"b-{idx}", "amount": f"{d}25.50"})
            idx += 1
    conforming_res = recon.calculate({"expenses": benford_expenses})
    assert conforming_res["reconciliation_status"] == "PASS"
    assert conforming_res["forensic_benford_analysis"]["available"] is True
    assert conforming_res["forensic_benford_analysis"]["chi_square"] <= 20.09
    assert conforming_res["forensic_benford_analysis"]["anomaly_detected"] is False


def test_reconciliation_investment_lot_vs_holding_quantity_parity():
    recon = ReconciliationEngine()

    # Matching open lot sums vs holdings -> PASS
    match_res = recon.calculate({
        "lots": [
            {"symbol": "TCS", "quantity": 100, "remaining_qty": 60},
            {"symbol": "tcs", "quantity": 40, "remaining_qty": 40},
            {"symbol": "INFY", "quantity": 50, "status": "CLOSED", "remaining_qty": 0},
            {"symbol": "INFY", "quantity": 25},
        ],
        "holdings": [
            {"symbol": "TCS", "quantity": 100, "current_price": 4000},
            {"symbol": "INFY", "quantity": 25, "current_price": 1800},
        ],
    })
    assert match_res["reconciliation_status"] == "PASS"
    assert match_res["lot_holding_parity"]["symbols_checked"] == 2
    assert match_res["lot_holding_parity"]["mismatched_symbols"] == []

    # Mismatched lot sum vs holding quantity -> FAIL
    mismatch_res = recon.calculate({
        "lots": [
            {"symbol": "TCS", "remaining_qty": 60},
            {"symbol": "TCS", "remaining_qty": 30},
        ],
        "holdings": [
            {"symbol": "TCS", "quantity": 100, "current_price": 4000},
        ],
    })
    assert mismatch_res["reconciliation_status"] == "FAIL"
    assert any(d["check_name"] == "INVESTMENT_LOT_HOLDING_QUANTITY_MISMATCH" for d in mismatch_res["discrepancies"])
    assert mismatch_res["lot_holding_parity"]["mismatched_symbols"] == ["TCS"]
