import { createApiRoute } from "@/lib/backend/routeHandler";
import { NextRequest, NextResponse } from "next/server";
import { extractRequestId } from "@/utils/apiResponse";
import { getAuthenticatedUser } from "@/utils/auth";
import { getClientIp } from "@/lib/backend/requestIp";
import { rateLimit } from "@/utils/rateLimit";
import { fetchLiveBullionRates } from "@/lib/backend/marketValuation";

async function handleGET(req: NextRequest) {
  const requestId = extractRequestId(req);
  const clientIp = getClientIp(req);
  const rl = await rateLimit(`bullion_rates:${clientIp}`, 120, 60);
  if (!rl.success) {
    return NextResponse.json(
      { success: false, error: { code: "RATE_LIMIT_EXCEEDED", message: "Too many requests" } },
      { status: 429, headers: { "X-Request-Id": requestId } }
    );
  }

  const { searchParams } = new URL(req.url);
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

  const result = await fetchLiveBullionRates({
    forceRefresh,
    allowEmergencyFallback: true,
  });

  const headers: Record<string, string> = { "X-Request-Id": requestId };
  if (result.source === "live") {
    headers["Cache-Control"] = "public, s-maxage=60, stale-while-revalidate=30";
  }

  return NextResponse.json(
    {
      success: true,
      rates: result.rates,
      cached: result.cached,
      source: result.source,
      fxAvailable: Boolean(result.rates?.usdinr && result.rates.usdinr > 0 && result.source !== "default_fallback"),
    },
    { headers }
  );
}

export const GET = createApiRoute({
  auth: "optional",
  rateLimit: false,
  handler: async ({ req }) => handleGET(req),
});
