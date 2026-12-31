import { describe, it, expect } from "vitest";
import { callPythonAfceFn } from "./helpers/pythonAfceTestBridge";

describe("F&O Quantitative Engine (Python AFCE Canonical)", () => {
  it("preserves core F&O math and charges cleanly via Python AFCE", async () => {
    expect(await callPythonAfceFn<number>("fno_normal_cdf", { x: 0 })).toBeCloseTo(0.5, 6);
    const charges = await callPythonAfceFn<{ brokerage: string }>("fno_charges", {
      instrument_type: "CE",
      side: "BUY",
      quantity: 25,
      price: 150,
    });
    expect(Number(charges.brokerage)).toBe(1.13);
  });

  it("satisfies Black-Scholes-Merton Put-Call Parity and Greeks signs", async () => {
    const spot = 24000;
    const strike = 24200;
    const t = 45 / 365;
    const r = 0.065;
    const q = 0.012;
    const vol = 0.18;

    const [ce, pe] = await Promise.all([
      callPythonAfceFn<Record<string, unknown>>("fno_greeks", {
        spot,
        strike,
        time_to_expiry_years: t,
        risk_free_rate: r,
        volatility: vol,
        option_type: "CE",
        dividend_yield: q,
      }),
      callPythonAfceFn<Record<string, unknown>>("fno_greeks", {
        spot,
        strike,
        time_to_expiry_years: t,
        risk_free_rate: r,
        volatility: vol,
        option_type: "PE",
        dividend_yield: q,
      }),
    ]);

    const lhs = Number(ce.theoretical_price) - Number(pe.theoretical_price);
    const rhs = spot * Math.exp(-q * t) - strike * Math.exp(-r * t);
    expect(Math.abs(lhs - rhs)).toBeLessThan(0.01);

    expect(Math.abs(Number(ce.delta) - Number(pe.delta) - Math.exp(-q * t))).toBeLessThan(1e-4);
    expect(Number(ce.gamma)).toBeCloseTo(Number(pe.gamma), 5);
    expect(Number(ce.vega_per_1pct)).toBeCloseTo(Number(pe.vega_per_1pct), 4);
    expect(Number(ce.theta_per_day)).toBeLessThan(0);
    expect(Number(ce.rho)).toBeGreaterThan(0);
    expect(Number(pe.rho)).toBeLessThan(0);
    expect(ce.moneyness).toBe("OTM");
    expect(pe.moneyness).toBe("ITM");
  });

  it("handles T <= 0 expiry boundary cleanly", async () => {
    const itmCe = await callPythonAfceFn<Record<string, unknown>>("fno_greeks", {
      spot: 24500,
      strike: 24000,
      time_to_expiry_years: 0,
      risk_free_rate: 0.065,
      volatility: 0.15,
      option_type: "CE",
    });
    expect(itmCe.theoretical_price).toBe(500);
    expect(itmCe.intrinsic_value).toBe(500);
    expect(itmCe.time_value).toBe(0);
    expect(itmCe.delta).toBe(1);
    expect(itmCe.gamma).toBe(0);
    expect(itmCe.vega_per_1pct).toBe(0);
    expect(itmCe.theta_per_day).toBe(0);

    const itmPe = await callPythonAfceFn<Record<string, unknown>>("fno_greeks", {
      spot: 23500,
      strike: 24000,
      time_to_expiry_years: -0.01,
      risk_free_rate: 0.065,
      volatility: 0.15,
      option_type: "PE",
    });
    expect(itmPe.theoretical_price).toBe(500);
    expect(itmPe.delta).toBe(-1);

    const otmCe = await callPythonAfceFn<Record<string, unknown>>("fno_greeks", {
      spot: 23500,
      strike: 24000,
      time_to_expiry_years: 0,
      risk_free_rate: 0.065,
      volatility: 0.15,
      option_type: "CE",
    });
    expect(otmCe.theoretical_price).toBe(0);
    expect(otmCe.delta).toBe(0);
  });

  it("solves Implied Volatility accurately and detects no-arbitrage violations", async () => {
    for (const targetVol of [0.08, 0.2, 0.55, 1.3]) {
      const g = await callPythonAfceFn<{ theoretical_price: number }>("fno_greeks", {
        spot: 24000,
        strike: 24000,
        time_to_expiry_years: 30 / 365,
        risk_free_rate: 0.065,
        volatility: targetVol,
        option_type: "CE",
      });
      const res = await callPythonAfceFn<{ converged: boolean; iv: number | null }>("fno_iv", {
        market_price: g.theoretical_price,
        spot: 24000,
        strike: 24000,
        time_to_expiry_years: 30 / 365,
        risk_free_rate: 0.065,
        option_type: "CE",
      });
      expect(res.converged).toBe(true);
      expect(res.iv).not.toBeNull();
      expect(Math.abs((res.iv as number) - targetVol)).toBeLessThan(1e-4);
    }

    const belowLb = await callPythonAfceFn<{ converged: boolean; reason: string }>("fno_iv", {
      market_price: 100,
      spot: 25000,
      strike: 24000,
      time_to_expiry_years: 30 / 365,
      risk_free_rate: 0.065,
      option_type: "CE",
    });
    expect(belowLb.converged).toBe(false);
    expect(belowLb.reason).toBe("BELOW_NO_ARBITRAGE_LOWER_BOUND");

    const aboveUb = await callPythonAfceFn<{ converged: boolean; reason: string }>("fno_iv", {
      market_price: 25500,
      spot: 25000,
      strike: 24000,
      time_to_expiry_years: 30 / 365,
      risk_free_rate: 0.065,
      option_type: "CE",
    });
    expect(aboveUb.converged).toBe(false);
    expect(aboveUb.reason).toBe("ABOVE_NO_ARBITRAGE_UPPER_BOUND");
  });

  it("analyzes multi-leg strategies (Bull Call Spread, Iron Condor, Stress Matrix)", async () => {
    const bcs = await callPythonAfceFn<{
      strategy_name: string;
      cashflow_type: string;
      net_entry_cashflow: string;
      breakevens: number[];
      max_loss: number;
      max_profit: number;
      stress_matrix: { rows: Array<{ scenarios: Array<unknown> }> };
    }>("fno_strategy", {
      legs: [
        { instrument_type: "CE", side: "BUY", strike: 24000, quantity: 50, entry_price: 200 },
        { instrument_type: "CE", side: "SELL", strike: 24200, quantity: 50, entry_price: 110 },
      ],
      spot: 24000,
    });
    expect(bcs.strategy_name).toBe("Bull Call Spread");
    expect(bcs.cashflow_type).toBe("NET_DEBIT");
    expect(Number(bcs.net_entry_cashflow)).toBe(-4500);
    expect(bcs.breakevens).toEqual([24090]);
    expect(bcs.max_loss).toBe(4500);
    expect(bcs.max_profit).toBe(5500);
    expect(bcs.stress_matrix.rows).toHaveLength(5);
    expect(bcs.stress_matrix.rows[0].scenarios).toHaveLength(3);

    const condor = await callPythonAfceFn<{
      strategy_name: string;
      net_entry_cashflow: string;
      max_profit: number;
      max_loss: number;
      breakevens: number[];
    }>("fno_strategy", {
      legs: [
        { instrument_type: "PE", side: "BUY", strike: 23600, quantity: 50, entry_price: 50 },
        { instrument_type: "PE", side: "SELL", strike: 23800, quantity: 50, entry_price: 110 },
        { instrument_type: "CE", side: "SELL", strike: 24200, quantity: 50, entry_price: 105 },
        { instrument_type: "CE", side: "BUY", strike: 24400, quantity: 50, entry_price: 45 },
      ],
      spot: 24000,
    });
    expect(condor.strategy_name).toBe("Iron Condor");
    expect(Number(condor.net_entry_cashflow)).toBe(6000);
    expect(condor.max_profit).toBe(6000);
    expect(condor.max_loss).toBe(4000);
    expect(condor.breakevens).toEqual([23680, 24320]);
  });

  it("computes ICAI F&O turnover and Sec 44AB audit thresholds", async () => {
    const res = await callPythonAfceFn<{
      futures_turnover: string;
      options_turnover: string;
      total_turnover: string;
      gross_pnl: string;
      total_charges: string;
      net_pnl: string;
      tax_audit_required: boolean;
      audit_status: string;
    }>("fno_icai", {
      trades: [
        { instrument_type: "FUT", side: "BUY", quantity: 50, entry_price: 24000, exit_price: 24200 },
        { instrument_type: "CE", side: "BUY", quantity: 50, entry_price: 150, exit_price: 100 },
        { instrument_type: "PE", side: "SELL", quantity: 50, entry_price: 120, exit_price: 40 },
      ],
    });
    expect(Number(res.futures_turnover)).toBe(10000);
    expect(Number(res.options_turnover)).toBe(12500);
    expect(Number(res.total_turnover)).toBe(22500);
    expect(Number(res.gross_pnl)).toBe(11500);
    expect(Number(res.total_charges)).toBeGreaterThan(0);
    expect(Number(res.net_pnl)).toBeLessThan(Number(res.gross_pnl));
    expect(res.tax_audit_required).toBe(false);
    expect(res.audit_status).toBe("WITHIN_LIMIT");

    const warn = await callPythonAfceFn<{
      advisory_warning: boolean;
      tax_audit_required: boolean;
      audit_status: string;
    }>("fno_icai", {
      trades: [{ instrument_type: "FUT", side: "BUY", pnl: 85_000_000, charges: 10_000 }],
    });
    expect(warn.advisory_warning).toBe(true);
    expect(warn.tax_audit_required).toBe(false);
    expect(warn.audit_status).toBe("APPROACHING_THRESHOLD");

    const audit = await callPythonAfceFn<{
      advisory_warning: boolean;
      tax_audit_required: boolean;
      audit_status: string;
    }>("fno_icai", {
      trades: [{ instrument_type: "FUT", side: "BUY", pnl: 105_000_000, charges: 15_000 }],
    });
    expect(audit.advisory_warning).toBe(true);
    expect(audit.tax_audit_required).toBe(true);
    expect(audit.audit_status).toBe("AUDIT_REQUIRED");
  });

  it("preserves sub-paise tick precision in calculate_icai_fno_turnover", async () => {
    const res = await callPythonAfceFn<{ gross_pnl: string; futures_turnover: string }>("fno_icai", {
      trades: [{ instrument_type: "FUT", side: "BUY", quantity: 1000, entry_price: 83.124, exit_price: 83.129 }],
    });
    expect(Number(res.gross_pnl)).toBe(5);
    expect(Number(res.futures_turnover)).toBe(5);
  });

  it("fails closed with INCOMPLETE_MARKET_DATA and null Greeks/stress matrix when option legs omit IV and expiry", async () => {
    const incomplete = await callPythonAfceFn<{
      portfolio_greeks: {
        available: boolean;
        status: string;
        net_delta: number | null;
        net_theta_per_day: number | null;
        missing_reasons: string[];
      };
      stress_matrix: { available: boolean; rows: Array<{ scenarios: Array<{ pnl: number | null }> }> };
    }>("fno_strategy", {
      legs: [
        { instrument_type: "CE", side: "BUY", strike: 24000, quantity: 50, entry_price: 200 },
        { instrument_type: "CE", side: "SELL", strike: 24200, quantity: 50, entry_price: 110 },
      ],
      spot: 24000,
    });
    expect(incomplete.portfolio_greeks.available).toBe(false);
    expect(incomplete.portfolio_greeks.status).toBe("INCOMPLETE_MARKET_DATA");
    expect(incomplete.portfolio_greeks.net_delta).toBeNull();
    expect(incomplete.portfolio_greeks.net_theta_per_day).toBeNull();
    expect(incomplete.portfolio_greeks.missing_reasons).toContain("expiry");
    expect(incomplete.portfolio_greeks.missing_reasons).toContain("iv_or_option_price");
    expect(incomplete.stress_matrix.available).toBe(false);
    expect(incomplete.stress_matrix.rows[0].scenarios[0].pnl).toBeNull();
  });

  it("solves IV from option chain quotes and keeps theoretical BSM Greeks separate from broker Greeks", async () => {
    const tDays = 30;
    const expectedBsm = await callPythonAfceFn<{ theoretical_price: number; delta: number }>("fno_greeks", {
      spot: 24000,
      strike: 24000,
      time_to_expiry_years: tDays / 365,
      risk_free_rate: 0.065,
      volatility: 0.22,
      option_type: "CE",
    });
    const res = await callPythonAfceFn<{
      portfolio_greeks: { available: boolean; methodology: string; net_delta: number | null };
      broker_greeks: { available: boolean; methodology: string; sources: string[]; net_delta: number | null };
    }>("fno_strategy", {
      legs: [
        {
          symbol: "NIFTY",
          instrument_type: "CE",
          side: "BUY",
          strike: 24000,
          quantity: 50,
          entry_price: 250,
          expiry_days: tDays,
        },
      ],
      spot: 24000,
      option_chain: [
        {
          symbol: "NIFTY",
          instrument_type: "CE",
          strike: 24000,
          ltp: expectedBsm.theoretical_price,
          broker_greeks: {
            delta: 0.52,
            gamma: 0.001,
            theta_per_day: -14.5,
            vega_per_1pct: 9.2,
            rho: 4.1,
            source: "ZERODHA_KITE",
          },
        },
      ],
    });

    expect(res.portfolio_greeks.available).toBe(true);
    expect(res.portfolio_greeks.methodology).toBe("BSM_THEORETICAL");
    expect(res.portfolio_greeks.net_delta).toBeCloseTo(expectedBsm.delta * 50, 2);

    expect(res.broker_greeks.available).toBe(true);
    expect(res.broker_greeks.methodology).toBe("BROKER_REPORTED");
    expect(res.broker_greeks.sources).toEqual(["ZERODHA_KITE"]);
    expect(res.broker_greeks.net_delta).toBe(26);
    expect(res.broker_greeks.net_delta).not.toBe(res.portfolio_greeks.net_delta);
  });
});
