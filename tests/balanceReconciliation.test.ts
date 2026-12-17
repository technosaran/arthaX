import { describe, it, expect, vi, beforeEach } from "vitest";
import { POST as uploadStatement } from "@/app/api/v1/statements/upload/route";
import { NextRequest } from "next/server";
import { supabaseAdmin } from "@/utils/supabase/admin";

vi.mock("@/utils/auth", () => ({
  getAuthenticatedUser: vi.fn(),
}));

vi.mock("@/utils/rateLimit", () => ({
  rateLimit: vi.fn().mockResolvedValue({ success: true }),
}));

vi.mock("@/utils/redis", () => ({
  invalidateCachedData: vi.fn().mockResolvedValue(true),
  getUserCacheKey: vi.fn((uid, key) => `arthax:cache:${uid}:${key}`),
  CACHE_KEYS: {
    ACCOUNTS: "accounts",
    EXPENSES: "expenses",
    INCOME: "income",
    PORTFOLIO: "portfolio",
    LEDGER: "ledger",
    TRANSFERS: "transfers",
  },
}));

vi.mock("@/utils/transfers", () => ({
  reconcileInternalTransfers: vi.fn().mockResolvedValue({
    success: true,
    transfersReconciled: 0,
    expensesCleaned: 0,
    incomeCleaned: 0,
  }),
}));

vi.mock("@/utils/supabase/admin", () => {
  const mockFrom = vi.fn();
  return {
    supabaseAdmin: {
      from: mockFrom,
    },
  };
});

describe("Account Balance Reconciliation & Out-of-Order Import Suite", () => {
  const userId = "usr-balance-reconcile-test";
  const targetAccountId = "99999999-9999-4999-8999-999999999999";

  beforeEach(() => {
    vi.clearAllMocks();
    global.fetch = vi.fn();
  });

  type SupabaseFromReturn = ReturnType<typeof supabaseAdmin.from>;
  type AuthUser = import("@supabase/supabase-js").User;
  type MockRow = Record<string, unknown>;

  function createChainedMock(options?: {
    singleData?: MockRow | null;
    maybeSingleData?: MockRow | null;
    queryData?: MockRow[];
    onUpdate?: (data: MockRow) => void;
    onUpsert?: (data: MockRow | MockRow[]) => void;
  }): SupabaseFromReturn {
    const chain: Record<string, unknown> = {
      select: vi.fn().mockReturnThis(),
      insert: vi.fn().mockReturnThis(),
      update: vi.fn().mockImplementation((data: MockRow) => {
        if (options?.onUpdate) options.onUpdate(data);
        return chain;
      }),
      upsert: vi.fn().mockImplementation((data: MockRow | MockRow[]) => {
        if (options?.onUpsert) options.onUpsert(data);
        return chain;
      }),
      delete: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      gt: vi.fn().mockReturnThis(),
      gte: vi.fn().mockReturnThis(),
      is: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockImplementation(() => Promise.resolve({ data: options?.queryData ?? [], error: null })),
      maybeSingle: vi.fn().mockImplementation(() => Promise.resolve({ data: options?.maybeSingleData ?? null, error: null })),
      single: vi.fn().mockImplementation(() => Promise.resolve({ data: options?.singleData ?? { id: "test-stmt-id" }, error: null })),
    };
    return chain as unknown as SupabaseFromReturn;
  }

  it("updates account balance when uploading the latest verified statement", async () => {
    const { getAuthenticatedUser } = await import("@/utils/auth");
    vi.mocked(getAuthenticatedUser).mockResolvedValueOnce({
      user: { id: userId } as unknown as AuthUser,
      userId,
      error: null,
    });

    // Mock Python backend calculation response
    vi.mocked(global.fetch).mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          result: {
            bank_name: "SBI",
            parser_version: "2.1.0",
            metadata: {
              statement_period_start: "2026-02-01",
              statement_period_end: "2026-02-28",
              opening_balance: 50000,
              closing_balance: 75000,
            },
            validation: {
              is_valid: true,
              total_credits: 30000,
              total_debits: 5000,
              errors: [],
            },
            transactions: [],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    let updatedAccountBalance: number | null = null;

    vi.mocked(supabaseAdmin.from).mockImplementation((table: string): SupabaseFromReturn => {
      if (table === "accounts") {
        return createChainedMock({
          onUpdate: (data) => {
            updatedAccountBalance = typeof data.balance === "number" ? data.balance : null;
          },
        });
      }
      if (table === "bank_statements") {
        return createChainedMock({
          maybeSingleData: null, // No duplicate file
          singleData: { id: "stmt-feb-2026" },
          queryData: [], // No newer statements exist
        });
      }
      return createChainedMock();
    });

    const formData = new FormData();
    formData.append("file", new File(["%PDF-1.4\ntest pdf content"], "sbi_feb_2026.pdf", { type: "application/pdf" }));
    formData.append("accountId", targetAccountId);

    const req = new NextRequest("http://localhost:3000/api/v1/statements/upload", {
      method: "POST",
      body: formData,
    });

    const res = await uploadStatement(req);
    expect(res.status).toBe(200);

    // Verified: Account balance was updated to 75000
    expect(updatedAccountBalance).toBe(75000);
  });

  it("preserves newer account balance when an older statement is uploaded out-of-order", async () => {
    const { getAuthenticatedUser } = await import("@/utils/auth");
    vi.mocked(getAuthenticatedUser).mockResolvedValueOnce({
      user: { id: userId } as unknown as AuthUser,
      userId,
      error: null,
    });

    // Mock Python backend calculation response for older statement (January 2026)
    vi.mocked(global.fetch).mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          result: {
            bank_name: "SBI",
            parser_version: "2.1.0",
            metadata: {
              statement_period_start: "2026-01-01",
              statement_period_end: "2026-01-31", // Older period
              opening_balance: 40000,
              closing_balance: 50000, // Should NOT overwrite Feb balance
            },
            validation: {
              is_valid: true,
              total_credits: 15000,
              total_debits: 5000,
              errors: [],
            },
            transactions: [],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    let accountUpdated = false;

    vi.mocked(supabaseAdmin.from).mockImplementation((table: string): SupabaseFromReturn => {
      if (table === "accounts") {
        return createChainedMock({
          maybeSingleData: { id: targetAccountId },
          onUpdate: () => {
            accountUpdated = true;
          },
        });
      }
      if (table === "bank_statements") {
        return createChainedMock({
          maybeSingleData: null, // No duplicate file
          singleData: { id: "stmt-jan-2026" },
          queryData: [{ id: "stmt-feb-2026", period_end: "2026-02-28" }], // A newer verified statement exists!
        });
      }
      return createChainedMock();
    });

    const formData = new FormData();
    formData.append("file", new File(["%PDF-1.4\ntest pdf content"], "sbi_jan_2026.pdf", { type: "application/pdf" }));
    formData.append("accountId", targetAccountId);

    const req = new NextRequest("http://localhost:3000/api/v1/statements/upload", {
      method: "POST",
      body: formData,
    });

    const res = await uploadStatement(req);
    expect(res.status).toBe(200);

    // Verified: Account balance was NOT updated because a newer verified statement exists!
    expect(accountUpdated).toBe(false);
  });

  it("blocks silent import and does not update account balance when statement validation fails with discrepancy", async () => {
    const { getAuthenticatedUser } = await import("@/utils/auth");
    vi.mocked(getAuthenticatedUser).mockResolvedValueOnce({
      user: { id: userId } as unknown as AuthUser,
      userId,
      error: null,
    });

    // Mock statement with mathematical discrepancy (validation.is_valid = false)
    vi.mocked(global.fetch).mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          success: false,
          parsing_success: true,
          validation_passed: false,
          reconciliation_status: "DISCREPANCY",
          import_eligible: false,
          result: {
            bank_name: "SBI",
            parser_version: "2.1.0",
            import_eligible: false,
            metadata: {
              statement_period_start: "2026-03-01",
              statement_period_end: "2026-03-31",
              opening_balance: 50000,
              closing_balance: 999999, // Unverified closing balance
            },
            validation: {
              is_valid: false,
              reconciliation_tier: "DISCREPANCY",
              total_credits: 10000,
              total_debits: 2000,
              errors: ["Mathematical discrepancy: opening + credits - debits != closing"],
            },
            transactions: [],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    let accountUpdated = false;
    let canonicalUpserted = false;

    vi.mocked(supabaseAdmin.from).mockImplementation((table: string): SupabaseFromReturn => {
      if (table === "accounts") {
        return createChainedMock({
          maybeSingleData: { id: targetAccountId },
          onUpdate: () => {
            accountUpdated = true;
          },
        });
      }
      if (table === "canonical_transactions") {
        return createChainedMock({
          onUpsert: () => {
            canonicalUpserted = true;
          },
        });
      }
      if (table === "bank_statements") {
        return createChainedMock({
          maybeSingleData: null,
          singleData: { id: "stmt-discrepancy" },
        });
      }
      return createChainedMock();
    });

    const formData = new FormData();
    formData.append("file", new File(["%PDF-1.4\ntest pdf content"], "sbi_mar_2026.pdf", { type: "application/pdf" }));
    formData.append("account_id", targetAccountId);

    const req = new NextRequest("http://localhost:3000/api/v1/statements/upload", {
      method: "POST",
      body: formData,
    });

    const res = await uploadStatement(req);
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.importEligible).toBe(false);
    expect(body.importedCount).toBe(0);

    // Verified: Discrepant statement does not touch account balance or canonical ledger
    expect(accountUpdated).toBe(false);
    expect(canonicalUpserted).toBe(false);
  });
});
