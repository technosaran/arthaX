import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { GET as calculationsGet } from "@/app/api/v1/calculations/[...path]/route";
import { GET as healthGet } from "@/app/api/health/route";

vi.mock("@/utils/auth", () => ({
  getAuthenticatedUser: vi.fn(),
}));

vi.mock("@/utils/supabase/admin", () => ({
  supabaseAdmin: {
    from: vi.fn().mockReturnValue({
      select: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue({ data: [{ id: "test" }], error: null }),
    }),
  },
}));

vi.mock("@/utils/redis", () => ({
  isRedisConfigured: false,
  redis: null,
}));

describe("Developer Observability & Admin Security Suite", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = {
      ...originalEnv,
      ADMIN_API_KEY: "secure-admin-key-99999",
      CRON_SECRET: "secure-cron-secret-11111",
      PYTHON_SERVICE_URL: "http://127.0.0.1:8000",
    };
  });

  describe("GET /api/v1/calculations/validation", () => {
    it("denies access with 403 Forbidden to regular non-admin authenticated users", async () => {
      const { getAuthenticatedUser } = await import("@/utils/auth");
      type AuthUser = import("@supabase/supabase-js").User;
      vi.mocked(getAuthenticatedUser).mockResolvedValueOnce({
        user: { id: "regular-user-uuid" } as unknown as AuthUser,
        userId: "regular-user-uuid",
        error: null,
      });

      const req = new NextRequest("http://localhost:3000/api/v1/calculations/validation");
      const res = await calculationsGet(req, { params: Promise.resolve({ path: ["validation"] }) });

      expect(res.status).toBe(403);
      const json = await res.json();
      expect(json.error.message || json.error).toContain("restricted to developer/admin access");
    });

    it("allows access to authorized admin using x-admin-key", async () => {
      const { getAuthenticatedUser } = await import("@/utils/auth");
      type AuthUser = import("@supabase/supabase-js").User;
      vi.mocked(getAuthenticatedUser).mockResolvedValueOnce({
        user: { id: "admin-user-uuid" } as unknown as AuthUser,
        userId: "admin-user-uuid",
        error: null,
      });

      // Mock fetch to Python calculation engine
      const originalFetch = global.fetch;
      global.fetch = vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            total_executed: 120,
            pass_rate_percent: 100.0,
            status: "healthy",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );

      const req = new NextRequest("http://localhost:3000/api/v1/calculations/validation", {
        headers: {
          "x-admin-key": "secure-admin-key-99999",
        },
      });

      const res = await calculationsGet(req, { params: Promise.resolve({ path: ["validation"] }) });
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.total_executed).toBe(120);

      global.fetch = originalFetch;
    });
  });

  describe("GET /api/v1/calculations/history", () => {
    it("scopes history query to requesting user_id for regular users", async () => {
      const { getAuthenticatedUser } = await import("@/utils/auth");
      type AuthUser = import("@supabase/supabase-js").User;
      vi.mocked(getAuthenticatedUser).mockResolvedValueOnce({
        user: { id: "user-456" } as unknown as AuthUser,
        userId: "user-456",
        error: null,
      });

      const originalFetch = global.fetch;
      let requestedUrl = "";
      global.fetch = vi.fn().mockImplementation((url: string) => {
        requestedUrl = url;
        return Promise.resolve({
          ok: true,
          json: async () => ({ history: [] }),
        });
      });

      // Regular user tries to query without user_id or with another user's id
      const req = new NextRequest("http://localhost:3000/api/v1/calculations/history?user_id=victim-user-999");
      const res = await calculationsGet(req, { params: Promise.resolve({ path: ["history"] }) });

      expect(res.status).toBe(200);
      // Verify that effective search was forced to user-456
      expect(requestedUrl).toContain("user_id=user-456");

      global.fetch = originalFetch;
    });
  });

  describe("GET /api/health", () => {
    it("reports system health status and isolates cron, internal_service, and admin privilege levels", async () => {
      process.env.ADMIN_API_KEY = "admin-health-secret-111";
      process.env.CRON_SECRET = "cron-health-secret-222";
      process.env.INTERNAL_SERVICE_KEY = "internal-health-secret-333";

      const originalFetch = global.fetch;
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          status: "healthy",
          ready: true,
          engine_provenance: "python_fastapi_afce",
        }),
      } as unknown as Response);

      try {
        const pubRes = await healthGet(new Request("http://localhost:3000/api/health"));
        expect(pubRes.status).toBe(200);
        const pubJson = await pubRes.json();
        expect(pubJson.success).toBe(true);
        expect(pubJson.status).toBe("ok");
        expect(pubJson.services).toBeUndefined();
        expect(pubJson.telemetry).toBeUndefined();
        expect(pubJson.workerQueue).toBeUndefined();

        // CRON_SECRET sees database/calculationEngine status, but cannot unlock admin integrations or internal latency diagnostics
        const cronRes = await healthGet(
          new Request("http://localhost:3000/api/health", {
            headers: { Authorization: "Bearer cron-health-secret-222" },
          })
        );
        expect(cronRes.status).toBe(200);
        const cronJson = await cronRes.json();
        expect(cronJson.services).toHaveProperty("database");
        expect(cronJson.services).toHaveProperty("calculationEngine");
        expect(cronJson.services).not.toHaveProperty("redis");
        expect(cronJson.services.database.latencyMs).toBeUndefined();
        expect(cronJson.telemetry).toBeUndefined();
        expect(cronJson.workerQueue).toBeUndefined();

        // INTERNAL_SERVICE_KEY gets latency diagnostics without admin integration disclosures
        const svcRes = await healthGet(
          new Request("http://localhost:3000/api/health", {
            headers: { "X-Internal-Service-Key": "internal-health-secret-333" },
          })
        );
        expect(svcRes.status).toBe(200);
        const svcJson = await svcRes.json();
        expect(typeof svcJson.services.database.latencyMs).toBe("number");
        expect(svcJson.services).not.toHaveProperty("redis");
        expect(svcJson.durableTelemetry).toBeUndefined();

        // ADMIN_API_KEY sees full privileged diagnostics
        const adminRes = await healthGet(
          new Request("http://localhost:3000/api/health", {
            headers: { "X-Admin-Key": "admin-health-secret-111" },
          })
        );
        expect(adminRes.status).toBe(200);
        const adminJson = await adminRes.json();
        expect(adminJson.accessLevel).toBe("admin");
        expect(adminJson.dependencyPolicy).toEqual({
          critical: ["database", "calculationEngine"],
          optional: ["redis", "telegram", "geminiAi"],
        });
        expect(adminJson.services).toHaveProperty("redis");
        expect(adminJson.services).toHaveProperty("telegram");
        expect(adminJson.services).toHaveProperty("geminiAi");
        expect(adminJson.telemetry).toHaveProperty("worker");
        expect(adminJson.telemetry).toHaveProperty("parser");
        expect(adminJson.telemetry).toHaveProperty("calculations");
        expect(adminJson.telemetry).toHaveProperty("marketData");
        expect(adminJson.workerQueue).toBeDefined();
        expect(adminJson.durableTelemetry).toEqual(
          expect.objectContaining({ durable: false, scope: "redis_unconfigured" })
        );
      } finally {
        global.fetch = originalFetch;
      }
    });

    it("fails closed (503) on critical database/Python failures, degrades on optional Redis outage, and succeeds when optional services are disabled", async () => {
      process.env.ADMIN_API_KEY = "admin-health-secret-111";
      process.env.CRON_SECRET = "cron-health-secret-222";
      delete process.env.TELEGRAM_BOT_TOKEN;
      delete process.env.GEMINI_API_KEY;

      const originalFetch = global.fetch;
      const supabaseAdminMod = await import("@/utils/supabase/admin");
      const redisMock = await import("@/utils/redis");
      const mutableRedis = redisMock as unknown as {
        isRedisConfigured: boolean;
        redis: { ping?: () => Promise<string>; hgetall?: () => Promise<Record<string, unknown>> } | null;
      };

      const healthyFetch = () =>
        vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          json: async () => ({
            status: "healthy",
            ready: true,
            engine_provenance: "python_fastapi_afce",
          }),
        } as unknown as Response);

      try {
        // 1. Optional integrations disabled + DB & Python healthy -> 200 ok
        mutableRedis.isRedisConfigured = false;
        mutableRedis.redis = null;
        global.fetch = healthyFetch();
        const optDisabledRes = await healthGet(
          new Request("http://localhost:3000/api/health", {
            headers: { "X-Admin-Key": "admin-health-secret-111" },
          }),
        );
        expect(optDisabledRes.status).toBe(200);
        const optDisabledJson = await optDisabledRes.json();
        expect(optDisabledJson.success).toBe(true);
        expect(optDisabledJson.status).toBe("ok");
        expect(optDisabledJson.services.redis.status).toBe("disabled");
        expect(optDisabledJson.services.telegram.status).toBe("disabled");
        expect(optDisabledJson.services.geminiAi.status).toBe("disabled");

        // 2. Redis failure while critical services are healthy -> 200 degraded (partial outage)
        mutableRedis.isRedisConfigured = true;
        mutableRedis.redis = {
          ping: async () => {
            throw new Error("redis://secret:pwd@internal-host:6379 ECONNREFUSED");
          },
          hgetall: async () => ({}),
        };
        global.fetch = healthyFetch();
        const redisOutageRes = await healthGet(
          new Request("http://localhost:3000/api/health", {
            headers: { "X-Admin-Key": "admin-health-secret-111" },
          }),
        );
        expect(redisOutageRes.status).toBe(200);
        const redisOutageJson = await redisOutageRes.json();
        expect(redisOutageJson.success).toBe(true);
        expect(redisOutageJson.status).toBe("degraded");
        expect(redisOutageJson.services.redis.status).toBe("unhealthy");
        expect(redisOutageJson.services.redis.error).toBe("Redis ping failed");
        expect(JSON.stringify(redisOutageJson)).not.toContain("internal-host");
        expect(JSON.stringify(redisOutageJson)).not.toContain("secret:pwd");

        // Cron caller on partial Redis outage still sees degraded without admin integration leakage
        global.fetch = healthyFetch();
        const cronPartialRes = await healthGet(
          new Request("http://localhost:3000/api/health", {
            headers: { Authorization: "Bearer cron-health-secret-222" },
          }),
        );
        expect(cronPartialRes.status).toBe(200);
        const cronPartialJson = await cronPartialRes.json();
        expect(cronPartialJson.status).toBe("degraded");
        expect(cronPartialJson.services.redis).toBeUndefined();

        // 3. Python critical dependency failure -> 503 degraded, success=false
        mutableRedis.isRedisConfigured = false;
        mutableRedis.redis = null;
        global.fetch = vi.fn().mockRejectedValue(new Error("http://py.internal:8000 connect failed"));
        const pyFailRes = await healthGet(
          new Request("http://localhost:3000/api/health", {
            headers: { Authorization: "Bearer cron-health-secret-222" },
          }),
        );
        expect(pyFailRes.status).toBe(503);
        const pyFailJson = await pyFailRes.json();
        expect(pyFailJson.success).toBe(false);
        expect(pyFailJson.status).toBe("degraded");
        expect(pyFailJson.services.calculationEngine.status).toBe("unreachable");
        expect(JSON.stringify(pyFailJson)).not.toContain("py.internal");

        // 4. Database critical dependency failure -> 503 unhealthy, success=false
        global.fetch = healthyFetch();
        const origFrom = supabaseAdminMod.supabaseAdmin.from.bind(supabaseAdminMod.supabaseAdmin);
        const dbSpy = vi.spyOn(supabaseAdminMod.supabaseAdmin, "from").mockImplementation(((table: string) => {
          if (table === "user_settings") {
            return {
              select: () => ({
                limit: async () => ({
                  data: null,
                  error: { message: "postgres://admin:topsecret@db.internal:5432 failed" },
                }),
              }),
            } as unknown as ReturnType<typeof supabaseAdminMod.supabaseAdmin.from>;
          }
          return origFrom(table as never);
        }) as unknown as typeof supabaseAdminMod.supabaseAdmin.from);

        try {
          const dbFailRes = await healthGet(
            new Request("http://localhost:3000/api/health", {
              headers: { "X-Admin-Key": "admin-health-secret-111" },
            }),
          );
          expect(dbFailRes.status).toBe(503);
          const dbFailJson = await dbFailRes.json();
          expect(dbFailJson.success).toBe(false);
          expect(dbFailJson.status).toBe("unhealthy");
          expect(dbFailJson.services.database.status).toBe("unhealthy");
          expect(dbFailJson.services.database.error).toBe("Database check failed");
          expect(JSON.stringify(dbFailJson)).not.toContain("topsecret");
          expect(JSON.stringify(dbFailJson)).not.toContain("db.internal");
        } finally {
          dbSpy.mockRestore();
          vi.restoreAllMocks();
        }
      } finally {
        mutableRedis.isRedisConfigured = false;
        mutableRedis.redis = null;
        global.fetch = originalFetch;
      }
    });
  });

  describe("Operational telemetry collector", () => {
    it("records worker batch, parser outcomes, calculation failures, and market-data freshness without PII", async () => {
      const {
        recordWorkerBatchTelemetry,
        recordParserTelemetry,
        recordCalculationTelemetry,
        recordMarketDataTelemetry,
        getOperationalTelemetrySnapshot,
        resetOperationalTelemetryForTests,
      } = await import("@/utils/telemetry");

      resetOperationalTelemetryForTests();

      recordWorkerBatchTelemetry({
        workerId: "outbox-worker-abc",
        correlationId: "req_outbox_123",
        claimed: 4,
        completed: 3,
        failed: 1,
        recovered: 1,
        durationMs: 145,
      });
      recordParserTelemetry({ outcome: "reconciled", fileType: "pdf", durationMs: 320 });
      recordParserTelemetry({ outcome: "quarantined", fileType: "pdf", durationMs: 280 });
      recordCalculationTelemetry({ outcome: "python_ok", durationMs: 42 });
      recordCalculationTelemetry({ outcome: "ts_fallback", durationMs: 18 });
      recordCalculationTelemetry({ outcome: "failed_503", durationMs: 500 });
      recordMarketDataTelemetry({ provider: "yahoo_finance", freshness: "live", providerLatencyMs: 95 });
      recordMarketDataTelemetry({ provider: "quote_fallback", freshness: "stale" });

      const snap = getOperationalTelemetrySnapshot();
      expect(snap.worker.batchesTotal).toBe(1);
      expect(snap.worker.completedTotal).toBe(3);
      expect(snap.worker.recoveredTotal).toBe(1);
      expect(snap.worker.recentBatches[0].correlationId).toBe("req_outbox_123");
      expect(snap.parser.successRatePercent).toBe(50);
      expect(snap.parser.byFileType.pdf).toEqual({ total: 2, reconciled: 1, quarantined: 1, failed: 0 });
      expect(snap.calculations.total).toBe(3);
      expect(snap.calculations.tsFallback).toBe(1);
      expect(snap.calculations.failed503).toBe(1);
      expect(snap.marketData.freshRatePercent).toBe(50);
      expect(snap.marketData.avgProviderLatencyMs).toBe(95);
    });

    it("persists cross-instance durable telemetry into Redis hash counters and aggregates snapshots cleanly", async () => {
      const store: Record<string, string> = {};
      const redisMock = await import("@/utils/redis");
      const mutableMock = redisMock as unknown as {
        isRedisConfigured: boolean;
        redis: {
          hincrby: (key: string, field: string, inc: number) => Promise<number>;
          hset: (key: string, kv: Record<string, string | number>) => Promise<number>;
          expire: (key: string, sec: number) => Promise<number>;
          hgetall: (key: string) => Promise<Record<string, unknown> | null>;
        } | null;
      };
      mutableMock.isRedisConfigured = true;
      mutableMock.redis = {
        hincrby: async (_k, field, inc) => {
          const next = Number(store[field] ?? 0) + inc;
          store[field] = String(next);
          return next;
        },
        hset: async (_k, kv) => {
          for (const [k, v] of Object.entries(kv)) store[k] = String(v);
          return Object.keys(kv).length;
        },
        expire: async () => 1,
        hgetall: async () => ({ ...store }),
      };

      try {
        const {
          emitDurableWorkerBatchTelemetry,
          emitDurableParserTelemetry,
          emitDurableCalculationTelemetry,
          emitDurableMarketDataTelemetry,
          getDurableOperationalTelemetrySnapshot,
        } = await import("@/lib/backend/durableTelemetry");

        emitDurableWorkerBatchTelemetry({ claimed: 5, completed: 4, failed: 1, recovered: 1 });
        emitDurableParserTelemetry("reconciled");
        emitDurableParserTelemetry("failed");
        emitDurableCalculationTelemetry("python_ok");
        emitDurableCalculationTelemetry("failed_503");
        emitDurableMarketDataTelemetry("stale");

        await new Promise((r) => setTimeout(r, 20));
        const durable = await getDurableOperationalTelemetrySnapshot();

        expect(durable.durable).toBe(true);
        expect(durable.scope).toBe("redis_global");
        expect(durable.worker).toEqual({
          batchesTotal: 1,
          claimedTotal: 5,
          completedTotal: 4,
          failedTotal: 1,
          recoveredTotal: 1,
        });
        expect(durable.parser).toEqual({ total: 2, reconciled: 1, quarantined: 0, failed: 1 });
        expect(durable.calculations.pythonOk).toBe(1);
        expect(durable.calculations.failed503).toBe(1);
        expect(durable.marketData.stale).toBe(1);
      } finally {
        mutableMock.isRedisConfigured = false;
        mutableMock.redis = null;
      }
    });

    it("executes atomic Lua eval with 30-day TTL, pipeline fallback, strict sequential order, concurrent increments, timeouts, and dropped/failed counters without breaking callers", async () => {
      const { resetOperationalTelemetryForTests, getOperationalTelemetrySnapshot } = await import("@/utils/telemetry");
      const redisMock = await import("@/utils/redis");
      const mutableMock = redisMock as unknown as {
        isRedisConfigured: boolean;
        redis: Record<string, unknown> | null;
      };

      const {
        DURABLE_TELEMETRY_KEY,
        DURABLE_TTL_SECONDS,
        emitDurableParserTelemetry,
        emitDurableCalculationTelemetry,
        emitDurableWorkerBatchTelemetry,
        flushDurableTelemetry,
      } = await import("@/lib/backend/durableTelemetry");

      // 1. Redis unconfigured -> increments attempted & dropped, never throws
      resetOperationalTelemetryForTests();
      mutableMock.isRedisConfigured = false;
      mutableMock.redis = null;
      await expect(emitDurableParserTelemetry("reconciled")).resolves.toBeUndefined();
      let snap = getOperationalTelemetrySnapshot();
      expect(snap.durableDelivery.attempted).toBe(1);
      expect(snap.durableDelivery.succeeded).toBe(0);
      expect(snap.durableDelivery.dropped).toBe(1);
      expect(snap.durableDelivery.lastFailureReason).toBe("redis_unconfigured");

      try {
        // 2. Atomic Lua eval path -> verifies keys, 30d TTL, concurrent increments, and zero PII in ARGV
        resetOperationalTelemetryForTests();
        const evalCalls: Array<{ script: string; keys: string[]; args: (string | number)[] }> = [];
        mutableMock.isRedisConfigured = true;
        mutableMock.redis = {
          eval: async (script: string, keys: string[], args: (string | number)[]) => {
            evalCalls.push({ script, keys, args });
            return 1;
          },
          hgetall: async () => ({}),
        };

        await Promise.all([
          emitDurableParserTelemetry("reconciled"),
          emitDurableParserTelemetry("quarantined"),
          emitDurableCalculationTelemetry("python_ok"),
          emitDurableWorkerBatchTelemetry({ claimed: 3, completed: 3, failed: 0, recovered: 0 }),
        ]);
        await flushDurableTelemetry();

        expect(evalCalls).toHaveLength(4);
        for (const call of evalCalls) {
          expect(call.keys).toEqual([DURABLE_TELEMETRY_KEY]);
          expect(call.args[0]).toBe(DURABLE_TTL_SECONDS);
          expect(call.script).toContain("EXPIRE");
          const serializedArgs = JSON.stringify(call.args);
          expect(serializedArgs).not.toMatch(/user_id|amount|balance|account/i);
        }
        snap = getOperationalTelemetrySnapshot();
        expect(snap.durableDelivery.attempted).toBe(4);
        expect(snap.durableDelivery.succeeded).toBe(4);
        expect(snap.durableDelivery.failed).toBe(0);
        expect(snap.durableDelivery.dropped).toBe(0);

        // 3. Pipeline fallback -> guarantees HINCRBY before HSET before EXPIRE(30d) inside one exec()
        resetOperationalTelemetryForTests();
        const pipelineOps: string[] = [];
        mutableMock.redis = {
          pipeline: () => ({
            hincrby: (_k: string, field: string, inc: number) => {
              pipelineOps.push(`hincrby:${field}:${inc}`);
            },
            hset: (_k: string, kv: Record<string, unknown>) => {
              pipelineOps.push(`hset:${Object.keys(kv).join(",")}`);
            },
            expire: (_k: string, ttl: number) => {
              pipelineOps.push(`expire:${ttl}`);
            },
            exec: async () => {
              pipelineOps.push("exec");
              return [];
            },
          }),
        };

        await emitDurableCalculationTelemetry("ts_fallback");
        expect(pipelineOps).toEqual([
          "hincrby:calc_total:1",
          "hincrby:calc_ts_fallback:1",
          "hset:last_updated_at",
          `expire:${DURABLE_TTL_SECONDS}`,
          "exec",
        ]);
        expect(getOperationalTelemetrySnapshot().durableDelivery.succeeded).toBe(1);

        // 4. Sequential fallback -> strictly creates key via HINCRBY before HSET and EXPIRE
        resetOperationalTelemetryForTests();
        const seqOps: string[] = [];
        let keyExists = false;
        mutableMock.redis = {
          hincrby: async (_k: string, field: string) => {
            keyExists = true;
            seqOps.push(`hincrby:${field}`);
            return 1;
          },
          hset: async () => {
            expect(keyExists).toBe(true);
            seqOps.push("hset");
            return 1;
          },
          expire: async (_k: string, ttl: number) => {
            expect(keyExists).toBe(true);
            seqOps.push(`expire:${ttl}`);
            return 1;
          },
        };
        await emitDurableParserTelemetry("reconciled");
        expect(seqOps[0]).toMatch(/^hincrby:/);
        expect(seqOps[seqOps.length - 2]).toBe("hset");
        expect(seqOps[seqOps.length - 1]).toBe(`expire:${DURABLE_TTL_SECONDS}`);

        // 5. Failed Redis write -> increments failed + dropped without throwing
        resetOperationalTelemetryForTests();
        mutableMock.redis = {
          eval: async () => {
            throw new Error("UPSTASH_READONLY");
          },
        };
        await expect(emitDurableParserTelemetry("failed")).resolves.toBeUndefined();
        snap = getOperationalTelemetrySnapshot();
        expect(snap.durableDelivery.failed).toBe(1);
        expect(snap.durableDelivery.dropped).toBe(1);
        expect(snap.durableDelivery.lastFailureReason).toBe("redis_write_error");

        // 6. Bounded timeout -> settles cleanly after 1000ms limit without hanging callers
        vi.useFakeTimers();
        try {
          resetOperationalTelemetryForTests();
          mutableMock.redis = {
            eval: () => new Promise(() => {}), // never settles
          };
          const writePromise = emitDurableCalculationTelemetry("failed_503");
          await vi.advanceTimersByTimeAsync(1050);
          await expect(writePromise).resolves.toBeUndefined();
          snap = getOperationalTelemetrySnapshot();
          expect(snap.durableDelivery.failed).toBe(1);
          expect(snap.durableDelivery.dropped).toBe(1);
          expect(snap.durableDelivery.lastFailureReason).toBe("redis_timeout");
        } finally {
          vi.useRealTimers();
        }
      } finally {
        mutableMock.isRedisConfigured = false;
        mutableMock.redis = null;
      }
    });
  });

  describe("StructuredLogger secret & PII redaction", () => {
    it("redacts deep nested secrets, circular objects, JSON-quoted tokens, Kite credentials, PANs, and Telegram bot tokens", async () => {
      const { logger } = await import("@/utils/logger");
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const circular: Record<string, unknown> = {
        nested: { deep: { veryDeep: { tooDeep: { level5: { access_token: "ya29.supersecret" } } } } },
        company: "HDFC Bank",
        pan: "ABCDE1234F",
        rawLine: 'Authorization: token myapikey:myaccesstoken {"refresh_token":"1//0abc"} https://api.telegram.org/bot123456:ABCDEF_ghijklmno1234567/sendMessage PAN ABCDE1234F',
      };
      circular.self = circular;

      logger.error("Failed sync", "ObservabilityTest", new Error("Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig"), circular);

      expect(errSpy).toHaveBeenCalledTimes(1);
      const formatted = String(errSpy.mock.calls[0][0]);
      expect(formatted).not.toContain("ya29.supersecret");
      expect(formatted).not.toContain("ABCDE1234F");
      expect(formatted).not.toContain("myaccesstoken");
      expect(formatted).not.toContain("1//0abc");
      expect(formatted).not.toContain("ABCDEF_ghijklmno1234567");
      expect(formatted).not.toContain("eyJhbGciOiJIUzI1NiJ9");
      expect(formatted).toContain("HDFC Bank");
      expect(formatted).toContain("[REDACTED]");
      expect(formatted).toContain("[REDACTED_PAN]");
      expect(formatted).toContain("/bot[REDACTED]/");
      errSpy.mockRestore();
    });

    it("serializes plain PostgREST/database error objects safely without [object Object] while redacting tokens", async () => {
      const { logger } = await import("@/utils/logger");
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      logger.error("RPC failed", "WorkspaceWipe", {
        code: "42P01",
        message: 'relation "public.missing_table" does not exist',
        access_token: "secret-leak-123",
      });

      expect(errSpy).toHaveBeenCalledTimes(1);
      const formatted = String(errSpy.mock.calls[0][0]);
      expect(formatted).not.toContain("[object Object]");
      expect(formatted).not.toContain("secret-leak-123");
      expect(formatted).toContain('"code":"42P01"');
      expect(formatted).toContain('"access_token":"[REDACTED]"');
      errSpy.mockRestore();
    });

    it("evaluates actionable alerts for backups, Redis, Python engine overload, statement imports, reconciliation, FX, and API 5xx and precaches offline.js", async () => {
      const fs = await import("fs");
      const path = await import("path");
      const swSrc = fs.readFileSync(path.resolve(process.cwd(), "public/sw.js"), "utf8");
      expect(swSrc).toContain("'/offline.js'");

      const {
        resetOperationalTelemetryForTests,
        recordBackupAlertTelemetry,
        recordParserTelemetry,
        recordReconciliationTelemetry,
        recordMarketDataTelemetry,
        recordApiFailureTelemetry,
        evaluateOperationalAlerts,
      } = await import("@/utils/telemetry");

      resetOperationalTelemetryForTests();
      recordBackupAlertTelemetry({
        failedBackups: 1,
        missedSchedules: 1,
        failedRestoreVerifications: 1,
      });
      recordParserTelemetry({ outcome: "failed", fileType: "pdf", durationMs: 10 });
      recordReconciliationTelemetry(2, 1);
      for (let i = 0; i < 5; i++) {
        recordMarketDataTelemetry({ provider: "fx", freshness: "stale", providerLatencyMs: 5 });
        recordApiFailureTelemetry(502, "/api/v1/analytics");
      }

      const alerts = evaluateOperationalAlerts({
        redisUnhealthy: true,
        pythonUnhealthy: true,
        pythonConsecutiveFailures: 4,
      });
      const codes = alerts.map((a) => a.code);
      expect(codes).toEqual(
        expect.arrayContaining([
          "FAILED_BACKUPS",
          "MISSED_BACKUP_SCHEDULE",
          "FAILED_RESTORE_VERIFICATION",
          "REDIS_OUTAGE",
          "PYTHON_ENGINE_OVERLOAD",
          "FAILED_STATEMENT_IMPORTS",
          "RECONCILIATION_ERRORS",
          "STALE_FX_INPUTS",
          "REPEATED_API_FAILURES",
        ])
      );
      resetOperationalTelemetryForTests();
    });
  });
});
