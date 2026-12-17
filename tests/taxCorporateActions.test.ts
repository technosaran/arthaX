import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const mockAuthUser = vi.fn();
const mockFrom = vi.fn();

vi.mock("@/utils/auth", () => ({
  getAuthenticatedUser: (...args: unknown[]) => mockAuthUser(...args),
}));

vi.mock("@/utils/supabase/admin", () => ({
  supabaseAdmin: {
    from: (...args: unknown[]) => mockFrom(...args),
  },
}));

vi.mock("@/utils/rateLimit", () => ({
  rateLimit: vi.fn(async () => ({ success: true, remaining: 99 })),
}));

vi.mock("@/lib/backend/rateLimitResponse", () => ({
  apiRateLimitFailure: vi.fn(),
}));

import { GET as getTaxAnalytics } from "@/app/api/v1/analytics/tax/route";

function makeTableChain(data: unknown[]) {
  const res = { data, error: null };
  interface MockTableChain {
    select: () => MockTableChain;
    eq: () => MockTableChain;
    order: () => MockTableChain;
    limit: () => MockTableChain;
    maybeSingle: () => Promise<{ data: unknown; error: null }>;
    then: (resolve: (v: unknown) => void) => void;
  }
  const chain: MockTableChain = {
    select: () => chain,
    eq: () => chain,
    order: () => chain,
    limit: () => chain,
    maybeSingle: async () => ({ data: data[0] ?? null, error: null }),
    then: (resolve: (v: unknown) => void) => resolve(res),
  };
  return chain;
}

describe("Tax FIFO Engine Corporate Actions (BONUS, SPLIT, DIVIDEND)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuthUser.mockResolvedValue({ user: { id: "user-1" }, userId: "user-1", error: null });
  });

  it("handles BONUS (0-cost), SPLIT (ratio scaling), and DIVIDEND without unmatched-sell errors", async () => {
    const stockHoldings = [
      { id: "h1", symbol: "RELIANCE", exchange: "NSE", quantity: 10, avg_buy_price: 500, created_at: "2024-01-10T00:00:00Z" },
    ];
    // Buy 10 @ 2000 on 2024-01-10 (cost 20,000)
    // Split 1:2 on 2024-06-01 -> 20 shares @ 1000
    // Bonus 10 shares @ 0 on 2025-01-10 -> total 30 shares (20 @ 1000, 10 @ 0)
    // Dividend on 2026-05-01 -> skipped by share FIFO
    // Sell 25 shares @ 1500 on 2026-08-01 -> 20*500 (10,000) + 5*1500 (7,500) = 17,500 LTCG
    const stockTransactions = [
      { symbol: "RELIANCE", type: "BUY", quantity: 10, price: 2000, split_ratio: null, transaction_date: "2024-01-10", created_at: "2024-01-10T00:00:00Z" },
      { symbol: "RELIANCE", type: "SPLIT", quantity: 10, price: 0, split_ratio: 2, transaction_date: "2024-06-01", created_at: "2024-06-01T00:00:00Z" },
      // Duplicate SPLIT emitted by second demat account on same date must NOT double-scale to 4x
      { symbol: "RELIANCE", type: "SPLIT", quantity: 5, price: 0, split_ratio: 2, transaction_date: "2024-06-01", created_at: "2024-06-01T00:00:00Z" },
      { symbol: "RELIANCE", type: "BONUS", quantity: 10, price: 0, split_ratio: null, transaction_date: "2025-01-10", created_at: "2025-01-10T00:00:00Z" },
      { symbol: "RELIANCE", type: "DIVIDEND", quantity: 0, price: 0, split_ratio: null, transaction_date: "2026-05-01", created_at: "2026-05-01T00:00:00Z" },
      { symbol: "RELIANCE", type: "SELL", quantity: 25, price: 1500, split_ratio: null, transaction_date: "2026-08-01", created_at: "2026-08-01T00:00:00Z" },
    ];

    mockFrom.mockImplementation((table: string) => {
      if (table === "stock_holdings") return makeTableChain(stockHoldings);
      if (table === "stock_transactions") return makeTableChain(stockTransactions);
      return makeTableChain([]);
    });

    const req = new NextRequest("http://localhost:3000/api/v1/analytics/tax?ay=2027-2028");
    const resp = await getTaxAnalytics(req);
    expect(resp.status).toBe(200);
    const body = await resp.json();

    expect(body.unmatchedSellLots).toHaveLength(0);
    expect(body.realized.equityLtcgGain).toBe(17500);
    expect(body.realized.equityStcgGain).toBe(0);
  });
});
