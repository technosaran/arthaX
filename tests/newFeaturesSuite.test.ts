import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { getAuthenticatedUser } from "@/utils/auth";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { GET as exportGet } from "@/app/api/v1/workspace/export/route";
import { POST as rulesPost, DELETE as rulesDelete } from "@/app/api/v1/transactions/rules/route";

vi.mock("@/utils/auth", () => ({
  getAuthenticatedUser: vi.fn(),
}));

vi.mock("@/utils/supabase/admin", () => ({
  supabaseAdmin: {
    from: vi.fn(),
    rpc: vi.fn(),
  },
}));

vi.mock("@/utils/transfers", () => ({
  reconcileInternalTransfers: vi.fn().mockResolvedValue({
    transfersReconciled: 2,
    expensesCleaned: 2,
    incomeCleaned: 2,
  }),
}));

vi.mock("@/lib/backend/cacheInvalidation", () => ({
  invalidateUserCaches: vi.fn().mockResolvedValue(true),
}));

describe("ArthaX Production Re-Engineering: New Financial Features Suite", () => {
  const mockedAuth = vi.mocked(getAuthenticatedUser);
  const mockedSupabase = vi.mocked(supabaseAdmin);
  const testUserId = "user-finance-audit-123";

  beforeEach(() => {
    vi.clearAllMocks();
    mockedAuth.mockResolvedValue({
      user: { id: testUserId, email: "finance@arthax.test" } as unknown as import("@supabase/supabase-js").User,
      userId: testUserId,
      error: null,
    });
  });

  // =========================================================================
  // 1. WORKSPACE EXPORT & RECOVERY
  // =========================================================================
  describe("Workspace Data Export & Recovery (/api/v1/workspace/export)", () => {
    it("exports complete JSON tenant data bundle scoped strictly to authenticated user", async () => {
      mockedSupabase.from.mockImplementation(((table: string) => {
        const queryBuilder: Record<string, unknown> = {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockImplementation((col: string, val: string) => {
            expect(col).toBe("user_id");
            expect(val).toBe(testUserId);
            return queryBuilder;
          }),
          order: vi.fn().mockReturnThis(),
          limit: vi.fn().mockReturnThis(),
          then: vi.fn((resolve) => {
            if (table === "accounts") {
              resolve({
                data: [
                  { id: "acc-1", name: "HDFC Savings", type: "SAVINGS", balance: 50000 },
                ],
                error: null,
              });
            } else if (table === "expenses") {
              resolve({
                data: [
                  { id: "exp-1", expense_date: "2026-11-20", title: "Cloud Hosting", amount: 1200, category: "Tech" },
                ],
                error: null,
              });
            } else {
              resolve({ data: [], error: null });
            }
          }),
        };
        return queryBuilder;
      }) as unknown as typeof supabaseAdmin.from);

      const req = new NextRequest("https://arthax.vercel.app/api/v1/workspace/export?format=json");
      const res = await exportGet(req);
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.success).toBe(true);
      expect(json.data.metadata.user_id).toBe(testUserId);
      expect(json.data.accounts).toHaveLength(1);
      expect(json.data.accounts[0].name).toBe("HDFC Savings");
      expect(json.data.expenses[0].amount).toBe(1200);
    });

    it("exports standard CSV format with correct Content-Type and Disposition headers", async () => {
      mockedSupabase.from.mockImplementation(((table: string) => {
        const queryBuilder: Record<string, unknown> = {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          order: vi.fn().mockReturnThis(),
          limit: vi.fn().mockReturnThis(),
          then: vi.fn((resolve) => {
            if (table === "expenses") {
              resolve({
                data: [
                  { id: "exp-1", expense_date: "2026-11-20", title: "Office Supplies", category: "Office", amount: 450, account_id: "acc-1", merchant: "Amazon", notes: "Stationery" },
                ],
                error: null,
              });
            } else {
              resolve({ data: [], error: null });
            }
          }),
        };
        return queryBuilder;
      }) as unknown as typeof supabaseAdmin.from);

      const req = new NextRequest("https://arthax.vercel.app/api/v1/workspace/export?format=csv&entity=expenses");
      const res = await exportGet(req);
      const text = await res.text();

      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/csv");
      expect(res.headers.get("content-disposition")).toContain("attachment; filename=");
      expect(text).toContain("=== EXPENSES ===");
      expect(text).toContain("Office Supplies");
      expect(text).toContain("Amazon");
    });

    it("exports portfolio holdings in both JSON and CSV formats", async () => {
      mockedSupabase.from.mockImplementation(((table: string) => {
        const queryBuilder: Record<string, unknown> = {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockImplementation((col: string, val: string) => {
            expect(col).toBe("user_id");
            expect(val).toBe(testUserId);
            return queryBuilder;
          }),
          order: vi.fn().mockReturnThis(),
          limit: vi.fn().mockReturnThis(),
          then: vi.fn((resolve) => {
            if (table === "stock_holdings") {
              resolve({
                data: [{ symbol: "RELIANCE", exchange: "NSE", quantity: 10, avg_buy_price: 2400, current_price: 2600, source: "ZERODHA" }],
                error: null,
              });
            } else if (table === "bond_holdings") {
              resolve({
                data: [{ name: "NHAI 7.9% 2030", isin: "INE906B07FE1", quantity: 5, avg_buy_price: 1015, current_price: 1030, bond_type: "PSU" }],
                error: null,
              });
            } else if (table === "bullion_holdings") {
              resolve({
                data: [{ metal: "GOLD", name: "24K Bar", weight_grams: 10, buy_price_per_gram: 7200, purity: "24K", storage_location: "LOCKER" }],
                error: null,
              });
            } else if (table === "crypto_holdings") {
              resolve({
                data: [{ asset: "BTC", name: "Bitcoin", total_quantity: 0.25, current_price_usd: 95000 }],
                error: null,
              });
            } else if (table === "fno_positions") {
              resolve({
                data: [{ symbol: "NIFTY26DEC25000CE", quantity: 75, avg_price: 145, ltp: 180, status: "OPEN" }],
                error: null,
              });
            } else {
              resolve({ data: [], error: null });
            }
          }),
        };
        return queryBuilder;
      }) as unknown as typeof supabaseAdmin.from);

      const jsonRes = await exportGet(new NextRequest("https://arthax.vercel.app/api/v1/workspace/export?format=json"));
      const jsonBody = await jsonRes.json();
      expect(jsonRes.status).toBe(200);
      expect(jsonBody.data.portfolio.stocks).toHaveLength(1);
      expect(jsonBody.data.portfolio.stocks[0].symbol).toBe("RELIANCE");

      const csvRes = await exportGet(new NextRequest("https://arthax.vercel.app/api/v1/workspace/export?format=csv&entity=portfolio"));
      const csvText = await csvRes.text();
      expect(csvRes.status).toBe(200);
      expect(csvText).toContain("=== PORTFOLIO HOLDINGS ===");
      expect(csvText).toContain("RELIANCE");
      expect(csvText).toContain("NHAI 7.9% 2030");
      expect(csvText).toContain("1015");
      expect(csvText).toContain("GOLD (24K Bar)");
      expect(csvText).toContain("7200");
      expect(csvText).toContain("LOCKER");
      expect(csvText).toContain('"BTC","0.25"');
      expect(csvText).toContain('"NIFTY26DEC25000CE","75","145","180","OPEN"');
    });
  });

  // =========================================================================
  // 2. TRANSACTION INTELLIGENCE FEEDBACK
  // =========================================================================
  describe("Transaction Intelligence Rules (/api/v1/transactions/rules)", () => {
    it("creates a new user classification rule and applies it retrospectively", async () => {
      mockedSupabase.from.mockImplementation((() => {
        const queryBuilder: Record<string, unknown> = {
          upsert: vi.fn().mockReturnThis(),
          select: vi.fn().mockReturnThis(),
          single: vi.fn().mockResolvedValue({
            data: {
              id: "rule-1",
              user_id: testUserId,
              match_field: "NARATION_CONTAINS",
              match_pattern: "SWIGGY",
              assigned_category: "Dining",
              assigned_type: "EXPENSE",
            },
            error: null,
          }),
          update: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          ilike: vi.fn().mockResolvedValue({ data: [], error: null }),
        };
        return queryBuilder;
      }) as unknown as typeof supabaseAdmin.from);

      const req = new NextRequest("https://arthax.vercel.app/api/v1/transactions/rules", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          match_field: "NARATION_CONTAINS",
          match_pattern: "SWIGGY",
          assigned_category: "Dining",
          assigned_type: "EXPENSE",
        }),
      });

      const res = await rulesPost(req);
      const json = await res.json();

      expect(res.status).toBe(201);
      expect(json.success).toBe(true);
      expect(json.data.match_pattern).toBe("SWIGGY");
      expect(json.data.assigned_category).toBe("Dining");
    });

    it("deletes a user classification rule cleanly with user_id scoping", async () => {
      mockedSupabase.from.mockImplementation((() => {
        const queryBuilder: Record<string, unknown> = {
          delete: vi.fn().mockReturnThis(),
          eq: vi.fn().mockImplementation((col: string, val: string) => {
            if (col === "user_id") expect(val).toBe(testUserId);
            if (col === "id") expect(val).toBe("rule-1");
            return queryBuilder;
          }),
          then: vi.fn((resolve) => resolve({ error: null })),
        };
        return queryBuilder;
      }) as unknown as typeof supabaseAdmin.from);

      const req = new NextRequest("https://arthax.vercel.app/api/v1/transactions/rules?id=rule-1", {
        method: "DELETE",
      });

      const res = await rulesDelete(req);
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.success).toBe(true);
      expect(json.data.deleted).toBe(true);
    });
  });
});
