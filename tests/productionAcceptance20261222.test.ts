import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import type { User } from "@supabase/supabase-js";

import { summarizeAccountBalances } from "@/utils/money";
import { callPythonAfceAsgi, callPythonAfceFn } from "./helpers/pythonAfceTestBridge";

const TEST_USER_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_ACCOUNT_ID = "99999999-9999-4999-8999-999999999999";

const mocks = vi.hoisted(() => ({
  getAuthenticatedUser: vi.fn(),
  invalidateUserCaches: vi.fn(),
  from: vi.fn(),
  rpc: vi.fn(),
  verifyAndPurgeUserCaches: vi.fn(),
  bestEffortRevokeExternalIntegrations: vi.fn(),
  purgeUserVaultBucket: vi.fn(),
  fetchBinanceSpotAccount: vi.fn(),
  fetchBinanceApiRestrictions: vi.fn(),
  runZerodhaCronSync: vi.fn(),
  syncUserGmailStatements: vi.fn(),
}));

vi.mock("@/utils/auth", () => ({
  getAuthenticatedUser: mocks.getAuthenticatedUser,
}));

vi.mock("@/utils/rateLimit", () => ({
  rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 50, limit: 60, reset: 12345 }),
  checkAndSetIdempotency: vi.fn().mockResolvedValue(true),
  checkAndSetIdempotencyStrict: vi.fn().mockResolvedValue("claimed"),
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

vi.mock("@/lib/backend/pythonAfceClient", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/backend/pythonAfceClient")>();
  const { invokePythonAfceViaTestBridge } = await import("./helpers/pythonAfceTestBridge");
  return {
    ...actual,
    invokePythonAfce: invokePythonAfceViaTestBridge,
  };
});

vi.mock("@/lib/backend/storageCleanup", () => ({
  bestEffortRevokeExternalIntegrations: mocks.bestEffortRevokeExternalIntegrations,
  purgeUserVaultBucket: mocks.purgeUserVaultBucket,
  verifyAndPurgeUserCaches: mocks.verifyAndPurgeUserCaches,
}));

vi.mock("@/utils/coalesce", () => ({
  coalesceInFlight: vi.fn(async (_k: string, fn: () => Promise<unknown>) => fn()),
  getUserCacheVersion: vi.fn().mockResolvedValue(1),
}));

vi.mock("@/utils/redis", () => ({
  redis: null,
  isRedisConfigured: false,
  getCachedData: vi.fn().mockResolvedValue(null),
  setCachedData: vi.fn().mockResolvedValue(undefined),
  invalidateCachedData: vi.fn().mockResolvedValue(undefined),
  getUserCacheKey: (uid: string, key: string) => `arthax:cache:${uid}:${key}`,
  CACHE_KEYS: { SETTINGS: "settings", ZERODHA: "zerodha", TELEGRAM: "telegram", GOALS: "goals" },
}));

vi.mock("@/utils/tenantCache", () => ({
  getTenantVersionedCache: vi.fn().mockResolvedValue({ data: null, cacheKey: "mock-key", version: 1 }),
  setTenantVersionedCache: vi.fn().mockResolvedValue(undefined),
  invalidateUserL1Cache: vi.fn(),
}));

vi.mock("@/lib/backend/marketValuation", async () => {
  const actual = await vi.importActual<typeof import("@/lib/backend/marketValuation")>(
    "@/lib/backend/marketValuation"
  );
  return {
    ...actual,
    fetchBatchStockQuotes: vi.fn().mockResolvedValue({
      quotes: new Map(),
      meta: { provider: "mock", isStale: false, errors: [] },
    }),
    fetchLiveBullionRates: vi.fn().mockResolvedValue({
      rates: { gold_24k_per_gram: 7500, gold_22k_per_gram: 6875, silver_per_gram: 90 },
      isFallback: true,
      source: "mock",
    }),
  };
});

vi.mock("@/utils/binance", async () => {
  const actual = await vi.importActual<typeof import("@/utils/binance")>("@/utils/binance");
  return {
    ...actual,
    fetchBinanceSpotAccount: mocks.fetchBinanceSpotAccount,
    fetchBinanceApiRestrictions: mocks.fetchBinanceApiRestrictions,
  };
});

vi.mock("@/utils/zerodhaCron", () => ({
  runZerodhaCronSync: mocks.runZerodhaCronSync,
}));

vi.mock("@/utils/gmail", () => ({
  syncUserGmailStatements: mocks.syncUserGmailStatements,
}));

vi.mock("@/utils/supabase/admin", () => ({
  supabaseAdmin: {
    from: mocks.from,
    rpc: mocks.rpc,
    auth: {
      admin: {
        getUserById: vi.fn().mockResolvedValue({ data: { user: { id: TEST_USER_ID } }, error: null }),
      },
    },
  },
}));

function makeChain(result: { data?: unknown; error?: unknown; count?: number | null }) {
  const resolved = { data: result.data ?? null, error: result.error ?? null, count: result.count ?? null };
  const chain: Record<string, unknown> = {
    select: vi.fn().mockImplementation(() => chain),
    insert: vi.fn().mockImplementation(() => chain),
    update: vi.fn().mockImplementation(() => chain),
    upsert: vi.fn().mockResolvedValue({ error: null }),
    delete: vi.fn().mockImplementation(() => chain),
    eq: vi.fn().mockImplementation(() => chain),
    neq: vi.fn().mockImplementation(() => chain),
    gte: vi.fn().mockImplementation(() => chain),
    lt: vi.fn().mockImplementation(() => chain),
    lte: vi.fn().mockImplementation(() => chain),
    order: vi.fn().mockImplementation(() => chain),
    limit: vi.fn().mockImplementation(() => chain),
    range: vi.fn().mockResolvedValue(resolved),
    single: vi.fn().mockResolvedValue(resolved),
    maybeSingle: vi.fn().mockResolvedValue(resolved),
    then: (resolve: (v: typeof resolved) => void) => resolve(resolved),
  };
  return chain;
}

describe("Production Acceptance Audit Regressions (2026-12-22)", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv, CRON_SECRET: "test-cron-secret-20261222" };
    (process.env as Record<string, string>).NODE_ENV = "test";
    mocks.getAuthenticatedUser.mockResolvedValue({
      user: { id: TEST_USER_ID } as User,
      userId: TEST_USER_ID,
      error: null,
      authTime: Math.floor(Date.now() / 1000) - 30,
    });
    mocks.invalidateUserCaches.mockResolvedValue(undefined);
    mocks.bestEffortRevokeExternalIntegrations.mockResolvedValue({ gmailRevoked: 0 });
    mocks.purgeUserVaultBucket.mockResolvedValue({ status: "completed", removedCount: 0 });
    mocks.verifyAndPurgeUserCaches.mockResolvedValue({ mcpRevoked: "completed", cachePurged: "completed" });
    mocks.from.mockImplementation(() => makeChain({ data: [], error: null, count: 0 }));
    mocks.rpc.mockResolvedValue({ data: { success: true }, error: null });
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("exposes Loans navigation across Sidebar, MobileBottomNav, HomeClient and uses extractApiErrorMessage in LoansSection", () => {
    const sidebarSrc = fs.readFileSync(path.resolve(process.cwd(), "src/components/Sidebar.tsx"), "utf8");
    const mobileNavSrc = fs.readFileSync(path.resolve(process.cwd(), "src/components/MobileBottomNav.tsx"), "utf8");
    const homeClientSrc = fs.readFileSync(path.resolve(process.cwd(), "src/app/HomeClient.tsx"), "utf8");
    const loansSrc = fs.readFileSync(path.resolve(process.cwd(), "src/components/LoansSection.tsx"), "utf8");

    expect(sidebarSrc).toMatch(/planningItems\s*=\s*NAV_ITEMS\.filter\([^;]+"loans"/);
    expect(mobileNavSrc).toContain('case "loans":');
    expect(mobileNavSrc).toContain('label="Loans"');
    expect(homeClientSrc).toContain("loans: {");
    expect(loansSrc).toContain("extractApiErrorMessage");
    expect(loansSrc).toContain('"Delete Failed"');
  });

  it("respects non-cumulative payout_method on FD POST and verifies ownership + dates + maturity recalculation on FD PATCH", async () => {
    const { POST, PATCH } = await import("@/app/api/v1/fixed-deposits/route");
    const insertedRows: Array<Record<string, unknown>> = [];

    mocks.from.mockImplementation((table: string) => {
      if (table === "fixed_deposits") {
        return {
          insert: vi.fn((row: Record<string, unknown>) => {
            insertedRows.push(row);
            return makeChain({ data: { id: "fd-1", ...row }, error: null });
          }),
          select: vi.fn(() => makeChain({
            data: {
              id: "22222222-2222-4222-8222-222222222222",
              principal_amount: 100000,
              interest_rate_pct: 7,
              compounding_frequency: "QUARTERLY",
              payout_method: "CUMULATIVE",
              start_date: "2026-01-01",
              maturity_date: "2027-01-01",
              maturity_amount: 107185.9,
            },
            error: null,
          })),
          update: vi.fn((updates: Record<string, unknown>) =>
            makeChain({
              data: {
                id: "22222222-2222-4222-8222-222222222222",
                principal_amount: 100000,
                start_date: "2026-01-01",
                maturity_date: "2027-01-01",
                ...updates,
              },
              error: null,
            })
          ),
        };
      }
      if (table === "accounts") {
        return makeChain({ data: null, error: null });
      }
      return makeChain({ data: [], error: null });
    });

    const postRes = await POST(
      new NextRequest("http://localhost:3000/api/v1/fixed-deposits", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          bank_name: "SBI",
          deposit_name: "Income FD",
          principal_amount: 100000,
          interest_rate_pct: 8,
          compounding_frequency: "QUARTERLY",
          payout_method: "QUARTERLY_PAYOUT",
          start_date: "2026-01-01",
          maturity_date: "2027-01-01",
        }),
      })
    );
    expect(postRes.status).toBe(201);
    const expectedNonCumulative = (
      await callPythonAfceFn<{ maturity_value: number }>("fd_maturity", {
        principal: 100000,
        annual_rate_pct: 8,
        tenure_days: 365,
        compounding_frequency: 4,
        payout_method: "QUARTERLY_PAYOUT",
      })
    ).maturity_value;
    expect(insertedRows[0]?.maturity_amount).toBe(expectedNonCumulative);
    expect(insertedRows[0]?.maturity_amount).toBe(100000);

    // Cross-tenant linked_account_id rejected with 404 on PATCH
    const badAccPatch = await PATCH(
      new NextRequest("http://localhost:3000/api/v1/fixed-deposits", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "22222222-2222-4222-8222-222222222222",
          linked_account_id: OTHER_ACCOUNT_ID,
        }),
      })
    );
    expect(badAccPatch.status).toBe(404);

    // Invalid partial date order (maturity_date < existing start_date) rejected with 400
    const badDatePatch = await PATCH(
      new NextRequest("http://localhost:3000/api/v1/fixed-deposits", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "22222222-2222-4222-8222-222222222222",
          maturity_date: "2025-06-01",
        }),
      })
    );
    expect(badDatePatch.status).toBe(400);

    // Rate update without explicit maturity_amount recomputes maturity_amount automatically
    const ratePatch = await PATCH(
      new NextRequest("http://localhost:3000/api/v1/fixed-deposits", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "22222222-2222-4222-8222-222222222222",
          interest_rate_pct: 9,
        }),
      })
    );
    expect(ratePatch.status).toBe(200);
    const rateJson = await ratePatch.json();
    const expectedRateMat = (
      await callPythonAfceFn<{ maturity_value: number }>("fd_maturity", {
        principal: 100000,
        annual_rate_pct: 9,
        tenure_days: 365,
        compounding_frequency: 4,
        payout_method: "CUMULATIVE",
      })
    ).maturity_value;
    expect(rateJson.data.item.maturity_amount).toBe(expectedRateMat);
  });

  it("blocks cross-tenant linked_loan_id and linked_insurance_id in PATCH /api/v1/vehicles", async () => {
    const { PATCH } = await import("@/app/api/v1/vehicles/route");
    mocks.from.mockImplementation(() => makeChain({ data: null, error: null }));

    const badLoanRes = await PATCH(
      new NextRequest("http://localhost:3000/api/v1/vehicles", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "33333333-3333-4333-8333-333333333333",
          linked_loan_id: OTHER_ACCOUNT_ID,
        }),
      })
    );
    expect(badLoanRes.status).toBe(404);

    const badInsRes = await PATCH(
      new NextRequest("http://localhost:3000/api/v1/vehicles", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "33333333-3333-4333-8333-333333333333",
          linked_insurance_id: OTHER_ACCOUNT_ID,
        }),
      })
    );
    expect(badInsRes.status).toBe(404);
  });

  it("invalidates TAX cache when insurance policy is created in POST /api/v1/wealth", async () => {
    const { POST } = await import("@/app/api/v1/wealth/route");
    mocks.from.mockImplementation(() => makeChain({ data: { id: "ins-1", provider: "LIC" }, error: null }));

    const res = await POST(
      new NextRequest("http://localhost:3000/api/v1/wealth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "insurance",
          policy_type: "TERM",
          policy_name: "Term Cover",
          provider: "HDFC Life",
          coverage_amount: 10000000,
          premium_amount: 15000,
          premium_frequency: "ANNUAL",
        }),
      })
    );
    expect(res.status).toBe(201);
    expect(mocks.invalidateUserCaches).toHaveBeenCalledWith(TEST_USER_ID, ["TAX", "ANALYTICS", "PORTFOLIO"]);
  });

  it("treats DIVIDEND, SPLIT split_ratio, and DEMERGER properly in reconciliationScanner and Analytics Truth Layer and persists FDs/vehicles in snapshot breakdown", async () => {
    const { scanUserReconciliationIssues } = await import("@/lib/backend/reconciliationScanner");
    const { GET, POST } = await import("@/app/api/v1/analytics/route");
    const upsertPayloads: Array<Record<string, unknown>> = [];

    mocks.from.mockImplementation((table: string) => {
      if (table === "stock_holdings") {
        return makeChain({
          data: [{ id: "st-1", symbol: "TCS", quantity: 20, avg_buy_price: 1500, updated_at: new Date().toISOString() }],
          error: null,
        });
      }
      if (table === "stock_transactions") {
        return makeChain({
          data: [
            { symbol: "TCS", type: "BUY", quantity: 10, split_ratio: null, transaction_date: "2026-01-10" },
            { symbol: "TCS", type: "DIVIDEND", quantity: 10, split_ratio: null, transaction_date: "2026-02-15" },
            { symbol: "TCS", type: "SPLIT", quantity: 0, split_ratio: 2, transaction_date: "2026-03-01" },
            { symbol: "TCS", type: "DEMERGER", quantity: 5, split_ratio: 0.9, transaction_date: "2026-04-01" },
          ],
          error: null,
        });
      }
      if (table === "mutual_fund_holdings") {
        return makeChain({
          data: [{ id: "mf-1", scheme_code: "120503", scheme_name: "Axis Flexi", units: 100, current_nav: 50, avg_nav: 40, invested_amount: 4000, updated_at: new Date().toISOString() }],
          error: null,
        });
      }
      if (table === "mutual_fund_transactions") {
        return makeChain({
          data: [
            { scheme_code: "120503", type: "BUY", units: 100, split_ratio: null, transaction_date: "2026-01-10" },
            { scheme_code: "120503", type: "DIVIDEND", units: 100, split_ratio: null, transaction_date: "2026-03-10" },
          ],
          error: null,
        });
      }
      if (table === "fixed_deposits") {
        return makeChain({ data: [{ principal_amount: 250000, linked_account_id: null, status: "ACTIVE" }], error: null });
      }
      if (table === "vehicles") {
        return makeChain({ data: [{ current_estimated_value: 600000 }], error: null });
      }
      if (table === "accounts") {
        return makeChain({ data: [{ id: "a1", name: "SBI", type: "Savings", classification: "asset", balance: 100000, updated_at: new Date().toISOString() }], error: null });
      }
      if (table === "net_worth_snapshots") {
        return {
          ...makeChain({ data: [], error: null }),
          upsert: vi.fn((payload: Record<string, unknown>) => {
            upsertPayloads.push(payload);
            return Promise.resolve({ error: null });
          }),
        };
      }
      return makeChain({ data: [], error: null });
    });

    const issues = await scanUserReconciliationIssues(TEST_USER_ID);
    expect(issues.filter((i) => i.issue_type === "QUANTITY_DISCREPANCY")).toHaveLength(0);

    const analyticsRes = await GET(new NextRequest("http://localhost:3000/api/v1/analytics?refresh=true"));
    expect(analyticsRes.status).toBe(200);
    const body = await analyticsRes.json();
    const payload = body.data ?? body;
    expect(payload.truthMetadata.reconciliation.holdingsQuantityMismatches).toBe(0);
    expect(upsertPayloads).toHaveLength(0);

    const postSnapRes = await POST(new NextRequest("http://localhost:3000/api/v1/analytics", { method: "POST" }));
    expect(postSnapRes.status).toBe(200);
    expect(upsertPayloads[0]?.breakdown).toMatchObject({
      fixed_deposits: 250000,
      vehicles: 600000,
    });
  });

  it("excludes TRANSFER and linked-transfer income entries from /api/v1/analytics/tax dividend/interest summary", async () => {
    const { GET } = await import("@/app/api/v1/analytics/tax/route");
    mocks.from.mockImplementation((table: string) => {
      if (table === "income") {
        return makeChain({
          data: [
            { amount: 50000, category: "FD Interest", title: "Self Transfer FD Interest", transaction_type: "TRANSFER", transfer_id: "tx-1", received_date: "2026-06-01" },
            { amount: 1200, category: "Dividend", title: "ITC Dividend", transaction_type: "INCOME", transfer_id: null, received_date: "2026-06-02" },
          ],
          error: null,
        });
      }
      return makeChain({ data: [], error: null });
    });

    const res = await GET(new NextRequest("http://localhost:3000/api/v1/analytics/tax?ay=2027-28"));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data.dividendAndInterestSummary.dividendIncomeFy).toBe(1200);
    expect(json.data.dividendAndInterestSummary.interestAndCouponIncomeFy).toBe(0);
  });

  it("includes loans, fixed_deposits, vehicles in /api/v1/ai/ask baseline without MF invested_amount fallback", async () => {
    const { POST } = await import("@/app/api/v1/ai/ask/route");
    mocks.from.mockImplementation((table: string) => {
      if (table === "accounts") {
        return makeChain({ data: [{ balance: 500000, type: "Savings", classification: "asset" }], error: null });
      }
      if (table === "mutual_fund_holdings") {
        // current_nav and avg_nav missing -> must value at 0, NOT invested_amount 300000
        return makeChain({ data: [{ units: 100, current_nav: 0, avg_nav: 0, invested_amount: 300000 }], error: null });
      }
      if (table === "bond_holdings") {
        return makeChain({ data: [{ quantity: null, current_price: 1000, avg_buy_price: 1000, face_value: 1000 }], error: null });
      }
      if (table === "loans") {
        return makeChain({
          data: [
            { outstanding_principal: 200000, annual_interest_rate: 10, remaining_months: 24, linked_account_id: null, status: "ACTIVE" },
            { outstanding_principal: 100000, annual_interest_rate: 10, remaining_months: 24, linked_account_id: "linked-acc", status: "ACTIVE" },
          ],
          error: null,
        });
      }
      if (table === "fixed_deposits") {
        return makeChain({
          data: [{ principal_amount: 150000, linked_account_id: null, status: "ACTIVE" }],
          error: null,
        });
      }
      if (table === "vehicles") {
        return makeChain({ data: [{ current_estimated_value: 400000 }], error: null });
      }
      return makeChain({ data: [], error: null });
    });

    const res = await POST(
      new NextRequest("http://localhost:3000/api/v1/ai/ask", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
        body: JSON.stringify({
          question: "What happens to my net worth if I purchase a car worth ₹5 lakh with a ₹2 lakh down payment?",
        }),
      })
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    // Assets = 500k (cash) + 0 (unpriced MF) + 1k (1 bond qty default) + 150k (FD) + 400k (vehicle) = 1,051,000
    // Liabilities = 200k (unlinked loan)
    // Immediate Net Worth = 851,000
    expect(json.data.simulation.baseline.immediate_net_worth).toBe(851000);
  });

  it("reports NOT_CONVERGED when Bond YTM target price is unreachable and aligns credit-named account liability in Python AFCE", async () => {
    const unreachable = await callPythonAfceFn<{ status: string }>("bond_ytm", {
      clean_or_dirty_price: 1,
      face_value: 100000,
      coupon_rate_pct: 10,
      years_to_maturity: 5,
      frequency_per_year: 2,
    });
    expect(unreachable.status).toBe("NOT_CONVERGED");

    const accounts = [
      { id: "a1", name: "HDFC Savings", type: "bank", classification: "", balance: 100000 },
      { id: "a2", name: "HDFC Credit Card", type: "bank", classification: "", balance: 25000 },
    ];
    const netWorthOut = await callPythonAfceAsgi<{ total_assets: string; total_liabilities: string }>(
      "/api/py/calculations/networth",
      { accounts }
    );
    const summaryOut = summarizeAccountBalances(accounts);
    expect(netWorthOut.total_assets).toBe("100000.00");
    expect(netWorthOut.total_liabilities).toBe("25000.00");
    expect(summaryOut.liquidAssets).toBe(100000);
    expect(summaryOut.totalLiabilities).toBe(25000);
  });

  it("fails closed in /api/v1/crypto/binance/connect when apiRestrictions permission check fails", async () => {
    const { POST } = await import("@/app/api/v1/crypto/binance/connect/route");
    mocks.fetchBinanceSpotAccount.mockResolvedValueOnce({
      success: true,
      data: { canTrade: false, balances: [] },
    });
    mocks.fetchBinanceApiRestrictions.mockResolvedValueOnce({
      success: false,
      error: "Binance sapi restrictions unavailable",
    });

    const res = await POST(
      new NextRequest("http://localhost:3000/api/v1/crypto/binance/connect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          apiKey: "binance_key_1234567890",
          apiSecret: "binance_secret_1234567890",
        }),
      })
    );
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.success).toBe(false);
    expect(json.error.code).toBe("BINANCE_PERMISSIONS_CHECK_FAILED");
  });

  it("returns HTTP 500 when Zerodha or Gmail scheduled cron fails completely", async () => {
    const { GET: zerodhaCronGet } = await import("@/app/api/v1/integrations/zerodha/cron/route");
    const { GET: gmailCronGet } = await import("@/app/api/v1/integrations/gmail/cron/route");

    mocks.runZerodhaCronSync.mockResolvedValueOnce({
      status: "failed",
      success: false,
      message: "Kite session outage",
      results: [{ userId: TEST_USER_ID, autoLoginSuccess: false, syncSuccess: false, error: "Outage" }],
      timestamp: new Date().toISOString(),
    });
    const zRes = await zerodhaCronGet(
      new NextRequest("http://localhost:3000/api/v1/integrations/zerodha/cron", {
        headers: { authorization: "Bearer test-cron-secret-20261222" },
      })
    );
    expect(zRes.status).toBe(500);

    mocks.from.mockImplementation((table: string) => {
      if (table === "gmail_integrations") {
        return makeChain({
          data: [{ user_id: TEST_USER_ID, email_address: "u@example.com", sync_status: "ACTIVE", auto_sync_enabled: true, last_sync_at: null }],
          error: null,
        });
      }
      return makeChain({ data: [], error: null });
    });
    mocks.syncUserGmailStatements.mockResolvedValueOnce({
      success: false,
      statementsCount: 0,
      transactionsImported: 0,
      duplicatesSkipped: 0,
      status: "FAILED",
      error: "Gmail OAuth failure",
    });

    const gRes = await gmailCronGet(
      new NextRequest("http://localhost:3000/api/v1/integrations/gmail/cron", {
        headers: { authorization: "Bearer test-cron-secret-20261222" },
      })
    );
    expect(gRes.status).toBe(500);
    const gJson = await gRes.json();
    expect(gJson.status).toBe("failed");
  });

  it("fails closed with HTTP 500 in POST /api/v1/workspace/wipe if distributed cache purge fails", async () => {
    const { POST } = await import("@/app/api/v1/workspace/wipe/route");
    mocks.from.mockImplementation((table: string) => {
      if (table === "accounts") {
        return makeChain({
          data: [{ id: "00000000-0000-0000-0000-000000000001", name: "Cash in Hand", balance: 0, last_four: "CASH" }],
          error: null,
        });
      }
      if (table === "user_settings") {
        return makeChain({
          data: { telegram_chat_id: null, telegram_link_token: null, tax_rule_overrides: {} },
          error: null,
        });
      }
      return makeChain({ data: [], error: null, count: 0 });
    });
    mocks.verifyAndPurgeUserCaches.mockRejectedValueOnce(new Error("Redis connection refused"));

    const res = await POST(
      new NextRequest("http://localhost:3000/api/v1/workspace/wipe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmation: "DELETE" }),
      })
    );
    expect(res.status).toBe(500);
    const json = await res.json();
    expect(json.success).toBe(false);
  });
});
