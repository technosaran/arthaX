import { Redis } from "@upstash/redis";
import { logger } from "@/utils/logger";
import { recordRedisCommandTelemetry } from "@/utils/telemetry";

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
  recordRedisCommandTelemetry("get", 1);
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
 * Batch-read cached items from Upstash Redis via a single MGET command (with timeout fallback).
 */
export async function mgetCachedData<T>(
  keys: string[]
): Promise<Array<{ status: "hit"; data: T } | { status: "miss" | "unavailable" }>> {
  if (keys.length === 0) return [];
  if (!redis) return keys.map(() => ({ status: "unavailable" as const }));
  recordRedisCommandTelemetry("mget", 1);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    const fetchPromise = redis.mget<T[]>(...keys);
    fetchPromise.catch(() => {});
    const timeoutPromise = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve(null);
      }, 1200);
    });
    const rows = await Promise.race([fetchPromise, timeoutPromise]);
    if (timedOut || !Array.isArray(rows)) {
      return keys.map(() => ({ status: "unavailable" as const }));
    }
    return keys.map((_, idx) => {
      const val = rows[idx];
      return val !== null && val !== undefined
        ? { status: "hit" as const, data: val }
        : { status: "miss" as const };
    });
  } catch (err) {
    logger.warn("Failed to mget batch keys", "RedisCache", undefined, err);
    return keys.map(() => ({ status: "unavailable" as const }));
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const READ_ONLY_WRITE_COOLDOWN_MS = 60_000;
let readOnlyCacheWriteUntilMs = 0;

function isRedisNoPermError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /\bNOPERM\b|no permissions/i.test(msg);
}

export function resetRedisWriteCooldownForTest(): void {
  readOnlyCacheWriteUntilMs = 0;
}

export function isRedisWriteReadOnly(): boolean {
  return Date.now() < readOnlyCacheWriteUntilMs;
}

/**
 * Set cached item in Upstash Redis with TTL (default 1 hour = 3600s) with timeout safeguard
 */
export async function setCachedData<T>(
  key: string,
  value: T,
  ttlSeconds: number = 3600
): Promise<void> {
  if (!key || value === undefined || !redis || Date.now() < readOnlyCacheWriteUntilMs) return;
  recordRedisCommandTelemetry("set", 1);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const setPromise = redis.set(key, value, { ex: ttlSeconds });
    setPromise.catch(() => {});
    const timeoutPromise = new Promise<void>((resolve) => {
      timer = setTimeout(() => resolve(), 1200);
    });
    await Promise.race([setPromise, timeoutPromise]);
  } catch (err) {
    if (isRedisNoPermError(err)) {
      readOnlyCacheWriteUntilMs = Date.now() + READ_ONLY_WRITE_COOLDOWN_MS;
    }
    logger.warn(`Failed to set ${key}`, "RedisCache", undefined, err);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Write multiple cached items in a single Upstash pipeline round-trip with timeout safeguard.
 */
export async function setCachedDataBatch(
  entries: Array<{ key: string; value: unknown; ttlSeconds: number }>
): Promise<void> {
  const valid = entries.filter((e) => e.key && e.value !== undefined);
  if (valid.length === 0 || !redis || Date.now() < readOnlyCacheWriteUntilMs) return;
  recordRedisCommandTelemetry("pipeline_set", valid.length);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const pipeline = redis.pipeline();
    for (const entry of valid) {
      pipeline.set(entry.key, entry.value, { ex: entry.ttlSeconds });
    }
    const execPromise = pipeline.exec();
    execPromise.catch(() => {});
    const timeoutPromise = new Promise<void>((resolve) => {
      timer = setTimeout(() => resolve(), 1500);
    });
    await Promise.race([execPromise, timeoutPromise]);
  } catch (err) {
    if (isRedisNoPermError(err)) {
      readOnlyCacheWriteUntilMs = Date.now() + READ_ONLY_WRITE_COOLDOWN_MS;
    }
    logger.warn("Failed to pipeline-set batch keys", "RedisCache", undefined, err);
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
  recordRedisCommandTelemetry("del", 1);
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
