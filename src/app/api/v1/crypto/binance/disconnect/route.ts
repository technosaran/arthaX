import { createApiRoute } from "@/lib/backend/routeHandler";
import { NextRequest } from "next/server";
import { getAuthenticatedUser } from "@/utils/auth";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { apiUnauthorized, apiError, apiSuccess } from "@/utils/apiResponse";
import { rateLimit } from "@/utils/rateLimit";
import { apiRateLimitFailure } from "@/lib/backend/rateLimitResponse";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { verifyMutationCsrfOrigin, validateMutationContentType } from "@/lib/backend/requestSecurity";
import { logger } from "@/utils/logger";

async function handlePOST(req: NextRequest) {
  return handleDisconnect(req);
}

async function handleDELETE(req: NextRequest) {
  return handleDisconnect(req);
}

async function handleDisconnect(req: NextRequest) {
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

  const rl = await rateLimit(`crypto:binance:disconnect:${userId}`, 15, 60, { failClosed: true });
  if (!rl.success) {
    return apiRateLimitFailure(rl, "Rate limit exceeded. Please try again shortly.", req);
  }

  try {
    const { error } = await supabaseAdmin
      .from("binance_integrations")
      .delete()
      .eq("user_id", userId);

    if (error) {
      logger.error("Failed to disconnect Binance integration", "BinanceDisconnect", error);
      return apiError("Failed to disconnect Binance integration", "DATABASE_ERROR", 500, undefined, req);
    }

    await invalidateUserCaches(userId, ["CRYPTO", "ANALYTICS"]);

    return apiSuccess({ disconnected: true, message: "Binance integration disconnected successfully" }, undefined, 200, req);
  } catch (err) {
    logger.error("Exception disconnecting Binance integration", "BinanceDisconnect", err);
    return apiError(
      "Error disconnecting Binance",
      "SERVER_ERROR",
      500,
      undefined,
      req
    );
  }
}

export const POST = createApiRoute({
  auth: "optional",
  rateLimit: false,
  handler: async ({ req }) => handlePOST(req),
});

export const DELETE = createApiRoute({
  auth: "optional",
  rateLimit: false,
  handler: async ({ req }) => handleDELETE(req),
});
