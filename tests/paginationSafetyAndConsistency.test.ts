import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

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

import { fetchAllPagedRows } from "@/lib/backend/queryParams";
import { syncFamilyMemberCurrentSpending } from "@/lib/backend/familySpending";
import { computeMonthlyCashflowTotals } from "@/utils/expenseFilter";
import { getCurrentMonthYear } from "@/utils/monthUtils";
import { GET as getDashboard } from "@/app/api/v1/dashboard/route";
import { GET as getAnalytics } from "@/app/api/v1/analytics/route";
import { POST as postFamily } from "@/app/api/v1/family/route";
import {
  POST as postTransaction,
  PATCH as patchTransaction,
  DELETE as deleteTransaction,
} from "@/app/api/v1/transactions/route";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const MEMBER_ID = "22222222-2222-4222-8222-222222222222";
const ACCOUNT_ID = "33333333-3333-4333-8333-333333333333";
const EXPENSE_ID = "44444444-4444-4444-8444-444444444444";

function makePagedChain(
  getRows: () => Array<Record<string, unknown>>,
  opts?: {
    onRange?: (from: number, to: number, callIndex: number) => { data: Array<Record<string, unknown>> | null; error: { code?: string; message: string } | null } | undefined;
    updateError?: { code?: string; message: string } | null;
    onUpdate?: (payload: unknown) => void;
    queryError?: { code?: string; message: string } | null;
  }
) {
  let callIndex = 0;
  let limitVal: number | null = null;
  const chain: Record<string, unknown> = {};
  chain.select = vi.fn(() => chain);
  chain.eq = vi.fn(() => chain);
  chain.gte = vi.fn(() => chain);
  chain.lte = vi.fn(() => chain);
  chain.lt = vi.fn(() => chain);
  chain.or = vi.fn(() => chain);
  chain.order = vi.fn(() => chain);
  chain.limit = vi.fn((n: number) => {
    limitVal = n;
    return chain;
  });
  chain.range = vi.fn((from: number, to: number) => {
    const idx = callIndex++;
    if (opts?.onRange) {
      const override = opts.onRange(from, to, idx);
      if (override !== undefined) return Promise.resolve(override);
    }
    if (opts?.queryError) {
      return Promise.resolve({ data: null, error: opts.queryError });
    }
    return Promise.resolve({ data: getRows().slice(from, to + 1), error: null });
  });
  chain.update = vi.fn((payload: unknown) => {
    if (opts?.onUpdate) opts.onUpdate(payload);
    if (opts?.updateError) {
      const errChain: Record<string, unknown> = {};
      errChain.eq = vi.fn(() => errChain);
      errChain.then = (resolve: (val: unknown) => unknown) => Promise.resolve({ error: opts.updateError }).then(resolve);
      return errChain;
    }
    return chain;
  });
  chain.upsert = vi.fn(() => Promise.resolve({ error: null }));
  chain.maybeSingle = vi.fn(() => {
    if (opts?.queryError) return Promise.resolve({ data: null, error: opts.queryError });
    const rows = getRows();
    return Promise.resolve({ data: rows[0] ?? null, error: null });
  });
  chain.then = (resolve: (val: unknown) => unknown, reject: (err: unknown) => unknown) => {
    if (opts?.queryError) {
      return Promise.resolve({ data: null, error: opts.queryError }).then(resolve, reject);
    }
    const rows = getRows();
    const sliced = limitVal !== null ? rows.slice(0, limitVal) : rows;
    return Promise.resolve({ data: sliced, error: null }).then(resolve, reject);
  };
  return chain;
}

describe("Pagination Safety, Family Spending Consistency & Dashboard/Analytics Parity", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getAuthenticatedUser.mockResolvedValue({
      user: { id: USER_ID },
      userId: USER_ID,
      error: null,
    });
    mocks.verifyUserAccountOwnership.mockResolvedValue({ valid: true });
  });

  describe("1. fetchAllPagedRows Pagination Safety", () => {
    it("succeeds for empty datasets (0 rows) and exact 25,000-row datasets", async () => {
      const emptyRes = await fetchAllPagedRows<{ id: string }>(() =>
        makePagedChain(() => [])
      );
      expect(emptyRes.error).toBeNull();
      expect(emptyRes.data).toEqual([]);
      expect(emptyRes.pagination?.exhaustedLimit).toBe(false);

      const exact25k = Array.from({ length: 25000 }, (_, i) => ({ id: `row-${i}` }));
      const exactOverlapRes = await fetchAllPagedRows<{ id: string }>(() =>
        makePagedChain(() => exact25k)
      );
      expect(exactOverlapRes.error).toBeNull();
      expect(exactOverlapRes.data).toHaveLength(25000);
      expect(exactOverlapRes.pagination?.exhaustedLimit).toBe(false);

      // Verify zero-overlap boundary at exactly 25,000 rows too
      const exactZeroOverlapRes = await fetchAllPagedRows<{ id: string }>(
        () => makePagedChain(() => exact25k),
        { pageSize: 1000, maxPages: 25, overlap: 0 }
      );
      expect(exactZeroOverlapRes.error).toBeNull();
      expect(exactZeroOverlapRes.data).toHaveLength(25000);
      expect(exactZeroOverlapRes.pagination?.exhaustedLimit).toBe(false);
    });

    it("fails explicitly with PAGINATION_LIMIT_EXCEEDED for 25,001 rows (>25,000) instead of silently truncating", async () => {
      const over25k = Array.from({ length: 25001 }, (_, i) => ({ id: `row-${i}` }));
      const res = await fetchAllPagedRows<{ id: string }>(() =>
        makePagedChain(() => over25k)
      );
      expect(res.data).toBeNull();
      expect(res.error?.code).toBe("PAGINATION_LIMIT_EXCEEDED");
      expect(res.pagination?.exhaustedLimit).toBe(true);
    });

    it("propagates database errors on page 1 and middle pages without returning partial data", async () => {
      const page1Err = await fetchAllPagedRows<{ id: string }>(() =>
        makePagedChain(() => [], {
          queryError: { code: "PGRST001", message: "Connection timeout" },
        })
      );
      expect(page1Err.data).toBeNull();
      expect(page1Err.error?.message).toBe("Connection timeout");

      let pageCalls = 0;
      const rows = Array.from({ length: 2500 }, (_, i) => ({ id: `row-${i}` }));
      const midPageErr = await fetchAllPagedRows<{ id: string }>(
        () => ({
          range: vi.fn((from: number, to: number) => {
            pageCalls += 1;
            if (pageCalls === 2) {
              return Promise.resolve({
                data: null,
                error: { code: "57014", message: "statement timeout on page 2" },
              });
            }
            return Promise.resolve({ data: rows.slice(from, to + 1), error: null });
          }),
        }),
        { pageSize: 1000, maxPages: 25 }
      );
      expect(midPageErr.data).toBeNull();
      expect(midPageErr.error?.code).toBe("57014");
    });

    it("deduplicates concurrent inserts and rewinds/recovers moderate concurrent deletes cleanly", async () => {
      // Simulate concurrent insert shifting existing rows right by 2 before page 2
      const dataset = Array.from({ length: 15 }, (_, i) => ({ id: `id-${i}` }));
      let fetchNum = 0;
      const insertShiftRes = await fetchAllPagedRows<{ id: string }>(
        () => ({
          range: vi.fn((from: number, to: number) => {
            fetchNum += 1;
            if (fetchNum === 2) {
              dataset.unshift({ id: "new-ins-1" }, { id: "new-ins-2" });
            }
            return Promise.resolve({ data: dataset.slice(from, to + 1), error: null });
          }),
        }),
        { pageSize: 10, maxPages: 5, overlap: 3 }
      );
      expect(insertShiftRes.error).toBeNull();
      const insertIds = (insertShiftRes.data || []).map((r) => r.id);
      expect(new Set(insertIds).size).toBe(insertIds.length);
      for (let i = 0; i < 15; i++) {
        expect(insertIds).toContain(`id-${i}`);
      }

      // Moderate concurrent delete removing 4 rows (slightly past overlap=2) triggers rewind recovery with zero missed rows
      const delDataset = Array.from({ length: 25 }, (_, i) => ({ id: `d-${i}` }));
      let delFetches = 0;
      const delRecoverRes = await fetchAllPagedRows<{ id: string }>(
        () => ({
          range: vi.fn((from: number, to: number) => {
            delFetches += 1;
            if (delFetches === 2) {
              // Delete d-0..d-3 (4 rows) while fetching page 2
              delDataset.splice(0, 4);
            }
            return Promise.resolve({ data: delDataset.slice(from, to + 1), error: null });
          }),
        }),
        { pageSize: 10, maxPages: 10, overlap: 2 }
      );
      expect(delRecoverRes.error).toBeNull();
      const delIds = (delRecoverRes.data || []).map((r) => r.id);
      expect(new Set(delIds).size).toBe(delIds.length);
      expect(delIds).toHaveLength(25);
      for (let i = 4; i < 25; i++) {
        expect(delIds).toContain(`d-${i}`);
      }

      // Tail-deletion rewind: deleting the exact overlap tail rows after page 2 still recovers via seenIds anchor
      const tailDelDataset = Array.from({ length: 30 }, (_, i) => ({ id: `td-${i}` }));
      let tailFetches = 0;
      const tailDelRes = await fetchAllPagedRows<{ id: string }>(
        () => ({
          range: vi.fn((from: number, to: number) => {
            tailFetches += 1;
            if (tailFetches === 3) {
              // Delete rows td-15..td-19 (which include page 2 tail td-16..td-17) before page 3
              tailDelDataset.splice(15, 5);
            }
            return Promise.resolve({ data: tailDelDataset.slice(from, to + 1), error: null });
          }),
        }),
        { pageSize: 10, maxPages: 10, overlap: 2 }
      );
      expect(tailDelRes.error).toBeNull();
      const tailIds = (tailDelRes.data || []).map((r) => r.id);
      expect(new Set(tailIds).size).toBe(tailIds.length);
      for (let i = 20; i < 30; i++) {
        expect(tailIds).toContain(`td-${i}`);
      }
    });

    it("fails explicitly with PAGINATION_CONCURRENCY_ERROR when concurrent deletes exceed safe rewind limit", async () => {
      const massiveDel = Array.from({ length: 500 }, (_, i) => ({ id: `m-${i}` }));
      let fCount = 0;
      const res = await fetchAllPagedRows<{ id: string }>(
        () => ({
          range: vi.fn((from: number, to: number) => {
            fCount += 1;
            if (fCount >= 2) {
              // Repeatedly shift table aggressively so overlap anchor can never stabilize
              massiveDel.splice(0, 40);
            }
            return Promise.resolve({ data: massiveDel.slice(from, to + 1), error: null });
          }),
        }),
        { pageSize: 10, maxPages: 60, overlap: 2 }
      );
      expect(res.data).toBeNull();
      expect(res.error?.code).toBe("PAGINATION_CONCURRENCY_ERROR");
    });
  });

  describe("2. Family Spending Sync Across Multi-Page Records, Edits, Deletions & Failures", () => {
    it("recomputes exact spending across >1,000 paged family expenses and syncs on /api/v1/transactions POST, PATCH & DELETE", async () => {
      const activeMonth = getCurrentMonthYear();
      const persistedUpdates: Array<unknown> = [];
      let pagedExpenses: Array<Record<string, unknown>> = Array.from({ length: 1050 }, (_, i) => ({
        id: `fam-exp-${i}`,
        amount: 10,
        expense_date: `${activeMonth}-10`,
        title: "Money sent to Aarav",
        category: "Family & Child Care",
        notes: "Family support transfer",
        tags: ["family", "transfer", `family_member:${MEMBER_ID}`],
      }));
      const orderCalls: Array<string> = [];

      const members = [
        {
          id: MEMBER_ID,
          name: "Aarav",
          relationship: "Brother",
          phone: null,
          upi_vpa: null,
          aliases: [],
          current_spending: 0,
        },
      ];

      mocks.from.mockImplementation((table: string) => {
        if (table === "family_members") {
          return makePagedChain(() => members, {
            onUpdate: (payload) => persistedUpdates.push(payload),
          });
        }
        if (table === "expenses") {
          const chain = makePagedChain(() => pagedExpenses);
          const origOrder = chain.order as (col: string, opts?: unknown) => unknown;
          chain.order = vi.fn((col: string, opts?: unknown) => {
            orderCalls.push(col);
            return origOrder(col, opts);
          });
          return chain;
        }
        return makePagedChain(() => []);
      });

      // Multi-page deterministic sync check (1050 * 10 = 10,500)
      const syncRes = await syncFamilyMemberCurrentSpending(USER_ID, undefined, activeMonth);
      expect(syncRes.ok).toBe(true);
      if (syncRes.ok) {
        expect(syncRes.totals[MEMBER_ID]).toBe(10500);
      }
      expect(orderCalls).toContain("expense_date");
      expect(orderCalls).toContain("id");
      expect(persistedUpdates).toContainEqual({ current_spending: 10500 });

      // Simulate transaction edits & deletions on /api/v1/transactions
      persistedUpdates.length = 0;
      pagedExpenses = [
        {
          id: EXPENSE_ID,
          amount: 2500,
          expense_date: `${activeMonth}-12`,
          title: "Money sent to Aarav",
          category: "Family & Child Care",
          notes: "Family support transfer",
          tags: ["family", "transfer", `family_member:${MEMBER_ID}`],
        },
      ];
      members[0].current_spending = 0;

      mocks.rpc.mockImplementation(async (fnName: string) => {
        if (fnName === "fn_record_expense_atomic") {
          return { data: { expense_id: EXPENSE_ID, new_balance: 7500 }, error: null };
        }
        if (fnName === "fn_update_expense_atomic") {
          // Simulate recategorization out of Family & Child Care into Groceries
          pagedExpenses = [];
          return { data: { success: true, expense_id: EXPENSE_ID }, error: null };
        }
        if (fnName === "fn_delete_expense_atomic") {
          pagedExpenses = [];
          return { data: { success: true, deleted_expense_id: EXPENSE_ID }, error: null };
        }
        return { data: null, error: null };
      });

      // POST family expense via /api/v1/transactions -> triggers synced total 2500
      const postRes = await postTransaction(
        new NextRequest("http://localhost:3000/api/v1/transactions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            type: "expense",
            title: "Money sent to Aarav",
            amount: 2500,
            category: "Family & Child Care",
            account_id: ACCOUNT_ID,
            date: `${activeMonth}-12`,
          }),
        })
      );
      expect(postRes.status).toBe(201);
      const postJson = await postRes.json();
      expect(postJson.data.spending_sync).toEqual({ status: "synced", month: activeMonth });
      expect(persistedUpdates).toContainEqual({ current_spending: 2500 });

      // PATCH recategorizing that family expense OUT of family -> resets member total back to 0
      members[0].current_spending = 2500;
      pagedExpenses = [
        {
          id: EXPENSE_ID,
          amount: 2500,
          expense_date: `${activeMonth}-12`,
          title: "Money sent to Aarav",
          category: "Family & Child Care",
          notes: "Family support transfer",
          tags: ["family", "transfer", `family_member:${MEMBER_ID}`],
        },
      ];
      persistedUpdates.length = 0;

      const patchRes = await patchTransaction(
        new NextRequest("http://localhost:3000/api/v1/transactions", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: EXPENSE_ID,
            type: "expense",
            title: "Groceries Market",
            amount: 2500,
            category: "Groceries",
            date: `${activeMonth}-12`,
          }),
        })
      );
      expect(patchRes.status).toBe(200);
      const patchJson = await patchRes.json();
      expect(patchJson.data.spending_sync).toEqual({ status: "synced", month: activeMonth });
      expect(persistedUpdates).toContainEqual({ current_spending: 0 });

      // DELETE existing family expense -> resets spending back to 0
      pagedExpenses = [
        {
          id: EXPENSE_ID,
          amount: 2500,
          expense_date: `${activeMonth}-12`,
          title: "Money sent to Aarav",
          category: "Family & Child Care",
          notes: "Family support transfer",
          tags: ["family", "transfer", `family_member:${MEMBER_ID}`],
        },
      ];
      members[0].current_spending = 2500;
      persistedUpdates.length = 0;
      // Return empty after RPC delete runs
      mocks.rpc.mockImplementationOnce(async () => {
        pagedExpenses = [];
        return { data: { success: true, deleted_expense_id: EXPENSE_ID }, error: null };
      });

      const delRes = await deleteTransaction(
        new NextRequest(`http://localhost:3000/api/v1/transactions?id=${EXPENSE_ID}&type=expense`, {
          method: "DELETE",
        })
      );
      expect(delRes.status).toBe(200);
      const delJson = await delRes.json();
      expect(delJson.data.spending_sync).toEqual({ status: "synced", month: activeMonth });
      expect(persistedUpdates).toContainEqual({ current_spending: 0 });
    });

    it("never reports stale cached current_spending as authoritative when DB sync fails on POST /api/v1/family", async () => {
      const activeMonth = getCurrentMonthYear();
      mocks.from.mockImplementation((table: string) => {
        if (table === "family_members") {
          return makePagedChain(
            () => [
              {
                id: MEMBER_ID,
                name: "Aarav",
                relationship: "Brother",
                current_spending: 5000,
              },
            ],
            { updateError: { code: "40001", message: "could not serialize access due to concurrent update" } }
          );
        }
        if (table === "expenses") {
          return makePagedChain(() => [
            {
              id: "exp-1",
              amount: 2000,
              expense_date: `${activeMonth}-05`,
              title: "Money sent to Aarav",
              category: "Family & Child Care",
              tags: ["family", `family_member:${MEMBER_ID}`],
            },
          ]);
        }
        return makePagedChain(() => []);
      });
      mocks.rpc.mockResolvedValue({ data: { id: "exp-new" }, error: null });

      const res = await postFamily(
        new NextRequest("http://localhost:3000/api/v1/family", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "log_transfer",
            member_id: MEMBER_ID,
            amount: 2000,
            account_id: ACCOUNT_ID,
            transfer_date: `${activeMonth}-05`,
          }),
        })
      );
      expect(res.status).toBe(201);
      const json = await res.json();
      expect(json.data.current_spending).toBeNull();
      expect(json.data.spending_sync).toEqual({
        status: "failed",
        error: "could not serialize access due to concurrent update",
      });
    });
  });

  describe("3. Dashboard & Analytics Pagination Exhaustion, Error Handling & Exclusion Parity", () => {
    it("agrees on transfer and refund exclusions across dashboard monthlySummary and analytics", async () => {
      const targetMonth = "2026-12";
      const expenses = [
        {
          id: "e-1",
          title: "Supermarket",
          amount: 1000,
          category: "Groceries",
          expense_date: "2026-12-02",
          tags: ["refund:300"],
          transaction_type: "expense",
          transfer_id: null,
        },
        {
          id: "e-2",
          title: "Transfer to Savings",
          amount: 5000,
          category: "Transfer",
          expense_date: "2026-12-03",
          tags: ["internal_transfer"],
          transaction_type: "transfer_out",
          transfer_id: "trf-1",
        },
        {
          id: "e-3",
          title: "Money sent to Aarav",
          amount: 3000,
          category: "Family & Child Care",
          expense_date: "2026-12-04",
          tags: ["family", "transfer"],
          transaction_type: "expense",
          transfer_id: null,
        },
        {
          id: "e-4",
          title: "Excluded Reimbursable Travel",
          amount: 2200,
          category: "Travel",
          expense_date: "2026-12-05",
          tags: ["exclude_cashflow"],
          transaction_type: "expense",
          transfer_id: null,
        },
      ];
      const income = [
        {
          id: "i-1",
          title: "Salary",
          amount: 50000,
          category: "Salary",
          received_date: "2026-12-01",
          transaction_type: "income",
          transfer_id: null,
        },
        {
          id: "i-2",
          title: "Internal Transfer In",
          amount: 5000,
          category: "Transfer",
          received_date: "2026-12-03",
          transaction_type: "transfer_in",
          transfer_id: "trf-1",
        },
        {
          id: "i-3",
          title: "Refund Credit",
          amount: 300,
          category: "Refund",
          received_date: "2026-12-04",
          transaction_type: "refund",
          transfer_id: null,
        },
      ];

      mocks.from.mockImplementation((table: string) => {
        if (table === "expenses") return makePagedChain(() => expenses);
        if (table === "income") return makePagedChain(() => income);
        if (table === "accounts") {
          return makePagedChain(() => [{ id: ACCOUNT_ID, name: "HDFC", type: "bank", balance: 100000, classification: "asset" }]);
        }
        return makePagedChain(() => []);
      });

      const shared = computeMonthlyCashflowTotals(expenses, income);
      // Expected: genuine expense = 1000 - 300 refund = 700; genuine income = 50000; netSavings = 49300
      expect(shared).toEqual({ totalIncome: 50000, totalExpense: 700, netSavings: 49300 });

      const dashRes = await getDashboard(new NextRequest(`http://localhost:3000/api/v1/dashboard?month=${targetMonth}`));
      expect(dashRes.status).toBe(200);
      const dashJson = await dashRes.json();
      expect(dashJson.data.monthlySummary).toEqual(shared);

      const analyticsRes = await getAnalytics(new NextRequest(`http://localhost:3000/api/v1/analytics?month=${targetMonth}`));
      expect(analyticsRes.status).toBe(200);
      const analyticsJson = await analyticsRes.json();
      expect(analyticsJson.data.monthlyCashFlow.totalIncome).toBe(dashJson.data.monthlySummary.totalIncome);
      expect(analyticsJson.data.monthlyCashFlow.totalExpense).toBe(dashJson.data.monthlySummary.totalExpense);
      expect(analyticsJson.data.monthlyCashFlow.netSavings).toBe(dashJson.data.monthlySummary.netSavings);
    });

    it("fails explicitly (never returns partial 200 totals) when dataset exceeds 25,000 rows or DB errors occur", async () => {
      const over25kExpenses = Array.from({ length: 25001 }, (_, i) => ({
        id: `big-${i}`,
        title: `Row ${i}`,
        amount: 10,
        category: "Groceries",
        expense_date: "2026-12-01",
      }));

      mocks.from.mockImplementation((table: string) => {
        if (table === "expenses") return makePagedChain(() => over25kExpenses);
        if (table === "income") return makePagedChain(() => []);
        if (table === "accounts") return makePagedChain(() => []);
        return makePagedChain(() => []);
      });

      const dashRes = await getDashboard(new NextRequest("http://localhost:3000/api/v1/dashboard?month=2026-12"));
      expect(dashRes.status).toBe(500);
      const dashJson = await dashRes.json();
      expect(dashJson.success).toBe(false);
      expect(dashJson.error?.code).toBe("PAGINATION_LIMIT_EXCEEDED");

      const analyticsRes = await getAnalytics(new NextRequest("http://localhost:3000/api/v1/analytics?month=2026-12"));
      expect(analyticsRes.status).toBe(500);
      const analyticsJson = await analyticsRes.json();
      expect(analyticsJson.success).toBe(false);
      expect(analyticsJson.error?.code).toBe("PAGINATION_LIMIT_EXCEEDED");

      // DB error check on income query
      mocks.from.mockImplementation((table: string) => {
        if (table === "income") {
          return makePagedChain(() => [], { queryError: { code: "08006", message: "db connection failed" } });
        }
        return makePagedChain(() => []);
      });

      const dbFailDash = await getDashboard(new NextRequest("http://localhost:3000/api/v1/dashboard?month=2026-12"));
      expect(dbFailDash.status).toBe(500);
      const dbFailDashJson = await dbFailDash.json();
      expect(dbFailDashJson.success).toBe(false);

      const dbFailAnalytics = await getAnalytics(new NextRequest("http://localhost:3000/api/v1/analytics?month=2026-12"));
      expect(dbFailAnalytics.status).toBe(500);
      const dbFailAnalyticsJson = await dbFailAnalytics.json();
      expect(dbFailAnalyticsJson.success).toBe(false);
    });
  });
});
