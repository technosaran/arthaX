import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import type { User } from "@supabase/supabase-js";
import { detectAndParseWhatIfQuery, runDeterministicNlWhatIf } from "@/lib/backend/nlWhatIfEngine";

vi.mock("@/utils/auth", () => ({
  getAuthenticatedUser: vi.fn(),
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
  revokeUserMcpTokens: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/backend/cacheInvalidation", () => ({
  invalidateUserCaches: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/utils/redis", () => ({
  redis: null,
  CACHE_KEYS: {
    SETTINGS: "settings",
    ZERODHA: "zerodha",
    TELEGRAM: "telegram",
    GOALS: "goals",
  },
  getUserCacheKey: (uid: string, key: string) => `arthax:cache:${uid}:${key}`,
  invalidateCachedData: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/utils/gemini", () => ({
  generateFinancialAnswer: vi.fn().mockResolvedValue({ success: false, text: "", answer: null, error: "offline" }),
  stripUnsafeHtmlAndNormalizePlainText: (s: string) => s,
}));

vi.mock("@/utils/financialRag", () => ({
  buildLiveUserRagContext: vi.fn().mockResolvedValue({
    liveSummary: "Income: ₹150,000 | Expenses: ₹60,000 | Investments: ₹800,000",
    ragContext: "",
    sources: [],
  }),
  retrieveFinancialRagHybridAsync: vi.fn().mockResolvedValue({ chunks: [], formattedContext: "" }),
}));

const deleteUserMock = vi.fn().mockResolvedValue({ error: null });
const rpcMock = vi.fn();
const fromMock = vi.fn();
const storageRemoveMock = vi.fn().mockResolvedValue({ error: null });
const storageListMock = vi.fn().mockResolvedValue({ data: [], error: null });
const storageUploadMock = vi.fn().mockResolvedValue({ error: null });
const storageSignedUrlMock = vi.fn().mockResolvedValue({ data: { signedUrl: "https://signed.example/doc" }, error: null });

vi.mock("@/utils/supabase/admin", () => ({
  supabaseAdmin: {
    from: (...args: unknown[]) => fromMock(...args),
    rpc: (...args: unknown[]) => rpcMock(...args),
    auth: {
      admin: {
        deleteUser: (...args: unknown[]) => deleteUserMock(...args),
      },
    },
    storage: {
      from: () => ({
        list: storageListMock,
        remove: storageRemoveMock,
        upload: storageUploadMock,
        createSignedUrl: storageSignedUrlMock,
      }),
    },
  },
}));

import { getAuthenticatedUser } from "@/utils/auth";
import { DELETE as deleteAccountRoute } from "@/app/api/v1/user/account/route";
import { GET as getJournalRoute, POST as postJournalRoute } from "@/app/api/v1/investments/journal/route";
import { GET as getLifeEventsRoute } from "@/app/api/v1/wealth/life-events/route";
import { GET as getPassiveIncomeRoute } from "@/app/api/v1/wealth/passive-income/route";
import { GET as getVaultDocsRoute, POST as postVaultDocsRoute } from "@/app/api/v1/wealth/documents/route";
import { POST as postAiAskRoute } from "@/app/api/v1/ai/ask/route";

const TEST_USER_ID = "11111111-2222-4333-8444-555555555555";

function makeChain(result: { data: unknown; error: unknown }) {
  const chain: Record<string, unknown> = {};
  const methods = ["select", "eq", "order", "limit", "delete", "insert", "update", "single", "maybeSingle"];
  for (const m of methods) {
    chain[m] = vi.fn().mockReturnValue(chain);
  }
  chain.then = (resolve: (val: unknown) => void) => Promise.resolve(result).then(resolve);
  return chain;
}

describe("Financial Truth, Journal, Life Events, Passive Income, Document Vault & Partial-Failure Deletion", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getAuthenticatedUser).mockResolvedValue({
      user: { id: TEST_USER_ID } as User,
      userId: TEST_USER_ID,
      error: null,
    });
  });

  it("aborts account deletion and exposes per-stage failure status when a required cleanup stage fails", async () => {
    rpcMock.mockResolvedValueOnce({ data: { success: true }, error: null });
    fromMock.mockImplementation((table: string) => {
      if (table === "accounts") {
        return makeChain({ data: null, error: { message: "accounts delete lock timeout" } });
      }
      return makeChain({ data: null, error: null });
    });

    const req = new NextRequest("http://localhost:3000/api/v1/user/account", {
      method: "DELETE",
      headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
      body: JSON.stringify({ confirmation: "DELETE MY ACCOUNT" }),
    });
    const res = await deleteAccountRoute(req);
    const json = await res.json();

    expect(res.status).toBe(500);
    expect(json.success).toBe(false);
    expect(json.error?.details?.stages?.wipe_data).toBe("completed");
    expect(json.error?.details?.stages?.wipe_accounts).toBe("failed");
    expect(deleteUserMock).not.toHaveBeenCalled();
  });

  it("executes deterministic car-purchase What-If simulation in nlWhatIfEngine & POST /api/v1/ai/ask", async () => {
    const parsed = detectAndParseWhatIfQuery(
      "What happens to my net worth if I purchase a car worth ₹10 lakh with a ₹3 lakh down payment?"
    );
    expect(parsed.isWhatIf).toBe(true);
    expect(parsed.params.major_expense).toBe(300000);
    expect(parsed.params.loan_principal).toBe(700000);

    const sim = runDeterministicNlWhatIf(parsed, {
      liquidCash: 500000,
      investedMarketAssets: 800000,
      otherAssets: 0,
      totalLiabilities: 0,
      monthlyIncome: 150000,
      monthlyExpense: 60000,
    });
    expect(sim.mutatedRecords).toBe(false);
    expect(sim.baseline.immediate_net_worth).toBe(1300000);
    expect(sim.simulated.immediate_net_worth).toBe(300000); // 13L - 3L down payment - 7L car loan liability

    fromMock.mockImplementation((table: string) => {
      if (table === "accounts") {
        return makeChain({ data: [{ name: "HDFC Savings", balance: 500000, type: "Savings" }], error: null });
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
    expect(json.data.simulation).toBeTruthy();
    expect(json.data.simulation.baseline.immediate_net_worth).toBe(1300000);
    expect(json.data.simulation.simulated.added_loan_liability).toBe(700000);
  });

  it("matches Investment Decision Journal entries against current stock_holdings returns", async () => {
    fromMock.mockImplementation((table: string) => {
      if (table === "investment_journal_entries") {
        return makeChain({
          data: [
            {
              id: "j1",
              asset_class: "STOCK",
              symbol_or_scheme: "TCS",
              thesis: "Strong IT cashflow moat",
              expected_annual_return_pct: 12,
              target_horizon_months: 36,
              status: "ACTIVE",
            },
          ],
          error: null,
        });
      }
      if (table === "stock_holdings") {
        return makeChain({
          data: [{ symbol: "TCS", quantity: 10, avg_buy_price: 3000, current_price: 3600 }],
          error: null,
        });
      }
      return makeChain({ data: [], error: null });
    });

    const res = await getJournalRoute(new NextRequest("http://localhost:3000/api/v1/investments/journal"));
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.data.entries[0].actual_return_pct).toBe(20);
    expect(json.data.entries[0].variance_vs_expected_pct).toBe(8);

    fromMock.mockImplementationOnce(() =>
      makeChain({ data: { id: "j2", symbol_or_scheme: "INFY" }, error: null })
    );
    const postReq = new NextRequest("http://localhost:3000/api/v1/investments/journal", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
      body: JSON.stringify({
        asset_class: "STOCK",
        symbol_or_scheme: "INFY",
        thesis: "AI enterprise transformation margin recovery",
        expected_annual_return_pct: 15,
      }),
    });
    const postRes = await postJournalRoute(postReq);
    expect(postRes.status).toBe(201);
  });

  it("computes milestone down-payment & loan gap in GET /api/v1/wealth/life-events", async () => {
    fromMock.mockImplementation((table: string) => {
      if (table === "financial_life_events") {
        return makeChain({
          data: [
            {
              id: "ev1",
              event_type: "HOME_PURCHASE",
              title: "Apartment Down Payment",
              target_date: "2028-05-01",
              estimated_cost: 6000000,
              down_payment: 1200000,
              status: "PLANNED",
            },
          ],
          error: null,
        });
      }
      if (table === "accounts") {
        return makeChain({ data: [{ id: "a1", balance: 400000, type: "Savings", classification: "asset" }], error: null });
      }
      return makeChain({ data: [], error: null });
    });

    const res = await getLifeEventsRoute(new NextRequest("http://localhost:3000/api/v1/wealth/life-events"));
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.data.summary.projectedLoanAddition).toBe(4800000);
    expect(json.data.summary.liquidShortfallForMilestones).toBe(800000);
  });

  it("separates CONFIRMED_RECEIVED vs EXPECTED_ESTIMATED in GET /api/v1/wealth/passive-income", async () => {
    fromMock.mockImplementation((table: string) => {
      if (table === "stock_transactions") {
        return makeChain({
          data: [{ id: "st1", symbol: "ITC", trade_type: "DIVIDEND", total_amount: 4500, trade_date: "2026-10-01" }],
          error: null,
        });
      }
      if (table === "bond_holdings") {
        return makeChain({
          data: [{ id: "b1", quantity: 100, face_value: 1000, coupon_rate: 7.5 }],
          error: null,
        });
      }
      if (table === "real_estate_properties") {
        return makeChain({
          data: [{ id: "p1", name: "Flat", monthly_rental_income: 20000, monthly_maintenance_expense: 2000, annual_property_tax: 6000 }],
          error: null,
        });
      }
      return makeChain({ data: [], error: null });
    });

    const res = await getPassiveIncomeRoute(new NextRequest("http://localhost:3000/api/v1/wealth/passive-income"));
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.data.confirmedReceived.total).toBe(4500);
    expect(json.data.confirmedReceived.classification).toBe("CONFIRMED_RECEIVED");
    expect(json.data.expectedAnnualRunRate.bondCouponsAndFdInterest).toBe(7500);
    expect(json.data.expectedAnnualRunRate.grossRentalIncome).toBe(240000);
    expect(json.data.expectedAnnualRunRate.classification).toBe("EXPECTED_ESTIMATED");
  });

  it("validates Document Vault MIME/magic bytes, private signed access, and metadata persistence", async () => {
    fromMock.mockImplementation((table: string) => {
      if (table === "financial_document_vault") {
        return makeChain({
          data: {
            id: "22222222-3333-4444-8555-666666666666",
            title: "Term Policy PDF",
            storage_path: `${TEST_USER_ID}/term.pdf`,
          },
          error: null,
        });
      }
      return makeChain({ data: [], error: null });
    });

    // Reject spoofed PDF upload without %PDF- magic bytes
    const form = new FormData();
    form.append("document_type", "INSURANCE_POLICY");
    form.append("title", "Fake PDF");
    form.append("file", new File([Buffer.from("MZ-not-a-pdf")], "evil.pdf", { type: "application/pdf" }));
    const badUploadReq = new NextRequest("http://localhost:3000/api/v1/wealth/documents", {
      method: "POST",
      headers: { Origin: "http://localhost:3000" },
      body: form,
    });
    const badUploadRes = await postVaultDocsRoute(badUploadReq);
    expect(badUploadRes.status).toBe(400);

    // Valid metadata + signed URL issuance
    const signRes = await getVaultDocsRoute(
      new NextRequest("http://localhost:3000/api/v1/wealth/documents?signed_id=22222222-3333-4444-8555-666666666666")
    );
    const signJson = await signRes.json();
    expect(signRes.status).toBe(200);
    expect(signJson.data.signedUrl).toBe("https://signed.example/doc");
    expect(signJson.data.expiresInSeconds).toBe(60);
  });
});
