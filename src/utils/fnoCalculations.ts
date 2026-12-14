/**
 * Zerodha Kite standard brokerage and statutory charges calculations for F&O derivatives.
 * Applicable to NSE / BSE Futures and Options.
 */

import { addMoney, mulMoney, roundMoney, subMoney, sumMoney } from "@/utils/money";

export interface ZerodhaChargesBreakdown {
  brokerage: number;
  stt: number;
  exchangeCharges: number;
  sebiCharges: number;
  stampDuty: number;
  gst: number;
  totalCharges: number;
  turnover: number;
}

export function calculateZerodhaCharges(
  instrumentType: "CE" | "PE" | "FUT",
  side: "BUY" | "SELL",
  quantity: number,
  price: number
): ZerodhaChargesBreakdown {
  if (!Number.isFinite(quantity) || !Number.isFinite(price) || quantity <= 0 || price < 0) {
    return {
      brokerage: 0,
      stt: 0,
      exchangeCharges: 0,
      sebiCharges: 0,
      stampDuty: 0,
      gst: 0,
      totalCharges: 0,
      turnover: 0,
    };
  }

  const turnover = roundMoney(quantity * price);

  // Zerodha Flat Brokerage: ₹20 per executed order or 0.03% (whichever is lower)
  const brokerage = Math.min(20, roundMoney(turnover * 0.0003));

  // STT / CTT (Securities Transaction Tax)
  let stt = 0;
  if (instrumentType === "FUT") {
    // Futures: 0.02% on sell side turnover
    if (side === "SELL") stt = roundMoney(turnover * 0.0002);
  } else {
    // Options: 0.125% of premium on sell side turnover
    if (side === "SELL") stt = roundMoney(turnover * 0.00125);
  }

  // Exchange transaction charges (NSE)
  // Options: 0.0495% of premium
  // Futures: 0.0019% of turnover
  const exchangeCharges =
    instrumentType === "FUT"
      ? roundMoney(turnover * 0.000019)
      : roundMoney(turnover * 0.000495);

  // SEBI turnover charges: ₹10 / crore (0.000001)
  const sebiCharges = roundMoney(turnover * 0.000001);

  // Stamp Duty (on BUY side only): 0.002% for futures, 0.003% for options
  let stampDuty = 0;
  if (side === "BUY") {
    stampDuty = roundMoney(turnover * (instrumentType === "FUT" ? 0.00002 : 0.00003));
  }

  // GST: 18% on (Brokerage + Exchange Charges + SEBI Charges)
  const gst = roundMoney((brokerage + exchangeCharges + sebiCharges) * 0.18);

  const totalCharges = roundMoney(brokerage + stt + exchangeCharges + sebiCharges + stampDuty + gst);

  return {
    brokerage,
    stt,
    exchangeCharges,
    sebiCharges,
    stampDuty,
    gst,
    totalCharges,
    turnover,
  };
}

/**
 * Normal cumulative distribution function for Option Greeks.
 */
export function normalCDF(x: number): number {
  const a1 = 0.254829592;
  const a2 = -0.284496736;
  const a3 = 1.421413741;
  const a4 = -1.453152027;
  const a5 = 1.061405429;
  const p = 0.3275911;

  const sign = x < 0 ? -1 : 1;
  const absX = Math.abs(x) / Math.sqrt(2.0);

  const t = 1.0 / (1.0 + p * absX);
  const erf =
    1.0 -
    ((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t * Math.exp(-absX * absX);

  return 0.5 * (1.0 + sign * erf);
}

/**
 * Computes Put-Call Ratio (PCR).
 */
export function calculatePCR(totalCallOi: number, totalPutOi: number): number {
  if (totalCallOi <= 0) return 1.0;
  return +(totalPutOi / totalCallOi).toFixed(2);
}

/**
 * Interprets PCR market sentiment.
 */
export function interpretPCR(pcr: number): "Bullish" | "Neutral" | "Bearish" {
  if (pcr >= 1.2) return "Bullish";
  if (pcr <= 0.8) return "Bearish";
  return "Neutral";
}

// ============================================================================
// Quantitative F&O Engine (BSM Greeks, IV Solver, Multi-Leg Strategy & ICAI)
// ============================================================================

export type OptionType = "CE" | "PE";
export type InstrumentType = "CE" | "PE" | "FUT";
export type TradeSide = "BUY" | "SELL";
export type Moneyness = "ITM" | "ATM" | "OTM";

export interface OptionGreeksResult {
  theoreticalPrice: number;
  delta: number;
  gamma: number;
  thetaPerDay: number;
  vegaPer1Pct: number;
  rho: number;
  intrinsicValue: number;
  timeValue: number;
  moneyness: Moneyness;
}

export interface ImpliedVolatilityResult {
  iv: number | null;
  converged: boolean;
  iterations: number;
  reason: string;
}

export interface StrategyLegInput {
  instrument_type: InstrumentType;
  side: TradeSide;
  strike?: number;
  strike_price?: number;
  quantity?: number;
  lots?: number;
  entry_price: number;
  lot_size?: number;
  expiry_days?: number;
  iv?: number;
}

export interface StrategyAnalysisOptions {
  riskFreeRate?: number;
  dividendYield?: number;
  defaultIv?: number;
  defaultExpiryDays?: number;
}

export interface StrategyPayoffPoint {
  spot: number;
  payoff: number;
  netPayoff: number;
}

export interface PortfolioGreeksSummary {
  netDelta: number;
  netGamma: number;
  netThetaPerDay: number;
  netVegaPer1Pct: number;
  netRho: number;
}

export interface StressMatrixScenario {
  spotShockPct: number;
  ivShockPct: number;
  shockedSpot: number;
  pnl: number;
  netPnl: number;
}

export interface StressMatrixRow {
  spotShockPct: number;
  shockedSpot: number;
  scenarios: StressMatrixScenario[];
}

export interface StrategyAnalysisResult {
  strategyName: string;
  spot: number;
  netEntryCashflow: number;
  cashflowType: "NET_CREDIT" | "NET_DEBIT" | "NEUTRAL";
  totalCharges: number;
  legCharges: ZerodhaChargesBreakdown[];
  breakevens: number[];
  maxProfit: number | "UNLIMITED";
  maxLoss: number | "UNLIMITED";
  riskRewardRatio: number | null;
  payoffCurve: StrategyPayoffPoint[];
  portfolioGreeks: PortfolioGreeksSummary;
  stressMatrix: {
    spotShocksPct: number[];
    ivShocksPct: number[];
    rows: StressMatrixRow[];
  };
}

export interface IcaiTradeInput {
  instrument_type: InstrumentType;
  side?: TradeSide;
  quantity?: number;
  entry_price?: number;
  exit_price?: number;
  pnl?: number;
  charges?: number;
  total_charges?: number;
  sell_turnover?: number;
}

export interface IcaiTradeBreakdown {
  index: number;
  instrumentType: InstrumentType;
  side: TradeSide;
  grossPnl: number;
  charges: number;
  netPnl: number;
  sellTurnover: number;
  icaiTurnover: number;
}

export interface IcaiTurnoverAuditResult {
  totalTurnover: number;
  futuresTurnover: number;
  optionsTurnover: number;
  grossPnl: number;
  totalCharges: number;
  netPnl: number;
  sec44abThreshold: number;
  taxAuditRequired: boolean;
  advisoryWarning: boolean;
  auditStatus: "WITHIN_LIMIT" | "APPROACHING_THRESHOLD" | "AUDIT_REQUIRED";
  auditMessage: string;
  tradeCount: number;
  tradeBreakdowns: IcaiTradeBreakdown[];
}

const SQRT_2PI = Math.sqrt(2.0 * Math.PI);
const DEFAULT_RISK_FREE_RATE = 0.065;
const DEFAULT_IV = 0.15;
const DEFAULT_EXPIRY_DAYS = 30;
const SPOT_SHOCKS = [-0.1, -0.05, 0.0, 0.05, 0.1] as const;
const IV_SHOCKS = [-0.05, 0.0, 0.05] as const;
const SEC_44AB_DIGITAL_LIMIT = 100_000_000; // ₹10 Crore
const SEC_44AB_WARNING_LIMIT = 80_000_000;  // ₹8 Crore advisory threshold

function normalPDF(x: number): number {
  return Math.exp(-0.5 * x * x) / SQRT_2PI;
}

function roundTo(val: number, decimals: number): number {
  if (!Number.isFinite(val)) return 0;
  if (decimals === 2) return roundMoney(val);
  const factor = 10 ** decimals;
  const sign = val < 0 ? -1 : 1;
  const res = (sign * Math.round((Math.abs(val) + 1e-12) * factor)) / factor;
  return Object.is(res, -0) ? 0 : res;
}

function assertFinitePositive(val: number, name: string): void {
  if (!Number.isFinite(val) || val <= 0) {
    throw new Error(`${name} must be a finite positive number`);
  }
}

function assertFiniteNonNegative(val: number, name: string): void {
  if (!Number.isFinite(val) || val < 0) {
    throw new Error(`${name} must be a finite non-negative number`);
  }
}

function classifyMoneyness(spot: number, strike: number, optionType: OptionType): Moneyness {
  if (Math.abs(spot - strike) / strike <= 0.005) return "ATM";
  if (optionType === "CE") return spot > strike ? "ITM" : "OTM";
  return spot < strike ? "ITM" : "OTM";
}

function bsmRawPriceAndVega(
  spot: number,
  strike: number,
  t: number,
  r: number,
  vol: number,
  optionType: OptionType,
  q = 0
): { price: number; vega: number } {
  const sqrtT = Math.sqrt(t);
  const volSqrtT = vol * sqrtT;
  const d1 = (Math.log(spot / strike) + (r - q + 0.5 * vol * vol) * t) / volSqrtT;
  const d2 = d1 - volSqrtT;
  const dfR = Math.exp(-r * t);
  const dfQ = Math.exp(-q * t);

  const price =
    optionType === "CE"
      ? spot * dfQ * normalCDF(d1) - strike * dfR * normalCDF(d2)
      : strike * dfR * normalCDF(-d2) - spot * dfQ * normalCDF(-d1);

  const vega = spot * dfQ * normalPDF(d1) * sqrtT;
  return { price, vega };
}

/**
 * Black-Scholes-Merton European option pricing and Greeks with continuous dividend yield.
 * Handles T <= 0 expiry boundary cleanly (intrinsic value, delta 0/±1, zero gamma/vega/theta).
 */
export function calculateOptionGreeks(
  spot: number,
  strike: number,
  timeToExpiryYears: number,
  riskFreeRate: number,
  volatility: number,
  optionType: OptionType,
  dividendYield = 0
): OptionGreeksResult {
  assertFinitePositive(spot, "spot");
  assertFinitePositive(strike, "strike");
  if (!Number.isFinite(timeToExpiryYears)) throw new Error("timeToExpiryYears must be finite");
  if (!Number.isFinite(riskFreeRate)) throw new Error("riskFreeRate must be finite");
  assertFiniteNonNegative(volatility, "volatility");
  if (!Number.isFinite(dividendYield)) throw new Error("dividendYield must be finite");

  const intrinsic = optionType === "CE" ? Math.max(spot - strike, 0) : Math.max(strike - spot, 0);
  const moneyness = classifyMoneyness(spot, strike, optionType);

  if (timeToExpiryYears <= 0) {
    const delta =
      optionType === "CE" ? (spot > strike ? 1 : 0) : spot < strike ? -1 : 0;
    return {
      theoreticalPrice: roundTo(intrinsic, 4),
      delta,
      gamma: 0,
      thetaPerDay: 0,
      vegaPer1Pct: 0,
      rho: 0,
      intrinsicValue: roundTo(intrinsic, 4),
      timeValue: 0,
      moneyness,
    };
  }

  if (volatility === 0) {
    const dfR = Math.exp(-riskFreeRate * timeToExpiryYears);
    const dfQ = Math.exp(-dividendYield * timeToExpiryYears);
    const fwd = spot * Math.exp((riskFreeRate - dividendYield) * timeToExpiryYears);
    let price = 0;
    let delta = 0;
    let rho = 0;
    if (optionType === "CE") {
      price = Math.max(fwd - strike, 0) * dfR;
      delta = fwd > strike ? dfQ : 0;
      rho = fwd > strike ? (strike * timeToExpiryYears * dfR) / 100 : 0;
    } else {
      price = Math.max(strike - fwd, 0) * dfR;
      delta = fwd < strike ? -dfQ : 0;
      rho = fwd < strike ? (-strike * timeToExpiryYears * dfR) / 100 : 0;
    }
    return {
      theoreticalPrice: roundTo(price, 4),
      delta: roundTo(delta, 6),
      gamma: 0,
      thetaPerDay: 0,
      vegaPer1Pct: 0,
      rho: roundTo(rho, 6),
      intrinsicValue: roundTo(intrinsic, 4),
      timeValue: roundTo(price - intrinsic, 4),
      moneyness,
    };
  }

  const sqrtT = Math.sqrt(timeToExpiryYears);
  const volSqrtT = volatility * sqrtT;
  const d1 =
    (Math.log(spot / strike) +
      (riskFreeRate - dividendYield + 0.5 * volatility * volatility) * timeToExpiryYears) /
    volSqrtT;
  const d2 = d1 - volSqrtT;

  const dfR = Math.exp(-riskFreeRate * timeToExpiryYears);
  const dfQ = Math.exp(-dividendYield * timeToExpiryYears);
  const pdfD1 = normalPDF(d1);

  let price: number;
  let delta: number;
  let annualTheta: number;
  let rho: number;

  if (optionType === "CE") {
    const cdfD1 = normalCDF(d1);
    const cdfD2 = normalCDF(d2);
    price = spot * dfQ * cdfD1 - strike * dfR * cdfD2;
    delta = dfQ * cdfD1;
    annualTheta =
      -(spot * dfQ * pdfD1 * volatility) / (2 * sqrtT) -
      riskFreeRate * strike * dfR * cdfD2 +
      dividendYield * spot * dfQ * cdfD1;
    rho = (strike * timeToExpiryYears * dfR * cdfD2) / 100;
  } else {
    const cdfNegD1 = normalCDF(-d1);
    const cdfNegD2 = normalCDF(-d2);
    price = strike * dfR * cdfNegD2 - spot * dfQ * cdfNegD1;
    delta = dfQ * (normalCDF(d1) - 1);
    annualTheta =
      -(spot * dfQ * pdfD1 * volatility) / (2 * sqrtT) +
      riskFreeRate * strike * dfR * cdfNegD2 -
      dividendYield * spot * dfQ * cdfNegD1;
    rho = (-strike * timeToExpiryYears * dfR * cdfNegD2) / 100;
  }

  const gamma = (dfQ * pdfD1) / (spot * volSqrtT);
  const vegaPer1Pct = (spot * dfQ * pdfD1 * sqrtT) / 100;
  const thetaPerDay = annualTheta / 365;

  return {
    theoreticalPrice: roundTo(price, 4),
    delta: roundTo(delta, 6),
    gamma: roundTo(gamma, 6),
    thetaPerDay: roundTo(thetaPerDay, 6),
    vegaPer1Pct: roundTo(vegaPer1Pct, 6),
    rho: roundTo(rho, 6),
    intrinsicValue: roundTo(intrinsic, 4),
    timeValue: roundTo(price - intrinsic, 4),
    moneyness,
  };
}

/**
 * Hybrid Newton-Raphson + bisection Implied Volatility solver bounded on [0.005, 5.0].
 * Explicitly reports no-arbitrage bound violations and convergence status.
 */
export function solveImpliedVolatility(
  marketPrice: number,
  spot: number,
  strike: number,
  timeToExpiryYears: number,
  riskFreeRate: number,
  optionType: OptionType,
  dividendYield = 0
): ImpliedVolatilityResult {
  if (!Number.isFinite(marketPrice)) throw new Error("marketPrice must be finite");
  assertFinitePositive(spot, "spot");
  assertFinitePositive(strike, "strike");
  if (!Number.isFinite(timeToExpiryYears)) throw new Error("timeToExpiryYears must be finite");
  if (!Number.isFinite(riskFreeRate)) throw new Error("riskFreeRate must be finite");
  if (!Number.isFinite(dividendYield)) throw new Error("dividendYield must be finite");

  if (timeToExpiryYears <= 0) {
    return { iv: null, converged: false, iterations: 0, reason: "EXPIRED_OPTION" };
  }
  if (marketPrice <= 0) {
    return { iv: null, converged: false, iterations: 0, reason: "NON_POSITIVE_MARKET_PRICE" };
  }

  const dfR = Math.exp(-riskFreeRate * timeToExpiryYears);
  const dfQ = Math.exp(-dividendYield * timeToExpiryYears);
  const lowerBound =
    optionType === "CE"
      ? Math.max(0, spot * dfQ - strike * dfR)
      : Math.max(0, strike * dfR - spot * dfQ);
  const upperBound = optionType === "CE" ? spot * dfQ : strike * dfR;

  if (marketPrice < lowerBound - 1e-6) {
    return { iv: null, converged: false, iterations: 0, reason: "BELOW_NO_ARBITRAGE_LOWER_BOUND" };
  }
  if (marketPrice >= upperBound - 1e-6) {
    return { iv: null, converged: false, iterations: 0, reason: "ABOVE_NO_ARBITRAGE_UPPER_BOUND" };
  }

  let lo = 0.005;
  let hi = 5.0;
  const priceLo = bsmRawPriceAndVega(spot, strike, timeToExpiryYears, riskFreeRate, lo, optionType, dividendYield).price;
  if (marketPrice < priceLo - 1e-6) {
    return { iv: null, converged: false, iterations: 0, reason: "BELOW_MIN_VOLATILITY_BOUND" };
  }
  const priceHi = bsmRawPriceAndVega(spot, strike, timeToExpiryYears, riskFreeRate, hi, optionType, dividendYield).price;
  if (marketPrice > priceHi + 1e-6) {
    return { iv: null, converged: false, iterations: 0, reason: "ABOVE_MAX_VOLATILITY_BOUND" };
  }

  let sigma = Math.min(Math.max(Math.sqrt((2 * Math.PI) / timeToExpiryYears) * (marketPrice / spot), 0.05), 2.0);
  const tol = 1e-6;
  const maxIterations = 100;

  for (let iter = 1; iter <= maxIterations; iter++) {
    const { price: modelPrice, vega } = bsmRawPriceAndVega(
      spot,
      strike,
      timeToExpiryYears,
      riskFreeRate,
      sigma,
      optionType,
      dividendYield
    );
    const diff = modelPrice - marketPrice;

    if (Math.abs(diff) < tol) {
      return { iv: roundTo(sigma, 6), converged: true, iterations: iter, reason: "CONVERGED" };
    }

    if (diff < 0) lo = Math.max(lo, sigma);
    else hi = Math.min(hi, sigma);

    let nextSigma: number | null = null;
    if (vega > 1e-8) {
      const candidate = sigma - diff / vega;
      if (candidate > lo && candidate < hi) {
        nextSigma = candidate;
      }
    }
    if (nextSigma === null) {
      nextSigma = 0.5 * (lo + hi);
    }

    if (Math.abs(hi - lo) < 1e-7) {
      return {
        iv: roundTo(0.5 * (lo + hi), 6),
        converged: true,
        iterations: iter,
        reason: "CONVERGED_BISECTION",
      };
    }
    sigma = nextSigma;
  }

  return {
    iv: roundTo(sigma, 6),
    converged: false,
    iterations: maxIterations,
    reason: "MAX_ITERATIONS_REACHED",
  };
}

interface NormalizedLeg {
  instrument_type: InstrumentType;
  side: TradeSide;
  strike: number;
  quantity: number;
  entry_price: number;
  lot_size: number;
  expiry_days: number;
  iv: number;
}

function legExpiryPayoff(leg: NormalizedLeg, spotAtExpiry: number): number {
  const sign = leg.side === "BUY" ? 1 : -1;
  if (leg.instrument_type === "FUT") {
    return sign * (spotAtExpiry - leg.entry_price) * leg.quantity;
  }
  const intrinsic =
    leg.instrument_type === "CE"
      ? Math.max(spotAtExpiry - leg.strike, 0)
      : Math.max(leg.strike - spotAtExpiry, 0);
  return sign * (intrinsic - leg.entry_price) * leg.quantity;
}

function classifyStrategy(legs: NormalizedLeg[]): string {
  const n = legs.length;
  if (n === 0) return "Empty";
  if (n === 1) {
    const leg = legs[0];
    const map: Record<string, string> = {
      "FUT:BUY": "Long Futures",
      "FUT:SELL": "Short Futures",
      "CE:BUY": "Long Call",
      "CE:SELL": "Short Call",
      "PE:BUY": "Long Put",
      "PE:SELL": "Short Put",
    };
    return map[`${leg.instrument_type}:${leg.side}`] || "Custom";
  }

  if (n === 2) {
    const [l1, l2] = legs;
    const types = new Set([l1.instrument_type, l2.instrument_type]);
    if (types.has("CE") && types.has("PE")) {
      const ce = l1.instrument_type === "CE" ? l1 : l2;
      const pe = l1.instrument_type === "PE" ? l1 : l2;
      if (ce.side === pe.side) {
        const sameStrike = Math.abs(ce.strike - pe.strike) < 1e-6;
        if (ce.side === "BUY") return sameStrike ? "Long Straddle" : "Long Strangle";
        return sameStrike ? "Short Straddle" : "Short Strangle";
      }
    } else if (types.size === 1 && types.has("CE")) {
      const buyLeg = l1.side === "BUY" ? l1 : l2.side === "BUY" ? l2 : null;
      const sellLeg = l1.side === "SELL" ? l1 : l2.side === "SELL" ? l2 : null;
      if (buyLeg && sellLeg) {
        return buyLeg.strike < sellLeg.strike ? "Bull Call Spread" : "Bear Call Spread";
      }
    } else if (types.size === 1 && types.has("PE")) {
      const buyLeg = l1.side === "BUY" ? l1 : l2.side === "BUY" ? l2 : null;
      const sellLeg = l1.side === "SELL" ? l1 : l2.side === "SELL" ? l2 : null;
      if (buyLeg && sellLeg) {
        return buyLeg.strike > sellLeg.strike ? "Bear Put Spread" : "Bull Put Spread";
      }
    } else if (types.has("FUT") && types.has("CE")) {
      const fut = l1.instrument_type === "FUT" ? l1 : l2;
      const ce = l1.instrument_type === "CE" ? l1 : l2;
      if (fut.side === "BUY" && ce.side === "SELL") return "Covered Call";
    } else if (types.has("FUT") && types.has("PE")) {
      const fut = l1.instrument_type === "FUT" ? l1 : l2;
      const pe = l1.instrument_type === "PE" ? l1 : l2;
      if (fut.side === "BUY" && pe.side === "BUY") return "Protective Put";
    }
  }

  if (n === 4) {
    const puts = legs.filter((l) => l.instrument_type === "PE").sort((a, b) => a.strike - b.strike);
    const calls = legs.filter((l) => l.instrument_type === "CE").sort((a, b) => a.strike - b.strike);
    if (
      puts.length === 2 &&
      calls.length === 2 &&
      puts[0].side === "BUY" &&
      puts[1].side === "SELL" &&
      calls[0].side === "SELL" &&
      calls[1].side === "BUY"
    ) {
      return Math.abs(puts[1].strike - calls[0].strike) < 1e-6 ? "Iron Butterfly" : "Iron Condor";
    }
  }

  return "Custom";
}

/**
 * Multi-leg F&O strategy payoff, exact breakeven root finding, Zerodha charges,
 * strategy classification, aggregated portfolio Greeks, and Spot x IV shock matrix.
 */
export function analyzeFnoStrategy(
  legs: StrategyLegInput[],
  spot: number,
  options?: StrategyAnalysisOptions
): StrategyAnalysisResult {
  if (!Array.isArray(legs) || legs.length === 0) {
    throw new Error("Strategy must contain at least one leg");
  }
  assertFinitePositive(spot, "spot");

  const r = options?.riskFreeRate ?? DEFAULT_RISK_FREE_RATE;
  const q = options?.dividendYield ?? 0;
  const defaultIv = options?.defaultIv ?? DEFAULT_IV;
  const defaultExpiryDays = options?.defaultExpiryDays ?? DEFAULT_EXPIRY_DAYS;

  const normalizedLegs: NormalizedLeg[] = [];
  let netEntryCashflow = 0;
  let totalCharges = 0;
  const legCharges: ZerodhaChargesBreakdown[] = [];

  for (let i = 0; i < legs.length; i++) {
    const raw = legs[i];
    const lotSize = raw.lot_size ?? 1;
    const qty = raw.quantity ?? (raw.lots !== undefined ? raw.lots * lotSize : NaN);
    assertFinitePositive(qty, `legs[${i}].quantity`);
    assertFiniteNonNegative(raw.entry_price, `legs[${i}].entry_price`);

    const strikeRaw = raw.strike ?? raw.strike_price;
    const strike =
      raw.instrument_type === "FUT"
        ? strikeRaw ?? raw.entry_price
        : (() => {
            if (strikeRaw === undefined) throw new Error(`legs[${i}] option leg requires strike`);
            assertFinitePositive(strikeRaw, `legs[${i}].strike`);
            return strikeRaw;
          })();

    const leg: NormalizedLeg = {
      instrument_type: raw.instrument_type,
      side: raw.side,
      strike,
      quantity: qty,
      entry_price: raw.entry_price,
      lot_size: lotSize,
      expiry_days: raw.expiry_days ?? defaultExpiryDays,
      iv: raw.iv ?? defaultIv,
    };
    normalizedLegs.push(leg);

    if (leg.instrument_type !== "FUT") {
      const legCashflow = mulMoney(leg.entry_price, leg.quantity);
      netEntryCashflow =
        leg.side === "SELL"
          ? addMoney(netEntryCashflow, legCashflow)
          : subMoney(netEntryCashflow, legCashflow);
    }

    const ch = calculateZerodhaCharges(leg.instrument_type, leg.side, leg.quantity, leg.entry_price);
    legCharges.push(ch);
    totalCharges = addMoney(totalCharges, ch.totalCharges);
  }

  const cashflowType: "NET_CREDIT" | "NET_DEBIT" | "NEUTRAL" =
    netEntryCashflow > 0 ? "NET_CREDIT" : netEntryCashflow < 0 ? "NET_DEBIT" : "NEUTRAL";

  const optionStrikes = Array.from(
    new Set(normalizedLegs.filter((l) => l.instrument_type !== "FUT").map((l) => l.strike))
  ).sort((a, b) => a - b);

  const maxK = optionStrikes.length > 0 ? optionStrikes[optionStrikes.length - 1] : spot;
  const rightTailSlope = normalizedLegs.reduce((acc, l) => {
    if (l.instrument_type === "CE" || l.instrument_type === "FUT") {
      return acc + (l.side === "BUY" ? 1 : -1) * l.quantity;
    }
    return acc;
  }, 0);

  const kinkPoints = Array.from(
    new Set([0, spot, ...optionStrikes, Math.max(spot * 2, maxK * 2)])
  ).sort((a, b) => a - b);

  const kinkPayoffs = kinkPoints.map((x) =>
    normalizedLegs.reduce((sum, l) => sum + legExpiryPayoff(l, x), 0)
  );

  const breakevens: number[] = [];
  const pushBreakeven = (val: number) => {
    const rounded = roundMoney(val);
    if (breakevens.length === 0 || Math.abs(breakevens[breakevens.length - 1] - rounded) > 1e-4) {
      breakevens.push(rounded);
    }
  };

  for (let i = 0; i < kinkPoints.length - 1; i++) {
    const x0 = kinkPoints[i];
    const x1 = kinkPoints[i + 1];
    const y0 = kinkPayoffs[i];
    const y1 = kinkPayoffs[i + 1];

    if (Math.abs(y0) < 1e-6) {
      pushBreakeven(x0);
    } else if (y0 * y1 < 0) {
      pushBreakeven(x0 - (y0 * (x1 - x0)) / (y1 - y0));
    }
  }

  const lastX = kinkPoints[kinkPoints.length - 1];
  const lastY = kinkPayoffs[kinkPayoffs.length - 1];
  if (Math.abs(lastY) < 1e-6) {
    pushBreakeven(lastX);
  } else if (Math.abs(rightTailSlope) > 1e-9 && lastY * rightTailSlope < 0) {
    const farRoot = lastX - lastY / rightTailSlope;
    if (farRoot > lastX) pushBreakeven(farRoot);
  }

  // ±25% spot grid + all strikes inside the window
  const lowGrid = spot * 0.75;
  const highGrid = spot * 1.25;
  const gridSet = new Set<number>();
  for (let i = 0; i <= 40; i++) {
    gridSet.add(roundMoney(lowGrid + ((highGrid - lowGrid) * i) / 40));
  }
  for (const k of optionStrikes) {
    if (k >= lowGrid && k <= highGrid) gridSet.add(roundMoney(k));
  }
  gridSet.add(roundMoney(spot));

  const payoffCurve: StrategyPayoffPoint[] = Array.from(gridSet)
    .sort((a, b) => a - b)
    .map((px) => {
      const gross = roundMoney(normalizedLegs.reduce((sum, l) => sum + legExpiryPayoff(l, px), 0));
      return {
        spot: px,
        payoff: gross,
        netPayoff: subMoney(gross, totalCharges),
      };
    });

  const finiteMax = Math.max(...kinkPayoffs);
  const finiteMin = Math.min(...kinkPayoffs);
  const maxProfit: number | "UNLIMITED" =
    rightTailSlope > 1e-9 ? "UNLIMITED" : roundMoney(finiteMax);
  const maxLoss: number | "UNLIMITED" =
    rightTailSlope < -1e-9 ? "UNLIMITED" : roundMoney(Math.abs(Math.min(0, finiteMin)));

  const riskRewardRatio =
    typeof maxProfit === "number" && typeof maxLoss === "number" && maxLoss > 0
      ? roundTo(maxProfit / maxLoss, 4)
      : null;

  // Portfolio aggregated Greeks
  let netDelta = 0;
  let netGamma = 0;
  let netThetaPerDay = 0;
  let netVegaPer1Pct = 0;
  let netRho = 0;

  for (const leg of normalizedLegs) {
    const sign = leg.side === "BUY" ? 1 : -1;
    if (leg.instrument_type === "FUT") {
      netDelta += sign * leg.quantity;
    } else {
      const tYears = Math.max(0, leg.expiry_days) / 365;
      const g = calculateOptionGreeks(
        spot,
        leg.strike,
        tYears,
        r,
        leg.iv,
        leg.instrument_type,
        q
      );
      netDelta += sign * leg.quantity * g.delta;
      netGamma += sign * leg.quantity * g.gamma;
      netThetaPerDay += sign * leg.quantity * g.thetaPerDay;
      netVegaPer1Pct += sign * leg.quantity * g.vegaPer1Pct;
      netRho += sign * leg.quantity * g.rho;
    }
  }

  // Spot x IV Shock Stress Matrix
  const rows: StressMatrixRow[] = SPOT_SHOCKS.map((sShock) => {
    const shockedSpot = spot * (1 + sShock);
    const scenarios: StressMatrixScenario[] = IV_SHOCKS.map((ivShock) => {
      let totalPnl = 0;
      for (const leg of normalizedLegs) {
        const sign = leg.side === "BUY" ? 1 : -1;
        if (leg.instrument_type === "FUT") {
          totalPnl += sign * (shockedSpot - leg.entry_price) * leg.quantity;
        } else {
          const tYears = Math.max(0, leg.expiry_days) / 365;
          const shockedIv = Math.max(0.005, leg.iv + ivShock);
          const g = calculateOptionGreeks(
            shockedSpot,
            leg.strike,
            tYears,
            r,
            shockedIv,
            leg.instrument_type,
            q
          );
          totalPnl += sign * (g.theoreticalPrice - leg.entry_price) * leg.quantity;
        }
      }
      const roundedPnl = roundMoney(totalPnl);
      return {
        spotShockPct: roundTo(sShock * 100, 2),
        ivShockPct: roundTo(ivShock * 100, 2),
        shockedSpot: roundMoney(shockedSpot),
        pnl: roundedPnl,
        netPnl: subMoney(roundedPnl, totalCharges),
      };
    });

    return {
      spotShockPct: roundTo(sShock * 100, 2),
      shockedSpot: roundMoney(shockedSpot),
      scenarios,
    };
  });

  return {
    strategyName: classifyStrategy(normalizedLegs),
    spot: roundMoney(spot),
    netEntryCashflow,
    cashflowType,
    totalCharges,
    legCharges,
    breakevens,
    maxProfit,
    maxLoss,
    riskRewardRatio,
    payoffCurve,
    portfolioGreeks: {
      netDelta: roundTo(netDelta, 4),
      netGamma: roundTo(netGamma, 6),
      netThetaPerDay: roundTo(netThetaPerDay, 4),
      netVegaPer1Pct: roundTo(netVegaPer1Pct, 4),
      netRho: roundTo(netRho, 4),
    },
    stressMatrix: {
      spotShocksPct: SPOT_SHOCKS.map((x) => roundTo(x * 100, 2)),
      ivShocksPct: IV_SHOCKS.map((x) => roundTo(x * 100, 2)),
      rows,
    },
  };
}

/**
 * ICAI Guidance Note on Tax Audit u/s 44AB F&O Turnover & Statutory Audit Checker.
 * Turnover definition:
 *  - Futures (FUT): abs(pnl)
 *  - Option BUY legs: abs(pnl)
 *  - Option SELL legs: abs(pnl) + sell_turnover (premium received on option sales)
 * Sec 44AB digital-mode audit threshold: > ₹10,00,00,000 (₹10 Crore),
 * with advisory warning above ₹8,00,00,000 (₹8 Crore).
 */
export function calculateIcaiFnoTurnover(trades: IcaiTradeInput[]): IcaiTurnoverAuditResult {
  const turnoverParts: number[] = [];
  const futuresParts: number[] = [];
  const optionsParts: number[] = [];
  const pnlParts: number[] = [];
  const chargeParts: number[] = [];
  const tradeBreakdowns: IcaiTradeBreakdown[] = [];

  for (let i = 0; i < trades.length; i++) {
    const t = trades[i];
    const side: TradeSide = t.side ?? "BUY";
    const qty = t.quantity ?? 0;
    const entryP = t.entry_price ?? 0;
    const exitP = t.exit_price ?? 0;

    let tradePnl: number;
    if (t.pnl !== undefined && Number.isFinite(t.pnl)) {
      tradePnl = roundMoney(t.pnl);
    } else {
      assertFinitePositive(qty, `trades[${i}].quantity`);
      const sign = side === "BUY" ? 1 : -1;
      const priceDelta = Number(((exitP - entryP) * sign).toPrecision(12));
      tradePnl = mulMoney(qty, priceDelta);
    }

    let tradeCharges = 0;
    if (t.charges !== undefined && Number.isFinite(t.charges)) {
      tradeCharges = roundMoney(t.charges);
    } else if (t.total_charges !== undefined && Number.isFinite(t.total_charges)) {
      tradeCharges = roundMoney(t.total_charges);
    } else if (qty > 0 && (entryP > 0 || exitP > 0)) {
      const exitSide: TradeSide = side === "BUY" ? "SELL" : "BUY";
      const cIn = calculateZerodhaCharges(t.instrument_type, side, qty, entryP).totalCharges;
      const cOut = calculateZerodhaCharges(t.instrument_type, exitSide, qty, exitP).totalCharges;
      tradeCharges = addMoney(cIn, cOut);
    }

    const absPnl = roundMoney(Math.abs(tradePnl));
    let sellTurnover = 0;
    let legTurnover: number;

    if (t.instrument_type === "FUT") {
      legTurnover = absPnl;
      futuresParts.push(legTurnover);
    } else {
      if (t.sell_turnover !== undefined && Number.isFinite(t.sell_turnover)) {
        sellTurnover = roundMoney(t.sell_turnover);
      } else if (side === "SELL") {
        sellTurnover = mulMoney(qty, entryP);
      }
      legTurnover = addMoney(absPnl, sellTurnover);
      optionsParts.push(legTurnover);
    }

    turnoverParts.push(legTurnover);
    pnlParts.push(tradePnl);
    chargeParts.push(tradeCharges);

    tradeBreakdowns.push({
      index: i,
      instrumentType: t.instrument_type,
      side,
      grossPnl: tradePnl,
      charges: tradeCharges,
      netPnl: subMoney(tradePnl, tradeCharges),
      sellTurnover,
      icaiTurnover: legTurnover,
    });
  }

  const totalTurnover = sumMoney(turnoverParts);
  const futuresTurnover = sumMoney(futuresParts);
  const optionsTurnover = sumMoney(optionsParts);
  const grossPnl = sumMoney(pnlParts);
  const totalCharges = sumMoney(chargeParts);
  const netPnl = subMoney(grossPnl, totalCharges);

  const taxAuditRequired = totalTurnover > SEC_44AB_DIGITAL_LIMIT;
  const advisoryWarning = totalTurnover > SEC_44AB_WARNING_LIMIT;

  let auditStatus: "WITHIN_LIMIT" | "APPROACHING_THRESHOLD" | "AUDIT_REQUIRED";
  let auditMessage: string;

  if (taxAuditRequired) {
    auditStatus = "AUDIT_REQUIRED";
    auditMessage = `ICAI F&O turnover ₹${totalTurnover.toFixed(2)} exceeds ₹10 Cr Sec 44AB digital-mode limit; statutory tax audit u/s 44AB is mandatory.`;
  } else if (advisoryWarning) {
    auditStatus = "APPROACHING_THRESHOLD";
    auditMessage = `ICAI F&O turnover ₹${totalTurnover.toFixed(2)} exceeds ₹8 Cr advisory threshold; approaching ₹10 Cr Sec 44AB digital-mode audit limit.`;
  } else {
    auditStatus = "WITHIN_LIMIT";
    auditMessage = "ICAI F&O turnover is within the ₹10 Cr Sec 44AB digital-mode limit.";
  }

  return {
    totalTurnover,
    futuresTurnover,
    optionsTurnover,
    grossPnl,
    totalCharges,
    netPnl,
    sec44abThreshold: SEC_44AB_DIGITAL_LIMIT,
    taxAuditRequired,
    advisoryWarning,
    auditStatus,
    auditMessage,
    tradeCount: trades.length,
    tradeBreakdowns,
  };
}
