import { roundMoney } from "@/utils/money";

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

/**
 * UI display & validation helper for currency conversion display in ForexSection / quote normalization.
 * All authoritative portfolio valuation and realized P&L accounting runs in Python AFCE ForexEngine.
 */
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
