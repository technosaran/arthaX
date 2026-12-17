import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const mockAuthUser = vi.fn();
const mockRpc = vi.fn();
const mockFrom = vi.fn();
const mockFetch = vi.fn();
const mockFetchUserSavedPan = vi.fn(async () => undefined as string | undefined);

vi.mock("@/utils/auth", () => ({
  getAuthenticatedUser: (...args: unknown[]) => mockAuthUser(...args),
}));

vi.mock("@/utils/supabase/admin", () => ({
  supabaseAdmin: {
    rpc: (...args: unknown[]) => mockRpc(...args),
    from: (...args: unknown[]) => mockFrom(...args),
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
  fetchUserSavedPan: () => mockFetchUserSavedPan(),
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

import {
  GET as getInvestmentUploadCapabilities,
  POST as uploadInvestmentStatement,
} from "@/app/api/v1/investments/statements/upload/route";
import { GET as listInvestmentStatements } from "@/app/api/v1/investments/statements/route";
import { POST as approveInvestmentStatement } from "@/app/api/v1/investments/statements/[id]/approve/route";
import { clearAmfiLookupCache, evaluatePanMatch } from "@/utils/investmentIngestor";

describe("POST /api/v1/investments/statements/upload", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearAmfiLookupCache();
    mockAuthUser.mockResolvedValue({ user: { id: "user-1" }, userId: "user-1", error: null });
    mockFetchUserSavedPan.mockResolvedValue(undefined);
    mockFrom.mockImplementation(() => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({ data: null, error: null }),
          order: () => ({
            limit: async () => ({ data: [], error: null }),
          }),
        }),
      }),
    }));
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
    const holdingsArg = rpcArgs.p_holdings as Array<{
      asset_class?: string;
      scheme_code?: string;
      rta_verified?: boolean;
      classification_source?: string;
      coupon_rate?: number;
      maturity_date?: string;
    }>;
    const mfHolding = holdingsArg.find((h) => h.asset_class === "MUTUAL_FUND");
    expect(mfHolding?.scheme_code).toBe("122639");
    expect(mfHolding?.rta_verified).toBe(true);
    expect(mfHolding?.classification_source).toBe("RTA_VERIFIED");

    const bondHolding = holdingsArg.find((h) => h.asset_class === "BOND");
    expect(bondHolding?.coupon_rate).toBe(7.5);
    expect(bondHolding?.maturity_date).toBe("2033-04-15");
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
    expect(mfHolding.scheme_code).toBeUndefined();
  });

  it("blocks PAN_MISMATCH with 422 before calling RPC, and blocks ambiguous scheme without ISIN from auto-assigning scheme_code", async () => {
    expect(evaluatePanMatch("ABCDE1234F", "AB***1234F")).toBe("MATCHED");
    expect(evaluatePanMatch("ABCDE1234F", "XY***9999Z")).toBe("MISMATCH");
    expect(evaluatePanMatch(undefined, "AB***1234F")).toBe("UNVERIFIED");

    mockFetchUserSavedPan.mockResolvedValueOnce("ABCDE1234F");
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        parsing_success: true,
        status: "SUCCESS",
        source_type: "CAMS_CAS",
        file_name: "OtherUserCAS.pdf",
        file_hash: "hash_mismatch",
        pan_masked: "XY***9999Z",
        holdings: [],
        transactions: [],
      }),
    });

    const form = new FormData();
    form.append("file", new File([new Uint8Array([37, 80, 68, 70, 45])], "OtherUserCAS.pdf", { type: "application/pdf" }));
    const req = new NextRequest("http://localhost:3000/api/v1/investments/statements/upload", { method: "POST", body: form });
    const resp = await uploadInvestmentStatement(req);
    expect(resp.status).toBe(422);
    const body = await resp.json();
    expect(body.code).toBe("PAN_MISMATCH");
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it("returns 202 when quarantined, 409 on conflict, and handles GET statements + POST approve cleanly", async () => {
    mockFetch.mockImplementation(async (url: string) => {
      if (url.includes("/api/py/investments/parse-statement")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            parsing_success: true,
            status: "REVIEW_REQUIRED",
            parsing_status: "SUCCESS",
            completeness_status: "INCOMPLETE",
            source_type: "CAMS_CAS",
            file_name: "QuarantineCAS.pdf",
            file_hash: "hash_quar_route",
            pan_masked: null,
            holdings: [
              {
                asset_class: "MUTUAL_FUND",
                isin: null,
                name: "HDFC Balanced Advantage Growth",
                folio_number: "777",
                quantity: 10,
                avg_cost: 50,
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
            { schemeCode: 111111, schemeName: "HDFC Balanced Advantage Fund - Regular - Growth" },
            { schemeCode: 222222, schemeName: "HDFC Balanced Advantage Fund - Regular Plan - Growth Option" },
          ],
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });

    mockRpc.mockResolvedValueOnce({
      data: {
        success: true,
        quarantined: true,
        import_status: "QUARANTINED",
        reconciliation_status: "PENDING",
        statement_id: "11111111-1111-4111-8111-111111111111",
        holdings_added: 0,
        holdings_updated: 0,
        transactions_imported: 0,
        duplicates_skipped: 0,
      },
      error: null,
    });

    const form = new FormData();
    form.append("file", new File([new Uint8Array([37, 80, 68, 70, 45])], "QuarantineCAS.pdf", { type: "application/pdf" }));
    const req = new NextRequest("http://localhost:3000/api/v1/investments/statements/upload", { method: "POST", body: form });
    const qResp = await uploadInvestmentStatement(req);
    expect(qResp.status).toBe(202);
    const qBody = await qResp.json();
    expect(qBody.quarantined).toBe(true);
    // Ambiguous scheme without ISIN must NOT overwrite scheme_code
    expect(mockRpc.mock.calls[0][1].p_holdings[0].scheme_code).toBeUndefined();

    // GET statements returns user records
    const listResp = await listInvestmentStatements(
      new NextRequest("http://localhost:3000/api/v1/investments/statements")
    );
    expect(listResp.status).toBe(200);

    // Invalid UUID rejected 422
    const badApproveResp = await approveInvestmentStatement(
      new NextRequest("http://localhost:3000/api/v1/investments/statements/not-a-uuid/approve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ id: "not-a-uuid" }) }
    );
    expect(badApproveResp.status).toBe(422);

    // Ownership denied 403
    mockRpc.mockResolvedValueOnce({
      data: null,
      error: { code: "42501", message: "Statement ownership check failed" },
    });
    const forbiddenApproveResp = await approveInvestmentStatement(
      new NextRequest("http://localhost:3000/api/v1/investments/statements/11111111-1111-4111-8111-111111111111/approve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ id: "11111111-1111-4111-8111-111111111111" }) }
    );
    expect(forbiddenApproveResp.status).toBe(403);

    // SQLSTATE 23505 reconciliation conflict maps to 409 HOLDING_RECONCILIATION_CONFLICT
    mockRpc.mockResolvedValueOnce({
      data: null,
      error: {
        code: "23505",
        message: "Reconciliation conflict detected on statement",
        details: JSON.stringify([{ asset_class: "STOCK", symbol: "INFY" }]),
      },
    });
    const conflictApproveResp = await approveInvestmentStatement(
      new NextRequest("http://localhost:3000/api/v1/investments/statements/11111111-1111-4111-8111-111111111111/approve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ id: "11111111-1111-4111-8111-111111111111" }) }
    );
    expect(conflictApproveResp.status).toBe(409);
    const conflictApproveBody = await conflictApproveResp.json();
    expect(conflictApproveBody.error?.code).toBe("HOLDING_RECONCILIATION_CONFLICT");

    // Valid approval 200
    mockRpc.mockResolvedValueOnce({
      data: {
        success: true,
        statement_id: "11111111-1111-4111-8111-111111111111",
        import_status: "APPROVED_IMPORTED",
        reconciliation_status: "RECONCILED",
        holdings_added: 1,
        holdings_updated: 0,
        transactions_imported: 0,
      },
      error: null,
    });
    const okApproveResp = await approveInvestmentStatement(
      new NextRequest("http://localhost:3000/api/v1/investments/statements/11111111-1111-4111-8111-111111111111/approve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ approvalNote: "Confirmed PAN" }),
      }),
      { params: Promise.resolve({ id: "11111111-1111-4111-8111-111111111111" }) }
    );
    expect(okApproveResp.status).toBe(200);
    const okApproveBody = await okApproveResp.json();
    expect(okApproveBody.importStatus).toBe("APPROVED_IMPORTED");
    expect(okApproveBody.holdingsAdded).toBe(1);
  });

  it("enforces honest 3.2MB Vercel multipart limit even when PYTHON_BACKEND_URL is set, and reports limits on GET", async () => {
    const prevVercel = process.env.VERCEL;
    const prevBackend = process.env.PYTHON_BACKEND_URL;
    process.env.VERCEL = "1";
    process.env.PYTHON_BACKEND_URL = "https://arthax-python-engine.onrender.com";

    try {
      const capsResp = await getInvestmentUploadCapabilities(
        new NextRequest("http://localhost:3000/api/v1/investments/statements/upload", { method: "GET" })
      );
      expect(capsResp.status).toBe(200);
      const capsBody = await capsResp.json();
      expect(capsBody.maxUploadBytes).toBe(Math.floor(3.2 * 1024 * 1024));
      expect(capsBody.vercelBodyLimitBytes).toBe(Math.floor(4.5 * 1024 * 1024));
      expect(capsBody.hostedOnVercel).toBe(true);

      const bigBuffer = new Uint8Array(Math.floor(3.5 * 1024 * 1024));
      bigBuffer.set([37, 80, 68, 70, 45]);
      const form = new FormData();
      form.append("file", new File([bigBuffer], "LargeCAS.pdf", { type: "application/pdf" }));
      const req = new NextRequest("http://localhost:3000/api/v1/investments/statements/upload", {
        method: "POST",
        body: form,
      });
      const resp = await uploadInvestmentStatement(req);
      expect(resp.status).toBe(413);
      const body = await resp.json();
      expect(body.error?.code).toBe("PAYLOAD_TOO_LARGE");
    } finally {
      if (prevVercel !== undefined) process.env.VERCEL = prevVercel;
      else delete process.env.VERCEL;
      if (prevBackend !== undefined) process.env.PYTHON_BACKEND_URL = prevBackend;
      else delete process.env.PYTHON_BACKEND_URL;
    }
  });
});
