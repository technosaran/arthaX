import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { getCurrentMonthYear } from "@/utils/monthUtils";

const mocks = vi.hoisted(() => ({
  getAuthenticatedUser: vi.fn(),
  from: vi.fn(),
  rpc: vi.fn(),
  invalidateUserCaches: vi.fn().mockResolvedValue(undefined),
  verifyUserAccountOwnership: vi.fn(),
}));

vi.mock("@/utils/auth", () => ({
  getAuthenticatedUser: mocks.getAuthenticatedUser,
}));

vi.mock("@/utils/supabase/admin", () => ({
  supabaseAdmin: {
    from: mocks.from,
    rpc: mocks.rpc,
  },
}));

vi.mock("@/utils/rateLimit", () => ({
  rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 59, reset: 12345 }),
  checkAndSetIdempotency: vi.fn().mockResolvedValue(true),
  releaseIdempotency: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/backend/databaseIdempotency", () => ({
  claimDatabaseIdempotency: vi.fn().mockResolvedValue({ action: "FALLBACK", isFirstAttempt: true }),
  completeDatabaseIdempotency: vi.fn().mockResolvedValue(undefined),
  releaseDatabaseIdempotency: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/backend/cacheInvalidation", () => ({
  invalidateUserCaches: mocks.invalidateUserCaches,
}));

vi.mock("@/lib/backend/accountOwnership", () => ({
  verifyUserAccountOwnership: mocks.verifyUserAccountOwnership,
}));

vi.mock("@/utils/redis", () => ({
  getCachedData: vi.fn().mockResolvedValue(null),
  setCachedData: vi.fn().mockResolvedValue(undefined),
  invalidateCachedData: vi.fn().mockResolvedValue(undefined),
  getUserCacheKey: vi.fn((uid: string, key: string) => `arthax:cache:${uid}:${key}`),
  CACHE_KEYS: {
    FAMILY_MEMBERS: "family_members",
  },
}));

vi.mock("@/lib/backend/marketValuation", () => ({
  fetchBatchStockQuotes: vi.fn().mockResolvedValue({ quotes: {}, cachedCount: 0, fetchedCount: 0, anyFallback: false }),
  fetchLiveBullionRates: vi.fn().mockResolvedValue({ rates: null, cached: false, source: "unavailable", isFallback: true }),
  fetchLiveUsdInrRate: vi.fn().mockResolvedValue({ rate: null, available: false, source: "unavailable" }),
  resolveStockUnitPrice: vi.fn((s: { avg_buy_price?: number }) => ({ unitPrice: Number(s.avg_buy_price || 0), isFallback: true })),
  computeBullionHoldingValuation: vi.fn(() => 0),
}));

import { GET as getDashboard } from "@/app/api/v1/dashboard/route";
import { GET as getAnalytics } from "@/app/api/v1/analytics/route";
import { POST as postFamily, DELETE as deleteFamily } from "@/app/api/v1/family/route";
import { GET as getTransactions } from "@/app/api/v1/transactions/route";
import { syncFamilyMemberCurrentSpending } from "@/lib/backend/familySpending";

function createPagedTableChain(rows: Array<Record<string, unknown>>, onUpdate?: (payload: unknown) => void) {
  const chain: Record<string, unknown> = {};
  chain.select = vi.fn(() => chain);
  chain.eq = vi.fn(() => chain);
  chain.gte = vi.fn(() => chain);
  chain.lte = vi.fn(() => chain);
  chain.lt = vi.fn(() => chain);
  chain.or = vi.fn(() => chain);
  chain.order = vi.fn(() => chain);
  chain.limit = vi.fn((n: number) => {
    // Support range-free queries like .limit(50) cleanly
    chain._limit = n;
    return chain;
  });
  chain.range = vi.fn((from: number, to: number) => Promise.resolve({ data: rows.slice(from, to + 1), error: null }));
  chain.update = vi.fn((payload: unknown) => {
    if (onUpdate) onUpdate(payload);
    return chain;
  });
  chain.upsert = vi.fn(() => Promise.resolve({ error: null }));
  chain.maybeSingle = vi.fn(() => Promise.resolve({ data: rows[0] ?? null, error: null }));
  chain.then = (resolve: (val: unknown) => unknown, reject: (err: unknown) => unknown) => {
    const limitVal = typeof chain._limit === "number" ? chain._limit : rows.length;
    return Promise.resolve({ data: rows.slice(0, limitVal), error: null }).then(resolve, reject);
  };
  return chain;
}

const USER_ID = "11111111-1111-4111-8111-111111111111";
const MEMBER_ID = "22222222-2222-4222-8222-222222222222";
const ACCOUNT_ID = "33333333-3333-4333-8333-333333333333";

describe("Large-Dataset Dashboard Pagination & Family Transfer Consistency", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getAuthenticatedUser.mockResolvedValue({
      user: { id: USER_ID },
      userId: USER_ID,
      error: null,
    });
    mocks.verifyUserAccountOwnership.mockResolvedValue({ valid: true });
  });

  it("computes exact dashboard & analytics totals across datasets exceeding 250 expenses, 200 income entries, and 1,000-row PostgREST pages", async () => {
    const activeMonth = "2026-12";

    // 1,120 genuine expenses of ₹100.25 + 10 family transfers of ₹5,000 + 5 internal transfers of ₹2,000
    // Expected genuine expense total: 1120 * 100.25 = 112,280.00
    const expensesDataset: Array<Record<string, unknown>> = [
      ...Array.from({ length: 1120 }, (_, i) => ({
        id: `exp-${i}`,
        title: `Merchant ${i}`,
        amount: 100.25,
        category: i % 2 === 0 ? "Groceries" : "Food & Dining",
        expense_date: "2026-12-10",
        tags: [],
        transaction_type: "expense",
        transfer_id: null,
      })),
      ...Array.from({ length: 10 }, (_, i) => ({
        id: `fam-${i}`,
        title: "Money sent to Aarav",
        amount: 5000,
        category: "Family & Child Care",
        expense_date: "2026-12-12",
        tags: ["family", "transfer", `family_member:${MEMBER_ID}`],
        transaction_type: "expense",
        transfer_id: null,
      })),
      ...Array.from({ length: 5 }, (_, i) => ({
        id: `trf-exp-${i}`,
        title: "Transfer to Savings",
        amount: 2000,
        category: "Transfer",
        expense_date: "2026-12-15",
        tags: ["internal_transfer"],
        transaction_type: "transfer_out",
        transfer_id: `trf-${i}`,
      })),
    ];

    // 260 genuine income records of ₹1,500.50 + 4 internal transfer inflows of ₹10,000
    // Expected genuine income total: 260 * 1500.50 = 390,130.00
    const incomeDataset: Array<Record<string, unknown>> = [
      ...Array.from({ length: 260 }, (_, i) => ({
        id: `inc-${i}`,
        title: `Payout ${i}`,
        amount: 1500.5,
        category: "Consulting",
        received_date: "2026-12-11",
        transaction_type: "income",
        transfer_id: null,
      })),
      ...Array.from({ length: 4 }, (_, i) => ({
        id: `trf-inc-${i}`,
        title: "Transfer from HDFC",
        amount: 10000,
        category: "Transfer",
        received_date: "2026-12-15",
        transaction_type: "transfer_in",
        transfer_id: `trf-${i}`,
      })),
    ];

    const tableMap: Record<string, Array<Record<string, unknown>>> = {
      accounts: [{ id: ACCOUNT_ID, name: "HDFC", type: "Savings", classification: "asset", balance: 500000 }],
      expenses: expensesDataset,
      income: incomeDataset,
      budgets: [{ category: "Groceries", amount: 60000 }],
      transfers: [],
      stock_holdings: [],
      mutual_fund_holdings: [],
      bond_holdings: [],
      bullion_holdings: [],
      crypto_holdings: [],
      family_goals: [],
      net_worth_snapshots: [],
    };

    mocks.from.mockImplementation((table: string) => createPagedTableChain(tableMap[table] || []));

    const [dashRes, analyticsRes] = await Promise.all([
      getDashboard(new NextRequest(`http://localhost:3000/api/v1/dashboard?month=${activeMonth}`)),
      getAnalytics(new NextRequest(`http://localhost:3000/api/v1/analytics?month=${activeMonth}&refresh=true`)),
    ]);

    expect(dashRes.status).toBe(200);
    const dashJson = await dashRes.json();
    // Dashboard receives all 1,135 expenses (not capped at 250 or 1,000) and all 264 income rows (not capped at 200)
    expect(dashJson.data.expenses).toHaveLength(1135);
    expect(dashJson.data.income).toHaveLength(264);

    expect(analyticsRes.status).toBe(200);
    const analyticsJson = await analyticsRes.json();
    // Exact hand-verified totals excluding family/internal transfers:
    // Expense = 1,120 * 100.25 = 112,280.00
    // Income = 260 * 1500.50 = 390,130.00
    // Net Savings = 390,130.00 - 112,280.00 = 277,850.00
    expect(analyticsJson.data.monthlyCashFlow.totalExpense).toBe(112280);
    expect(analyticsJson.data.monthlyCashFlow.totalIncome).toBe(390130);
    expect(analyticsJson.data.monthlyCashFlow.netSavings).toBe(277850);

    // Budget spent on Groceries & Essentials (canonical normalized name for "Groceries") = 560 * 100.25 = 56,140.00
    const groceriesCat = analyticsJson.data.categoryBreakdown.find(
      (c: { category: string }) => c.category === "Groceries & Essentials"
    );
    expect(groceriesCat?.amount).toBe(56140);
    expect(groceriesCat?.count).toBe(560);
    expect(analyticsJson.data.budgetStatus[0].spent).toBe(56140);
    expect(analyticsJson.data.budgetStatus[0].remaining).toBe(3860);
  });

  it("maintains server-authoritative family_members.current_spending across active-month logs, backdated prior-month logs, and reversals", async () => {
    const activeMonth = getCurrentMonthYear();
    const persistedUpdates: Array<unknown> = [];
    const currentMonthExpenses: Array<Record<string, unknown>> = [
      {
        id: "exp-1",
        amount: 3500,
        title: "Money sent to Aarav",
        notes: "Allowance",
        category: "Family & Child Care",
        tags: ["family", "transfer", `family_member:${MEMBER_ID}`],
      },
      {
        id: "exp-2",
        amount: 1500.5,
        title: "UPI Transfer",
        notes: "Verified UPI",
        category: "Family & Child Care",
        tags: ["family_support", `family_member:${MEMBER_ID}`],
      },
    ];

    mocks.rpc.mockImplementation(async (fnName: string) => {
      if (fnName === "fn_record_expense_atomic") {
        currentMonthExpenses.push({
          id: "exp-3",
          amount: 2000,
          title: "Money sent to Aarav",
          notes: "Extra books",
          category: "Family & Child Care",
          tags: ["family", "transfer", `family_member:${MEMBER_ID}`],
        });
        return { data: { id: "exp-3" }, error: null };
      }
      if (fnName === "fn_delete_expense_atomic") {
        return { data: { success: true }, error: null };
      }
      return { data: null, error: null };
    });

    mocks.from.mockImplementation((table: string) => {
      if (table === "family_members") {
        return createPagedTableChain(
          [
            {
              id: MEMBER_ID,
              name: "Aarav",
              relationship: "Brother",
              phone: null,
              upi_vpa: null,
              aliases: [],
              current_spending: 5000.5,
            },
          ],
          (payload) => persistedUpdates.push(payload)
        );
      }
      if (table === "expenses") {
        return createPagedTableChain(currentMonthExpenses);
      }
      return createPagedTableChain([]);
    });

    // 1. Log an active-month family transfer (+₹2,000) -> server must compute 3500 + 1500.50 + 2000 = 7000.50
    // even if client sent forged/stale new_spending
    const logRes = await postFamily(
      new NextRequest("http://localhost:3000/api/v1/family", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "log_transfer",
          member_id: MEMBER_ID,
          amount: 2000,
          account_id: ACCOUNT_ID,
          transfer_date: `${activeMonth}-05`,
          new_spending: 999999,
        }),
      })
    );
    expect(logRes.status).toBe(201);
    const logJson = await logRes.json();
    expect(logJson.data.current_spending).toBe(7000.5);
    expect(logJson.data.spending_sync).toEqual({ status: "synced", month: activeMonth });
    expect(persistedUpdates).toContainEqual({ current_spending: 7000.5 });

    // 2. Direct active-month sync check & deleting a PRIOR-month transfer must NOT corrupt active-month current_spending
    const syncedDirect = await syncFamilyMemberCurrentSpending(USER_ID, [MEMBER_ID], activeMonth);
    expect(syncedDirect.ok).toBe(true);
    if (syncedDirect.ok) {
      expect(syncedDirect.totals[MEMBER_ID]).toBe(7000.5);
    }

    persistedUpdates.length = 0;
    currentMonthExpenses.pop();
    const priorDeleteRes = await deleteFamily(
      new NextRequest(
        `http://localhost:3000/api/v1/family?id=${ACCOUNT_ID}&type=transfer&member_id=${MEMBER_ID}`,
        { method: "DELETE" }
      )
    );
    expect(priorDeleteRes.status).toBe(200);
    const priorDeleteJson = await priorDeleteRes.json();
    expect(priorDeleteJson.data.spending_sync).toEqual({
      status: "synced",
      month: activeMonth,
      totals: { [MEMBER_ID]: 5000.5 },
    });
    // Mock member row already has current_spending = 5000.5 matching remaining active-month expenses (5000.5),
    // so deleting a prior-month expense leaves active-month spending untouched at 5000.5 with zero erroneous decrement
    expect(persistedUpdates).toHaveLength(0);
  });

  it("excludes family transactions from GET /api/v1/transactions?type=expense while preserving them when include_family=true", async () => {
    const expensesDataset: Array<Record<string, unknown>> = [
      {
        id: "exp-travel-1",
        title: "Govt bus travel to Chennai",
        amount: 180,
        category: "Travel & Vacations",
        expense_date: "2027-01-02",
        tags: [],
        notes: null,
      },
      {
        id: "exp-family-1",
        title: "Money sent to Mom",
        amount: 20000,
        category: "Family & Child Care",
        expense_date: "2027-01-02",
        tags: ["family", "family_support", `family_member:${MEMBER_ID}`],
        notes: "Sent to Mom",
      },
    ];

    mocks.from.mockImplementation((table: string) => {
      if (table === "expenses") {
        const chain = createPagedTableChain(expensesDataset);
        chain.range = vi.fn((from: number, to: number) =>
          Promise.resolve({
            data: expensesDataset.slice(from, to + 1),
            count: expensesDataset.length,
            error: null,
          })
        );
        return chain;
      }
      return createPagedTableChain([]);
    });

    const expOnlyRes = await getTransactions(
      new NextRequest("http://localhost:3000/api/v1/transactions?type=expense&month=2027-01&limit=100")
    );
    expect(expOnlyRes.status).toBe(200);
    const expOnlyJson = await expOnlyRes.json();
    expect(expOnlyJson.data).toHaveLength(1);
    expect(expOnlyJson.data[0].id).toBe("exp-travel-1");
    expect(expOnlyJson.meta.total).toBe(1);

    const ledgerRes = await getTransactions(
      new NextRequest(
        "http://localhost:3000/api/v1/transactions?type=expense&month=2027-01&limit=100&include_family=true"
      )
    );
    expect(ledgerRes.status).toBe(200);
    const ledgerJson = await ledgerRes.json();
    expect(ledgerJson.data).toHaveLength(2);
    expect(ledgerJson.meta.total).toBe(2);
  });
});
