import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import type { User } from "@supabase/supabase-js";

vi.mock("@/utils/auth", () => ({
  getAuthenticatedUser: vi.fn(),
}));

vi.mock("@/utils/rateLimit", () => ({
  rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 59, limit: 60, reset: 12345 }),
  checkAndSetIdempotency: vi.fn().mockResolvedValue(true),
}));

vi.mock("@/utils/supabase/admin", () => ({
  supabaseAdmin: {
    from: vi.fn(),
  },
}));

vi.mock("@/utils/redis", () => ({
  getCachedData: vi.fn().mockResolvedValue(null),
  setCachedData: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/backend/pythonAfceClient", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/backend/pythonAfceClient")>();
  const { invokePythonAfceViaTestBridge } = await import("./helpers/pythonAfceTestBridge");
  return {
    ...actual,
    invokePythonAfce: vi.fn(invokePythonAfceViaTestBridge),
  };
});

import { getAuthenticatedUser } from "@/utils/auth";
import { rateLimit } from "@/utils/rateLimit";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { getCachedData, setCachedData } from "@/utils/redis";
import { invokePythonAfce } from "@/lib/backend/pythonAfceClient";
import { GET as getTaxAnalysis, POST as postTaxAnalysis } from "@/app/api/v1/analytics/tax/route";
import { GET as getTaxRules, PUT as putTaxRules, POST as postAutoUpdateTaxRules } from "@/app/api/v1/analytics/tax/rules/route";
import {
  checkAndAutoUpdateTaxRules,
  resetAutoTaxCache,
} from "@/utils/taxAutoUpdater";
import {
  LATEST_STATUTORY_AY,
  STATUTORY_TAX_PRESETS,
  getCurrentIndianAssessmentYear,
  getCurrentTaxYearPreset,
  getFiscalYearDateRange,
  normalizeAssessmentYear,
  resolveTaxYearPreset,
} from "@/utils/taxRules";
import taxPolicyConfig from "../calculation_engine/config/tax_policy.json";

const TEST_USER_ID = "user-tax-test-001";
type FromResult = ReturnType<typeof supabaseAdmin.from>;

function createQueryChain(resolvedData: unknown, resolvedError: unknown = null) {
  const result = { data: resolvedData, error: resolvedError };
  const chain: Record<string, unknown> = {
    select: vi.fn(() => chain),
    eq: vi.fn(() => chain),
    order: vi.fn(() => chain),
    update: vi.fn(() => chain),
    insert: vi.fn(() => chain),
    maybeSingle: vi.fn().mockResolvedValue(result),
    then: (onFulfilled: (v: typeof result) => unknown, onRejected?: (r: unknown) => unknown) =>
      Promise.resolve(result).then(onFulfilled, onRejected),
  };
  return chain as unknown as FromResult;
}

describe("Current Tax System & April 1 Auto-Rollover", () => {
  it("auto-advances the active Indian Assessment Year across April 1 boundary", () => {
    expect(getCurrentIndianAssessmentYear(new Date("2026-03-31T12:00:00Z"))).toBe("2026-2027");
    expect(getCurrentIndianAssessmentYear(new Date("2026-04-01T12:00:00Z"))).toBe("2027-2028");
    expect(getCurrentIndianAssessmentYear(new Date("2026-11-26T12:00:00Z"))).toBe("2027-2028");
    expect(getCurrentIndianAssessmentYear(new Date("2027-04-05T12:00:00Z"))).toBe("2028-2029");
  });

  it("resolves current statutory preset (Income-tax Act 2025) and auto-carries forward into future fiscal years", () => {
    expect(normalizeAssessmentYear("AY 2027-28")).toBe("2027-2028");
    expect(getFiscalYearDateRange("2027-2028")).toEqual({
      financialYear: "2026-2027",
      start: "2026-04-01",
      end: "2027-03-31",
    });

    const current = getCurrentTaxYearPreset(null, new Date("2026-11-26T12:00:00Z"));
    expect(current.assessmentYear).toBe("2027-2028");
    expect(current.rulesVersion).toContain("Income-tax Act, 2025");
    expect(current.rules.newRegime.rebate87aMaxIncome).toBe(1200000);
    expect(current.rules.equity.ltcgExemptionLimit).toBe(125000);

    const rolledForward = getCurrentTaxYearPreset(null, new Date("2028-06-15T12:00:00Z"));
    expect(rolledForward.assessmentYear).toBe("2029-2030");
    expect(rolledForward.isProjected).toBe(true);
    expect(rolledForward.rules.newRegime.rebate87aMaxIncome).toBe(1200000);

    const autoUpdated = resolveTaxYearPreset("2027-2028", {
      rulesVersion: "Union Budget 2027",
      equity: { ltcgExemptionLimit: 175000 },
      cryptoVda: { flatRate: 0.2, cessRate: 0.04 },
    });
    expect(autoUpdated.isCustomized).toBe(true);
    expect(autoUpdated.rulesVersion).toBe("Union Budget 2027");
    expect(autoUpdated.rules.equity.ltcgExemptionLimit).toBe(175000);
    expect(autoUpdated.rules.cryptoVda.effectiveRate).toBe(0.208);
  });
});

describe("Self-Updating Tax Rules Engine (Feed & Gemini Grounded Search)", () => {
  const originalEnv = process.env;
  const originalFetch = global.fetch;

  beforeEach(() => {
    resetAutoTaxCache();
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    vi.mocked(getCachedData).mockResolvedValue(null);
    vi.mocked(setCachedData).mockResolvedValue(undefined);
  });

  afterEach(() => {
    process.env = originalEnv;
    global.fetch = originalFetch;
  });

  it("stages validated TAX_RULES_FEED_URL updates only with authoritative gov citations and never auto-activates", async () => {
    process.env.TAX_RULES_FEED_URL = "https://rules.example.com/india-tax.json";
    delete process.env.GEMINI_API_KEY;

    // 1. Feed without authoritative *.gov.in citations must be rejected
    global.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        current: {
          rulesVersion: "Unverified Third-Party Feed",
          statuteReference: "Blog Post",
          equity: { ltcgExemptionLimit: 250000, ltcgRate: 0.1 },
        },
      }),
    });

    const rejected = await checkAndAutoUpdateTaxRules({ force: true, assessmentYear: "2027-2028" });
    expect(rejected.source).toBe("builtin");
    expect(rejected.updated).toBe(false);
    expect(rejected.override).toBeNull();
    expect(rejected.proposedOverride).toBeNull();

    // 2. Feed carrying authoritative incometax.gov.in citation is staged as PENDING_APPROVAL (not auto-applied)
    global.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        citations: ["https://www.incometax.gov.in/iec/foportal/budget-2027"],
        current: {
          rulesVersion: "Union Budget 2027 Live Feed",
          statuteReference: "Finance Act, 2027",
          equity: { ltcgExemptionLimit: 200000, ltcgRate: 0.125 },
        },
      }),
    });

    const record = await checkAndAutoUpdateTaxRules({ force: true, assessmentYear: "2027-2028" });
    expect(record.source).toBe("feed");
    expect(record.updated).toBe(true);
    expect(record.approvalStatus).toBe("PENDING_APPROVAL");
    expect(record.requiresApproval).toBe(true);
    expect(record.autoActivated).toBe(false);
    expect(record.authoritativeCitations).toEqual(["https://www.incometax.gov.in/iec/foportal/budget-2027"]);
    expect(record.override).toBeNull();
    expect(record.proposedOverride?.equity?.ltcgExemptionLimit).toBe(200000);
    expect(setCachedData).toHaveBeenCalled();
  });

  it("stages Gemini Google Search proposals only with *.gov.in verification and rejects non-gov or invalid slab shapes", async () => {
    delete process.env.TAX_RULES_FEED_URL;
    process.env.GEMINI_API_KEY = "test-gemini-key";

    // Valid grounded JSON update with incometax.gov.in citation -> staged pending approval, never auto-activated
    global.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    rulesVersion: "Finance Act 2027 (Search Verified)",
                    statuteReference: "Income-tax Act, 2025 as amended",
                    newRegime: {
                      standardDeduction: 100000,
                      rebate87aMaxIncome: 1200000,
                      rebate87aMaxAmount: 60000,
                      marginalRelief87a: true,
                      slabs: [
                        { upTo: 400000, rate: 0 },
                        { upTo: 800000, rate: 0.05 },
                        { upTo: null, rate: 0.3 },
                      ],
                    },
                  }),
                },
              ],
            },
            groundingMetadata: {
              groundingChunks: [{ web: { uri: "https://www.incometax.gov.in/" } }],
            },
          },
        ],
      }),
    });

    const rec = await checkAndAutoUpdateTaxRules({ force: true, assessmentYear: "2027-2028" });
    expect(rec.source).toBe("gemini_search");
    expect(rec.updated).toBe(true);
    expect(rec.approvalStatus).toBe("PENDING_APPROVAL");
    expect(rec.requiresApproval).toBe(true);
    expect(rec.autoActivated).toBe(false);
    expect(rec.citations).toEqual(["https://www.incometax.gov.in/"]);
    expect(rec.authoritativeCitations).toEqual(["https://www.incometax.gov.in/"]);
    expect(rec.override).toBeNull();
    expect(rec.proposedOverride?.newRegime?.standardDeduction).toBe(100000);

    // Valid schema JSON but grounded ONLY by non-government site must be rejected
    global.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    rulesVersion: "Unverified Blog Rate Change",
                    newRegime: { standardDeduction: 250000 },
                  }),
                },
              ],
            },
            groundingMetadata: {
              groundingChunks: [{ web: { uri: "https://untrusted-tax-blog.example/rates" } }],
            },
          },
        ],
      }),
    });

    const recNonGov = await checkAndAutoUpdateTaxRules({ force: true, assessmentYear: "2027-2028" });
    expect(recNonGov.source).toBe("builtin");
    expect(recNonGov.updated).toBe(false);
    expect(recNonGov.proposedOverride).toBeNull();
    expect(recNonGov.override).toBeNull();

    // Invalid unsorted slabs should be rejected and fall back to built-in statutory rules
    global.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    rulesVersion: "Broken Slabs",
                    newRegime: {
                      slabs: [
                        { upTo: 800000, rate: 0.05 },
                        { upTo: 400000, rate: 0.1 },
                        { upTo: null, rate: 0.3 },
                      ],
                    },
                  }),
                },
              ],
            },
          },
        ],
      }),
    });

    const recBad = await checkAndAutoUpdateTaxRules({ force: true, assessmentYear: "2027-2028" });
    expect(recBad.source).toBe("builtin");
    expect(recBad.updated).toBe(false);
    expect(recBad.override).toBeNull();
  });
});

describe("Tax Analytics & Self-Updating Rules API Routes", () => {
  const mockedAuth = vi.mocked(getAuthenticatedUser);
  const mockedRateLimit = vi.mocked(rateLimit);
  const mockedSupabase = vi.mocked(supabaseAdmin);

  beforeEach(() => {
    resetAutoTaxCache();
    vi.clearAllMocks();
    mockedRateLimit.mockResolvedValue({ success: true, remaining: 59, limit: 60, reset: 12345 });
    mockedAuth.mockResolvedValue({
      user: { id: TEST_USER_ID } as User,
      userId: TEST_USER_ID,
      error: null,
    });
    vi.mocked(getCachedData).mockResolvedValue(null);
  });

  function mockPortfolioTables({
    stockTransactions = [],
    fnoTrades = [],
    savedOverrides = null,
    overridesMissingCol = false,
  }: {
    stockTransactions?: Array<Record<string, unknown>>;
    fnoTrades?: Array<Record<string, unknown>>;
    savedOverrides?: Record<string, unknown> | null;
    overridesMissingCol?: boolean;
  }) {
    mockedSupabase.from.mockImplementation((table: string) => {
      if (table === "user_settings") {
        if (overridesMissingCol) {
          return createQueryChain(null, {
            code: "PGRST204",
            message: "Could not find the 'tax_rule_overrides' column in the schema cache",
          });
        }
        return createQueryChain({ tax_rule_overrides: savedOverrides || {} });
      }
      if (table === "stock_transactions") return createQueryChain(stockTransactions);
      if (table === "fno_trades") return createQueryChain(fnoTrades);
      return createQueryChain([]);
    });
  }

  it("filters realized trades to the active current FY while keeping earlier FIFO BUY lots", async () => {
    const currentAy = getCurrentIndianAssessmentYear();
    const { start } = getFiscalYearDateRange(currentAy);
    const activeSellDate = `${start.slice(0, 4)}-08-15`;

    mockPortfolioTables({
      stockTransactions: [
        { symbol: "INFY", type: "BUY", quantity: 10, price: 1000, transaction_date: "2022-05-01" },
        { symbol: "INFY", type: "SELL", quantity: 5, price: 2000, transaction_date: "2024-08-15" },
        { symbol: "INFY", type: "SELL", quantity: 5, price: 3000, transaction_date: activeSellDate },
      ],
      fnoTrades: [
        { pnl: 40000, trade_date: "2024-11-10" },
        { pnl: 25000, trade_date: `${start.slice(0, 4)}-06-20` },
      ],
    });

    const req = new NextRequest("http://localhost:3000/api/v1/analytics/tax");
    const res = await getTaxAnalysis(req);
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.data.assessmentYear).toBe(currentAy);
    expect(json.data.realized.equityLtcgGain).toBe(10000);
    expect(json.data.realized.fnoIncome).toBe(25000);
  });

  it("never applies unapproved pending auto-update proposals until explicitly approved in user settings", async () => {
    const currentAy = getCurrentIndianAssessmentYear();
    const { financialYear, start } = getFiscalYearDateRange(currentAy);
    const activeSellDate = `${start.slice(0, 4)}-07-01`;

    vi.mocked(getCachedData).mockResolvedValue({
      assessmentYear: currentAy,
      financialYear,
      source: "feed",
      checkedAt: new Date().toISOString(),
      updated: true,
      approvalStatus: "PENDING_APPROVAL",
      requiresApproval: true,
      autoActivated: false,
      rulesVersion: "Budget Proposal Unapproved",
      statuteReference: "Finance Bill Draft",
      citations: ["https://www.incometax.gov.in/"],
      authoritativeCitations: ["https://www.incometax.gov.in/"],
      proposedOverride: {
        rulesVersion: "Budget Proposal Unapproved",
        equity: { ltcgExemptionLimit: 200000, ltcgRate: 0.1 },
      },
      override: null,
    });

    mockPortfolioTables({
      stockTransactions: [
        { symbol: "RELIANCE", type: "BUY", quantity: 10, price: 1000, transaction_date: "2022-01-10" },
        { symbol: "RELIANCE", type: "SELL", quantity: 10, price: 31000, transaction_date: activeSellDate },
      ],
    });

    const resUnapproved = await getTaxAnalysis(new NextRequest("http://localhost:3000/api/v1/analytics/tax"));
    const jsonUnapproved = await resUnapproved.json();

    // Statutory 1.25L exemption @ 12.5% applies, NOT the unapproved 2.0L @ 10% proposal!
    expect(resUnapproved.status).toBe(200);
    expect(jsonUnapproved.data.taxRulesVersion).not.toBe("Budget Proposal Unapproved");
    expect(jsonUnapproved.data.realized.equityLtcgGain).toBe(300000);
    expect(jsonUnapproved.data.realized.equityLtcgTaxable).toBe(175000);
    expect(jsonUnapproved.data.realized.equityLtcgTax).toBe(21875);
    expect(jsonUnapproved.data.autoUpdateStatus?.requiresApproval).toBe(true);
    expect(jsonUnapproved.data.autoUpdateStatus?.autoActivated).toBe(false);

    // Once user explicitly approves and saves override via PUT, calculations reflect the approved rule
    mockPortfolioTables({
      savedOverrides: {
        [currentAy]: {
          rulesVersion: "Budget Approved Override",
          equity: { ltcgExemptionLimit: 200000, ltcgRate: 0.1 },
        },
      },
      stockTransactions: [
        { symbol: "RELIANCE", type: "BUY", quantity: 10, price: 1000, transaction_date: "2022-01-10" },
        { symbol: "RELIANCE", type: "SELL", quantity: 10, price: 31000, transaction_date: activeSellDate },
      ],
    });

    const resApproved = await getTaxAnalysis(new NextRequest("http://localhost:3000/api/v1/analytics/tax"));
    const jsonApproved = await resApproved.json();
    expect(resApproved.status).toBe(200);
    expect(jsonApproved.data.taxRulesVersion).toBe("Budget Approved Override");
    expect(jsonApproved.data.realized.equityLtcgTaxable).toBe(100000);
    expect(jsonApproved.data.realized.equityLtcgTax).toBe(10000);
  });

  it("supports POST /api/v1/analytics/tax, GET/PUT/POST /api/v1/analytics/tax/rules cleanly", async () => {
    mockPortfolioTables({ overridesMissingCol: true });

    const getRes = await getTaxRules(new NextRequest("http://localhost:3000/api/v1/analytics/tax/rules"));
    const getJson = await getRes.json();
    expect(getRes.status).toBe(200);
    expect(getJson.data.dbPersistenceAvailable).toBe(false);
    expect(getJson.data.currentPreset).toBeDefined();

    const putRes = await putTaxRules(
      new NextRequest("http://localhost:3000/api/v1/analytics/tax/rules", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          overrides: {
            [getCurrentIndianAssessmentYear()]: {
              rulesVersion: "Manual Override Check",
              equity: { ltcgExemptionLimit: 150000 },
            },
          },
        }),
      })
    );
    const putJson = await putRes.json();
    expect(putRes.status).toBe(200);
    expect(putJson.data.savedInDatabase).toBe(false);

    const postAutoRes = await postAutoUpdateTaxRules(
      new NextRequest("http://localhost:3000/api/v1/analytics/tax/rules", { method: "POST" })
    );
    const postAutoJson = await postAutoRes.json();
    expect(postAutoRes.status).toBe(200);
    expect(postAutoJson.data.record.assessmentYear).toBe(getCurrentIndianAssessmentYear());

    const postTaxRes = await postTaxAnalysis(
      new NextRequest("http://localhost:3000/api/v1/analytics/tax", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          taxSlabRate: 0.3,
          customRulesOverride: { rulesVersion: "Explicit Override" },
        }),
      })
    );
    expect(postTaxRes.status).toBe(200);
  });

  it("never assumes unverified Mutual Funds are Equity and excludes holdings lacking verified purchase dates from confirmed harvesting", async () => {
    mockedSupabase.from.mockImplementation((table: string) => {
      if (table === "user_settings") return createQueryChain({ tax_rule_overrides: {} });
      if (table === "stock_holdings") {
        return createQueryChain([
          {
            id: "s-unverified",
            symbol: "INFY",
            quantity: 10,
            avg_buy_price: 2000,
            current_price: 1700,
            created_at: "2024-01-01T00:00:00Z", // created_at alone is not a verified purchase transaction
          },
        ]);
      }
      if (table === "mutual_fund_holdings") {
        return createQueryChain([
          {
            id: "mf-unverified-default",
            scheme_code: "120716",
            scheme_name: "Nifty 50 ELSS Tax Saver Equity Index Fund",
            category: "Equity",
            units: 100,
            avg_nav: 200,
            current_nav: 160,
            invested_amount: 20000,
            current_value: 16000,
            created_at: "2024-01-01T00:00:00Z",
          },
          {
            id: "mf-verified-eq",
            scheme_code: "120717",
            scheme_name: "Verified Index Fund",
            category: "Equity",
            classification_source: "AMFI_VERIFIED",
            source_reference: "120717",
            classification_date: new Date().toISOString().slice(0, 10),
            units: 100,
            avg_nav: 150,
            current_nav: 120,
            invested_amount: 15000,
            current_value: 12000,
            created_at: "2024-01-01T00:00:00Z",
          },
        ]);
      }
      if (table === "mutual_fund_transactions") {
        return createQueryChain([
          {
            scheme_code: "120717",
            scheme_name: "Verified Index Fund",
            type: "BUY",
            units: 100,
            nav: 150,
            transaction_date: "2024-02-01",
          },
        ]);
      }
      return createQueryChain([]);
    });

    const res = await getTaxAnalysis(new NextRequest("http://localhost:3000/api/v1/analytics/tax"));
    const json = await res.json();

    expect(res.status).toBe(200);
    // Only the AMFI_VERIFIED MF with verified BUY lot is confirmed (loss = 3000)
    expect(json.data.harvestingOpportunities).toHaveLength(1);
    expect(json.data.harvestingOpportunities[0].symbol).toBe("Verified Index Fund");
    expect(json.data.totalHarvestableLoss).toBe(3000);
    // Unverified-date stock + unverified-metadata MF are segregated into reviewRequiredOpportunities
    expect(json.data.reviewRequiredOpportunities.length).toBeGreaterThanOrEqual(2);
    expect(json.data.reviewRequiredOpportunities.some((o: { symbol: string }) => o.symbol === "INFY")).toBe(true);
    expect(
      json.data.reviewRequiredOpportunities.some(
        (o: { symbol: string }) => o.symbol === "Nifty 50 ELSS Tax Saver Equity Index Fund"
      )
    ).toBe(true);
  });

  it("separates Equity/Nifty/Sensex/Gold/Silver/International ETFs, rejects generic ETF/provenance spoofing/holding conflicts, and refuses unmatched 85% FIFO cost fabrication", async () => {
    const todayIso = new Date().toISOString().slice(0, 10);

    mockedSupabase.from.mockImplementation((table: string) => {
      if (table === "user_settings") return createQueryChain({ tax_rule_overrides: {} });
      if (table === "stock_transactions") {
        return createQueryChain([
          // Unmatched orphan sell should NOT fabricate 0.85 cost basis / 15% taxable gain
          { symbol: "GHOST", type: "SELL", quantity: 10, price: 1000, transaction_date: "2026-06-01" },
        ]);
      }
      if (table === "mutual_fund_holdings") {
        return createQueryChain([
          {
            id: "mf-nifty-etf",
            scheme_code: "120601",
            scheme_name: "Nippon Nifty 50 ETF",
            category: "Equity ETF",
            sub_category: "Nifty 50",
            classification_source: "AMFI_VERIFIED",
            source_reference: "120601",
            classification_date: todayIso,
            units: 100,
            avg_nav: 200,
            current_nav: 170,
            invested_amount: 20000,
            current_value: 17000,
            purchase_date: "2024-01-01",
          },
          {
            id: "mf-sensex-etf",
            scheme_code: "120602",
            scheme_name: "BSE Sensex ETF",
            category: "Sensex ETF",
            classification_source: "AMFI_VERIFIED",
            source_reference: "120602",
            classification_date: todayIso,
            units: 50,
            avg_nav: 400,
            current_nav: 360,
            invested_amount: 20000,
            current_value: 18000,
            purchase_date: "2024-01-01",
          },
          {
            id: "mf-generic-etf",
            scheme_code: "120603",
            scheme_name: "Ambiguous Basket ETF",
            category: "ETF",
            classification_source: "AMFI_VERIFIED",
            source_reference: "120603",
            classification_date: todayIso,
            units: 10,
            avg_nav: 100,
            current_nav: 80,
            invested_amount: 1000,
            current_value: 800,
            purchase_date: "2024-01-01",
          },
          {
            id: "mf-spoofed-user",
            scheme_code: "120604",
            scheme_name: "Self Attested Equity Fund",
            category: "Equity",
            classification_source: "AMFI_VERIFIED",
            source_reference: "120604",
            verified_by: "USER",
            server_verified: false,
            classification_date: todayIso,
            units: 10,
            avg_nav: 100,
            current_nav: 80,
            invested_amount: 1000,
            current_value: 800,
            purchase_date: "2024-01-01",
          },
          {
            id: "mf-conflict-days",
            scheme_code: "120605",
            scheme_name: "Conflicting Holding Days ETF",
            category: "Equity ETF",
            classification_source: "AMFI_VERIFIED",
            source_reference: "120605",
            classification_date: todayIso,
            units: 10,
            avg_nav: 100,
            current_nav: 80,
            invested_amount: 1000,
            current_value: 800,
            purchase_date: "2026-10-01",
            holding_days: 500, // conflicts with purchase_date vs today
          },
          {
            id: "mf-gold-etf",
            scheme_code: "120606",
            scheme_name: "Gold BeES",
            category: "Gold ETF",
            classification_source: "AMFI_VERIFIED",
            source_reference: "120606",
            classification_date: todayIso,
            units: 10,
            avg_nav: 100,
            current_nav: 80,
            invested_amount: 1000,
            current_value: 800,
            purchase_date: "2024-01-01",
          },
          {
            id: "mf-silver-etf",
            scheme_code: "120607",
            scheme_name: "Silver ETF",
            category: "Silver ETF",
            classification_source: "AMFI_VERIFIED",
            source_reference: "120607",
            classification_date: todayIso,
            units: 10,
            avg_nav: 100,
            current_nav: 80,
            invested_amount: 1000,
            current_value: 800,
            purchase_date: "2024-01-01",
          },
          {
            id: "mf-intl-etf",
            scheme_code: "120608",
            scheme_name: "Motilal Nasdaq 100 ETF",
            category: "International ETF",
            classification_source: "AMFI_VERIFIED",
            source_reference: "120608",
            classification_date: todayIso,
            units: 10,
            avg_nav: 100,
            current_nav: 80,
            invested_amount: 1000,
            current_value: 800,
            purchase_date: "2024-01-01",
          },
        ]);
      }
      return createQueryChain([]);
    });

    const res = await getTaxAnalysis(new NextRequest("http://localhost:3000/api/v1/analytics/tax?ay=2027-2028"));
    const json = await res.json();
    expect(res.status).toBe(200);

    // Unmatched GHOST sell flagged as INCOMPLETE_COST_BASIS with 0 fabricated STCG
    expect(json.data.costBasisStatus).toBe("INCOMPLETE_COST_BASIS");
    expect(json.data.realized.equityStcgGain).toBe(0);
    expect(json.data.unmatchedSellLots).toHaveLength(1);
    expect(json.data.unmatchedSellLots[0].symbol).toBe("GHOST");

    // Nifty ETF + Sensex ETF stay equity (not misclassified as Gold ETF!)
    const niftyOpp = json.data.harvestingOpportunities.find((o: { symbol: string }) => o.symbol === "Nippon Nifty 50 ETF");
    const sensexOpp = json.data.harvestingOpportunities.find((o: { symbol: string }) => o.symbol === "BSE Sensex ETF");
    expect(niftyOpp?.assetClass).toBe("mutual_fund");
    expect(niftyOpp?.applicableRule).toBe("ITA_SEC_112A_EQUITY_MF");
    expect(sensexOpp?.assetClass).toBe("mutual_fund");
    expect(sensexOpp?.applicableRule).toBe("ITA_SEC_112A_EQUITY_MF");

    // Gold/Silver/Intl ETFs map distinctly to non-equity rules
    const goldOpp = json.data.harvestingOpportunities.find((o: { symbol: string }) => o.symbol === "Gold BeES");
    const silverOpp = json.data.harvestingOpportunities.find((o: { symbol: string }) => o.symbol === "Silver ETF");
    const intlOpp = json.data.harvestingOpportunities.find((o: { symbol: string }) => o.symbol === "Motilal Nasdaq 100 ETF");
    expect(goldOpp?.applicableRule).toBe("ITA_FA2_2024_LISTED_GOLD_ETF_12M");
    expect(silverOpp?.applicableRule).toBe("ITA_FA2_2024_LISTED_SILVER_ETF_12M");
    expect(intlOpp?.applicableRule).toBe("ITA_FA2_2024_INTL_MF_POST_2025_24M_12_5PCT");

    // Generic ETF, spoofed USER provenance, and conflicting holdingDays all go to reviewRequiredOpportunities
    const revSymbols = json.data.reviewRequiredOpportunities.map((o: { symbol: string }) => o.symbol);
    expect(revSymbols).toContain("Ambiguous Basket ETF");
    expect(revSymbols).toContain("Self Attested Equity Fund");
    expect(revSymbols).toContain("Conflicting Holding Days ETF");
  });

  it("loads statutory tax presets directly from shared calculation_engine/config/tax_policy.json", () => {
    expect(LATEST_STATUTORY_AY).toBe(taxPolicyConfig.latest_statutory_ay);
    expect(Object.keys(STATUTORY_TAX_PRESETS).sort()).toEqual(
      Object.keys(taxPolicyConfig.assessment_years).sort()
    );
    expect(STATUTORY_TAX_PRESETS["2024-2025"].rules.equity.ltcgExemptionLimit).toBe(100000);
    expect(STATUTORY_TAX_PRESETS["2025-2026"].rules.equity.ltcgExemptionLimit).toBe(125000);
    expect(STATUTORY_TAX_PRESETS["2026-2027"].rules.newRegime.rebate87aMaxIncome).toBe(1200000);
    expect(STATUTORY_TAX_PRESETS["2027-2028"].rules.newRegime.standardDeduction).toBe(75000);
  });

  it("computes compounded FD annual interest via FixedIncomeEngine parity and parallelizes optional tax queries", async () => {
    const mockedAuth = vi.mocked(getAuthenticatedUser);
    const mockedSupabase = supabaseAdmin as unknown as { from: ReturnType<typeof vi.fn> };
    mockedAuth.mockResolvedValue({
      user: { id: TEST_USER_ID } as User,
      userId: TEST_USER_ID,
      error: null,
    });

    mockedSupabase.from.mockImplementation((table: string) => {
      if (table === "user_settings") return createQueryChain({ tax_rule_overrides: {} });
      if (table === "fixed_deposits") {
        return createQueryChain([
          {
            principal_amount: 100000,
            interest_rate_pct: 7.5,
            compounding_frequency: "QUARTERLY",
            payout_method: "CUMULATIVE",
            status: "ACTIVE",
          },
          {
            principal_amount: 100000,
            interest_rate_pct: 7.5,
            compounding_frequency: "QUARTERLY",
            payout_method: "MONTHLY_PAYOUT",
            status: "ACTIVE",
          },
        ]);
      }
      return createQueryChain([]);
    });

    const res = await getTaxAnalysis(new NextRequest("http://localhost:3000/api/v1/analytics/tax?ay=2027-2028&refresh=true"));
    const json = await res.json();
    expect(res.status).toBe(200);
    // Cumulative quarterly = 7713.59, non-cumulative monthly payout = 7500.00 => 15213.59
    expect(json.data.dividendAndInterestSummary.fdEstimatedAnnualInterest).toBe(15213.59);
    expect(json.data.dividendAndInterestSummary.fdInterestStatus).toBe("CALCULATED");

    // When Python AFCE is unavailable for active FDs, return explicit null/UNAVAILABLE instead of silent 0
    vi.mocked(invokePythonAfce).mockResolvedValueOnce({
      ok: false,
      status: 503,
      code: "SERVICE_UNAVAILABLE",
      error: "Python AFCE unavailable",
      engineProvenance: "unavailable",
      latencyMs: 5,
    });
    const unavailableRes = await getTaxAnalysis(
      new NextRequest("http://localhost:3000/api/v1/analytics/tax?ay=2027-2028&refresh=true")
    );
    const unavailableJson = await unavailableRes.json();
    expect(unavailableRes.status).toBe(200);
    expect(unavailableJson.data.dividendAndInterestSummary.fdEstimatedAnnualInterest).toBeNull();
    expect(unavailableJson.data.dividendAndInterestSummary.fdInterestStatus).toBe("UNAVAILABLE");
  });

  it("paginates stock and mutual fund ledgers beyond 1,000 rows without truncating or double-counting tax totals", async () => {
    const mockedAuth = vi.mocked(getAuthenticatedUser);
    const mockedSupabase = supabaseAdmin as unknown as { from: ReturnType<typeof vi.fn> };
    mockedAuth.mockResolvedValue({
      user: { id: TEST_USER_ID } as User,
      userId: TEST_USER_ID,
      error: null,
    });

    const rangeCalls: Record<string, Array<[number, number]>> = {};
    function createPagedChain<T>(rows: T[]) {
      const chain: Record<string, unknown> = {
        select: vi.fn(() => chain),
        eq: vi.fn(() => chain),
        gte: vi.fn(() => chain),
        lte: vi.fn(() => chain),
        order: vi.fn(() => chain),
        range: vi.fn(async (from: number, to: number) => {
          const tableKey = String(rows.length);
          rangeCalls[tableKey] = rangeCalls[tableKey] || [];
          rangeCalls[tableKey].push([from, to]);
          return { data: rows.slice(from, to + 1), error: null };
        }),
        maybeSingle: vi.fn().mockResolvedValue({ data: rows[0] ?? null, error: null }),
      };
      return chain as unknown as FromResult;
    }

    // 1,010 stock BUYs (1 unit @ 100) + 10 SELLs (100 units @ 200) beyond row 1,000 => STCG = 1,000 * 100 = 100,000
    const stockTxs = [
      ...Array.from({ length: 1010 }, (_, idx) => ({
        id: `stx-buy-${idx}`,
        symbol: "TCS",
        type: "BUY",
        quantity: 1,
        price: 100,
        split_ratio: null,
        brokerage_charges: 0,
        transaction_date: "2026-04-10",
        created_at: "2026-04-10T00:00:00Z",
      })),
      ...Array.from({ length: 10 }, (_, idx) => ({
        id: `stx-sell-${idx}`,
        symbol: "TCS",
        type: "SELL",
        quantity: 100,
        price: 200,
        split_ratio: null,
        brokerage_charges: 0,
        transaction_date: "2026-09-15",
        created_at: "2026-09-15T00:00:00Z",
      })),
    ];

    // 1,040 MF BUYs (1 unit @ 50) + 10 SELLs (100 units @ 80) beyond row 1,000 => STCG = 1,000 * 30 = 30,000
    const mfTxs = [
      ...Array.from({ length: 1040 }, (_, idx) => ({
        id: `mftx-buy-${idx}`,
        scheme_code: "120503",
        scheme_name: "Axis ELSS Tax Saver Direct Growth",
        type: "BUY",
        units: 1,
        nav: 50,
        stamp_duty: 0,
        transaction_date: "2026-04-12",
        created_at: "2026-04-12T00:00:00Z",
      })),
      ...Array.from({ length: 10 }, (_, idx) => ({
        id: `mftx-sell-${idx}`,
        scheme_code: "120503",
        scheme_name: "Axis ELSS Tax Saver Direct Growth",
        type: "SELL",
        units: 100,
        nav: 80,
        stamp_duty: 0,
        transaction_date: "2026-10-15",
        created_at: "2026-10-15T00:00:00Z",
      })),
    ];

    const todayIso = new Date().toISOString().split("T")[0];
    const mfHoldings = [
      {
        id: "mfh-1",
        scheme_code: "120503",
        scheme_name: "Axis ELSS Tax Saver Direct Growth",
        category: "Equity",
        units: 40,
        avg_nav: 50,
        current_nav: 80,
        invested_amount: 2000,
        current_value: 3200,
        classification_source: "AMFI_VERIFIED",
        source_reference: "120503",
        classification_date: todayIso,
      },
    ];

    mockedSupabase.from.mockImplementation((table: string) => {
      if (table === "user_settings") return createQueryChain({ tax_rule_overrides: {} });
      if (table === "stock_transactions") return createPagedChain(stockTxs);
      if (table === "mutual_fund_transactions") return createPagedChain(mfTxs);
      if (table === "mutual_fund_holdings") return createPagedChain(mfHoldings);
      return createPagedChain([]);
    });

    const res = await getTaxAnalysis(
      new NextRequest("http://localhost:3000/api/v1/analytics/tax?ay=2027-2028&refresh=true")
    );
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.data.costBasisStatus).toBe("COMPLETE");
    expect(json.data.unmatchedSellLots).toHaveLength(0);
    expect(json.data.reviewRequiredRealizedTrades).toHaveLength(0);
    // Complete ledger across both >1,000-row tables: 100,000 (stocks) + 30,000 (MF) = 130,000
    expect(json.data.realized.equityStcgGain).toBe(130000);
    expect(json.data.calculationExplanation).toMatchObject({
      roundingMethodology: "ROUND_HALF_UP_PAISE",
      dataCompletenessStatus: "COMPLETE",
      reconciliationStatus: "VERIFIED",
      sourceTransactionCounts: {
        stockTransactions: 1020,
        mutualFundTransactions: 1050,
        mutualFundHoldings: 1,
      },
      inputsSummary: {
        assessmentYear: "2027-2028",
      },
    });
    expect(rangeCalls["1020"]).toEqual([
      [0, 999],
      [990, 1989],
    ]);
    expect(rangeCalls["1050"]).toEqual([
      [0, 999],
      [990, 1989],
    ]);
  });

  it("handles concurrent inserts/deletes during tax pagination and fails explicitly on pagination limit or DB errors", async () => {
    const mockedAuth = vi.mocked(getAuthenticatedUser);
    const mockedSupabase = supabaseAdmin as unknown as { from: ReturnType<typeof vi.fn> };
    mockedAuth.mockResolvedValue({
      user: { id: TEST_USER_ID } as User,
      userId: TEST_USER_ID,
      error: null,
    });

    // 1. Concurrent insert during page 2 of stock_transactions (>1,000 rows) must neither drop nor double-count
    const dynamicStocks = [
      ...Array.from({ length: 1005 }, (_, idx) => ({
        id: `dyn-buy-${idx}`,
        symbol: "INFY",
        type: "BUY",
        quantity: 1,
        price: 100,
        split_ratio: null,
        brokerage_charges: 0,
        transaction_date: "2026-04-05",
        created_at: "2026-04-05T00:00:00Z",
      })),
      {
        id: "dyn-sell-1",
        symbol: "INFY",
        type: "SELL",
        quantity: 1005,
        price: 150,
        split_ratio: null,
        brokerage_charges: 0,
        transaction_date: "2026-09-10",
        created_at: "2026-09-10T00:00:00Z",
      },
    ];
    let stockRangeCall = 0;
    mockedSupabase.from.mockImplementation((table: string) => {
      if (table === "user_settings") return createQueryChain({ tax_rule_overrides: {} });
      if (table === "stock_transactions") {
        const chain: Record<string, unknown> = {
          select: vi.fn(() => chain),
          eq: vi.fn(() => chain),
          order: vi.fn(() => chain),
          range: vi.fn(async (from: number, to: number) => {
            stockRangeCall += 1;
            if (stockRangeCall === 2) {
              // Concurrent insert at beginning shifts rows right by 2, overlapping with page 1 tail
              dynamicStocks.unshift(
                {
                  id: "dyn-buy-ins-a",
                  symbol: "INFY",
                  type: "BUY",
                  quantity: 1,
                  price: 100,
                  split_ratio: null,
                  brokerage_charges: 0,
                  transaction_date: "2026-04-01",
                  created_at: "2026-04-01T00:00:00Z",
                },
                {
                  id: "dyn-buy-ins-b",
                  symbol: "INFY",
                  type: "BUY",
                  quantity: 1,
                  price: 100,
                  split_ratio: null,
                  brokerage_charges: 0,
                  transaction_date: "2026-04-02",
                  created_at: "2026-04-02T00:00:00Z",
                }
              );
            }
            return { data: dynamicStocks.slice(from, to + 1), error: null };
          }),
        };
        return chain as unknown as FromResult;
      }
      return createQueryChain([]);
    });

    const concurrentRes = await getTaxAnalysis(
      new NextRequest("http://localhost:3000/api/v1/analytics/tax?ay=2027-2028&refresh=true")
    );
    const concurrentJson = await concurrentRes.json();
    expect(concurrentRes.status).toBe(200);
    // All 1,005 sold units matched against 100-cost lots -> 50,250 STCG, 0 unmatched
    expect(concurrentJson.data.realized.equityStcgGain).toBe(50250);
    expect(concurrentJson.data.unmatchedSellLots).toHaveLength(0);

    // 2. Explicit failure when >25,000 rows exceed pagination safety ceiling
    const overLimitRows = Array.from({ length: 25001 }, (_, idx) => ({
      id: `limit-buy-${idx}`,
      symbol: "TCS",
      type: "BUY",
      quantity: 1,
      price: 100,
      transaction_date: "2026-04-05",
    }));
    mockedSupabase.from.mockImplementation((table: string) => {
      if (table === "user_settings") return createQueryChain({ tax_rule_overrides: {} });
      if (table === "stock_transactions") {
        const chain: Record<string, unknown> = {
          select: vi.fn(() => chain),
          eq: vi.fn(() => chain),
          order: vi.fn(() => chain),
          range: vi.fn(async (from: number, to: number) => ({
            data: overLimitRows.slice(from, to + 1),
            error: null,
          })),
        };
        return chain as unknown as FromResult;
      }
      return createQueryChain([]);
    });

    const limitRes = await getTaxAnalysis(
      new NextRequest("http://localhost:3000/api/v1/analytics/tax?ay=2027-2028&refresh=true")
    );
    expect(limitRes.status).toBe(500);
    const limitJson = await limitRes.json();
    expect(limitJson.success).toBe(false);

    // 3. Explicit failure when middle page query returns a database error
    let errPage = 0;
    mockedSupabase.from.mockImplementation((table: string) => {
      if (table === "user_settings") return createQueryChain({ tax_rule_overrides: {} });
      if (table === "mutual_fund_transactions") {
        const chain: Record<string, unknown> = {
          select: vi.fn(() => chain),
          eq: vi.fn(() => chain),
          order: vi.fn(() => chain),
          range: vi.fn(async (from: number, to: number) => {
            errPage += 1;
            if (errPage === 2) {
              return { data: null, error: { code: "57014", message: "statement timeout on page 2" } };
            }
            return {
              data: overLimitRows.slice(from, to + 1).map((_r, i) => ({
                id: `mferr-${from + i}`,
                scheme_code: "120503",
                type: "BUY",
                units: 1,
                nav: 50,
                transaction_date: "2026-04-05",
              })),
              error: null,
            };
          }),
        };
        return chain as unknown as FromResult;
      }
      return createQueryChain([]);
    });

    const dbErrRes = await getTaxAnalysis(
      new NextRequest("http://localhost:3000/api/v1/analytics/tax?ay=2027-2028&refresh=true")
    );
    expect(dbErrRes.status).toBe(500);
    const dbErrJson = await dbErrRes.json();
    expect(dbErrJson.success).toBe(false);
  });
});
