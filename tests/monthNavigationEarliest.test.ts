import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { getEarliestDataMonth } from "@/utils/monthUtils";

const { mockState, mockSupabaseClient } = vi.hoisted(() => {
  const mockState: {
    earliestExpenseDate: string | null;
    earliestIncomeDate: string | null;
    earliestTransferDate: string | null;
  } = {
    earliestExpenseDate: null,
    earliestIncomeDate: null,
    earliestTransferDate: null,
  };

  function makeBuilder(table: string) {
    let isAscending = false;
    let isLimitOne = false;
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: () => builder,
      gte: () => builder,
      lt: () => builder,
      or: () => builder,
      ilike: () => builder,
      range: () => builder,
      order: (_col: string, opts?: { ascending?: boolean }) => {
        if (opts && typeof opts.ascending === "boolean") {
          isAscending = opts.ascending;
        }
        return builder;
      },
      limit: (n: number) => {
        if (n === 1) isLimitOne = true;
        return builder;
      },
      maybeSingle: async () => {
        if (isAscending && isLimitOne) {
          if (table === "expenses" && mockState.earliestExpenseDate) {
            return { data: { expense_date: mockState.earliestExpenseDate }, error: null };
          }
          if (table === "income" && mockState.earliestIncomeDate) {
            return { data: { received_date: mockState.earliestIncomeDate }, error: null };
          }
          if (table === "transfers" && mockState.earliestTransferDate) {
            return { data: { transfer_date: mockState.earliestTransferDate }, error: null };
          }
        }
        return { data: null, error: null };
      },
      then: (resolve: (val: { data: unknown[]; error: null; count: number }) => unknown) =>
        Promise.resolve({ data: [], error: null, count: 0 }).then(resolve),
    };
    return builder;
  }

  const mockSupabaseClient = {
    from: (table: string) => makeBuilder(table),
  };

  return { mockState, mockSupabaseClient };
});

vi.mock("@/utils/auth", () => ({
  getAuthenticatedUser: vi.fn().mockResolvedValue({
    user: { id: "user-earliest-1" },
    userId: "user-earliest-1",
    error: null,
  }),
}));

vi.mock("@/utils/rateLimit", () => ({
  rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 59, reset: 12345 }),
  checkAndSetIdempotency: vi.fn().mockResolvedValue(true),
}));

vi.mock("@/utils/supabase/admin", () => ({
  supabaseAdmin: mockSupabaseClient,
  createAdminClient: vi.fn(() => mockSupabaseClient),
}));

import { GET as transactionsGet } from "@/app/api/v1/transactions/route";
import { GET as transfersGet } from "@/app/api/v1/transfers/route";

describe("Month Stepper Earliest Data Boundary", () => {
  beforeEach(() => {
    mockState.earliestExpenseDate = null;
    mockState.earliestIncomeDate = null;
    mockState.earliestTransferDate = null;
  });

  it("returns earliestMonth from DB on page 1 even when month filter returns 0 rows", async () => {
    mockState.earliestExpenseDate = "2026-10-14";

    const req = new NextRequest("http://localhost:3000/api/v1/transactions?type=expense&month=2027-01&limit=100");
    const res = await transactionsGet(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data).toEqual([]);
    expect(body.meta.earliestMonth).toBe("2026-10");
    expect(getEarliestDataMonth([body.meta.earliestMonth], "2027-01")).toBe("2026-10");
  });

  it("returns earliestMonth: null when no earlier or current data exists, keeping back navigation locked", async () => {
    const req = new NextRequest("http://localhost:3000/api/v1/transactions?type=income&month=2027-01&limit=100");
    const res = await transactionsGet(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.meta.earliestMonth).toBeNull();
    expect(getEarliestDataMonth([body.meta.earliestMonth], "2027-01")).toBe("2027-01");
  });

  it("omits earliestMonth on cursor pagination requests", async () => {
    mockState.earliestExpenseDate = "2026-10-14";

    const req = new NextRequest(
      "http://localhost:3000/api/v1/transactions?type=expense&month=2027-01&cursor=2027-01-10|11111111-1111-4111-8111-111111111111"
    );
    const res = await transactionsGet(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.meta.earliestMonth).toBeUndefined();
  });

  it("returns earliestMonth from GET /api/v1/transfers on page 1 and null when empty", async () => {
    mockState.earliestTransferDate = "2026-11-02";
    const resWithData = await transfersGet(
      new NextRequest("http://localhost:3000/api/v1/transfers?month=2027-01&limit=100")
    );
    expect(resWithData.status).toBe(200);
    const bodyWithData = await resWithData.json();
    expect(bodyWithData.meta.earliestMonth).toBe("2026-11");

    mockState.earliestTransferDate = null;
    const resEmpty = await transfersGet(
      new NextRequest("http://localhost:3000/api/v1/transfers?month=2027-01&limit=100")
    );
    expect(resEmpty.status).toBe(200);
    const bodyEmpty = await resEmpty.json();
    expect(bodyEmpty.meta.earliestMonth).toBeNull();
  });
});
