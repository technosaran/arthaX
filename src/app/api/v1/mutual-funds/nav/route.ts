import { createApiRoute } from "@/lib/backend/routeHandler";
import { NextRequest, NextResponse } from "next/server";
import { getCachedData, setCachedData } from "@/utils/redis";
import { coalesceInFlight } from "@/utils/coalesce";
import { extractRequestId } from "@/utils/apiResponse";
import { getClientIp } from "@/lib/backend/requestIp";
import { getLocalDateString } from "@/utils/monthUtils";
import { rateLimit } from "@/utils/rateLimit";
import { logger } from "@/utils/logger";
import { inferCategoryAndAsset, inferFundHouse } from "@/utils/mutualFundMetadata";

export interface MutualFundNavQuote {
  schemeCode: string;
  schemeName: string;
  fundHouse: string;
  category: string;
  assetClass: "Equity" | "Debt" | "Hybrid" | "Commodity" | "Other";
  currentNav: number;
  previousNav: number;
  change: number;
  changePercent: number;
  navDate: string;
  lastUpdated: string;
  isin?: string | null;
}

// In-memory cache (TTL: 1 hour since AMFI NAVs update once daily in the evening)
const memoryCache = new Map<string, { data: MutualFundNavQuote; expiry: number }>();
const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
const MAX_MF_NAV_CACHE_SIZE = 2000;

function setNavMemoryCache(code: string, data: MutualFundNavQuote) {
  if (memoryCache.size >= MAX_MF_NAV_CACHE_SIZE) {
    const oldestKey = memoryCache.keys().next().value;
    if (oldestKey) memoryCache.delete(oldestKey);
  }
  memoryCache.set(code, { data, expiry: Date.now() + CACHE_TTL_MS });
}

async function fetchSchemeNav(schemeCode: string): Promise<MutualFundNavQuote | null> {
  const cleanCode = schemeCode.trim();
  if (!cleanCode || !/^\d+$/.test(cleanCode)) return null;

  // 1. Check in-memory cache
  const cached = memoryCache.get(cleanCode);
  if (cached && cached.expiry > Date.now()) {
    return cached.data;
  }

  // 2. Check Redis cache if configured (bounded 1s timeout via getCachedData)
  const redisData = await getCachedData<MutualFundNavQuote>(`arthax:mf_nav:${cleanCode}`);
  if (redisData && typeof redisData === "object" && redisData.currentNav) {
    setNavMemoryCache(cleanCode, redisData);
    return redisData;
  }

  // 3. Coalesced Fetch from MFAPI
  return coalesceInFlight(`mf_nav:${cleanCode}`, async () => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4000);

    try {
      const res = await fetch(`https://api.mfapi.in/mf/${cleanCode}`, {
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });

      if (!res.ok) {
        logger.warn(`MF NAV provider returned HTTP ${res.status}`, "MutualFundNAV", { schemeCode: cleanCode, status: res.status });
        return null;
      }

      const json = await res.json().catch(() => null);
      const meta = json?.meta;
      const dataList = json?.data;

      if (!dataList || !Array.isArray(dataList) || dataList.length === 0) {
        logger.warn("No NAV records found for scheme", "MutualFundNAV", { schemeCode: cleanCode });
        return null;
      }

      const latest = dataList[0];
      const prev = dataList[1] || latest;

      const currentNav = parseFloat(latest.nav) || 0;
      const previousNav = parseFloat(prev.nav) || currentNav;

      const change = +(currentNav - previousNav).toFixed(4);
      const changePercent = previousNav > 0 ? +(((currentNav - previousNav) / previousNav) * 100).toFixed(2) : 0;

      const schemeName = meta?.scheme_name || `Scheme ${cleanCode}`;
      const { category, assetClass } = inferCategoryAndAsset(schemeName, meta?.scheme_category);
      const fundHouse = meta?.fund_house || inferFundHouse(schemeName);

      const quote: MutualFundNavQuote = {
        schemeCode: cleanCode,
        schemeName,
        fundHouse,
        category,
        assetClass,
        currentNav,
        previousNav,
        change,
        changePercent,
        navDate: latest.date || getLocalDateString(new Date(), "Asia/Kolkata"),
        lastUpdated: new Date().toISOString(),
        isin: meta?.isin_growth || null,
      };

      // Store in memory (bounded)
      setNavMemoryCache(cleanCode, quote);

      // Store in Redis (1 hour TTL)
      void setCachedData(`arthax:mf_nav:${cleanCode}`, quote, 3600);

      return quote;
    } catch (err) {
      logger.error("Failed to fetch mutual fund NAV", "MutualFundNAV", err, { schemeCode: cleanCode });
      return null;
    } finally {
      clearTimeout(timeout);
    }
  });
}

async function handleGET(req: NextRequest) {
  const requestId = extractRequestId(req);
  const clientIp = getClientIp(req);
  const rl = await rateLimit(`mf_nav:${clientIp}`, 120, 60);
  if (!rl.success) {
    return NextResponse.json(
      { success: false, error: "Too many requests. Please slow down.", requestId },
      { status: 429, headers: { "X-Request-Id": requestId } }
    );
  }

  const { searchParams } = new URL(req.url);

  const code = searchParams.get("code")?.trim();
  const codesParam = searchParams.get("codes")?.trim();

  // Single scheme quote
  if (code) {
    const quote = await fetchSchemeNav(code);
    if (!quote) {
      return NextResponse.json(
        { success: false, error: `Scheme NAV unavailable for code: ${code}`, requestId },
        { status: 404, headers: { "X-Request-Id": requestId } }
      );
    }
    return NextResponse.json(
      { success: true, quote },
      {
        headers: {
          "X-Request-Id": requestId,
          "Cache-Control": "public, s-maxage=3600, stale-while-revalidate=86400",
        },
      }
    );
  }

  // Batch scheme quotes
  if (codesParam) {
    const codes = Array.from(
      new Set(
        codesParam
          .split(",")
          .map((c) => c.trim())
          .filter((c) => /^\d+$/.test(c))
      )
    ).slice(0, 30); // Max 30 unique funds per batch

    const results = await Promise.all(codes.map((c) => fetchSchemeNav(c)));
    const quotes: Record<string, MutualFundNavQuote> = {};

    results.forEach((q) => {
      if (q) {
        quotes[q.schemeCode] = q;
      }
    });

    return NextResponse.json(
      { success: true, quotes },
      {
        headers: {
          "X-Request-Id": requestId,
          "Cache-Control": "public, s-maxage=3600, stale-while-revalidate=86400",
        },
      }
    );
  }

  return NextResponse.json(
    { success: false, error: "Please provide ?code=... or ?codes=...", requestId },
    { status: 400, headers: { "X-Request-Id": requestId } }
  );
}

export const GET = createApiRoute({
  auth: "none",
  rateLimit: false,
  handler: async ({ req }) => handleGET(req),
});
