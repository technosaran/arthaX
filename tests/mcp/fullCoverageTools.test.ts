import { describe, it, expect, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "../../src/types/database.types";
import {
  handleDeleteTransaction,
  handleRecordExpense,
  handleUpdateTransaction,
} from "../../src/mcp/tools/recordAction";
import { handleCreateAccount, handleUpdateAccount } from "../../src/mcp/tools/accounts";
import { handleManageBudget } from "../../src/mcp/tools/budgets";
import { handleListGoals, handleManageGoal } from "../../src/mcp/tools/goals";
import { handleManageRecurringRule } from "../../src/mcp/tools/recurring";
import { handleManageFamily } from "../../src/mcp/tools/family";
import { handleManageLoans } from "../../src/mcp/tools/loansAndFds";
import { handleManageVehicles, handleManageWealthVault } from "../../src/mcp/tools/wealthAndVehicles";
import { handleManageStocks } from "../../src/mcp/tools/investments";
import {
  handleGetDashboardSummary,
  handleGetFinancialCalendar,
  handleGetTaxAnalysis,
  handleManageLedgerJournals,
  handleManageReconciliation,
} from "../../src/mcp/tools/analyticsAndOps";

const TEST_USER = "640cb47d-abe8-4182-85d5-347f5ccd4aa2";
const ACC_UUID = "11111111-1111-4111-8111-111111111111";
const TX_UUID = "22222222-2222-4222-8222-222222222222";
const GOAL_UUID = "33333333-3333-4333-8333-333333333333";

function makeChainMock(resolvedData: unknown = [], singleData: unknown = null) {
  const chain: Record<string, unknown> = {
    select: vi.fn().mockReturnThis(),
    insert: vi.fn().mockReturnThis(),
    update: vi.fn().mockReturnThis(),
    upsert: vi.fn().mockReturnThis(),
    delete: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    in: vi.fn().mockReturnThis(),
    or: vi.fn().mockReturnThis(),
    is: vi.fn().mockReturnThis(),
    gte: vi.fn().mockReturnThis(),
    lte: vi.fn().mockReturnThis(),
    lt: vi.fn().mockReturnThis(),
    ilike: vi.fn().mockReturnThis(),
    order: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    single: vi.fn().mockResolvedValue({ data: singleData, error: null }),
    maybeSingle: vi.fn().mockResolvedValue({ data: singleData, error: null }),
    then: (resolve: (v: { data: unknown; error: null; count?: number }) => void) =>
      Promise.resolve({ data: resolvedData, error: null, count: Array.isArray(resolvedData) ? resolvedData.length : 0 }).then(resolve),
  };
  return chain;
}

describe("MCP Full-Spectrum Tools Coverage", () => {
  it("resolves accountName automatically when recording an expense", async () => {
    const rpcMock = vi.fn().mockResolvedValue({ data: { expense_id: TX_UUID }, error: null });
    const mockDb = {
      from: vi.fn((table: string) => {
        if (table === "accounts") {
          return makeChainMock([
            { id: ACC_UUID, name: "HDFC Savings", type: "SAVINGS", last_four: "1234", is_active: true, archived_at: null },
          ]);
        }
        return makeChainMock([]);
      }),
      rpc: rpcMock,
    } as unknown as SupabaseClient<Database>;

    const res = await handleRecordExpense(mockDb, TEST_USER, {
      accountName: "HDFC",
      amount: 320,
      category: "food",
      title: "Zomato Lunch",
      date: "2027-01-02",
    });

    expect(res.success).toBe(true);
    expect(res.accountId).toBe(ACC_UUID);
    expect(res.category).toBe("Food & Dining");
    expect(rpcMock).toHaveBeenCalledWith(
      "fn_record_expense_atomic",
      expect.objectContaining({
        p_account_id: ACC_UUID,
        p_amount: 320,
        p_category: "Food & Dining",
      })
    );
  });

  it("atomically updates and deletes transactions", async () => {
    const rpcMock = vi.fn().mockResolvedValue({ data: { success: true }, error: null });
    const mockDb = {
      from: vi.fn(() =>
        makeChainMock([], {
          id: TX_UUID,
          title: "Old Title",
          amount: 500,
          category: "Food & Dining",
          account_id: ACC_UUID,
          expense_date: "2027-01-02",
          notes: null,
          tags: [],
        })
      ),
      rpc: rpcMock,
    } as unknown as SupabaseClient<Database>;

    const upd = await handleUpdateTransaction(mockDb, TEST_USER, {
      id: TX_UUID,
      type: "expense",
      amount: 650,
      title: "Updated Dinner",
    });
    expect(upd.success).toBe(true);
    expect(rpcMock).toHaveBeenCalledWith(
      "fn_update_expense_atomic",
      expect.objectContaining({
        p_expense_id: TX_UUID,
        p_amount: 650,
        p_title: "Updated Dinner",
      })
    );

    const del = await handleDeleteTransaction(mockDb, TEST_USER, {
      id: TX_UUID,
      type: "transfer",
    });
    expect(del.success).toBe(true);
    expect(rpcMock).toHaveBeenCalledWith("fn_delete_transfer_atomic", {
      p_transfer_id: TX_UUID,
      p_user_id: TEST_USER,
    });
  });

  it("creates and adjusts accounts including credit card metadata", async () => {
    const mockDb = {
      from: vi.fn(() =>
        makeChainMock([], {
          id: ACC_UUID,
          name: "ICICI Sapphiro",
          type: "CREDIT",
          classification: "liability",
          balance: 10000,
          last_four: "4321",
        })
      ),
    } as unknown as SupabaseClient<Database>;

    const created = await handleCreateAccount(mockDb, TEST_USER, {
      name: "ICICI Sapphiro",
      type: "CREDIT",
      classification: "liability",
      balance: 10000,
      creditLimit: 300000,
      paymentDueDay: 18,
    });
    expect(created.success).toBe(true);

    const adjusted = await handleUpdateAccount(mockDb, TEST_USER, {
      accountId: ACC_UUID,
      balanceAdjustment: { operation: "credit", amount: 2500 },
    });
    expect(adjusted.success).toBe(true);
  });

  it("manages budgets, goals, recurring rules, and family members", async () => {
    const rpcMock = vi.fn().mockResolvedValue({ data: { expense_id: TX_UUID }, error: null });
    const mockDb = {
      from: vi.fn((table: string) => {
        if (table === "family_goals") {
          return makeChainMock(
            [{ id: GOAL_UUID, title: "Emergency Fund", target_amount: 500000, current_amount: 100000, status: "active" }],
            { id: GOAL_UUID, title: "Emergency Fund", target_amount: 500000, current_amount: 100000, status: "active" }
          );
        }
        if (table === "family_members") {
          return makeChainMock([], { id: GOAL_UUID, name: "Mom", relationship: "Mother" });
        }
        return makeChainMock(
          [{ id: GOAL_UUID, category: "Food & Dining", amount: 15000, month_year: "2027-01" }],
          { id: GOAL_UUID, title: "Netflix", amount: 649, is_active: true, next_run_date: "2027-02-01" }
        );
      }),
      rpc: rpcMock,
    } as unknown as SupabaseClient<Database>;

    const budgetRes = await handleManageBudget(mockDb, TEST_USER, {
      action: "create",
      category: "Food & Dining",
      amount: 15000,
      monthYear: "2027-01",
    });
    expect(budgetRes.success).toBe(true);

    const goalsList = await handleListGoals(mockDb, TEST_USER);
    expect(goalsList.goals).toHaveLength(1);
    expect(goalsList.summary.totalSaved).toBe(100000);

    const goalDep = await handleManageGoal(mockDb, TEST_USER, {
      action: "deposit",
      id: GOAL_UUID,
      depositType: "add",
      depositAmount: 25000,
      depositNote: "Jan bonus",
    });
    expect(goalDep.success).toBe(true);

    const recRes = await handleManageRecurringRule(mockDb, TEST_USER, {
      action: "create",
      title: "Netflix",
      amount: 649,
      transactionType: "expense",
      category: "Subscriptions & SaaS",
      frequency: "monthly",
      nextRunDate: "2027-02-01",
    });
    expect(recRes.success).toBe(true);

    const famRes = await handleManageFamily(mockDb, TEST_USER, {
      action: "log_transfer",
      memberId: GOAL_UUID,
      amount: 15000,
      accountId: ACC_UUID,
      transferDate: "2027-01-02",
    });
    expect(famRes.success).toBe(true);
  });

  it("manages loans, wealth vault, vehicles, stocks, tax, calendar, ledger & reconciliation", async () => {
    const mockDb = {
      from: vi.fn((table: string) => {
        if (table === "loans") {
          return makeChainMock(
            [{ id: GOAL_UUID, name: "Home Loan", outstanding_principal: 2500000, annual_interest_rate: 8.5, tenure_months: 180, status: "ACTIVE" }],
            { id: GOAL_UUID, name: "Home Loan", outstanding_principal: 2500000, annual_interest_rate: 8.5, tenure_months: 180, status: "ACTIVE" }
          );
        }
        if (table === "stock_transactions") {
          return makeChainMock([
            { symbol: "INFY", type: "BUY", quantity: 10, price: 1400, transaction_date: "2025-01-10" },
            { symbol: "INFY", type: "SELL", quantity: 10, price: 1800, transaction_date: "2026-06-15" },
          ]);
        }
        return makeChainMock(
          [],
          { id: GOAL_UUID, name: "Asset", status: "RESOLVED" }
        );
      }),
    } as unknown as SupabaseClient<Database>;

    const loans = await handleManageLoans(mockDb, TEST_USER, { action: "list" });
    expect(loans.summary?.activeCount).toBe(1);
    expect(loans.summary?.totalMonthlyEmi).toBeGreaterThan(0);

    const vault = await handleManageWealthVault(mockDb, TEST_USER, { action: "list" });
    expect(vault).toHaveProperty("summary");

    const veh = await handleManageVehicles(mockDb, TEST_USER, { action: "list" });
    expect(veh.vehicles).toEqual([]);

    const stk = await handleManageStocks(mockDb, TEST_USER, {
      action: "buy",
      symbol: "TCS",
      quantity: 2,
      price: 3800,
      transactionDate: "2027-01-02",
    });
    expect(stk.success).toBe(true);
    expect(stk.symbol).toBe("TCS");

    const tax = await handleGetTaxAnalysis(mockDb, TEST_USER, { assessmentYear: "2027-2028" });
    expect(tax.realized.equityLtcgGain).toBe(4000);

    const cal = await handleGetFinancialCalendar(mockDb, TEST_USER, 120);
    expect(cal).toHaveProperty("events");

    const dash = await handleGetDashboardSummary(mockDb, TEST_USER, "2027-01");
    expect(dash.month).toBe("2027-01");

    const recon = await handleManageReconciliation(mockDb, TEST_USER, {
      action: "resolve",
      issueId: GOAL_UUID,
      resolutionNote: "Verified",
    });
    expect(recon.success).toBe(true);

    await expect(
      handleManageLedgerJournals(mockDb, TEST_USER, {
        action: "post_manual",
        entryDate: "2027-01-02",
        description: "Unbalanced test",
        postings: [
          { accountCode: "5000_EXPENSE", direction: "DEBIT", amount: 100 },
          { accountCode: "1000_CASH", direction: "CREDIT", amount: 50 },
        ],
      })
    ).rejects.toThrow(/Unbalanced journal/);
  });
});
