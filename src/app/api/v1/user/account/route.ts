import { z } from "zod";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { apiError, apiSuccess, safeServerErrorMessage } from "@/utils/apiResponse";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { CACHE_KEYS, getUserCacheKey, invalidateCachedData, redis } from "@/utils/redis";
import { revokeUserMcpTokens } from "@/utils/mcpAuth";
import { isMissingRelationError } from "@/utils/supabaseErrors";
import { logger } from "@/utils/logger";

const DeleteAccountSchema = z.object({
  confirmation: z.string().refine((val) => val.trim().toUpperCase() === "DELETE MY ACCOUNT", {
    message: 'Confirmation phrase must be "DELETE MY ACCOUNT".',
  }),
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

const VAULT_BUCKET = "financial-vault";

function getDeletionCheckpointKey(userId: string): string {
  return `arthax:account_delete_checkpoint:${userId}`;
}

async function saveDeletionCheckpoint(cp: AccountDeletionCheckpoint): Promise<void> {
  if (!redis || typeof redis.set !== "function") return;
  try {
    cp.updatedAt = new Date().toISOString();
    await redis.set(getDeletionCheckpointKey(cp.userId), cp, { ex: 86400 });
  } catch {
    // Non-fatal if distributed checkpoint store fails; caller still receives full stage payload
  }
}

async function loadDeletionCheckpoint(userId: string): Promise<AccountDeletionCheckpoint | null> {
  if (!redis || typeof redis.get !== "function") return null;
  try {
    const raw = await redis.get<AccountDeletionCheckpoint>(getDeletionCheckpointKey(userId));
    return raw && typeof raw === "object" && raw.stages ? raw : null;
  } catch {
    return null;
  }
}

async function clearDeletionCheckpoint(userId: string): Promise<void> {
  if (!redis || typeof redis.del !== "function") return;
  try {
    await redis.del(getDeletionCheckpointKey(userId));
  } catch {
    // Best-effort cleanup after deletion succeeds
  }
}

interface StorageObjectEntry {
  id?: string | null;
  name: string;
}

interface StorageBucketHandle {
  list: (
    prefix: string,
    opts?: { limit?: number; offset?: number }
  ) => Promise<{ data: StorageObjectEntry[] | null; error: { message?: string; statusCode?: string | number } | null }>;
  remove: (paths: string[]) => Promise<{ error: { message?: string } | null }>;
}

function isBucketNotFoundError(err: { message?: string; statusCode?: string | number } | null | undefined): boolean {
  if (!err) return false;
  const msg = String(err.message || "").toLowerCase();
  return String(err.statusCode || "") === "404" || msg.includes("bucket not found") || msg.includes("does not exist");
}

async function removeAllUserStorageObjects(
  bucket: StorageBucketHandle,
  prefix: string
): Promise<{ status: "completed" | "skipped" | "failed"; removedCount: number; errorMessage?: string }> {
  const pathsToDelete: string[] = [];
  const foldersToScan: string[] = [prefix];
  const visitedFolders = new Set<string>();
  const PAGE_LIMIT = 100;

  while (foldersToScan.length > 0) {
    const currentFolder = foldersToScan.shift()!;
    if (visitedFolders.has(currentFolder)) continue;
    visitedFolders.add(currentFolder);

    let offset = 0;
    while (true) {
      const { data: items, error: listErr } = await bucket.list(currentFolder, {
        limit: PAGE_LIMIT,
        offset,
      });
      if (listErr) {
        if (isBucketNotFoundError(listErr)) {
          return { status: "skipped", removedCount: 0 };
        }
        return {
          status: "failed",
          removedCount: 0,
          errorMessage: listErr.message || "Storage listing failed during account deletion.",
        };
      }

      if (!Array.isArray(items) || items.length === 0) break;

      for (const item of items) {
        if (!item?.name) continue;
        const fullPath = `${currentFolder}/${item.name}`;
        // Supabase Storage returns virtual directory entries with id === null
        if (item.id === null) {
          foldersToScan.push(fullPath);
        } else {
          pathsToDelete.push(fullPath);
        }
      }

      if (items.length < PAGE_LIMIT) break;
      offset += PAGE_LIMIT;
    }
  }

  let removedCount = 0;
  for (let i = 0; i < pathsToDelete.length; i += 100) {
    const batch = pathsToDelete.slice(i, i + 100);
    const { error: rmErr } = await bucket.remove(batch);
    if (rmErr) {
      return {
        status: "failed",
        removedCount,
        errorMessage: rmErr.message || "Failed to remove uploaded documents from private storage.",
      };
    }
    removedCount += batch.length;
  }

  return { status: "completed", removedCount };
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
  schema: DeleteAccountSchema,
  handler: async ({ userId, body, req }) => {
    if (!body || body.confirmation.trim().toUpperCase() !== "DELETE MY ACCOUNT") {
      return apiError('Confirmation phrase must be "DELETE MY ACCOUNT".', "VALIDATION_ERROR", 400, undefined, req);
    }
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
    checkpoint.stages.wipe_settings = "completed";
    await saveDeletionCheckpoint(checkpoint);

    // Stage 4: Verify MCP token revocation BEFORE removing Auth identity
    try {
      await revokeUserMcpTokens(userId!);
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
      await invalidateUserCaches(userId!, [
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
      ]);
      await invalidateCachedData([
        getUserCacheKey(userId!, CACHE_KEYS.SETTINGS),
        getUserCacheKey(userId!, CACHE_KEYS.FAMILY_MEMBERS),
        getUserCacheKey(userId!, CACHE_KEYS.FAMILY_RESPONSIBILITIES),
        getUserCacheKey(userId!, CACHE_KEYS.GOALS),
        getUserCacheKey(userId!, CACHE_KEYS.ZERODHA),
        getUserCacheKey(userId!, CACHE_KEYS.TELEGRAM),
        getUserCacheKey(userId!, "crypto"),
        getUserCacheKey(userId!, "fno"),
      ]);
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

    return apiSuccess(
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
  },
});
