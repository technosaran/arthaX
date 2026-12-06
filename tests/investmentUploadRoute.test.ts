import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const mockAuthUser = vi.fn();
const mockRpc = vi.fn();
const mockFetch = vi.fn();

vi.mock("@/utils/auth", () => ({
  getAuthenticatedUser: (...args: unknown[]) => mockAuthUser(...args),
}));

vi.mock("@/utils/supabase/admin", () => ({
  supabaseAdmin: {
    rpc: (...args: unknown[]) => mockRpc(...args),
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
    }),
  },
}));

vi.mock("@/utils/rateLimit", () => ({
  rateLimit: vi.fn(async () => ({ success: true, remaining: 19 })),
}));

vi.mock("@/lib/backend/rateLimitResponse", () => ({
  apiRateLimitFailure: vi.fn(),
}));

vi.mock("@/utils/gmail", () => ({
  fetchUserPasswordCandidates: vi.fn(async () => ["ABCDE1234F"]),
}));

vi.mock("@/utils/pythonService", () => ({
  ensurePythonServiceOnline: vi.fn(async () => ({ online: true })),
  getCalculationEngineUnreachableMessage: () => "Engine unreachable",
  getPythonProtectionBypassHeaders: () => ({}),
  getPythonServiceUrl: () => "http://127.0.0.1:8000",
}));

vi.mock("@/utils/crypto", () => ({
  createServiceDelegationToken: () => "mock-delegation-token",
}));

vi.mock("@/lib/backend/cacheInvalidation", () => ({
  invalidateUserCaches: vi.fn(async () => {}),
}));

vi.stubGlobal("fetch", mockFetch);

import { POST as uploadInvestmentStatement } from "@/app/api/v1/investments/statements/upload/route";
import { clearAmfiLookupCache } from "@/utils/investmentIngestor";

describe("POST /api/v1/investments/statements/upload", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearAmfiLookupCache();
    mockAuthUser.mockResolvedValue({ user: { id: "user-1" }, userId: "user-1", error: null });
  });

  it("returns 422 PASSWORD_REQUIRED when Python parser reports an encrypted CAS PDF", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 422,
      text: async () =>
        JSON.stringify({
          detail: {
            message: "Investment statement parsing failed",
            error_code: "PASSWORD_REQUIRED",
            errors: ["Statement is password-protected. NSDL e-CAS typically uses your 10-character PAN in UPPERCASE."],
            detected_source: "NSDL",
          },
        }),
    });

    const form = new FormData();
    form.append("file", new File([new Uint8Array([37, 80, 68, 70, 45])], "NSDL_eCAS.pdf", { type: "application/pdf" }));
    const req = new NextRequest("http://localhost:3000/api/v1/investments/statements/upload", {
      method: "POST",
      body: form,
    });
    const resp = await uploadInvestmentStatement(req);
    expect(resp.status).toBe(422);
    const body = await resp.json();
    expect(body.code).toBe("PASSWORD_REQUIRED");
  });

  it("enriches MF via free AMFI API & Bond via directory, then calls fn_ingest_investment_statement_atomic", async () => {
    mockFetch.mockImplementation(async (url: string) => {
      if (url.includes("/api/py/investments/parse-statement")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            parsing_success: true,
            source_type: "CAMS_CAS",
            file_name: "CAS_Nov2026.pdf",
            file_hash: "hash_cas_123",
            statement_date: "2026-11-30",
            period_start: "2026-01-01",
            period_end: "2026-11-30",
            pan_masked: "AB***1234F",
            holdings: [
              {
                asset_class: "MUTUAL_FUND",
                isin: "INF879O01027",
                name: "Parag Parikh Flexi Cap Fund Direct Growth",
                folio_number: "12345/67",
                quantity: 100,
                avg_cost: 80,
                invested_amount: 8000,
                current_price: 86.5,
                plan_type: "Direct",
                dividend_option: "Growth",
              },
              {
                asset_class: "BOND",
                isin: "INE134E08KJ9",
                name: "PFC 7.50% 2033",
                quantity: 5,
                avg_cost: 10000,
                invested_amount: 50000,
                demat_account: "12088700-99887766",
              },
            ],
            transactions: [
              {
                asset_class: "MUTUAL_FUND",
                isin: "INF879O01027",
                symbol_or_scheme: "Parag Parikh Flexi Cap Fund Direct Growth",
                folio_number: "12345/67",
                tx_date: "2026-11-05",
                tx_type: "SIP",
                units: 50,
                price_or_nav: 80,
                amount: 4000,
                charges: 0.2,
                dedup_hash: "tx_hash_1",
              },
            ],
          }),
        };
      }
      if (url.includes("api.mfapi.in/mf/search")) {
        return {
          ok: true,
          json: async () => [
            { schemeCode: 122639, schemeName: "Parag Parikh Flexi Cap Fund - Direct Plan - Growth" },
          ],
        };
      }
      if (url.includes("api.mfapi.in/mf/122639")) {
        return {
          ok: true,
          json: async () => ({
            meta: {
              scheme_code: 122639,
              scheme_category: "Equity Scheme - Flexi Cap Fund",
              fund_house: "PPFAS Mutual Fund",
              isin_growth: "INF879O01027",
            },
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });

    mockRpc.mockResolvedValueOnce({
      data: {
        success: true,
        already_ingested: false,
        statement_id: "stmt-uuid-1",
        holdings_added: 2,
        holdings_updated: 0,
        transactions_imported: 1,
        duplicates_skipped: 0,
      },
      error: null,
    });

    const form = new FormData();
    form.append("file", new File([new Uint8Array([37, 80, 68, 70, 45])], "CAS_Nov2026.pdf", { type: "application/pdf" }));
    const req = new NextRequest("http://localhost:3000/api/v1/investments/statements/upload", {
      method: "POST",
      body: form,
    });

    const resp = await uploadInvestmentStatement(req);
    expect(resp.status).toBe(200);
    const body = await resp.json();
    expect(body.success).toBe(true);
    expect(body.holdingsAdded).toBe(2);
    expect(body.transactionsImported).toBe(1);

    expect(mockRpc).toHaveBeenCalledTimes(1);
    const rpcArgs = mockRpc.mock.calls[0][1];
    const mfHolding = rpcArgs.p_holdings.find((h: any) => h.asset_class === "MUTUAL_FUND");
    expect(mfHolding.scheme_code).toBe("122639");
    expect(mfHolding.rta_verified).toBe(true);
    expect(mfHolding.classification_source).toBe("RTA_VERIFIED");

    const bondHolding = rpcArgs.p_holdings.find((h: any) => h.asset_class === "BOND");
    expect(bondHolding.coupon_rate).toBe(7.5);
    expect(bondHolding.maturity_date).toBe("2033-04-15");
  });

  it("does NOT assign RTA_VERIFIED provenance when mfapi fuzzy search returns non-matching ISIN", async () => {
    mockFetch.mockImplementation(async (url: string) => {
      if (url.includes("/api/py/investments/parse-statement")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            parsing_success: true,
            status: "SUCCESS",
            source_type: "CAMS_CAS",
            file_name: "CAS_Fuzzy.pdf",
            file_hash: "hash_cas_fuzzy",
            statement_date: "2026-11-30",
            holdings: [
              {
                asset_class: "MUTUAL_FUND",
                isin: "INF879O01027",
                name: "Parag Parikh Flexi Cap Fund Direct Growth",
                folio_number: "999/11",
                quantity: 10,
                avg_cost: 80,
                invested_amount: 800,
                current_price: 86.5,
              },
            ],
            transactions: [],
          }),
        };
      }
      if (url.includes("api.mfapi.in/mf/search")) {
        return {
          ok: true,
          json: async () => [
            { schemeCode: 999999, schemeName: "Parag Parikh Flexi Cap Fund - Direct Plan - Growth" },
          ],
        };
      }
      if (url.includes("api.mfapi.in/mf/999999")) {
        return {
          ok: true,
          json: async () => ({
            meta: {
              scheme_code: 999999,
              scheme_category: "Equity Scheme - Flexi Cap Fund",
              fund_house: "PPFAS Mutual Fund",
              isin_growth: "INF000000000", // Mismatched ISIN
            },
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });

    mockRpc.mockResolvedValueOnce({
      data: { success: true, already_ingested: false, statement_id: "stmt-uuid-2", holdings_added: 1, holdings_updated: 0, transactions_imported: 0, duplicates_skipped: 0 },
      error: null,
    });

    const form = new FormData();
    form.append("file", new File([new Uint8Array([37, 80, 68, 70, 45])], "CAS_Fuzzy.pdf", { type: "application/pdf" }));
    const req = new NextRequest("http://localhost:3000/api/v1/investments/statements/upload", { method: "POST", body: form });
    const resp = await uploadInvestmentStatement(req);
    expect(resp.status).toBe(200);
    const rpcArgs = mockRpc.mock.calls[0][1];
    const mfHolding = rpcArgs.p_holdings[0];
    expect(mfHolding.rta_verified).toBe(false);
    expect(mfHolding.classification_source).toBe("USER_DECLARED");
    expect(mfHolding.verification_reason).toBe("AMFI_ISIN_UNVERIFIED_FUZZY_MATCH_ONLY");
  });
});
