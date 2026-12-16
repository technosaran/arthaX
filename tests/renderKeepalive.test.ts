import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { GET, POST } from "@/app/api/v1/jobs/keepalive/route";
import { resetPythonServiceHealthStatsForTests } from "@/utils/pythonService";

describe("Render Python Keep-Alive Cron Route (/api/v1/jobs/keepalive)", () => {
  const originalFetch = global.fetch;
  const env = process.env as Record<string, string | undefined>;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    vi.restoreAllMocks();
    resetPythonServiceHealthStatsForTests();
    savedEnv = {
      PYTHON_BACKEND_URL: env.PYTHON_BACKEND_URL,
      PYTHON_SERVICE_URL: env.PYTHON_SERVICE_URL,
      NODE_ENV: env.NODE_ENV,
      VITEST: env.VITEST,
      CRON_SECRET: env.CRON_SECRET,
    };
    delete env.PYTHON_BACKEND_URL;
    delete env.PYTHON_SERVICE_URL;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v !== undefined) env[k] = v;
      else delete env[k];
    }
  });

  it("skips cleanly with 200 when no external Python URL is configured", async () => {
    const req = new NextRequest("http://localhost:3000/api/v1/jobs/keepalive");
    const res = await GET(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      success: true,
      skipped: true,
    });
  });

  it("pings external Render /api/py/health and reports runtime + OCR availability", async () => {
    env.PYTHON_BACKEND_URL = "https://arthax-python-engine.onrender.com/";
    global.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        status: "healthy",
        ready: true,
        runtime: "render-container-python",
        ocr_available: true,
      }),
    });

    const req = new NextRequest("http://localhost:3000/api/v1/jobs/keepalive");
    const res = await GET(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      success: true,
      skipped: false,
      status: "healthy",
      reachable: true,
      ready: true,
      runtime: "render-container-python",
      ocrAvailable: true,
    });
    expect(global.fetch).toHaveBeenCalledWith(
      "https://arthax-python-engine.onrender.com/api/py/health",
      expect.objectContaining({ method: "GET" })
    );
  });

  it("returns 503 when external Render service is unreachable", async () => {
    env.PYTHON_SERVICE_URL = "https://arthax-python-engine.onrender.com";
    global.fetch = vi.fn().mockRejectedValueOnce(new Error("connect ETIMEDOUT"));

    const req = new NextRequest("http://localhost:3000/api/v1/jobs/keepalive", { method: "POST" });
    const res = await POST(req);
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body).toMatchObject({
      success: false,
      skipped: false,
      status: "unreachable",
    });
  });

  it("configures render-keepalive cron schedule every 15m during 06:00-23:59 IST in vercel.json (~558h/mo within Render 750h cap)", () => {
    const vercelConfig = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), "vercel.json"), "utf8")
    ) as {
      schedules?: Record<string, { schedule: string; path: string; requestMethod: string }>;
    };
    expect(vercelConfig.schedules?.["render-keepalive"]).toEqual({
      schedule: "*/15 6-23 * * *",
      timezone: "Asia/Kolkata",
      path: "/api/v1/jobs/keepalive",
      requestMethod: "GET",
    });
    expect(vercelConfig.schedules?.["gmail-periodic-sync"]).toEqual({
      schedule: "0 6-23 * * *",
      timezone: "Asia/Kolkata",
      path: "/api/v1/integrations/gmail/cron",
      requestMethod: "GET",
    });
  });
});
