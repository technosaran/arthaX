import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  DEFAULT_PYTHON_REQUEST_TIMEOUT_MS,
  buildPythonSpawnEnv,
  callPythonCalculationService,
  checkPythonServiceReadiness,
  getPythonServiceHealthStats,
  getPythonServiceUrl,
  isPythonServiceHealthy,
  ensurePythonServiceOnline,
  getCalculationEngineUnreachableMessage,
  getVercelPythonFallbackUrl,
  resetPythonServiceHealthStatsForTests,
  resolvePythonExecutable,
} from "@/utils/pythonService";
import { logger } from "@/utils/logger";

describe("Python Service Manager Suite", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
    resetPythonServiceHealthStatsForTests();
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  describe("isPythonServiceHealthy", () => {
    it("returns true when health endpoint responds with 200 and healthy status", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ status: "healthy", service: "arthax-python-analytics" }),
      });

      const result = await isPythonServiceHealthy("http://127.0.0.1:8000");
      expect(result).toBe(true);
      expect(global.fetch).toHaveBeenCalledWith(
        "http://127.0.0.1:8000/api/py/health",
        expect.objectContaining({ signal: expect.anything() })
      );
    });

    it("returns false when service is unreachable (network error)", async () => {
      global.fetch = vi.fn().mockRejectedValue(new Error("fetch failed (ECONNREFUSED)"));

      const result = await isPythonServiceHealthy("http://127.0.0.1:8000");
      expect(result).toBe(false);
    });

    it("returns false when service returns non-200 HTTP code", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 503,
        json: async () => ({ status: "unhealthy" }),
      });

      const result = await isPythonServiceHealthy("http://127.0.0.1:8000");
      expect(result).toBe(false);
    });
  });

  describe("ensurePythonServiceOnline", () => {
    it("returns true immediately if service is already healthy", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ status: "healthy" }),
      });

      const result = await ensurePythonServiceOnline("http://127.0.0.1:8000");
      expect(result).toBe(true);
    });

    it("returns false without spawning in production environment", async () => {
      const env = process.env as Record<string, string | undefined>;
      const prevNodeEnv = env.NODE_ENV;
      const prevVercel = env.VERCEL;
      try {
        env.NODE_ENV = "production";
        env.VERCEL = "1";

        global.fetch = vi.fn().mockRejectedValue(new Error("Connection refused"));
        const result = await ensurePythonServiceOnline("http://127.0.0.1:8000");
        expect(result).toBe(false);
      } finally {
        env.NODE_ENV = prevNodeEnv;
        if (prevVercel !== undefined) {
          env.VERCEL = prevVercel;
        } else {
          delete env.VERCEL;
        }
      }
    });

    it("returns false without spawning if target is an external production URL", async () => {
      global.fetch = vi.fn().mockRejectedValue(new Error("Connection refused"));
      const result = await ensurePythonServiceOnline("https://arthax.vercel.app");
      expect(result).toBe(false);
    });
  });

  describe("getCalculationEngineUnreachableMessage", () => {
    it("provides specific guidance to run npm run dev:all for local URLs", () => {
      const msgLocal = getCalculationEngineUnreachableMessage("http://127.0.0.1:8000");
      expect(msgLocal).toContain("Python microservice on port 8000");
      expect(msgLocal).toContain("npm run dev:all");
      expect(msgLocal).toContain("python_service/main.py");

      const msgLocalhost = getCalculationEngineUnreachableMessage("http://localhost:8000");
      expect(msgLocalhost).toContain("npm run dev:all");
    });

    it("provides cloud guidance for remote URLs", () => {
      const msgRemote = getCalculationEngineUnreachableMessage("https://arthax.vercel.app");
      expect(msgRemote).toContain("backend analytics service is online");
    });
  });

  describe("getPythonServiceUrl", () => {
    it("resolves explicit env, dev loopback, and production origins cleanly", () => {
      const env = process.env as Record<string, string | undefined>;
      const saved = {
        PYTHON_BACKEND_URL: env.PYTHON_BACKEND_URL,
        PYTHON_SERVICE_URL: env.PYTHON_SERVICE_URL,
        NODE_ENV: env.NODE_ENV,
        VERCEL: env.VERCEL,
        VERCEL_URL: env.VERCEL_URL,
        NEXT_PUBLIC_APP_URL: env.NEXT_PUBLIC_APP_URL,
      };
      try {
        delete env.PYTHON_BACKEND_URL;
        delete env.PYTHON_SERVICE_URL;
        delete env.VERCEL;
        env.NODE_ENV = "development";
        env.NEXT_PUBLIC_APP_URL = "https://arthax.vercel.app";
        expect(getPythonServiceUrl()).toBe("http://127.0.0.1:8000");

        env.NODE_ENV = "production";
        expect(getPythonServiceUrl("https://preview.arthax.app/")).toBe("https://preview.arthax.app");

        env.PYTHON_SERVICE_URL = "https://py.internal.local/";
        expect(getPythonServiceUrl("https://preview.arthax.app")).toBe("https://py.internal.local");
      } finally {
        for (const [k, v] of Object.entries(saved)) {
          if (v !== undefined) env[k] = v;
          else delete env[k];
        }
      }
    });
  });

  describe("resolvePythonExecutable", () => {
    it("respects PYTHON_PATH when configured and resolves workspace .venv by default", () => {
      const prev = process.env.PYTHON_PATH;
      try {
        process.env.PYTHON_PATH = "/custom/bin/python3";
        expect(resolvePythonExecutable()).toBe("/custom/bin/python3");

        delete process.env.PYTHON_PATH;
        const resolved = resolvePythonExecutable();
        expect(resolved.length).toBeGreaterThan(0);
        expect(resolved.toLowerCase()).toContain("python");
      } finally {
        if (prev !== undefined) process.env.PYTHON_PATH = prev;
        else delete process.env.PYTHON_PATH;
      }
    });
  });

  describe("hardened readiness, retry, validation, and observability", () => {
    it("rejects HTTP 200 responses that lack valid healthy JSON or have ready=false", async () => {
      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError("Unexpected token < in JSON");
        },
      });
      expect(await isPythonServiceHealthy("http://127.0.0.1:8000")).toBe(false);

      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ status: "healthy", ready: false }),
      });
      expect(await isPythonServiceHealthy("http://127.0.0.1:8000")).toBe(false);
    });

    it("distinguishes unconfigured, unreachable, degraded, and healthy in checkPythonServiceReadiness", async () => {
      const unconfigured = await checkPythonServiceReadiness("");
      expect(unconfigured).toMatchObject({
        configured: false,
        reachable: false,
        healthy: false,
        ready: false,
        status: "unconfigured",
      });

      global.fetch = vi.fn().mockRejectedValueOnce(new Error("connect ECONNREFUSED"));
      const unreachable = await checkPythonServiceReadiness("http://127.0.0.1:8000");
      expect(unreachable).toMatchObject({
        configured: true,
        reachable: false,
        healthy: false,
        status: "unreachable",
      });

      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: false,
        status: 503,
        json: async () => ({ status: "degraded", ready: false }),
      });
      const degraded = await checkPythonServiceReadiness("http://127.0.0.1:8000");
      expect(degraded).toMatchObject({
        configured: true,
        reachable: true,
        healthy: false,
        status: "degraded",
      });

      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ status: "healthy", ready: true, engine_provenance: "python_fastapi_afce" }),
      });
      const healthy = await checkPythonServiceReadiness("http://127.0.0.1:8000");
      expect(healthy).toMatchObject({
        configured: true,
        reachable: true,
        healthy: true,
        ready: true,
        status: "healthy",
        engineProvenance: "python_fastapi_afce",
      });
    });

    it("retries transient 503 once, does not retry 422, tags provenance, and logs recurring failures", async () => {
      expect(DEFAULT_PYTHON_REQUEST_TIMEOUT_MS).toBe(2500);

      // Transient 503 followed by 200 success
      global.fetch = vi
        .fn()
        .mockResolvedValueOnce({
          ok: false,
          status: 503,
          json: async () => ({ detail: "warming up" }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ success: true, data: { net_worth: "100000.00" } }),
        });

      const okRes = await callPythonCalculationService({
        baseUrl: "http://127.0.0.1:8000",
        path: "/api/calculations/networth",
        body: { accounts: [] },
      });
      expect(okRes.ok).toBe(true);
      expect(okRes.attempts).toBe(2);
      expect(okRes.engineProvenance).toBe("python_fastapi_afce");

      // Validation 422 must fail immediately without retry
      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: false,
        status: 422,
        json: async () => ({ detail: "Invalid assessment year" }),
      });
      const valErr = await callPythonCalculationService({
        baseUrl: "http://127.0.0.1:8000",
        path: "/api/calculations/tax",
        body: {},
        maxRetries: 2,
      });
      expect(valErr.ok).toBe(false);
      expect(valErr.status).toBe(422);
      expect(valErr.attempts).toBe(1);
      expect(valErr.retryableFailure).toBe(false);

      // Recurring failures (3 consecutive network errors) escalate to logger.error
      const errSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
      global.fetch = vi.fn().mockRejectedValue(new Error("timeout"));
      for (let i = 0; i < 3; i++) {
        await callPythonCalculationService({
          baseUrl: "http://127.0.0.1:8000",
          path: "/api/calculations/portfolio",
          body: {},
          maxRetries: 0,
        });
      }
      expect(getPythonServiceHealthStats().consecutiveFailures).toBe(3);
      expect(errSpy).toHaveBeenCalled();
    });

    it("supports custom healthPath/headers in checkPythonServiceReadiness and fails closed on empty baseUrl in callPythonCalculationService", async () => {
      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ status: "healthy", ready: true, engine_provenance: "python_fastapi_afce", active_modules: ["TaxEngine"] }),
      });

      const readiness = await checkPythonServiceReadiness("http://127.0.0.1:8000", {
        timeoutMs: 1200,
        healthPath: "/api/py/calculations/health",
        headers: { "X-Request-Id": "req_test_1" },
      });
      expect(readiness.healthy).toBe(true);
      expect(readiness.payload?.active_modules).toEqual(["TaxEngine"]);
      expect(global.fetch).toHaveBeenCalledWith(
        "http://127.0.0.1:8000/api/py/calculations/health",
        expect.objectContaining({
          headers: expect.objectContaining({
            Accept: "application/json",
            "X-Request-Id": "req_test_1",
          }),
        })
      );

      const unconfiguredCall = await callPythonCalculationService({
        baseUrl: "",
        path: "/api/py/calculations/networth",
        body: {},
      });
      expect(unconfiguredCall.ok).toBe(false);
      expect(unconfiguredCall.status).toBe(503);
      expect(unconfiguredCall.attempts).toBe(0);
    });

    it("does not trip the calculation circuit breaker on passive health probe timeouts", async () => {
      global.fetch = vi.fn().mockRejectedValue(new Error("The operation timed out"));
      for (let i = 0; i < 4; i++) {
        const res = await checkPythonServiceReadiness("https://arthax-python-engine.onrender.com", {
          timeoutMs: 2500,
        });
        expect(res.healthy).toBe(false);
      }

      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ success: true, data: { net_worth: "1.00" } }),
      });

      const rpc = await callPythonCalculationService({
        baseUrl: "https://arthax-python-engine.onrender.com",
        path: "/api/calculations/networth",
        body: {},
      });
      expect(rpc.ok).toBe(true);
      expect(rpc.attempts).toBe(1);
    });

    it("strips Next.js PORT=3000 when building the local Python auto-spawn env", () => {
      const env = buildPythonSpawnEnv("http://localhost:8000", {
        PATH: "/usr/bin",
        PORT: "3000",
      });
      expect(env.PORT).toBeUndefined();
      expect(env.PYTHON_SERVICE_PORT).toBe("8000");
      expect(env.PYTHON_SERVICE_HOST).toBe("127.0.0.1");
      expect(env.PYTHON_SERVICE_RELOAD).toBe("0");

      const customEnv = buildPythonSpawnEnv("http://127.0.0.1:8123", {
        PORT: "3000",
        PYTHON_SERVICE_RELOAD: "1",
      });
      expect(customEnv.PORT).toBeUndefined();
      expect(customEnv.PYTHON_SERVICE_PORT).toBe("8123");
      expect(customEnv.PYTHON_SERVICE_HOST).toBe("127.0.0.1");
      expect(customEnv.PYTHON_SERVICE_RELOAD).toBe("1");
    });

    it("resolves trusted Vercel Python fallback only for external production backends", () => {
      const env = process.env as Record<string, string | undefined>;
      const prevNodeEnv = env.NODE_ENV;
      const prevVercel = env.VERCEL;
      const prevAppUrl = env.NEXT_PUBLIC_APP_URL;

      try {
        env.NODE_ENV = "production";
        env.VERCEL = "1";
        env.NEXT_PUBLIC_APP_URL = "https://arthax.vercel.app";

        expect(getVercelPythonFallbackUrl("https://arthax-python-engine.onrender.com")).toBe("https://arthax.vercel.app");
        expect(getVercelPythonFallbackUrl("https://arthax.vercel.app")).toBeNull();
        expect(getVercelPythonFallbackUrl("http://127.0.0.1:8000")).toBeNull();
      } finally {
        env.NODE_ENV = prevNodeEnv;
        if (prevVercel === undefined) delete env.VERCEL;
        else env.VERCEL = prevVercel;
        if (prevAppUrl === undefined) delete env.NEXT_PUBLIC_APP_URL;
        else env.NEXT_PUBLIC_APP_URL = prevAppUrl;
      }
    });
  });
});
