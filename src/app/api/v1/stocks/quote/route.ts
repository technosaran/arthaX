import { NextRequest, NextResponse } from "next/server";
import { apiRateLimited, extractRequestId } from "@/utils/apiResponse";
import { rateLimit } from "@/utils/rateLimit";
import {
  fetchBatchStockQuotes,
  getIndianMarketStatus,
} from "@/lib/backend/marketValuation";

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
