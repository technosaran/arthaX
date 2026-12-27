"""
Unit tests for the Indian Capital Gains Tax & Tax-Loss Harvesting Engine.
Tests Union Budget 2024 / FY 2024-25 statutory rules, FIFO lot matching,
Section 115BBH crypto rules, and harvesting calculations.
"""

from datetime import datetime, timedelta
from decimal import Decimal
from calculation_engine.modules.tax_engine import TaxEngine


def test_fifo_lot_matching():
    """
    Test strict FIFO lot matching:
    Buy 100 shares @ 100 on 2023-01-01
    Buy 50 shares @ 150 on 2023-06-01
    Sell 120 shares @ 200 on 2024-02-01
    Expected:
      Lot 1: 100 shares from 1st buy (Proceeds = 20,000, Cost = 10,000, Gain = 10,000, Holding = 396 days -> LTCG)
      Lot 2: 20 shares from 2nd buy (Proceeds = 4,000, Cost = 3,000, Gain = 1,000, Holding = 245 days -> STCG)
    """
    engine = TaxEngine()
    buy_lots = [
        {"symbol": "TCS", "quantity": 100, "price": 100.0, "buy_date": "2023-01-01"},
        {"symbol": "TCS", "quantity": 50, "price": 150.0, "buy_date": "2023-06-01"},
    ]
    sell_orders = [
        {"symbol": "TCS", "quantity": 120, "price": 200.0, "sell_date": "2024-02-01"},
    ]

    matched_sales = engine.match_lots_fifo(buy_lots, sell_orders)
    assert len(matched_sales) == 2

    # First matched lot (100 shares)
    assert matched_sales[0]["quantity"] == 100.0
    assert matched_sales[0]["buy_amount"] == 10000.00
    assert matched_sales[0]["sell_amount"] == 20000.00
    assert matched_sales[0]["gain"] == 10000.00
    assert matched_sales[0]["holding_days"] == 396

    # Second matched lot (20 shares)
    assert matched_sales[1]["quantity"] == 20.0
    assert matched_sales[1]["buy_amount"] == 3000.00
    assert matched_sales[1]["sell_amount"] == 4000.00
    assert matched_sales[1]["gain"] == 1000.00
    assert matched_sales[1]["holding_days"] == 245


def test_budget_2024_equity_tax_calculation():
    """
    Test Budget 2024 Equity rates:
    STCG rate = 20% (Sec 111A)
    LTCG rate = 12.5% on gains exceeding ₹1,25,000 (Sec 112A)
    """
    engine = TaxEngine()
    inputs = {
        "assessment_year": "2025-2026",
        "tax_slab_rate": 0.30,
        "transactions": [
            # Buy and Sell > 1 year -> LTCG of ₹2,25,000
            {"symbol": "INFY", "type": "BUY", "quantity": 1000, "price": 1000.0, "date": "2023-01-01", "asset_class": "equity"},
            {"symbol": "INFY", "type": "SELL", "quantity": 1000, "price": 1225.0, "date": "2024-05-01", "asset_class": "equity"},
            # Buy and Sell < 1 year -> STCG of ₹50,000
            {"symbol": "RELIANCE", "type": "BUY", "quantity": 100, "price": 2000.0, "date": "2024-01-01", "asset_class": "equity"},
            {"symbol": "RELIANCE", "type": "SELL", "quantity": 100, "price": 2500.0, "date": "2024-04-01", "asset_class": "equity"},
        ],
        "unrealized_holdings": []
    }

    result = engine.execute(inputs)
    assert result["metadata"]["status"] == "SUCCESS"
    data = result["data"]

    realized = data["realized"]
    assert realized["equityLtcgGain"] == 225000.00
    # Taxable LTCG = 2,25,000 - 1,25,000 = 1,00,000
    assert realized["equityLtcgTaxable"] == 100000.00
    # LTCG Tax = 1,00,000 * 12.5% = 12,500
    assert realized["equityLtcgTax"] == 12500.00

    # STCG = 50,000; STCG Tax = 50,000 * 20% = 10,000
    assert realized["equityStcgGain"] == 50000.00
    assert realized["equityStcgTax"] == 10000.00

    assert realized["totalEstimatedTax"] == 22500.00


def test_crypto_sec_115bbh_no_loss_offset():
    """
    Test Section 115BBH for Virtual Digital Assets:
    Flat 30% (+4% cess = 31.2%) on gains.
    Losses CANNOT offset other crypto gains or equity gains.
    """
    engine = TaxEngine()
    inputs = {
        "assessment_year": "2025-2026",
        "tax_slab_rate": 0.30,
        "transactions": [
            # Winning trade: Gain of ₹1,00,000
            {"symbol": "BTCUSDT", "type": "BUY", "quantity": 1, "price": 2000000.0, "date": "2024-01-01", "asset_class": "crypto"},
            {"symbol": "BTCUSDT", "type": "SELL", "quantity": 1, "price": 2100000.0, "date": "2024-02-01", "asset_class": "crypto"},
            # Losing trade: Loss of ₹50,000
            {"symbol": "ETHUSDT", "type": "BUY", "quantity": 1, "price": 250000.0, "date": "2024-01-01", "asset_class": "crypto"},
            {"symbol": "ETHUSDT", "type": "SELL", "quantity": 1, "price": 200000.0, "date": "2024-03-01", "asset_class": "crypto"},
        ],
        "unrealized_holdings": []
    }

    result = engine.execute(inputs)
    assert result["metadata"]["status"] == "SUCCESS"
    data = result["data"]

    realized = data["realized"]
    assert realized["cryptoGain"] == 100000.00
    assert realized["cryptoLosses"] == 50000.00
    # Under Sec 115BBH, tax is 31.2% on gross gain of ₹1,00,000 without deducting the ₹50,000 loss
    assert realized["cryptoTax"] == 31200.00


def test_tax_loss_harvesting_opportunities():
    """
    Test tax-loss harvesting opportunity identification and savings estimation.
    """
    engine = TaxEngine()
    stcg_buy_date = (datetime.now() - timedelta(days=60)).strftime("%Y-%m-%d")
    ltcg_buy_date = (datetime.now() - timedelta(days=400)).strftime("%Y-%m-%d")

    inputs = {
        "assessment_year": "2025-2026",
        "tax_slab_rate": 0.30,
        "transactions": [],
        "unrealized_holdings": [
            {
                "id": "h1",
                "symbol": "HDFCBANK",
                "asset_class": "equity",
                "buy_date": stcg_buy_date,
                "invested_amount": 100000.0,
                "current_value": 80000.0, # Loss of ₹20,000 (STCL -> save 20% = ₹4,000)
            },
            {
                "id": "h2",
                "symbol": "TCS",
                "asset_class": "equity",
                "buy_date": ltcg_buy_date,
                "invested_amount": 200000.0,
                "current_value": 160000.0, # Loss of ₹40,000 (LTCL -> save 12.5% = ₹5,000)
            },
            {
                "id": "h3",
                "symbol": "BTC",
                "asset_class": "crypto",
                "buy_date": stcg_buy_date,
                "invested_amount": 50000.0,
                "current_value": 30000.0, # Crypto loss cannot be harvested
            }
        ]
    }

    result = engine.execute(inputs)
    assert result["metadata"]["status"] == "SUCCESS"
    data = result["data"]

    opportunities = data["harvestingOpportunities"]
    assert len(opportunities) == 3

    # Total harvestable loss should exclude crypto (20,000 + 40,000 = 60,000)
    assert data["totalHarvestableLoss"] == 60000.00
    # Potential tax savings = 4,000 + 5,000 = 9,000
    assert data["totalPotentialTaxSavings"] == 9000.00

    # Ensure statutory disclaimer is present
    assert "disclaimer" in data
    assert "Chartered Accountant" in data["disclaimer"]


def test_old_vs_new_tax_regime_comparator():
    engine = TaxEngine()
    # Income: 12 Lakhs, 80C: 1.5L, 80D: 25k, NPS: 50k
    res = engine.compare_regimes(
        gross_income=Decimal("1200000.00"),
        deductions_80c=Decimal("150000.00"),
        deductions_80d=Decimal("25000.00"),
        nps_80ccd_1b=Decimal("50000.00"),
        home_loan_interest_24b=Decimal("0.00"),
        hra_exemption=Decimal("0.00"),
    )

    assert "recommendedRegime" in res
    assert res["recommendedRegime"] in ["NEW_REGIME", "OLD_REGIME", "EQUAL"]
    assert res["newRegime"]["grossIncome"] == 1200000.0
    assert res["newRegime"]["standardDeduction"] == 75000.0  # Union Budget 2024
    assert res["oldRegime"]["standardDeduction"] == 50000.0
    assert res["savingsAmount"] >= 0.0


def test_tax_regime_marginal_relief_87a():
    """
    Test Section 87A Marginal Relief under AY 2025-26 (Budget 2024) New Regime:
    For gross income = ₹7,85,000 (after ₹75k standard deduction, taxable income = ₹7,10,000):
    Without marginal relief:
      3L-7L = 4L * 5% = 20,000
      7L-7.1L = 10,000 * 10% = 1,000
      Total base tax = ₹21,000.
    With marginal relief:
      Excess income over ₹7,00,000 = ₹10,000.
      Tax payable CANNOT exceed excess income (₹10,000).
      Relief = 21,000 - 10,000 = ₹11,000!
      Tax after rebate = ₹10,000 (+ 4% cess = ₹10,400).
    """
    engine = TaxEngine()
    gross_income = Decimal("785000.00")  # Taxable = 7,10,000 after 75,000 std deduction

    res = engine.compare_regimes(gross_income=gross_income, assessment_year="2025-2026")
    new_regime = res["newRegime"]

    assert new_regime["taxableIncome"] == 710000.00
    assert new_regime["baseIncomeTax"] == 21000.00
    assert new_regime["section87aMarginalRelief"] == 11000.00
    assert new_regime["taxAfterRebate"] == 10000.00
    assert new_regime["totalTax"] == 10400.00


def test_tax_regime_budget_2025_and_income_tax_act_2025():
    """
    Test FY 2025-26 (AY 2026-27) & FY 2026-27 (AY 2027-28) slabs and ₹12L 87A rebate:
    - ₹12,75,000 gross -> ₹12,00,000 taxable -> ₹60,000 base tax fully rebated -> ₹0 tax.
    - ₹12,85,000 gross -> ₹12,10,000 taxable -> marginal relief caps base tax at ₹10,000 (+4% cess = ₹10,400).
    - ₹25,75,000 gross -> ₹25,00,000 taxable -> ₹3,30,000 + ₹13,200 cess = ₹3,43,200.
    """
    engine = TaxEngine()

    res_zero = engine.compare_regimes(gross_income=Decimal("1275000.00"), assessment_year="2027-2028")
    assert res_zero["newRegime"]["taxableIncome"] == 1200000.00
    assert res_zero["newRegime"]["baseIncomeTax"] == 60000.00
    assert res_zero["newRegime"]["section87aRebate"] == 60000.00
    assert res_zero["newRegime"]["totalTax"] == 0.00

    res_marginal = engine.compare_regimes(gross_income=Decimal("1285000.00"), assessment_year="2027-2028")
    assert res_marginal["newRegime"]["baseIncomeTax"] == 61500.00
    assert res_marginal["newRegime"]["section87aMarginalRelief"] == 51500.00
    assert res_marginal["newRegime"]["totalTax"] == 10400.00

    res_high = engine.compare_regimes(gross_income=Decimal("2575000.00"), assessment_year="2026-2027")
    assert res_high["newRegime"]["baseIncomeTax"] == 330000.00
    assert res_high["newRegime"]["totalTax"] == 343200.00


def test_future_ay_and_custom_rule_overrides():
    """
    Future AY (e.g. 2029-2030) automatically carries forward latest statutory preset,
    and custom_rules overrides allow updating exemption limits without code edits.
    """
    engine = TaxEngine()
    result = engine.execute({
        "assessment_year": "2029-2030",
        "custom_rules": {
            "rulesVersion": "Union Budget 2028",
            "equity": {"ltcgExemptionLimit": 200000, "ltcgRate": 0.10},
        },
        "realized_trades": [
            {
                "symbol": "TCS",
                "asset_class": "equity",
                "buy_date": "2024-01-01",
                "sell_date": "2028-06-01",
                "buy_amount": 100000,
                "sell_amount": 350000,
            }
        ],
    })
    assert result["metadata"]["status"] == "SUCCESS"
    data = result["data"]
    assert data["assessmentYear"] == "2029-2030"
    assert data["isCustomized"] is True
    assert data["realized"]["equityLtcgGain"] == 250000.00
    assert data["realized"]["equityLtcgTaxable"] == 50000.00
    assert data["realized"]["equityLtcgTax"] == 5000.00


def test_custom_tax_overrides_reject_invalid_rates_and_slabs():
    import pytest
    from calculation_engine.modules.tax_engine import resolve_tax_rules

    invalid_overrides = [
        {"equity": {"stcgRate": "-0.5"}},
        {"equity": {"ltcgRate": "1.01"}},
        {
            "newRegime": {
                "slabs": [
                    [800000, 0.05],
                    [400000, 0.10],
                    [None, 0.30],
                ]
            }
        },
        {
            "oldRegime": {
                "slabs": [
                    [250000, 0.00],
                    [500000, 0.05],
                ]
            }
        },
    ]

    for override in invalid_overrides:
        with pytest.raises(ValueError):
            resolve_tax_rules("2029-30", override)


def test_tax_regime_corporate_nps_and_surcharge():
    """
    Test Corporate NPS Section 80CCD(2) and High Net Worth Surcharge:
    Gross income = ₹60,00,000.
    Corporate NPS = ₹2,00,000 (deducted in BOTH New and Old regimes).
    Taxable income = 60,00,000 - 75,000 - 2,00,000 = ₹57,25,000.
    Surcharge of 10% applies on income > ₹50,00,000 with marginal relief check.
    """
    engine = TaxEngine()
    gross_income = Decimal("6000000.00")
    corp_nps = Decimal("200000.00")

    res = engine.compare_regimes(
        gross_income=gross_income,
        nps_80ccd_2=corp_nps,
    )
    new_regime = res["newRegime"]
    old_regime = res["oldRegime"]

    assert new_regime["corporateNpsDeduction"] == 200000.00
    assert old_regime["corporateNpsDeduction"] == 200000.00
    assert new_regime["taxableIncome"] == 5725000.00

    # High net worth surcharge (> 50L) must be triggered
    assert new_regime["surcharge"] > 0
    assert old_regime["surcharge"] > 0


def test_unmatched_sell_excluded_from_definitive_tax_and_invalid_ay_rejected():
    import pytest

    engine = TaxEngine()

    # 1. Invalid assessment year raises ValueError instead of silently falling back
    with pytest.raises(ValueError):
        engine.execute({"assessment_year": "invalid-ay-format"})

    with pytest.raises(ValueError):
        engine.compare_regimes(gross_income=Decimal("1000000"), assessment_year="2025-2027")

    # 2. Unmatched sell lot is separated from verified tax and flagged as INCOMPLETE_COST_BASIS
    result = engine.execute({
        "assessment_year": "2026-2027",
        "transactions": [
            {"symbol": "INFY", "type": "BUY", "quantity": 10, "price": 1000.0, "date": "2025-01-01", "asset_class": "equity"},
            {"symbol": "INFY", "type": "SELL", "quantity": 10, "price": 1500.0, "date": "2025-06-01", "asset_class": "equity"},
            {"symbol": "ORPHAN", "type": "SELL", "quantity": 5, "price": 2000.0, "date": "2025-07-01", "asset_class": "equity"},
        ],
    })
    data = result["data"]
    assert data["costBasisStatus"] == "INCOMPLETE_COST_BASIS"
    assert data["verifiedTaxReady"] is False
    # Verified gain/tax covers ONLY matched INFY lot (5,000 * 20% = 1,000), never 0.85 estimate for ORPHAN
    assert data["realized"]["equityStcgGain"] == 5000.00
    assert data["realized"]["equityStcgTax"] == 1000.00
    assert data["realized"]["totalEstimatedTax"] == 1000.00
    assert len(data["unmatchedSellLots"]) == 1
    assert data["unmatchedSellLots"][0]["symbol"] == "ORPHAN"
    assert data["estimatedUnmatchedSummary"]["includedInDefinitiveTax"] is False
    assert data["estimatedUnmatchedSummary"]["totalProceeds"] == 10000.00


def test_date_aware_indian_mf_and_unverified_holding_classification():
    engine = TaxEngine()
    today_iso = datetime.now().strftime("%Y-%m-%d")

    res = engine.execute({
        "assessment_year": "2026-2027",
        "tax_slab_rate": 0.30,
        "realized_trades": [
            # Grandfathered pre-50AA debt MF sold post-FA24 (>= 24m) => 12.5% non-equity LTCG
            {
                "symbol": "PRE_50AA_DEBT",
                "asset_class": "debt_mf",
                "buy_date": "2022-01-01",
                "sell_date": "2025-06-01",
                "buy_amount": 100000,
                "sell_amount": 120000,
            },
            # Post-50AA debt MF => deemed STCG at 30% slab rate
            {
                "symbol": "POST_50AA_DEBT",
                "asset_class": "debt_mf",
                "buy_date": "2023-05-01",
                "sell_date": "2026-06-01",
                "buy_amount": 100000,
                "sell_amount": 110000,
            },
            # Unverified generic mutual_fund => REVIEW_REQUIRED, not assumed equity
            {
                "symbol": "MYSTERY_MF",
                "asset_class": "mutual_fund",
                "buy_date": "2023-01-01",
                "sell_date": "2025-06-01",
                "buy_amount": 50000,
                "sell_amount": 80000,
            },
        ],
        "unrealized_holdings": [
            # Stock missing buy_date => potentialUnverifiedHoldingCandidates, NOT confirmed
            {
                "id": "u1",
                "symbol": "MISSING_DATE",
                "asset_class": "equity",
                "invested_amount": 50000.0,
                "current_value": 40000.0,
            },
            # User-declared MF => reviewRequiredCandidates, NOT confirmed
            {
                "id": "u2",
                "symbol": "USER_DECLARED_MF",
                "asset_class": "equity_mf",
                "classification_source": "USER_DECLARED",
                "classification_date": today_iso,
                "buy_date": "2023-01-01",
                "invested_amount": 50000.0,
                "current_value": 42000.0,
            },
        ],
    })
    data = res["data"]
    assert data["realized"]["nonEquityLtcgGain"] == 20000.00
    assert data["realized"]["nonEquityLtcgTax"] == 2500.00
    assert data["realized"]["debtGain"] == 10000.00
    assert data["realized"]["debtTax"] == 3000.00
    assert data["realized"]["equityLtcgGain"] == 0.00
    assert len(data["reviewRequiredRealizedTrades"]) == 1
    assert data["totalHarvestableLoss"] == 0.00
    assert data["potentialUnverifiedHoldingLoss"] == 10000.00
    assert len(data["potentialUnverifiedHoldingCandidates"]) == 1
    assert len(data["reviewRequiredCandidates"]) == 2


def test_fifo_missing_dates_asset_isolation_corporate_actions_and_brokerage():
    """
    Verifies Phase 2D:
    - Missing buy_date or sell_date NEVER falls back to date.today() (emits MISSING_DATE instead).
    - Asset classes remain strictly isolated during FIFO matching.
    - Stock split/bonus adjustments preserve total cost basis across multiplied units.
    - Deductible buy/sell brokerage is factored cleanly without inflating gains.
    - Same-day BUY-before-SELL deterministic ordering works.
    """
    engine = TaxEngine()

    # 1. Missing buy/sell dates emit explicit MISSING_DATE without date.today() fabrication
    missing = engine.match_lots_fifo(
        buy_lots=[
            {"symbol": "NODATE_BUY", "quantity": 10, "price": 100.0},
            {"symbol": "VALID_SYM", "quantity": 10, "price": 100.0, "buy_date": "2024-01-01"},
        ],
        sell_orders=[
            {"symbol": "VALID_SYM", "quantity": 5, "price": 150.0},  # missing sell_date
            {"symbol": "NODATE_BUY", "quantity": 5, "price": 150.0, "sell_date": "2024-06-01"},
        ],
    )
    missing_reasons = {r.get("reason") for r in missing}
    assert "MISSING_BUY_DATE_REVIEW_REQUIRED" in missing_reasons
    assert "MISSING_SELL_DATE_REVIEW_REQUIRED" in missing_reasons
    assert "UNMATCHED_SELL_INSUFFICIENT_FIFO_INVENTORY" in missing_reasons
    for row in missing:
        assert row.get("buy_date") is None or row.get("buy_date") == "2024-01-01"

    # 2. Split (2:1) + brokerage + asset class isolation + same-day execution
    matched = engine.match_lots_fifo(
        buy_lots=[
            {"symbol": "HDFC", "asset_class": "equity", "quantity": 10, "price": 1000.0, "buy_date": "2023-01-01", "split_ratio": 2, "brokerage": 20.0},
            {"symbol": "HDFC", "asset_class": "bond", "quantity": 10, "price": 500.0, "buy_date": "2023-01-01"},
            {"symbol": "SAMEDAY", "asset_class": "equity", "quantity": 5, "price": 100.0, "buy_date": "2025-05-01"},
        ],
        sell_orders=[
            {"symbol": "HDFC", "asset_class": "bond", "quantity": 10, "price": 550.0, "sell_date": "2025-02-01"},
            {"symbol": "HDFC", "asset_class": "equity", "quantity": 20, "price": 600.0, "sell_date": "2025-02-01", "brokerage": 30.0},
            {"symbol": "SAMEDAY", "asset_class": "equity", "quantity": 5, "price": 120.0, "sell_date": "2025-05-01"},
        ],
    )
    bond_trade = next(t for t in matched if t["symbol"] == "HDFC" and t["asset_class"] == "bond")
    eq_trade = next(t for t in matched if t["symbol"] == "HDFC" and t["asset_class"] == "equity")
    sd_trade = next(t for t in matched if t["symbol"] == "SAMEDAY")

    assert bond_trade["gain"] == 500.0  # (550 - 500) * 10
    # Equity buy cost = 10*1000 + 20 = 10,020 across 20 split units; sell proceeds = 20*600 - 30 = 11,970; gain = 1,950
    assert eq_trade["gain"] == 1950.0
    assert sd_trade["gain"] == 100.0
    assert sd_trade["holding_days"] == 0


def test_python_etf_separation_provenance_spoofing_and_date_conflicts():
    engine = TaxEngine()
    today_iso = datetime.now().strftime("%Y-%m-%d")

    res = engine.execute({
        "assessment_year": "2026-2027",
        "realized_trades": [
            # Valid Silver ETF >= 365d sold post-2025-04-01 => NON_EQUITY_LTCG_12_5
            {
                "symbol": "SILVERBEES",
                "asset_class": "silver_etf",
                "classification_source": "AMFI_VERIFIED",
                "source_reference": "120801",
                "classification_date": today_iso,
                "buy_date": "2024-01-01",
                "sell_date": "2025-06-01",
                "buy_amount": 100000,
                "sell_amount": 120000,
            },
            # Generic 'etf' rejected to review
            {
                "symbol": "GENERIC_ETF",
                "asset_class": "etf",
                "classification_source": "AMFI_VERIFIED",
                "source_reference": "120802",
                "classification_date": today_iso,
                "buy_date": "2024-01-01",
                "sell_date": "2025-06-01",
                "buy_amount": 10000,
                "sell_amount": 15000,
            },
            # Self-attested verified_by="USER" rejected
            {
                "symbol": "SPOOFED_MF",
                "asset_class": "equity_mf",
                "classification_source": "AMFI_VERIFIED",
                "source_reference": "120803",
                "verified_by": "USER",
                "classification_date": today_iso,
                "buy_date": "2024-01-01",
                "sell_date": "2025-06-01",
                "buy_amount": 10000,
                "sell_amount": 15000,
            },
            # Chronological date inversion rejected
            {
                "symbol": "TIME_TRAVEL",
                "asset_class": "equity",
                "buy_date": "2026-06-01",
                "sell_date": "2025-06-01",
                "buy_amount": 10000,
                "sell_amount": 15000,
            },
            # Conflicting holding_days vs dates rejected
            {
                "symbol": "CONFLICT_DAYS",
                "asset_class": "equity",
                "buy_date": "2026-01-01",
                "sell_date": "2026-03-01",
                "holding_days": 500,
                "buy_amount": 10000,
                "sell_amount": 15000,
            },
        ],
    })
    data = res["data"]
    assert data["realized"]["nonEquityLtcgGain"] == 20000.0
    assert data["realized"]["nonEquityLtcgTax"] == 2500.0
    assert data["realized"]["equityLtcgGain"] == 0.0
    reasons = {r["reason"] for r in data["reviewRequiredRealizedTrades"]}
    assert "GENERIC_OR_UNKNOWN_INSTRUMENT_CATEGORY_REVIEW_REQUIRED" in reasons
    assert "USER_DECLARED_METADATA_REQUIRES_VERIFICATION" in reasons
    assert "CHRONOLOGICAL_DATE_INVERSION_REVIEW_REQUIRED" in reasons
    assert "HOLDING_PERIOD_CONFLICT_REVIEW_REQUIRED" in reasons


def test_indian_ay_rollover_uses_ist_timezone_and_explicit_2026_rules():
    """
    Verifies Indian Assessment Year boundary respects Asia/Kolkata (IST, UTC+05:30)
    even on UTC servers, and AY 2027-28 uses explicit decoupled BUDGET_2026_NEW_REGIME.
    """
    from datetime import timezone
    from calculation_engine.modules.tax_engine import (
        get_current_indian_ay,
        TAX_RULES_BY_AY,
        BUDGET_2025_NEW_REGIME,
        BUDGET_2026_NEW_REGIME,
    )

    # 2026-03-31 18:00 UTC = 2026-03-31 23:30 IST -> AY 2026-2027
    before_ist_midnight = datetime(2026, 3, 31, 18, 0, tzinfo=timezone.utc)
    assert get_current_indian_ay(before_ist_midnight) == "2026-2027"

    # 2026-03-31 19:00 UTC = 2026-04-01 00:30 IST -> AY 2027-2028
    after_ist_midnight = datetime(2026, 3, 31, 19, 0, tzinfo=timezone.utc)
    assert get_current_indian_ay(after_ist_midnight) == "2027-2028"

    assert TAX_RULES_BY_AY["2027-2028"]["new_regime"] is BUDGET_2026_NEW_REGIME
    assert BUDGET_2026_NEW_REGIME is not BUDGET_2025_NEW_REGIME


def test_fifo_handles_bonus_split_and_dividend_corporate_actions():
    engine = TaxEngine()
    res = engine.execute({
        "assessment_year": "2027-2028",
        "transactions": [
            {"symbol": "RELIANCE", "asset_class": "equity", "type": "BUY", "quantity": 10, "price": 2000, "transaction_date": "2024-01-10"},
            {"symbol": "RELIANCE", "asset_class": "equity", "type": "SPLIT", "quantity": 10, "price": 0, "split_ratio": 2, "transaction_date": "2024-06-01"},
            {"symbol": "RELIANCE", "asset_class": "equity", "type": "BONUS", "quantity": 10, "price": 0, "transaction_date": "2025-01-10"},
            {"symbol": "RELIANCE", "asset_class": "equity", "type": "DIVIDEND", "quantity": 0, "price": 0, "amount": 150, "transaction_date": "2026-05-01"},
            {"symbol": "RELIANCE", "asset_class": "equity", "type": "SELL", "quantity": 25, "price": 1500, "transaction_date": "2026-08-01"},
        ],
    })
    data = res["data"]
    assert data["verifiedTaxReady"] is True
    assert data["realized"]["equityLtcgGain"] == 17500.0


def test_section_50aa_debt_mf_and_surcharge_marginal_relief():
    engine = TaxEngine()
    # Post-April 1, 2023 debt MF (>35% fixed income / specified MF under Sec 50AA) -> always taxed at slab rate regardless of holding days
    res_debt = engine.execute({
        "assessment_year": "2026-2027",
        "realized_trades": [
            {
                "symbol": "HDFC CORPORATE BOND FUND",
                "asset_class": "debt_mf",
                "isin": "INF179K01XQ0",
                "classification_source": "RTA_VERIFIED",
                "source_reference": "119062",
                "classification_date": "2026-01-15",
                "buy_date": "2023-05-01",
                "sell_date": "2026-01-15",
                "buy_amount": 100000,
                "sell_amount": 130000,
            }
        ],
    })
    assert res_debt["data"]["realized"]["debtGain"] == 30000.0
    assert res_debt["data"]["realized"]["nonEquityLtcgGain"] == 0.0

    # Finance Act 2024 equity split rate transition (pre vs post 2024-07-23) & surcharge marginal relief above ₹50L
    res_high = engine.compare_regimes(gross_income=Decimal("5175000.00"), assessment_year="2026-2027")
    new_r = res_high["newRegime"]
    assert new_r["taxableIncome"] == 5100000.00
    assert new_r["surchargeMarginalRelief"] > 0.0


def test_section_87a_excludes_special_rate_cg_and_uses_total_income_threshold():
    """
    Finance Act 2025 / Income-tax Act Sec 87A:
    1. Special-rate STCG (Sec 111A) & LTCG (Sec 112A) count toward Total Income when
       testing the ₹12,00,000 rebate threshold under AY 2026-27 New Regime.
    2. Section 87A rebate ONLY reduces normal slab-rate tax, never Sec 111A/112A tax.
    """
    engine = TaxEngine()

    # Case A: Normal taxable ₹9,00,000 + Sec 111A STCG ₹2,00,000 => Combined ₹11,00,000 <= ₹12L
    # Normal tax ₹30,000 is fully rebated; STCG 20% tax = ₹40,000 remains payable (no rebate on 111A).
    res_under = engine.execute({
        "assessment_year": "2026-2027",
        "gross_salary": 975000,
        "realized_trades": [
            {
                "symbol": "TCS",
                "asset_class": "equity",
                "buy_date": "2025-05-01",
                "sell_date": "2025-11-01",
                "buy_amount": 100000,
                "sell_amount": 300000,
            }
        ],
    })["data"]
    assert res_under["regimeComparison"]["specialRateIncomeExcludedFrom87a"] == 200000.0
    assert res_under["regimeComparison"]["newRegime"]["baseIncomeTax"] == 30000.0
    assert res_under["regimeComparison"]["newRegime"]["section87aRebate"] == 30000.0
    assert res_under["regimeComparison"]["newRegime"]["taxAfterRebate"] == 0.0
    assert res_under["realized"]["equityStcgTax"] == 40000.0

    # Case B: Normal taxable ₹10,00,000 + Sec 111A STCG ₹3,00,000 => Combined ₹13,00,000 > ₹12L
    # Excess ₹1,00,000 > normal slab tax ₹40,000 => zero 87A rebate & zero marginal relief.
    res_over = engine.execute({
        "assessment_year": "2026-2027",
        "gross_salary": 1075000,
        "realized_trades": [
            {
                "symbol": "TCS",
                "asset_class": "equity",
                "buy_date": "2025-05-01",
                "sell_date": "2025-11-01",
                "buy_amount": 100000,
                "sell_amount": 400000,
            }
        ],
    })["data"]
    assert res_over["regimeComparison"]["specialRateIncomeExcludedFrom87a"] == 300000.0
    assert res_over["regimeComparison"]["newRegime"]["baseIncomeTax"] == 40000.0
    assert res_over["regimeComparison"]["newRegime"]["section87aRebate"] == 0.0
    assert res_over["regimeComparison"]["newRegime"]["taxAfterRebate"] == 40000.0
    assert res_over["realized"]["equityStcgTax"] == 60000.0


def test_tax_engine_exposes_provenance_and_advisory_status_across_assessment_years():
    engine = TaxEngine()
    res_verified = engine.execute({
        "assessment_year": "2026-2027",
        "gross_salary": 1500000,
    })["data"]
    assert res_verified["formulaVersion"] == engine.FORMULA_VERSION
    assert res_verified["policyVersion"] == "Union Budget 2025 (Finance Act, 2025)"
    assert res_verified["statutoryVerificationStatus"] == "VERIFIED_ENACTED"
    assert res_verified["isAdvisoryOnly"] is False
    assert res_verified["isProjected"] is False
    assert res_verified["effectiveDate"] == "2025-04-01"
    assert res_verified["regimeComparison"]["isAdvisoryOnly"] is False
    assert res_verified["regimeComparison"]["statutoryVerificationStatus"] == "VERIFIED_ENACTED"

    res_advisory = engine.execute({
        "assessment_year": "2027-2028",
        "gross_salary": 1500000,
    })["data"]
    assert res_advisory["statutoryVerificationStatus"] == "PENDING_EXTERNAL_CA_REVIEW"
    assert res_advisory["isAdvisoryOnly"] is True
    assert res_advisory["regimeComparison"]["isAdvisoryOnly"] is True
    assert res_advisory["regimeComparison"]["formulaVersion"] == engine.FORMULA_VERSION
    assert "officialSourceUrls" in res_advisory and len(res_advisory["officialSourceUrls"]) >= 1


