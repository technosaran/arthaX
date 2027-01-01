import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  getAuthenticatedUser: vi.fn(),
  from: vi.fn(),
}));

vi.mock("@/utils/auth", () => ({
  getAuthenticatedUser: mocks.getAuthenticatedUser,
}));

vi.mock("@/utils/supabase/admin", () => ({
  supabaseAdmin: {
    from: mocks.from,
  },
}));

vi.mock("@/utils/rateLimit", () => ({
  rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 59, limit: 60, reset: 12345 }),
  checkAndSetIdempotency: vi.fn().mockResolvedValue(true),
  releaseIdempotency: vi.fn().mockResolvedValue(undefined),
}));

import { GET as getAllocation } from "@/app/api/v1/allocation/route";
import { POST as postSnapshot } from "@/app/api/v1/snapshots/route";
import { GET as getMoneyInsights } from "@/app/api/v1/money/insights/route";

function createQueryChain(result: { data: unknown; error: { code?: string; message: string } | null }) {
  const chain: Record<string, unknown> = {};
  chain.select = vi.fn(() => chain);
  chain.eq = vi.fn(() => chain);
  chain.order = vi.fn(() => chain);
  chain.range = vi.fn(() => Promise.resolve(result));
  chain.limit = vi.fn(() => Promise.resolve(result));
  chain.maybeSingle = vi.fn(() => Promise.resolve(result));
  chain.single = vi.fn(() => Promise.resolve(result));
  chain.then = (resolve: (val: unknown) => unknown, reject: (err: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject);
  return chain;
}

describe("Allocation, Snapshots & Money Insights Database Error Propagation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getAuthenticatedUser.mockResolvedValue({
      user: { id: "11111111-1111-4111-8111-111111111111" },
      userId: "11111111-1111-4111-8111-111111111111",
      error: null,
    });
  });

  it("GET /api/v1/allocation propagates real database errors as 500 instead of returning empty holdings", async () => {
    mocks.from.mockImplementation((table: string) => {
      if (table === "real_estate_properties") {
        return createQueryChain({
          data: null,
          error: { code: "42501", message: "permission denied for table real_estate_properties" },
        });
      }
      if (table === "user_settings") {
        return createQueryChain({ data: null, error: null });
      }
      return createQueryChain({ data: [], error: null });
    });

    const res = await getAllocation(new NextRequest("http://localhost:3000/api/v1/allocation"));
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error?.code).toBe("DATABASE_ERROR");
  });

  it("GET /api/v1/allocation discloses missing optional tables via dataQuality.incomplete", async () => {
    mocks.from.mockImplementation((table: string) => {
      if (table === "real_estate_properties") {
        return createQueryChain({
          data: null,
          error: { code: "42P01", message: 'relation "public.real_estate_properties" does not exist' },
        });
      }
      if (table === "user_settings") {
        return createQueryChain({ data: null, error: null });
      }
      return createQueryChain({ data: [], error: null });
    });

    const res = await getAllocation(new NextRequest("http://localhost:3000/api/v1/allocation"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.dataQuality.incomplete).toBe(true);
    expect(body.data.dataQuality.missingSources).toContain("real_estate_properties");
  });

  it("POST /api/v1/snapshots (live) fails with 500 when a portfolio slice errors", async () => {
    mocks.from.mockImplementation((table: string) => {
      if (table === "accounts") {
        return createQueryChain({
          data: null,
          error: { code: "08006", message: "connection failure" },
        });
      }
      return createQueryChain({ data: [], error: null });
    });

    const res = await postSnapshot(
      new NextRequest("http://localhost:3000/api/v1/snapshots", {
        method: "POST",
        headers: { "Content-Type": "application/json", origin: "http://localhost:3000" },
        body: JSON.stringify({ mode: "live", label: "Test" }),
      })
    );
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error?.code).toBe("DATABASE_ERROR");
  });

  it("GET /api/v1/money/insights propagates optional-slice DB errors as 500", async () => {
    mocks.from.mockImplementation((table: string) => {
      if (table === "stock_transactions") {
        return createQueryChain({
          data: null,
          error: { code: "57014", message: "statement timeout" },
        });
      }
      return createQueryChain({ data: [], error: null });
    });

    const res = await getMoneyInsights(
      new NextRequest("http://localhost:3000/api/v1/money/insights?period=month")
    );
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error?.code).toBe("DATABASE_ERROR");
  });

  it("GET /api/v1/allocation flags cost-basis and stale market quotes in dataQuality instead of treating them as live valuations", async () => {
    mocks.from.mockImplementation((table: string) => {
      if (table === "stock_holdings") {
        return createQueryChain({
          data: [
            {
              id: "s1",
              symbol: "UNLISTEDTEST",
              company_name: "Unlisted Test Ltd",
              exchange: "NSE",
              quantity: 10,
              avg_buy_price: 250,
            },
          ],
          error: null,
        });
      }
      if (table === "mutual_fund_holdings") {
        return createQueryChain({
          data: [
            {
              id: "m1",
              scheme_code: "120503",
              scheme_name: "Flexi Cap Fund",
              category: "Equity",
              units: 50,
              current_nav: null,
              avg_nav: 100,
              invested_amount: 5000,
            },
          ],
          error: null,
        });
      }
      if (table === "user_settings") {
        return createQueryChain({ data: null, error: null });
      }
      return createQueryChain({ data: [], error: null });
    });

    const res = await getAllocation(new NextRequest("http://localhost:3000/api/v1/allocation"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.dataQuality.valuationStatus).toBe("STALE_OR_FALLBACK");
    expect(body.data.dataQuality.staleOrFallbackCount).toBe(2);
    expect(body.data.dataQuality.marketDataWarnings.length).toBeGreaterThan(0);
    expect(body.data.holdings[0].valuationStatus).toBe("COST_BASIS_FALLBACK");
  });
});
