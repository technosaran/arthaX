import { decryptSensitiveData, isProductionOrPreviewEnv } from "@/utils/crypto";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { getSafeRedisStrictBridge } from "@/lib/backend/redisStrictBridge";
import { CACHE_KEYS, getUserCacheKey } from "@/utils/redis";
import { revokeUserMcpTokens } from "@/utils/mcpAuth";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { logger } from "@/utils/logger";

export const VAULT_BUCKET = "financial-vault";

export interface StorageObjectEntry {
  id?: string | null;
  name: string;
}

export interface StorageBucketHandle {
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

/**
 * Recursively paginates subfolders & objects for a user prefix in Supabase Storage.
 * Only skips when storage client is absent or bucket is genuinely missing (404).
 */
export async function removeAllUserStorageObjects(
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
          errorMessage: listErr.message || "Storage listing failed during user data purge.",
        };
      }

      if (!Array.isArray(items) || items.length === 0) break;

      for (const item of items) {
        if (!item?.name) continue;
        const fullPath = `${currentFolder}/${item.name}`;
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

export async function purgeUserVaultBucket(userId: string): Promise<{
  status: "completed" | "skipped" | "failed";
  removedCount: number;
  errorMessage?: string;
}> {
  const storageClient = (supabaseAdmin as unknown as {
    storage?: { from?: (bucket: string) => StorageBucketHandle };
  }).storage;
  const vaultBucket = storageClient?.from?.(VAULT_BUCKET);
  if (!vaultBucket || typeof vaultBucket.list !== "function") {
    return { status: "skipped", removedCount: 0 };
  }
  return removeAllUserStorageObjects(vaultBucket, userId);
}

/**
 * Independently verifies that zero objects remain under a user's private storage prefix.
 */
export async function verifyUserVaultBucketEmpty(userId: string): Promise<{
  verified: boolean;
  status: "completed" | "skipped" | "failed";
  remainingCount: number;
  errorMessage?: string;
}> {
  const storageClient = (supabaseAdmin as unknown as {
    storage?: { from?: (bucket: string) => StorageBucketHandle };
  }).storage;
  const vaultBucket = storageClient?.from?.(VAULT_BUCKET);
  if (!vaultBucket || typeof vaultBucket.list !== "function") {
    return { verified: true, status: "skipped", remainingCount: 0 };
  }
  const foldersToScan: string[] = [userId];
  const visited = new Set<string>();
  let remainingCount = 0;
  while (foldersToScan.length > 0) {
    const folder = foldersToScan.shift()!;
    if (visited.has(folder)) continue;
    visited.add(folder);
    const { data: items, error } = await vaultBucket.list(folder, { limit: 100, offset: 0 });
    if (error) {
      if (isBucketNotFoundError(error)) {
        return { verified: true, status: "skipped", remainingCount: 0 };
      }
      return {
        verified: false,
        status: "failed",
        remainingCount: 0,
        errorMessage: error.message || "Storage verification listing failed.",
      };
    }
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      if (!item?.name) continue;
      if (item.id === null) {
        foldersToScan.push(`${folder}/${item.name}`);
      } else {
        remainingCount += 1;
      }
    }
  }
  return {
    verified: remainingCount === 0,
    status: remainingCount === 0 ? "completed" : "failed",
    remainingCount,
    errorMessage: remainingCount > 0 ? `${remainingCount} private storage object(s) remained after purge.` : undefined,
  };
}

/**
 * Best-effort revocation of stored Google OAuth refresh/access tokens before deleting DB integration rows.
 */
export async function bestEffortRevokeExternalIntegrations(userId: string): Promise<{ gmailRevoked: number }> {
  let gmailRevoked = 0;
  if (typeof supabaseAdmin?.from !== "function") return { gmailRevoked };
  try {
    const { data: gmailRows } = await supabaseAdmin
      .from("gmail_integrations")
      .select("refresh_token_encrypted, access_token_encrypted")
      .eq("user_id", userId);

    for (const row of gmailRows || []) {
      const tokenToRevoke =
        decryptSensitiveData(row.refresh_token_encrypted || "", "gmail-tokens") ||
        decryptSensitiveData(row.access_token_encrypted || "", "gmail-tokens");
      if (!tokenToRevoke) continue;
      try {
        const res = await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(tokenToRevoke)}`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          signal: AbortSignal.timeout(4000),
        });
        if (res.ok) gmailRevoked += 1;
      } catch (err) {
        logger.warn("Best-effort Google OAuth token revocation failed", "ErasureCleanup", {
          userId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  } catch {
    // Non-fatal if gmail_integrations table is missing or inaccessible
  }
  return { gmailRevoked };
}

/**
 * Purges ALL distributed user caches, alert subscriptions, credit card metadata, and MCP tokens.
 * Throws if Redis is active and fails a required delete/write (never silently marking failed ops completed).
 */
export async function verifyAndPurgeUserCaches(userId: string): Promise<{
  mcpRevoked: "completed" | "skipped";
  cachePurged: "completed" | "skipped";
}> {
  const bridge = getSafeRedisStrictBridge();
  const activeRedis = bridge.redisClient as {
    del?: (...keys: string[]) => Promise<unknown>;
    get?: <T>(key: string) => Promise<T | null>;
    set?: (key: string, val: unknown, opts?: { ex?: number }) => Promise<unknown>;
  } | null;
  const strictRedis = Boolean(bridge.configured || activeRedis || isProductionOrPreviewEnv());

  await revokeUserMcpTokens(userId, { strict: strictRedis });

  const staticKeys = [
    getUserCacheKey(userId, CACHE_KEYS.SETTINGS),
    getUserCacheKey(userId, CACHE_KEYS.FAMILY_MEMBERS),
    getUserCacheKey(userId, CACHE_KEYS.FAMILY_RESPONSIBILITIES),
    getUserCacheKey(userId, CACHE_KEYS.GOALS),
    getUserCacheKey(userId, CACHE_KEYS.ZERODHA),
    getUserCacheKey(userId, CACHE_KEYS.TELEGRAM),
    getUserCacheKey(userId, "crypto"),
    getUserCacheKey(userId, "fno"),
    `arthax:email_alert_prefs:v1:${userId}`,
    `arthax:account_cc_meta:v1:${userId}`,
  ];

  await invalidateUserCaches(
    userId,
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

  if (strictRedis && bridge.delCachedDataStrict) {
    await bridge.delCachedDataStrict(staticKeys);
  } else if (bridge.invalidateCachedData) {
    await bridge.invalidateCachedData(staticKeys);
  }

  // Verify Redis writes directly if Redis client is active
  if (activeRedis && typeof activeRedis.del === "function") {
    await Promise.all(
      [`arthax:email_alert_prefs:v1:${userId}`, `arthax:account_cc_meta:v1:${userId}`].map((k) => activeRedis.del!(k))
    );
    if (typeof activeRedis.get === "function" && typeof activeRedis.set === "function") {
      try {
        const usersList = await activeRedis.get<string[]>("arthax:email_alert_users:v1");
        if (Array.isArray(usersList) && usersList.includes(userId)) {
          await activeRedis.set(
            "arthax:email_alert_users:v1",
            usersList.filter((id) => id !== userId),
            { ex: 86400 * 365 }
          );
        }
      } catch (err) {
        throw new Error(
          `Failed to scrub deleted user from email alert directory: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
    return { mcpRevoked: "completed", cachePurged: "completed" };
  }

  return { mcpRevoked: "skipped", cachePurged: "skipped" };
}
