import { getUserCacheKey, CACHE_KEYS } from "@/utils/redis";
import { bumpUserCacheVersion } from "@/utils/coalesce";
import { getSafeRedisStrictBridge } from "@/lib/backend/redisStrictBridge";
import { invalidateUserL1Cache } from "@/utils/tenantCache";
import { getCurrentMonthYear, computePrevMonth } from "@/utils/monthUtils";
import { logger } from "@/utils/logger";

export type CacheTarget =
  | "PORTFOLIO"
  | "STOCKS"
  | "MUTUAL_FUNDS"
  | "BONDS"
  | "BULLION"
  | "CRYPTO"
  | "FOREX"
  | "ACCOUNTS"
  | "LOANS"
  | "FIXED_DEPOSITS"
  | "SEARCH"
  | "EXPENSES"
  | "INCOME"
  | "LEDGER"
  | "BUDGETS"
  | "GOALS"
  | "TRANSFERS"
  | "ANALYTICS"
  | "TAX"
  | "FAMILY_MEMBERS";

/**
 * Universal Cache Invalidator for Backend API Mutations.
 * Automatically purges Redis cache keys scoped by user ID with graceful error handling.
 */
export async function invalidateUserCaches(
  userId: string | null | undefined,
  targets: CacheTarget[],
  options?: { monthPrefix?: string; strict?: boolean }
): Promise<void> {
  if (!userId) return;

  invalidateUserL1Cache(userId);
  const keysToPurge: string[] = [];
  const versionNamespaces = new Set<"tax" | "accounts" | "automation" | "analytics" | "loans" | "fixed_deposits" | "search">();

  for (const target of targets) {
    switch (target) {
      case "PORTFOLIO":
        keysToPurge.push(getUserCacheKey(userId, CACHE_KEYS.PORTFOLIO));
        versionNamespaces.add("tax");
        versionNamespaces.add("search");
        break;
      case "STOCKS":
        keysToPurge.push(getUserCacheKey(userId, CACHE_KEYS.STOCKS));
        versionNamespaces.add("tax");
        versionNamespaces.add("search");
        break;
      case "MUTUAL_FUNDS":
        keysToPurge.push(getUserCacheKey(userId, CACHE_KEYS.MUTUAL_FUNDS));
        versionNamespaces.add("tax");
        versionNamespaces.add("search");
        break;
      case "BONDS":
        keysToPurge.push(getUserCacheKey(userId, CACHE_KEYS.BONDS));
        versionNamespaces.add("tax");
        versionNamespaces.add("search");
        break;
      case "BULLION":
        keysToPurge.push(getUserCacheKey(userId, CACHE_KEYS.BULLION));
        keysToPurge.push(getUserCacheKey(userId, CACHE_KEYS.BULLION_RATES));
        versionNamespaces.add("tax");
        versionNamespaces.add("search");
        break;
      case "CRYPTO":
        keysToPurge.push(`arthax:cache:${userId}:crypto`);
        keysToPurge.push(`crypto:holdings:${userId}`);
        versionNamespaces.add("tax");
        versionNamespaces.add("search");
        break;
      case "FOREX":
        keysToPurge.push(`arthax:cache:${userId}:forex`);
        versionNamespaces.add("analytics");
        versionNamespaces.add("search");
        break;
      case "ACCOUNTS":
        keysToPurge.push(getUserCacheKey(userId, CACHE_KEYS.ACCOUNTS));
        versionNamespaces.add("accounts");
        versionNamespaces.add("automation");
        versionNamespaces.add("search");
        break;
      case "LOANS":
        versionNamespaces.add("loans");
        versionNamespaces.add("analytics");
        versionNamespaces.add("tax");
        versionNamespaces.add("search");
        break;
      case "FIXED_DEPOSITS":
        versionNamespaces.add("fixed_deposits");
        versionNamespaces.add("analytics");
        versionNamespaces.add("tax");
        versionNamespaces.add("search");
        break;
      case "SEARCH":
        versionNamespaces.add("search");
        break;
      case "EXPENSES":
        keysToPurge.push(getUserCacheKey(userId, CACHE_KEYS.EXPENSES));
        versionNamespaces.add("search");
        break;
      case "INCOME":
        keysToPurge.push(getUserCacheKey(userId, CACHE_KEYS.INCOME));
        versionNamespaces.add("search");
        break;
      case "LEDGER":
        keysToPurge.push(getUserCacheKey(userId, CACHE_KEYS.LEDGER));
        versionNamespaces.add("search");
        break;
      case "BUDGETS":
        keysToPurge.push(getUserCacheKey(userId, CACHE_KEYS.BUDGETS));
        break;
      case "GOALS":
        keysToPurge.push(getUserCacheKey(userId, CACHE_KEYS.GOALS));
        versionNamespaces.add("search");
        break;
      case "TRANSFERS":
        keysToPurge.push(getUserCacheKey(userId, CACHE_KEYS.TRANSFERS));
        versionNamespaces.add("search");
        break;
      case "FAMILY_MEMBERS":
        keysToPurge.push(getUserCacheKey(userId, CACHE_KEYS.FAMILY_MEMBERS));
        versionNamespaces.add("search");
        break;
      case "ANALYTICS": {
        if (options?.monthPrefix) {
          keysToPurge.push(getUserCacheKey(userId, `analytics:${options.monthPrefix}`));
        }
        // Purge current and previous month analytics cache in IST (Asia/Kolkata) + bump version token for all months
        const curMonth = getCurrentMonthYear();
        const prevMonth = computePrevMonth(curMonth, "2020-01");
        keysToPurge.push(getUserCacheKey(userId, `analytics:${curMonth}`));
        keysToPurge.push(getUserCacheKey(userId, `analytics:${prevMonth}`));
        versionNamespaces.add("analytics");
        versionNamespaces.add("tax");
        versionNamespaces.add("automation");
        versionNamespaces.add("search");
        break;
      }
      case "TAX": {
        versionNamespaces.add("tax");
        break;
      }
    }
  }

  const versionBumps = Array.from(versionNamespaces).map((ns) =>
    bumpUserCacheVersion(userId, ns, { strict: options?.strict })
  );

  if (keysToPurge.length > 0 || versionBumps.length > 0) {
    const bridge = getSafeRedisStrictBridge();
    const delFn =
      options?.strict && bridge.delCachedDataStrict
        ? bridge.delCachedDataStrict
        : bridge.invalidateCachedData;

    if (options?.strict) {
      await Promise.all([
        ...(keysToPurge.length > 0 && delFn ? [delFn(keysToPurge)] : []),
        ...versionBumps,
      ]);
      return;
    }

    try {
      await Promise.allSettled([
        ...(keysToPurge.length > 0 && delFn ? [delFn(keysToPurge)] : []),
        ...versionBumps,
      ]);
    } catch (err: unknown) {
      logger.warn("Cache invalidation failed (non-blocking)", "CacheInvalidator", {
        userId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
