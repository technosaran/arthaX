/**
 * Zerodha Kite standard brokerage and statutory charges calculations for F&O derivatives.
 * Applicable to NSE / BSE Futures and Options.
 */

import { addMoney, mulMoney, roundMoney, subMoney, sumMoney } from "@/utils/money";

export type FnoSttScheduleVersion = "PRE_OCT_2024" | "FINANCE_ACT_2_2024" | "FINANCE_ACT_2026";
export type FnoChargeSource = "BROKER_CONTRACT_NOTE" | "ESTIMATED_STATUTORY_FALLBACK";

export interface FnoSttSchedule {
  version: FnoSttScheduleVersion;
  effectiveDate: string;
  tradeDate: string;
  futSellSttRate: number;
  optSellSttRate: number;
  optExerciseSttRate: number;
}

export interface ZerodhaChargesOptions {
  tradeDate?: string | null;
  isExercise?: boolean;
}

export interface ZerodhaChargesBreakdown {
  brokerage: number;
  stt: number;
  exchangeCharges: number;
  sebiCharges: number;
  stampDuty: number;
  gst: number;
  totalCharges: number;
  turnover: number;
  sttScheduleVersion?: FnoSttScheduleVersion;
  sttEffectiveDate?: string;
  chargeSource?: FnoChargeSource;
}

function normalizeFnoTradeDateIso(tradeDate?: string | null): string {
  if (typeof tradeDate === "string") {
    const trimmed = tradeDate.trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
      return trimmed.slice(0, 10);
    }
  }
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

/**
 * Resolves date-effective Indian F&O statutory STT rates:
 * - Pre-Oct 1, 2024: FUT sell 0.0125%, OPT sell 0.0625%, OPT exercise 0.125%
 * - Oct 1, 2024 – Mar 31, 2026 (Finance (No. 2) Act, 2024): FUT sell 0.02%, OPT sell 0.10%, OPT exercise 0.125%
 * - Apr 1, 2026+ (Finance Act, 2026): FUT sell 0.05%, OPT sell 0.15%, OPT exercise 0.15%
 */
export function resolveFnoSttSchedule(tradeDate?: string | null): FnoSttSchedule {
  const effDate = normalizeFnoTradeDateIso(tradeDate);
  if (effDate >= "2026-04-01") {
    return {
      version: "FINANCE_ACT_2026",
      effectiveDate: "2026-04-01",
      tradeDate: effDate,
      futSellSttRate: 0.0005,
      optSellSttRate: 0.0015,
      optExerciseSttRate: 0.0015,
    };
  }
  if (effDate >= "2024-10-01") {
    return {
      version: "FINANCE_ACT_2_2024",
      effectiveDate: "2024-10-01",
      tradeDate: effDate,
      futSellSttRate: 0.0002,
      optSellSttRate: 0.001,
      optExerciseSttRate: 0.00125,
    };
  }
  return {
    version: "PRE_OCT_2024",
    effectiveDate: "2013-06-01",
    tradeDate: effDate,
    futSellSttRate: 0.000125,
    optSellSttRate: 0.000625,
    optExerciseSttRate: 0.00125,
  };
}

export function calculateZerodhaCharges(
  instrumentType: "CE" | "PE" | "FUT",
  side: "BUY" | "SELL",
  quantity: number,
  price: number,
  options?: ZerodhaChargesOptions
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

  const sched = resolveFnoSttSchedule(options?.tradeDate);
  const isExercise = Boolean(options?.isExercise);
  const turnover = roundMoney(quantity * price);

  // Zerodha Flat Brokerage: ₹20 per executed order or 0.03% (whichever is lower)
  const brokerage = Math.min(20, roundMoney(turnover * 0.0003));

  // Date-effective STT (Finance Act 2026 / Finance (No. 2) Act 2024 / pre-Oct 2024)
  let stt = 0;
  if (side === "SELL" || (instrumentType !== "FUT" && isExercise)) {
    const sttRate =
      instrumentType === "FUT"
        ? sched.futSellSttRate
        : isExercise
          ? sched.optExerciseSttRate
          : sched.optSellSttRate;
    stt = roundMoney(turnover * sttRate);
  }

  // Exchange transaction charges (NSE)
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
    sttScheduleVersion: sched.version,
    sttEffectiveDate: sched.effectiveDate,
    chargeSource: "ESTIMATED_STATUTORY_FALLBACK",
  };
}

export interface ContractNoteChargeOverrides {
  brokerage?: number | null;
  stt?: number | null;
  exchange_charges?: number | null;
  sebi_charges?: number | null;
  stamp_duty?: number | null;
  gst?: number | null;
  total_charges?: number | null;
  charges?: number | null;
}

/**
 * Prioritizes broker contract-note actual charges when supplied; falls back to
 * date-effective statutory estimation otherwise.
 */
export function resolveContractOrEstimatedFnoCharges(params: {
  instrumentType: "CE" | "PE" | "FUT";
  side: "BUY" | "SELL";
  quantity: number;
  price: number;
  tradeDate?: string | null;
  isExercise?: boolean;
  contractCharges?: ContractNoteChargeOverrides | null;
}): ZerodhaChargesBreakdown {
  const { instrumentType, side, quantity, price, tradeDate, isExercise, contractCharges } = params;
  const est = calculateZerodhaCharges(instrumentType, side, quantity, price, {
    tradeDate,
    isExercise,
  });

  if (contractCharges) {
    const parts = [
      contractCharges.brokerage,
      contractCharges.stt,
      contractCharges.exchange_charges,
      contractCharges.sebi_charges,
      contractCharges.stamp_duty,
      contractCharges.gst,
    ];
    const hasParts = parts.some((v) => v !== null && v !== undefined && Number.isFinite(Number(v)));
    const explicitTotal =
      contractCharges.total_charges !== null &&
      contractCharges.total_charges !== undefined &&
      Number.isFinite(Number(contractCharges.total_charges))
        ? roundMoney(Number(contractCharges.total_charges))
        : contractCharges.charges !== null &&
            contractCharges.charges !== undefined &&
            Number.isFinite(Number(contractCharges.charges))
          ? roundMoney(Number(contractCharges.charges))
          : null;

    if (hasParts || explicitTotal !== null) {
      const brokerage = hasParts ? roundMoney(Number(contractCharges.brokerage ?? 0)) : 0;
      const stt = hasParts ? roundMoney(Number(contractCharges.stt ?? 0)) : 0;
      const exchangeCharges = hasParts ? roundMoney(Number(contractCharges.exchange_charges ?? 0)) : 0;
      const sebiCharges = hasParts ? roundMoney(Number(contractCharges.sebi_charges ?? 0)) : 0;
      const stampDuty = hasParts ? roundMoney(Number(contractCharges.stamp_duty ?? 0)) : 0;
      const gst = hasParts ? roundMoney(Number(contractCharges.gst ?? 0)) : 0;
      const totalCharges =
        explicitTotal !== null
          ? explicitTotal
          : roundMoney(brokerage + stt + exchangeCharges + sebiCharges + stampDuty + gst);

      return {
        brokerage,
        stt,
        exchangeCharges,
        sebiCharges,
        stampDuty,
        gst,
        totalCharges,
        turnover: est.turnover,
        chargeSource: "BROKER_CONTRACT_NOTE",
      };
    }
  }

  return est;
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

export interface BrokerGreeksInput {
  delta?: number | null;
  gamma?: number | null;
  theta?: number | null;
  theta_per_day?: number | null;
  vega?: number | null;
  vega_per_1pct?: number | null;
  rho?: number | null;
  iv?: number | null;
  source?: string | null;
  is_position_scaled?: boolean;
}

export interface OptionChainQuote {
  symbol?: string;
  instrument_type?: InstrumentType;
  strike?: number | null;
  strike_price?: number | null;
  expiry_date?: string | null;
  spot?: number | null;
  underlying_spot?: number | null;
  ltp?: number | null;
  last_price?: number | null;
  mark_price?: number | null;
  bid?: number | null;
  ask?: number | null;
  iv?: number | null;
  iv_pct?: number | null;
  implied_volatility?: number | null;
  risk_free_rate?: number | null;
  dividend_yield?: number | null;
  broker_greeks?: BrokerGreeksInput | null;
  delta?: number | null;
  gamma?: number | null;
  theta?: number | null;
  theta_per_day?: number | null;
  vega?: number | null;
  vega_per_1pct?: number | null;
  rho?: number | null;
  source?: string | null;
}

export interface StrategyLegInput {
  symbol?: string;
  instrument_type: InstrumentType;
  side: TradeSide;
  strike?: number;
  strike_price?: number;
  quantity?: number;
  lots?: number;
  entry_price: number;
  lot_size?: number;
  expiry_days?: number;
  expiry_date?: string | null;
  iv?: number | null;
  market_price?: number | null;
  ltp?: number | null;
  broker_greeks?: BrokerGreeksInput | null;
}

export interface StrategyAnalysisOptions {
  riskFreeRate?: number;
  dividendYield?: number;
  defaultIv?: number;
  defaultExpiryDays?: number;
  optionChain?: OptionChainQuote[];
  valuationDate?: string;
}

export interface StrategyPayoffPoint {
  spot: number;
  payoff: number;
  netPayoff: number;
}

export interface MissingMarketDataLeg {
  index: number;
  symbol?: string;
  missingFields: string[];
}

export interface PortfolioGreeksSummary {
  available: boolean;
  status: "COMPUTED" | "INCOMPLETE_MARKET_DATA";
  methodology: "BSM_THEORETICAL";
  missingReasons: string[];
  missingLegs: MissingMarketDataLeg[];
  netDelta: number | null;
  netGamma: number | null;
  netThetaPerDay: number | null;
  netVegaPer1Pct: number | null;
  netRho: number | null;
}

export interface BrokerGreeksSummary {
  available: boolean;
  status: "REPORTED" | "PARTIAL" | "UNAVAILABLE";
  methodology: "BROKER_REPORTED";
  coveredLegsCount: number;
  missingLegsCount: number;
  sources: string[];
  netDelta: number | null;
  netGamma: number | null;
  netThetaPerDay: number | null;
  netVegaPer1Pct: number | null;
  netRho: number | null;
}

export interface StressMatrixScenario {
  spotShockPct: number;
  ivShockPct: number;
  shockedSpot: number;
  pnl: number | null;
  netPnl: number | null;
  available: boolean;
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
  brokerGreeks: BrokerGreeksSummary;
  stressMatrix: {
    available: boolean;
    status: "COMPUTED" | "INCOMPLETE_MARKET_DATA";
    missingReasons: string[];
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
  index: number;
  symbol?: string;
  instrument_type: InstrumentType;
  side: TradeSide;
  strike: number;
  quantity: number;
  entry_price: number;
  lot_size: number;
  expiry_days: number | null;
  expiry_date: string | null;
  iv: number | null;
  iv_source: string | null;
  missing_fields: string[];
  broker_greeks: BrokerGreeksInput | null;
}

function parseUtcDateOnlyMs(raw: string | null | undefined): number | null {
  if (!raw || typeof raw !== "string") return null;
  const iso = raw.trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const ms = Date.parse(`${iso}T00:00:00.000Z`);
  return Number.isFinite(ms) ? ms : null;
}

function computeExpiryDaysFromDate(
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

function matchOptionChainQuote(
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

function extractQuotePrice(quote: {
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

function extractQuoteIv(quote: OptionChainQuote | null | undefined): number | null {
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

function normalizeBrokerGreeksObject(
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
  const explicitDefaultIv =
    options?.defaultIv !== undefined && options?.defaultIv !== null && Number.isFinite(options.defaultIv) && options.defaultIv >= 0
      ? options.defaultIv
      : null;
  const explicitDefaultExpiryDays =
    options?.defaultExpiryDays !== undefined &&
    options?.defaultExpiryDays !== null &&
    Number.isFinite(options.defaultExpiryDays) &&
    options.defaultExpiryDays >= 0
      ? options.defaultExpiryDays
      : null;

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

    const chainQuote = matchOptionChainQuote(options?.optionChain, {
      symbol: raw.symbol,
      instrument_type: raw.instrument_type,
      strike: raw.instrument_type === "FUT" ? null : strike,
      expiry_date: raw.expiry_date,
    });

    const missingFields: string[] = [];
    let resolvedExpiryDays: number | null = null;
    const resolvedExpiryDate = raw.expiry_date ?? chainQuote?.expiry_date ?? null;

    if (raw.instrument_type === "FUT") {
      resolvedExpiryDays =
        raw.expiry_days !== undefined && raw.expiry_days !== null && Number.isFinite(raw.expiry_days)
          ? Math.max(0, raw.expiry_days)
          : computeExpiryDaysFromDate(resolvedExpiryDate, options?.valuationDate) ?? explicitDefaultExpiryDays;
    } else {
      if (raw.expiry_days !== undefined && raw.expiry_days !== null && Number.isFinite(raw.expiry_days) && raw.expiry_days >= 0) {
        resolvedExpiryDays = raw.expiry_days;
      } else {
        const fromDate = computeExpiryDaysFromDate(resolvedExpiryDate, options?.valuationDate);
        if (fromDate !== null) {
          resolvedExpiryDays = fromDate;
        } else if (explicitDefaultExpiryDays !== null) {
          resolvedExpiryDays = explicitDefaultExpiryDays;
        } else {
          missingFields.push("expiry");
        }
      }
    }

    let resolvedIv: number | null = null;
    let ivSource: string | null = null;
    if (raw.instrument_type === "FUT") {
      resolvedIv = null;
      ivSource = "FUTURES_LINEAR";
    } else {
      if (raw.iv !== undefined && raw.iv !== null && Number.isFinite(raw.iv) && raw.iv >= 0) {
        resolvedIv = raw.iv;
        ivSource = "INPUT_IV";
      } else {
        const chainIv = extractQuoteIv(chainQuote);
        if (chainIv !== null) {
          resolvedIv = chainIv;
          ivSource = "OPTION_CHAIN_IV";
        } else if (explicitDefaultIv !== null) {
          resolvedIv = explicitDefaultIv;
          ivSource = "CALLER_DEFAULT_IV";
        } else if (resolvedExpiryDays !== null && resolvedExpiryDays <= 0) {
          resolvedIv = 0;
          ivSource = "EXPIRED";
        } else {
          const marketPx =
            extractQuotePrice({ market_price: raw.market_price, ltp: raw.ltp }) ?? extractQuotePrice(chainQuote);
          if (marketPx !== null && marketPx > 0 && resolvedExpiryDays !== null && resolvedExpiryDays > 0) {
            const solved = solveImpliedVolatility(
              marketPx,
              spot,
              strike,
              resolvedExpiryDays / 365,
              r,
              raw.instrument_type,
              q
            );
            if (solved.converged && solved.iv !== null) {
              resolvedIv = solved.iv;
              ivSource = chainQuote ? "SOLVED_FROM_OPTION_CHAIN" : "SOLVED_FROM_MARKET_PRICE";
            } else {
              missingFields.push(`iv_solve_failed:${solved.reason}`);
            }
          } else {
            missingFields.push("iv_or_option_price");
          }
        }
      }
    }

    const brokerGreeks =
      normalizeBrokerGreeksObject(raw.broker_greeks) ?? normalizeBrokerGreeksObject(chainQuote);

    const leg: NormalizedLeg = {
      index: i,
      symbol: raw.symbol,
      instrument_type: raw.instrument_type,
      side: raw.side,
      strike,
      quantity: qty,
      entry_price: raw.entry_price,
      lot_size: lotSize,
      expiry_days: resolvedExpiryDays,
      expiry_date: resolvedExpiryDate,
      iv: resolvedIv,
      iv_source: ivSource,
      missing_fields: missingFields,
      broker_greeks: brokerGreeks,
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
    typeof maxProfit === "number" && typeof maxLoss === "number" && maxProfit >= 0 && maxLoss > 0
      ? roundTo(maxProfit / maxLoss, 4)
      : null;

  // Portfolio aggregated BSM Theoretical Greeks (fail-closed if any option leg lacks expiry or IV/price)
  const missingLegs: MissingMarketDataLeg[] = normalizedLegs
    .filter((l) => l.instrument_type !== "FUT" && l.missing_fields.length > 0)
    .map((l) => ({
      index: l.index,
      ...(l.symbol ? { symbol: l.symbol } : {}),
      missingFields: l.missing_fields,
    }));

  const missingReasons = Array.from(
    new Set(missingLegs.flatMap((m) => m.missingFields))
  );
  const bsmComputable = missingLegs.length === 0;

  let netDelta = 0;
  let netGamma = 0;
  let netThetaPerDay = 0;
  let netVegaPer1Pct = 0;
  let netRho = 0;

  if (bsmComputable) {
    for (const leg of normalizedLegs) {
      const sign = leg.side === "BUY" ? 1 : -1;
      if (leg.instrument_type === "FUT") {
        netDelta += sign * leg.quantity;
      } else {
        const tYears = Math.max(0, leg.expiry_days!) / 365;
        const g = calculateOptionGreeks(
          spot,
          leg.strike,
          tYears,
          r,
          leg.iv!,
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
  }

  // Broker-reported Greeks aggregation (strictly separated from theoretical BSM)
  let brokerCoveredCount = 0;
  let brokerDelta = 0;
  let brokerGamma = 0;
  let brokerTheta = 0;
  let brokerVega = 0;
  let brokerRho = 0;
  let hasBrokerDelta = true;
  let hasBrokerGamma = true;
  let hasBrokerTheta = true;
  let hasBrokerVega = true;
  let hasBrokerRho = true;
  const brokerSources = new Set<string>();

  for (const leg of normalizedLegs) {
    if (!leg.broker_greeks) {
      continue;
    }
    brokerCoveredCount++;
    if (leg.broker_greeks.source) brokerSources.add(leg.broker_greeks.source);
    const scale = leg.broker_greeks.is_position_scaled ? 1 : (leg.side === "BUY" ? 1 : -1) * leg.quantity;
    if (leg.broker_greeks.delta !== null && leg.broker_greeks.delta !== undefined) {
      brokerDelta += scale * leg.broker_greeks.delta;
    } else {
      hasBrokerDelta = false;
    }
    if (leg.broker_greeks.gamma !== null && leg.broker_greeks.gamma !== undefined) {
      brokerGamma += scale * leg.broker_greeks.gamma;
    } else {
      hasBrokerGamma = false;
    }
    if (leg.broker_greeks.theta_per_day !== null && leg.broker_greeks.theta_per_day !== undefined) {
      brokerTheta += scale * leg.broker_greeks.theta_per_day;
    } else {
      hasBrokerTheta = false;
    }
    if (leg.broker_greeks.vega_per_1pct !== null && leg.broker_greeks.vega_per_1pct !== undefined) {
      brokerVega += scale * leg.broker_greeks.vega_per_1pct;
    } else {
      hasBrokerVega = false;
    }
    if (leg.broker_greeks.rho !== null && leg.broker_greeks.rho !== undefined) {
      brokerRho += scale * leg.broker_greeks.rho;
    } else {
      hasBrokerRho = false;
    }
  }

  const brokerAllCovered = brokerCoveredCount === normalizedLegs.length && normalizedLegs.length > 0;
  const brokerGreeks: BrokerGreeksSummary = {
    available: brokerAllCovered,
    status: brokerAllCovered ? "REPORTED" : brokerCoveredCount > 0 ? "PARTIAL" : "UNAVAILABLE",
    methodology: "BROKER_REPORTED",
    coveredLegsCount: brokerCoveredCount,
    missingLegsCount: normalizedLegs.length - brokerCoveredCount,
    sources: Array.from(brokerSources),
    netDelta: brokerAllCovered && hasBrokerDelta ? roundTo(brokerDelta, 4) : null,
    netGamma: brokerAllCovered && hasBrokerGamma ? roundTo(brokerGamma, 6) : null,
    netThetaPerDay: brokerAllCovered && hasBrokerTheta ? roundTo(brokerTheta, 4) : null,
    netVegaPer1Pct: brokerAllCovered && hasBrokerVega ? roundTo(brokerVega, 4) : null,
    netRho: brokerAllCovered && hasBrokerRho ? roundTo(brokerRho, 4) : null,
  };

  // Spot x IV Shock Stress Matrix (fail-closed null PnL when market data incomplete)
  const rows: StressMatrixRow[] = SPOT_SHOCKS.map((sShock) => {
    const shockedSpot = spot * (1 + sShock);
    const scenarios: StressMatrixScenario[] = IV_SHOCKS.map((ivShock) => {
      if (!bsmComputable) {
        return {
          spotShockPct: roundTo(sShock * 100, 2),
          ivShockPct: roundTo(ivShock * 100, 2),
          shockedSpot: roundMoney(shockedSpot),
          pnl: null,
          netPnl: null,
          available: false,
        };
      }
      let totalPnl = 0;
      for (const leg of normalizedLegs) {
        const sign = leg.side === "BUY" ? 1 : -1;
        if (leg.instrument_type === "FUT") {
          totalPnl += sign * (shockedSpot - leg.entry_price) * leg.quantity;
        } else {
          const tYears = Math.max(0, leg.expiry_days!) / 365;
          const shockedIv = Math.max(0.005, leg.iv! + ivShock);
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
        available: true,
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
      available: bsmComputable,
      status: bsmComputable ? "COMPUTED" : "INCOMPLETE_MARKET_DATA",
      methodology: "BSM_THEORETICAL",
      missingReasons,
      missingLegs,
      netDelta: bsmComputable ? roundTo(netDelta, 4) : null,
      netGamma: bsmComputable ? roundTo(netGamma, 6) : null,
      netThetaPerDay: bsmComputable ? roundTo(netThetaPerDay, 4) : null,
      netVegaPer1Pct: bsmComputable ? roundTo(netVegaPer1Pct, 4) : null,
      netRho: bsmComputable ? roundTo(netRho, 4) : null,
    },
    brokerGreeks,
    stressMatrix: {
      available: bsmComputable,
      status: bsmComputable ? "COMPUTED" : "INCOMPLETE_MARKET_DATA",
      missingReasons,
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
    const instRaw = String(t.instrument_type ?? "").trim().toUpperCase();
    if (instRaw !== "CE" && instRaw !== "PE" && instRaw !== "FUT") {
      throw new Error(`Invalid instrument_type '${t.instrument_type}'; expected 'CE', 'PE', or 'FUT'`);
    }
    const sideRaw = String(t.side ?? "BUY").trim().toUpperCase();
    if (sideRaw !== "BUY" && sideRaw !== "SELL") {
      throw new Error(`Invalid side '${t.side}'; expected 'BUY' or 'SELL'`);
    }
    const side: TradeSide = sideRaw as TradeSide;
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
      const inDate = (t as { entry_date?: string; trade_date?: string }).entry_date || (t as { trade_date?: string }).trade_date;
      const outDate = (t as { exit_date?: string; trade_date?: string }).exit_date || (t as { trade_date?: string }).trade_date;
      const cIn = calculateZerodhaCharges(t.instrument_type, side, qty, entryP, { tradeDate: inDate }).totalCharges;
      const cOut = calculateZerodhaCharges(t.instrument_type, exitSide, qty, exitP, { tradeDate: outDate }).totalCharges;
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
        if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(entryP) || entryP <= 0) {
          throw new Error(
            `trades[${i}] short option leg requires positive quantity and entry_price or explicit sell_turnover`
          );
        }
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

// ============================================================================
// Position / Execution Reconciliation & Authoritative Portfolio Valuation
// ============================================================================

export type FnoCostBasisMethod = "FIFO" | "WEIGHTED_AVERAGE";
export type FnoExecutionAction = "ENTRY" | "ADD" | "PARTIAL_EXIT" | "EXIT" | "ROLLOVER";
export type FnoMarginSource = "BROKER_REPORTED" | "USER_SUPPLIED" | "PREMIUM_PAID" | "UNAVAILABLE";

export interface FnoExecutionRecordInput {
  id?: string | null;
  execution_id?: string | null;
  position_id?: string | null;
  symbol?: string;
  instrument_type?: InstrumentType;
  strike_price?: number | null;
  expiry_date?: string | null;
  side: TradeSide;
  action: FnoExecutionAction | string;
  quantity: number;
  price: number;
  brokerage?: number | null;
  exchange_charges?: number | null;
  sebi_charges?: number | null;
  stamp_duty?: number | null;
  gst?: number | null;
  stt?: number | null;
  total_charges?: number | null;
  charges?: number | null;
  allocated_entry_charges?: number | null;
  gross_pnl?: number | null;
  net_pnl?: number | null;
  pnl?: number | null;
  executed_at?: string | null;
  trade_date?: string | null;
  created_at?: string | null;
}

export interface ReconciledExecutionBreakdown {
  executionId: string;
  positionId: string | null;
  action: string;
  side: TradeSide;
  quantity: number;
  price: number;
  charges: number;
  allocatedEntryCharges: number;
  grossPnl: number;
  netPnl: number;
  executedAt: string | null;
  unmatchedExitQuantity: number;
}

export interface PositionExecutionReconciliationResult {
  positionId: string | null;
  costMethod: FnoCostBasisMethod;
  openQuantity: number;
  closedQuantity: number;
  avgEntryPrice: number;
  remainingUnallocatedEntryCharges: number;
  grossRealizedPnl: number;
  netRealizedPnl: number;
  totalCharges: number;
  status: "OPEN" | "CLOSED";
  executionCount: number;
  duplicateExecutionCount: number;
  duplicateExecutionIds: string[];
  overExitDetected: boolean;
  overExitQuantity: number;
  reconciliationStatus: "RECONCILED" | "OVER_EXIT_MISMATCH" | "NO_EXECUTIONS";
  executions: ReconciledExecutionBreakdown[];
}

interface InternalLot {
  remainingQty: number;
  price: number;
  remainingCharges: number;
}

function resolveExecutionTimestampMs(exec: FnoExecutionRecordInput): number {
  const raw = exec.executed_at || exec.trade_date || exec.created_at;
  if (!raw || typeof raw !== "string") return Number.MAX_SAFE_INTEGER;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : Number.MAX_SAFE_INTEGER;
}

function resolveExecutionChargesAmount(
  exec: FnoExecutionRecordInput,
  fallbackInstrumentType: InstrumentType = "CE",
  autoComputeCharges = false
): number {
  const parts = [
    exec.brokerage,
    exec.exchange_charges,
    exec.sebi_charges,
    exec.stamp_duty,
    exec.gst,
    exec.stt,
  ];
  const hasBreakdown = parts.some((v) => v !== null && v !== undefined && Number.isFinite(Number(v)));
  if (hasBreakdown) {
    return sumMoney(parts.map((v) => (v !== null && v !== undefined && Number.isFinite(Number(v)) ? Number(v) : 0)));
  }
  const explicitTotal = exec.total_charges ?? exec.charges;
  if (explicitTotal !== null && explicitTotal !== undefined && Number.isFinite(Number(explicitTotal))) {
    return roundMoney(Number(explicitTotal));
  }
  if (autoComputeCharges) {
    return calculateZerodhaCharges(
      exec.instrument_type || fallbackInstrumentType,
      exec.side,
      Number(exec.quantity) || 0,
      Number(exec.price) || 0,
      { tradeDate: exec.executed_at || exec.created_at || null }
    ).totalCharges;
  }
  return 0;
}

function resolveExecutionUniqueKey(exec: FnoExecutionRecordInput, fallbackIdx: number): {
  key: string;
  explicitId: string | null;
} {
  const execId = typeof exec.execution_id === "string" ? exec.execution_id.trim() : "";
  if (execId) {
    return { key: `exec:${execId}`, explicitId: execId };
  }
  const rowId = typeof exec.id === "string" ? exec.id.trim() : "";
  if (rowId) {
    return { key: `id:${rowId}`, explicitId: rowId };
  }
  return { key: `__row:${fallbackIdx}`, explicitId: null };
}

/**
 * Reconciles executions for a single F&O position using execution_id deduplication
 * and FIFO or weighted-average lot consumption, supporting multiple entries and partial exits.
 */
export function reconcilePositionExecutions(options: {
  positionId?: string | null;
  positionSide?: TradeSide;
  instrumentType?: InstrumentType;
  executions: FnoExecutionRecordInput[];
  costMethod?: FnoCostBasisMethod;
  autoComputeCharges?: boolean;
  seedEntryLot?: {
    quantity: number;
    avgPrice: number;
    entryCharges?: number;
  } | null;
}): PositionExecutionReconciliationResult {
  const costMethod: FnoCostBasisMethod = options.costMethod ?? "FIFO";
  const fallbackInst: InstrumentType = options.instrumentType ?? "CE";
  const autoCompute = options.autoComputeCharges ?? false;

  const seenKeys = new Set<string>();
  const duplicateIds: string[] = [];
  const indexedUnique: Array<{ exec: FnoExecutionRecordInput; origIdx: number; ts: number; keyId: string }> = [];

  for (let i = 0; i < options.executions.length; i++) {
    const exec = options.executions[i];
    const { key, explicitId } = resolveExecutionUniqueKey(exec, i);
    if (seenKeys.has(key)) {
      if (explicitId) duplicateIds.push(explicitId);
      continue;
    }
    seenKeys.add(key);
    indexedUnique.push({
      exec,
      origIdx: i,
      ts: resolveExecutionTimestampMs(exec),
      keyId: explicitId || key,
    });
  }

  indexedUnique.sort((a, b) => (a.ts !== b.ts ? a.ts - b.ts : a.origIdx - b.origIdx));

  const lots: InternalLot[] = [];
  let totalCharges = 0;
  let grossRealizedPnl = 0;
  let netRealizedPnl = 0;
  let closedQuantity = 0;
  let overExitDetected = false;
  let overExitQuantity = 0;
  const breakdowns: ReconciledExecutionBreakdown[] = [];

  if (options.seedEntryLot && options.seedEntryLot.quantity > 0) {
    const seedCharges = roundMoney(options.seedEntryLot.entryCharges ?? 0);
    lots.push({
      remainingQty: options.seedEntryLot.quantity,
      price: options.seedEntryLot.avgPrice,
      remainingCharges: seedCharges,
    });
    totalCharges = addMoney(totalCharges, seedCharges);
  }

  let inferredOpenSide: TradeSide | undefined = options.positionSide;
  if (!inferredOpenSide) {
    const firstEntry = indexedUnique.find((item) => {
      const act = String(item.exec.action || "ENTRY").toUpperCase();
      return act === "ENTRY" || act === "ADD";
    });
    inferredOpenSide = firstEntry?.exec.side ?? indexedUnique[0]?.exec.side ?? "BUY";
  }

  const isExitAction = (exec: FnoExecutionRecordInput): boolean => {
    const act = String(exec.action || "").toUpperCase();
    if (act === "EXIT" || act === "PARTIAL_EXIT") return true;
    if (act === "ENTRY" || act === "ADD") return false;
    return exec.side !== inferredOpenSide;
  };

  for (const item of indexedUnique) {
    const exec = item.exec;
    const qty = Number(exec.quantity);
    const price = Number(exec.price);
    if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(price) || price < 0) {
      continue;
    }

    const execCharges = resolveExecutionChargesAmount(exec, fallbackInst, autoCompute);
    totalCharges = addMoney(totalCharges, execCharges);

    if (!isExitAction(exec)) {
      if (costMethod === "WEIGHTED_AVERAGE" && lots.length > 0) {
        const pool = lots[0];
        const newQty = +(pool.remainingQty + qty).toFixed(4);
        const weightedPx = (pool.remainingQty * pool.price + qty * price) / newQty;
        pool.remainingQty = newQty;
        pool.price = weightedPx;
        pool.remainingCharges = addMoney(pool.remainingCharges, execCharges);
      } else {
        lots.push({
          remainingQty: qty,
          price,
          remainingCharges: execCharges,
        });
      }
      breakdowns.push({
        executionId: item.keyId,
        positionId: exec.position_id ?? options.positionId ?? null,
        action: String(exec.action || "ENTRY").toUpperCase(),
        side: exec.side,
        quantity: qty,
        price,
        charges: execCharges,
        allocatedEntryCharges: 0,
        grossPnl: 0,
        netPnl: 0,
        executedAt: exec.executed_at ?? exec.trade_date ?? exec.created_at ?? null,
        unmatchedExitQuantity: 0,
      });
      continue;
    }

    // Exit / Partial Exit consumption
    let qtyToClose = qty;
    let execGross = 0;
    let execAllocEntryCharges = 0;

    while (qtyToClose > 1e-8 && lots.length > 0) {
      const lot = lots[0];
      const matchQty = Math.min(qtyToClose, lot.remainingQty);
      const unitDiff = inferredOpenSide === "BUY" ? price - lot.price : lot.price - price;
      const lotGross = mulMoney(matchQty, Number(unitDiff.toPrecision(12)));
      const allocCharges =
        Math.abs(matchQty - lot.remainingQty) <= 1e-8
          ? lot.remainingCharges
          : roundMoney((lot.remainingCharges * matchQty) / lot.remainingQty);

      execGross = addMoney(execGross, lotGross);
      execAllocEntryCharges = addMoney(execAllocEntryCharges, allocCharges);

      lot.remainingQty = +(lot.remainingQty - matchQty).toFixed(4);
      lot.remainingCharges = subMoney(lot.remainingCharges, allocCharges);
      qtyToClose = +(qtyToClose - matchQty).toFixed(4);
      closedQuantity = +(closedQuantity + matchQty).toFixed(4);

      if (lot.remainingQty <= 1e-8) {
        lots.shift();
      }
    }

    let unmatchedQty = 0;
    if (qtyToClose > 1e-6) {
      overExitDetected = true;
      unmatchedQty = qtyToClose;
      overExitQuantity = +(overExitQuantity + qtyToClose).toFixed(4);
    }

    const execNet = subMoney(subMoney(execGross, execAllocEntryCharges), execCharges);
    grossRealizedPnl = addMoney(grossRealizedPnl, execGross);
    netRealizedPnl = addMoney(netRealizedPnl, execNet);

    breakdowns.push({
      executionId: item.keyId,
      positionId: exec.position_id ?? options.positionId ?? null,
      action: String(exec.action || "EXIT").toUpperCase(),
      side: exec.side,
      quantity: qty,
      price,
      charges: execCharges,
      allocatedEntryCharges: execAllocEntryCharges,
      grossPnl: execGross,
      netPnl: execNet,
      executedAt: exec.executed_at ?? exec.trade_date ?? exec.created_at ?? null,
      unmatchedExitQuantity: unmatchedQty,
    });
  }

  const openQuantity = +lots.reduce((sum, l) => sum + l.remainingQty, 0).toFixed(4);
  const remainingCharges = sumMoney(lots.map((l) => l.remainingCharges));
  let avgEntryPrice = 0;
  if (openQuantity > 0) {
    avgEntryPrice = roundTo(
      lots.reduce((sum, l) => sum + l.remainingQty * l.price, 0) / openQuantity,
      4
    );
  } else {
    const entryExecs = breakdowns.filter((b) => b.action === "ENTRY" || b.action === "ADD");
    const entryQty = entryExecs.reduce((sum, b) => sum + b.quantity, 0);
    if (entryQty > 0) {
      avgEntryPrice = roundTo(
        entryExecs.reduce((sum, b) => sum + b.quantity * b.price, 0) / entryQty,
        4
      );
    } else if (options.seedEntryLot) {
      avgEntryPrice = options.seedEntryLot.avgPrice;
    }
  }

  const reconciliationStatus: PositionExecutionReconciliationResult["reconciliationStatus"] =
    indexedUnique.length === 0 && !options.seedEntryLot
      ? "NO_EXECUTIONS"
      : overExitDetected
        ? "OVER_EXIT_MISMATCH"
        : "RECONCILED";

  return {
    positionId: options.positionId ?? null,
    costMethod,
    openQuantity,
    closedQuantity,
    avgEntryPrice,
    remainingUnallocatedEntryCharges: remainingCharges,
    grossRealizedPnl,
    netRealizedPnl,
    totalCharges,
    status: openQuantity > 0 ? "OPEN" : "CLOSED",
    executionCount: indexedUnique.length,
    duplicateExecutionCount: duplicateIds.length,
    duplicateExecutionIds: duplicateIds,
    overExitDetected,
    overExitQuantity,
    reconciliationStatus,
    executions: breakdowns,
  };
}

/**
 * Computes exact realized P&L and proportional entry charge allocation for a new exit/partial-exit
 * execution against a position and its prior executions.
 */
export function calculateNextExitExecutionMetrics(params: {
  position: {
    id: string;
    instrument_type: InstrumentType;
    side: TradeSide;
    quantity: number;
    original_quantity?: number | null;
    closed_quantity?: number | null;
    avg_price: number;
    entry_date?: string | null;
    created_at?: string | null;
  };
  existingExecutions: FnoExecutionRecordInput[];
  exitQuantity: number;
  exitPrice: number;
  executionId?: string | null;
  costMethod?: FnoCostBasisMethod;
  executedAt?: string | null;
  contractCharges?: ContractNoteChargeOverrides | null;
}): {
  isDuplicateExecutionId: boolean;
  exitSide: TradeSide;
  exitCharges: ZerodhaChargesBreakdown;
  allocatedEntryCharges: number;
  grossPnl: number;
  netPnl: number;
  remainingQuantity: number;
  isFullClose: boolean;
  exceedsOpenQuantity: boolean;
} {
  const { position, existingExecutions, exitQuantity, exitPrice, executionId, costMethod, executedAt, contractCharges } = params;
  const exitSide: TradeSide = position.side === "BUY" ? "SELL" : "BUY";
  const exitCharges = resolveContractOrEstimatedFnoCharges({
    instrumentType: position.instrument_type,
    side: exitSide,
    quantity: exitQuantity,
    price: exitPrice,
    tradeDate: executedAt,
    contractCharges,
  });

  const normalizedExecId = executionId?.trim() || null;
  if (
    normalizedExecId &&
    existingExecutions.some((e) => (e.execution_id || "").trim() === normalizedExecId)
  ) {
    return {
      isDuplicateExecutionId: true,
      exitSide,
      exitCharges,
      allocatedEntryCharges: 0,
      grossPnl: 0,
      netPnl: 0,
      remainingQuantity: Number(position.quantity),
      isFullClose: false,
      exceedsOpenQuantity: false,
    };
  }

  const hasEntryExec = existingExecutions.some((e) => {
    const act = String(e.action || "").toUpperCase();
    return act === "ENTRY" || act === "ADD";
  });

  const seededOriginalQty =
    position.original_quantity != null && Number(position.original_quantity) > 0
      ? Number(position.original_quantity)
      : +(Number(position.quantity) + Number(position.closed_quantity ?? 0)).toFixed(4);

  const seedEntryLot = hasEntryExec
    ? null
    : {
        quantity: seededOriginalQty,
        avgPrice: Number(position.avg_price),
        entryCharges: calculateZerodhaCharges(
          position.instrument_type,
          position.side,
          seededOriginalQty,
          Number(position.avg_price),
          { tradeDate: position.entry_date || position.created_at || null }
        ).totalCharges,
      };

  const beforeState = reconcilePositionExecutions({
    positionId: position.id,
    positionSide: position.side,
    instrumentType: position.instrument_type,
    executions: existingExecutions,
    costMethod,
    autoComputeCharges: true,
    seedEntryLot,
  });

  const currentOpenQty = beforeState.openQuantity > 0 ? beforeState.openQuantity : Number(position.quantity);
  if (exitQuantity > currentOpenQty + 1e-6) {
    return {
      isDuplicateExecutionId: false,
      exitSide,
      exitCharges,
      allocatedEntryCharges: 0,
      grossPnl: 0,
      netPnl: 0,
      remainingQuantity: currentOpenQty,
      isFullClose: false,
      exceedsOpenQuantity: true,
    };
  }

  const syntheticExec: FnoExecutionRecordInput = {
    execution_id: normalizedExecId || "__pending_exit__",
    position_id: position.id,
    instrument_type: position.instrument_type,
    side: exitSide,
    action: Math.abs(currentOpenQty - exitQuantity) <= 1e-6 ? "EXIT" : "PARTIAL_EXIT",
    quantity: exitQuantity,
    price: exitPrice,
    brokerage: exitCharges.brokerage,
    exchange_charges: exitCharges.exchangeCharges,
    sebi_charges: exitCharges.sebiCharges,
    stamp_duty: exitCharges.stampDuty,
    gst: exitCharges.gst,
    stt: exitCharges.stt,
    executed_at: new Date(Date.now() + 1000).toISOString(),
  };

  const afterState = reconcilePositionExecutions({
    positionId: position.id,
    positionSide: position.side,
    instrumentType: position.instrument_type,
    executions: [...existingExecutions, syntheticExec],
    costMethod,
    autoComputeCharges: true,
    seedEntryLot,
  });

  const latest = afterState.executions[afterState.executions.length - 1];
  const remainingQuantity = +Math.max(0, currentOpenQty - exitQuantity).toFixed(4);

  return {
    isDuplicateExecutionId: false,
    exitSide,
    exitCharges,
    allocatedEntryCharges: latest ? latest.allocatedEntryCharges : 0,
    grossPnl: latest ? latest.grossPnl : 0,
    netPnl: latest ? latest.netPnl : 0,
    remainingQuantity,
    isFullClose: remainingQuantity <= 1e-6,
    exceedsOpenQuantity: false,
  };
}

export interface FnoPortfolioPositionInput {
  id: string;
  symbol: string;
  instrument_type: InstrumentType;
  strike_price?: number | null;
  expiry_date?: string | null;
  side: TradeSide;
  product?: string | null;
  lot_size?: number | null;
  lots?: number | null;
  quantity: number;
  original_quantity?: number | null;
  closed_quantity?: number | null;
  avg_price: number;
  ltp?: number | null;
  status: "OPEN" | "CLOSED";
  entry_date?: string | null;
  created_at?: string | null;
  exit_price?: number | null;
  exit_date?: string | null;
  realized_pnl?: number | null;
  broker_margin?: number | null;
  user_margin?: number | null;
  margin_used?: number | null;
  margin_source?: string | null;
  underlying_spot?: number | null;
  spot?: number | null;
  implied_volatility?: number | null;
  iv?: number | null;
  broker_greeks?: BrokerGreeksInput | null;
  strategy_name?: string | null;
}

export interface PositionGreeksEvaluation {
  status: "COMPUTED" | "INCOMPLETE_MARKET_DATA" | "NOT_APPLICABLE";
  methodology: "BSM_THEORETICAL";
  missingFields: string[];
  spotUsed: number | null;
  ivUsed: number | null;
  ivSource: string | null;
  timeToExpiryYears: number | null;
  theoreticalPrice: number | null;
  delta: number | null;
  unitDelta: number | null;
  gamma: number | null;
  thetaPerDay: number | null;
  vegaPer1Pct: number | null;
  rho: number | null;
  moneyness: Moneyness | null;
}

export interface EvaluatedFnoPosition {
  positionId: string;
  symbol: string;
  instrumentType: InstrumentType;
  side: TradeSide;
  status: "OPEN" | "CLOSED";
  openQuantity: number;
  closedQuantity: number;
  avgEntryPrice: number;
  liveLtp: number | null;
  mtmStatus: "LIVE_LTP" | "UNAVAILABLE_LTP" | "CLOSED";
  unrealizedPnl: number | null;
  realizedPnl: number;
  realizedPnlSource: "EXECUTION_LEDGER" | "POSITION_REPORTED" | "ESTIMATED_GROSS_CLOSED" | "NONE";
  capitalDeployed: number | null;
  marginSource: FnoMarginSource;
  marginVerified: boolean;
  pnlPercent: number | null;
  theoreticalGreeks: PositionGreeksEvaluation;
  brokerGreeks: {
    status: "REPORTED" | "UNAVAILABLE";
    source: string | null;
    delta: number | null;
    gamma: number | null;
    thetaPerDay: number | null;
    vegaPer1Pct: number | null;
    rho: number | null;
    iv: number | null;
  };
  reconciliation: PositionExecutionReconciliationResult;
}

export interface EvaluatedFnoPortfolioSummary {
  openCount: number;
  closedCount: number;
  totalOpenLots: number;
  totalUnrealizedPnL: number | null;
  knownUnrealizedPnL: number;
  pricedOpenPositionsCount: number;
  unpricedOpenPositionsCount: number;
  unrealizedPnlStatus: "COMPLETE" | "PARTIAL" | "UNAVAILABLE" | "NO_OPEN_POSITIONS";
  totalRealizedPnL: number;
  netTotalPnL: number | null;
  totalCapitalDeployed: number | null;
  verifiedCapitalDeployed: number;
  unverifiedMarginPositionsCount: number;
  marginStatus: "VERIFIED" | "PARTIAL" | "UNAVAILABLE" | "NO_OPEN_POSITIONS";
  longOptionPremiumDeployed: number;
  brokerMarginTotal: number | null;
  userSuppliedMarginTotal: number | null;
  theoreticalBsmGreeks: PortfolioGreeksSummary;
  brokerReportedGreeks: BrokerGreeksSummary;
  winRate: number;
  winningTrades: number;
  losingTrades: number;
}

export interface EvaluateFnoPortfolioResult {
  positions: EvaluatedFnoPosition[];
  summary: EvaluatedFnoPortfolioSummary;
  reconciliation: {
    costMethod: FnoCostBasisMethod;
    duplicateExecutionsSkipped: number;
    duplicateExecutionIds: string[];
    overExitPositionIds: string[];
    unlinkedExecutionsRealizedPnl: number;
  };
}

/**
 * Evaluates an F&O portfolio with zero hardcoded Greeks or ₹1.1L/lot margin assumptions.
 * Cleanly distinguishes theoretical BSM Greeks from broker-reported Greeks, reconciles realized P&L
 * across partial exits and deduplicated execution IDs, and fails closed with null on incomplete data.
 */
export function evaluateFnoPortfolio(params: {
  positions: FnoPortfolioPositionInput[];
  executions?: FnoExecutionRecordInput[];
  trades?: FnoExecutionRecordInput[];
  optionChain?: OptionChainQuote[];
  valuationDate?: string;
  riskFreeRate?: number;
  dividendYield?: number;
  costMethod?: FnoCostBasisMethod;
}): EvaluateFnoPortfolioResult {
  const r = params.riskFreeRate ?? DEFAULT_RISK_FREE_RATE;
  const q = params.dividendYield ?? 0;
  const costMethod: FnoCostBasisMethod = params.costMethod ?? "FIFO";
  const optionChain = params.optionChain ?? [];

  // Deduplicate execution_ids cleanly across executions and legacy trades.
  // Mirrors between fno_executions and fno_trades share execution_id and are collapsed cleanly;
  // duplicates within the same source are counted as skipped duplicates.
  const execRows = params.executions ?? [];
  const tradeRows = params.trades ?? [];
  const duplicateExecutionIds: string[] = [];
  const seenPrimaryExecIds = new Set<string>();
  const primaryExecs: FnoExecutionRecordInput[] = [];

  for (const ex of execRows) {
    const eid = typeof ex.execution_id === "string" ? ex.execution_id.trim() : "";
    if (eid) {
      if (seenPrimaryExecIds.has(eid)) {
        duplicateExecutionIds.push(eid);
        continue;
      }
      seenPrimaryExecIds.add(eid);
    }
    primaryExecs.push(ex);
  }

  const seenTradeExecIds = new Set<string>();
  const mergedExecs: FnoExecutionRecordInput[] = [...primaryExecs];
  for (const tr of tradeRows) {
    const eid = typeof tr.execution_id === "string" ? tr.execution_id.trim() : "";
    if (eid) {
      if (seenPrimaryExecIds.has(eid)) {
        // Mirror row in fno_trades for an already-loaded fno_executions row
        continue;
      }
      if (seenTradeExecIds.has(eid)) {
        duplicateExecutionIds.push(eid);
        continue;
      }
      seenTradeExecIds.add(eid);
    }
    mergedExecs.push(tr);
  }

  const execsByPosId = new Map<string, FnoExecutionRecordInput[]>();
  const unlinkedExecs: FnoExecutionRecordInput[] = [];
  const posIds = new Set(params.positions.map((p) => p.id));

  for (const ex of mergedExecs) {
    if (ex.position_id && posIds.has(ex.position_id)) {
      const list = execsByPosId.get(ex.position_id) ?? [];
      list.push(ex);
      execsByPosId.set(ex.position_id, list);
    } else {
      unlinkedExecs.push(ex);
    }
  }

  // Build symbol spot lookup from option chain quotes if available
  const spotBySymbol = new Map<string, number>();
  for (const quote of optionChain) {
    const sym = quote.symbol?.trim().toUpperCase();
    const s = quote.spot ?? quote.underlying_spot;
    if (sym && s !== null && s !== undefined && Number.isFinite(Number(s)) && Number(s) > 0) {
      spotBySymbol.set(sym, Number(s));
    }
  }

  const evaluatedPositions: EvaluatedFnoPosition[] = [];
  const overExitPositionIds: string[] = [];

  let openCount = 0;
  let closedCount = 0;
  let totalOpenLots = 0;
  let knownUnrealizedPnL = 0;
  let pricedOpenCount = 0;
  let unpricedOpenCount = 0;
  let totalRealizedPnL = 0;

  let verifiedCapitalDeployed = 0;
  let unverifiedMarginCount = 0;
  let longOptionPremiumDeployed = 0;
  let brokerMarginSum = 0;
  let hasBrokerMargin = false;
  let userMarginSum = 0;
  let hasUserMargin = false;

  let winningTrades = 0;
  let losingTrades = 0;

  // Portfolio theoretical Greeks accumulators
  let theoAllComplete = true;
  let theoNetDelta = 0;
  let theoNetGamma = 0;
  let theoNetTheta = 0;
  let theoNetVega = 0;
  let theoNetRho = 0;
  const theoMissingLegs: MissingMarketDataLeg[] = [];
  const theoMissingReasons = new Set<string>();

  // Portfolio broker Greeks accumulators
  let brokerCoveredCount = 0;
  let brokerOpenCount = 0;
  let brokerNetDelta = 0;
  let brokerNetGamma = 0;
  let brokerNetTheta = 0;
  let brokerNetVega = 0;
  let brokerNetRho = 0;
  let hasAllBrokerDelta = true;
  let hasAllBrokerGamma = true;
  let hasAllBrokerTheta = true;
  let hasAllBrokerVega = true;
  let hasAllBrokerRho = true;
  const brokerSources = new Set<string>();

  for (let idx = 0; idx < params.positions.length; idx++) {
    const pos = params.positions[idx];
    const posExecs = execsByPosId.get(pos.id) ?? [];
    const hasEntryExec = posExecs.some((e) => {
      const act = String(e.action || "").toUpperCase();
      return act === "ENTRY" || act === "ADD";
    });
    const hasAnyExitExec = posExecs.some((e) => {
      const act = String(e.action || "").toUpperCase();
      return act === "EXIT" || act === "PARTIAL_EXIT" || e.side !== pos.side;
    });

    const seededQty =
      pos.original_quantity != null && Number(pos.original_quantity) > 0
        ? Number(pos.original_quantity)
        : +(Number(pos.quantity) + Number(pos.closed_quantity ?? 0)).toFixed(4);

    const recon = reconcilePositionExecutions({
      positionId: pos.id,
      positionSide: pos.side,
      instrumentType: pos.instrument_type,
      executions: posExecs,
      costMethod,
      autoComputeCharges: true,
      seedEntryLot:
        !hasEntryExec && hasAnyExitExec && seededQty > 0
          ? {
              quantity: seededQty,
              avgPrice: Number(pos.avg_price) || 0,
              entryCharges: calculateZerodhaCharges(
                pos.instrument_type,
                pos.side,
                seededQty,
                Number(pos.avg_price) || 0,
                { tradeDate: pos.entry_date || pos.created_at || null }
              ).totalCharges,
            }
          : null,
    });

    if (recon.duplicateExecutionIds.length > 0) {
      duplicateExecutionIds.push(...recon.duplicateExecutionIds);
    }
    if (recon.overExitDetected) {
      overExitPositionIds.push(pos.id);
    }

    const isClosed = pos.status === "CLOSED";
    const openQty = isClosed
      ? 0
      : hasEntryExec && recon.openQuantity >= 0
        ? recon.openQuantity
        : Number(pos.quantity) || 0;
    const closedQty = recon.closedQuantity > 0
      ? recon.closedQuantity
      : isClosed
        ? Number(pos.quantity) || 0
        : Number(pos.closed_quantity ?? 0) || 0;
    const avgEntryPrice = recon.avgEntryPrice > 0 ? recon.avgEntryPrice : Number(pos.avg_price) || 0;

    // Reconciled Realized P&L (strictly from execution ledger when exits exist; fallback to position-level only when no exit executions)
    let posRealizedPnl = 0;
    let realizedSource: EvaluatedFnoPosition["realizedPnlSource"] = "NONE";
    if (hasAnyExitExec) {
      posRealizedPnl = recon.netRealizedPnl;
      realizedSource = "EXECUTION_LEDGER";
    } else if (pos.realized_pnl !== null && pos.realized_pnl !== undefined && Number.isFinite(Number(pos.realized_pnl))) {
      posRealizedPnl = roundMoney(Number(pos.realized_pnl));
      realizedSource = "POSITION_REPORTED";
    } else if (isClosed && pos.exit_price !== null && pos.exit_price !== undefined) {
      const exitPx = Number(pos.exit_price);
      const unitDiff = pos.side === "BUY" ? exitPx - avgEntryPrice : avgEntryPrice - exitPx;
      posRealizedPnl = mulMoney(closedQty, Number(unitDiff.toPrecision(12)));
      realizedSource = "ESTIMATED_GROSS_CLOSED";
    }
    totalRealizedPnL = addMoney(totalRealizedPnL, posRealizedPnl);

    if (isClosed || hasAnyExitExec) {
      if (posRealizedPnl > 0) winningTrades++;
      else if (posRealizedPnl < 0) losingTrades++;
    }

    const chainQuote = matchOptionChainQuote(optionChain, {
      symbol: pos.symbol,
      instrument_type: pos.instrument_type,
      strike: pos.instrument_type === "FUT" ? null : pos.strike_price,
      expiry_date: pos.expiry_date,
    });

    const liveLtpRaw =
      pos.ltp !== null && pos.ltp !== undefined && Number.isFinite(Number(pos.ltp))
        ? Number(pos.ltp)
        : extractQuotePrice(chainQuote);
    const liveLtp = liveLtpRaw !== null && liveLtpRaw >= 0 ? liveLtpRaw : null;

    let unrealizedPnl: number | null = 0;
    let mtmStatus: EvaluatedFnoPosition["mtmStatus"] = "CLOSED";
    if (!isClosed && openQty > 0) {
      if (liveLtp !== null) {
        const diff = pos.side === "BUY" ? liveLtp - avgEntryPrice : avgEntryPrice - liveLtp;
        unrealizedPnl = mulMoney(openQty, Number(diff.toPrecision(12)));
        mtmStatus = "LIVE_LTP";
        knownUnrealizedPnL = addMoney(knownUnrealizedPnL, unrealizedPnl);
        pricedOpenCount++;
      } else {
        unrealizedPnl = null;
        mtmStatus = "UNAVAILABLE_LTP";
        unpricedOpenCount++;
      }
    }

    // Capital / Margin Deployed (zero ₹1.1L fabrication!)
    const rawBrokerMargin =
      pos.broker_margin !== null && pos.broker_margin !== undefined && Number.isFinite(Number(pos.broker_margin))
        ? Number(pos.broker_margin)
        : null;
    const rawUserMargin =
      (pos.user_margin ?? pos.margin_used) !== null &&
      (pos.user_margin ?? pos.margin_used) !== undefined &&
      Number.isFinite(Number(pos.user_margin ?? pos.margin_used))
        ? Number(pos.user_margin ?? pos.margin_used)
        : null;

    let capitalDeployed: number | null = 0;
    let marginSource: FnoMarginSource = "UNAVAILABLE";
    let marginVerified = false;
    const isLongOption = pos.instrument_type !== "FUT" && pos.side === "BUY";

    if (!isClosed && openQty > 0) {
      if (rawBrokerMargin !== null && rawBrokerMargin >= 0) {
        capitalDeployed = roundMoney(rawBrokerMargin);
        marginSource = pos.margin_source === "USER_SUPPLIED" ? "USER_SUPPLIED" : "BROKER_REPORTED";
        marginVerified = true;
        verifiedCapitalDeployed = addMoney(verifiedCapitalDeployed, capitalDeployed);
        if (marginSource === "USER_SUPPLIED") {
          userMarginSum = addMoney(userMarginSum, capitalDeployed);
          hasUserMargin = true;
        } else {
          brokerMarginSum = addMoney(brokerMarginSum, capitalDeployed);
          hasBrokerMargin = true;
        }
      } else if (rawUserMargin !== null && rawUserMargin >= 0) {
        capitalDeployed = roundMoney(rawUserMargin);
        marginSource = "USER_SUPPLIED";
        marginVerified = true;
        verifiedCapitalDeployed = addMoney(verifiedCapitalDeployed, capitalDeployed);
        userMarginSum = addMoney(userMarginSum, capitalDeployed);
        hasUserMargin = true;
      } else if (isLongOption) {
        capitalDeployed = mulMoney(avgEntryPrice, openQty);
        marginSource = "PREMIUM_PAID";
        marginVerified = true;
        verifiedCapitalDeployed = addMoney(verifiedCapitalDeployed, capitalDeployed);
        longOptionPremiumDeployed = addMoney(longOptionPremiumDeployed, capitalDeployed);
      } else {
        capitalDeployed = null;
        marginSource = "UNAVAILABLE";
        marginVerified = false;
        unverifiedMarginCount++;
      }
    } else {
      // Closed position: compute invested basis only for closed ROI display, 0 currently deployed
      capitalDeployed = 0;
      if (rawBrokerMargin !== null) {
        marginSource = pos.margin_source === "USER_SUPPLIED" ? "USER_SUPPLIED" : "BROKER_REPORTED";
        marginVerified = true;
      } else if (rawUserMargin !== null) {
        marginSource = "USER_SUPPLIED";
        marginVerified = true;
      } else if (isLongOption) {
        marginSource = "PREMIUM_PAID";
        marginVerified = true;
      } else {
        marginSource = "UNAVAILABLE";
        marginVerified = false;
      }
    }

    const roiBasis = isClosed
      ? rawBrokerMargin ?? rawUserMargin ?? (isLongOption ? mulMoney(avgEntryPrice, closedQty) : null)
      : capitalDeployed;
    const activePnl = isClosed ? posRealizedPnl : unrealizedPnl;
    const pnlPercent =
      activePnl !== null && roiBasis !== null && roiBasis > 0
        ? roundTo((activePnl / roiBasis) * 100, 2)
        : null;

    // Theoretical BSM Greeks & Broker Greeks (strictly separated)
    let theoEval: PositionGreeksEvaluation = {
      status: "NOT_APPLICABLE",
      methodology: "BSM_THEORETICAL",
      missingFields: [],
      spotUsed: null,
      ivUsed: null,
      ivSource: null,
      timeToExpiryYears: null,
      theoreticalPrice: null,
      delta: null,
      unitDelta: null,
      gamma: null,
      thetaPerDay: null,
      vegaPer1Pct: null,
      rho: null,
      moneyness: null,
    };

    const rawBrokerGreeks =
      normalizeBrokerGreeksObject(pos.broker_greeks) ?? normalizeBrokerGreeksObject(chainQuote);
    let brokerEval: EvaluatedFnoPosition["brokerGreeks"] = {
      status: "UNAVAILABLE",
      source: null,
      delta: null,
      gamma: null,
      thetaPerDay: null,
      vegaPer1Pct: null,
      rho: null,
      iv: null,
    };

    if (!isClosed && openQty > 0) {
      openCount++;
      brokerOpenCount++;
      const lotSize = Number(pos.lot_size) > 0 ? Number(pos.lot_size) : 1;
      const openLots =
        pos.lots !== null && pos.lots !== undefined && !hasAnyExitExec && !hasEntryExec
          ? Number(pos.lots)
          : roundTo(openQty / lotSize, 2);
      totalOpenLots = +(totalOpenLots + openLots).toFixed(2);

      const sign = pos.side === "BUY" ? 1 : -1;

      if (rawBrokerGreeks) {
        brokerCoveredCount++;
        const scale = rawBrokerGreeks.is_position_scaled ? 1 : sign * openQty;
        const bSource = rawBrokerGreeks.source || "BROKER_REPORTED";
        brokerSources.add(bSource);
        const bDelta = rawBrokerGreeks.delta !== null && rawBrokerGreeks.delta !== undefined ? roundTo(scale * rawBrokerGreeks.delta, 4) : null;
        const bGamma = rawBrokerGreeks.gamma !== null && rawBrokerGreeks.gamma !== undefined ? roundTo(scale * rawBrokerGreeks.gamma, 6) : null;
        const bTheta = rawBrokerGreeks.theta_per_day !== null && rawBrokerGreeks.theta_per_day !== undefined ? roundTo(scale * rawBrokerGreeks.theta_per_day, 4) : null;
        const bVega = rawBrokerGreeks.vega_per_1pct !== null && rawBrokerGreeks.vega_per_1pct !== undefined ? roundTo(scale * rawBrokerGreeks.vega_per_1pct, 4) : null;
        const bRho = rawBrokerGreeks.rho !== null && rawBrokerGreeks.rho !== undefined ? roundTo(scale * rawBrokerGreeks.rho, 4) : null;

        brokerEval = {
          status: "REPORTED",
          source: bSource,
          delta: bDelta,
          gamma: bGamma,
          thetaPerDay: bTheta,
          vegaPer1Pct: bVega,
          rho: bRho,
          iv: rawBrokerGreeks.iv ?? null,
        };

        if (bDelta !== null) brokerNetDelta += bDelta;
        else hasAllBrokerDelta = false;
        if (bGamma !== null) brokerNetGamma += bGamma;
        else hasAllBrokerGamma = false;
        if (bTheta !== null) brokerNetTheta += bTheta;
        else hasAllBrokerTheta = false;
        if (bVega !== null) brokerNetVega += bVega;
        else hasAllBrokerVega = false;
        if (bRho !== null) brokerNetRho += bRho;
        else hasAllBrokerRho = false;
      }

      if (pos.instrument_type === "FUT") {
        const posDelta = roundTo(sign * openQty, 4);
        theoEval = {
          status: "COMPUTED",
          methodology: "BSM_THEORETICAL",
          missingFields: [],
          spotUsed:
            pos.underlying_spot ??
            pos.spot ??
            chainQuote?.spot ??
            chainQuote?.underlying_spot ??
            spotBySymbol.get(pos.symbol.trim().toUpperCase()) ??
            null,
          ivUsed: null,
          ivSource: "FUTURES_LINEAR",
          timeToExpiryYears: computeExpiryDaysFromDate(pos.expiry_date, params.valuationDate) !== null
            ? roundTo(computeExpiryDaysFromDate(pos.expiry_date, params.valuationDate)! / 365, 6)
            : null,
          theoreticalPrice: null,
          delta: posDelta,
          unitDelta: 1,
          gamma: 0,
          thetaPerDay: 0,
          vegaPer1Pct: 0,
          rho: 0,
          moneyness: null,
        };
        theoNetDelta += posDelta;
      } else {
        const missingFields: string[] = [];
        const symUpper = pos.symbol.trim().toUpperCase();
        const spotRaw =
          pos.underlying_spot ??
          pos.spot ??
          chainQuote?.spot ??
          chainQuote?.underlying_spot ??
          spotBySymbol.get(symUpper) ??
          null;
        const spotVal =
          spotRaw !== null && spotRaw !== undefined && Number.isFinite(Number(spotRaw)) && Number(spotRaw) > 0
            ? Number(spotRaw)
            : null;
        if (spotVal === null) missingFields.push("spot");

        const strikeVal =
          pos.strike_price !== null &&
          pos.strike_price !== undefined &&
          Number.isFinite(Number(pos.strike_price)) &&
          Number(pos.strike_price) > 0
            ? Number(pos.strike_price)
            : null;
        if (strikeVal === null) missingFields.push("strike");

        const expiryDays = computeExpiryDaysFromDate(
          pos.expiry_date ?? chainQuote?.expiry_date,
          params.valuationDate
        );
        if (expiryDays === null) missingFields.push("expiry");

        let ivVal: number | null = null;
        let ivSource: string | null = null;
        const explicitIv = pos.implied_volatility ?? pos.iv ?? extractQuoteIv(chainQuote);
        if (explicitIv !== null && explicitIv !== undefined && Number.isFinite(Number(explicitIv)) && Number(explicitIv) >= 0) {
          ivVal = Number(explicitIv);
          ivSource =
            pos.implied_volatility != null || pos.iv != null ? "POSITION_IV" : "OPTION_CHAIN_IV";
        } else if (expiryDays !== null && expiryDays <= 0) {
          ivVal = 0;
          ivSource = "EXPIRED";
        } else if (liveLtp !== null && liveLtp > 0 && spotVal !== null && strikeVal !== null && expiryDays !== null && expiryDays > 0) {
          const solved = solveImpliedVolatility(
            liveLtp,
            spotVal,
            strikeVal,
            expiryDays / 365,
            r,
            pos.instrument_type,
            q
          );
          if (solved.converged && solved.iv !== null) {
            ivVal = solved.iv;
            ivSource = chainQuote ? "SOLVED_FROM_OPTION_CHAIN" : "SOLVED_FROM_LTP";
          } else {
            missingFields.push(`iv_solve_failed:${solved.reason}`);
          }
        } else {
          missingFields.push("iv_or_option_price");
        }

        if (missingFields.length === 0 && spotVal !== null && strikeVal !== null && expiryDays !== null && ivVal !== null) {
          const tYears = Math.max(0, expiryDays) / 365;
          const g = calculateOptionGreeks(
            spotVal,
            strikeVal,
            tYears,
            r,
            ivVal,
            pos.instrument_type,
            q
          );
          const posDelta = roundTo(sign * openQty * g.delta, 4);
          const posGamma = roundTo(sign * openQty * g.gamma, 6);
          const posTheta = roundTo(sign * openQty * g.thetaPerDay, 4);
          const posVega = roundTo(sign * openQty * g.vegaPer1Pct, 4);
          const posRho = roundTo(sign * openQty * g.rho, 4);

          theoEval = {
            status: "COMPUTED",
            methodology: "BSM_THEORETICAL",
            missingFields: [],
            spotUsed: spotVal,
            ivUsed: ivVal,
            ivSource,
            timeToExpiryYears: roundTo(tYears, 6),
            theoreticalPrice: g.theoreticalPrice,
            delta: posDelta,
            unitDelta: g.delta,
            gamma: posGamma,
            thetaPerDay: posTheta,
            vegaPer1Pct: posVega,
            rho: posRho,
            moneyness: g.moneyness,
          };

          theoNetDelta += posDelta;
          theoNetGamma += posGamma;
          theoNetTheta += posTheta;
          theoNetVega += posVega;
          theoNetRho += posRho;
        } else {
          theoAllComplete = false;
          for (const mf of missingFields) theoMissingReasons.add(mf);
          theoMissingLegs.push({ index: idx, symbol: pos.symbol, missingFields });
          theoEval = {
            status: "INCOMPLETE_MARKET_DATA",
            methodology: "BSM_THEORETICAL",
            missingFields,
            spotUsed: spotVal,
            ivUsed: ivVal,
            ivSource,
            timeToExpiryYears: expiryDays !== null ? roundTo(Math.max(0, expiryDays) / 365, 6) : null,
            theoreticalPrice: null,
            delta: null,
            unitDelta: null,
            gamma: null,
            thetaPerDay: null,
            vegaPer1Pct: null,
            rho: null,
            moneyness: null,
          };
        }
      }
    } else {
      closedCount++;
    }

    evaluatedPositions.push({
      positionId: pos.id,
      symbol: pos.symbol,
      instrumentType: pos.instrument_type,
      side: pos.side,
      status: pos.status,
      openQuantity: openQty,
      closedQuantity: closedQty,
      avgEntryPrice,
      liveLtp,
      mtmStatus,
      unrealizedPnl,
      realizedPnl: posRealizedPnl,
      realizedPnlSource: realizedSource,
      capitalDeployed,
      marginSource,
      marginVerified,
      pnlPercent,
      theoreticalGreeks: theoEval,
      brokerGreeks: brokerEval,
      reconciliation: recon,
    });
  }

  // Reconcile any unlinked executions (orphaned or standalone execution list) deduplicated by execution_id
  let unlinkedRealizedPnl = 0;
  if (unlinkedExecs.length > 0) {
    const unlinkedByKey = new Map<string, FnoExecutionRecordInput[]>();
    for (const ex of unlinkedExecs) {
      const k = ex.position_id || `${ex.symbol || ""}:${ex.instrument_type || ""}:${ex.strike_price || ""}:${ex.expiry_date || ""}`;
      const list = unlinkedByKey.get(k) ?? [];
      list.push(ex);
      unlinkedByKey.set(k, list);
    }
    for (const [k, group] of unlinkedByKey.entries()) {
      const hasExit = group.some((e) => {
        const act = String(e.action || "").toUpperCase();
        return act === "EXIT" || act === "PARTIAL_EXIT";
      });
      const hasEntry = group.some((e) => {
        const act = String(e.action || "").toUpperCase();
        return act === "ENTRY" || act === "ADD";
      });
      if (hasEntry && hasExit) {
        const uRecon = reconcilePositionExecutions({
          positionId: k,
          executions: group,
          costMethod,
          autoComputeCharges: true,
        });
        unlinkedRealizedPnl = addMoney(unlinkedRealizedPnl, uRecon.netRealizedPnl);
        if (uRecon.duplicateExecutionIds.length > 0) {
          duplicateExecutionIds.push(...uRecon.duplicateExecutionIds);
        }
      } else if (hasExit) {
        for (const ex of group) {
          const act = String(ex.action || "").toUpperCase();
          if (act === "EXIT" || act === "PARTIAL_EXIT") {
            const pVal = ex.net_pnl ?? ex.pnl ?? 0;
            unlinkedRealizedPnl = addMoney(unlinkedRealizedPnl, Number(pVal) || 0);
          }
        }
      }
    }
    totalRealizedPnL = addMoney(totalRealizedPnL, unlinkedRealizedPnl);
  }

  const unrealizedPnlStatus: EvaluatedFnoPortfolioSummary["unrealizedPnlStatus"] =
    openCount === 0
      ? "NO_OPEN_POSITIONS"
      : unpricedOpenCount === 0
        ? "COMPLETE"
        : pricedOpenCount > 0
          ? "PARTIAL"
          : "UNAVAILABLE";

  const totalUnrealizedPnL =
    openCount === 0 ? 0 : unpricedOpenCount === 0 ? knownUnrealizedPnL : null;

  const marginStatus: EvaluatedFnoPortfolioSummary["marginStatus"] =
    openCount === 0
      ? "NO_OPEN_POSITIONS"
      : unverifiedMarginCount === 0
        ? "VERIFIED"
        : verifiedCapitalDeployed > 0
          ? "PARTIAL"
          : "UNAVAILABLE";

  const totalCapitalDeployed =
    openCount === 0 ? 0 : unverifiedMarginCount === 0 ? verifiedCapitalDeployed : null;

  const totalTradesCount = winningTrades + losingTrades;
  const winRate = totalTradesCount > 0 ? roundTo((winningTrades / totalTradesCount) * 100, 1) : 0;

  const brokerAllCovered = brokerOpenCount > 0 && brokerCoveredCount === brokerOpenCount;

  const dedupedDuplicateIds = Array.from(new Set(duplicateExecutionIds));

  return {
    positions: evaluatedPositions,
    summary: {
      openCount,
      closedCount,
      totalOpenLots,
      totalUnrealizedPnL,
      knownUnrealizedPnL,
      pricedOpenPositionsCount: pricedOpenCount,
      unpricedOpenPositionsCount: unpricedOpenCount,
      unrealizedPnlStatus,
      totalRealizedPnL,
      netTotalPnL: totalUnrealizedPnL !== null ? addMoney(totalUnrealizedPnL, totalRealizedPnL) : null,
      totalCapitalDeployed,
      verifiedCapitalDeployed,
      unverifiedMarginPositionsCount: unverifiedMarginCount,
      marginStatus,
      longOptionPremiumDeployed,
      brokerMarginTotal: hasBrokerMargin ? brokerMarginSum : null,
      userSuppliedMarginTotal: hasUserMargin ? userMarginSum : null,
      theoreticalBsmGreeks: {
        available: openCount === 0 ? true : theoAllComplete,
        status: openCount === 0 || theoAllComplete ? "COMPUTED" : "INCOMPLETE_MARKET_DATA",
        methodology: "BSM_THEORETICAL",
        missingReasons: Array.from(theoMissingReasons),
        missingLegs: theoMissingLegs,
        netDelta: openCount === 0 ? 0 : theoAllComplete ? roundTo(theoNetDelta, 4) : null,
        netGamma: openCount === 0 ? 0 : theoAllComplete ? roundTo(theoNetGamma, 6) : null,
        netThetaPerDay: openCount === 0 ? 0 : theoAllComplete ? roundTo(theoNetTheta, 4) : null,
        netVegaPer1Pct: openCount === 0 ? 0 : theoAllComplete ? roundTo(theoNetVega, 4) : null,
        netRho: openCount === 0 ? 0 : theoAllComplete ? roundTo(theoNetRho, 4) : null,
      },
      brokerReportedGreeks: {
        available: brokerAllCovered,
        status: brokerAllCovered ? "REPORTED" : brokerCoveredCount > 0 ? "PARTIAL" : "UNAVAILABLE",
        methodology: "BROKER_REPORTED",
        coveredLegsCount: brokerCoveredCount,
        missingLegsCount: brokerOpenCount - brokerCoveredCount,
        sources: Array.from(brokerSources),
        netDelta: brokerAllCovered && hasAllBrokerDelta ? roundTo(brokerNetDelta, 4) : null,
        netGamma: brokerAllCovered && hasAllBrokerGamma ? roundTo(brokerNetGamma, 6) : null,
        netThetaPerDay: brokerAllCovered && hasAllBrokerTheta ? roundTo(brokerNetTheta, 4) : null,
        netVegaPer1Pct: brokerAllCovered && hasAllBrokerVega ? roundTo(brokerNetVega, 4) : null,
        netRho: brokerAllCovered && hasAllBrokerRho ? roundTo(brokerNetRho, 4) : null,
      },
      winRate,
      winningTrades,
      losingTrades,
    },
    reconciliation: {
      costMethod,
      duplicateExecutionsSkipped: duplicateExecutionIds.length,
      duplicateExecutionIds: dedupedDuplicateIds,
      overExitPositionIds,
      unlinkedExecutionsRealizedPnl: unlinkedRealizedPnl,
    },
  };
}
