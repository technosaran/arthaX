import { Redis } from "@upstash/redis";
import { logger } from "@/utils/logger";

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
  logger.warn(
    "UPSTASH_REDIS_REST_URL or UPSTASH_REDIS_REST_TOKEN is missing. Redis caching is operating in graceful bypass mode.",
    "RedisConfig"
  );
}

import { coalesceInFlight } from "./inFlightCoalesce";
export { coalesceInFlight };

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
    logger.warn(`Failed to get ${key}`, "RedisCache", undefined, err);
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
    logger.warn(`Failed to set ${key}`, "RedisCache", undefined, err);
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
    logger.warn("Failed to invalidate keys", "RedisCache", undefined, err);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
