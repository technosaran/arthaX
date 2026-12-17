import { describe, it, expect } from "vitest";
import {
  calculateOptionGreeks,
  solveImpliedVolatility,
  analyzeFnoStrategy,
  calculateIcaiFnoTurnover,
  calculateZerodhaCharges,
  normalCDF,
  calculatePCR,
  interpretPCR,
} from "@/utils/fnoCalculations";

describe("F&O Quantitative Engine (TypeScript Parity)", () => {
  it("preserves all legacy exports cleanly", () => {
    expect(typeof normalCDF).toBe("function");
    expect(calculatePCR(100, 130)).toBe(1.3);
    expect(interpretPCR(1.3)).toBe("Bullish");
    expect(calculateZerodhaCharges("CE", "BUY", 25, 150).brokerage).toBe(1.13);
  });

  it("satisfies Black-Scholes-Merton Put-Call Parity and Greeks signs", () => {
    const spot = 24000;
    const strike = 24200;
    const t = 45 / 365;
    const r = 0.065;
    const q = 0.012;
    const vol = 0.18;

    const ce = calculateOptionGreeks(spot, strike, t, r, vol, "CE", q);
    const pe = calculateOptionGreeks(spot, strike, t, r, vol, "PE", q);

    const lhs = ce.theoreticalPrice - pe.theoreticalPrice;
    const rhs = spot * Math.exp(-q * t) - strike * Math.exp(-r * t);
    expect(Math.abs(lhs - rhs)).toBeLessThan(0.01);

    expect(Math.abs(ce.delta - pe.delta - Math.exp(-q * t))).toBeLessThan(1e-4);
    expect(ce.gamma).toBeCloseTo(pe.gamma, 5);
    expect(ce.vegaPer1Pct).toBeCloseTo(pe.vegaPer1Pct, 4);
    expect(ce.thetaPerDay).toBeLessThan(0);
    expect(ce.rho).toBeGreaterThan(0);
    expect(pe.rho).toBeLessThan(0);
    expect(ce.moneyness).toBe("OTM");
    expect(pe.moneyness).toBe("ITM");
  });

  it("handles T <= 0 expiry boundary cleanly", () => {
    const itmCe = calculateOptionGreeks(24500, 24000, 0, 0.065, 0.15, "CE");
    expect(itmCe.theoreticalPrice).toBe(500);
    expect(itmCe.intrinsicValue).toBe(500);
    expect(itmCe.timeValue).toBe(0);
    expect(itmCe.delta).toBe(1);
    expect(itmCe.gamma).toBe(0);
    expect(itmCe.vegaPer1Pct).toBe(0);
    expect(itmCe.thetaPerDay).toBe(0);

    const itmPe = calculateOptionGreeks(23500, 24000, -0.01, 0.065, 0.15, "PE");
    expect(itmPe.theoreticalPrice).toBe(500);
    expect(itmPe.delta).toBe(-1);

    const otmCe = calculateOptionGreeks(23500, 24000, 0, 0.065, 0.15, "CE");
    expect(otmCe.theoreticalPrice).toBe(0);
    expect(otmCe.delta).toBe(0);
  });

  it("solves Implied Volatility accurately and detects no-arbitrage violations", () => {
    for (const targetVol of [0.08, 0.2, 0.55, 1.3]) {
      const g = calculateOptionGreeks(24000, 24000, 30 / 365, 0.065, targetVol, "CE");
      const res = solveImpliedVolatility(g.theoreticalPrice, 24000, 24000, 30 / 365, 0.065, "CE");
      expect(res.converged).toBe(true);
      expect(res.iv).not.toBeNull();
      expect(Math.abs((res.iv as number) - targetVol)).toBeLessThan(1e-4);
    }

    const belowLb = solveImpliedVolatility(100, 25000, 24000, 30 / 365, 0.065, "CE");
    expect(belowLb.converged).toBe(false);
    expect(belowLb.reason).toBe("BELOW_NO_ARBITRAGE_LOWER_BOUND");

    const aboveUb = solveImpliedVolatility(25500, 25000, 24000, 30 / 365, 0.065, "CE");
    expect(aboveUb.converged).toBe(false);
    expect(aboveUb.reason).toBe("ABOVE_NO_ARBITRAGE_UPPER_BOUND");
  });

  it("analyzes multi-leg strategies (Bull Call Spread, Iron Condor, Stress Matrix)", () => {
    const bcs = analyzeFnoStrategy(
      [
        { instrument_type: "CE", side: "BUY", strike: 24000, quantity: 50, entry_price: 200 },
        { instrument_type: "CE", side: "SELL", strike: 24200, quantity: 50, entry_price: 110 },
      ],
      24000
    );
    expect(bcs.strategyName).toBe("Bull Call Spread");
    expect(bcs.cashflowType).toBe("NET_DEBIT");
    expect(bcs.netEntryCashflow).toBe(-4500);
    expect(bcs.breakevens).toEqual([24090]);
    expect(bcs.maxLoss).toBe(4500);
    expect(bcs.maxProfit).toBe(5500);
    expect(bcs.stressMatrix.rows).toHaveLength(5);
    expect(bcs.stressMatrix.rows[0].scenarios).toHaveLength(3);

    const condor = analyzeFnoStrategy(
      [
        { instrument_type: "PE", side: "BUY", strike: 23600, quantity: 50, entry_price: 50 },
        { instrument_type: "PE", side: "SELL", strike: 23800, quantity: 50, entry_price: 110 },
        { instrument_type: "CE", side: "SELL", strike: 24200, quantity: 50, entry_price: 105 },
        { instrument_type: "CE", side: "BUY", strike: 24400, quantity: 50, entry_price: 45 },
      ],
      24000
    );
    expect(condor.strategyName).toBe("Iron Condor");
    expect(condor.netEntryCashflow).toBe(6000);
    expect(condor.maxProfit).toBe(6000);
    expect(condor.maxLoss).toBe(4000);
    expect(condor.breakevens).toEqual([23680, 24320]);
  });

  it("computes ICAI F&O turnover and Sec 44AB audit thresholds", () => {
    const res = calculateIcaiFnoTurnover([
      { instrument_type: "FUT", side: "BUY", quantity: 50, entry_price: 24000, exit_price: 24200 },
      { instrument_type: "CE", side: "BUY", quantity: 50, entry_price: 150, exit_price: 100 },
      { instrument_type: "PE", side: "SELL", quantity: 50, entry_price: 120, exit_price: 40 },
    ]);
    expect(res.futuresTurnover).toBe(10000);
    expect(res.optionsTurnover).toBe(12500);
    expect(res.totalTurnover).toBe(22500);
    expect(res.grossPnl).toBe(11500);
    expect(res.totalCharges).toBeGreaterThan(0);
    expect(res.netPnl).toBeLessThan(res.grossPnl);
    expect(res.taxAuditRequired).toBe(false);
    expect(res.auditStatus).toBe("WITHIN_LIMIT");

    const warn = calculateIcaiFnoTurnover([
      { instrument_type: "FUT", side: "BUY", pnl: 85_000_000, charges: 10_000 },
    ]);
    expect(warn.advisoryWarning).toBe(true);
    expect(warn.taxAuditRequired).toBe(false);
    expect(warn.auditStatus).toBe("APPROACHING_THRESHOLD");

    const audit = calculateIcaiFnoTurnover([
      { instrument_type: "FUT", side: "BUY", pnl: 105_000_000, charges: 15_000 },
    ]);
    expect(audit.advisoryWarning).toBe(true);
    expect(audit.taxAuditRequired).toBe(true);
    expect(audit.auditStatus).toBe("AUDIT_REQUIRED");
  });

  it("preserves sub-paise tick precision in calculateIcaiFnoTurnover without premature subMoney rounding", () => {
    const res = calculateIcaiFnoTurnover([
      { instrument_type: "FUT", side: "BUY", quantity: 1000, entry_price: 83.124, exit_price: 83.129 },
    ]);
    // 1000 * (83.129 - 83.124) = 5.00 exact (not 10.00 from pre-rounding 83.129->83.13 & 83.124->83.12)
    expect(res.grossPnl).toBe(5);
    expect(res.futuresTurnover).toBe(5);
  });

  it("fails closed with INCOMPLETE_MARKET_DATA and null Greeks/stress matrix when option legs omit IV and expiry", () => {
    const incomplete = analyzeFnoStrategy(
      [
        { instrument_type: "CE", side: "BUY", strike: 24000, quantity: 50, entry_price: 200 },
        { instrument_type: "CE", side: "SELL", strike: 24200, quantity: 50, entry_price: 110 },
      ],
      24000
    );
    expect(incomplete.portfolioGreeks.available).toBe(false);
    expect(incomplete.portfolioGreeks.status).toBe("INCOMPLETE_MARKET_DATA");
    expect(incomplete.portfolioGreeks.netDelta).toBeNull();
    expect(incomplete.portfolioGreeks.netThetaPerDay).toBeNull();
    expect(incomplete.portfolioGreeks.missingReasons).toContain("expiry");
    expect(incomplete.portfolioGreeks.missingReasons).toContain("iv_or_option_price");
    expect(incomplete.stressMatrix.available).toBe(false);
    expect(incomplete.stressMatrix.rows[0].scenarios[0].pnl).toBeNull();
  });

  it("solves IV from option chain quotes and keeps theoretical BSM Greeks separate from broker Greeks", () => {
    const tDays = 30;
    const expectedBsm = calculateOptionGreeks(24000, 24000, tDays / 365, 0.065, 0.22, "CE");
    const res = analyzeFnoStrategy(
      [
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
      24000,
      {
        optionChain: [
          {
            symbol: "NIFTY",
            instrument_type: "CE",
            strike: 24000,
            ltp: expectedBsm.theoreticalPrice,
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
      }
    );

    expect(res.portfolioGreeks.available).toBe(true);
    expect(res.portfolioGreeks.methodology).toBe("BSM_THEORETICAL");
    expect(res.portfolioGreeks.netDelta).toBeCloseTo(expectedBsm.delta * 50, 2);

    expect(res.brokerGreeks.available).toBe(true);
    expect(res.brokerGreeks.methodology).toBe("BROKER_REPORTED");
    expect(res.brokerGreeks.sources).toEqual(["ZERODHA_KITE"]);
    expect(res.brokerGreeks.netDelta).toBe(26);
    expect(res.brokerGreeks.netDelta).not.toBe(res.portfolioGreeks.netDelta);
  });
});
