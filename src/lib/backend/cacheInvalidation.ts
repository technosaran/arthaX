import { invalidateCachedData, getUserCacheKey, CACHE_KEYS } from "@/utils/redis";
import { bumpUserCacheVersion } from "@/utils/coalesce";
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
  options?: { monthPrefix?: string }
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
        break;
      case "STOCKS":
        keysToPurge.push(getUserCacheKey(userId, CACHE_KEYS.STOCKS));
        versionNamespaces.add("tax");
        break;
      case "MUTUAL_FUNDS":
        keysToPurge.push(getUserCacheKey(userId, CACHE_KEYS.MUTUAL_FUNDS));
        versionNamespaces.add("tax");
        break;
      case "BONDS":
        keysToPurge.push(getUserCacheKey(userId, CACHE_KEYS.BONDS));
        versionNamespaces.add("tax");
        break;
      case "BULLION":
        keysToPurge.push(getUserCacheKey(userId, CACHE_KEYS.BULLION));
        keysToPurge.push(getUserCacheKey(userId, CACHE_KEYS.BULLION_RATES));
        versionNamespaces.add("tax");
        break;
      case "CRYPTO":
        keysToPurge.push(`arthax:cache:${userId}:crypto`);
        keysToPurge.push(`crypto:holdings:${userId}`);
        versionNamespaces.add("tax");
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
        break;
      case "BUDGETS":
        keysToPurge.push(getUserCacheKey(userId, CACHE_KEYS.BUDGETS));
        break;
      case "GOALS":
        keysToPurge.push(getUserCacheKey(userId, CACHE_KEYS.GOALS));
        break;
      case "TRANSFERS":
        keysToPurge.push(getUserCacheKey(userId, CACHE_KEYS.TRANSFERS));
        break;
      case "FAMILY_MEMBERS":
        keysToPurge.push(getUserCacheKey(userId, CACHE_KEYS.FAMILY_MEMBERS));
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
        break;
      }
      case "TAX": {
        versionNamespaces.add("tax");
        break;
      }
    }
  }

  const versionBumps = Array.from(versionNamespaces).map((ns) => bumpUserCacheVersion(userId, ns));

  if (keysToPurge.length > 0 || versionBumps.length > 0) {
    try {
      await Promise.allSettled([
        ...(keysToPurge.length > 0 ? [invalidateCachedData(keysToPurge)] : []),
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
