import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

const { mockGetAuthenticatedUser, mockRateLimit, mockSupabaseFrom } = vi.hoisted(() => ({
  mockGetAuthenticatedUser: vi.fn(),
  mockRateLimit: vi.fn(),
  mockSupabaseFrom: vi.fn(),
}));

vi.mock("@/utils/auth", () => ({
  getAuthenticatedUser: mockGetAuthenticatedUser,
}));

vi.mock("@/utils/rateLimit", () => ({
  rateLimit: mockRateLimit,
}));

vi.mock("@/utils/supabase/admin", () => ({
  supabaseAdmin: {
    from: mockSupabaseFrom,
  },
}));

vi.mock("@/utils/redis", () => ({
  isRedisConfigured: false,
  redis: null,
}));

import * as pythonService from "@/utils/pythonService";
import { logger } from "@/utils/logger";
import { GET as calcGet, POST as calcPost } from "@/app/api/v1/calculations/[...path]/route";
import { GET as healthGet } from "@/app/api/health/route";

describe("Cross-Domain Calculation Bridge & Health Reliability", () => {
  const userId = "11111111-1111-4111-8111-111111111111";
  const originalFetch = global.fetch;
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.restoreAllMocks();
    pythonService.resetPythonServiceHealthStatsForTests();
    process.env = {
      ...originalEnv,
      PYTHON_SERVICE_URL: "http://127.0.0.1:8000",
      ADMIN_API_KEY: "test-admin-key-123456",
      INTERNAL_SERVICE_KEY: "test-internal-key-123456",
      CRON_SECRET: "test-cron-secret-123456",
    };

    mockGetAuthenticatedUser.mockResolvedValue({
      user: { id: userId },
      userId,
      error: null,
    });
    mockRateLimit.mockResolvedValue({ success: true, limit: 60, remaining: 59, reset: 60 });
    mockSupabaseFrom.mockReturnValue({
      select: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue({ data: [{ id: "ok" }], error: null }),
    });
  });

  afterEach(() => {
    global.fetch = originalFetch;
    process.env = { ...originalEnv };
  });

  describe("GET /api/v1/calculations/health", () => {
    it("reports healthy Python provenance when Python readiness check succeeds", async () => {
      global.fetch = vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status: "healthy",
            ready: true,
            engine: "ArthaX Financial Calculation Engine (AFCE)",
            engine_provenance: "python_fastapi_afce",
            version: "2.2.0",
            active_modules: ["ExpenseEngine", "NetWorthEngine", "TaxEngine"],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );

      const res = await calcGet(new NextRequest("http://localhost:3000/api/v1/calculations/health"), {
        params: Promise.resolve({ path: ["health"] }),
      });
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.status).toBe("healthy");
      expect(json.configured).toBe(true);
      expect(json.reachable).toBe(true);
      expect(json.healthy).toBe(true);
      expect(json.ready).toBe(true);
      expect(json.python_status).toBe("healthy");
      expect(json.fallback_active).toBe(false);
      expect(json._engine).toBe("python_fastapi_afce");
      expect(json.engine_provenance).toBe("python_fastapi_afce");
      expect(json.python_engine).toMatchObject({
        status: "healthy",
        configured: true,
        reachable: true,
        healthy: true,
        ready: true,
      });
    });

    it("does NOT mask Python downtime as status: 'healthy' when unreachable, degraded, or unconfigured", async () => {
      // 1. Unreachable
      global.fetch = vi.fn().mockRejectedValueOnce(new Error("connect ECONNREFUSED 127.0.0.1:8000"));
      const unreachableRes = await calcGet(
        new NextRequest("http://localhost:3000/api/v1/calculations/health"),
        { params: Promise.resolve({ path: ["health"] }) }
      );
      expect(unreachableRes.status).toBe(200);
      const unreachableJson = await unreachableRes.json();
      expect(unreachableJson.status).toBe("degraded");
      expect(unreachableJson.configured).toBe(true);
      expect(unreachableJson.reachable).toBe(false);
      expect(unreachableJson.healthy).toBe(false);
      expect(unreachableJson.python_status).toBe("unreachable");
      expect(unreachableJson.fallback_active).toBe(true);
      expect(unreachableJson._engine).toBe("ts_embedded_fallback");
      expect(unreachableJson.python_engine.status).toBe("unreachable");

      // 2. Degraded (reachable 503)
      global.fetch = vi.fn().mockResolvedValueOnce(
        new Response(JSON.stringify({ status: "degraded", ready: false }), {
          status: 503,
          headers: { "Content-Type": "application/json" },
        })
      );
      const degradedRes = await calcGet(
        new NextRequest("http://localhost:3000/api/v1/calculations/health"),
        { params: Promise.resolve({ path: ["health"] }) }
      );
      expect(degradedRes.status).toBe(200);
      const degradedJson = await degradedRes.json();
      expect(degradedJson.status).toBe("degraded");
      expect(degradedJson.configured).toBe(true);
      expect(degradedJson.reachable).toBe(true);
      expect(degradedJson.healthy).toBe(false);
      expect(degradedJson.python_status).toBe("degraded");
      expect(degradedJson.fallback_active).toBe(true);

      // 3. Unconfigured
      vi.spyOn(pythonService, "getPythonServiceUrl").mockReturnValueOnce("");
      const unconfiguredRes = await calcGet(
        new NextRequest("http://localhost:3000/api/v1/calculations/health"),
        { params: Promise.resolve({ path: ["health"] }) }
      );
      expect(unconfiguredRes.status).toBe(200);
      const unconfiguredJson = await unconfiguredRes.json();
      expect(unconfiguredJson.status).toBe("unconfigured");
      expect(unconfiguredJson.configured).toBe(false);
      expect(unconfiguredJson.reachable).toBe(false);
      expect(unconfiguredJson.healthy).toBe(false);
      expect(unconfiguredJson.python_status).toBe("unconfigured");
      expect(unconfiguredJson.fallback_active).toBe(true);
    });
  });

  describe("POST /api/v1/calculations/[...path]", () => {
    it("retries transient 503 once via callPythonCalculationService and tags python_fastapi_afce provenance", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ detail: "warming up" }), {
            status: 503,
            headers: { "Content-Type": "application/json" },
          })
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              success: true,
              data: { net_worth: "150000.00" },
              metadata: { execution_time_ms: 4.2, version: "2.2.0" },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          )
        );
      global.fetch = fetchMock;

      const req = new NextRequest("http://localhost:3000/api/v1/calculations/networth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accounts: [{ id: "a1", balance: 150000 }] }),
      });
      const res = await calcPost(req, { params: Promise.resolve({ path: ["networth"] }) });
      expect(res.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      const json = await res.json();
      expect(json.net_worth).toBe("150000.00");
      expect(json._engine).toBe("python_fastapi_afce");
      expect(json.engine_provenance).toBe("python_fastapi_afce");
    });

    it("does not retry or fall back on 422 validation error from Python and masks errors in production", async () => {
      const fetchMock = vi.fn().mockResolvedValueOnce(
        new Response(JSON.stringify({ detail: "Sensitive internal schema error" }), {
          status: 422,
          headers: { "Content-Type": "application/json" },
        })
      );
      global.fetch = fetchMock;
      (process.env as Record<string, string | undefined>).NODE_ENV = "production";

      const req = new NextRequest("https://arthax.vercel.app/api/v1/calculations/networth", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://arthax.vercel.app" },
        body: JSON.stringify({ accounts: [] }),
      });
      const res = await calcPost(req, { params: Promise.resolve({ path: ["networth"] }) });
      expect(res.status).toBe(422);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      const json = await res.json();
      expect(json.success).toBe(false);
      expect(json.error).toBe("Calculation engine execution error");
    });

    it("falls back to TS embedded engine when Python returns invalid non-JSON 200 on fallback-capable routes", async () => {
      global.fetch = vi.fn().mockResolvedValueOnce(
        new Response("<html>Bad Gateway</html>", {
          status: 200,
          headers: { "Content-Type": "text/html" },
        })
      );

      const req = new NextRequest("http://localhost:3000/api/v1/calculations/networth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          accounts: [{ id: "a1", type: "Savings", classification: "asset", balance: 50000 }],
        }),
      });
      const res = await calcPost(req, { params: Promise.resolve({ path: ["networth"] }) });
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json._engine).toBe("ts_embedded_fallback");
      expect(json.engine_provenance).toBe("ts_embedded_fallback");
      expect(Number(json.net_worth)).toBe(50000);
    });

    it("returns 503 SERVICE_UNAVAILABLE for Python-only routes when Python is offline and escalates recurring failures", async () => {
      const errSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
      global.fetch = vi.fn().mockRejectedValue(new Error("connect ECONNREFUSED"));

      const pythonOnlyRoutes = ["expenses", "income", "reconciliation", "investments", "tax"];
      for (const route of pythonOnlyRoutes) {
        const req = new NextRequest(`http://localhost:3000/api/v1/calculations/${route}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        });
        const res = await calcPost(req, { params: Promise.resolve({ path: [route] }) });
        expect(res.status).toBe(503);
        const json = await res.json();
        expect(json.success).toBe(false);
        expect(json.error.code).toBe("SERVICE_UNAVAILABLE");
      }

      expect(pythonService.getPythonServiceHealthStats().consecutiveFailures).toBeGreaterThanOrEqual(3);
      expect(errSpy).toHaveBeenCalled();
    });
  });

  describe("GET /api/health calculationEngine readiness & secret hygiene", () => {
    it("returns minimal ok for public callers and distinguishes unreachable, degraded, unconfigured, and healthy behind auth", async () => {
      // 0. Public caller receives minimal fast response without probing internal services
      const fetchSpy = vi.fn();
      global.fetch = fetchSpy;
      const pubRes = await healthGet(new Request("http://localhost:3000/api/health"));
      expect(pubRes.status).toBe(200);
      const pubJson = await pubRes.json();
      expect(pubJson).toMatchObject({ success: true, status: "ok" });
      expect(pubJson.services).toBeUndefined();
      expect(fetchSpy).not.toHaveBeenCalled();

      // 1. Unreachable (must NOT collapse to 'configured') for cron caller
      global.fetch = vi.fn().mockRejectedValueOnce(new Error("connect ECONNREFUSED 127.0.0.1:8000"));
      const cronUnreachableRes = await healthGet(
        new Request("http://localhost:3000/api/health", {
          headers: { Authorization: "Bearer test-cron-secret-123456" },
        })
      );
      expect(cronUnreachableRes.status).toBe(503);
      const cronUnreachableJson = await cronUnreachableRes.json();
      expect(cronUnreachableJson.success).toBe(false);
      expect(cronUnreachableJson.status).toBe("degraded");
      expect(cronUnreachableJson.services.calculationEngine).toEqual({
        status: "unreachable",
        configured: true,
        reachable: false,
        ready: false,
      });
      expect(cronUnreachableJson.services.calculationEngine.error).toBeUndefined();
      expect(cronUnreachableJson.services.calculationEngine.latencyMs).toBeUndefined();

      // 2. Degraded (503 from Python) — admin sees latency & error, cron does not
      global.fetch = vi.fn().mockResolvedValueOnce(
        new Response(JSON.stringify({ status: "degraded", ready: false }), {
          status: 503,
          headers: { "Content-Type": "application/json" },
        })
      );
      const cronDegradedRes = await healthGet(
        new Request("http://localhost:3000/api/health", {
          headers: { Authorization: "Bearer test-cron-secret-123456" },
        })
      );
      expect(cronDegradedRes.status).toBe(503);
      const cronDegradedJson = await cronDegradedRes.json();
      expect(cronDegradedJson.success).toBe(false);
      expect(cronDegradedJson.status).toBe("degraded");
      expect(cronDegradedJson.services.calculationEngine).toEqual({
        status: "degraded",
        configured: true,
        reachable: true,
        ready: false,
      });
      expect(cronDegradedJson.services.calculationEngine.latencyMs).toBeUndefined();
      expect(cronDegradedJson.services.redis).toBeUndefined();

      // 3. Healthy — internal_service sees latencyMs & engineProvenance without admin integrations
      global.fetch = vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status: "healthy",
            ready: true,
            engine_provenance: "python_fastapi_afce",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );
      const svcHealthyRes = await healthGet(
        new Request("http://localhost:3000/api/health", {
          headers: { "X-Internal-Service-Key": "test-internal-key-123456" },
        })
      );
      const svcHealthyJson = await svcHealthyRes.json();
      expect(svcHealthyJson.services.calculationEngine).toMatchObject({
        status: "healthy",
        configured: true,
        reachable: true,
        ready: true,
        engineProvenance: "python_fastapi_afce",
      });
      expect(typeof svcHealthyJson.services.calculationEngine.latencyMs).toBe("number");
      expect(svcHealthyJson.services.redis).toBeUndefined();

      // 4. Unconfigured
      vi.spyOn(pythonService, "getPythonServiceUrl").mockReturnValueOnce("");
      const adminUnconfRes = await healthGet(
        new Request("http://localhost:3000/api/health", {
          headers: { "X-Admin-Key": "test-admin-key-123456" },
        })
      );
      expect(adminUnconfRes.status).toBe(503);
      const adminUnconfJson = await adminUnconfRes.json();
      expect(adminUnconfJson.success).toBe(false);
      expect(adminUnconfJson.status).toBe("degraded");
      expect(adminUnconfJson.accessLevel).toBe("admin");
      expect(adminUnconfJson.services.calculationEngine).toMatchObject({
        status: "unconfigured",
        configured: false,
        reachable: false,
        ready: false,
      });
    });
  });
});
