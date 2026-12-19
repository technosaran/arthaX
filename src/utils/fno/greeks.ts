import { roundMoney } from "@/utils/money";
import type {
  BrokerGreeksInput,
  ImpliedVolatilityResult,
  Moneyness,
  OptionChainQuote,
  OptionGreeksResult,
  OptionType,
  InstrumentType,
} from "./types";

export const DEFAULT_RISK_FREE_RATE = 0.065;
const SQRT_2PI = Math.sqrt(2.0 * Math.PI);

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

function normalPDF(x: number): number {
  return Math.exp(-0.5 * x * x) / SQRT_2PI;
}

export function roundTo(val: number, decimals: number): number {
  if (!Number.isFinite(val)) return 0;
  if (decimals === 2) return roundMoney(val);
  const factor = 10 ** decimals;
  const sign = val < 0 ? -1 : 1;
  const res = (sign * Math.round((Math.abs(val) + 1e-12) * factor)) / factor;
  return Object.is(res, -0) ? 0 : res;
}

export function assertFinitePositive(val: number, name: string): void {
  if (!Number.isFinite(val) || val <= 0) {
    throw new Error(`${name} must be a finite positive number`);
  }
}

export function assertFiniteNonNegative(val: number, name: string): void {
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

function parseUtcDateOnlyMs(raw: string | null | undefined): number | null {
  if (!raw || typeof raw !== "string") return null;
  const iso = raw.trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const ms = Date.parse(`${iso}T00:00:00.000Z`);
  return Number.isFinite(ms) ? ms : null;
}

export function computeExpiryDaysFromDate(
  expiryDate: string | null | undefined,
  valuationDate?: string | null
): number | null {
  const expMs = parseUtcDateOnlyMs(expiryDate);
  if (expMs === null) return null;
  const istTodayStr = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
  const valMs =
    parseUtcDateOnlyMs(valuationDate) ??
    Date.parse(`${istTodayStr}T00:00:00.000Z`);
  // Add 15:30 IST settlement window approximation (or exact calendar days >= 0)
  return Math.max(0, (expMs - valMs) / 86_400_000);
}

export function matchOptionChainQuote(
  chain: OptionChainQuote[] | undefined,
  params: {
    symbol?: string | null;
    instrument_type: InstrumentType;
    strike?: number | null;
    expiry_date?: string | null;
  }
): OptionChainQuote | null {
  if (!Array.isArray(chain) || chain.length === 0) return null;
  const symNorm = params.symbol ? params.symbol.trim().toUpperCase() : null;
  const expNorm = params.expiry_date ? params.expiry_date.trim().slice(0, 10) : null;

  for (const quote of chain) {
    if (quote.instrument_type && quote.instrument_type !== params.instrument_type) continue;
    if (symNorm && quote.symbol && quote.symbol.trim().toUpperCase() !== symNorm) continue;
    if (expNorm && quote.expiry_date && quote.expiry_date.trim().slice(0, 10) !== expNorm) continue;
    if (params.instrument_type !== "FUT") {
      const qStrike = quote.strike ?? quote.strike_price;
      if (qStrike === null || qStrike === undefined || !Number.isFinite(Number(qStrike))) continue;
      if (params.strike === null || params.strike === undefined) continue;
      if (Math.abs(Number(qStrike) - Number(params.strike)) > 1e-4) continue;
    }
    return quote;
  }
  return null;
}

export function extractQuotePrice(quote: {
  market_price?: number | null;
  ltp?: number | null;
  last_price?: number | null;
  mark_price?: number | null;
  bid?: number | null;
  ask?: number | null;
} | null | undefined): number | null {
  if (!quote) return null;
  for (const candidate of [quote.market_price, quote.ltp, quote.last_price, quote.mark_price]) {
    if (candidate !== null && candidate !== undefined && Number.isFinite(Number(candidate)) && Number(candidate) >= 0) {
      return Number(candidate);
    }
  }
  if (
    quote.bid !== null &&
    quote.bid !== undefined &&
    quote.ask !== null &&
    quote.ask !== undefined &&
    Number.isFinite(Number(quote.bid)) &&
    Number.isFinite(Number(quote.ask)) &&
    Number(quote.bid) >= 0 &&
    Number(quote.ask) >= Number(quote.bid)
  ) {
    return (Number(quote.bid) + Number(quote.ask)) / 2;
  }
  return null;
}

export function extractQuoteIv(quote: OptionChainQuote | null | undefined): number | null {
  if (!quote) return null;
  for (const candidate of [quote.iv, quote.implied_volatility, quote.broker_greeks?.iv]) {
    if (candidate !== null && candidate !== undefined && Number.isFinite(Number(candidate)) && Number(candidate) >= 0) {
      return Number(candidate);
    }
  }
  if (quote.iv_pct !== null && quote.iv_pct !== undefined && Number.isFinite(Number(quote.iv_pct)) && Number(quote.iv_pct) >= 0) {
    return Number(quote.iv_pct) / 100;
  }
  return null;
}

export function normalizeBrokerGreeksObject(
  input: BrokerGreeksInput | OptionChainQuote | null | undefined
): BrokerGreeksInput | null {
  if (!input) return null;
  const nested = "broker_greeks" in input && input.broker_greeks ? input.broker_greeks : input;
  if (!nested || typeof nested !== "object") return null;

  const delta = nested.delta !== undefined && nested.delta !== null && Number.isFinite(Number(nested.delta)) ? Number(nested.delta) : null;
  const gamma = nested.gamma !== undefined && nested.gamma !== null && Number.isFinite(Number(nested.gamma)) ? Number(nested.gamma) : null;
  const rawTheta = nested.theta_per_day ?? nested.theta;
  const thetaPerDay = rawTheta !== undefined && rawTheta !== null && Number.isFinite(Number(rawTheta)) ? Number(rawTheta) : null;
  const rawVega = nested.vega_per_1pct ?? nested.vega;
  const vegaPer1Pct = rawVega !== undefined && rawVega !== null && Number.isFinite(Number(rawVega)) ? Number(rawVega) : null;
  const rho = nested.rho !== undefined && nested.rho !== null && Number.isFinite(Number(nested.rho)) ? Number(nested.rho) : null;
  const iv =
    "iv" in nested && nested.iv !== undefined && nested.iv !== null && Number.isFinite(Number(nested.iv))
      ? Number(nested.iv)
      : null;

  if (delta === null && gamma === null && thetaPerDay === null && vegaPer1Pct === null && rho === null) {
    return null;
  }

  return {
    delta,
    gamma,
    theta_per_day: thetaPerDay,
    vega_per_1pct: vegaPer1Pct,
    rho,
    iv,
    source: ("source" in nested && nested.source ? String(nested.source) : "source" in input && input.source ? String(input.source) : "BROKER_REPORTED"),
    is_position_scaled: "is_position_scaled" in nested ? Boolean(nested.is_position_scaled) : false,
  };
}
