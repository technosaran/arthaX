import { NextRequest } from "next/server";
import { apiError, apiRateLimited } from "@/utils/apiResponse";
import type { RateLimitResult } from "@/utils/rateLimit";

/**
 * Maps a failed `rateLimit()` result to an HTTP response:
 * - `503 SERVICE_UNAVAILABLE` when a fail-closed distributed limiter blocked the request
 * - `429 RATE_LIMITED` when the caller exceeded their quota
 */
export function apiRateLimitFailure(
  rl: Pick<RateLimitResult, "backend">,
  rateLimitedMessage: string = "Rate limit exceeded. Please try again shortly.",
  req?: NextRequest
) {
  if (rl.backend === "fail_closed") {
    return apiError(
      "Distributed rate limiting is temporarily unavailable. Please try again shortly.",
      "SERVICE_UNAVAILABLE",
      503,
      undefined,
      req
    );
  }
  return apiRateLimited(rateLimitedMessage, req);
}
