import { redis, isRedisConfigured } from "@/utils/redis";
import { logger } from "@/utils/logger";
import { recordRedisCommandTelemetry } from "@/utils/telemetry";

export interface RateLimitResult {
  success: boolean;
  limit: number;
  remaining: number;
  reset: number; // Unix timestamp in seconds when the window resets
  backend?: "redis" | "memory" | "fail_closed";
}

// In-memory fallback map for environments without Redis or during Redis network blips
const MAX_MEMORY_ENTRIES = 10_000;
const inMemoryStore = new Map<string, { count: number; resetAt: number }>();
const READ_ONLY_REDIS_COOLDOWN_MS = 60_000;
let readOnlyRedisUntilMs = 0;
let lastNoPermWarnAtMs = 0;

function isRedisPermissionError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /\bNOPERM\b|no permissions/i.test(msg);
}

export function resetRateLimitRedisCooldownForTest(): void {
  readOnlyRedisUntilMs = 0;
  lastNoPermWarnAtMs = 0;
}

function pruneMemoryStoreIfNeeded(now: number): void {
  if (inMemoryStore.size < MAX_MEMORY_ENTRIES) return;
  for (const [k, v] of inMemoryStore.entries()) {
    if (v.resetAt <= now) {
      inMemoryStore.delete(k);
    }
  }
  while (inMemoryStore.size >= MAX_MEMORY_ENTRIES) {
    const oldestKey = inMemoryStore.keys().next().value;
    if (!oldestKey) break;
    inMemoryStore.delete(oldestKey);
  }
}

// Periodic in-memory store cleanup to avoid memory leaks
if (typeof setInterval !== "undefined") {
  (setInterval(() => {
    const now = Date.now();
    for (const [k, v] of inMemoryStore.entries()) {
      if (v.resetAt <= now) {
        inMemoryStore.delete(k);
      }
    }
  }, 60000) as { unref?: () => void }).unref?.();
}

/**
 * Universal Rate Limiter
 * Uses Upstash Redis fixed-window counter (`INCR` + `TTL`) when configured, with an
 * in-memory per-instance fallback for development or transient Redis outages.
 * Returns `backend: "redis" | "memory" | "fail_closed"` so callers can verify durability.
 *
 * @param identifier Unique key (e.g., ip:endpoint or user_id:action)
 * @param limit Maximum allowed requests within the time window
 * @param windowSeconds Window length in seconds
 */
export async function rateLimit(
  identifier: string,
  limit: number = 60,
  windowSeconds: number = 60,
  options?: { failClosed?: boolean; enforceInTest?: boolean }
): Promise<RateLimitResult> {
  const now = Date.now();
  const resetUnix = Math.ceil((now + windowSeconds * 1000) / 1000);
  const isTest = process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
  const shouldFailClosed = Boolean(options?.failClosed && (!isTest || options?.enforceInTest));

  // 1. Upstash Redis atomic fixed-window counter (Lua EVAL with pipeline fallback)
  if (isRedisConfigured && redis && Date.now() >= readOnlyRedisUntilMs) {
    try {
      const key = `arthax:ratelimit:${identifier}`;
      let current = 1;
      let ttl = windowSeconds;

      const redisAny = redis as unknown as {
        eval?: (script: string, keys: string[], args: (string | number)[]) => Promise<unknown>;
      };

      if (typeof redisAny.eval === "function") {
        recordRedisCommandTelemetry("ratelimit_eval", 1);
        const script = `
          local c = redis.call('INCR', KEYS[1])
          local t = redis.call('TTL', KEYS[1])
          if c == 1 or t < 0 then
            redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
            t = tonumber(ARGV[1])
          end
          return {c, t}
        `;
        const res = (await redisAny.eval(script, [key], [windowSeconds])) as [number, number];
        current = Number(res?.[0]) || 1;
        ttl = Number(res?.[1]);
      } else {
        recordRedisCommandTelemetry("ratelimit_pipeline", 2);
        const pipeline = redis.pipeline();
        pipeline.incr(key);
        pipeline.ttl(key);
        const [rawCount, rawTtl] = (await pipeline.exec()) as [number, number];
        current = Number(rawCount) || 1;
        ttl = Number(rawTtl);

        if (current === 1 || ttl < 0) {
          await redis.expire(key, windowSeconds);
        }
      }

      const effectiveReset = ttl > 0 ? Math.ceil(now / 1000) + ttl : resetUnix;
      const remaining = Math.max(0, limit - current);
      return {
        success: current <= limit,
        limit,
        remaining,
        reset: effectiveReset,
        backend: "redis",
      };
    } catch (err) {
      if (isRedisPermissionError(err)) {
        const nowWarn = Date.now();
        readOnlyRedisUntilMs = nowWarn + READ_ONLY_REDIS_COOLDOWN_MS;
        if (nowWarn - lastNoPermWarnAtMs >= READ_ONLY_REDIS_COOLDOWN_MS) {
          lastNoPermWarnAtMs = nowWarn;
          logger.warn("Redis NOPERM detected; cooling down writes for 60s", "RateLimit", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      } else {
        logger.warn("Redis rateLimit error", "RateLimit", {
          identifier,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      if (shouldFailClosed) {
        return {
          success: false,
          limit,
          remaining: 0,
          reset: resetUnix,
          backend: "fail_closed",
        };
      }
    }
  } else if (shouldFailClosed) {
    return {
      success: false,
      limit,
      remaining: 0,
      reset: resetUnix,
      backend: "fail_closed",
    };
  }

  // 2. Per-instance in-memory fallback (non-distributed)
  const record = inMemoryStore.get(identifier);
  if (!record || record.resetAt <= now) {
    pruneMemoryStoreIfNeeded(now);
    inMemoryStore.set(identifier, { count: 1, resetAt: now + windowSeconds * 1000 });
    return {
      success: true,
      limit,
      remaining: limit - 1,
      reset: resetUnix,
      backend: "memory",
    };
  }

  record.count += 1;
  const remaining = Math.max(0, limit - record.count);
  return {
    success: record.count <= limit,
    limit,
    remaining,
    reset: Math.ceil(record.resetAt / 1000),
    backend: "memory",
  };
}

/**
 * Atomic Idempotency Guard
 * Returns true if this is the first time the key is seen (claim accepted),
 * or false if this is a duplicate replay within the TTL window.
 * When `failClosed` is enabled, unavailable distributed coordination rejects claims safely.
 */
export type IdempotencyClaimStatus = "claimed" | "duplicate" | "unavailable";

export async function checkAndSetIdempotencyStrict(
  key: string,
  ttlSeconds: number = 86400,
  options?: { failClosed?: boolean; enforceInTest?: boolean }
): Promise<IdempotencyClaimStatus> {
  if (!key) return "claimed";

  const isTest = process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
  const shouldFailClosed = Boolean(options?.failClosed && (!isTest || options?.enforceInTest));

  if (isRedisConfigured && redis) {
    try {
      const redisKey = `arthax:idempotency:${key}`;
      // SET key "1" NX EX ttlSeconds -> returns "OK" if set, null if key already exists
      const setSuccess = await redis.set(redisKey, "1", { nx: true, ex: ttlSeconds });
      return setSuccess ? "claimed" : "duplicate";
    } catch (err) {
      logger.warn("Redis idempotency check failed", "Idempotency", {
        key,
        error: err instanceof Error ? err.message : String(err),
      });
      if (shouldFailClosed) return "unavailable";
    }
  } else if (shouldFailClosed) {
    return "unavailable";
  }

  const memoryKey = `idemp:${key}`;
  const now = Date.now();
  const existing = inMemoryStore.get(memoryKey);

  if (existing && existing.resetAt > now) {
    return "duplicate"; // Already processed
  }

  pruneMemoryStoreIfNeeded(now);
  inMemoryStore.set(memoryKey, { count: 1, resetAt: now + ttlSeconds * 1000 });
  return "claimed";
}

export async function checkAndSetIdempotency(
  key: string,
  ttlSeconds: number = 86400,
  options?: { failClosed?: boolean; enforceInTest?: boolean }
): Promise<boolean> {
  const status = await checkAndSetIdempotencyStrict(key, ttlSeconds, options);
  return status === "claimed";
}

/**
 * Releases an idempotency lock when an operation fails with a transient 5xx error
 * so the caller can safely retry without being blocked for the full TTL.
 */
export async function releaseIdempotency(key: string): Promise<void> {
  if (!key) return;
  inMemoryStore.delete(`idemp:${key}`);
  if (isRedisConfigured && redis) {
    try {
      await redis.del(`arthax:idempotency:${key}`);
    } catch {
      // Non-blocking cleanup
    }
  }
}
