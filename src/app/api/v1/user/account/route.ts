import { z } from "zod";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { apiError, apiSuccess, safeServerErrorMessage } from "@/utils/apiResponse";
import { isProductionOrPreviewEnv } from "@/utils/crypto";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { getSafeRedisStrictBridge } from "@/lib/backend/redisStrictBridge";
import { CACHE_KEYS, getUserCacheKey } from "@/utils/redis";
import { revokeUserMcpTokens } from "@/utils/mcpAuth";
import { isMissingRelationError, isMissingRpcError } from "@/utils/supabaseErrors";
import { logger } from "@/utils/logger";
import {
  MAX_RECENT_AUTH_SECONDS,
  clearStepUpCookie,
  evaluateStepUpStatus,
  recordSecurityEvent,
  verifyPasswordCredential,
} from "@/lib/backend/stepUpAuth";
import {
  VAULT_BUCKET,
  bestEffortRevokeExternalIntegrations,
  removeAllUserStorageObjects,
  type StorageBucketHandle,
} from "@/lib/backend/storageCleanup";

const DeleteAccountSchema = z.object({
  confirmation: z.string().refine((val) => val.trim().toUpperCase() === "DELETE MY ACCOUNT", {
    message: 'Confirmation phrase must be "DELETE MY ACCOUNT".',
  }),
  password: z.string().min(1).max(256).optional(),
});

type StageStatus = "pending" | "completed" | "skipped" | "failed" | "retryable";

interface AccountDeletionCheckpoint {
  userId: string;
  startedAt: string;
  updatedAt: string;
  stages: Record<string, StageStatus>;
  failedStage: string | null;
  retryable: boolean;
}

function getDeletionCheckpointKey(userId: string): string {
  return `arthax:account_delete_checkpoint:${userId}`;
}

async function saveDeletionCheckpoint(cp: AccountDeletionCheckpoint): Promise<void> {
  const client = getSafeRedisStrictBridge().redisClient as {
    set?: (k: string, v: unknown, opts?: { ex?: number }) => Promise<unknown>;
  } | null;
  if (!client || typeof client.set !== "function") return;
  try {
    cp.updatedAt = new Date().toISOString();
    await client.set(getDeletionCheckpointKey(cp.userId), cp, { ex: 86400 });
  } catch (err) {
    logger.warn("Failed to persist Redis account deletion checkpoint", "AccountDeleteAPI", {
      userId: cp.userId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function loadDeletionCheckpoint(userId: string): Promise<AccountDeletionCheckpoint | null> {
  const client = getSafeRedisStrictBridge().redisClient as {
    get?: <T>(k: string) => Promise<T | null>;
  } | null;
  if (!client || typeof client.get !== "function") return null;
  try {
    const raw = await client.get<AccountDeletionCheckpoint>(getDeletionCheckpointKey(userId));
    return raw && typeof raw === "object" && raw.stages ? raw : null;
  } catch (err) {
    logger.warn("Failed to load Redis account deletion checkpoint", "AccountDeleteAPI", {
      userId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

async function clearDeletionCheckpoint(userId: string): Promise<void> {
  const client = getSafeRedisStrictBridge().redisClient as {
    del?: (...k: string[]) => Promise<unknown>;
  } | null;
  if (!client || typeof client.del !== "function") return;
  try {
    await client.del(getDeletionCheckpointKey(userId));
  } catch {
    // Best-effort cleanup after deletion succeeds
  }
}

/**
 * DELETE /api/v1/user/account
 * Durable, stage-tracked, retry-safe self-service account & data deletion:
 * - Persists stage progress across retries (`arthax:account_delete_checkpoint:{userId}`).
 * - Recursively paginates & purges private storage objects (never silently skipping real errors).
 * - Verifies MCP token revocation & distributed Redis cache invalidation BEFORE deleting Auth identity.
 * - Fails closed on any required cleanup stage error without leaving an orphaned Auth state marked deleted.
 */
export const DELETE = createApiRoute({
  auth: "required",
  rateLimit: { limit: 5, windowSeconds: 3600, failClosed: true, keyPrefix: "account_delete" },
  maxBodySize: 16 * 1024,
  schema: DeleteAccountSchema,
  handler: async ({ user, userId, authTime, sessionId, aal, body, req }) => {
    if (!body || body.confirmation.trim().toUpperCase() !== "DELETE MY ACCOUNT") {
      return apiError('Confirmation phrase must be "DELETE MY ACCOUNT".', "VALIDATION_ERROR", 400, undefined, req);
    }
    const stepUpStatus = await evaluateStepUpStatus(req, { user, userId, authTime, sessionId, aal });
    if (!stepUpStatus.verified) {
      if (!body.password) {
        return apiError(
          "Recent authentication required (within 15 minutes) or valid password confirmation is required to delete your account.",
          "STEP_UP_AUTH_REQUIRED",
          403,
          { stepUpRequired: true, maxAgeSeconds: MAX_RECENT_AUTH_SECONDS },
          req
        );
      }
      const passwordOk = await verifyPasswordCredential(user?.email, body.password);
      if (!passwordOk) {
        await recordSecurityEvent({
          userId: userId!,
          eventType: "ACCOUNT_DELETE_STEP_UP_FAILED",
          severity: "HIGH",
          req,
        });
        return apiError(
          "Invalid password confirmation for account deletion.",
          "INVALID_STEP_UP_PASSWORD",
          403,
          undefined,
          req
        );
      }
    }
    await recordSecurityEvent({
      userId: userId!,
      eventType: "ACCOUNT_DELETION_INITIATED",
      severity: "CRITICAL",
      req,
      metadata: { via: stepUpStatus.verified ? stepUpStatus.via : "password" },
    });
    logger.warn(`[Audit Trail] User ${userId} initiated full account deletion`, "AccountDeleteAPI");

    const priorCheckpoint = await loadDeletionCheckpoint(userId!);
    const checkpoint: AccountDeletionCheckpoint = {
      userId: userId!,
      startedAt: priorCheckpoint?.startedAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      stages: {
        wipe_data: priorCheckpoint?.stages?.wipe_data === "completed" ? "completed" : "pending",
        wipe_storage_objects:
          priorCheckpoint?.stages?.wipe_storage_objects === "completed" ? "completed" : "pending",
        wipe_accounts: priorCheckpoint?.stages?.wipe_accounts === "completed" ? "completed" : "pending",
        wipe_settings: priorCheckpoint?.stages?.wipe_settings === "completed" ? "completed" : "pending",
        revoke_mcp: "pending",
        purge_caches: "pending",
        delete_auth_user: "pending",
      },
      failedStage: null,
      retryable: true,
    };

    const failStage = async (
      stage: string,
      message: string,
      code: string,
      rawErr?: unknown
    ) => {
      checkpoint.stages[stage] = "failed";
      checkpoint.failedStage = stage;
      checkpoint.retryable = true;
      await saveDeletionCheckpoint(checkpoint);
      logger.error(`Account deletion failed at stage ${stage}`, "AccountDeleteAPI", rawErr, {
        userId,
        stages: checkpoint.stages,
      });
      return apiError(
        message,
        code,
        500,
        { stages: checkpoint.stages, failedStage: stage, retryable: true },
        req
      );
    };

    // Best-effort revoke external Google OAuth grants BEFORE removing integration tokens in DB
    await bestEffortRevokeExternalIntegrations(userId!);

    // Stage 1: Atomic database wipe of user-owned tables (idempotent on retry)
    const { data: rpcData, error: rpcError } = await supabaseAdmin.rpc("fn_wipe_user_data", {
      p_user_id: userId!,
    });
    if (rpcError) {
      return failStage(
        "wipe_data",
        safeServerErrorMessage(rpcError, "Account data purge failed atomically."),
        "DATABASE_ERROR",
        rpcError
      );
    }
    const wipeOk = Boolean(rpcData && (rpcData.success === true || rpcData.status === "success"));
    if (!wipeOk) {
      return failStage("wipe_data", "Account data purge did not confirm completion.", "DATABASE_ERROR", rpcData);
    }
    checkpoint.stages.wipe_data = "completed";
    await saveDeletionCheckpoint(checkpoint);

    // Stage 2: Recursive paginated purge of private Financial Vault storage objects
    const storageClient = (supabaseAdmin as unknown as {
      storage?: { from: (bucket: string) => StorageBucketHandle };
    }).storage;

    if (storageClient && typeof storageClient.from === "function") {
      try {
        const storageRes = await removeAllUserStorageObjects(storageClient.from(VAULT_BUCKET), userId!);
        if (storageRes.status === "failed") {
          return failStage(
            "wipe_storage_objects",
            storageRes.errorMessage || "Failed to purge uploaded documents from private storage.",
            "STORAGE_ERROR"
          );
        }
        checkpoint.stages.wipe_storage_objects = storageRes.status;
      } catch (storageEx: unknown) {
        return failStage(
          "wipe_storage_objects",
          "Private storage cleanup threw an unexpected error.",
          "STORAGE_ERROR",
          storageEx
        );
      }
    } else {
      checkpoint.stages.wipe_storage_objects = "skipped";
    }
    await saveDeletionCheckpoint(checkpoint);

    // Stage 3: Remove remaining Cash-in-Hand account row & user_settings profile (idempotent on retry)
    const { error: accErr } = await supabaseAdmin.from("accounts").delete().eq("user_id", userId!);
    if (accErr && !isMissingRelationError(accErr)) {
      return failStage(
        "wipe_accounts",
        safeServerErrorMessage(accErr, "Failed to remove user accounts during deletion."),
        "DATABASE_ERROR",
        accErr
      );
    }
    checkpoint.stages.wipe_accounts = "completed";

    const { error: settingsErr } = await supabaseAdmin.from("user_settings").delete().eq("id", userId!);
    if (settingsErr && !isMissingRelationError(settingsErr)) {
      return failStage(
        "wipe_settings",
        safeServerErrorMessage(settingsErr, "Failed to remove user settings during account deletion."),
        "DATABASE_ERROR",
        settingsErr
      );
    }
    if (typeof (supabaseAdmin as { rpc?: unknown }).rpc === "function") {
      try {
        const revRes = (await supabaseAdmin.rpc("fn_purge_user_revisions_for_account_deletion", {
          p_user_id: userId!,
        })) as { error?: { code?: string | null; message?: string | null } | null } | undefined;
        const revErr = revRes?.error;
        if (revErr && !isMissingRpcError(revErr) && !isMissingRelationError(revErr)) {
          return failStage(
            "wipe_settings",
            safeServerErrorMessage(revErr, "Failed to purge immutable revision history during account deletion."),
            "DATABASE_ERROR",
            revErr
          );
        }
      } catch (revEx: unknown) {
        const errLike = revEx as { code?: string | null; message?: string | null } | null;
        if (!isMissingRpcError(errLike) && !isMissingRelationError(errLike)) {
          return failStage(
            "wipe_settings",
            safeServerErrorMessage(revEx, "Failed to purge immutable revision history during account deletion."),
            "DATABASE_ERROR",
            revEx
          );
        }
      }
    }
    checkpoint.stages.wipe_settings = "completed";
    await saveDeletionCheckpoint(checkpoint);

    // Stage 4: Verify MCP token revocation BEFORE removing Auth identity
    const redisBridge = getSafeRedisStrictBridge();
    const activeRedis = redisBridge.redisClient as {
      del?: (...keys: string[]) => Promise<unknown>;
      get?: <T>(key: string) => Promise<T | null>;
      set?: (key: string, val: unknown, opts?: { ex?: number }) => Promise<unknown>;
    } | null;
    const strictRedis = Boolean(redisBridge.configured || activeRedis || isProductionOrPreviewEnv());
    try {
      await revokeUserMcpTokens(userId!, { strict: strictRedis });
      checkpoint.stages.revoke_mcp = "completed";
    } catch (mcpErr: unknown) {
      return failStage(
        "revoke_mcp",
        "Failed to verify MCP token revocation before account deletion.",
        "CACHE_ERROR",
        mcpErr
      );
    }

    // Stage 5: Verify distributed Redis cache invalidation BEFORE removing Auth identity
    try {
      await invalidateUserCaches(
        userId!,
        [
          "ACCOUNTS",
          "LOANS",
          "FIXED_DEPOSITS",
          "SEARCH",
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
        ],
        { strict: strictRedis }
      );
      const staticCacheKeys = [
        getUserCacheKey(userId!, CACHE_KEYS.SETTINGS),
        getUserCacheKey(userId!, CACHE_KEYS.FAMILY_MEMBERS),
        getUserCacheKey(userId!, CACHE_KEYS.FAMILY_RESPONSIBILITIES),
        getUserCacheKey(userId!, CACHE_KEYS.GOALS),
        getUserCacheKey(userId!, CACHE_KEYS.ZERODHA),
        getUserCacheKey(userId!, CACHE_KEYS.TELEGRAM),
        getUserCacheKey(userId!, "crypto"),
        getUserCacheKey(userId!, "fno"),
        `arthax:email_alert_prefs:v1:${userId!}`,
        `arthax:account_cc_meta:v1:${userId!}`,
      ];
      if (strictRedis && redisBridge.delCachedDataStrict) {
        await redisBridge.delCachedDataStrict(staticCacheKeys);
      } else if (redisBridge.invalidateCachedData) {
        await redisBridge.invalidateCachedData(staticCacheKeys);
      }
      if (activeRedis && typeof activeRedis.del === "function") {
        await Promise.all([
          activeRedis.del(`arthax:email_alert_prefs:v1:${userId!}`),
          activeRedis.del(`arthax:account_cc_meta:v1:${userId!}`),
        ]);
        if (typeof activeRedis.get === "function" && typeof activeRedis.set === "function") {
          const usersList = await activeRedis.get<string[]>("arthax:email_alert_users:v1");
          if (Array.isArray(usersList) && usersList.includes(userId!)) {
            await activeRedis.set(
              "arthax:email_alert_users:v1",
              usersList.filter((id) => id !== userId!),
              { ex: 86400 * 365 }
            );
          }
        }
      }
      checkpoint.stages.purge_caches = "completed";
    } catch (cacheErr: unknown) {
      return failStage(
        "purge_caches",
        "Failed to verify cache purge before account deletion.",
        "CACHE_ERROR",
        cacheErr
      );
    }
    await saveDeletionCheckpoint(checkpoint);

    // Stage 6: Delete Supabase Auth identity only after all data, storage, MCP, & cache stages succeeded
    const authAdmin = (supabaseAdmin as unknown as {
      auth?: { admin?: { deleteUser: (id: string) => Promise<{ error: { message: string } | null }> } };
    }).auth?.admin;

    if (!authAdmin || typeof authAdmin.deleteUser !== "function") {
      return failStage("delete_auth_user", "Auth administration client is unavailable.", "INTERNAL_SERVER_ERROR");
    }

    const { error: deleteUserError } = await authAdmin.deleteUser(userId!);
    if (deleteUserError) {
      return failStage(
        "delete_auth_user",
        safeServerErrorMessage(deleteUserError, "Failed to delete authentication account."),
        "DATABASE_ERROR",
        deleteUserError
      );
    }
    checkpoint.stages.delete_auth_user = "completed";
    await clearDeletionCheckpoint(userId!);

    const response = apiSuccess(
      {
        deleted: true,
        resumedFromCheckpoint: Boolean(priorCheckpoint),
        stages: checkpoint.stages,
        message: "Account, financial records, private storage documents, and integration tokens have been permanently deleted.",
      },
      undefined,
      200,
      req
    );
    return clearStepUpCookie(response);
  },
});
