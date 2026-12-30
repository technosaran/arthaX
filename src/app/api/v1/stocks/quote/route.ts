import { createApiRoute } from "@/lib/backend/routeHandler";
import { NextRequest, NextResponse } from "next/server";
import { apiRateLimited, extractRequestId } from "@/utils/apiResponse";
import { getAuthenticatedUser } from "@/utils/auth";
import { getClientIp } from "@/lib/backend/requestIp";
import { rateLimit } from "@/utils/rateLimit";
import {
  fetchBatchStockQuotes,
  getIndianMarketStatus,
} from "@/lib/backend/marketValuation";

async function handleGET(req: NextRequest) {
  const requestId = extractRequestId(req);
  const clientIp = getClientIp(req);
  const rl = await rateLimit(`stocks_quote:${clientIp}`, 120, 60);
  if (!rl.success) {
    return apiRateLimited("Too many stock quote requests. Please wait a moment.", req);
  }

  const { searchParams } = new URL(req.url);
  const symbolsParam = searchParams.get("symbols") || "";
  const wantsRefresh = searchParams.get("refresh") === "true";
  let forceRefresh = false;
  if (wantsRefresh) {
    try {
      const auth = await getAuthenticatedUser(req);
      forceRefresh = Boolean(auth?.userId);
    } catch {
      forceRefresh = false;
    }
  }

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

  const rawPairs = symbolsParam.split(",").map((s) => s.trim()).filter(Boolean).slice(0, 50);
  const items = rawPairs.map((item) => {
    const [sym, ex] = item.split(":");
    return { symbol: sym, exchange: ex };
  });

  const { quotes, cachedCount, fetchedCount } = await fetchBatchStockQuotes(items, {
    forceRefresh,
  });

  return NextResponse.json(
    {
      success: true,
      quotes,
      marketStatus: getIndianMarketStatus(),
      cachedCount,
      fetchedCount,
    },
    {
      headers: {
        "Cache-Control": "public, max-age=15, s-maxage=30",
        "X-Request-Id": requestId,
      },
    }
  );
}

export const GET = createApiRoute({
  auth: "optional",
  rateLimit: false,
  handler: async ({ req }) => handleGET(req),
});
