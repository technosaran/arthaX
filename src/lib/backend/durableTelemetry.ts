/**
 * Durable Cross-Instance Operational Telemetry backed by Upstash Redis.
 *
 * Design guarantees:
 * 1. Atomic Ordering & Sliding 30-Day TTL:
 *    - Uses Redis Lua (`eval`) when supported, or Redis `multi()`/`pipeline()`,
 *      or strictly sequential `HINCRBY -> HSET -> EXPIRE` so the hash is always
 *      created before TTL assignment and EXPIRE is applied on every write.
 * 2. Serverless Lifecycle Safety:
 *    - Registers every durable write with Next.js `after()` when executing inside
 *      an App Router request scope so Vercel keeps the invocation alive after
 *      sending the HTTP response without blocking user latency.
 *    - Tracks all in-flight promises (`flushDurableTelemetry`) so cron/worker
 *      handlers and tests can await bounded completion cleanly.
 * 3. Bounded & Non-Breaking:
 *    - Bounded by a 1000ms timeout and swallows Redis transport errors so
 *      telemetry failures never fail financial transactions.
 *    - Emits explicit `durableDelivery` counters (`attempted`, `succeeded`,
 *      `failed`, `dropped`) into `@/utils/telemetry`.
 *    - Privacy-safe: stores aggregate operational integers only (never user IDs,
 *      amounts, narrations, or account details).
 */

import { after } from "next/server";
import * as redisModule from "@/utils/redis";
import {
  recordDurableDeliveryAttempt,
  recordDurableDeliveryDropped,
  recordDurableDeliveryFailure,
  recordDurableDeliverySuccess,
  recordRedisCommandTelemetry,
  type CalculationOutcomeStatus,
  type MarketDataFreshness,
  type ParserOutcomeStatus,
} from "@/utils/telemetry";

export const DURABLE_TELEMETRY_KEY = "arthax:ops_telemetry:v1";
export const DURABLE_TTL_SECONDS = 60 * 60 * 24 * 30; // 30-day rolling window
const REDIS_OP_TIMEOUT_MS = 1000;

const ATOMIC_INCREMENT_LUA = `
local key = KEYS[1]
local ttl = tonumber(ARGV[1])
local ts = ARGV[2]
for i = 3, #ARGV, 2 do
  local field = ARGV[i]
  local inc = tonumber(ARGV[i + 1])
  if field and inc and inc > 0 then
    redis.call('HINCRBY', key, field, inc)
  end
end
redis.call('HSET', key, 'last_updated_at', ts)
redis.call('EXPIRE', key, ttl)
return 1
`.trim();

interface RedisBatchChain {
  hincrby: (key: string, field: string, increment: number) => unknown;
  hset: (key: string, kv: Record<string, string | number>) => unknown;
  expire: (key: string, seconds: number) => unknown;
  exec: () => Promise<unknown>;
}

interface RedisHashClient {
  eval?: (script: string, keys: string[], args: (string | number)[]) => Promise<unknown>;
  multi?: () => RedisBatchChain;
  pipeline?: () => RedisBatchChain;
  hincrby?: (key: string, field: string, increment: number) => Promise<number>;
  hset?: (key: string, kv: Record<string, string | number>) => Promise<number>;
  expire?: (key: string, seconds: number) => Promise<number>;
  hgetall?: (key: string) => Promise<Record<string, unknown> | null>;
}

const inFlightWrites = new Set<Promise<void>>();

function getRedisHashClient(): RedisHashClient | null {
  try {
    const mod = redisModule as unknown as {
      isRedisConfigured?: boolean;
      redis?: RedisHashClient | null;
    };
    if (!mod?.isRedisConfigured || !mod?.redis) return null;
    return mod.redis;
  } catch {
    return null;
  }
}

async function runBoundedRedisOp<T>(
  promise: Promise<T>,
  timeoutMs: number = REDIS_OP_TIMEOUT_MS,
): Promise<{ status: "ok"; value: T } | { status: "timeout" } | { status: "error" }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const wrapped = promise.then(
      (value) => ({ status: "ok" as const, value }),
      () => ({ status: "error" as const }),
    );
    const timeoutPromise = new Promise<{ status: "timeout" }>((resolve) => {
      timer = setTimeout(() => resolve({ status: "timeout" }), timeoutMs);
    });
    return await Promise.race([wrapped, timeoutPromise]);
  } catch {
    return { status: "error" };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function executeAtomicIncrement(
  client: RedisHashClient,
  sanitizedPairs: Array<[string, number]>,
): Promise<void> {
  const nowIso = new Date().toISOString();

  if (typeof client.eval === "function") {
    recordRedisCommandTelemetry("durable_telemetry_eval", 1);
    const args: (string | number)[] = [DURABLE_TTL_SECONDS, nowIso];
    for (const [field, delta] of sanitizedPairs) {
      args.push(field, delta);
    }
    await client.eval(ATOMIC_INCREMENT_LUA, [DURABLE_TELEMETRY_KEY], args);
    return;
  }

  const chainFactory =
    typeof client.multi === "function"
      ? client.multi.bind(client)
      : typeof client.pipeline === "function"
        ? client.pipeline.bind(client)
        : null;

  if (chainFactory) {
    recordRedisCommandTelemetry("durable_telemetry_pipe", sanitizedPairs.length + 2);
    const chain = chainFactory();
    for (const [field, delta] of sanitizedPairs) {
      chain.hincrby(DURABLE_TELEMETRY_KEY, field, delta);
    }
    chain.hset(DURABLE_TELEMETRY_KEY, { last_updated_at: nowIso });
    chain.expire(DURABLE_TELEMETRY_KEY, DURABLE_TTL_SECONDS);
    await chain.exec();
    return;
  }

  if (typeof client.hincrby !== "function") {
    throw new Error("redis_missing_hincrby");
  }

  recordRedisCommandTelemetry("durable_telemetry_seq", sanitizedPairs.length + 2);

  // Fallback for minimal clients without Lua or pipelines: strictly create/increment
  // fields first, update timestamp, then guarantee EXPIRE is applied on existing key.
  await Promise.all(
    sanitizedPairs.map(([field, delta]) => client.hincrby!(DURABLE_TELEMETRY_KEY, field, delta)),
  );
  if (typeof client.hset === "function") {
    await client.hset(DURABLE_TELEMETRY_KEY, { last_updated_at: nowIso });
  }
  if (typeof client.expire === "function") {
    await client.expire(DURABLE_TELEMETRY_KEY, DURABLE_TTL_SECONDS);
  }
}

function scheduleDurableWrite(increments: Record<string, number>): Promise<void> {
  recordDurableDeliveryAttempt();

  const sanitizedPairs: Array<[string, number]> = [];
  for (const [field, rawDelta] of Object.entries(increments)) {
    const delta = Math.round(rawDelta);
    if (Number.isFinite(delta) && delta > 0) {
      sanitizedPairs.push([field, delta]);
    }
  }
  if (sanitizedPairs.length === 0) {
    recordDurableDeliveryDropped("invalid_increments");
    return Promise.resolve();
  }

  const client = getRedisHashClient();
  if (!client) {
    recordDurableDeliveryDropped("redis_unconfigured");
    return Promise.resolve();
  }

  const task = (async () => {
    const res = await runBoundedRedisOp(executeAtomicIncrement(client, sanitizedPairs));
    if (res.status === "ok") {
      recordDurableDeliverySuccess();
    } else if (res.status === "timeout") {
      recordDurableDeliveryFailure("redis_timeout");
      recordDurableDeliveryDropped("redis_timeout");
    } else {
      recordDurableDeliveryFailure("redis_write_error");
      recordDurableDeliveryDropped("redis_write_error");
    }
  })().finally(() => {
    inFlightWrites.delete(task);
  });

  inFlightWrites.add(task);

  try {
    after(() => task);
  } catch {
    // Expected outside a Next.js App Router request lifecycle (e.g. Vitest or CLI scripts);
    // `inFlightWrites` retains the handle so callers/tests can await or flush cleanly.
  }

  return task;
}

export async function flushDurableTelemetry(timeoutMs: number = 1500): Promise<void> {
  if (inFlightWrites.size === 0) return;
  await runBoundedRedisOp(Promise.allSettled(Array.from(inFlightWrites)), timeoutMs);
}

export function emitDurableWorkerBatchTelemetry(summary: {
  claimed: number;
  completed: number;
  failed: number;
  recovered: number;
}): Promise<void> {
  return scheduleDurableWrite({
    worker_batches_total: 1,
    worker_claimed_total: Math.max(0, summary.claimed),
    worker_completed_total: Math.max(0, summary.completed),
    worker_failed_total: Math.max(0, summary.failed),
    worker_recovered_total: Math.max(0, summary.recovered),
  });
}

export function emitDurableParserTelemetry(outcome: ParserOutcomeStatus): Promise<void> {
  return scheduleDurableWrite({
    parser_total: 1,
    [`parser_${outcome}`]: 1,
  });
}

export function emitDurableCalculationTelemetry(outcome: CalculationOutcomeStatus): Promise<void> {
  return scheduleDurableWrite({
    calc_total: 1,
    [`calc_${outcome}`]: 1,
  });
}

export function emitDurableMarketDataTelemetry(freshness: MarketDataFreshness): Promise<void> {
  return scheduleDurableWrite({
    market_total: 1,
    [`market_${freshness}`]: 1,
  });
}

export interface DurableTelemetrySnapshot {
  durable: boolean;
  scope: "redis_global" | "redis_unconfigured" | "redis_unavailable";
  lastUpdatedAt: string | null;
  worker: {
    batchesTotal: number;
    claimedTotal: number;
    completedTotal: number;
    failedTotal: number;
    recoveredTotal: number;
  };
  parser: {
    total: number;
    reconciled: number;
    quarantined: number;
    failed: number;
  };
  calculations: {
    total: number;
    pythonOk: number;
    tsFallback: number;
    pythonError4xx: number;
    failed503: number;
  };
  marketData: {
    total: number;
    live: number;
    cached: number;
    stale: number;
    unavailable: number;
  };
}

function toCount(raw: Record<string, unknown>, field: string): number {
  const n = Number(raw[field] ?? 0);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : 0;
}

export async function getDurableOperationalTelemetrySnapshot(): Promise<DurableTelemetrySnapshot> {
  const empty = (scope: DurableTelemetrySnapshot["scope"]): DurableTelemetrySnapshot => ({
    durable: false,
    scope,
    lastUpdatedAt: null,
    worker: { batchesTotal: 0, claimedTotal: 0, completedTotal: 0, failedTotal: 0, recoveredTotal: 0 },
    parser: { total: 0, reconciled: 0, quarantined: 0, failed: 0 },
    calculations: { total: 0, pythonOk: 0, tsFallback: 0, pythonError4xx: 0, failed503: 0 },
    marketData: { total: 0, live: 0, cached: 0, stale: 0, unavailable: 0 },
  });

  const client = getRedisHashClient();
  if (!client || typeof client.hgetall !== "function") {
    return empty("redis_unconfigured");
  }

  const res = await runBoundedRedisOp(client.hgetall(DURABLE_TELEMETRY_KEY));
  if (res.status !== "ok" || !res.value || typeof res.value !== "object") {
    return empty("redis_unavailable");
  }
  const raw = res.value;

  return {
    durable: true,
    scope: "redis_global",
    lastUpdatedAt: typeof raw.last_updated_at === "string" ? raw.last_updated_at : null,
    worker: {
      batchesTotal: toCount(raw, "worker_batches_total"),
      claimedTotal: toCount(raw, "worker_claimed_total"),
      completedTotal: toCount(raw, "worker_completed_total"),
      failedTotal: toCount(raw, "worker_failed_total"),
      recoveredTotal: toCount(raw, "worker_recovered_total"),
    },
    parser: {
      total: toCount(raw, "parser_total"),
      reconciled: toCount(raw, "parser_reconciled"),
      quarantined: toCount(raw, "parser_quarantined"),
      failed: toCount(raw, "parser_failed"),
    },
    calculations: {
      total: toCount(raw, "calc_total"),
      pythonOk: toCount(raw, "calc_python_ok"),
      tsFallback: toCount(raw, "calc_ts_fallback"),
      pythonError4xx: toCount(raw, "calc_python_error_4xx"),
      failed503: toCount(raw, "calc_failed_503"),
    },
    marketData: {
      total: toCount(raw, "market_total"),
      live: toCount(raw, "market_live"),
      cached: toCount(raw, "market_cached"),
      stale: toCount(raw, "market_stale"),
      unavailable: toCount(raw, "market_unavailable"),
    },
  };
}
