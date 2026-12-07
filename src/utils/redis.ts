import { Redis } from "@upstash/redis";

export * from "./cacheKeys";

const redisUrl = process.env.UPSTASH_REDIS_REST_URL;
const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN;

export const isRedisConfigured = Boolean(redisUrl && redisToken);

// Safe initialization: Only create Upstash client if valid credentials exist
export const redis: Redis | null = isRedisConfigured
  ? new Redis({
      url: redisUrl!,
      token: redisToken!,
    })
  : null;

if (typeof window === "undefined" && !isRedisConfigured && process.env.NODE_ENV !== "test") {
  console.warn(
    "[Redis Config] UPSTASH_REDIS_REST_URL or UPSTASH_REDIS_REST_TOKEN is missing. Redis caching is operating in graceful bypass mode."
  );
}

/**
 * In-flight single-flight promise registry to coalesce concurrent cache misses per isolate.
 */
const inFlightCoalesce = new Map<string, Promise<unknown>>();

export function coalesceInFlight<T>(key: string, factory: () => Promise<T>): Promise<T> {
  const existing = inFlightCoalesce.get(key) as Promise<T> | undefined;
  if (existing) {
    return existing;
  }
  const promise = Promise.resolve()
    .then(factory)
    .finally(() => {
      if (inFlightCoalesce.get(key) === promise) {
        inFlightCoalesce.delete(key);
      }
    });
  inFlightCoalesce.set(key, promise);
  return promise;
}

/**
 * Get cached item from Upstash Redis distinguishing a clean miss vs Redis timeout/error.
 */
export async function getCachedDataStrict<T>(
  key: string
): Promise<{ status: "hit"; data: T } | { status: "miss" } | { status: "unavailable" }> {
  if (!key || !redis) return { status: "unavailable" };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    const fetchPromise = redis.get<T>(key);
    fetchPromise.catch(() => {});
    const timeoutPromise = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve(null);
      }, 1000);
    });
    const data = await Promise.race([fetchPromise, timeoutPromise]);
    if (timedOut) {
      return { status: "unavailable" };
    }
    return data !== null && data !== undefined ? { status: "hit", data } : { status: "miss" };
  } catch (err) {
    console.warn(`[Redis Cache] Failed to get ${key}:`, err);
    return { status: "unavailable" };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Get cached item from Upstash Redis with timeout fallback (max 1000ms)
 */
export async function getCachedData<T>(key: string): Promise<T | null> {
  const res = await getCachedDataStrict<T>(key);
  return res.status === "hit" ? res.data : null;
}

/**
 * Read or bump an O(1) per-user cache generation token so wildcard/historical views
 * (like arbitrary analytics months or tax snapshots) invalidate cleanly without scanning keys.
 */
export async function getUserCacheVersion(userId: string, namespace: string): Promise<number> {
  if (!userId || !namespace || !redis) return 1;
  const v = await getCachedData<number>(`arthax:ver:${userId}:${namespace}`);
  return typeof v === "number" && Number.isFinite(v) && v >= 1 ? Math.floor(v) : 1;
}

export async function bumpUserCacheVersion(userId: string, namespace: string): Promise<void> {
  if (!userId || !namespace || !redis) return;
  const verKey = `arthax:ver:${userId}:${namespace}`;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const op = (async () => {
      const next = await redis.incr(verKey);
      if (next <= 1) {
        await redis.expire(verKey, 86400 * 30);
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
    // Non-blocking cache version bump
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Set cached item in Upstash Redis with TTL (default 1 hour = 3600s) with timeout safeguard
 */
export async function setCachedData<T>(
  key: string,
  value: T,
  ttlSeconds: number = 3600
): Promise<void> {
  if (!key || value === undefined || !redis) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const setPromise = redis.set(key, value, { ex: ttlSeconds });
    setPromise.catch(() => {});
    const timeoutPromise = new Promise<void>((resolve) => {
      timer = setTimeout(() => resolve(), 1200);
    });
    await Promise.race([setPromise, timeoutPromise]);
  } catch (err) {
    console.warn(`[Redis Cache] Failed to set ${key}:`, err);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Invalidate one or multiple cached items in Upstash Redis with timeout safeguard
 */
export async function invalidateCachedData(keys: string | string[]): Promise<void> {
  if (!redis) return;
  const keyList = Array.from(new Set((Array.isArray(keys) ? keys : [keys]).filter(Boolean)));
  if (keyList.length === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const delPromise = redis.del(...keyList);
    delPromise.catch(() => {});
    const timeoutPromise = new Promise<void>((resolve) => {
      timer = setTimeout(() => resolve(), 1500);
    });
    await Promise.race([delPromise, timeoutPromise]);
  } catch (err) {
    console.warn(`[Redis Cache] Failed to invalidate keys:`, err);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
