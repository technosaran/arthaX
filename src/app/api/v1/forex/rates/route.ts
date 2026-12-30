import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiSuccess } from "@/utils/apiResponse";
import { fetchBatchForexRates } from "@/lib/backend/marketValuation";
import { DEFAULT_FOREX_PAIRS, normalizeForexPair } from "@/utils/forexCalculations";

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 120, windowSeconds: 60, keyPrefix: "forex_rates_get" },
  handler: async ({ query, req }) => {
    const rawPairs = (query.get("pairs") || "").trim();
    const refresh = query.get("refresh") === "true";

    const pairList: string[] = rawPairs
      ? rawPairs
          .split(",")
          .map((p) => p.trim())
          .filter(Boolean)
          .slice(0, 20)
          .map((p) => {
            try {
              return normalizeForexPair(p).pair;
            } catch {
              return "";
            }
          })
          .filter(Boolean)
      : [...DEFAULT_FOREX_PAIRS];

    const effectivePairs = pairList.length > 0 ? pairList : [...DEFAULT_FOREX_PAIRS];
    const result = await fetchBatchForexRates(effectivePairs, { forceRefresh: refresh });

    return apiSuccess(
      {
        quotes: result.quotes,
        pairs: effectivePairs,
        cachedCount: result.cachedCount,
        fetchedCount: result.fetchedCount,
        anyFallback: result.anyFallback,
      },
      undefined,
      200,
      req
    );
  },
});
