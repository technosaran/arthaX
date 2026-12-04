import { NextRequest, NextResponse } from "next/server";
import { redis, isRedisConfigured } from "@/utils/redis";
import { apiRateLimited, extractRequestId } from "@/utils/apiResponse";
import { rateLimit } from "@/utils/rateLimit";
import {
  fetchStockQuote,
  getIndianMarketStatus,
  type StockQuote,
} from "@/utils/stockQuote";

// In-memory fallback cache when Redis is not reachable (TTL: 60s, bounded to 1000 entries)
const MAX_QUOTE_CACHE_SIZE = 1000;
const memoryCache = new Map<string, { data: StockQuote; expiry: number }>();

function setQuoteMemoryCache(key: string, data: StockQuote, now: number) {
  if (memoryCache.size >= MAX_QUOTE_CACHE_SIZE) {
    for (const [k, v] of memoryCache.entries()) {
      if (v.expiry <= now) memoryCache.delete(k);
    }
    while (memoryCache.size >= MAX_QUOTE_CACHE_SIZE) {
      const oldest = memoryCache.keys().next().value;
      if (!oldest) break;
      memoryCache.delete(oldest);
    }
  }
  memoryCache.set(key, { data, expiry: now + 60000 });
}

export async function GET(req: NextRequest) {
  const requestId = extractRequestId(req);
  const clientIp =
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    req.headers.get("x-real-ip") ||
    "anonymous";
  const rl = await rateLimit(`stocks_quote:${clientIp}`, 120, 60);
  if (!rl.success) {
    return apiRateLimited("Too many stock quote requests. Please wait a moment.", req);
  }

  const { searchParams } = new URL(req.url);
  const symbolsParam = searchParams.get("symbols") || "";
  const forceRefresh = searchParams.get("refresh") === "true";

  if (!symbolsParam.trim()) {
    return NextResponse.json(
      {
        success: true,
        quotes: {},
        marketStatus: getIndianMarketStatus(),
        message: "No symbols specified. Use ?symbols=RELIANCE:NSE,TCS:NSE",
      },
      { headers: { "X-Request-Id": requestId } }
    );
  }

  // Parse symbols e.g. "RELIANCE:NSE,TCS:NSE,INFY:BSE" or simple "RELIANCE,TCS" (capped to 50 symbols max)
  const rawPairs = symbolsParam.split(",").map((s) => s.trim()).filter(Boolean).slice(0, 50);
  const parsedItems: { symbol: string; exchange: "NSE" | "BSE"; key: string }[] = [];

  for (const item of rawPairs) {
    const [sym, ex] = item.split(":");
    const cleanSym = sym.trim().toUpperCase().replace(/\.(NS|BO)$/, "");
    const exchange: "NSE" | "BSE" = ex && ex.trim().toUpperCase() === "BSE" ? "BSE" : "NSE";
    parsedItems.push({
      symbol: cleanSym,
      exchange,
      key: `${cleanSym}:${exchange}`,
    });
  }

  const quotesMap: Record<string, StockQuote> = {};
  const symbolsToFetch: { symbol: string; exchange: "NSE" | "BSE"; key: string }[] = [];
  const now = Date.now();

  if (forceRefresh) {
    symbolsToFetch.push(...parsedItems);
  } else {
    // 1. Check in-memory cache synchronously first
    const memMisses: { symbol: string; exchange: "NSE" | "BSE"; key: string }[] = [];
    for (const item of parsedItems) {
      const memCached = memoryCache.get(`arthax:stock_quote:${item.key}`);
      if (memCached && memCached.expiry > now) {
        quotesMap[item.key] = memCached.data;
      } else {
        memMisses.push(item);
      }
    }

    // 2. Batch-fetch remaining misses from Redis in a single MGET round-trip
    if (memMisses.length > 0 && isRedisConfigured && redis) {
      try {
        const cacheKeys = memMisses.map((m) => `arthax:stock_quote:${m.key}`);
        const redisResults = await redis.mget<(StockQuote | null)[]>(...cacheKeys);
        memMisses.forEach((item, idx) => {
          const cached = redisResults?.[idx];
          if (cached) {
            quotesMap[item.key] = cached;
            setQuoteMemoryCache(cacheKeys[idx], cached, now);
          } else {
            symbolsToFetch.push(item);
          }
        });
      } catch {
        symbolsToFetch.push(...memMisses);
      }
    } else {
      symbolsToFetch.push(...memMisses);
    }
  }

  // Fetch uncached symbols in parallel
  if (symbolsToFetch.length > 0) {
    const fetchPromises = symbolsToFetch.map(async (item) => {
      const quote = await fetchStockQuote(item.symbol, item.exchange);
      if (quote) {
        quotesMap[item.key] = quote;

        const cacheKey = `arthax:stock_quote:${item.key}`;
        // Store in memory cache with 60s TTL
        setQuoteMemoryCache(cacheKey, quote, Date.now());

        // Store in Redis with 60s TTL
        if (isRedisConfigured && redis) {
          redis.set(cacheKey, quote, { ex: 60 }).catch(() => {});
        }
      } else {
        // Fallback placeholder if quote could not be fetched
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
    });

    await Promise.all(fetchPromises);
  }

  const marketStatus = getIndianMarketStatus();

  return NextResponse.json(
    {
      success: true,
      quotes: quotesMap,
      marketStatus,
      cachedCount: parsedItems.length - symbolsToFetch.length,
      fetchedCount: symbolsToFetch.length,
    },
    {
      headers: {
        "Cache-Control": "public, max-age=15, s-maxage=30",
        "X-Request-Id": requestId,
      },
    }
  );
}
