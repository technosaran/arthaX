import { createApiRoute } from "@/lib/backend/routeHandler";
import { NextRequest } from "next/server";
import { getAuthenticatedUser } from "@/utils/auth";
import { apiUnauthorized, apiError, apiSuccess, safeServerErrorMessage } from "@/utils/apiResponse";
import { rateLimit, checkAndSetIdempotency, releaseIdempotency } from "@/utils/rateLimit";
import { apiRateLimitFailure } from "@/lib/backend/rateLimitResponse";
import { verifyMutationCsrfOrigin, validateMutationContentType } from "@/lib/backend/requestSecurity";
import { syncAllZerodhaSections } from "@/utils/zerodha";

// POST: Trigger manual sync of all 3 portfolio sections from Zerodha
async function handlePOST(req: NextRequest) {
  const { user, userId, error: authError } = await getAuthenticatedUser(req);

  if (!user || !userId) {
    return apiUnauthorized(authError || "Unauthorized", req);
  }

  const csrfError = verifyMutationCsrfOrigin(req, userId);
  if (csrfError) {
    return csrfError;
  }

  const { errorResponse: mediaTypeError } = validateMutationContentType(req);
  if (mediaTypeError) {
    return mediaTypeError;
  }

  // Rate limit: 10 syncs per minute
  const rl = await rateLimit(`zerodha_sync:${userId}`, 10, 60, { failClosed: true });
  if (!rl.success) {
    return apiRateLimitFailure(rl, "Sync limit reached. Please wait a minute before syncing again.", req);
  }

  const lockKey = `lock:zerodha_sync:${userId}`;
  const acquired = await checkAndSetIdempotency(lockKey, 90);
  if (!acquired) {
    return apiError(
      "A Zerodha sync is already in progress. Please wait for it to finish.",
      "SYNC_IN_PROGRESS",
      409,
      undefined,
      req
    );
  }

  try {
    const result = await syncAllZerodhaSections(userId);

    if (!result.success) {
      return apiError(
        safeServerErrorMessage(result.error, "Failed to sync Zerodha portfolio"),
        "BAD_REQUEST",
        400,
        undefined,
        req
      );
    }

    return apiSuccess(
      {
        message: "Zerodha portfolio synced successfully across all sections!",
        stocksSynced: result.stocksSynced,
        bondsSynced: result.bondsSynced ?? 0,
        fnoSynced: result.fnoSynced,
        mfSynced: result.mfSynced,
        walletBalance: result.walletBalance ?? 0,
      },
      undefined,
      200,
      req
    );
  } catch (err: unknown) {
    return apiError(
      safeServerErrorMessage(err, "Internal server error during sync"),
      "INTERNAL_SERVER_ERROR",
      500,
      undefined,
      req
    );
  } finally {
    await releaseIdempotency(lockKey).catch(() => {});
  }
}

export const POST = createApiRoute({
  auth: "optional",
  rateLimit: false,
  handler: async ({ req }) => handlePOST(req),
});
