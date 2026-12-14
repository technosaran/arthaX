import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const mockAuthUser = vi.fn();
const mockFrom = vi.fn();
const mockRpc = vi.fn();
const mockProcessOutboxBatch = vi.fn();
const mockFetch = vi.fn();

vi.mock("@/utils/auth", () => ({
  getAuthenticatedUser: (...args: unknown[]) => mockAuthUser(...args),
}));

vi.mock("@/utils/supabase/admin", () => ({
  supabaseAdmin: {
    from: (...args: unknown[]) => mockFrom(...args),
    rpc: (...args: unknown[]) => mockRpc(...args),
  },
}));

vi.mock("@/utils/rateLimit", () => ({
  rateLimit: vi.fn(async () => ({ success: true, remaining: 50, limit: 60, reset: 0 })),
  checkAndSetIdempotency: vi.fn(async () => true),
  releaseIdempotency: vi.fn(async () => {}),
}));

vi.mock("@/lib/backend/cacheInvalidation", () => ({
  invalidateUserCaches: vi.fn(async () => {}),
}));

vi.mock("@/utils/outboxWorker", () => ({
  processOutboxBatch: (...args: unknown[]) => mockProcessOutboxBatch(...args),
}));

vi.mock("@/utils/pythonService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/utils/pythonService")>();
  return {
    ...actual,
    getPythonServiceUrl: () => "http://127.0.0.1:8000",
    getPythonProtectionBypassHeaders: () => ({}),
  };
});

vi.stubGlobal("fetch", mockFetch);

describe("Backend Hardening Regressions (2026-12)", () => {
  const userId = "11111111-1111-4111-8111-111111111111";

  beforeEach(() => {
    vi.clearAllMocks();
    mockAuthUser.mockResolvedValue({ user: { id: userId }, userId, error: null });
  });

  it("GET /api/v1/mcp/token returns metadata only without minting a token, while POST mints", async () => {
    const { GET, POST } = await import("@/app/api/v1/mcp/token/route");
    const getRes = await GET(new NextRequest("https://arthax.vercel.app/api/v1/mcp/token"));
    expect(getRes.status).toBe(200);
    const getJson = await getRes.json();
    expect(getJson.data.configured).toBe(true);
    expect(getJson.data.token).toBeUndefined();

    const postRes = await POST(new NextRequest("https://arthax.vercel.app/api/v1/mcp/token", { method: "POST" }));
    expect(postRes.status).toBe(200);
    const postJson = await postRes.json();
    expect(postJson.data.token).toMatch(/^ax_mcp_/);
  });

  it("DELETE /api/v1/user/bank-passwords blocks bank=ALL and scopes deletes by BANK_PASSWORD", async () => {
    const { DELETE } = await import("@/app/api/v1/user/bank-passwords/route");

    const allRes = await DELETE(new NextRequest("https://arthax.vercel.app/api/v1/user/bank-passwords?bank=ALL", { method: "DELETE" }));
    expect(allRes.status).toBe(400);

    const eqCalls: Array<[string, string]> = [];
    const chain: Record<string, unknown> = {
      delete: vi.fn().mockReturnThis(),
      eq: vi.fn((col: string, val: string) => {
        eqCalls.push([col, val]);
        return chain;
      }),
      then: vi.fn((resolve: (v: { error: null }) => void) => resolve({ error: null })),
    };
    mockFrom.mockReturnValueOnce(chain);

    const hdfcRes = await DELETE(new NextRequest("https://arthax.vercel.app/api/v1/user/bank-passwords?bank=hdfc", { method: "DELETE" }));
    expect(hdfcRes.status).toBe(200);
    expect(eqCalls).toContainEqual(["bank_name", "HDFC"]);
    expect(eqCalls).toContainEqual(["hint_pattern", "BANK_PASSWORD"]);
  });

  it("returns 400 instead of 500 on malformed JSON across mutation routes", async () => {
    const { POST: fnoPost } = await import("@/app/api/v1/fno/positions/route");
    const { POST: bondTxPost } = await import("@/app/api/v1/bonds/transactions/route");
    const { POST: bullionTxPost } = await import("@/app/api/v1/bullion/transactions/route");
    const { POST: binanceConnectPost } = await import("@/app/api/v1/crypto/binance/connect/route");
    const { POST: calcPost } = await import("@/app/api/v1/calculations/[...path]/route");

    const makeBadReq = (url: string) =>
      new NextRequest(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{bad-json",
      });

    expect((await fnoPost(makeBadReq("https://arthax.vercel.app/api/v1/fno/positions"))).status).toBe(400);
    expect((await bondTxPost(makeBadReq("https://arthax.vercel.app/api/v1/bonds/transactions"))).status).toBe(400);
    expect((await bullionTxPost(makeBadReq("https://arthax.vercel.app/api/v1/bullion/transactions"))).status).toBe(400);
    expect((await binanceConnectPost(makeBadReq("https://arthax.vercel.app/api/v1/crypto/binance/connect"))).status).toBe(400);
    expect(
      (
        await calcPost(makeBadReq("https://arthax.vercel.app/api/v1/calculations/networth"), {
          params: Promise.resolve({ path: ["networth"] }),
        })
      ).status
    ).toBe(400);
  });

  it("does not silently fall back to TS engine when Python service rejects with 401/403", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: "Invalid delegation token" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      })
    );
    const { POST } = await import("@/app/api/v1/calculations/[...path]/route");
    const res = await POST(
      new NextRequest("https://arthax.vercel.app/api/v1/calculations/networth", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accounts: [] }),
      }),
      { params: Promise.resolve({ path: ["networth"] }) }
    );
    expect(res.status).toBe(401);
  });

  it("returns HTTP 500 when outbox worker batch fails", async () => {
    mockProcessOutboxBatch.mockResolvedValueOnce({
      success: false,
      status: "failed",
      workerId: "w-1",
      recovered: 0,
      claimed: 0,
      completed: 0,
      failed: 0,
      errors: ["RPC error"],
    });
    const { GET } = await import("@/app/api/v1/jobs/outbox/route");
    const res = await GET(new NextRequest("https://arthax.vercel.app/api/v1/jobs/outbox"));
    expect(res.status).toBe(500);
  });

  it("rolls back newly created stock holding if stock_transactions insert fails and returns 409 on optimistic conflict", async () => {
    const { POST } = await import("@/app/api/v1/stocks/holdings/route");

    // 1. Concurrent update conflict -> 409
    const sharedMaybeSingle = vi
      .fn()
      .mockResolvedValueOnce({
        data: { id: "stk-1", quantity: 10, avg_buy_price: 100 },
        error: null,
      })
      .mockResolvedValueOnce({ data: null, error: null });

    mockFrom.mockImplementation((table: string) => {
      if (table === "stock_holdings") {
        const qb: Record<string, unknown> = {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          update: vi.fn().mockReturnThis(),
          maybeSingle: sharedMaybeSingle,
        };
        return qb;
      }
      return {};
    });

    const conflictRes = await POST(
      new NextRequest("https://arthax.vercel.app/api/v1/stocks/holdings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          symbol: "INFY",
          exchange: "NSE",
          company_name: "Infosys",
          quantity: 5,
          avg_buy_price: 120,
        }),
      })
    );
    expect(conflictRes.status).toBe(409);

    // 2. Rollback newly inserted holding when stock_transactions fails -> 500
    let deletedHoldingId: string | null = null;
    mockFrom.mockImplementation((table: string) => {
      if (table === "stock_holdings") {
        const qb: Record<string, unknown> = {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn((col: string, val: string) => {
            if (col === "id") deletedHoldingId = val;
            return qb;
          }),
          maybeSingle: vi.fn().mockResolvedValueOnce({ data: null, error: null }),
          insert: vi.fn().mockReturnThis(),
          single: vi.fn().mockResolvedValueOnce({ data: { id: "stk-new-1" }, error: null }),
          delete: vi.fn().mockReturnThis(),
        };
        return qb;
      }
      if (table === "stock_transactions") {
        return {
          insert: vi.fn().mockResolvedValueOnce({ error: { message: "tx insert failed" } }),
        };
      }
      return {};
    });

    const txFailRes = await POST(
      new NextRequest("https://arthax.vercel.app/api/v1/stocks/holdings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          symbol: "TCS",
          exchange: "NSE",
          company_name: "Tata Consultancy Services",
          quantity: 2,
          avg_buy_price: 3500,
        }),
      })
    );
    expect(txFailRes.status).toBe(500);
    expect(deletedHoldingId).toBe("stk-new-1");
  });

  it("preserves public CDN caching for public market-data APIs in proxy.ts while keeping no-store on private APIs", async () => {
    const { proxy } = await import("@/proxy");

    const quoteRes = await proxy(new NextRequest("https://arthax.vercel.app/api/v1/stocks/quote?symbols=INFY:NSE"));
    expect(quoteRes.headers.get("Cache-Control")).toBeNull();

    const txRes = await proxy(new NextRequest("https://arthax.vercel.app/api/v1/transactions"));
    expect(txRes.headers.get("Cache-Control")).toContain("no-store");
  });
});
