import * as redisModule from "@/utils/redis";
import { coalesceInFlight } from "@/utils/coalesce";
import { recordMarketDataTelemetry } from "@/utils/telemetry";
import { emitDurableMarketDataTelemetry } from "@/lib/backend/durableTelemetry";

async function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    promise.catch(() => {});
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms);
      }),
    ]);
  } catch {
    return fallback;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function getConfiguredRedis() {
  try {
    const mod = redisModule as unknown as {
      redis?: {
        get: <T>(key: string) => Promise<T | null>;
        mget: <T extends unknown[]>(...keys: string[]) => Promise<T>;
        set: (key: string, val: unknown, opts?: { ex?: number }) => Promise<unknown>;
      } | null;
      isRedisConfigured?: boolean;
    };
    if (mod.isRedisConfigured && mod.redis) {
      return mod.redis;
    }
  } catch {
    // Partial test mocks of @/utils/redis may omit redis or isRedisConfigured
  }
  return null;
}
import {
  BullionRates,
  GRAMS_PER_TROY_OUNCE,
  MetalType,
  getRateForHolding,
  getStandardPurityPercentage,
} from "@/utils/bullionCalculations";
import { mulMoney, roundMoney } from "@/utils/money";
import { logger } from "@/utils/logger";
import {
  DEFAULT_FOREX_PAIRS,
  normalizeForexPair,
  type ForexQuote,
} from "@/utils/forexCalculations";

export interface StockQuote {
  symbol: string;
  exchange: "NSE" | "BSE";
  companyName: string;
  currentPrice: number;
  previousClose: number;
  change: number;
  changePercent: number;
  dayHigh?: number;
  dayLow?: number;
  fiftyTwoWeekHigh?: number;
  fiftyTwoWeekLow?: number;
  volume?: number;
  currency: "INR";
  lastUpdated: string;
  isStale?: boolean;
}

export interface IndianMarketStatus {
  isOpen: boolean;
  phase: "LIVE" | "PRE_MARKET" | "POST_MARKET" | "CLOSED_WEEKEND" | "CLOSED";
  message: string;
  istTime: string;
}

export interface BullionRatesFetchResult {
  rates: BullionRates | null;
  cached: boolean;
  source: "memory" | "redis" | "live" | "stale_fallback" | "default_fallback" | "unavailable";
  isFallback: boolean;
}

interface YahooChartMeta {
  currency?: string;
  symbol?: string;
  shortName?: string;
  longName?: string;
  regularMarketPrice?: number;
  chartPreviousClose?: number;
  previousClose?: number;
  regularMarketChangePercent?: number;
  regularMarketDayHigh?: number;
  regularMarketDayLow?: number;
  fiftyTwoWeekHigh?: number;
  fiftyTwoWeekLow?: number;
  regularMarketVolume?: number;
}

const MAX_QUOTE_CACHE_SIZE = 1000;
const QUOTE_CACHE_TTL_MS = 60_000;
const BULLION_CACHE_TTL_MS = 60_000;
const FX_CACHE_TTL_MS = 300_000;

const BULLION_REDIS_KEY = "arthax:cache:system:bullion_rates_v1";
const FX_REDIS_KEY = "arthax:cache:system:usdinr_rate_v1";

const quoteMemoryCache = new Map<string, { data: StockQuote; expiry: number }>();
let bullionMemoryCache: { data: BullionRates; expiry: number } | null = null;
let fxMemoryCache: { rate: number; timestamp: string; expiry: number } | null = null;

function isTestEnvironment(): boolean {
  return process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
}

export function cleanEquitySymbol(symbol: string): string {
  return symbol.trim().toUpperCase().replace(/\.(NS|BO)$/, "");
}

export function normalizeEquityExchange(exchange?: string | null): "NSE" | "BSE" {
  return exchange && exchange.trim().toUpperCase() === "BSE" ? "BSE" : "NSE";
}

function setQuoteMemoryCache(key: string, data: StockQuote, now: number) {
  if (quoteMemoryCache.size >= MAX_QUOTE_CACHE_SIZE) {
    for (const [k, v] of quoteMemoryCache.entries()) {
      if (v.expiry <= now) quoteMemoryCache.delete(k);
    }
    while (quoteMemoryCache.size >= MAX_QUOTE_CACHE_SIZE) {
      const oldest = quoteMemoryCache.keys().next().value;
      if (!oldest) break;
      quoteMemoryCache.delete(oldest);
    }
  }
  quoteMemoryCache.set(key, { data, expiry: now + QUOTE_CACHE_TTL_MS });
}

export function getIndianMarketStatus(): IndianMarketStatus {
  const now = new Date();
  const utc = now.getTime() + now.getTimezoneOffset() * 60000;
  const istOffset = 5.5 * 3600000;
  const istDate = new Date(utc + istOffset);

  const dayOfWeek = istDate.getDay();
  const hours = istDate.getHours();
  const minutes = istDate.getMinutes();
  const timeInMinutes = hours * 60 + minutes;

  const istTimeString = istDate.toLocaleTimeString("en-IN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });

  if (dayOfWeek === 0 || dayOfWeek === 6) {
    return {
      isOpen: false,
      phase: "CLOSED_WEEKEND",
      message: "Market Closed (Weekend). Opens Monday 9:15 AM IST.",
      istTime: istTimeString,
    };
  }

  if (timeInMinutes >= 540 && timeInMinutes < 555) {
    return {
      isOpen: false,
      phase: "PRE_MARKET",
      message: "Pre-Market Session (9:00 AM - 9:15 AM IST).",
      istTime: istTimeString,
    };
  }
  if (timeInMinutes >= 555 && timeInMinutes <= 930) {
    return {
      isOpen: true,
      phase: "LIVE",
      message: "Market Open (Live trading 9:15 AM - 3:30 PM IST).",
      istTime: istTimeString,
    };
  }
  if (timeInMinutes > 930 && timeInMinutes <= 960) {
    return {
      isOpen: false,
      phase: "POST_MARKET",
      message: "Post-Market Closing Session (3:30 PM - 4:00 PM IST).",
      istTime: istTimeString,
    };
  }
  return {
    isOpen: false,
    phase: "CLOSED",
    message: "Market Closed. Next session at 9:15 AM IST.",
    istTime: istTimeString,
  };
}

export function getBullionMarketStatus(): {
  isOpen: boolean;
  phase: "LIVE" | "CLOSED" | "WEEKEND";
  message: string;
} {
  const now = new Date();
  const utc = now.getTime() + now.getTimezoneOffset() * 60000;
  const istDate = new Date(utc + 5.5 * 3600000);
  const day = istDate.getDay();
  const minutes = istDate.getHours() * 60 + istDate.getMinutes();

  if (day === 0 || day === 6) {
    return {
      isOpen: false,
      phase: "WEEKEND",
      message: "Global & MCX bullion markets closed for the weekend.",
    };
  }

  if (minutes >= 540 && minutes <= 1410) {
    return {
      isOpen: true,
      phase: "LIVE",
      message: "Bullion spot & futures trading is active (MCX / COMEX Live).",
    };
  }

  return {
    isOpen: false,
    phase: "CLOSED",
    message: "Bullion market closed. Pre-market opens at 9:00 AM IST.",
  };
}

/**
 * Shared Yahoo Finance chart metadata fetcher with bounded timeout.
 * Skips outbound network I/O under automated unit tests unless explicitly allowed.
 */
async function fetchYahooChartMeta(
  ticker: string,
  options?: { allowNetworkInTest?: boolean; skipDurableTelemetry?: boolean }
): Promise<YahooChartMeta | null> {
  if (isTestEnvironment() && !options?.allowNetworkInTest) {
    return null;
  }

  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
    ticker
  )}?interval=1d&range=1d`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4000);
  const providerStart = Date.now();

  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        Accept: "application/json",
      },
      signal: controller.signal,
    });
    clearTimeout(timeout);
    const providerLatencyMs = Date.now() - providerStart;

    if (!res.ok) {
      recordMarketDataTelemetry({ provider: "yahoo_finance", freshness: "unavailable", providerLatencyMs });
      if (!options?.skipDurableTelemetry) emitDurableMarketDataTelemetry("unavailable");
      return null;
    }
    const json = await res.json();
    const meta = json?.chart?.result?.[0]?.meta || null;
    const freshness = meta ? "live" : "unavailable";
    recordMarketDataTelemetry({
      provider: "yahoo_finance",
      freshness,
      providerLatencyMs,
    });
    if (!options?.skipDurableTelemetry) emitDurableMarketDataTelemetry(freshness);
    return meta;
  } catch {
    clearTimeout(timeout);
    recordMarketDataTelemetry({
      provider: "yahoo_finance",
      freshness: "unavailable",
      providerLatencyMs: Date.now() - providerStart,
    });
    if (!options?.skipDurableTelemetry) emitDurableMarketDataTelemetry("unavailable");
    return null;
  }
}

/**
 * Fetch a single Indian equity quote from Yahoo Finance (NSE `.NS` / BSE `.BO`).
 */
export async function fetchStockQuote(
  symbol: string,
  exchange: "NSE" | "BSE" = "NSE",
  options?: { allowNetworkInTest?: boolean }
): Promise<StockQuote | null> {
  const cleanSymbol = cleanEquitySymbol(symbol);
  if (!cleanSymbol) return null;

  const suffix = exchange === "BSE" ? ".BO" : ".NS";
  const ticker = `${cleanSymbol}${suffix}`;
  const meta = await coalesceInFlight(`stock_meta:${ticker}`, () => fetchYahooChartMeta(ticker, options));

  if (!meta || typeof meta.regularMarketPrice !== "number") {
    return null;
  }

  const price = meta.regularMarketPrice;
  const prevClose =
    typeof meta.chartPreviousClose === "number"
      ? meta.chartPreviousClose
      : typeof meta.previousClose === "number"
      ? meta.previousClose
      : price;

  const change = +(price - prevClose).toFixed(2);
  const changePercent = prevClose !== 0 ? +(((price - prevClose) / prevClose) * 100).toFixed(2) : 0;

  return {
    symbol: cleanSymbol,
    exchange,
    companyName: meta.shortName || meta.longName || cleanSymbol,
    currentPrice: price,
    previousClose: prevClose,
    change,
    changePercent,
    dayHigh: meta.regularMarketDayHigh || price,
    dayLow: meta.regularMarketDayLow || price,
    fiftyTwoWeekHigh: meta.fiftyTwoWeekHigh || price,
    fiftyTwoWeekLow: meta.fiftyTwoWeekLow || price,
    volume: meta.regularMarketVolume,
    currency: "INR",
    lastUpdated: new Date().toISOString(),
  };
}

/**
 * Batch-resolve equity quotes using in-memory cache -> Redis MGET -> Yahoo Finance.
 */
export async function fetchBatchStockQuotes(
  items: Array<{ symbol: string; exchange?: string | null }>,
  options?: { forceRefresh?: boolean; allowNetworkInTest?: boolean }
): Promise<{
  quotes: Record<string, StockQuote>;
  cachedCount: number;
  fetchedCount: number;
  anyFallback: boolean;
}> {
  const deduped = new Map<string, { symbol: string; exchange: "NSE" | "BSE"; key: string }>();
  for (const raw of items.slice(0, 50)) {
    const cleanSym = cleanEquitySymbol(raw.symbol || "");
    if (!cleanSym) continue;
    const exchange = normalizeEquityExchange(raw.exchange);
    const key = `${cleanSym}:${exchange}`;
    if (!deduped.has(key)) {
      deduped.set(key, { symbol: cleanSym, exchange, key });
    }
  }

  const parsedItems = Array.from(deduped.values());
  const quotesMap: Record<string, StockQuote> = {};
  const symbolsToFetch: { symbol: string; exchange: "NSE" | "BSE"; key: string }[] = [];
  const now = Date.now();

  if (options?.forceRefresh) {
    symbolsToFetch.push(...parsedItems);
  } else {
    const memMisses: { symbol: string; exchange: "NSE" | "BSE"; key: string }[] = [];
    for (const item of parsedItems) {
      const memCached = quoteMemoryCache.get(`arthax:stock_quote:${item.key}`);
      if (memCached && memCached.expiry > now) {
        quotesMap[item.key] = memCached.data;
      } else {
        memMisses.push(item);
      }
    }

    const redis = getConfiguredRedis();
    if (memMisses.length > 0 && redis) {
      try {
        const cacheKeys = memMisses.map((m) => `arthax:stock_quote:${m.key}`);
        const redisResults = await withTimeout(
          redis.mget<(StockQuote | null)[]>(...cacheKeys),
          1000,
          null as (StockQuote | null)[] | null
        );
        if (redisResults) {
          memMisses.forEach((item, idx) => {
            const cached = redisResults[idx];
            if (cached) {
              quotesMap[item.key] = cached;
              setQuoteMemoryCache(cacheKeys[idx], cached, now);
            } else {
              symbolsToFetch.push(item);
            }
          });
        } else {
          symbolsToFetch.push(...memMisses);
        }
      } catch {
        symbolsToFetch.push(...memMisses);
      }
    } else {
      symbolsToFetch.push(...memMisses);
    }
  }

  let anyFallback = false;
  if (symbolsToFetch.length > 0) {
    await Promise.all(
      symbolsToFetch.map(async (item) => {
        const quote = await fetchStockQuote(item.symbol, item.exchange, {
          allowNetworkInTest: options?.allowNetworkInTest,
        });
        if (quote) {
          quotesMap[item.key] = quote;
          const cacheKey = `arthax:stock_quote:${item.key}`;
          setQuoteMemoryCache(cacheKey, quote, Date.now());
          const redis = getConfiguredRedis();
          if (redis) {
            redis.set(cacheKey, quote, { ex: 60 }).catch(() => {});
          }
        } else {
          anyFallback = true;
          quotesMap[item.key] = {
            symbol: item.symbol,
            exchange: item.exchange,
            companyName: item.symbol,
            currentPrice: 0,
            previousClose: 0,
            change: 0,
            changePercent: 0,
            currency: "INR",
            lastUpdated: new Date().toISOString(),
            isStale: true,
          };
        }
      })
    );
  }

    const cachedCount = parsedItems.length - symbolsToFetch.length;
    if (cachedCount > 0) {
      // Skip durable Redis telemetry on cached hits to conserve Upstash command quota
      recordMarketDataTelemetry({ provider: "quote_cache", freshness: "cached" });
    }
    if (anyFallback) {
      recordMarketDataTelemetry({ provider: "quote_fallback", freshness: "stale" });
      emitDurableMarketDataTelemetry("stale");
    }
  return {
    quotes: quotesMap,
    cachedCount,
    fetchedCount: symbolsToFetch.length,
    anyFallback,
  };
}

/**
 * Resolve unit price for a stock holding with provenance flag:
 * 1) explicit current_price (if provided/injected),
 * 2) live/cached quote price (> 0),
 * 3) avg_buy_price cost-basis fallback.
 */
export function resolveStockUnitPrice(
  holding: {
    symbol?: string | null;
    exchange?: string | null;
    current_price?: number | null;
    avg_buy_price?: number | null;
  },
  quotes: Record<string, StockQuote>
): { unitPrice: number; isFallback: boolean; source: "explicit" | "live" | "cost_basis" } {
  const explicit = Number(holding.current_price);
  if (Number.isFinite(explicit) && explicit > 0) {
    return { unitPrice: roundMoney(explicit), isFallback: false, source: "explicit" };
  }

  const cleanSym = cleanEquitySymbol(holding.symbol || "");
  if (cleanSym) {
    const primaryEx = normalizeEquityExchange(holding.exchange);
    const secondaryEx = primaryEx === "NSE" ? "BSE" : "NSE";
    const quote = quotes[`${cleanSym}:${primaryEx}`] ?? quotes[`${cleanSym}:${secondaryEx}`];
    if (quote && Number(quote.currentPrice) > 0) {
      return {
        unitPrice: roundMoney(quote.currentPrice),
        isFallback: Boolean(quote.isStale),
        source: "live",
      };
    }
  }

  const avgCost = Number(holding.avg_buy_price || 0);
  return {
    unitPrice: Number.isFinite(avgCost) && avgCost > 0 ? roundMoney(avgCost) : 0,
    isFallback: true,
    source: "cost_basis",
  };
}

function buildEmergencyFallbackBullionRates(): BullionRates {
  return {
    gold24kPerGram: 7920,
    gold22kPerGram: 7260,
    gold18kPerGram: 5940,
    gold14kPerGram: 4620,
    silver999PerGram: 95.25,
    silver925PerGram: 88.1,
    goldChange24h: 15.0,
    goldChangePercent24h: 0.19,
    silverChange24h: 0.4,
    silverChangePercent24h: 0.42,
    goldToSilverRatio: 83.15,
    usdinr: null,
    goldUsdPerOz: 2680,
    silverUsdPerOz: 31.5,
    dayHighGold24k: 7980,
    dayLowGold24k: 7870,
    dayHighSilver999: 96.5,
    dayLowSilver999: 94.2,
    lastUpdated: new Date().toISOString(),
    isStale: true,
    marketStatus: getBullionMarketStatus(),
  };
}

/**
 * Fetch live COMEX + MCX-parity Indian bullion rates with memory and Redis caching.
 * When `allowEmergencyFallback` is false and live feeds are unavailable (e.g. offline/test),
 * returns `rates: null` so portfolio valuations safely fall back to cost basis rather than
 * inventing synthetic gains/losses.
 */
export async function fetchLiveBullionRates(options?: {
  forceRefresh?: boolean;
  allowEmergencyFallback?: boolean;
  allowNetworkInTest?: boolean;
}): Promise<BullionRatesFetchResult> {
  const now = Date.now();
  const forceRefresh = Boolean(options?.forceRefresh);

  if (!forceRefresh && bullionMemoryCache && bullionMemoryCache.expiry > now) {
    const freshness = bullionMemoryCache.data.isStale ? "stale" : "cached";
    // Skip durable Redis telemetry on pure in-memory cache hits
    recordMarketDataTelemetry({
      provider: "bullion_memory",
      freshness,
    });
    return {
      rates: bullionMemoryCache.data,
      cached: true,
      source: "memory",
      isFallback: Boolean(bullionMemoryCache.data.isStale),
    };
  }

  const redis = getConfiguredRedis();
  if (!forceRefresh && redis) {
    try {
      const cached = await withTimeout(redis.get<BullionRates>(BULLION_REDIS_KEY), 1000, null);
      if (cached) {
        bullionMemoryCache = { data: cached, expiry: now + BULLION_CACHE_TTL_MS };
        if (cached.usdinr && cached.usdinr > 0) {
          fxMemoryCache = { rate: cached.usdinr, timestamp: cached.lastUpdated || new Date(now).toISOString(), expiry: now + FX_CACHE_TTL_MS };
        }
        return {
          rates: cached,
          cached: true,
          source: "redis",
          isFallback: Boolean(cached.isStale),
        };
      }
    } catch (err) {
      logger.warn("[MarketValuation] Redis bullion cache error", "MarketValuation", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return coalesceInFlight(forceRefresh ? "bullion:rates:force" : "bullion:rates", async () => {
    try {
      const subFetchOpts = { ...options, skipDurableTelemetry: true };
      const [goldComex, silverComex, inrForex, goldBees, silverBees] = await Promise.all([
        fetchYahooChartMeta("GC=F", subFetchOpts),
        fetchYahooChartMeta("SI=F", subFetchOpts),
        fetchYahooChartMeta("INR=X", subFetchOpts),
        fetchYahooChartMeta("GOLDBEES.NS", subFetchOpts),
        fetchYahooChartMeta("SILVERBEES.NS", subFetchOpts),
      ]);

      const hasLiveGold = Boolean(goldComex?.regularMarketPrice || goldBees?.regularMarketPrice);
      const hasLiveSilver = Boolean(silverComex?.regularMarketPrice || silverBees?.regularMarketPrice);

      if (!hasLiveGold && !hasLiveSilver) {
        emitDurableMarketDataTelemetry("unavailable");
        if (bullionMemoryCache) {
          return {
            rates: { ...bullionMemoryCache.data, isStale: true },
            cached: true,
            source: "stale_fallback",
            isFallback: true,
          };
        }
        if (options?.allowEmergencyFallback) {
          return {
            rates: buildEmergencyFallbackBullionRates(),
            cached: false,
            source: "default_fallback",
            isFallback: true,
          };
        }
      return {
        rates: null,
        cached: false,
        source: "unavailable",
        isFallback: true,
      };
    }

    const resolvedUsdinr =
      inrForex?.regularMarketPrice && inrForex.regularMarketPrice > 0
        ? +inrForex.regularMarketPrice.toFixed(2)
        : fxMemoryCache?.rate && fxMemoryCache.rate > 0
        ? fxMemoryCache.rate
        : null;
    if (inrForex?.regularMarketPrice && inrForex.regularMarketPrice > 0) {
      fxMemoryCache = {
        rate: +inrForex.regularMarketPrice.toFixed(2),
        timestamp: new Date().toISOString(),
        expiry: Date.now() + FX_CACHE_TTL_MS,
      };
    }

    const goldUsd = goldComex?.regularMarketPrice || 2680.0;
    const silverUsd = silverComex?.regularMarketPrice || 31.5;

    const rawGoldInrPerGram = resolvedUsdinr ? (goldUsd * resolvedUsdinr) / GRAMS_PER_TROY_OUNCE : 0;
    const rawSilverInrPerGram = resolvedUsdinr ? (silverUsd * resolvedUsdinr) / GRAMS_PER_TROY_OUNCE : 0;

    let gold24k = rawGoldInrPerGram > 0 ? +(rawGoldInrPerGram * 1.075).toFixed(2) : 0;
    if (goldBees?.regularMarketPrice && goldBees.regularMarketPrice > 0) {
      const etfImplied24k = goldBees.regularMarketPrice * 100;
      gold24k = hasLiveGold && goldComex?.regularMarketPrice && gold24k > 0
        ? +(etfImplied24k * 0.6 + gold24k * 0.4).toFixed(2)
        : +etfImplied24k.toFixed(2);
    }

    let silver999 = rawSilverInrPerGram > 0 ? +(rawSilverInrPerGram * 1.1).toFixed(2) : 0;
    if (silverBees?.regularMarketPrice && silverBees.regularMarketPrice > 0) {
      const etfImpliedSilver = silverBees.regularMarketPrice;
      silver999 = hasLiveSilver && silverComex?.regularMarketPrice && silver999 > 0
        ? +(etfImpliedSilver * 0.6 + silver999 * 0.4).toFixed(2)
        : +etfImpliedSilver.toFixed(2);
    }

    if (gold24k <= 0 || silver999 <= 0) {
      if (bullionMemoryCache) {
        return {
          rates: { ...bullionMemoryCache.data, isStale: true },
          cached: true,
          source: "stale_fallback",
          isFallback: true,
        };
      }
      if (options?.allowEmergencyFallback) {
        return {
          rates: buildEmergencyFallbackBullionRates(),
          cached: false,
          source: "default_fallback",
          isFallback: true,
        };
      }
      return {
        rates: null,
        cached: false,
        source: "unavailable",
        isFallback: true,
      };
    }

    const gold22k = +(gold24k * (22 / 24)).toFixed(2);
    const gold18k = +(gold24k * (18 / 24)).toFixed(2);
    const gold14k = +(gold24k * (14 / 24)).toFixed(2);
    const silver925 = +(silver999 * 0.925).toFixed(2);

    const goldPrevClose = goldComex?.chartPreviousClose || goldComex?.previousClose || goldUsd;
    const goldChangePercent =
      goldPrevClose !== 0 ? +(((goldUsd - goldPrevClose) / goldPrevClose) * 100).toFixed(2) : 0;
    const goldChangeInr = +(gold24k * (goldChangePercent / 100)).toFixed(2);

    const silverPrevClose = silverComex?.chartPreviousClose || silverComex?.previousClose || silverUsd;
    const silverChangePercent =
      silverPrevClose !== 0 ? +(((silverUsd - silverPrevClose) / silverPrevClose) * 100).toFixed(2) : 0;
    const silverChangeInr = +(silver999 * (silverChangePercent / 100)).toFixed(2);

    const goldToSilverRatio = +(gold24k / (silver999 || 1)).toFixed(2);

    const rates: BullionRates = {
      gold24kPerGram: gold24k,
      gold22kPerGram: gold22k,
      gold18kPerGram: gold18k,
      gold14kPerGram: gold14k,
      silver999PerGram: silver999,
      silver925PerGram: silver925,
      goldChange24h: goldChangeInr,
      goldChangePercent24h: goldChangePercent,
      silverChange24h: silverChangeInr,
      silverChangePercent24h: silverChangePercent,
      goldToSilverRatio,
      usdinr: resolvedUsdinr,
      goldUsdPerOz: +goldUsd.toFixed(2),
      silverUsdPerOz: +silverUsd.toFixed(2),
      dayHighGold24k: +(gold24k * 1.01).toFixed(2),
      dayLowGold24k: +(gold24k * 0.99).toFixed(2),
      dayHighSilver999: +(silver999 * 1.015).toFixed(2),
      dayLowSilver999: +(silver999 * 0.985).toFixed(2),
      lastUpdated: new Date().toISOString(),
      isStale: !hasLiveGold || !hasLiveSilver || resolvedUsdinr === null,
      marketStatus: getBullionMarketStatus(),
    };

    bullionMemoryCache = { data: rates, expiry: now + BULLION_CACHE_TTL_MS };
    const activeRedis = getConfiguredRedis();
    if (activeRedis) {
      activeRedis.set(BULLION_REDIS_KEY, rates, { ex: 90 }).catch(() => {});
    }
    emitDurableMarketDataTelemetry(rates.isStale ? "stale" : "live");

    return {
      rates,
      cached: false,
      source: "live",
      isFallback: false,
    };
  } catch (err) {
    logger.warn("[MarketValuation] Failed to resolve live bullion rates", "MarketValuation", {
      error: err instanceof Error ? err.message : String(err),
    });
    if (bullionMemoryCache) {
      return {
        rates: { ...bullionMemoryCache.data, isStale: true },
        cached: true,
        source: "stale_fallback",
        isFallback: true,
      };
    }
    if (options?.allowEmergencyFallback) {
      return {
        rates: buildEmergencyFallbackBullionRates(),
        cached: false,
        source: "default_fallback",
        isFallback: true,
      };
    }
      return {
        rates: null,
        cached: false,
        source: "unavailable",
        isFallback: true,
      };
    }
  });
}

/**
 * Compute purity-adjusted valuation for an individual bullion holding row.
 * Uses explicit rate > live bullion rate > total_buy_price cost-basis fallback.
 */
export function computeBullionHoldingValuation(
  holding: {
    metal?: string | null;
    purity?: string | null;
    purity_percentage?: number | null;
    weight_grams?: number | null;
    quantity?: number | null;
    total_buy_price?: number | null;
    current_rate_per_gram?: number | null;
  },
  rates: BullionRates | null
): {
  currentValue: number;
  ratePerGram: number;
  isFallback: boolean;
  source: "explicit" | "live" | "cost_basis";
} {
  const qty = Number(holding.quantity ?? 1);
  const weightGrams = Number(holding.weight_grams || 0);
  if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(weightGrams) || weightGrams <= 0) {
    return { currentValue: 0, ratePerGram: 0, isFallback: false, source: "cost_basis" };
  }

  const totalGrams = mulMoney(weightGrams, qty);
  const explicitRate = Number(holding.current_rate_per_gram);
  if (Number.isFinite(explicitRate) && explicitRate > 0) {
    return {
      currentValue: mulMoney(totalGrams, explicitRate),
      ratePerGram: roundMoney(explicitRate),
      isFallback: false,
      source: "explicit",
    };
  }

  if (rates) {
    const metal: MetalType = String(holding.metal || "GOLD").toUpperCase().includes("SILVER")
      ? "SILVER"
      : "GOLD";
    const purity = String(holding.purity || (metal === "GOLD" ? "22K" : "999"));
    const purityPct = Number(holding.purity_percentage) || getStandardPurityPercentage(metal, purity);
    const liveRate = getRateForHolding(metal, purity, purityPct, rates);
    if (liveRate > 0) {
      return {
        currentValue: mulMoney(totalGrams, liveRate),
        ratePerGram: roundMoney(liveRate),
        isFallback: Boolean(rates.isStale),
        source: "live",
      };
    }
  }

  const costBasis = roundMoney(holding.total_buy_price || 0);
  return {
    currentValue: costBasis,
    ratePerGram: totalGrams > 0 ? roundMoney(costBasis / totalGrams) : 0,
    isFallback: true,
    source: "cost_basis",
  };
}

export interface UsdInrRateResult {
  rate: number | null;
  fxAvailable: boolean;
  isFallback: boolean;
  source: "memory" | "redis" | "live" | "unavailable";
  timestamp: string | null;
}

/**
 * Resolve live USD/INR FX rate with memory+Redis caching and explicit unavailable semantics.
 * Never silently substitutes a hardcoded fallback rate when live & cached FX feeds fail.
 */
export async function fetchLiveUsdInrRate(options?: {
  forceRefresh?: boolean;
  allowNetworkInTest?: boolean;
}): Promise<UsdInrRateResult> {
  const now = Date.now();
  if (!options?.forceRefresh && fxMemoryCache && fxMemoryCache.expiry > now) {
    return {
      rate: fxMemoryCache.rate,
      fxAvailable: true,
      isFallback: false,
      source: "memory",
      timestamp: fxMemoryCache.timestamp,
    };
  }

  if (
    !options?.forceRefresh &&
    bullionMemoryCache &&
    bullionMemoryCache.expiry > now &&
    bullionMemoryCache.data.usdinr &&
    bullionMemoryCache.data.usdinr > 0
  ) {
    return {
      rate: bullionMemoryCache.data.usdinr,
      fxAvailable: true,
      isFallback: Boolean(bullionMemoryCache.data.isStale),
      source: "memory",
      timestamp: bullionMemoryCache.data.lastUpdated || null,
    };
  }

  const coalesceKey = options?.forceRefresh ? "market:fx:usdinr:refresh" : "market:fx:usdinr";
  return coalesceInFlight(coalesceKey, async () => {
    const nowInner = Date.now();
    if (!options?.forceRefresh && fxMemoryCache && fxMemoryCache.expiry > nowInner) {
      return {
        rate: fxMemoryCache.rate,
        fxAvailable: true,
        isFallback: false,
        source: "memory",
        timestamp: fxMemoryCache.timestamp,
      };
    }

    const redis = getConfiguredRedis();
    const writeReadOnly = (() => {
      try {
        const fn = (redisModule as { isRedisWriteReadOnly?: () => boolean }).isRedisWriteReadOnly;
        return typeof fn === "function" ? fn() : false;
      } catch {
        return false;
      }
    })();
    if (!options?.forceRefresh && redis && !writeReadOnly) {
      try {
        const cachedFx = await redis.get<number | { rate?: number; timestamp?: string }>(FX_REDIS_KEY);
        const cachedRate = typeof cachedFx === "number" ? cachedFx : Number(cachedFx?.rate || 0);
        const cachedTs =
          typeof cachedFx === "object" && cachedFx && typeof cachedFx.timestamp === "string"
            ? cachedFx.timestamp
            : null;
        if (Number.isFinite(cachedRate) && cachedRate > 0) {
          const ageMs = cachedTs ? Math.max(0, nowInner - new Date(cachedTs).getTime()) : Infinity;
          const isStaleAge = !cachedTs || ageMs > 24 * 60 * 60 * 1000;
          fxMemoryCache = { rate: cachedRate, timestamp: cachedTs || new Date(nowInner).toISOString(), expiry: nowInner + FX_CACHE_TTL_MS };
          return {
            rate: cachedRate,
            fxAvailable: true,
            isFallback: isStaleAge,
            source: "redis",
            timestamp: cachedTs,
          };
        }
      } catch {
        // Ignore transient Redis error
      }
    }

    const meta = await fetchYahooChartMeta("INR=X", options);
    if (meta?.regularMarketPrice && meta.regularMarketPrice > 0) {
      const rate = +meta.regularMarketPrice.toFixed(2);
      const ts = new Date().toISOString();
      fxMemoryCache = { rate, timestamp: ts, expiry: Date.now() + FX_CACHE_TTL_MS };
      if (redis && !writeReadOnly) {
        redis.set(FX_REDIS_KEY, { rate, timestamp: ts }, { ex: 300 }).catch(() => {});
      }
      return {
        rate,
        fxAvailable: true,
        isFallback: false,
        source: "live",
        timestamp: ts,
      };
    }

    return {
      rate: null,
      fxAvailable: false,
      isFallback: true,
      source: "unavailable",
      timestamp: null,
    };
  });
}

const FOREX_CACHE_TTL_MS = 60_000;
const forexMemoryCache = new Map<string, { data: ForexQuote; expiry: number }>();

/**
 * Batch-resolve live currency pair quotes (memory -> Redis MGET -> Yahoo Finance `BASEQUOTE=X`).
 */
export async function fetchBatchForexRates(
  pairs: readonly string[] = DEFAULT_FOREX_PAIRS,
  options?: { forceRefresh?: boolean; allowNetworkInTest?: boolean }
): Promise<{
  quotes: Record<string, ForexQuote>;
  cachedCount: number;
  fetchedCount: number;
  anyFallback: boolean;
}> {
  const deduped = new Map<string, { pair: string; baseCurrency: string; quoteCurrency: string; ticker: string }>();
  for (const raw of pairs.slice(0, 30)) {
    try {
      const norm = normalizeForexPair(raw);
      if (!deduped.has(norm.pair)) {
        const ticker =
          norm.pair === "USD/INR"
            ? "INR=X"
            : `${norm.baseCurrency}${norm.quoteCurrency}=X`;
        deduped.set(norm.pair, { ...norm, ticker });
      }
    } catch {
      // Skip malformed pair strings safely
    }
  }

  const parsedItems = Array.from(deduped.values());
  const quotes: Record<string, ForexQuote> = {};
  const toFetch: typeof parsedItems = [];
  const now = Date.now();

  if (options?.forceRefresh) {
    toFetch.push(...parsedItems);
  } else {
    const memMisses: typeof parsedItems = [];
    for (const item of parsedItems) {
      const memCached = forexMemoryCache.get(`arthax:forex_quote:${item.pair}`);
      if (memCached && memCached.expiry > now) {
        quotes[item.pair] = memCached.data;
      } else {
        memMisses.push(item);
      }
    }

    const redis = getConfiguredRedis();
    if (memMisses.length > 0 && redis) {
      try {
        const cacheKeys = memMisses.map((m) => `arthax:forex_quote:${m.pair}`);
        const redisResults = await withTimeout(
          redis.mget<(ForexQuote | null)[]>(...cacheKeys),
          1000,
          null as (ForexQuote | null)[] | null
        );
        if (redisResults) {
          memMisses.forEach((item, idx) => {
            const cached = redisResults[idx];
            if (cached && Number(cached.rate) > 0) {
              quotes[item.pair] = cached;
              forexMemoryCache.set(cacheKeys[idx], { data: cached, expiry: now + FOREX_CACHE_TTL_MS });
            } else {
              toFetch.push(item);
            }
          });
        } else {
          toFetch.push(...memMisses);
        }
      } catch {
        toFetch.push(...memMisses);
      }
    } else {
      toFetch.push(...memMisses);
    }
  }

  let anyFallback = false;
  if (toFetch.length > 0) {
    await Promise.all(
      toFetch.map(async (item) => {
        const meta = await coalesceInFlight(`forex_meta:${item.ticker}`, () =>
          fetchYahooChartMeta(item.ticker, {
            allowNetworkInTest: options?.allowNetworkInTest,
            skipDurableTelemetry: true,
          })
        );
        if (meta && typeof meta.regularMarketPrice === "number" && meta.regularMarketPrice > 0) {
          const decimals = item.quoteCurrency === "JPY" || item.quoteCurrency === "INR" ? 4 : 5;
          const rate = Number(meta.regularMarketPrice.toFixed(decimals));
          const prevCloseRaw =
            typeof meta.chartPreviousClose === "number"
              ? meta.chartPreviousClose
              : typeof meta.previousClose === "number"
              ? meta.previousClose
              : rate;
          const prevClose = Number(prevCloseRaw.toFixed(decimals));
          const change = Number((rate - prevClose).toFixed(decimals));
          const changePercent =
            prevClose !== 0 ? Number((((rate - prevClose) / prevClose) * 100).toFixed(2)) : 0;
          const quote: ForexQuote = {
            pair: item.pair,
            baseCurrency: item.baseCurrency,
            quoteCurrency: item.quoteCurrency,
            rate,
            previousClose: prevClose,
            change,
            changePercent,
            dayHigh: meta.regularMarketDayHigh,
            dayLow: meta.regularMarketDayLow,
            lastUpdated: new Date().toISOString(),
            isStale: false,
          };
          quotes[item.pair] = quote;
          const cacheKey = `arthax:forex_quote:${item.pair}`;
          forexMemoryCache.set(cacheKey, { data: quote, expiry: Date.now() + FOREX_CACHE_TTL_MS });
          if (item.pair === "USD/INR") {
            fxMemoryCache = { rate: +rate.toFixed(2), timestamp: quote.lastUpdated, expiry: Date.now() + FX_CACHE_TTL_MS };
          }
          const redis = getConfiguredRedis();
          if (redis) {
            redis.set(cacheKey, quote, { ex: 60 }).catch(() => {});
          }
        } else {
          anyFallback = true;
        }
      })
    );
  }

  return {
    quotes,
    cachedCount: parsedItems.length - toFetch.length,
    fetchedCount: toFetch.length,
    anyFallback,
  };
}
