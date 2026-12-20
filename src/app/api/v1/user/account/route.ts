import { z } from "zod";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { apiError, apiSuccess, safeServerErrorMessage } from "@/utils/apiResponse";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { CACHE_KEYS, getUserCacheKey, invalidateCachedData } from "@/utils/redis";
import { revokeUserMcpTokens } from "@/utils/mcpAuth";
import { isMissingRelationError } from "@/utils/supabaseErrors";
import { logger } from "@/utils/logger";

const DeleteAccountSchema = z.object({
  confirmation: z.string().refine((val) => val.trim().toUpperCase() === "DELETE MY ACCOUNT", {
    message: 'Confirmation phrase must be "DELETE MY ACCOUNT".',
  }),
});

/**
 * DELETE /api/v1/user/account
 * Self-service account & data deletion:
 * 1. Atomically purges user financial data, OAuth tokens, and wealth records via fn_wipe_user_data.
 * 2. Removes user profile/settings and remaining default accounts.
 * 3. Revokes MCP tokens and purges cached user state.
 * 4. Deletes the Supabase Auth user record.
 */
export const DELETE = createApiRoute({
  auth: "required",
  rateLimit: { limit: 3, windowSeconds: 3600, failClosed: true, keyPrefix: "account_delete" },
  schema: DeleteAccountSchema,
  handler: async ({ userId, body, req }) => {
    if (!body || body.confirmation.trim().toUpperCase() !== "DELETE MY ACCOUNT") {
      return apiError('Confirmation phrase must be "DELETE MY ACCOUNT".', "VALIDATION_ERROR", 400, undefined, req);
    }
    logger.warn(`[Audit Trail] User ${userId} initiated full account deletion`, "AccountDeleteAPI");

    const { data: rpcData, error: rpcError } = await supabaseAdmin.rpc("fn_wipe_user_data", {
      p_user_id: userId!,
    });
    if (rpcError) {
      logger.error("fn_wipe_user_data failed during account deletion", "AccountDeleteAPI", rpcError, { userId });
      return apiError(
        safeServerErrorMessage(rpcError, "Account data purge failed atomically."),
        "DATABASE_ERROR",
        500,
        undefined,
        req
      );
    }

    const wipeOk = Boolean(rpcData && (rpcData.success === true || rpcData.status === "success"));
    if (!wipeOk) {
      logger.error("fn_wipe_user_data returned unsuccessful result", "AccountDeleteAPI", undefined, {
        userId,
        rpcData,
      });
      return apiError("Account data purge did not confirm completion.", "DATABASE_ERROR", 500, undefined, req);
    }

    // Remove remaining Cash-in-Hand account row and user_settings profile row
    const { error: accErr } = await supabaseAdmin.from("accounts").delete().eq("user_id", userId!);
    if (accErr && !isMissingRelationError(accErr)) {
      logger.warn("Residual accounts cleanup failed during account deletion", "AccountDeleteAPI", {
        userId,
        error: accErr.message,
      });
    }

    const { error: settingsErr } = await supabaseAdmin.from("user_settings").delete().eq("id", userId!);
    if (settingsErr && !isMissingRelationError(settingsErr)) {
      logger.warn("user_settings cleanup failed during account deletion", "AccountDeleteAPI", {
        userId,
        error: settingsErr.message,
      });
    }

    // Revoke personal MCP tokens and purge distributed Redis cache keys
    try {
      await revokeUserMcpTokens(userId!);
    } catch (e: unknown) {
      logger.warn("MCP token revocation failed during account deletion", "AccountDeleteAPI", {
        userId,
        error: e instanceof Error ? e.message : String(e),
      });
    }

    try {
      await Promise.allSettled([
        invalidateUserCaches(userId!, [
          "ACCOUNTS",
          "INCOME",
          "EXPENSES",
          "TRANSFERS",
          "PORTFOLIO",
          "LEDGER",
          "BUDGETS",
          "STOCKS",
          "MUTUAL_FUNDS",
          "BONDS",
          "BULLION",
          "CRYPTO",
          "ANALYTICS",
          "TAX",
          "GOALS",
          "FAMILY_MEMBERS",
        ]),
        invalidateCachedData([
          getUserCacheKey(userId!, CACHE_KEYS.SETTINGS),
          getUserCacheKey(userId!, CACHE_KEYS.FAMILY_MEMBERS),
          getUserCacheKey(userId!, CACHE_KEYS.FAMILY_RESPONSIBILITIES),
          getUserCacheKey(userId!, CACHE_KEYS.GOALS),
          getUserCacheKey(userId!, CACHE_KEYS.ZERODHA),
          getUserCacheKey(userId!, CACHE_KEYS.TELEGRAM),
          getUserCacheKey(userId!, "crypto"),
          getUserCacheKey(userId!, "fno"),
        ]),
      ]);
    } catch (e: unknown) {
      logger.warn("Cache invalidation non-blocking failure during account deletion", "AccountDeleteAPI", {
        userId,
        error: e instanceof Error ? e.message : String(e),
      });
    }

    // Delete Supabase Auth identity
    const authAdmin = (supabaseAdmin as unknown as {
      auth?: { admin?: { deleteUser: (id: string) => Promise<{ error: { message: string } | null }> } };
    }).auth?.admin;

    if (!authAdmin || typeof authAdmin.deleteUser !== "function") {
      return apiError("Auth administration client is unavailable.", "INTERNAL_SERVER_ERROR", 500, undefined, req);
    }

    const { error: deleteUserError } = await authAdmin.deleteUser(userId!);
    if (deleteUserError) {
      logger.error("Failed to delete Supabase Auth user", "AccountDeleteAPI", deleteUserError, { userId });
      return apiError(
        safeServerErrorMessage(deleteUserError, "Failed to delete authentication account."),
        "DATABASE_ERROR",
        500,
        undefined,
        req
      );
    }

    return apiSuccess(
      {
        deleted: true,
        message: "Account, financial records, and stored integration tokens have been permanently deleted.",
      },
      undefined,
      200,
      req
    );
  },
});
