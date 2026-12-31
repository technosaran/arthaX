import { describe, it, expect, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "../../src/types/database.types";

vi.mock("../../src/lib/backend/pythonAfceClient", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/lib/backend/pythonAfceClient")>();
  const { invokePythonAfceViaTestBridge } = await import("../helpers/pythonAfceTestBridge");
  return {
    ...actual,
    invokePythonAfce: invokePythonAfceViaTestBridge,
  };
});

import { handleGetNetWorth } from "../../src/mcp/tools/netWorth";
import { handleListAccounts } from "../../src/mcp/tools/accounts";
import { handleGetHoldings } from "../../src/mcp/tools/holdings";
import { handleGetBudgets } from "../../src/mcp/tools/budgets";
import { handleGetCashFlowForecast } from "../../src/mcp/tools/forecast";

describe("MCP Read Tools", () => {
  it("calculates net worth using embedded calculation engine", async () => {
    const mockDb = {
      from: vi.fn((table: string) => {
        const queryBuilder: Record<string, unknown> = {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockImplementation(() => {
            if (table === "accounts") {
              return Promise.resolve({
                data: [
                  { id: "acc-1", name: "HDFC Savings", balance: 100000, type: "SAVINGS", classification: "asset" },
                  { id: "acc-2", name: "ICICI Credit Card", balance: 25000, type: "CREDIT", classification: "liability" },
                ],
                error: null,
              });
            }
            if (table === "stock_holdings") {
              return Promise.resolve({
                data: [{ symbol: "RELIANCE", quantity: 10, current_price: 2500, avg_buy_price: 2400 }],
                error: null,
              });
            }
            if (table === "mutual_fund_holdings") {
              return Promise.resolve({
                data: [{ scheme_name: "Parag Parikh Flexi Cap", units: 100, current_nav: 75, avg_nav: 60, invested_amount: 6000 }],
                error: null,
              });
            }
            return Promise.resolve({ data: [], error: null });
          }),
        };
        return queryBuilder;
      }),
    } as unknown as SupabaseClient<Database>;

    const result = await handleGetNetWorth(mockDb, "user-test", "INR");
    expect(result).toHaveProperty("totalNetWorth");
    expect(result).toHaveProperty("liquidCash", 100000);
    expect(result).toHaveProperty("totalLiabilities", 25000);
    expect(result).toHaveProperty("stocksValuation", 25000);
    expect(result).toHaveProperty("mutualFundsValuation", 7500);
    expect(result.totalNetWorth).toBe(107500);
  });

  it("lists accounts respecting archived filter", async () => {
    const mockDb = {
      from: vi.fn(() => ({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        is: vi.fn().mockResolvedValue({
          data: [
            { id: "acc-1", name: "Axis Bank", balance: 50000, type: "SAVINGS", is_active: true, archived_at: null },
          ],
          error: null,
        }),
      })),
    } as unknown as SupabaseClient<Database>;

    const res = await handleListAccounts(mockDb, "user-test", false);
    expect(res).toBeDefined();
    expect(res.accounts).toHaveLength(1);
    expect(res.accounts[0].name).toBe("Axis Bank");
  });

  it("retrieves holdings across multiple asset classes", async () => {
    const mockDb = {
      from: vi.fn((table: string) => ({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockResolvedValue({
          data: table === "stock_holdings"
            ? [{ symbol: "TCS", quantity: 5, current_price: 3500 }]
            : [],
          error: null,
        }),
      })),
    } as unknown as SupabaseClient<Database>;

    const res = await handleGetHoldings(mockDb, "user-test", "stocks");
    expect(res).toBeDefined();
    expect(res.stocks).toHaveLength(1);
    expect(res.stocks?.[0].symbol).toBe("TCS");
  });

  it("retrieves budgets with spending calculations", async () => {
    const mockDb = {
      from: vi.fn((table: string) => {
        if (table === "budgets") {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockResolvedValue({
              data: [{ id: "b1", category: "Dining", monthly_limit: 15000 }],
              error: null,
            }),
          };
        }
        if (table === "expenses") {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            gte: vi.fn().mockReturnThis(),
            lte: vi.fn().mockResolvedValue({
              data: [{ id: "e1", category: "Dining", amount: 6500 }],
              error: null,
            }),
          };
        }
        return {} as unknown as ReturnType<SupabaseClient<Database>["from"]>;
      }),
    } as unknown as SupabaseClient<Database>;

    const res = await handleGetBudgets(mockDb, "user-test", "2026-11");
    expect(res).toBeDefined();
    expect(res.budgets).toHaveLength(1);
    expect(res.budgets[0].spent).toBe(6500);
    expect(res.budgets[0].remaining).toBe(8500);
  });

  it("projects cash flow runway and active recurring commitments via get_cash_flow_forecast", async () => {
    const mockDb = {
      from: vi.fn((table: string) => {
        const builder: Record<string, unknown> = {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          gte: vi.fn().mockReturnThis(),
          lte: vi.fn().mockReturnThis(),
          order: vi.fn().mockImplementation(() => {
            if (table === "recurring_rules") {
              return Promise.resolve({
                data: [
                  {
                    id: "rec-1",
                    title: "Rent",
                    amount: 25000,
                    transaction_type: "expense",
                    frequency: "monthly",
                    next_run_date: "2026-12-01",
                    category: "Housing",
                  },
                ],
                error: null,
              });
            }
            return Promise.resolve({ data: [], error: null });
          }),
        };
        if (table === "accounts") {
          builder.eq = vi.fn().mockResolvedValue({
            data: [{ id: "a1", name: "Savings", type: "SAVINGS", classification: "asset", balance: 240000 }],
            error: null,
          });
        } else if (table === "expenses") {
          builder.lte = vi.fn().mockResolvedValue({
            data: [
              { amount: 40000, category: "Food", title: "Groceries", expense_date: "2026-11-10" },
              { amount: 40000, category: "Rent", title: "Rent", expense_date: "2026-10-05" },
            ],
            error: null,
          });
        } else if (table === "income") {
          builder.lte = vi.fn().mockResolvedValue({
            data: [{ amount: 100000, received_date: "2026-11-01" }],
            error: null,
          });
        }
        return builder;
      }),
    } as unknown as SupabaseClient<Database>;

    const forecast = await handleGetCashFlowForecast(mockDb, "user-test", 6);
    expect(forecast.liquidCash).toBe(240000);
    expect(forecast.recurringCommitments.upcomingRules).toHaveLength(1);
    expect(forecast.runway).toBeDefined();
    expect(forecast.monthlyHistory.length).toBeGreaterThanOrEqual(1);
  });
});
