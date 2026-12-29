import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import type { User } from "@supabase/supabase-js";
import { PGlite } from "@electric-sql/pglite";
import fs from "node:fs";
import path from "node:path";
import { detectAndParseWhatIfQuery, runDeterministicNlWhatIf } from "@/lib/backend/nlWhatIfEngine";

const mocks = vi.hoisted(() => ({
  getAuthenticatedUser: vi.fn(),
  revokeUserMcpTokens: vi.fn().mockResolvedValue(undefined),
  invalidateUserCaches: vi.fn().mockResolvedValue(undefined),
  invalidateCachedData: vi.fn().mockResolvedValue(undefined),
  redisStore: new Map<string, unknown>(),
  deleteUser: vi.fn().mockResolvedValue({ error: null }),
  rpc: vi.fn(),
  from: vi.fn(),
  storageList: vi.fn(),
  storageRemove: vi.fn(),
  storageUpload: vi.fn(),
  storageSignedUrl: vi.fn(),
}));

vi.mock("@/utils/auth", () => ({
  getAuthenticatedUser: mocks.getAuthenticatedUser,
}));

vi.mock("@/utils/rateLimit", () => ({
  rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 59, limit: 60, reset: 12345 }),
  checkAndSetIdempotency: vi.fn().mockResolvedValue(true),
  releaseIdempotency: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/backend/databaseIdempotency", () => ({
  claimDatabaseIdempotency: vi.fn().mockResolvedValue({ action: "FALLBACK", isFirstAttempt: true }),
  completeDatabaseIdempotency: vi.fn().mockResolvedValue(undefined),
  releaseDatabaseIdempotency: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/utils/mcpAuth", () => ({
  revokeUserMcpTokens: mocks.revokeUserMcpTokens,
}));

vi.mock("@/lib/backend/cacheInvalidation", () => ({
  invalidateUserCaches: mocks.invalidateUserCaches,
}));

vi.mock("@/utils/redis", () => ({
  redis: {
    get: async (k: string) => mocks.redisStore.get(k) ?? null,
    set: async (k: string, v: unknown) => {
      mocks.redisStore.set(k, v);
      return "OK";
    },
    del: async (k: string) => {
      mocks.redisStore.delete(k);
      return 1;
    },
  },
  getCachedData: vi.fn().mockResolvedValue(null),
  setCachedData: vi.fn().mockResolvedValue(undefined),
  CACHE_KEYS: {
    SETTINGS: "settings",
    ZERODHA: "zerodha",
    TELEGRAM: "telegram",
    GOALS: "goals",
  },
  getUserCacheKey: (uid: string, key: string) => `arthax:cache:${uid}:${key}`,
  invalidateCachedData: mocks.invalidateCachedData,
}));

vi.mock("@/utils/coalesce", () => ({
  coalesceInFlight: vi.fn(async (_k: string, fn: () => Promise<unknown>) => fn()),
  getUserCacheVersion: vi.fn().mockResolvedValue(1),
}));

vi.mock("@/lib/backend/marketValuation", () => ({
  fetchBatchStockQuotes: vi.fn().mockResolvedValue({ quotes: {}, anyFallback: false }),
  fetchLiveBullionRates: vi.fn().mockResolvedValue({ rates: null, cached: false, source: "unavailable", isFallback: true }),
  fetchLiveUsdInrRate: vi.fn().mockResolvedValue({ rate: 84, fxAvailable: true, isFallback: false, source: "live" }),
  resolveStockUnitPrice: vi.fn((s: { current_price?: number; avg_buy_price?: number }) => ({
    unitPrice: Number(s.current_price || s.avg_buy_price || 0),
    isFallback: false,
  })),
  computeBullionHoldingValuation: vi.fn((b: { total_buy_price?: number }) => ({
    currentValue: Number(b.total_buy_price || 0),
    isFallback: false,
  })),
}));

vi.mock("@/utils/gemini", () => ({
  generateFinancialAnswer: vi.fn().mockResolvedValue({ success: false, text: "", answer: null, error: "offline" }),
  stripUnsafeHtmlAndNormalizePlainText: (s: string) => s,
}));

vi.mock("@/utils/financialRag", () => ({
  // Intentionally return non-numeric text so /api/v1/ai/ask proves it does not regex-scrape RAG strings
  buildLiveUserRagContext: vi.fn().mockResolvedValue({
    liveSummary: "RAG_TEXT_WITHOUT_AUTHORITATIVE_NUMBERS",
    ragContext: "",
    sources: [],
  }),
  retrieveFinancialRagHybridAsync: vi.fn().mockResolvedValue({ chunks: [], formattedContext: "" }),
}));

vi.mock("@/utils/supabase/admin", () => ({
  supabaseAdmin: {
    from: (...args: unknown[]) => mocks.from(...args),
    rpc: (...args: unknown[]) => mocks.rpc(...args),
    auth: {
      admin: {
        deleteUser: (...args: unknown[]) => mocks.deleteUser(...args),
      },
    },
    storage: {
      from: () => ({
        list: mocks.storageList,
        remove: mocks.storageRemove,
        upload: mocks.storageUpload,
        createSignedUrl: mocks.storageSignedUrl,
      }),
    },
  },
}));

import { DELETE as deleteAccountRoute } from "@/app/api/v1/user/account/route";
import { GET as getAnalyticsRoute, POST as postAnalyticsRoute } from "@/app/api/v1/analytics/route";
import { GET as getJournalRoute, POST as postJournalRoute } from "@/app/api/v1/investments/journal/route";
import { GET as getLifeEventsRoute } from "@/app/api/v1/wealth/life-events/route";
import { GET as getPassiveIncomeRoute } from "@/app/api/v1/wealth/passive-income/route";
import { GET as getVaultDocsRoute, POST as postVaultDocsRoute } from "@/app/api/v1/wealth/documents/route";
import { POST as postAiAskRoute } from "@/app/api/v1/ai/ask/route";

const TEST_USER_ID = "11111111-2222-4333-8444-555555555555";

function makeChain(result: { data: unknown; error: unknown }) {
  const chain: Record<string, unknown> = {};
  const methods = ["select", "eq", "gte", "lt", "lte", "order", "limit", "delete", "insert", "update", "upsert", "single", "maybeSingle"];
  for (const m of methods) {
    chain[m] = vi.fn().mockReturnValue(chain);
  }
  chain.then = (resolve: (val: unknown) => void) => Promise.resolve(result).then(resolve);
  return chain;
}

describe("Post-Implementation P0/P1 Remediation & Wealth OS Verification", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.redisStore.clear();
    mocks.revokeUserMcpTokens.mockResolvedValue(undefined);
    mocks.invalidateUserCaches.mockResolvedValue(undefined);
    mocks.invalidateCachedData.mockResolvedValue(undefined);
    mocks.deleteUser.mockResolvedValue({ error: null });
    mocks.storageList.mockResolvedValue({ data: [], error: null });
    mocks.storageRemove.mockResolvedValue({ error: null });
    mocks.storageSignedUrl.mockResolvedValue({ data: { signedUrl: "https://signed.example/doc" }, error: null });
    mocks.getAuthenticatedUser.mockResolvedValue({
      user: { id: TEST_USER_ID, last_sign_in_at: new Date().toISOString() } as User,
      userId: TEST_USER_ID,
      authTime: Math.floor(Date.now() / 1000),
      error: null,
    });
  });

  describe("1. Deterministic What-If Financial Accounting & Authoritative Inputs", () => {
    const baseAuthoritative = {
      liquidCash: 2500000,
      investedMarketAssets: 1500000,
      otherAssets: 0,
      totalLiabilities: 0,
      monthlyIncome: 200000,
      monthlyExpense: 75000,
      hasAccountsData: true,
      hasCashflowData: true,
    };

    it("models full cash car purchase without falsely destroying 100% of owned asset net worth", () => {
      const parsed = detectAndParseWhatIfQuery("What happens to my net worth if I buy a car worth ₹10 lakh?");
      expect(parsed.isValid).toBe(true);
      const sim = runDeterministicNlWhatIf(parsed, baseAuthoritative);

      // Baseline NW = 40L. Full cash ₹10L car + 8% txn cost (₹80k) = ₹10.8L cash out, +₹10L owned car asset -> immediate delta = -₹80,000!
      expect(sim.baseline?.immediate_net_worth).toBe(4000000);
      expect(sim.accountingBreakdown?.purchasedAssetInitialValue).toBe(1000000);
      expect(sim.accountingBreakdown?.transactionCosts).toBe(80000);
      expect(sim.accountingBreakdown?.addedLoanPrincipal).toBe(0);
      expect(sim.delta?.immediate_net_worth_delta).toBe(-80000);
      expect(sim.accountingBreakdown?.purchasedAssetHorizonValue).toBeLessThan(1000000); // -15%/yr depreciation
    });

    it("models partial financing car purchase (down payment + loan liability + EMI + depreciation)", () => {
      const parsed = detectAndParseWhatIfQuery(
        "What happens to my net worth if I purchase a car worth ₹10 lakh with a ₹3 lakh down payment?"
      );
      expect(parsed.isValid).toBe(true);
      const sim = runDeterministicNlWhatIf(parsed, baseAuthoritative);

      expect(sim.accountingBreakdown?.upfrontCashOutflow).toBe(380000);
      expect(sim.accountingBreakdown?.addedLoanPrincipal).toBe(700000);
      expect(sim.accountingBreakdown?.purchasedAssetInitialValue).toBe(1000000);
      expect(sim.accountingBreakdown?.addedLoanMonthlyEmi).toBeGreaterThan(14000);
      expect(sim.delta?.immediate_net_worth_delta).toBe(-80000);
    });

    it("models fully financed car purchase (zero down payment, 100% loan)", () => {
      const parsed = detectAndParseWhatIfQuery(
        "What if I buy a car worth ₹10 lakh fully financed?"
      );
      expect(parsed.isValid).toBe(true);
      const sim = runDeterministicNlWhatIf(parsed, baseAuthoritative);
      expect(sim.accountingBreakdown?.addedLoanPrincipal).toBe(1000000);
      expect(sim.accountingBreakdown?.upfrontCashOutflow).toBe(80000); // only 8% RTO/registration
      expect(sim.delta?.immediate_net_worth_delta).toBe(-80000);
    });

    it("models home purchase with stamp duty, loan EMI, and asset valuation", () => {
      const parsed = detectAndParseWhatIfQuery(
        "What happens if I buy a home worth ₹80 lakh with a ₹20 lakh down payment?"
      );
      expect(parsed.isValid).toBe(true);
      const sim = runDeterministicNlWhatIf(parsed, baseAuthoritative);
      expect(sim.accountingBreakdown?.purchasedAssetInitialValue).toBe(8000000);
      expect(sim.accountingBreakdown?.transactionCosts).toBe(480000); // 6% stamp duty
      expect(sim.accountingBreakdown?.addedLoanPrincipal).toBe(6000000);
      expect(sim.accountingBreakdown?.cashLiquidatedFromInvestments).toBe(0); // 25L cash covers 24.8L upfront
      expect(sim.accountingBreakdown?.purchasedAssetHorizonValue).toBeGreaterThan(8000000); // +4% p.a. growth
    });

    it("models market decline, salary disruption, missing data, and rejects invalid/negative/extreme inputs", () => {
      const mkt = runDeterministicNlWhatIf(
        detectAndParseWhatIfQuery("What happens if my portfolio falls by 20%?"),
        baseAuthoritative
      );
      expect(mkt.delta?.immediate_net_worth_delta).toBe(-300000);

      const sal = runDeterministicNlWhatIf(
        detectAndParseWhatIfQuery("What if salary drops by 30%?"),
        baseAuthoritative
      );
      expect(sal.simulated?.monthly_income).toBe(140000);

      const missing = runDeterministicNlWhatIf(
        detectAndParseWhatIfQuery("What if my portfolio falls by 20%?"),
        { ...baseAuthoritative, hasAccountsData: false, hasCashflowData: false }
      );
      expect(missing.classification).toBe("INSUFFICIENT_BASELINE_DATA");
      expect(missing.personalizedBaselineAvailable).toBe(false);
      expect(missing.baseline).toBeNull();

      for (const badQuery of [
        "What if I buy a car worth -5 lakh?",
        "What if I buy a car worth ₹0?",
        "What if I buy a car worth ₹5000 crore?",
        "What if my portfolio falls by 150%?",
        "What if I buy a car worth ₹5 lakh with a ₹8 lakh down payment?",
      ]) {
        const res = detectAndParseWhatIfQuery(badQuery);
        expect(res.isValid, badQuery).toBe(false);
      }
    });

    it("queries authoritative DB inputs inside POST /api/v1/ai/ask rather than scraping RAG text", async () => {
      mocks.from.mockImplementation((table: string) => {
        if (table === "accounts") {
          return makeChain({ data: [{ name: "HDFC Savings", balance: 600000, type: "Savings", classification: "asset" }], error: null });
        }
        if (table === "income") {
          return makeChain({ data: [{ amount: 150000 }], error: null });
        }
        if (table === "expenses") {
          return makeChain({ data: [{ amount: 50000 }], error: null });
        }
        if (table === "stock_holdings") {
          return makeChain({ data: [{ quantity: 100, current_price: 4000, avg_buy_price: 3000 }], error: null });
        }
        return makeChain({ data: [], error: null });
      });

      const req = new NextRequest("http://localhost:3000/api/v1/ai/ask", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
        body: JSON.stringify({
          question: "What happens to my net worth if I purchase a car worth ₹10 lakh with a ₹3 lakh down payment?",
        }),
      });
      const res = await postAiAskRoute(req);
      const json = await res.json();
      expect(res.status).toBe(200);
      expect(json.data.simulation.baseline.immediate_net_worth).toBe(1000000); // 6L cash + 4L stocks
      expect(json.data.simulation.accountingBreakdown.purchasedAssetInitialValue).toBe(1000000);
    });
  });

  describe("2. Financial Truth Layer Reliability (GET /api/v1/analytics)", () => {
    it("marks dataQualityClassification=INCOMPLETE and skips snapshot write on Wealth table outage or missing table", async () => {
      const upsertSpy = vi.fn().mockResolvedValue({ error: null });
      mocks.from.mockImplementation((table: string) => {
        if (table === "accounts") {
          return makeChain({ data: [{ id: "a1", name: "HDFC", type: "Savings", classification: "asset", balance: 500000 }], error: null });
        }
        if (table === "real_estate_properties") {
          return makeChain({ data: null, error: { code: "42P01", message: "relation does not exist" } });
        }
        if (table === "retirement_accounts") {
          return makeChain({ data: null, error: { message: "upstream connection reset" } });
        }
        if (table === "net_worth_snapshots") {
          const c = makeChain({ data: [], error: null });
          c.upsert = upsertSpy;
          return c;
        }
        return makeChain({ data: [], error: null });
      });

      const req = new NextRequest("http://localhost:3000/api/v1/analytics?refresh=true");
      const res = await getAnalyticsRoute(req);
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.data.truthMetadata.incompleteData).toBe(true);
      expect(json.data.truthMetadata.dataQualityClassification).toBe("INCOMPLETE");
      expect(json.data.truthMetadata.degradedSources).toContain("real_estate_properties");
      expect(json.data.truthMetadata.degradedSources).toContain("retirement_accounts");
      expect(json.data.truthMetadata.reconciliation.verified).toBe(false);
      expect(upsertSpy).not.toHaveBeenCalled();
    });

    it("unifies healthy Real Estate & Retirement assets into verified Net Worth reconciliation", async () => {
      const upsertSpy = vi.fn().mockResolvedValue({ error: null });
      mocks.from.mockImplementation((table: string) => {
        if (table === "accounts") {
          return makeChain({ data: [{ id: "a1", name: "HDFC", type: "Savings", classification: "asset", balance: 500000 }], error: null });
        }
        if (table === "real_estate_properties") {
          return makeChain({ data: [{ current_valuation: 5000000, outstanding_loan: 2000000, linked_loan_account_id: null }], error: null });
        }
        if (table === "retirement_accounts") {
          return makeChain({ data: [{ current_balance: 1000000 }], error: null });
        }
        if (table === "net_worth_snapshots") {
          const c = makeChain({ data: [], error: null });
          c.upsert = upsertSpy;
          return c;
        }
        return makeChain({ data: [], error: null });
      });

      const req = new NextRequest("http://localhost:3000/api/v1/analytics?refresh=true");
      const res = await getAnalyticsRoute(req);
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.data.portfolio.totalAssets).toBe(6500000);
      expect(json.data.portfolio.totalLiabilities).toBe(2000000);
      expect(json.data.portfolio.netWorth).toBe(4500000);
      expect(json.data.truthMetadata.dataQualityClassification).toBe("VERIFIED");
      expect(json.data.truthMetadata.reconciliation.verified).toBe(true);
      expect(json.data.truthMetadata.reconciliation.netWorthIdentityDelta).toBe(0);
      expect(upsertSpy).not.toHaveBeenCalled();

      const snapRes = await postAnalyticsRoute(
        new NextRequest("http://localhost:3000/api/v1/analytics", { method: "POST" })
      );
      expect(snapRes.status).toBe(200);
      expect(upsertSpy).toHaveBeenCalled();
    });

    it("propagates incompleteData=true and reconciliation.verified=false when loans or fixed_deposits tables return 42P01", async () => {
      const upsertSpy = vi.fn().mockResolvedValue({ error: null });
      mocks.from.mockImplementation((table: string) => {
        if (table === "accounts") {
          return makeChain({ data: [{ id: "a1", name: "HDFC", type: "Savings", classification: "asset", balance: 500000 }], error: null });
        }
        if (table === "loans" || table === "fixed_deposits") {
          return makeChain({ data: null, error: { code: "42P01", message: `relation "public.${table}" does not exist` } });
        }
        if (table === "net_worth_snapshots") {
          const c = makeChain({ data: [], error: null });
          c.upsert = upsertSpy;
          return c;
        }
        return makeChain({ data: [], error: null });
      });

      const req = new NextRequest("http://localhost:3000/api/v1/analytics?refresh=true");
      const res = await getAnalyticsRoute(req);
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.data.truthMetadata.incompleteData).toBe(true);
      expect(json.data.truthMetadata.dataQualityClassification).toBe("INCOMPLETE");
      expect(json.data.truthMetadata.degradedSources).toContain("loans");
      expect(json.data.truthMetadata.degradedSources).toContain("fixed_deposits");
      expect(json.data.truthMetadata.sourceAvailability.loans).toBe("MISSING_TABLE");
      expect(json.data.truthMetadata.sourceAvailability.fixedDeposits).toBe("MISSING_TABLE");
      expect(json.data.truthMetadata.reconciliation.verified).toBe(false);
      expect(upsertSpy).not.toHaveBeenCalled();
    });
  });

  describe("3. Durable, Recursive & Fail-Closed Account Deletion", () => {
    it("recursively paginates subfolders & objects and never skips real storage failures", async () => {
      mocks.rpc.mockResolvedValue({ data: { success: true }, error: null });
      mocks.from.mockImplementation(() => makeChain({ data: null, error: null }));

      // Simulate storage list error -> MUST fail, NOT mark skipped, and NEVER call deleteUser
      mocks.storageList.mockResolvedValueOnce({ data: null, error: { message: "storage 503", statusCode: 503 } });
      const errRes = await deleteAccountRoute(
        new NextRequest("http://localhost:3000/api/v1/user/account", {
          method: "DELETE",
          headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
          body: JSON.stringify({ confirmation: "DELETE MY ACCOUNT" }),
        })
      );
      const errJson = await errRes.json();
      expect(errRes.status).toBe(500);
      expect(errJson.error.details.stages.wipe_storage_objects).toBe("failed");
      expect(errJson.error.details.retryable).toBe(true);
      expect(mocks.deleteUser).not.toHaveBeenCalled();

      // Simulate retry with nested subfolder + paginated >100 items, failing at auth delete then succeeding on recovery retry
      const page1 = Array.from({ length: 100 }, (_, i) => ({ id: `f-${i}`, name: `doc-${i}.pdf` }));
      const page2 = [{ id: null, name: "nested" }, { id: "f-100", name: "doc-100.pdf" }];
      const nestedPage = [{ id: "f-nested", name: "tax.pdf" }];

      mocks.storageList
        .mockResolvedValueOnce({ data: page1, error: null })
        .mockResolvedValueOnce({ data: page2, error: null })
        .mockResolvedValueOnce({ data: nestedPage, error: null });
      mocks.deleteUser.mockResolvedValueOnce({ error: { message: "transient auth error" } });

      const retry1 = await deleteAccountRoute(
        new NextRequest("http://localhost:3000/api/v1/user/account", {
          method: "DELETE",
          headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
          body: JSON.stringify({ confirmation: "DELETE MY ACCOUNT" }),
        })
      );
      expect(retry1.status).toBe(500);
      expect(mocks.storageRemove).toHaveBeenCalledTimes(2); // 100 + 2 items

      mocks.storageList.mockResolvedValueOnce({ data: [], error: null });
      mocks.deleteUser.mockResolvedValueOnce({ error: null });
      const retry2 = await deleteAccountRoute(
        new NextRequest("http://localhost:3000/api/v1/user/account", {
          method: "DELETE",
          headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
          body: JSON.stringify({ confirmation: "DELETE MY ACCOUNT" }),
        })
      );
      const retry2Json = await retry2.json();
      expect(retry2.status).toBe(200);
      expect(retry2Json.data.deleted).toBe(true);
      expect(retry2Json.data.resumedFromCheckpoint).toBe(true);
    });

    it("fails closed BEFORE auth deletion when MCP revocation or Redis invalidation fails", async () => {
      mocks.rpc.mockResolvedValue({ data: { success: true }, error: null });
      mocks.from.mockImplementation(() => makeChain({ data: null, error: null }));
      mocks.revokeUserMcpTokens.mockRejectedValueOnce(new Error("mcp store down"));

      const res = await deleteAccountRoute(
        new NextRequest("http://localhost:3000/api/v1/user/account", {
          method: "DELETE",
          headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
          body: JSON.stringify({ confirmation: "DELETE MY ACCOUNT" }),
        })
      );
      expect(res.status).toBe(500);
      expect(mocks.deleteUser).not.toHaveBeenCalled();

      mocks.revokeUserMcpTokens.mockResolvedValueOnce(undefined);
      mocks.invalidateUserCaches.mockRejectedValueOnce(new Error("redis purge down"));
      const res2 = await deleteAccountRoute(
        new NextRequest("http://localhost:3000/api/v1/user/account", {
          method: "DELETE",
          headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
          body: JSON.stringify({ confirmation: "DELETE MY ACCOUNT" }),
        })
      );
      expect(res2.status).toBe(500);
      expect(mocks.deleteUser).not.toHaveBeenCalled();
    });
  });

  describe("4. Journal, Life Events, Passive Income & Private Document Vault (API + PGlite Storage RLS)", () => {
    it("enforces journal return comparison, life events math, passive income split, and document validation", async () => {
      mocks.from.mockImplementation((table: string) => {
        if (table === "investment_journal_entries") {
          return makeChain({
            data: [{ id: "j1", asset_class: "STOCK", symbol_or_scheme: "TCS", thesis: "Moat", expected_annual_return_pct: 12 }],
            error: null,
          });
        }
        if (table === "stock_holdings") {
          return makeChain({ data: [{ symbol: "TCS", quantity: 10, avg_buy_price: 3000, current_price: 3600 }], error: null });
        }
        if (table === "financial_life_events") {
          return makeChain({ data: [{ id: "ev1", estimated_cost: 6000000, down_payment: 1200000, status: "PLANNED" }], error: null });
        }
        if (table === "accounts") {
          return makeChain({ data: [{ id: "a1", balance: 400000, type: "Savings", classification: "asset" }], error: null });
        }
        if (table === "stock_transactions") {
          return makeChain({ data: [{ id: "st1", symbol: "ITC", trade_type: "DIVIDEND", total_amount: 4500, trade_date: "2026-10-01" }], error: null });
        }
        if (table === "financial_document_vault") {
          return makeChain({
            data: { id: "22222222-3333-4444-8555-666666666666", storage_path: `${TEST_USER_ID}/term.pdf` },
            error: null,
          });
        }
        return makeChain({ data: [], error: null });
      });

      const jRes = await getJournalRoute(new NextRequest("http://localhost:3000/api/v1/investments/journal"));
      expect((await jRes.json()).data.entries[0].actual_return_pct).toBe(20);

      mocks.from.mockImplementationOnce(() => makeChain({ data: { id: "j2" }, error: null }));
      const jPost = await postJournalRoute(
        new NextRequest("http://localhost:3000/api/v1/investments/journal", {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
          body: JSON.stringify({ asset_class: "STOCK", symbol_or_scheme: "INFY", thesis: "Cloud growth" }),
        })
      );
      expect(jPost.status).toBe(201);

      const evRes = await getLifeEventsRoute(new NextRequest("http://localhost:3000/api/v1/wealth/life-events"));
      expect((await evRes.json()).data.summary.projectedLoanAddition).toBe(4800000);

      const piRes = await getPassiveIncomeRoute(new NextRequest("http://localhost:3000/api/v1/wealth/passive-income"));
      expect((await piRes.json()).data.confirmedReceived.total).toBe(4500);

      const form = new FormData();
      form.append("document_type", "INSURANCE_POLICY");
      form.append("title", "Spoofed");
      form.append("file", new File([Buffer.from("MZ-bad")], "evil.pdf", { type: "application/pdf" }));
      const badDoc = await postVaultDocsRoute(
        new NextRequest("http://localhost:3000/api/v1/wealth/documents", {
          method: "POST",
          headers: { Origin: "http://localhost:3000" },
          body: form,
        })
      );
      expect(badDoc.status).toBe(400);

      const signRes = await getVaultDocsRoute(
        new NextRequest("http://localhost:3000/api/v1/wealth/documents?signed_id=22222222-3333-4444-8555-666666666666")
      );
      expect((await signRes.json()).data.signedUrl).toBe("https://signed.example/doc");
    });

    it("enforces private storage.objects folder RLS & table isolation in live PGlite replay", async () => {
      const db = new PGlite();
      try {
        await db.exec(`
          CREATE ROLE anon;
          CREATE ROLE authenticated;
          CREATE ROLE service_role;
          CREATE SCHEMA auth;
          CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
            SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
          $$;
          CREATE FUNCTION public.fn_get_caller_role() RETURNS text LANGUAGE sql STABLE AS $$
            SELECT current_setting('request.jwt.claim.role', true);
          $$;
          CREATE SCHEMA storage;
          CREATE TABLE storage.buckets (
            id text PRIMARY KEY,
            name text NOT NULL,
            public boolean NOT NULL DEFAULT false,
            file_size_limit bigint,
            allowed_mime_types text[]
          );
          CREATE TABLE storage.objects (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            bucket_id text NOT NULL,
            name text NOT NULL,
            owner uuid
          );
          ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
          CREATE FUNCTION storage.foldername(obj_name text) RETURNS text[] LANGUAGE sql IMMUTABLE AS $$
            SELECT string_to_array(obj_name, '/');
          $$;
          GRANT USAGE ON SCHEMA storage TO authenticated;
          GRANT SELECT, INSERT, UPDATE, DELETE ON storage.objects TO authenticated;
        `);

        const sql = fs.readFileSync(
          path.join(
            process.cwd(),
            "supabase/migrations/20261221000002_financial_truth_journal_life_events_documents.sql"
          ),
          "utf8"
        );
        await db.exec(sql);

        const bucketRow = await db.query<{ id: string; public: boolean; file_size_limit: string }>(
          `SELECT id, public, file_size_limit FROM storage.buckets WHERE id = 'financial-vault'`
        );
        expect(bucketRow.rows[0].public).toBe(false);
        expect(Number(bucketRow.rows[0].file_size_limit)).toBe(10485760);

        const uA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        const uB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

        await db.query(`INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('financial-vault', $1, $2::uuid)`, [
          `${uA}/policy.pdf`,
          uA,
        ]);

        // Cross-tenant storage read/insert by User B MUST fail/return 0 rows under RLS
        await db.exec(`SET ROLE authenticated;`);
        await db.query(`SELECT set_config('request.jwt.claim.sub', $1, false)`, [uB]);

        const readAsB = await db.query(`SELECT * FROM storage.objects WHERE bucket_id = 'financial-vault'`);
        expect(readAsB.rows).toHaveLength(0);

        await expect(
          db.query(`INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('financial-vault', $1, $2::uuid)`, [
            `${uA}/forged.pdf`,
            uB,
          ])
        ).rejects.toThrow(/row-level security/i);
      } finally {
        await db.close();
      }
    });
  });

  describe("5. What-If Cashflow Deficit Burn, Logger PII Redaction & Vault Security", () => {
    it("accurately models EMI > savings, EMI > disposable income deficit burn, salary SIP coupling, and scenario bands", async () => {
      const { simulateWhatIfScenarioTS } = await import("@/lib/engine/wealthForecastEngine");

      // EMI > disposable income: income 100k, expense 70k, savings 30k, new car loan 35L @9.5% 60m (~73.5k/mo EMI -> -43.5k/mo deficit)
      const deficitSim = simulateWhatIfScenarioTS({
        liquid_cash: 200000,
        invested_market_assets: 500000,
        other_assets: 0,
        total_liabilities: 0,
        monthly_income: 100000,
        monthly_expense: 70000,
        monthly_investment: 20000,
        horizon_years: 5,
        purchased_asset_initial_value: 3500000,
        purchased_asset_annual_change_pct: -15,
        added_loan_principal: 3500000,
        added_loan_rate_pct: 9.5,
        added_loan_tenure_months: 60,
      });

      expect(deficitSim.simulated.cumulative_cashflow_deficit).toBeGreaterThan(0);
      expect(deficitSim.simulated.cashflow_exhaustion_month).toBe(5);
      expect(deficitSim.simulated.effective_monthly_sip).toBe(0);
      expect(deficitSim.scenario_bands.optimistic.projected_horizon_net_worth).toBeGreaterThanOrEqual(
        deficitSim.scenario_bands.pessimistic.projected_horizon_net_worth
      );
      expect(deficitSim.sensitivity_matrix.return_rate).toHaveLength(3);
      expect(deficitSim.sensitivity_matrix.loan_rate).toHaveLength(3);

      // Salary hike couples into disposable cashflow & SIP capacity
      const raiseSim = simulateWhatIfScenarioTS({
        liquid_cash: 100000,
        invested_market_assets: 100000,
        monthly_income: 100000,
        monthly_expense: 95000,
        monthly_investment: 40000,
        salary_change_pct: 50,
        horizon_years: 5,
      });
      expect(raiseSim.simulated.effective_monthly_sip).toBe(40000);
      expect(raiseSim.delta.horizon_net_worth_delta).toBeGreaterThan(0);
    });

    it("rejects mismatched extension & validates metadata BEFORE touching Vault storage", async () => {
      mocks.storageUpload.mockResolvedValue({ error: null });
      mocks.from.mockImplementation(() => makeChain({ data: null, error: null }));

      const { POST: postVaultDoc } = await import("@/app/api/v1/wealth/documents/route");
      const fd = new FormData();
      fd.append("title", "Tax Receipt");
      fd.append("document_type", "RECEIPT");
      // Mismatched extension (.exe declared as application/pdf)
      fd.append("file", new File([Buffer.from("%PDF-1.7\n")], "malware.exe", { type: "application/pdf" }));

      const resBadExt = await postVaultDoc(
        new NextRequest("http://localhost:3000/api/v1/wealth/documents", { method: "POST", body: fd })
      );
      expect(resBadExt.status).toBe(400);
      expect(mocks.storageUpload).not.toHaveBeenCalled();

      // Invalid metadata (empty title) with valid PDF must fail 422 before uploading
      const fd2 = new FormData();
      fd2.append("title", "");
      fd2.append("document_type", "RECEIPT");
      fd2.append("file", new File([Buffer.from("%PDF-1.7\n")], "receipt.pdf", { type: "application/pdf" }));

      const resBadMeta = await postVaultDoc(
        new NextRequest("http://localhost:3000/api/v1/wealth/documents", { method: "POST", body: fd2 })
      );
      expect(resBadMeta.status).toBe(422);
      expect(mocks.storageUpload).not.toHaveBeenCalled();
    });

    it("redacts Aadhaar, email, OAuth codes, and narration fields in structured logger", async () => {
      const { sanitizeMetadata, scrubSensitiveString } = await import("@/utils/logger");

      const scrubbed = scrubSensitiveString(
        "Callback https://arthax.vercel.app/cb?code=secret_auth_123 user=test@example.com aadhaar=2345 6789 0123 PAN=ABCDE1234F"
      );
      expect(scrubbed).not.toContain("secret_auth_123");
      expect(scrubbed).not.toContain("test@example.com");
      expect(scrubbed).not.toContain("2345 6789 0123");
      expect(scrubbed).not.toContain("ABCDE1234F");

      const meta = sanitizeMetadata({ narration: "UPI/9988776655/RENT", ifsc: "HDFC0001234" }) as Record<string, unknown>;
      expect(meta.narration).toBe("[REDACTED]");
      expect(meta.ifsc).toBe("[REDACTED]");
    });
  });
});
