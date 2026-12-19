import { describe, it, expect, vi, afterEach } from "vitest";
import { NextRequest } from "next/server";
import {
  executeCashRunwayTS,
  executeAnomalyDetectionTS,
  executeBudgetAnalysisTS,
  executePortfolioMetricsTS,
  executeNetWorthTS,
} from "@/lib/engine/embeddedEngine";
import { getSupabaseAdmin } from "@/utils/supabase/admin";
import * as authHelper from "@/utils/auth";
import * as recurringRoute from "@/app/api/v1/recurring/route";
import * as transfersRoute from "@/app/api/v1/transfers/route";
import * as transactionsRoute from "@/app/api/v1/transactions/route";
import * as statementsRoute from "@/app/api/v1/statements/route";
import { formatIndianCurrency } from "../mobile/src/engine/currency";
import {
  createFinancialService,
  type SupabaseClientLike,
} from "../mobile/src/api/financialServiceCore";

const mockMobileSupabase: SupabaseClientLike = {
  auth: {
    getUser: vi.fn().mockResolvedValue({ data: { user: null }, error: null }),
  },
  from: vi.fn(),
  rpc: vi.fn(),
};

const {
  fetchAccounts: mobileFetchAccounts,
  fetchStocks: mobileFetchStocks,
  fetchGoals: mobileFetchGoals,
} = createFinancialService(mockMobileSupabase);

describe("TS fallback engines parity & solvency metrics", () => {
  it("computes cash runway, volatility, and status accurately", () => {
    const res = executeCashRunwayTS({
      liquid_cash: 300000,
      monthly_expenses: [45000, 50000, 55000, 50000],
    });
    expect(res.average_monthly_burn).toBe(50000);
    expect(res.runway_months).toBe(6);
    expect(res.status).toBe("healthy");
  });

  it("flags statistical spending anomalies with Z-score > 2.5", () => {
    const res = executeAnomalyDetectionTS({
      transactions: [
        { id: "1", title: "Coffee", amount: 200, category: "Food", date: "2026-11-01" },
        { id: "2", title: "Lunch", amount: 220, category: "Food", date: "2026-11-02" },
        { id: "3", title: "Dinner", amount: 210, category: "Food", date: "2026-11-03" },
        { id: "4", title: "Snacks", amount: 195, category: "Food", date: "2026-11-04" },
        { id: "5", title: "Tea", amount: 205, category: "Food", date: "2026-11-05" },
        { id: "6", title: "Snacks", amount: 215, category: "Food", date: "2026-11-06" },
        { id: "7", title: "Catering Spike", amount: 15000, category: "Food", date: "2026-11-07" },
      ],
    });
    expect(res.anomalies_found).toBeGreaterThanOrEqual(1);
    expect(res.items[0].id).toBe("7");
  });

  it("matches normalized budget categories and calculates portfolio XIRR/HHI", () => {
    const budgetRes = executeBudgetAnalysisTS({
      budgets: [{ id: "b1", category: "Groceries & Essentials", amount: 10000 }],
      expenses: [{ id: "e1", category: "groceries", amount: 4000, expense_date: "2026-11-12" }],
      target_month: "2026-11",
    });
    expect(Number(budgetRes.category_budgets[0].spent_amount)).toBe(4000);
    expect(Number(budgetRes.category_budgets[0].remaining_amount)).toBe(6000);

    const portfolioRes = executePortfolioMetricsTS({
      holdings: [
        { symbol: "INFY", quantity: 10, avg_buy_price: 1000, current_price: 1200, created_at: "2025-01-01" },
      ],
      transactions: [
        { type: "BUY", amount: 10000, transaction_date: "2025-01-01" },
      ],
    });
    expect(Number(portfolioRes.total_invested)).toBe(10000);
    expect(Number(portfolioRes.current_valuation)).toBe(12000);
    expect(portfolioRes.concentration_analytics.herfindahl_index_hhi).toBe(10000);
  });

  it("honors explicit classification === 'asset' and returns solvency metrics in executeNetWorthTS", () => {
    const nw = executeNetWorthTS({
      accounts: [
        { id: "a1", type: "LOAN", classification: "asset", balance: 150000 },
        { id: "a2", type: "CREDIT_CARD", balance: 25000 },
      ],
      stocks: [],
      mutual_funds: [],
      bonds: [],
      bullion: [],
      crypto: [],
    });
    expect(Number(nw.total_assets)).toBe(150000);
    expect(Number(nw.total_liabilities)).toBe(25000);
    expect(Number(nw.net_worth)).toBe(125000);
    expect(nw.liabilities_breakdown.credit_cards).toBe("25000.00");
    expect(nw.solvency_metrics).toBeDefined();

    // Negative liability balance (e.g., overpaid credit card) counts as liquid asset surplus, not debt
    const overpaidNw = executeNetWorthTS({
      accounts: [
        { id: "a1", type: "BANK", classification: "asset", balance: 100000 },
        { id: "a2", type: "CREDIT_CARD", classification: "liability", balance: -5000 },
      ],
      stocks: [],
      mutual_funds: [],
      bonds: [],
      bullion: [],
      crypto: [],
    });
    expect(Number(overpaidNw.total_assets)).toBe(105000);
    expect(Number(overpaidNw.total_liabilities)).toBe(0);
    expect(Number(overpaidNw.net_worth)).toBe(105000);
  });
});

describe("new REST endpoints (/recurring, /transfers, /transactions PATCH, /statements DELETE)", () => {
  const userId = "11111111-1111-4111-8111-111111111111";

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("lists recurring rules via GET /api/v1/recurring", async () => {
    vi.spyOn(authHelper, "getAuthenticatedUser").mockResolvedValueOnce({
      user: { id: userId } as never,
      userId,
      error: null,
    });

    const rulesChain: Record<string, unknown> = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
    };
    rulesChain.order = vi
      .fn()
      .mockReturnValueOnce(rulesChain)
      .mockResolvedValueOnce({
        data: [{ id: "22222222-2222-4222-8222-222222222222", title: "SIP", amount: 5000, is_active: true }],
        error: null,
      });

    const accountsChain: Record<string, unknown> = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockResolvedValueOnce({ data: [], error: null }),
    };

    vi.spyOn(getSupabaseAdmin(), "from").mockImplementation(((table: string) =>
      table === "accounts" ? accountsChain : rulesChain
    ) as never);

    const req = new NextRequest("http://localhost:3000/api/v1/recurring");
    const res = await recurringRoute.GET(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.success).toBe(true);
    expect(json.data.rules).toHaveLength(1);
  });

  it("normalizes 'rent' category and executes due rule immediately on POST /api/v1/recurring", async () => {
    vi.spyOn(authHelper, "getAuthenticatedUser").mockResolvedValueOnce({
      user: { id: userId } as never,
      userId,
      error: null,
    });

    let insertedCategory = "";
    const insertChain: Record<string, unknown> = {
      insert: vi.fn((payload: { category: string }) => {
        insertedCategory = payload.category;
        return insertChain;
      }),
      select: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValueOnce({
        data: {
          id: "44444444-4444-4444-8444-444444444444",
          title: "Home Rent",
          amount: 15000,
          transaction_type: "expense",
          category: "Housing & Rent",
          frequency: "monthly",
          next_run_date: "2026-11-01",
          is_active: true,
        },
        error: null,
      }),
    };

    vi.spyOn(getSupabaseAdmin(), "from").mockImplementation(((table: string) =>
      table === "recurring_rules" ? insertChain : { select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis() }
    ) as never);

    const rpcSpy = vi.spyOn(getSupabaseAdmin(), "rpc").mockResolvedValueOnce({
      data: { executed: true, next_run_date: "2027-01-01" },
      error: null,
    } as never);

    const req = new NextRequest("http://localhost:3000/api/v1/recurring", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Home Rent",
        amount: 15000,
        transaction_type: "expense",
        category: "rent",
        frequency: "monthly",
        next_run_date: "2026-11-01",
      }),
    });
    const res = await recurringRoute.POST(req);
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(insertedCategory).toBe("Housing & Rent");
    expect(json.data.executedCount).toBe(1);
    expect(json.data.rule.next_run_date).toBe("2027-01-01");
    expect(rpcSpy).toHaveBeenCalledWith(
      "fn_execute_recurring_rule_atomic",
      expect.objectContaining({ p_recurring_rule_id: "44444444-4444-4444-8444-444444444444" })
    );
  });

  it("updates an expense transaction atomically via PATCH /api/v1/transactions", async () => {
    vi.spyOn(authHelper, "getAuthenticatedUser").mockResolvedValueOnce({
      user: { id: userId } as never,
      userId,
      error: null,
    });

    vi.spyOn(getSupabaseAdmin(), "from").mockImplementation((() => ({
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValueOnce({
        data: { category: "Food & Dining", title: "Old Grocery", notes: null, tags: [] },
        error: null,
      }),
    })) as never);

    const rpcSpy = vi.spyOn(getSupabaseAdmin(), "rpc").mockResolvedValueOnce({
      data: { success: true, id: "33333333-3333-4333-8333-333333333333" },
      error: null,
    } as never);

    const req = new NextRequest("http://localhost:3000/api/v1/transactions", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "33333333-3333-4333-8333-333333333333",
        type: "expense",
        title: "Updated Grocery",
        amount: 1250,
        category: "Food & Dining",
        date: "2026-11-20",
      }),
    });

    const res = await transactionsRoute.PATCH(req);
    expect(res.status).toBe(200);
    expect(rpcSpy).toHaveBeenCalledWith(
      "fn_update_expense_atomic",
      expect.objectContaining({
        p_expense_id: "33333333-3333-4333-8333-333333333333",
        p_user_id: userId,
        p_amount: 1250,
      })
    );
  });

  it("reverses a transfer via DELETE /api/v1/transfers", async () => {
    vi.spyOn(authHelper, "getAuthenticatedUser").mockResolvedValueOnce({
      user: { id: userId } as never,
      userId,
      error: null,
    });

    const rpcSpy = vi.spyOn(getSupabaseAdmin(), "rpc").mockResolvedValueOnce({
      data: { success: true },
      error: null,
    } as never);

    const req = new NextRequest(
      "http://localhost:3000/api/v1/transfers?id=44444444-4444-4444-8444-444444444444",
      { method: "DELETE" }
    );
    const res = await transfersRoute.DELETE(req);
    expect(res.status).toBe(200);
    expect(rpcSpy).toHaveBeenCalledWith("fn_delete_transfer_atomic", {
      p_transfer_id: "44444444-4444-4444-8444-444444444444",
      p_user_id: userId,
    });
  });

  it("deletes a statement record via DELETE /api/v1/statements", async () => {
    vi.spyOn(authHelper, "getAuthenticatedUser").mockResolvedValueOnce({
      user: { id: userId } as never,
      userId,
      error: null,
    });

    const stmtId = "55555555-5555-4555-8555-555555555555";
    const selectChain: Record<string, unknown> = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValueOnce({
        data: { id: stmtId, file_name: "hdfc.pdf", account_id: null },
        error: null,
      }),
    };
    const deleteChain: Record<string, unknown> = {
      delete: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
    };
    let eqCount = 0;
    (deleteChain.eq as ReturnType<typeof vi.fn>).mockImplementation(() => {
      eqCount += 1;
      if (eqCount >= 2) return Promise.resolve({ error: null });
      return deleteChain;
    });

    vi.spyOn(getSupabaseAdmin(), "from")
      .mockReturnValueOnce(selectChain as never)
      .mockReturnValueOnce(deleteChain as never);
    vi.spyOn(getSupabaseAdmin(), "rpc").mockResolvedValueOnce({
      data: null,
      error: { code: "PGRST202", message: "Could not find the function fn_delete_bank_statement_atomic" },
    } as never);

    const req = new NextRequest(`http://localhost:3000/api/v1/statements?id=${stmtId}`, {
      method: "DELETE",
    });
    const res = await statementsRoute.DELETE(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.success).toBe(true);
    expect(json.data.deletedStatementId).toBe(stmtId);
  });
});

describe("mobile CurrencyText decimals and Demo Mode fallback isolation", () => {
  it("preserves non-zero decimal paise while formatting Indian commas cleanly", () => {
    expect(formatIndianCurrency(123456.78)).toBe("₹ 1,23,456.78");
    expect(formatIndianCurrency(150000)).toBe("₹ 1,50,000");
    expect(formatIndianCurrency(99.05)).toBe("₹ 99.05");
  });

  it("returns fallback demo data ONLY when isDemoUser is true", async () => {
    const demoAccounts = await mobileFetchAccounts(true);
    expect(demoAccounts.length).toBeGreaterThan(0);

    const demoStocks = await mobileFetchStocks(true);
    expect(demoStocks.length).toBeGreaterThan(0);

    const realEmptyAccounts = await mobileFetchAccounts(false);
    expect(realEmptyAccounts).toEqual([]);

    const realEmptyStocks = await mobileFetchStocks(false);
    expect(realEmptyStocks).toEqual([]);

    const realEmptyGoals = await mobileFetchGoals(false);
    expect(realEmptyGoals).toEqual([]);
  });
});
