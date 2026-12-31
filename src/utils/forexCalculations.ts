import { addMoney, mulMoney, roundMoney, subMoney } from "@/utils/money";

export type ForexDirection = "LONG" | "SHORT";
export type ForexMarketType = "SPOT" | "CURRENCY_FUTURES" | "CURRENCY_OPTIONS" | "FORWARD";
export type ForexPositionStatus = "OPEN" | "CLOSED";

export const DEFAULT_FOREX_PAIRS = [
  "EUR/USD",
  "GBP/USD",
  "USD/JPY",
  "USD/CHF",
  "AUD/USD",
  "USD/CAD",
  "NZD/USD",
  "USD/SGD",
  "USD/AED",
  "USD/INR",
] as const;

export interface ForexQuote {
  pair: string;
  baseCurrency: string;
  quoteCurrency: string;
  rate: number;
  previousClose: number;
  change: number;
  changePercent: number;
  dayHigh?: number;
  dayLow?: number;
  lastUpdated: string;
  isStale?: boolean;
}

export interface ForexPositionRecord {
  id: string;
  pair: string;
  base_currency: string;
  quote_currency: string;
  direction: ForexDirection;
  market_type: ForexMarketType;
  units: number;
  entry_rate: number;
  current_rate: number | null;
  margin_used: number;
  margin_currency: string;
  broker: string | null;
  status: ForexPositionStatus;
  exit_rate: number | null;
  exit_date: string | null;
  realized_pnl: number | null;
  realized_pnl_currency: string | null;
  opened_at: string;
  notes: string | null;
}

export interface EvaluatedForexPosition extends ForexPositionRecord {
  effectiveRate: number;
  rateSource: "live" | "manual" | "entry";
  pipsDelta: number;
  unrealizedPnlQuote: number;
  unrealizedPnlInr: number | null;
  notionalQuote: number;
  notionalInr: number | null;
  pnlPercentOnMargin: number | null;
}

export interface ForexPortfolioSummary {
  openCount: number;
  closedCount: number;
  totalMarginUsedInr: number;
  totalNotionalInr: number;
  totalUnrealizedPnlInr: number;
  totalRealizedPnlInr: number;
  totalNetPnlInr: number;
  hasUnconvertedQuotes: boolean;
  pairBreakdown: Array<{
    pair: string;
    notionalInr: number;
    unrealizedPnlInr: number;
    positionsCount: number;
  }>;
}

export function normalizeForexPair(rawPair: string): {
  pair: string;
  baseCurrency: string;
  quoteCurrency: string;
} {
  const cleaned = rawPair.trim().toUpperCase().replace(/[^A-Z]/g, "");
  if (cleaned.length !== 6) {
    throw new Error("Currency pair must contain two 3-letter ISO currency codes (e.g. USD/INR).");
  }
  const baseCurrency = cleaned.slice(0, 3);
  const quoteCurrency = cleaned.slice(3, 6);
  if (baseCurrency === quoteCurrency) {
    throw new Error("Base currency and quote currency must be different.");
  }
  return {
    pair: `${baseCurrency}/${quoteCurrency}`,
    baseCurrency,
    quoteCurrency,
  };
}

export function getForexPipSize(quoteCurrency: string): number {
  const q = quoteCurrency.trim().toUpperCase();
  if (q === "JPY" || q === "INR") return 0.01;
  return 0.0001;
}

export function resolveRateToInr(
  currency: string,
  quotes: Record<string, ForexQuote>
): number | null {
  const ccy = currency.trim().toUpperCase();
  if (!ccy) return null;
  if (ccy === "INR") return 1;

  const direct = quotes[`${ccy}/INR`];
  if (direct && Number.isFinite(direct.rate) && direct.rate > 0) {
    return direct.rate;
  }

  const inverse = quotes[`INR/${ccy}`];
  if (inverse && Number.isFinite(inverse.rate) && inverse.rate > 0) {
    return 1 / inverse.rate;
  }

  // Cross-rate triangulation via USD when direct INR quote is unavailable
  const ccyUsd = quotes[`${ccy}/USD`]?.rate;
  const usdCcy = quotes[`USD/${ccy}`]?.rate;
  const usdInr = quotes["USD/INR"]?.rate;
  if (usdInr && usdInr > 0) {
    if (ccyUsd && ccyUsd > 0) return ccyUsd * usdInr;
    if (usdCcy && usdCcy > 0) return usdInr / usdCcy;
  }

  return null;
}

export function convertForexAmount(
  amount: number,
  fromCurrency: string,
  toCurrency: string,
  quotes: Record<string, ForexQuote>
): { converted: number; effectiveRate: number } | null {
  if (!Number.isFinite(amount)) return null;
  const from = fromCurrency.trim().toUpperCase();
  const to = toCurrency.trim().toUpperCase();
  if (!from || !to) return null;
  if (from === to) {
    return { converted: roundMoney(amount), effectiveRate: 1 };
  }

  const direct = quotes[`${from}/${to}`];
  if (direct && Number.isFinite(direct.rate) && direct.rate > 0) {
    return {
      converted: roundMoney(amount * direct.rate),
      effectiveRate: direct.rate,
    };
  }

  const inverse = quotes[`${to}/${from}`];
  if (inverse && Number.isFinite(inverse.rate) && inverse.rate > 0) {
    const rate = 1 / inverse.rate;
    return {
      converted: roundMoney(amount * rate),
      effectiveRate: rate,
    };
  }

  const fromInr = resolveRateToInr(from, quotes);
  const toInr = resolveRateToInr(to, quotes);
  if (fromInr !== null && toInr !== null && toInr > 0) {
    const rate = fromInr / toInr;
    return {
      converted: roundMoney(amount * rate),
      effectiveRate: rate,
    };
  }

  return null;
}

export function calculateForexRealizedPnl(params: {
  direction: ForexDirection;
  units: number;
  entryRate: number;
  exitRate: number;
  quoteCurrency: string;
  fees?: number;
  feeCurrency?: string;
  feesQuoteOrInr?: number;
  quotes?: Record<string, ForexQuote>;
}): {
  pnlQuote: number;
  grossPnlQuote: number;
  pnlInr: number | null;
  pipsDelta: number;
  feeInQuote: number | null;
  feeInInr: number | null;
  feeConversionMissing: boolean;
} {
  const units = Math.max(0, Number(params.units) || 0);
  const entryRate = Number(params.entryRate) || 0;
  const exitRate = Number(params.exitRate) || 0;
  const quoteCurrency = params.quoteCurrency.trim().toUpperCase();
  const rawDiff =
    params.direction === "SHORT" ? entryRate - exitRate : exitRate - entryRate;
  const pipSize = getForexPipSize(quoteCurrency);
  const pipsDelta = Math.round((rawDiff / pipSize) * 10) / 10;
  const grossPnlQuote = roundMoney(rawDiff * units);

  const quotes = params.quotes || {};
  const toInr =
    Object.keys(quotes).length > 0
      ? resolveRateToInr(quoteCurrency, quotes)
      : quoteCurrency === "INR"
      ? 1
      : null;

  const rawFees = Math.max(0, Number(params.fees ?? params.feesQuoteOrInr ?? 0));
  const feeCurrency = (params.feeCurrency || "INR").trim().toUpperCase();

  let feeInQuote: number | null = 0;
  let feeInInr: number | null = 0;
  let feeConversionMissing = false;

  if (rawFees > 0) {
    if (feeCurrency === quoteCurrency) {
      feeInQuote = roundMoney(rawFees);
    } else {
      const convQuote = convertForexAmount(rawFees, feeCurrency, quoteCurrency, quotes);
      feeInQuote = convQuote ? convQuote.converted : null;
    }

    if (feeCurrency === "INR") {
      feeInInr = roundMoney(rawFees);
    } else {
      const feeToInr = resolveRateToInr(feeCurrency, quotes);
      feeInInr = feeToInr !== null ? roundMoney(mulMoney(rawFees, feeToInr)) : null;
    }

    if (feeInQuote === null && feeInInr === null) {
      feeConversionMissing = true;
    } else if (feeCurrency !== "INR" && feeInInr === null) {
      feeConversionMissing = true;
    } else if (feeCurrency !== quoteCurrency && feeInQuote === null && toInr === null) {
      feeConversionMissing = true;
    }
  }

  const pnlQuote = feeInQuote !== null ? roundMoney(subMoney(grossPnlQuote, feeInQuote)) : grossPnlQuote;
  const pnlInr =
    toInr !== null && feeInInr !== null
      ? roundMoney(subMoney(mulMoney(grossPnlQuote, toInr), feeInInr))
      : null;

  return {
    pnlQuote,
    grossPnlQuote,
    pnlInr,
    pipsDelta,
    feeInQuote,
    feeInInr,
    feeConversionMissing,
  };
}

export function resolveCombinedForexRealizedPnl(params: {
  priorRealizedPnl: number | null | undefined;
  priorRealizedCurrency: string | null | undefined;
  newLegPnlQuote: number;
  newLegPnlInr: number | null;
  quoteCurrency: string;
  quotes: Record<string, ForexQuote>;
}):
  | {
      ok: true;
      legPnl: number;
      totalRealizedPnl: number;
      currency: string;
    }
  | {
      ok: false;
      code: "FX_CONVERSION_UNAVAILABLE";
      error: string;
    } {
  const quoteCcy = params.quoteCurrency.trim().toUpperCase();
  const priorVal = Number(params.priorRealizedPnl || 0);
  const priorCcy = (params.priorRealizedCurrency || "").trim().toUpperCase();

  // Preferred target currency is INR when live/direct INR conversion exists; otherwise quoteCurrency.
  const newPreferredCcy = params.newLegPnlInr !== null ? "INR" : quoteCcy;
  const newPreferredVal = params.newLegPnlInr !== null ? params.newLegPnlInr : params.newLegPnlQuote;

  if (Math.abs(priorVal) < 1e-9 || !priorCcy || priorCcy === newPreferredCcy) {
    return {
      ok: true,
      legPnl: roundMoney(newPreferredVal),
      totalRealizedPnl: roundMoney(addMoney(priorVal, newPreferredVal)),
      currency: newPreferredCcy,
    };
  }

  // Try converting prior realized P&L into the new preferred currency (e.g. USD -> INR)
  const priorConverted = convertForexAmount(priorVal, priorCcy, newPreferredCcy, params.quotes);
  if (priorConverted !== null) {
    return {
      ok: true,
      legPnl: roundMoney(newPreferredVal),
      totalRealizedPnl: roundMoney(addMoney(priorConverted.converted, newPreferredVal)),
      currency: newPreferredCcy,
    };
  }

  // Otherwise try expressing the new leg in the prior realized currency (e.g. INR -> USD or quoteCcy)
  const newInPriorCcy =
    priorCcy === quoteCcy
      ? { converted: roundMoney(params.newLegPnlQuote), effectiveRate: 1 }
      : convertForexAmount(newPreferredVal, newPreferredCcy, priorCcy, params.quotes);

  if (newInPriorCcy !== null) {
    return {
      ok: true,
      legPnl: roundMoney(newInPriorCcy.converted),
      totalRealizedPnl: roundMoney(addMoney(priorVal, newInPriorCcy.converted)),
      currency: priorCcy,
    };
  }

  return {
    ok: false,
    code: "FX_CONVERSION_UNAVAILABLE",
    error: `Cannot aggregate prior realized P&L (${priorCcy}) with current exit (${newPreferredCcy}) without live FX conversion rates.`,
  };
}

export function evaluateForexPortfolio(
  positions: ForexPositionRecord[],
  quotes: Record<string, ForexQuote>
): {
  evaluated: EvaluatedForexPosition[];
  summary: ForexPortfolioSummary;
} {
  let openCount = 0;
  let closedCount = 0;
  let totalMarginUsedInr = 0;
  let totalNotionalInr = 0;
  let totalUnrealizedPnlInr = 0;
  let totalRealizedPnlInr = 0;
  let hasUnconvertedQuotes = false;

  const pairAgg = new Map<
    string,
    { notionalInr: number; unrealizedPnlInr: number; positionsCount: number }
  >();

  const evaluated: EvaluatedForexPosition[] = positions.map((pos) => {
    const liveQuote = quotes[pos.pair];
    const hasLive = Boolean(liveQuote && Number(liveQuote.rate) > 0 && !liveQuote.isStale);
    const hasManual = pos.current_rate !== null && Number(pos.current_rate) > 0;
    const effectiveRate =
      pos.status === "CLOSED" && pos.exit_rate && pos.exit_rate > 0
        ? Number(pos.exit_rate)
        : hasLive
        ? Number(liveQuote.rate)
        : hasManual
        ? Number(pos.current_rate)
        : Number(pos.entry_rate);

    const rateSource: "live" | "manual" | "entry" =
      hasLive && pos.status === "OPEN"
        ? "live"
        : hasManual
        ? "manual"
        : "entry";

    const units = Math.max(0, Number(pos.units) || 0);
    const entryRate = Number(pos.entry_rate) || 0;
    const rawDiff =
      pos.direction === "SHORT" ? entryRate - effectiveRate : effectiveRate - entryRate;
    const pipSize = getForexPipSize(pos.quote_currency);
    const pipsDelta = Math.round((rawDiff / pipSize) * 10) / 10;
    const unrealizedPnlQuote = pos.status === "OPEN" ? roundMoney(rawDiff * units) : 0;
    const notionalQuote = roundMoney(effectiveRate * units);

    const quoteToInr = resolveRateToInr(pos.quote_currency, quotes);
    if (quoteToInr === null) hasUnconvertedQuotes = true;

    const unrealizedPnlInr =
      pos.status === "OPEN" && quoteToInr !== null
        ? roundMoney(unrealizedPnlQuote * quoteToInr)
        : null;
    const notionalInr = quoteToInr !== null ? roundMoney(notionalQuote * quoteToInr) : null;

    const marginInrFactor = resolveRateToInr(pos.margin_currency || "INR", quotes);
    const marginInr =
      marginInrFactor !== null ? roundMoney((Number(pos.margin_used) || 0) * marginInrFactor) : null;

    const pnlPercentOnMargin =
      pos.status === "OPEN" && marginInr && marginInr > 0 && unrealizedPnlInr !== null
        ? Math.round((unrealizedPnlInr / marginInr) * 10000) / 100
        : null;

    if (pos.status === "OPEN") {
      openCount += 1;
      if (marginInr !== null) {
        totalMarginUsedInr = addMoney(totalMarginUsedInr, marginInr);
      }
      if (notionalInr !== null) {
        totalNotionalInr = addMoney(totalNotionalInr, notionalInr);
      }
      if (unrealizedPnlInr !== null) {
        totalUnrealizedPnlInr = addMoney(totalUnrealizedPnlInr, unrealizedPnlInr);
      }

      const prevPair = pairAgg.get(pos.pair) || {
        notionalInr: 0,
        unrealizedPnlInr: 0,
        positionsCount: 0,
      };
      prevPair.positionsCount += 1;
      if (notionalInr !== null) {
        prevPair.notionalInr = addMoney(prevPair.notionalInr, notionalInr);
      }
      if (unrealizedPnlInr !== null) {
        prevPair.unrealizedPnlInr = addMoney(prevPair.unrealizedPnlInr, unrealizedPnlInr);
      }
      pairAgg.set(pos.pair, prevPair);
    } else {
      closedCount += 1;
      const realAmt = Number(pos.realized_pnl || 0);
      const realFactor = resolveRateToInr(pos.realized_pnl_currency || "INR", quotes);
      if (realFactor !== null) {
        totalRealizedPnlInr = addMoney(totalRealizedPnlInr, roundMoney(realAmt * realFactor));
      }
    }

    return {
      ...pos,
      effectiveRate,
      rateSource,
      pipsDelta,
      unrealizedPnlQuote,
      unrealizedPnlInr,
      notionalQuote,
      notionalInr,
      pnlPercentOnMargin,
    };
  });

  const pairBreakdown = Array.from(pairAgg.entries())
    .map(([pair, stats]) => ({
      pair,
      ...stats,
    }))
    .sort((a, b) => b.notionalInr - a.notionalInr);

  return {
    evaluated,
    summary: {
      openCount,
      closedCount,
      totalMarginUsedInr,
      totalNotionalInr,
      totalUnrealizedPnlInr,
      totalRealizedPnlInr,
      totalNetPnlInr: addMoney(totalRealizedPnlInr, totalUnrealizedPnlInr),
      hasUnconvertedQuotes,
      pairBreakdown,
    },
  };
}
