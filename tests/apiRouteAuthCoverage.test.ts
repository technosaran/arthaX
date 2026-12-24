import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/utils/auth", () => ({
  getAuthenticatedUser: vi.fn().mockResolvedValue({ user: null, error: "Unauthorized" }),
}));

vi.mock("@/utils/rateLimit", () => ({
  rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 59, limit: 60, reset: 12345 }),
  checkAndSetIdempotency: vi.fn().mockResolvedValue(true),
  releaseIdempotency: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/utils/supabase/admin", () => ({
  supabaseAdmin: {
    from: vi.fn(),
  },
}));

const INTENTIONAL_PUBLIC_API_ROUTES = new Set([
  "src/app/api/health/route.ts",
  "src/app/api/v1/bonds/directory/route.ts",
  "src/app/api/v1/bullion/rates/route.ts",
  "src/app/api/v1/crypto/icon/route.ts",
  "src/app/api/v1/mutual-funds/nav/route.ts",
  "src/app/api/v1/mutual-funds/search/route.ts",
  "src/app/api/v1/stocks/quote/route.ts",
  // OAuth callbacks validate cryptographic state/HMAC & exchange codes server-side
  "src/app/api/v1/integrations/gmail/callback/route.ts",
  "src/app/api/v1/integrations/zerodha/callback/route.ts",
]);

function collectRouteFiles(dir: string, out: string[] = []): string[] {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      collectRouteFiles(full, out);
    } else if (ent.name === "route.ts") {
      out.push(full);
    }
  }
  return out;
}

describe("API Route Authorization Coverage & CI Supply-Chain Invariants", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("ensures every API route enforces authentication unless explicitly listed as public", () => {
    const apiRoot = path.resolve(process.cwd(), "src/app/api");
    const routeFiles = collectRouteFiles(apiRoot);
    expect(routeFiles.length).toBeGreaterThan(50);

    const unprotectedRoutes: string[] = [];

    for (const file of routeFiles) {
      const rel = path.relative(process.cwd(), file).replace(/\\/g, "/");
      if (INTENTIONAL_PUBLIC_API_ROUTES.has(rel)) continue;

      const src = fs.readFileSync(file, "utf8");
      const usesCreateApiRoute =
        /@\/lib\/backend\/routeHandler/.test(src) && /\bcreateApiRoute\b/.test(src);
      const setsAuthNone = /auth\s*:\s*["']none["']/.test(src);
      const hasCustomAuthGuard =
        /\bgetAuthenticatedUser\b/.test(src) ||
        /\bverifyCronRequestAuth\b/.test(src) ||
        /\bverifyTelegramSecret\b/.test(src) ||
        /\bresolveMcpUser\b/.test(src) ||
        /\bconstantTimeCompare\b/.test(src) ||
        /\bCRON_SECRET\b/.test(src);

      if (setsAuthNone || (!usesCreateApiRoute && !hasCustomAuthGuard)) {
        unprotectedRoutes.push(rel);
      }
    }

    expect(unprotectedRoutes).toEqual([]);
  });

  it("fails closed with 401 when unauthenticated on sensitive endpoints", async () => {
    const [
      taxRoute,
      analyticsRoute,
      bankPasswordsRoute,
      exportRoute,
      wipeRoute,
      gmailSyncRoute,
      outboxRoute,
      mcpRoute,
    ] = await Promise.all([
      import("@/app/api/v1/analytics/tax/route"),
      import("@/app/api/v1/analytics/route"),
      import("@/app/api/v1/user/bank-passwords/route"),
      import("@/app/api/v1/workspace/export/route"),
      import("@/app/api/v1/workspace/wipe/route"),
      import("@/app/api/v1/integrations/gmail/sync/route"),
      import("@/app/api/v1/jobs/outbox/route"),
      import("@/app/api/v1/mcp/route"),
    ]);

    const checks: Array<{ name: string; res: Response }> = [
      { name: "GET /api/v1/analytics/tax", res: await taxRoute.GET(new NextRequest("http://localhost:3000/api/v1/analytics/tax")) },
      { name: "GET /api/v1/analytics", res: await analyticsRoute.GET(new NextRequest("http://localhost:3000/api/v1/analytics")) },
      { name: "GET /api/v1/user/bank-passwords", res: await bankPasswordsRoute.GET(new NextRequest("http://localhost:3000/api/v1/user/bank-passwords")) },
      { name: "GET /api/v1/workspace/export", res: await exportRoute.GET(new NextRequest("http://localhost:3000/api/v1/workspace/export")) },
      {
        name: "POST /api/v1/workspace/wipe",
        res: await wipeRoute.POST(
          new NextRequest("http://localhost:3000/api/v1/workspace/wipe", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ confirmation: "DELETE" }),
          })
        ),
      },
      {
        name: "POST /api/v1/integrations/gmail/sync",
        res: await gmailSyncRoute.POST(
          new NextRequest("http://localhost:3000/api/v1/integrations/gmail/sync", { method: "POST" })
        ),
      },
      {
        name: "POST /api/v1/jobs/outbox (prod mode without Bearer CRON_SECRET)",
        res: await (() => {
          process.env.ARTHAX_ENV = "production";
          process.env.CRON_SECRET = "test-cron-secret-at-least-32-chars!!";
          return outboxRoute.POST(
            new NextRequest("http://localhost:3000/api/v1/jobs/outbox", { method: "POST" })
          );
        })(),
      },
      {
        name: "POST /api/v1/mcp",
        res: await mcpRoute.POST(
          new NextRequest("http://localhost:3000/api/v1/mcp", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
          })
        ),
      },
    ];

    for (const check of checks) {
      expect(check.res.status, `${check.name} must fail closed with 401`).toBe(401);
    }
  });

  it("pins all GitHub Actions references to 40-char commit SHAs and restricts Dockerfile trusted proxy CIDRs", () => {
    const workflowsDir = path.resolve(process.cwd(), ".github/workflows");
    const workflowFiles = fs.readdirSync(workflowsDir).filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"));
    const unpinned: string[] = [];

    for (const wf of workflowFiles) {
      const lines = fs.readFileSync(path.join(workflowsDir, wf), "utf8").split(/\r?\n/);
      lines.forEach((line, idx) => {
        const match = line.match(/^\s*(?:-\s*)?uses:\s*([^\s#]+)/);
        if (!match) return;
        const ref = match[1];
        if (!/@[0-9a-f]{40}$/.test(ref)) {
          unpinned.push(`${wf}:${idx + 1} (${ref})`);
        }
      });
    }

    expect(unpinned).toEqual([]);

    const dockerfile = fs.readFileSync(path.resolve(process.cwd(), "Dockerfile"), "utf8");
    expect(dockerfile).not.toMatch(/--forwarded-allow-ips=['"]?\*/);
    expect(dockerfile).toContain("--forwarded-allow-ips=");
  });
});
