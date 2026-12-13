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

    opt_sell = calculate_zerodha_charges("CE", "SELL", 50, 200)
    assert opt_sell["stt"] == Decimal("12.50")

    fut_sell = calculate_zerodha_charges("FUT", "SELL", 25, 24000)
    assert fut_sell["stt"] == Decimal("120.00")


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
