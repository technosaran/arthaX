import * as redisModule from "@/utils/redis";

interface L1CacheEntry {
  value: unknown;
  version: number;
  expiresAt: number;
}

interface VersionedEnvelope<T> {
  __v: number;
  __data: T;
}

const MAX_L1_ENTRIES = 500;
const READ_ONLY_FALLBACK_L1_TTL_MS = 15_000;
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

function unwrapVersionedEnvelope<T>(
  raw: unknown,
  expectedVersion: number,
  validate?: (val: unknown) => val is T
): { valid: true; data: T } | { valid: false } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { valid: false };
  }
  const env = raw as Partial<VersionedEnvelope<unknown>>;
  if (
    typeof env.__v !== "number" ||
    !Number.isFinite(env.__v) ||
    Math.floor(env.__v) !== expectedVersion
  ) {
    return { valid: false };
  }
  const payload = env.__data;
  if (payload === null || payload === undefined) {
    return { valid: false };
  }
  if (validate && !validate(payload)) {
    return { valid: false };
  }
  return { valid: true, data: payload as T };
}

/**
 * Resolves tenant-scoped versioned cache in a single Redis MGET round-trip at ANY
 * version (v1, v2, ..., vN) by reading `[verKey, curEnvelopeKey]` together and comparing
 * `envelope.__v === remoteVer`.
 *
 * Consistency policy:
 * - When Redis is configured and writable (`!writeReadOnly`), unvalidated L1 is NEVER
 *   used across serverless instances, guaranteeing 0s cross-instance staleness after mutations.
 * - Single-process bounded L1 (15s TTL) activates ONLY when Redis is unconfigured or known
 *   read-only (`NOPERM`), keeping local/degraded reads fast while clearing immediately on local writes.
 */
export async function getTenantVersionedCache<T>(
  userId: string,
  namespace: string,
  suffix: string,
  options?: {
    bypassCache?: boolean;
    legacySuffix?: string;
    validate?: (val: unknown) => val is T;
    allowL1InTest?: boolean;
  }
): Promise<{
  hit: boolean;
  data: T | null;
  version: number;
  cacheKey: string;
  coalesceKey: string;
  legacyCacheKey?: string;
  redisRoundTrips: number;
  source: "l1" | "redis" | "miss";
}> {
  const bypass = Boolean(options?.bypassCache);
  const bridge = getRedisBridge();
  const curKey = bridge.buildUserKey(userId, `${namespace}:cur:${suffix}`);
  const legacyKey = options?.legacySuffix
    ? bridge.buildUserKey(userId, options.legacySuffix)
    : undefined;

  if (!userId) {
    return {
      hit: false,
      data: null,
      version: 1,
      cacheKey: curKey,
      coalesceKey: `${curKey}:v1`,
      legacyCacheKey: legacyKey,
      redisRoundTrips: 0,
      source: "miss",
    };
  }

  const now = Date.now();
  const l1Key = buildL1Key(userId, namespace, suffix);
  const validate = options?.validate;
  const allowL1Memory =
    (!isTestEnv() || Boolean(options?.allowL1InTest)) && (!bridge.configured || bridge.writeReadOnly);

  if (!bypass && allowL1Memory) {
    const l1 = l1Store.get(l1Key);
    if (l1 && l1.expiresAt > now && l1.value !== null && l1.value !== undefined && (!validate || validate(l1.value))) {
      return {
        hit: true,
        data: l1.value as T,
        version: l1.version,
        cacheKey: curKey,
        coalesceKey: `${curKey}:v${l1.version}`,
        legacyCacheKey: legacyKey,
        redisRoundTrips: 0,
        source: "l1",
      };
    }
  }

  // Graceful degradation when Redis is unconfigured or known write-blocked (NOPERM)
  if (!bridge.configured || bridge.writeReadOnly) {
    return {
      hit: false,
      data: null,
      version: 1,
      cacheKey: curKey,
      coalesceKey: `${curKey}:v1`,
      legacyCacheKey: legacyKey,
      redisRoundTrips: 0,
      source: "miss",
    };
  }

  const verKey = `arthax:ver:${userId}:${namespace}`;

  try {
    if (bridge.mgetCachedData) {
      const keysToRead = bypass ? [verKey] : [verKey, curKey];
      const mgetRes = await bridge.mgetCachedData<unknown>(keysToRead);
      const verSlot = mgetRes[0];
      const remoteVer =
        verSlot?.status === "hit" &&
        typeof verSlot.data === "number" &&
        Number.isFinite(verSlot.data) &&
        verSlot.data >= 1
          ? Math.floor(verSlot.data)
          : 1;

      if (bypass) {
        return {
          hit: false,
          data: null,
          version: remoteVer,
          cacheKey: curKey,
          coalesceKey: `${curKey}:v${remoteVer}`,
          legacyCacheKey: legacyKey,
          redisRoundTrips: 1,
          source: "miss",
        };
      }

      const dataSlot = mgetRes[1];
      if (dataSlot?.status === "hit") {
        const unwrapped = unwrapVersionedEnvelope<T>(dataSlot.data, remoteVer, validate);
        if (unwrapped.valid) {
          return {
            hit: true,
            data: unwrapped.data,
            version: remoteVer,
            cacheKey: curKey,
            coalesceKey: `${curKey}:v${remoteVer}`,
            legacyCacheKey: legacyKey,
            redisRoundTrips: 1,
            source: "redis",
          };
        }
      }

      return {
        hit: false,
        data: null,
        version: remoteVer,
        cacheKey: curKey,
        coalesceKey: `${curKey}:v${remoteVer}`,
        legacyCacheKey: legacyKey,
        redisRoundTrips: 1,
        source: "miss",
      };
    }

    if (!bypass && bridge.getCachedData) {
      const [verRaw, dataRaw] = await Promise.all([
        bridge.getCachedData<unknown>(verKey).catch(() => null),
        bridge.getCachedData<unknown>(curKey).catch(() => null),
      ]);
      const remoteVer =
        typeof verRaw === "number" && Number.isFinite(verRaw) && verRaw >= 1
          ? Math.floor(verRaw)
          : 1;
      const unwrapped = unwrapVersionedEnvelope<T>(dataRaw, remoteVer, validate);
      if (unwrapped.valid) {
        return {
          hit: true,
          data: unwrapped.data,
          version: remoteVer,
          cacheKey: curKey,
          coalesceKey: `${curKey}:v${remoteVer}`,
          legacyCacheKey: legacyKey,
          redisRoundTrips: 1,
          source: "redis",
        };
      }
      return {
        hit: false,
        data: null,
        version: remoteVer,
        cacheKey: curKey,
        coalesceKey: `${curKey}:v${remoteVer}`,
        legacyCacheKey: legacyKey,
        redisRoundTrips: 1,
        source: "miss",
      };
    }

    return {
      hit: false,
      data: null,
      version: 1,
      cacheKey: curKey,
      coalesceKey: `${curKey}:v1`,
      legacyCacheKey: legacyKey,
      redisRoundTrips: 0,
      source: "miss",
    };
  } catch {
    return {
      hit: false,
      data: null,
      version: 1,
      cacheKey: curKey,
      coalesceKey: `${curKey}:v1`,
      legacyCacheKey: legacyKey,
      redisRoundTrips: 0,
      source: "miss",
    };
  }
}

/**
 * Stores tenant-scoped cache entry wrapped in `{ __v: version, __data: value }` at the
 * fixed `cur` key so subsequent reads at any version verify version freshness in 1 RTT.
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
    allowL1InTest?: boolean;
  }
): void {
  if (!userId || value === undefined || value === null) return;
  const ttlSeconds = options?.ttlSeconds ?? 120;
  const l1TtlMs = options?.l1TtlMs ?? READ_ONLY_FALLBACK_L1_TTL_MS;
  const bridge = getRedisBridge();

  const allowL1Memory =
    (!isTestEnv() || Boolean(options?.allowL1InTest)) && (!bridge.configured || bridge.writeReadOnly);
  if (allowL1Memory) {
    const now = Date.now();
    pruneL1IfNeeded(now);
    l1Store.set(buildL1Key(userId, namespace, suffix), {
      value,
      version,
      expiresAt: now + l1TtlMs,
    });
  }

  if (bridge.setCachedData) {
    const envelope: VersionedEnvelope<T> = { __v: version, __data: value };
    void bridge.setCachedData(cacheKey, envelope, ttlSeconds).catch(() => {});
    if (version === 1 && options?.legacyCacheKey) {
      void bridge.setCachedData(options.legacyCacheKey, value, ttlSeconds).catch(() => {});
    }
  }
}
