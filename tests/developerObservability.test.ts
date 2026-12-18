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
  });
});
