import * as redisModule from "@/utils/redis";

interface L1CacheEntry {
  value: unknown;
  version: number;
  expiresAt: number;
}

const MAX_L1_ENTRIES = 500;
const DEFAULT_L1_TTL_MS = 15_000;
const l1Store = new Map<string, L1CacheEntry>();

function isTestEnv(): boolean {
  return process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
}

function buildL1Key(userId: string, namespace: string, suffix: string): string {
  return `${userId}::${namespace}::${suffix}`;
}

function pruneL1IfNeeded(now: number): void {
  if (l1Store.size < MAX_L1_ENTRIES) return;
  for (const [k, v] of l1Store.entries()) {
    if (v.expiresAt <= now) {
      l1Store.delete(k);
    }
  }
  while (l1Store.size >= MAX_L1_ENTRIES) {
    const oldest = l1Store.keys().next().value;
    if (!oldest) break;
    l1Store.delete(oldest);
  }
}

export function invalidateUserL1Cache(userId: string | null | undefined, namespaces?: string[]): void {
  if (!userId || l1Store.size === 0) return;
  const userPrefix = `${userId}::`;
  for (const key of Array.from(l1Store.keys())) {
    if (!key.startsWith(userPrefix)) continue;
    if (!namespaces || namespaces.length === 0) {
      l1Store.delete(key);
      continue;
    }
    const rest = key.slice(userPrefix.length);
    if (namespaces.some((ns) => rest.startsWith(`${ns}::`))) {
      l1Store.delete(key);
    }
  }
}

export function clearAllL1CacheForTest(): void {
  l1Store.clear();
}

function safeReadModProp<T>(mod: Record<string, unknown>, prop: string): T | undefined {
  try {
    return mod[prop] as T | undefined;
  } catch {
    return undefined;
  }
}

function getRedisBridge() {
  const mod = redisModule as unknown as Record<string, unknown>;
  const isRedisConfigured = safeReadModProp<boolean>(mod, "isRedisConfigured");
  const isRedisWriteReadOnly = safeReadModProp<() => boolean>(mod, "isRedisWriteReadOnly");
  const getCachedData = safeReadModProp<<T>(k: string) => Promise<T | null>>(mod, "getCachedData");
  const mgetCachedData = safeReadModProp<
    <T>(keys: string[]) => Promise<Array<{ status: "hit"; data: T } | { status: "miss" | "unavailable" }>>
  >(mod, "mgetCachedData");
  const setCachedData = safeReadModProp<<T>(k: string, v: T, ttlSeconds?: number) => Promise<void>>(
    mod,
    "setCachedData"
  );
  const getUserCacheKey = safeReadModProp<(userId: string, resource: string) => string>(
    mod,
    "getUserCacheKey"
  );
  let writeReadOnly = false;
  if (typeof isRedisWriteReadOnly === "function") {
    try {
      writeReadOnly = isRedisWriteReadOnly();
    } catch {
      writeReadOnly = false;
    }
  }
  return {
    configured: Boolean(isRedisConfigured),
    writeReadOnly,
    getCachedData: typeof getCachedData === "function" ? getCachedData : null,
    mgetCachedData: typeof mgetCachedData === "function" ? mgetCachedData : null,
    setCachedData: typeof setCachedData === "function" ? setCachedData : null,
    buildUserKey:
      typeof getUserCacheKey === "function"
        ? getUserCacheKey
        : (uid: string, res: string) => `arthax:cache:${uid}:${res}`,
  };
}

/**
 * Resolves cached user-scoped data using L1 (in-memory bounded 15s TTL outside tests) +
 * single-round-trip L2 Redis MGET (version key + v1 cache key together).
 * Skips redundant L2 reads when Redis is known read-only (`NOPERM`).
 */
export async function getTenantVersionedCache<T>(
  userId: string,
  namespace: string,
  suffix: string,
  options?: {
    bypassCache?: boolean;
    legacySuffix?: string;
    validate?: (val: unknown) => val is T;
  }
): Promise<{
  hit: boolean;
  data: T | null;
  version: number;
  cacheKey: string;
  legacyCacheKey?: string;
}> {
  const bypass = Boolean(options?.bypassCache);
  const bridge = getRedisBridge();
  const v1Key = bridge.buildUserKey(userId, `${namespace}:v1:${suffix}`);
  const legacyKey = options?.legacySuffix
    ? bridge.buildUserKey(userId, options.legacySuffix)
    : undefined;

  if (!userId) {
    return { hit: false, data: null, version: 1, cacheKey: v1Key, legacyCacheKey: legacyKey };
  }

  const now = Date.now();
  const l1Key = buildL1Key(userId, namespace, suffix);
  const validate = options?.validate;
  const isValid = (val: unknown): val is T =>
    val !== null && val !== undefined && (!validate || validate(val));

  if (!bypass && !isTestEnv()) {
    const l1 = l1Store.get(l1Key);
    if (l1 && l1.expiresAt > now && isValid(l1.value)) {
      return {
        hit: true,
        data: l1.value,
        version: l1.version,
        cacheKey: bridge.buildUserKey(userId, `${namespace}:v${l1.version}:${suffix}`),
        legacyCacheKey: legacyKey,
      };
    }
  }

  // Skip doomed Redis reads when Redis is unconfigured or known write-blocked (NOPERM)
  if (!bridge.configured || bridge.writeReadOnly || !bridge.mgetCachedData) {
    if (!bypass && !bridge.writeReadOnly && bridge.configured && bridge.getCachedData) {
      const fallback = await bridge.getCachedData<unknown>(v1Key).catch(() => null);
      if (isValid(fallback)) {
        return { hit: true, data: fallback, version: 1, cacheKey: v1Key, legacyCacheKey: legacyKey };
      }
    }
    return { hit: false, data: null, version: 1, cacheKey: v1Key, legacyCacheKey: legacyKey };
  }

  const verKey = `arthax:ver:${userId}:${namespace}`;
  const keysToRead = bypass ? [verKey] : [verKey, v1Key];

  try {
    const mgetRes = await bridge.mgetCachedData<unknown>(keysToRead);
    const verSlot = mgetRes[0];
    const remoteVer =
      verSlot?.status === "hit" &&
      typeof verSlot.data === "number" &&
      Number.isFinite(verSlot.data) &&
      verSlot.data >= 1
        ? Math.floor(verSlot.data)
        : 1;

    const resolvedKey = bridge.buildUserKey(userId, `${namespace}:v${remoteVer}:${suffix}`);
    if (bypass) {
      return { hit: false, data: null, version: remoteVer, cacheKey: resolvedKey, legacyCacheKey: legacyKey };
    }

    if (remoteVer === 1) {
      const v1Slot = mgetRes[1];
      if (v1Slot?.status === "hit" && isValid(v1Slot.data)) {
        if (!isTestEnv()) {
          pruneL1IfNeeded(now);
          l1Store.set(l1Key, { value: v1Slot.data, version: 1, expiresAt: now + DEFAULT_L1_TTL_MS });
        }
        return { hit: true, data: v1Slot.data, version: 1, cacheKey: resolvedKey, legacyCacheKey: legacyKey };
      }
      return { hit: false, data: null, version: 1, cacheKey: resolvedKey, legacyCacheKey: legacyKey };
    }

    if (bridge.getCachedData) {
      const remoteVal = await bridge.getCachedData<unknown>(resolvedKey).catch(() => null);
      if (isValid(remoteVal)) {
        if (!isTestEnv()) {
          pruneL1IfNeeded(now);
          l1Store.set(l1Key, { value: remoteVal, version: remoteVer, expiresAt: now + DEFAULT_L1_TTL_MS });
        }
        return { hit: true, data: remoteVal, version: remoteVer, cacheKey: resolvedKey, legacyCacheKey: legacyKey };
      }
    }
    return { hit: false, data: null, version: remoteVer, cacheKey: resolvedKey, legacyCacheKey: legacyKey };
  } catch {
    return { hit: false, data: null, version: 1, cacheKey: v1Key, legacyCacheKey: legacyKey };
  }
}

/**
 * Stores tenant-scoped cache entry in L1 (outside tests) and fires non-blocking L2 Redis write.
 */
export function setTenantVersionedCache<T>(
  userId: string,
  namespace: string,
  suffix: string,
  version: number,
  cacheKey: string,
  value: T,
  options?: {
    ttlSeconds?: number;
    l1TtlMs?: number;
    legacyCacheKey?: string;
  }
): void {
  if (!userId || value === undefined || value === null) return;
  const ttlSeconds = options?.ttlSeconds ?? 120;
  const l1TtlMs = options?.l1TtlMs ?? DEFAULT_L1_TTL_MS;

  if (!isTestEnv()) {
    const now = Date.now();
    pruneL1IfNeeded(now);
    l1Store.set(buildL1Key(userId, namespace, suffix), {
      value,
      version,
      expiresAt: now + l1TtlMs,
    });
  }

  const bridge = getRedisBridge();
  if (bridge.setCachedData) {
    void bridge.setCachedData(cacheKey, value, ttlSeconds).catch(() => {});
    if (version === 1 && options?.legacyCacheKey) {
      void bridge.setCachedData(options.legacyCacheKey, value, ttlSeconds).catch(() => {});
    }
  }
}
