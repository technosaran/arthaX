import * as redisModule from "@/utils/redis";
export { coalesceInFlight } from "./inFlightCoalesce";

function getSafeRedisExports() {
  try {
    const mod = redisModule as unknown as {
      redis?: {
        get: <T>(k: string) => Promise<T | null>;
        set: (k: string, v: unknown, opts?: { ex?: number }) => Promise<unknown>;
        incr: (k: string) => Promise<number>;
        expire: (k: string, s: number) => Promise<unknown>;
      } | null;
      isRedisConfigured?: boolean;
      isRedisWriteReadOnly?: () => boolean;
      getCachedData?: <T>(k: string) => Promise<T | null>;
      getCachedDataStrict?: <T>(
        k: string
      ) => Promise<{ status: "hit"; data: T } | { status: "miss" | "unavailable" }>;
      setCachedData?: <T>(k: string, v: T, ttl?: number) => Promise<void>;
      getUserCacheKey?: (u: string | null | undefined, r: string) => string;
    };

    const getCachedData = (() => {
      try {
        return typeof mod.getCachedData === "function" ? mod.getCachedData : null;
      } catch {
        return null;
      }
    })();

    const getCachedDataStrict = (() => {
      try {
        return typeof mod.getCachedDataStrict === "function" ? mod.getCachedDataStrict : null;
      } catch {
        return null;
      }
    })();

    const setCachedData = (() => {
      try {
        return typeof mod.setCachedData === "function" ? mod.setCachedData : null;
      } catch {
        return null;
      }
    })();

    const getUserCacheKey = (() => {
      try {
        return typeof mod.getUserCacheKey === "function" ? mod.getUserCacheKey : null;
      } catch {
        return null;
      }
    })();

    const redisClient = (() => {
      try {
        const configured = Boolean(mod.isRedisConfigured);
        return configured && mod.redis ? mod.redis : null;
      } catch {
        return null;
      }
    })();

    const configured = (() => {
      try {
        return Boolean(mod.isRedisConfigured);
      } catch {
        return false;
      }
    })();

    const writeReadOnly = (() => {
      try {
        return typeof mod.isRedisWriteReadOnly === "function" ? mod.isRedisWriteReadOnly() : false;
      } catch {
        return false;
      }
    })();

    return {
      getCachedData,
      getCachedDataStrict,
      setCachedData,
      getUserCacheKey,
      redisClient,
      configured,
      writeReadOnly,
    };
  } catch {
    return {
      getCachedData: null,
      getCachedDataStrict: null,
      setCachedData: null,
      getUserCacheKey: null,
      redisClient: null,
      configured: false,
      writeReadOnly: false,
    };
  }
}

export async function safeGetCachedData<T>(key: string): Promise<T | null> {
  const { getCachedData } = getSafeRedisExports();
  if (!getCachedData || !key) return null;
  try {
    return await getCachedData<T>(key);
  } catch {
    return null;
  }
}

export async function safeGetCachedDataStrict<T>(
  key: string
): Promise<{ status: "hit"; data: T } | { status: "miss" | "unavailable"; configured: boolean }> {
  const { getCachedDataStrict, getCachedData, configured } = getSafeRedisExports();
  if (getCachedDataStrict) {
    try {
      const res = await getCachedDataStrict<T>(key);
      if (res.status === "hit") return res;
      return { status: res.status, configured };
    } catch {
      return { status: "unavailable", configured };
    }
  }
  if (getCachedData) {
    try {
      const data = await getCachedData<T>(key);
      return data !== null && data !== undefined ? { status: "hit", data } : { status: "miss", configured };
    } catch {
      return { status: "unavailable", configured };
    }
  }
  return { status: "unavailable", configured };
}

export async function safeSetCachedData<T>(key: string, value: T, ttlSeconds: number = 3600): Promise<void> {
  const { setCachedData } = getSafeRedisExports();
  if (!setCachedData || !key) return;
  try {
    await setCachedData(key, value, ttlSeconds);
  } catch {
    // Non-blocking cache write
  }
}

export function safeBuildUserCacheKey(userId: string, suffix: string): string {
  const { getUserCacheKey } = getSafeRedisExports();
  if (getUserCacheKey) {
    try {
      return getUserCacheKey(userId, suffix);
    } catch {}
  }
  return `arthax:cache:${userId}:${suffix}`;
}

const userVerL1Cache = new Map<string, { version: number; expiresAt: number }>();

export async function getUserCacheVersion(userId: string, namespace: string): Promise<number> {
  if (!userId || !namespace) return 1;
  const { getCachedData, redisClient, writeReadOnly } = getSafeRedisExports();
  if (!redisClient || !getCachedData || writeReadOnly) return 1;
  const isTest = process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
  const memoKey = `${userId}:${namespace}`;
  const now = Date.now();
  if (!isTest) {
    const memo = userVerL1Cache.get(memoKey);
    if (memo && memo.expiresAt > now) {
      return memo.version;
    }
  }
  try {
    const v = await getCachedData<number>(`arthax:ver:${userId}:${namespace}`);
    const resolved = typeof v === "number" && Number.isFinite(v) && v >= 1 ? Math.floor(v) : 1;
    if (!isTest) {
      if (userVerL1Cache.size > 500) userVerL1Cache.clear();
      userVerL1Cache.set(memoKey, { version: resolved, expiresAt: now + 2000 });
    }
    return resolved;
  } catch {
    return 1;
  }
}

export async function bumpUserCacheVersion(userId: string, namespace: string): Promise<void> {
  if (!userId || !namespace) return;
  userVerL1Cache.delete(`${userId}:${namespace}`);
  const { redisClient } = getSafeRedisExports();
  if (!redisClient || typeof redisClient.incr !== "function") return;
  const verKey = `arthax:ver:${userId}:${namespace}`;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const op = (async () => {
      const next = await redisClient.incr(verKey);
      if (next <= 1 && typeof redisClient.expire === "function") {
        await redisClient.expire(verKey, 86400 * 30);
      }
    })();
    op.catch(() => {});
    await Promise.race([
      op,
      new Promise<void>((resolve) => {
        timer = setTimeout(() => resolve(), 1000);
      }),
    ]);
  } catch {
    // Non-blocking cache bump
  } finally {
    if (timer) clearTimeout(timer);
  }
}
