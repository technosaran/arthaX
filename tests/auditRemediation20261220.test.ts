import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import fs from "fs";
import path from "path";

const rootDir = path.resolve(__dirname, "..");

describe("Full-Project Audit Remediation Regression Suite (2026-12-20)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  afterEach(() => {
    vi.doUnmock("@/utils/auth");
    vi.doUnmock("@/utils/rateLimit");
    vi.doUnmock("@/utils/supabase/admin");
    vi.doUnmock("@/lib/backend/cacheInvalidation");
    vi.doUnmock("@/lib/backend/classificationContext");
    vi.doUnmock("@/lib/backend/familySpending");
    vi.doUnmock("@/lib/backend/databaseIdempotency");
  });

  it("PATCH /api/v1/transactions income never updates expenses table and validates refund_income_id ownership", async () => {
    const expenseUpdates: Array<Record<string, unknown>> = [];
    const userId = "11111111-1111-4111-8111-111111111111";
    const txId = "22222222-2222-4222-8222-222222222222";
    const foreignIncomeId = "33333333-3333-4333-8333-333333333333";

    vi.doMock("@/utils/auth", () => ({
      getAuthenticatedUser: vi.fn().mockResolvedValue({
        user: { id: userId },
        userId,
        error: null,
      }),
    }));
    vi.doMock("@/utils/rateLimit", () => ({
      rateLimit: vi.fn().mockResolvedValue({ success: true, limit: 60, remaining: 59, reset: 0, backend: "memory" }),
      checkAndSetIdempotency: vi.fn().mockResolvedValue(true),
      releaseIdempotency: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/backend/cacheInvalidation", () => ({
      invalidateUserCaches: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/backend/classificationContext", () => ({
      fetchUserFamilyMembers: vi.fn().mockResolvedValue([]),
    }));
    vi.doMock("@/utils/supabase/admin", () => ({
      supabaseAdmin: {
        rpc: vi.fn().mockResolvedValue({ data: { success: true, income_id: txId }, error: null }),
        from: vi.fn((table: string) => {
          if (table === "expenses") {
            return {
              select: () => ({
                eq: () => ({
                  eq: () => ({
                    maybeSingle: async () => ({ data: null, error: null }),
                  }),
                }),
              }),
              update: (patch: Record<string, unknown>) => {
                expenseUpdates.push(patch);
                return {
                  eq: () => ({
                    eq: async () => ({ error: null }),
                  }),
                };
              },
            };
          }
          if (table === "income") {
            return {
              select: () => ({
                eq: () => ({
                  eq: () => ({
                    maybeSingle: async () => ({ data: null, error: null }),
                  }),
                }),
              }),
            };
          }
          throw new Error(`Unexpected table ${table}`);
        }),
      },
    }));

    const { PATCH, POST } = await import("@/app/api/v1/transactions/route");

    const patchIncomeReq = new NextRequest("http://localhost:3000/api/v1/transactions", {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer test-token",
      },
      body: JSON.stringify({
        id: txId,
        type: "income",
        title: "Salary",
        amount: 50000,
        category: "Salary",
        date: "2026-12-20",
        exclude_from_cashflow: true,
        refund_amount: 100,
      }),
    });
    const patchRes = await PATCH(patchIncomeReq);
    expect(patchRes.status).toBe(200);
    expect(expenseUpdates).toHaveLength(0);

    const postForeignRefundReq = new NextRequest("http://localhost:3000/api/v1/transactions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer test-token",
      },
      body: JSON.stringify({
        type: "expense",
        title: "Refunded Item",
        amount: 1000,
        category: "Shopping",
        date: "2026-12-20",
        refund_income_id: foreignIncomeId,
      }),
    });
    const postRes = await POST(postForeignRefundReq);
    expect(postRes.status).toBe(422);
  });

  it("bullion BUY enforces quantity and total_buy_price in optimistic concurrency predicate", () => {
    const src = fs.readFileSync(
      path.join(rootDir, "src/app/api/v1/bullion/transactions/route.ts"),
      "utf8"
    );
    expect(src).toMatch(
      /executeOptimisticHoldingWrite\([\s\S]*?\.eq\("weight_grams",\s*holding\.weight_grams\)\s*\.eq\("quantity",\s*holding\.quantity\)\s*\.eq\("total_buy_price",\s*holding\.total_buy_price\)/
    );
  });

  it("workspace CSV export neutralizes leading-whitespace formula payloads", () => {
    const src = fs.readFileSync(
      path.join(rootDir, "src/app/api/v1/workspace/export/route.ts"),
      "utf8"
    );
    expect(src).toContain("/^\\s*[=+\\-@\\t\\r]/");
  });

  it("getClientIp prefers x-vercel-forwarded-for over spoofable headers", async () => {
    const { getClientIp } = await import("@/lib/backend/requestIp");
    const req = new NextRequest("http://localhost:3000/api/health", {
      headers: {
        "x-vercel-forwarded-for": "198.51.100.42",
        "x-real-ip": "203.0.113.9",
        "x-forwarded-for": "1.2.3.4, 203.0.113.9",
      },
    });
    expect(getClientIp(req)).toBe("198.51.100.42");
  });

  it("routeHandler accepts both Idempotency-Key and X-Idempotency-Key headers", async () => {
    const seenKeys: string[] = [];
    vi.doMock("@/utils/auth", () => ({
      getAuthenticatedUser: vi.fn().mockResolvedValue({
        user: { id: "user-1" },
        userId: "user-1",
        error: null,
      }),
    }));
    vi.doMock("@/utils/rateLimit", () => ({
      rateLimit: vi.fn().mockResolvedValue({ success: true, limit: 60, remaining: 59, reset: 0, backend: "memory" }),
      checkAndSetIdempotency: vi.fn().mockResolvedValue(true),
      releaseIdempotency: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/backend/databaseIdempotency", () => ({
      claimDatabaseIdempotency: vi.fn(async (_uid: string, key: string) => {
        seenKeys.push(key);
        return { action: "CLAIMED", isFirstAttempt: true };
      }),
      completeDatabaseIdempotency: vi.fn().mockResolvedValue(undefined),
      releaseDatabaseIdempotency: vi.fn().mockResolvedValue(undefined),
    }));

    const { createApiRoute } = await import("@/lib/backend/routeHandler");
    const handler = createApiRoute({
      auth: "required",
      idempotent: true,
      handler: async ({ req }) => new Response(JSON.stringify({ ok: true, url: req.url }), { status: 200 }) as never,
    });

    const req = new NextRequest("http://localhost:3000/api/v1/test", {
      method: "POST",
      headers: {
        Authorization: "Bearer tok",
        "Content-Type": "application/json",
        "X-Idempotency-Key": "mobile-key-123",
      },
      body: JSON.stringify({ hello: "world" }),
    });
    const res = await handler(req);
    expect(res.status).toBe(200);
    expect(seenKeys).toEqual(["mobile-key-123"]);
  });

  it("Python goal_engine resolves reference_date in Asia/Kolkata rather than UTC", () => {
    const src = fs.readFileSync(path.join(rootDir, "calculation_engine/modules/goal_engine.py"), "utf8");
    expect(src).toContain("today_ist");
  });

  it("workspace wipe verification covers fno_executions", () => {
    const src = fs.readFileSync(path.join(rootDir, "src/app/api/v1/workspace/wipe/route.ts"), "utf8");
    expect(src).toContain('"fno_executions"');
  });
});
