import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { calculateCryptoValuations, BinanceTicker } from "@/utils/binance";
import { callPythonAfceFn } from "./helpers/pythonAfceTestBridge";

describe("Audit Fixes Regression Suite (TypeScript Calculations & APIs)", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("preserves LDO token symbol instead of stripping 'LD' prefix while resolving LDUSDT Earn balance", () => {
    const tickers: Record<string, BinanceTicker> = {
      LDOUSDT: { symbol: "LDOUSDT", lastPrice: "2.50", priceChangePercent: "4.00" },
      BTCUSDT: { symbol: "BTCUSDT", lastPrice: "80000.00", priceChangePercent: "1.00" },
    };

    const result = calculateCryptoValuations(
      [
        { asset: "LDO", free: 100, locked: 0, total: 100 },
        { asset: "LDUSDT", free: 500, locked: 0, total: 500 },
        { asset: "LDBTC", free: 0.1, locked: 0, total: 0.1 },
      ],
      tickers
    );

    const ldo = result.assets.find((a) => a.asset === "LDO");
    const ldusdt = result.assets.find((a) => a.asset === "LDUSDT");
    const ldbtc = result.assets.find((a) => a.asset === "LDBTC");

    expect(ldo?.currentPriceUsd).toBe(2.5);
    expect(ldo?.totalValueUsd).toBe(250);
    expect(ldusdt?.currentPriceUsd).toBe(1);
    expect(ldusdt?.totalValueUsd).toBe(500);
    expect(ldbtc?.currentPriceUsd).toBe(80000);
    expect(ldbtc?.totalValueUsd).toBe(8000);
  });

  it("guards negative/non-finite inputs in Python AFCE calculate_zerodha_charges", async () => {
    const invalid = await callPythonAfceFn<{ total_charges: string; turnover: string }>("fno_charges", {
      instrument_type: "CE",
      side: "BUY",
      quantity: -10,
      price: 100,
    });
    expect(Number(invalid.total_charges)).toBe(0);
    expect(Number(invalid.turnover)).toBe(0);

    await expect(
      callPythonAfceFn("fno_charges", {
        instrument_type: "FUT",
        side: "SELL",
        quantity: "bad-input",
        price: 1000,
      })
    ).rejects.toThrow();
  });

  it("analytics GET excludes family-tagged expenses & matches alias budget categories to BudgetEngine", async () => {
    vi.doMock("@/utils/auth", () => ({
      getAuthenticatedUser: vi.fn(async () => ({
        user: { id: "u-1" },
        userId: "u-1",
        error: null,
      })),
    }));
    vi.doMock("@/utils/rateLimit", () => ({
      rateLimit: vi.fn(async () => ({ success: true, limit: 60, remaining: 59, reset: 60 })),
    }));
    vi.doMock("@/utils/redis", () => ({
      getCachedData: vi.fn(async () => null),
      setCachedData: vi.fn(async () => undefined),
      getUserCacheKey: vi.fn((uid: string, key: string) => `${uid}:${key}`),
    }));

    const tableRows: Record<string, unknown[]> = {
      accounts: [{ id: "a1", name: "HDFC", type: "Savings", classification: "asset", balance: 100000 }],
      expenses: [
        { id: "e1", amount: 2500, category: "Groceries", expense_date: "2026-11-05", title: "BigBasket", notes: null, tags: [] },
        { id: "e2", amount: 1500, category: "Groceries & Essentials", expense_date: "2026-11-08", title: "DMart", notes: null, tags: [] },
        { id: "e3", amount: 10000, category: "Family Support", expense_date: "2026-11-10", title: "Allowance", notes: "Family support transfer", tags: ["family_support"] },
        { id: "e4", amount: 5000, category: "Other", expense_date: "2026-11-11", title: "Moved money", notes: null, tags: [], transaction_type: "transfer_out" },
      ],
      income: [{ id: "i1", amount: 80000, category: "Salary", received_date: "2026-11-01" }],
      budgets: [{ category: "Groceries", amount: 10000 }],
    };

    const makeChain = (table: string) => {
      const chain = {
        select: () => chain,
        eq: () => chain,
        gte: () => chain,
        lte: () => chain,
        order: () => chain,
        limit: () => chain,
        maybeSingle: async () => ({ data: null, error: null }),
        upsert: async () => ({ error: null }),
        then: (resolve: (v: { data: unknown[]; error: null }) => void) =>
          resolve({ data: tableRows[table] ?? [], error: null }),
      };
      return chain;
    };

    vi.doMock("@/utils/supabase/admin", () => ({
      supabaseAdmin: { from: vi.fn((t: string) => makeChain(t)) },
    }));

    const { GET } = await import("@/app/api/v1/analytics/route");
    const res = await GET(new NextRequest("http://localhost:3000/api/v1/analytics?month=2026-11&refresh=true"));
    expect(res.status).toBe(200);
    const json = await res.json();

    // Excludes family_support and transfer_out: only 2500 + 1500 = 4000
    expect(json.data.monthlyCashFlow.totalExpense).toBe(4000);
    // Groceries budget merges spending across "Groceries" and "Groceries & Essentials"
    expect(json.data.budgetStatus).toHaveLength(1);
    expect(json.data.budgetStatus[0].spent).toBe(4000);
    expect(json.data.budgetStatus[0].remaining).toBe(6000);
  });

  it("tax API prioritizes higher-rate slab gains in loss set-off and validates POST ?slab=", async () => {
    vi.doMock("@/utils/auth", () => ({
      getAuthenticatedUser: vi.fn(async () => ({
        user: { id: "u-1" },
        userId: "u-1",
        error: null,
      })),
    }));
    vi.doMock("@/utils/rateLimit", () => ({
      rateLimit: vi.fn(async () => ({ success: true, limit: 60, remaining: 59, reset: 60 })),
    }));
    vi.doMock("@/utils/redis", () => ({
      getCachedData: vi.fn(async () => null),
      setCachedData: vi.fn(async () => undefined),
      getUserCacheKey: vi.fn((uid: string, key: string) => `${uid}:${key}`),
    }));

    const makeChain = (data: unknown) => {
      const chain = {
        select: () => chain,
        eq: () => chain,
        order: () => chain,
        maybeSingle: async () => ({ data, error: null }),
        then: (resolve: (v: { data: unknown; error: null }) => void) => resolve({ data, error: null }),
      };
      return chain;
    };

    vi.doMock("@/utils/supabase/admin", () => ({
      supabaseAdmin: {
        from: vi.fn((table: string) => {
          if (table === "user_settings") return makeChain({ tax_rule_overrides: {} });
          if (table === "stock_transactions") {
            return makeChain([
              // Equity LTCG = 1,50,000 (2023 -> 2026) -> 25k over 1.25L exempt @ 12.5%
              { symbol: "INFY", type: "BUY", quantity: 100, price: 1000, transaction_date: "2023-05-01" },
              { symbol: "INFY", type: "SELL", quantity: 100, price: 2500, transaction_date: "2026-06-01" },
              // Equity STCL = -50,000 (2026) -> should offset bullion STCG (30% slab) BEFORE equity LTCG (12.5%)
              { symbol: "ZOMATO", type: "BUY", quantity: 100, price: 1000, transaction_date: "2026-04-10" },
              { symbol: "ZOMATO", type: "SELL", quantity: 100, price: 500, transaction_date: "2026-06-15" },
            ]);
          }
          if (table === "bullion_transactions") {
            return makeChain([
              // Bullion STCG = +50,000 (slab rate 30%)
              { metal: "GOLD", type: "BUY", weight_grams: 10, price_per_gram: 5000, transaction_date: "2026-04-15" },
              { metal: "GOLD", type: "SELL", weight_grams: 10, price_per_gram: 10000, transaction_date: "2026-06-20" },
            ]);
          }
          return makeChain([]);
        }),
      },
    }));

    const { GET, POST } = await import("@/app/api/v1/analytics/tax/route");
    const res = await GET(new NextRequest("http://localhost:3000/api/v1/analytics/tax?ay=2027-2028&slab=0.3"));
    expect(res.status).toBe(200);
    const json = await res.json();

    // Optimal setoff neutralizes 30% bullion STCG (50k -> 0 tax), leaving 25k taxable equity LTCG (3,125 tax)
    expect(json.data.realized.bullionStcgTax).toBe(0);
    expect(json.data.realized.equityLtcgTaxable).toBe(25000);
    expect(json.data.realized.equityLtcgTax).toBe(3125);

    const badPost = await POST(
      new NextRequest("http://localhost:3000/api/v1/analytics/tax?slab=notanumber", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      })
    );
    expect(badPost.status).toBe(400);

    const outOfRangePost = await POST(
      new NextRequest("http://localhost:3000/api/v1/analytics/tax?slab=0.90", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      })
    );
    expect(outOfRangePost.status).toBe(400);
  });

  it("bullion & bonds transactions guard concurrent BUY updates and use proportional bond cost reduction", async () => {
    vi.doMock("@/utils/auth", () => ({
      getAuthenticatedUser: vi.fn(async () => ({
        user: { id: "u-1" },
        userId: "u-1",
        error: null,
      })),
    }));
    vi.doMock("@/utils/rateLimit", () => ({
      rateLimit: vi.fn(async () => ({ success: true, limit: 60, remaining: 59, reset: 60 })),
    }));
    vi.doMock("@/utils/redis", () => ({
      invalidateCachedData: vi.fn(async () => undefined),
      getUserCacheKey: vi.fn((uid: string, key: string) => `${uid}:${key}`),
      CACHE_KEYS: { BONDS: "bonds", PORTFOLIO: "portfolio" },
    }));
    vi.doMock("@/lib/backend/cacheInvalidation", () => ({
      invalidateUserCaches: vi.fn(async () => undefined),
    }));
    vi.doMock("@/lib/backend/accountOwnership", () => ({
      verifyUserAccountOwnership: vi.fn(async () => ({ valid: true })),
    }));

    const rollbackDeletes: string[] = [];
    const updatedBondPayloads: Array<Record<string, unknown>> = [];
    let simulateBuyConflict = false;

    const makeBuilder = (table: string) => {
      let op = "select";
      const b = {
        select: () => b,
        eq: () => b,
        order: () => b,
        limit: () => b,
        insert: () => {
          op = "insert";
          return b;
        },
        update: (payload: Record<string, unknown>) => {
          op = "update";
          if (table === "bond_holdings") updatedBondPayloads.push(payload);
          return b;
        },
        delete: () => {
          op = "delete";
          if (table === "bullion_transactions" || table === "bond_transactions") {
            rollbackDeletes.push(table);
          }
          return b;
        },
        single: async () => {
          if (table === "bullion_holdings") {
            return {
              data: { id: "11111111-1111-4111-8111-111111111111", metal: "GOLD", name: "Coin", weight_grams: 10, quantity: 1, total_buy_price: 80000 },
              error: null,
            };
          }
          if (table === "bond_holdings") {
            return {
              data: { id: "22222222-2222-4222-8222-222222222222", isin: "INE001A01010", quantity: 3, avg_buy_price: 333.33, invested_amount: 1000, platform: "INDIABONDS" },
              error: null,
            };
          }
          return { data: { id: "tx-1" }, error: null };
        },
        maybeSingle: async () => {
          if (op === "update" && simulateBuyConflict) {
            return { data: null, error: null };
          }
          return { data: { id: "ok" }, error: null };
        },
      };
      return b;
    };

    vi.doMock("@/utils/supabase/admin", () => ({
      supabaseAdmin: { from: vi.fn((t: string) => makeBuilder(t)) },
    }));

    const { POST: postBullionTx } = await import("@/app/api/v1/bullion/transactions/route");
    const { POST: postBondTx } = await import("@/app/api/v1/bonds/transactions/route");

    // 1. Concurrent bullion BUY returns 409 and rolls back ledger row
    simulateBuyConflict = true;
    const bullionBuyRes = await postBullionTx(
      new NextRequest("http://localhost:3000/api/v1/bullion/transactions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          holding_id: "11111111-1111-4111-8111-111111111111",
          metal: "GOLD",
          type: "BUY",
          weight_grams: 5,
          price_per_gram: 8500,
        }),
      })
    );
    expect(bullionBuyRes.status).toBe(409);
    expect(rollbackDeletes).toContain("bullion_transactions");

    // 2. Partial bond SELL proportionally reduces invested_amount (2/3 of 1000 = 666.67, not 2 * 333.33 = 666.66)
    simulateBuyConflict = false;
    const bondSellRes = await postBondTx(
      new NextRequest("http://localhost:3000/api/v1/bonds/transactions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          holding_id: "22222222-2222-4222-8222-222222222222",
          type: "SELL",
          quantity: 1,
          price: 350,
          amount: 350,
        }),
      })
    );
    expect(bondSellRes.status).toBe(201);
    expect(updatedBondPayloads[0]?.invested_amount).toBe(666.67);
  });

  it("hardens MCP tools (bullion quantity/cost valuation, crypto asset key, budget month filter & transfer exclusion, active accounts, transfer same-account guard)", async () => {
    const { handleGetHoldings } = await import("@/mcp/tools/holdings");
    const { handleGetBudgets } = await import("@/mcp/tools/budgets");
    const { handleListAccounts } = await import("@/mcp/tools/accounts");
    const { handleRecordExpense, handleRecordTransfer } = await import("@/mcp/tools/recordAction");

    interface MockBuilder {
      select: () => MockBuilder;
      eq: () => MockBuilder;
      is: () => MockBuilder;
      gte: () => MockBuilder;
      lte: () => MockBuilder;
      then: (resolve: (v: { data: unknown[]; error: null }) => void) => void;
    }

    const mockDb = {
      from: vi.fn((table: string) => {
        const b: MockBuilder = {
          select: () => b,
          eq: () => b,
          is: () => b,
          gte: () => b,
          lte: () => b,
          then: (resolve: (v: { data: unknown[]; error: null }) => void) => {
            if (table === "bullion_holdings") {
              resolve({
                data: [{ id: "b1", metal: "GOLD", weight_grams: 10, quantity: 4, total_buy_price: 320000, purity: "24K" }],
                error: null,
              });
            } else if (table === "crypto_holdings") {
              resolve({
                data: [{ id: "c1", asset: "BTC", total_quantity: 0.2, current_price_usd: 90000, total_value_usd: 18000 }],
                error: null,
              });
            } else if (table === "budgets") {
              resolve({
                data: [
                  { id: "bg1", category: "Groceries", amount: 10000, month_year: "2026-11" },
                  { id: "bg2", category: "Groceries", amount: 5000, month_year: "2026-10" },
                ],
                error: null,
              });
            } else if (table === "expenses") {
              resolve({
                data: [
                  { id: "e1", category: "Groceries & Essentials", amount: 3000, title: "DMart", tags: [] },
                  { id: "e2", category: "Family & Child Care", amount: 8000, title: "Money sent to Mom", tags: ["family"] },
                ],
                error: null,
              });
            } else if (table === "accounts") {
              resolve({
                data: [
                  { id: "a1", name: "HDFC", type: "Savings", classification: "asset", balance: 50000, is_active: true, archived_at: null },
                  { id: "a2", name: "Old", type: "Savings", classification: "asset", balance: 99000, is_active: false, archived_at: null },
                  { id: "a3", name: "Card", type: "Credit Card", classification: "asset", balance: 10000, is_active: true, archived_at: null },
                ],
                error: null,
              });
            } else {
              resolve({ data: [], error: null });
            }
          },
        };
        return b;
      }),
    } as unknown as import("@supabase/supabase-js").SupabaseClient<import("@/types/database.types").Database>;

    const holdings = await handleGetHoldings(mockDb, "u-1", "all");
    expect(holdings.bullion?.[0].weightGrams).toBe(40);
    expect(holdings.bullion?.[0].currentValue).toBe(320000);
    expect(holdings.crypto?.[0].symbol).toBe("BTC");

    const budgets = await handleGetBudgets(mockDb, "u-1", "2026-11");
    expect(budgets.budgets).toHaveLength(1);
    expect(budgets.budgets[0].limit).toBe(10000);
    expect(budgets.budgets[0].spent).toBe(3000);

    const accounts = await handleListAccounts(mockDb, "u-1", false);
    expect(accounts.totalAccounts).toBe(2);
    expect(accounts.summary.totalAssets).toBe(50000);
    expect(accounts.summary.totalLiabilities).toBe(10000);
    expect(accounts.summary.netCash).toBe(40000);

    await expect(
      handleRecordExpense(mockDb, "u-1", { accountId: "a1", amount: Infinity, category: "Food", title: "Test" })
    ).rejects.toThrow(/Amount must be greater than zero/);

    await expect(
      handleRecordTransfer(mockDb, "u-1", { fromAccountId: "a1", toAccountId: "a1", amount: 500 })
    ).rejects.toThrow(/distinct/);
  });

  it("allows linked Telegram users to run 6-char word commands like 'status' without link-token hijacking", async () => {
    vi.doMock("@/utils/rateLimit", () => ({
      rateLimit: vi.fn(async () => ({ success: true })),
      checkAndSetIdempotency: vi.fn(async () => true),
      releaseIdempotency: vi.fn(async () => undefined),
    }));
    vi.doMock("@/utils/telegram", async (importOriginal) => {
      const actual = await importOriginal<typeof import("@/utils/telegram")>();
      return {
        ...actual,
        sendTelegramMessage: vi.fn(async () => ({ success: true, messageId: 1 })),
      };
    });
    vi.doMock("@/utils/supabase/admin", () => ({
      supabaseAdmin: {
        from: vi.fn((table: string) => {
          interface MockAdminBuilder {
            select: () => MockAdminBuilder;
            eq: () => MockAdminBuilder;
            limit: () => MockAdminBuilder;
            maybeSingle: () => Promise<{ data: unknown; error: null }>;
            then: (resolve: (v: { data: unknown[]; error: null }) => void) => void;
          }
          const b: MockAdminBuilder = {
            select: () => b,
            eq: () => b,
            limit: () => b,
            maybeSingle: async () =>
              table === "user_settings"
                ? { data: { id: "u-linked", name: "Saran", telegram_chat_id: "12345" }, error: null }
                : { data: null, error: null },
            then: (resolve: (v: { data: unknown[]; error: null }) => void) =>
              resolve({
                data: table === "accounts" ? [{ id: "a1", name: "HDFC", balance: 45000, classification: "asset", is_active: true }] : [],
                error: null,
              }),
          };
          return b;
        }),
      },
    }));

    const { POST } = await import("@/app/api/webhooks/telegram/route");
    const req = new NextRequest("http://localhost:3000/api/webhooks/telegram", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        update_id: 998877,
        message: {
          message_id: 55,
          chat: { id: 12345 },
          from: { first_name: "Saran" },
          text: "status",
        },
      }),
    });
    const res = await POST(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.status).toBe("status_sent");
  });
});
