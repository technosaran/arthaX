"""
Unit Tests: F&O Quantitative & Statutory Engine
Tests Black-Scholes-Merton Greeks, Put-Call Parity, IV solver, multi-leg strategy
payoff/breakevens/stress matrix, Zerodha charges, and ICAI Sec 44AB turnover audit.
"""

from decimal import Decimal
import math
import pytest

from calculation_engine.core.exceptions import (
    InvalidFinancialDataError,
    OutOfRangeFinancialValueError,
)
from calculation_engine.modules.fno_engine import (
    FnoQuantEngine,
    analyze_strategy,
    calculate_icai_fno_turnover,
    calculate_option_greeks,
    calculate_zerodha_charges,
    evaluate_fno_portfolio,
    reconcile_position_executions,
    resolve_contract_or_estimated_fno_charges,
    resolve_fno_stt_schedule,
    solve_implied_volatility,
)


@pytest.fixture
def engine():
    return FnoQuantEngine()


def test_engine_metadata_and_execute(engine):
    assert engine.CALCULATION_TYPE == "FNO_QUANT"
    assert engine.ENGINE_VERSION == "1.0.0"

    res = engine.execute({
        "option": {
            "spot": 24000,
            "strike": 24000,
            "time_to_expiry_years": 30 / 365.0,
            "risk_free_rate": 0.065,
            "volatility": 0.15,
            "option_type": "CE",
        }
    })
    assert res["metadata"]["calculation_type"] == "FNO_QUANT"
    assert res["metadata"]["version"] == "1.0.0"
    assert res["metadata"]["status"] == "SUCCESS"
    assert "option_greeks" in res["data"]


def test_bsm_put_call_parity_and_greeks():
    s = 24000.0
    k = 24200.0
    t = 45.0 / 365.0
    r = 0.065
    q = 0.012
    vol = 0.18

    ce = calculate_option_greeks(s, k, t, r, vol, "CE", q)
    pe = calculate_option_greeks(s, k, t, r, vol, "PE", q)

    # Put-Call Parity: C - P = S*e^(-qT) - K*e^(-rT)
    lhs = ce["theoretical_price"] - pe["theoretical_price"]
    rhs = s * math.exp(-q * t) - k * math.exp(-r * t)
    assert abs(lhs - rhs) < 0.01

    # Delta parity: Delta_CE - Delta_PE = e^(-qT)
    assert abs((ce["delta"] - pe["delta"]) - math.exp(-q * t)) < 1e-4
    assert 0.0 < ce["delta"] < 1.0
    assert -1.0 < pe["delta"] < 0.0

    # Gamma & Vega are identical for CE and PE
    assert abs(ce["gamma"] - pe["gamma"]) < 1e-6
    assert abs(ce["vega_per_1pct"] - pe["vega_per_1pct"]) < 1e-5
    assert ce["gamma"] > 0
    assert ce["vega_per_1pct"] > 0

    # Theta negative for long options, Rho opposite signs
    assert ce["theta_per_day"] < 0
    assert ce["rho"] > 0
    assert pe["rho"] < 0

    # Moneyness
    assert ce["moneyness"] == "OTM"
    assert pe["moneyness"] == "ITM"
    atm = calculate_option_greeks(24000, 24000, t, r, vol, "CE")
    assert atm["moneyness"] == "ATM"


def test_bsm_expiry_boundary_and_zero_vol():
    itm_ce = calculate_option_greeks(24500, 24000, 0.0, 0.065, 0.15, "CE")
    assert itm_ce["theoretical_price"] == 500.0
    assert itm_ce["intrinsic_value"] == 500.0
    assert itm_ce["time_value"] == 0.0
    assert itm_ce["delta"] == 1.0
    assert itm_ce["gamma"] == 0.0
    assert itm_ce["vega_per_1pct"] == 0.0
    assert itm_ce["theta_per_day"] == 0.0

    otm_pe = calculate_option_greeks(24500, 24000, -0.01, 0.065, 0.15, "PE")
    assert otm_pe["theoretical_price"] == 0.0
    assert otm_pe["delta"] == 0.0

    itm_pe = calculate_option_greeks(23500, 24000, 0.0, 0.065, 0.15, "PE")
    assert itm_pe["theoretical_price"] == 500.0
    assert itm_pe["delta"] == -1.0

    zero_vol = calculate_option_greeks(24000, 24000, 30 / 365.0, 0.065, 0.0, "CE")
    assert zero_vol["gamma"] == 0.0
    assert zero_vol["vega_per_1pct"] == 0.0

    with pytest.raises(OutOfRangeFinancialValueError):
        calculate_option_greeks(-100, 24000, 0.1, 0.065, 0.15, "CE")


def test_implied_volatility_solver_roundtrip_and_bounds():
    for target_vol in (0.08, 0.18, 0.45, 1.25):
        for opt_type in ("CE", "PE"):
            g = calculate_option_greeks(24000, 24200, 30 / 365.0, 0.065, target_vol, opt_type, 0.01)
            solved = solve_implied_volatility(
                g["theoretical_price"], 24000, 24200, 30 / 365.0, 0.065, opt_type, 0.01
            )
            assert solved["converged"] is True
            assert solved["iv"] is not None
            assert abs(solved["iv"] - target_vol) < 1e-4

    # No-arbitrage lower bound violation (deep ITM call priced below intrinsic PV)
    below_lb = solve_implied_volatility(100.0, 25000, 24000, 30 / 365.0, 0.065, "CE")
    assert below_lb["converged"] is False
    assert below_lb["iv"] is None
    assert below_lb["reason"] == "BELOW_NO_ARBITRAGE_LOWER_BOUND"

    # Above upper bound (call priced above spot)
    above_ub = solve_implied_volatility(25500.0, 25000, 24000, 30 / 365.0, 0.065, "CE")
    assert above_ub["converged"] is False
    assert above_ub["reason"] == "ABOVE_NO_ARBITRAGE_UPPER_BOUND"

    # Expired option
    expired = solve_implied_volatility(100.0, 24000, 24000, 0.0, 0.065, "CE")
    assert expired["converged"] is False
    assert expired["reason"] == "EXPIRED_OPTION"


def test_zerodha_charges_parity():
    small = calculate_zerodha_charges("CE", "BUY", 25, 150)
    assert small["turnover"] == Decimal("3750.00")
    assert small["brokerage"] == Decimal("1.13")
    assert small["stt"] == Decimal("0.00")

    # Current date-effective Finance Act 2026 schedule (0.15% OPT sell, 0.05% FUT sell)
    opt_sell = calculate_zerodha_charges("CE", "SELL", 50, 200)
    assert opt_sell["stt"] == Decimal("15.00")

    fut_sell = calculate_zerodha_charges("FUT", "SELL", 25, 24000)
    assert fut_sell["stt"] == Decimal("300.00")

    # Finance (No. 2) Act, 2024 schedule (2024-10-01 .. 2026-03-31): 0.10% OPT sell, 0.02% FUT sell
    assert resolve_fno_stt_schedule("2025-06-15")["version"] == "FINANCE_ACT_2_2024"
    assert calculate_zerodha_charges("CE", "SELL", 50, 200, trade_date="2025-06-15")["stt"] == Decimal("10.00")
    assert calculate_zerodha_charges("FUT", "SELL", 25, 24000, trade_date="2025-06-15")["stt"] == Decimal("120.00")

    # Pre-Oct 1, 2024 schedule: 0.0625% OPT sell, 0.0125% FUT sell, 0.125% OPT exercise
    assert resolve_fno_stt_schedule("2024-06-01")["version"] == "PRE_OCT_2024"
    assert calculate_zerodha_charges("CE", "SELL", 50, 200, trade_date="2024-06-01")["stt"] == Decimal("6.25")
    assert calculate_zerodha_charges("CE", "SELL", 50, 200, trade_date="2024-06-01", is_exercise=True)["stt"] == Decimal("12.50")
    assert calculate_zerodha_charges("FUT", "SELL", 25, 24000, trade_date="2024-06-01")["stt"] == Decimal("75.00")

    # Contract-note actuals override estimated statutory fallback cleanly
    actual = resolve_contract_or_estimated_fno_charges(
        "FUT",
        "SELL",
        25,
        24000,
        contract_charges={"brokerage": 20, "stt": 295, "exchange_charges": 11.40, "sebi_charges": 0.60, "stamp_duty": 0, "gst": 5.76},
        trade_date="2026-12-18",
    )
    assert actual["charge_source"] == "BROKER_CONTRACT_NOTE"
    assert actual["stt"] == Decimal("295.00")
    assert actual["total_charges"] == Decimal("332.76")


def test_multi_leg_straddle_and_iron_condor():
    # 1. Long Straddle at 24000: CE @ 220, PE @ 200, qty 50
    straddle = analyze_strategy(
        legs=[
            {"instrument_type": "CE", "side": "BUY", "strike": 24000, "quantity": 50, "entry_price": 220, "iv": 0.16, "expiry_days": 30},
            {"instrument_type": "PE", "side": "BUY", "strike": 24000, "quantity": 50, "entry_price": 200, "iv": 0.16, "expiry_days": 30},
        ],
        spot=24000,
    )
    assert straddle["strategy_name"] == "Long Straddle"
    assert straddle["cashflow_type"] == "NET_DEBIT"
    assert straddle["net_entry_cashflow"] == "-21000.00"
    assert straddle["breakevens"] == [23580.0, 24420.0]
    assert straddle["max_loss"] == 21000.0
    assert straddle["max_profit"] == "UNLIMITED"
    assert straddle["portfolio_greeks"]["net_gamma"] > 0
    assert straddle["portfolio_greeks"]["net_vega_per_1pct"] > 0
    assert straddle["portfolio_greeks"]["net_theta_per_day"] < 0
    assert len(straddle["stress_matrix"]["rows"]) == 5
    assert len(straddle["stress_matrix"]["rows"][0]["scenarios"]) == 3

    # 2. Iron Condor: BUY 23600 PE @ 50, SELL 23800 PE @ 110, SELL 24200 CE @ 105, BUY 24400 CE @ 45, qty 50
    # Net credit = (110 + 105 - 50 - 45) = 120 pts * 50 = 6000
    # Wing width = 200 pts -> max loss = (200 - 120) * 50 = 4000
    # Breakevens: 23800 - 120 = 23680, 24200 + 120 = 24320
    condor = analyze_strategy(
        legs=[
            {"instrument_type": "PE", "side": "BUY", "strike": 23600, "quantity": 50, "entry_price": 50},
            {"instrument_type": "PE", "side": "SELL", "strike": 23800, "quantity": 50, "entry_price": 110},
            {"instrument_type": "CE", "side": "SELL", "strike": 24200, "quantity": 50, "entry_price": 105},
            {"instrument_type": "CE", "side": "BUY", "strike": 24400, "quantity": 50, "entry_price": 45},
        ],
        spot=24000,
    )
    assert condor["strategy_name"] == "Iron Condor"
    assert condor["cashflow_type"] == "NET_CREDIT"
    assert condor["net_entry_cashflow"] == "6000.00"
    assert condor["max_profit"] == 6000.0
    assert condor["max_loss"] == 4000.0
    assert condor["risk_reward_ratio"] == 1.5
    assert condor["breakevens"] == [23680.0, 24320.0]


def test_icai_fno_turnover_and_sec_44ab():
    # Normal trades within limit
    trades = [
        {"instrument_type": "FUT", "side": "BUY", "quantity": 50, "entry_price": 24000, "exit_price": 24200},   # pnl = +10000 -> turnover 10000
        {"instrument_type": "CE", "side": "BUY", "quantity": 50, "entry_price": 150, "exit_price": 100},       # pnl = -2500 -> turnover 2500
        {"instrument_type": "PE", "side": "SELL", "quantity": 50, "entry_price": 120, "exit_price": 40},       # pnl = +4000, sell_turnover = 6000 -> turnover 10000
    ]
    res = calculate_icai_fno_turnover(trades)
    assert res["futures_turnover"] == "10000.00"
    assert res["options_turnover"] == "12500.00"
    assert res["total_turnover"] == "22500.00"
    assert res["gross_pnl"] == "11500.00"
    assert Decimal(res["total_charges"]) > Decimal("0.00")
    assert Decimal(res["net_pnl"]) < Decimal(res["gross_pnl"])
    assert res["tax_audit_required"] is False
    assert res["advisory_warning"] is False
    assert res["audit_status"] == "WITHIN_LIMIT"

    # Approaching threshold (> 8 Cr, <= 10 Cr)
    approaching = calculate_icai_fno_turnover([
        {"instrument_type": "FUT", "side": "BUY", "pnl": "85000000.00", "charges": "10000.00"}
    ])
    assert approaching["advisory_warning"] is True
    assert approaching["tax_audit_required"] is False
    assert approaching["audit_status"] == "APPROACHING_THRESHOLD"

    # Exceeding 10 Cr threshold
    audit_req = calculate_icai_fno_turnover([
        {"instrument_type": "FUT", "side": "BUY", "pnl": "105000000.00", "charges": "15000.00"}
    ])
    assert audit_req["advisory_warning"] is True
    assert audit_req["tax_audit_required"] is True
    assert audit_req["audit_status"] == "AUDIT_REQUIRED"


def test_incomplete_market_data_fails_closed_for_greeks_and_stress_matrix():
    incomplete = analyze_strategy(
        legs=[
            {"instrument_type": "CE", "side": "BUY", "strike": 24000, "quantity": 50, "entry_price": 200},
            {"instrument_type": "CE", "side": "SELL", "strike": 24200, "quantity": 50, "entry_price": 110},
        ],
        spot=24000,
    )
    assert incomplete["portfolio_greeks"]["available"] is False
    assert incomplete["portfolio_greeks"]["status"] == "INCOMPLETE_MARKET_DATA"
    assert incomplete["portfolio_greeks"]["net_delta"] is None
    assert incomplete["portfolio_greeks"]["net_theta_per_day"] is None
    assert "expiry" in incomplete["portfolio_greeks"]["missing_reasons"]
    assert "iv_or_option_price" in incomplete["portfolio_greeks"]["missing_reasons"]
    assert incomplete["stress_matrix"]["available"] is False
    assert incomplete["stress_matrix"]["rows"][0]["scenarios"][0]["pnl"] is None


def test_option_chain_iv_and_broker_vs_theoretical_greeks_separation():
    bsm = calculate_option_greeks(24000, 24000, 30 / 365.0, 0.065, 0.22, "CE")
    res = analyze_strategy(
        legs=[
            {
                "symbol": "NIFTY",
                "instrument_type": "CE",
                "side": "BUY",
                "strike": 24000,
                "quantity": 50,
                "entry_price": 250,
                "expiry_days": 30,
            }
        ],
        spot=24000,
        option_chain=[
            {
                "symbol": "NIFTY",
                "instrument_type": "CE",
                "strike": 24000,
                "ltp": bsm["theoretical_price"],
                "broker_greeks": {
                    "delta": 0.55,
                    "gamma": 0.001,
                    "theta_per_day": -13.0,
                    "vega_per_1pct": 9.0,
                    "rho": 4.0,
                    "source": "ZERODHA_KITE",
                },
            }
        ],
    )
    assert res["portfolio_greeks"]["available"] is True
    assert res["portfolio_greeks"]["methodology"] == "BSM_THEORETICAL"
    assert abs(res["portfolio_greeks"]["net_delta"] - bsm["delta"] * 50) < 0.1

    assert res["broker_greeks"]["available"] is True
    assert res["broker_greeks"]["methodology"] == "BROKER_REPORTED"
    assert res["broker_greeks"]["sources"] == ["ZERODHA_KITE"]
    assert res["broker_greeks"]["net_delta"] == 27.5
    assert res["broker_greeks"]["net_delta"] != res["portfolio_greeks"]["net_delta"]


def test_portfolio_valuation_no_1_1l_margin_and_execution_reconciliation():
    # Short CE without broker_margin must NEVER fabricate ₹1,10,000/lot
    unverified_portfolio = evaluate_fno_portfolio(
        positions=[
            {
                "id": "pos-short-1",
                "symbol": "NIFTY",
                "instrument_type": "CE",
                "strike_price": 24500,
                "expiry_date": "2027-01-28",
                "side": "SELL",
                "lot_size": 25,
                "lots": 2,
                "quantity": 50,
                "avg_price": 120,
                "ltp": 90,
                "status": "OPEN",
            }
        ],
        valuation_date="2026-12-17",
    )
    assert unverified_portfolio["summary"]["margin_status"] == "UNAVAILABLE"
    assert unverified_portfolio["summary"]["total_capital_deployed"] is None
    assert unverified_portfolio["summary"]["unverified_margin_positions_count"] == 1
    assert unverified_portfolio["positions"][0]["margin_source"] == "UNAVAILABLE"
    assert unverified_portfolio["positions"][0]["capital_deployed"] is None
    assert unverified_portfolio["positions"][0]["theoretical_greeks"]["status"] == "INCOMPLETE_MARKET_DATA"
    assert unverified_portfolio["positions"][0]["theoretical_greeks"]["delta"] is None

    # Partial exits, multiple entries, and execution_id deduplication
    recon = reconcile_position_executions(
        position_id="pos-multi-1",
        position_side="BUY",
        instrument_type="CE",
        executions=[
            {
                "execution_id": "exec-1",
                "action": "ENTRY",
                "side": "BUY",
                "quantity": 50,
                "price": 100,
                "brokerage": 20,
                "executed_at": "2026-12-10T09:30:00Z",
            },
            {
                "execution_id": "exec-1",  # duplicate execution_id must be skipped
                "action": "ENTRY",
                "side": "BUY",
                "quantity": 50,
                "price": 100,
                "brokerage": 20,
                "executed_at": "2026-12-10T09:30:00Z",
            },
            {
                "execution_id": "exec-2",
                "action": "ADD",
                "side": "BUY",
                "quantity": 25,
                "price": 130,
                "brokerage": 20,
                "executed_at": "2026-12-11T10:00:00Z",
            },
            {
                "execution_id": "exec-3",
                "action": "PARTIAL_EXIT",
                "side": "SELL",
                "quantity": 50,
                "price": 160,
                "brokerage": 20,
                "executed_at": "2026-12-12T14:00:00Z",
            },
        ],
    )
    assert recon["duplicate_execution_count"] == 1
    assert recon["duplicate_execution_ids"] == ["exec-1"]
    assert recon["open_quantity"] == 25.0
    assert recon["closed_quantity"] == 50.0
    assert recon["status"] == "OPEN"
    # Gross realized on FIFO first lot (50 @ 100 -> 160) = 3000.00; net = 3000 - 20 (entry) - 20 (exit) = 2960.00
    assert recon["gross_realized_pnl"] == "3000.00"
    assert recon["net_realized_pnl"] == "2960.00"

