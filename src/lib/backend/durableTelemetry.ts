/**
 * Durable Cross-Instance Operational Telemetry backed by Upstash Redis.
 *
 * Bridges ephemeral per-isolate counters in `@/utils/telemetry` with global
 * persisted counters across Vercel serverless functions and background workers.
 * Never stores PII, amounts, narrations, or user IDs. Bounded by 1000ms timeout
 * so telemetry persistence failures never block financial requests.
 */

import * as redisModule from "@/utils/redis";
import type {
  CalculationOutcomeStatus,
  MarketDataFreshness,
  ParserOutcomeStatus,
} from "@/utils/telemetry";

const DURABLE_TELEMETRY_KEY = "arthax:ops_telemetry:v1";
const DURABLE_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days sliding window
const REDIS_OP_TIMEOUT_MS = 1000;

interface RedisHashClient {
  hincrby?: (key: string, field: string, increment: number) => Promise<number>;
  hset?: (key: string, kv: Record<string, string | number>) => Promise<number>;
  expire?: (key: string, seconds: number) => Promise<number>;
  hgetall?: (key: string) => Promise<Record<string, unknown> | null>;
}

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

async function withBoundedTimeout<T>(promise: Promise<T>, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    promise.catch(() => {});
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), REDIS_OP_TIMEOUT_MS);
      }),
    ]);
  } catch {
    return fallback;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function incrementDurableFields(increments: Record<string, number>): Promise<void> {
  const client = getRedisHashClient();
  if (!client || typeof client.hincrby !== "function") return;

  const ops: Promise<unknown>[] = [];
  for (const [field, delta] of Object.entries(increments)) {
    if (Number.isFinite(delta) && delta > 0) {
      ops.push(client.hincrby(DURABLE_TELEMETRY_KEY, field, Math.round(delta)));
    }
  }
  if (ops.length === 0) return;

  if (typeof client.hset === "function") {
    ops.push(client.hset(DURABLE_TELEMETRY_KEY, { last_updated_at: new Date().toISOString() }));
  }
  if (typeof client.expire === "function") {
    ops.push(client.expire(DURABLE_TELEMETRY_KEY, DURABLE_TTL_SECONDS));
  }

  await withBoundedTimeout(Promise.allSettled(ops), undefined);
}

export function emitDurableWorkerBatchTelemetry(summary: {
  claimed: number;
  completed: number;
  failed: number;
  recovered: number;
}): void {
  void incrementDurableFields({
    worker_batches_total: 1,
    worker_claimed_total: Math.max(0, summary.claimed),
    worker_completed_total: Math.max(0, summary.completed),
    worker_failed_total: Math.max(0, summary.failed),
    worker_recovered_total: Math.max(0, summary.recovered),
  });
}

export function emitDurableParserTelemetry(outcome: ParserOutcomeStatus): void {
  void incrementDurableFields({
    parser_total: 1,
    [`parser_${outcome}`]: 1,
  });
}

export function emitDurableCalculationTelemetry(outcome: CalculationOutcomeStatus): void {
  void incrementDurableFields({
    calc_total: 1,
    [`calc_${outcome}`]: 1,
  });
}

export function emitDurableMarketDataTelemetry(freshness: MarketDataFreshness): void {
  void incrementDurableFields({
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

  const raw = await withBoundedTimeout(client.hgetall(DURABLE_TELEMETRY_KEY), null);
  if (!raw || typeof raw !== "object") {
    return empty("redis_unavailable");
  }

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
