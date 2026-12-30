import { createApiRoute } from "@/lib/backend/routeHandler";
import { NextRequest, NextResponse } from "next/server";
import { extractRequestId } from "@/utils/apiResponse";
import { getClientIp } from "@/lib/backend/requestIp";
import { rateLimit } from "@/utils/rateLimit";
import { logger } from "@/utils/logger";
import {
  inferCategoryAndAsset,
  inferFundHouse,
  type MutualFundSearchResult,
} from "@/utils/mutualFundMetadata";

// Curated list of Zerodha Coin favorites (Direct Growth schemes)
const POPULAR_COIN_FUNDS: MutualFundSearchResult[] = [
  {
    schemeCode: "122639",
    schemeName: "Parag Parikh Flexi Cap Fund - Direct Plan - Growth",
    fundHouse: "PPFAS Mutual Fund",
    category: "Flexi Cap",
    assetClass: "Equity",
    planType: "Direct",
    isDirectCoin: true,
    isPopular: true,
  },
  {
    schemeCode: "120828",
    schemeName: "Quant Small Cap Fund - Direct Plan - Growth",
    fundHouse: "Quant Mutual Fund",
    category: "Small Cap",
    assetClass: "Equity",
    planType: "Direct",
    isDirectCoin: true,
    isPopular: true,
  },
  {
    schemeCode: "118778",
    schemeName: "Nippon India Small Cap Fund - Direct Plan - Growth Option",
    fundHouse: "Nippon India Mutual Fund",
    category: "Small Cap",
    assetClass: "Equity",
    planType: "Direct",
    isDirectCoin: true,
    isPopular: true,
  },
  {
    schemeCode: "118989",
    schemeName: "HDFC Mid-Cap Opportunities Fund - Direct Plan - Growth",
    fundHouse: "HDFC Mutual Fund",
    category: "Mid Cap",
    assetClass: "Equity",
    planType: "Direct",
    isDirectCoin: true,
    isPopular: true,
  },
  {
    schemeCode: "120847",
    schemeName: "Quant Flexi Cap Fund - Direct Plan - Growth",
    fundHouse: "Quant Mutual Fund",
    category: "Flexi Cap",
    assetClass: "Equity",
    planType: "Direct",
    isDirectCoin: true,
    isPopular: true,
  },
  {
    schemeCode: "118834",
    schemeName: "Mirae Asset Large & Midcap Fund - Direct Plan - Growth",
    fundHouse: "Mirae Asset Mutual Fund",
    category: "Large & Mid Cap",
    assetClass: "Equity",
    planType: "Direct",
    isDirectCoin: true,
    isPopular: true,
  },
  {
    schemeCode: "120716",
    schemeName: "UTI Nifty 50 Index Fund - Direct Plan - Growth",
    fundHouse: "UTI Mutual Fund",
    category: "Index Fund",
    assetClass: "Equity",
    planType: "Direct",
    isDirectCoin: true,
    isPopular: true,
  },
  {
    schemeCode: "120586",
    schemeName: "ICICI Prudential Bluechip Fund - Direct Plan - Growth",
    fundHouse: "ICICI Prudential Mutual Fund",
    category: "Large Cap",
    assetClass: "Equity",
    planType: "Direct",
    isDirectCoin: true,
    isPopular: true,
  },
  {
    schemeCode: "119598",
    schemeName: "SBI Contra Fund - Direct Plan - Growth",
    fundHouse: "SBI Mutual Fund",
    category: "Value & Contra",
    assetClass: "Equity",
    planType: "Direct",
    isDirectCoin: true,
    isPopular: true,
  },
  {
    schemeCode: "127042",
    schemeName: "Motilal Oswal Midcap Fund - Direct Plan - Growth",
    fundHouse: "Motilal Oswal Mutual Fund",
    category: "Mid Cap",
    assetClass: "Equity",
    planType: "Direct",
    isDirectCoin: true,
    isPopular: true,
  },
  {
    schemeCode: "147493",
    schemeName: "Parag Parikh ELSS Tax Saver Fund - Direct Plan - Growth",
    fundHouse: "PPFAS Mutual Fund",
    category: "ELSS (Tax Saver)",
    assetClass: "Equity",
    planType: "Direct",
    isDirectCoin: true,
    isPopular: true,
  },
  {
    schemeCode: "135766",
    schemeName: "Mirae Asset ELSS Tax Saver Fund - Direct Plan - Growth",
    fundHouse: "Mirae Asset Mutual Fund",
    category: "ELSS (Tax Saver)",
    assetClass: "Equity",
    planType: "Direct",
    isDirectCoin: true,
    isPopular: true,
  },
  {
    schemeCode: "120594",
    schemeName: "ICICI Prudential Balanced Advantage Fund - Direct Plan - Growth",
    fundHouse: "ICICI Prudential Mutual Fund",
    category: "Hybrid / Balanced",
    assetClass: "Hybrid",
    planType: "Direct",
    isDirectCoin: true,
    isPopular: true,
  },
  {
    schemeCode: "120536",
    schemeName: "ICICI Prudential Liquid Fund - Direct Plan - Growth",
    fundHouse: "ICICI Prudential Mutual Fund",
    category: "Debt & Liquid",
    assetClass: "Debt",
    planType: "Direct",
    isDirectCoin: true,
    isPopular: true,
  },
  {
    schemeCode: "149539",
    schemeName: "Nippon India Silver ETF Fund of Fund - Direct Plan - Growth",
    fundHouse: "Nippon India Mutual Fund",
    category: "Commodities",
    assetClass: "Commodity",
    planType: "Direct",
    isDirectCoin: true,
    isPopular: true,
  },
];

async function handleGET(req: NextRequest) {
  const requestId = extractRequestId(req);
  const clientIp = getClientIp(req);
  const rl = await rateLimit(`mf_search:${clientIp}`, 60, 60);
  if (!rl.success) {
    return NextResponse.json(
      { success: false, error: "Too many requests. Please slow down.", requestId },
      { status: 429, headers: { "X-Request-Id": requestId } }
    );
  }

  const { searchParams } = new URL(req.url);
  const q = (searchParams.get("q")?.trim() || "").slice(0, 80);

  // Return popular Zerodha Coin funds when query is empty
  if (!q) {
    return NextResponse.json(
      {
        success: true,
        results: POPULAR_COIN_FUNDS,
      },
      { headers: { "X-Request-Id": requestId } }
    );
  }

  const queryLower = q.toLowerCase();

  // 1. Check local popular list
  const localMatches = POPULAR_COIN_FUNDS.filter(
    (fund) =>
      fund.schemeName.toLowerCase().includes(queryLower) ||
      fund.fundHouse.toLowerCase().includes(queryLower) ||
      fund.category.toLowerCase().includes(queryLower) ||
      fund.schemeCode.includes(queryLower)
  );

  try {
    // 2. Fetch live schemes from MFAPI
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3500);

    const res = await fetch(`https://api.mfapi.in/mf/search?q=${encodeURIComponent(q)}`, {
      signal: controller.signal,
      headers: {
        Accept: "application/json",
      },
    });

    clearTimeout(timeout);

    let remoteResults: MutualFundSearchResult[] = [];

    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data)) {
        remoteResults = data.map((item: { schemeCode: number | string; schemeName: string }) => {
          const sName = String(item.schemeName);
          const isDirect = /direct/i.test(sName);
          const { category, assetClass } = inferCategoryAndAsset(sName);
          const fundHouse = inferFundHouse(sName);

          return {
            schemeCode: String(item.schemeCode),
            schemeName: sName,
            fundHouse,
            category,
            assetClass,
            planType: isDirect ? "Direct" : "Regular",
            isDirectCoin: isDirect,
          };
        });
      }
    }

    // Merge: Deduplicate by schemeCode, prioritize Direct plans (Coin platform standard), then Growth
    const seen = new Set<string>();
    const combined: MutualFundSearchResult[] = [];

    for (const fund of [...localMatches, ...remoteResults]) {
      if (!seen.has(fund.schemeCode)) {
        seen.add(fund.schemeCode);
        combined.push(fund);
      }
    }

    // Sort: Direct plans first, then Growth, then closest match
    combined.sort((a, b) => {
      // 1. Direct plans rank higher for Zerodha Coin users
      if (a.isDirectCoin && !b.isDirectCoin) return -1;
      if (!a.isDirectCoin && b.isDirectCoin) return 1;

      // 2. Growth options rank higher than IDCW/Dividend
      const aGrowth = /growth/i.test(a.schemeName);
      const bGrowth = /growth/i.test(b.schemeName);
      if (aGrowth && !bGrowth) return -1;
      if (!aGrowth && bGrowth) return 1;

      return 0;
    });

    return NextResponse.json(
      {
        success: true,
        results: combined.slice(0, 20),
      },
      { headers: { "X-Request-Id": requestId } }
    );
  } catch (err) {
    logger.warn("Live mutual fund search failed, using local match", "MutualFundsSearch", {
      error: err instanceof Error ? err.message : String(err),
    });
    return NextResponse.json(
      {
        success: true,
        results: localMatches,
      },
      { headers: { "X-Request-Id": requestId } }
    );
  }
}

export const GET = createApiRoute({
  auth: "none",
  rateLimit: false,
  handler: async ({ req }) => handleGET(req),
});
