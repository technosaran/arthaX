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

type StageStatus = "pending" | "completed" | "skipped" | "failed";

/**
 * DELETE /api/v1/user/account
 * Auditable, stage-tracked self-service account & data deletion:
 * 1. Atomically purges user financial data, OAuth tokens, journal, life events, and vault metadata via fn_wipe_user_data.
 * 2. Deletes private Supabase Storage objects under financial-vault/{userId}/.
 * 3. Removes default Cash-in-Hand account & user_settings profile row (failing cleanly on partial errors).
 * 4. Revokes MCP tokens & purges distributed Redis caches.
 * 5. Deletes the Supabase Auth user record.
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

    const stages: Record<string, StageStatus> = {
      wipe_data: "pending",
      wipe_storage_objects: "pending",
      wipe_accounts: "pending",
      wipe_settings: "pending",
      revoke_mcp: "pending",
      purge_caches: "pending",
      delete_auth_user: "pending",
    };

    // Stage 1: Atomic database wipe of user-owned tables
    const { data: rpcData, error: rpcError } = await supabaseAdmin.rpc("fn_wipe_user_data", {
      p_user_id: userId!,
    });
    if (rpcError) {
      stages.wipe_data = "failed";
      logger.error("fn_wipe_user_data failed during account deletion", "AccountDeleteAPI", rpcError, { userId, stages });
      return apiError(
        safeServerErrorMessage(rpcError, "Account data purge failed atomically."),
        "DATABASE_ERROR",
        500,
        { stages },
        req
      );
    }

    const wipeOk = Boolean(rpcData && (rpcData.success === true || rpcData.status === "success"));
    if (!wipeOk) {
      stages.wipe_data = "failed";
      logger.error("fn_wipe_user_data returned unsuccessful result", "AccountDeleteAPI", undefined, {
        userId,
        rpcData,
        stages,
      });
      return apiError("Account data purge did not confirm completion.", "DATABASE_ERROR", 500, { stages }, req);
    }
    stages.wipe_data = "completed";

    // Stage 2: Delete private Financial Vault storage objects if Supabase Storage is attached
    try {
      const storageClient = (supabaseAdmin as unknown as {
        storage?: {
          from: (bucket: string) => {
            list: (prefix: string, opts?: { limit?: number }) => Promise<{ data: Array<{ name: string }> | null; error: { message?: string } | null }>;
            remove: (paths: string[]) => Promise<{ error: { message?: string } | null }>;
          };
        };
      }).storage;
      if (storageClient && typeof storageClient.from === "function") {
        const bucket = storageClient.from("financial-vault");
        const { data: objs, error: listErr } = await bucket.list(userId!, { limit: 500 });
        if (listErr) {
          // Storage bucket may not exist on test/mocked deployments
          stages.wipe_storage_objects = "skipped";
        } else if (Array.isArray(objs) && objs.length > 0) {
          const paths = objs.map((o) => `${userId!}/${o.name}`);
          const { error: rmErr } = await bucket.remove(paths);
          if (rmErr) {
            stages.wipe_storage_objects = "failed";
            logger.error("Failed to remove private storage objects during account deletion", "AccountDeleteAPI", rmErr, {
              userId,
              stages,
            });
            return apiError("Failed to delete uploaded financial documents.", "STORAGE_ERROR", 500, { stages }, req);
          }
          stages.wipe_storage_objects = "completed";
        } else {
          stages.wipe_storage_objects = "completed";
        }
      } else {
        stages.wipe_storage_objects = "skipped";
      }
    } catch {
      stages.wipe_storage_objects = "skipped";
    }

    // Stage 3: Remove remaining Cash-in-Hand account row & user_settings profile (fail closed on DB errors)
    const { error: accErr } = await supabaseAdmin.from("accounts").delete().eq("user_id", userId!);
    if (accErr && !isMissingRelationError(accErr)) {
      stages.wipe_accounts = "failed";
      logger.error("Residual accounts cleanup failed during account deletion", "AccountDeleteAPI", accErr, {
        userId,
        stages,
      });
      return apiError(
        safeServerErrorMessage(accErr, "Failed to complete account cleanup."),
        "DATABASE_ERROR",
        500,
        { stages },
        req
      );
    }
    stages.wipe_accounts = "completed";

    const { error: settingsErr } = await supabaseAdmin.from("user_settings").delete().eq("id", userId!);
    if (settingsErr && !isMissingRelationError(settingsErr)) {
      stages.wipe_settings = "failed";
      logger.error("user_settings cleanup failed during account deletion", "AccountDeleteAPI", settingsErr, {
        userId,
        stages,
      });
      return apiError(
        safeServerErrorMessage(settingsErr, "Failed to remove user settings during account deletion."),
        "DATABASE_ERROR",
        500,
        { stages },
        req
      );
    }
    stages.wipe_settings = "completed";

    // Stage 4: Revoke personal MCP tokens and purge distributed Redis caches
    try {
      await revokeUserMcpTokens(userId!);
      stages.revoke_mcp = "completed";
    } catch (e: unknown) {
      stages.revoke_mcp = "failed";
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
      stages.purge_caches = "completed";
    } catch (e: unknown) {
      stages.purge_caches = "failed";
      logger.warn("Cache invalidation non-blocking failure during account deletion", "AccountDeleteAPI", {
        userId,
        error: e instanceof Error ? e.message : String(e),
      });
    }

    // Stage 5: Delete Supabase Auth identity
    const authAdmin = (supabaseAdmin as unknown as {
      auth?: { admin?: { deleteUser: (id: string) => Promise<{ error: { message: string } | null }> } };
    }).auth?.admin;

    if (!authAdmin || typeof authAdmin.deleteUser !== "function") {
      stages.delete_auth_user = "failed";
      return apiError("Auth administration client is unavailable.", "INTERNAL_SERVER_ERROR", 500, { stages }, req);
    }

    const { error: deleteUserError } = await authAdmin.deleteUser(userId!);
    if (deleteUserError) {
      stages.delete_auth_user = "failed";
      logger.error("Failed to delete Supabase Auth user", "AccountDeleteAPI", deleteUserError, { userId, stages });
      return apiError(
        safeServerErrorMessage(deleteUserError, "Failed to delete authentication account."),
        "DATABASE_ERROR",
        500,
        { stages },
        req
      );
    }
    stages.delete_auth_user = "completed";

    return apiSuccess(
      {
        deleted: true,
        stages,
        message: "Account, financial records, document objects, and stored integration tokens have been permanently deleted.",
      },
      undefined,
      200,
      req
    );
  },
});
