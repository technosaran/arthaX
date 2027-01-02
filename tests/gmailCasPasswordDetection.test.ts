import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { syncUserGmailStatements } from "@/utils/gmail";
import { getBankPasswordFormatDescription } from "@/utils/bankPasswords";
import { GET as getAutomationStatus, POST as postAutomationStatus } from "@/app/api/v1/automation/status/route";
import { getAuthenticatedUser } from "@/utils/auth";
import { supabaseAdmin } from "@/utils/supabase/admin";

vi.mock("@/utils/auth", () => ({
  getAuthenticatedUser: vi.fn(),
}));

vi.mock("@/utils/supabase/admin", () => ({
  supabaseAdmin: {
    from: vi.fn(),
    rpc: vi.fn(),
  },
}));

vi.mock("@/utils/redis", () => ({
  invalidateCachedData: vi.fn().mockResolvedValue(true),
  getUserCacheKey: vi.fn((uid, key) => `arthax:cache:${uid}:${key}`),
  CACHE_KEYS: {
    ACCOUNTS: "accounts",
    EXPENSES: "expenses",
    INCOME: "income",
    PORTFOLIO: "portfolio",
    STOCKS: "stocks",
    MUTUAL_FUNDS: "mutual_funds",
    BONDS: "bonds",
    LEDGER: "ledger",
    TRANSFERS: "transfers",
    BUDGETS: "budgets",
  },
}));

vi.mock("@/utils/rateLimit", () => ({
  rateLimit: vi.fn().mockResolvedValue({ success: true }),
}));

describe("Email CAS Detection & Password Prompt Flow", () => {
  const userId = "usr-cas-email-test";

  beforeEach(() => {
    vi.clearAllMocks();
    global.fetch = vi.fn();
  });

  type SupabaseFromReturn = ReturnType<typeof supabaseAdmin.from>;
  type AuthUser = NonNullable<Awaited<ReturnType<typeof getAuthenticatedUser>>["user"]>;
  type MockRow = Record<string, unknown>;
  interface JobPayload {
    status?: string;
    error_code?: string | null;
    statement_id?: string | null;
    bank_name?: string;
    metadata?: {
      is_cas?: boolean;
      investment_statement_id?: string;
      dismissed?: boolean;
      [key: string]: unknown;
    };
    [key: string]: unknown;
  }

  function createChain(options?: {
    maybeSingleData?: MockRow | null;
    singleData?: MockRow | null;
    queryData?: MockRow[];
    onUpsert?: (payload: JobPayload) => void;
    onUpdate?: (payload: JobPayload) => void;
  }): SupabaseFromReturn {
    const chain: Record<string, unknown> = {
      select: vi.fn().mockReturnThis(),
      insert: vi.fn().mockReturnThis(),
      update: vi.fn().mockImplementation((payload: JobPayload) => {
        if (options?.onUpdate) options.onUpdate(payload);
        return chain;
      }),
      upsert: vi.fn().mockImplementation((payload: JobPayload) => {
        if (options?.onUpsert) options.onUpsert(payload);
        return Promise.resolve({ data: null, error: null });
      }),
      eq: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockImplementation(() => Promise.resolve({ data: options?.queryData ?? [], error: null })),
      maybeSingle: vi.fn().mockImplementation(() => Promise.resolve({ data: options?.maybeSingleData ?? null, error: null })),
      single: vi.fn().mockImplementation(() => Promise.resolve({ data: options?.singleData ?? { id: "job-1" }, error: null })),
      then: (resolve: (value: { data: MockRow[]; error: null }) => void) =>
        resolve({ data: options?.queryData ?? [], error: null }),
    };
    return chain as unknown as SupabaseFromReturn;
  }

  it("provides CAS-specific password hints for NSDL, CDSL, and CAMS", () => {
    expect(getBankPasswordFormatDescription("NSDL e-CAS")).toContain("PAN");
    expect(getBankPasswordFormatDescription("CDSL e-CAS")).toContain("PAN");
    expect(getBankPasswordFormatDescription("CAMS CAS")).toContain("CAMS/KFintech");
  });

  it("records detected encrypted CAS statement in statement_attachment_jobs and surfaces passwordRequired", async () => {
    const upsertedJobs: JobPayload[] = [];

    vi.mocked(global.fetch).mockImplementation(async (url: RequestInfo | URL) => {
      if (typeof url === "string" && url.includes("/api/py/statements/gmail/sync")) {
        return new Response(
          JSON.stringify({
            statements: [],
            investment_statements: [],
            review_required_cas: [],
            skipped_pan_mismatch: [],
            failed_statements: [
              {
                success: false,
                is_cas: true,
                bank_name: "NSDL e-CAS",
                detected_bank: "NSDL e-CAS",
                file_name: "NSDL_CAS_Nov2026.pdf",
                file_hash: "hash_nsdl_123",
                message_id: "msg_nsdl_1",
                attachment_id: "att_nsdl_1",
                error_code: "PASSWORD_REQUIRED",
                errors: ["Statement is password-protected."],
                email_metadata: { message_id: "msg_nsdl_1", date: "2026-12-01T10:00:00Z" },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } });
    });

    vi.mocked(supabaseAdmin.from).mockImplementation((table: string): SupabaseFromReturn => {
      if (table === "gmail_integrations") {
        return createChain({
          maybeSingleData: {
            id: "int-1",
            user_id: userId,
            sync_status: "ACTIVE",
            access_token_encrypted: "tok",
            token_expiry: new Date(Date.now() + 3600_000).toISOString(),
          },
        });
      }
      if (table === "statement_attachment_jobs") {
        return createChain({
          onUpsert: (payload) => upsertedJobs.push(payload),
        });
      }
      return createChain();
    });

    const result = await syncUserGmailStatements(userId);

    expect(result.passwordRequired).toBe(true);
    expect(result.passwordBanks).toContain("NSDL e-CAS");
    expect(result.passwordHints?.["NSDL e-CAS"]).toContain("PAN");
    expect(result.passwordRequiredStatements?.[0]?.fileName).toBe("NSDL_CAS_Nov2026.pdf");

    expect(upsertedJobs).toHaveLength(1);
    expect(upsertedJobs[0].status).toBe("FAILED");
    expect(upsertedJobs[0].error_code).toBe("PASSWORD_REQUIRED");
    expect(upsertedJobs[0].statement_id).toBeNull();
    expect(upsertedJobs[0].bank_name).toBe("NSDL e-CAS");
    expect(upsertedJobs[0].metadata?.is_cas).toBe(true);
  });

  it("marks statement_attachment_jobs as RECONCILED once CAS statement parses and ingests", async () => {
    const upsertedJobs: JobPayload[] = [];

    vi.mocked(global.fetch).mockImplementation(async (url: RequestInfo | URL) => {
      if (typeof url === "string" && url.includes("/api/py/statements/gmail/sync")) {
        return new Response(
          JSON.stringify({
            statements: [],
            investment_statements: [
              {
                source_type: "NSDL_CAS",
                file_name: "NSDL_CAS_Nov2026.pdf",
                file_hash: "hash_nsdl_123",
                message_id: "msg_nsdl_1",
                attachment_id: "att_nsdl_1",
                detected_bank: "NSDL e-CAS",
                holdings: [],
                transactions: [],
              },
            ],
            review_required_cas: [],
            skipped_pan_mismatch: [],
            failed_statements: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } });
    });

    vi.mocked(supabaseAdmin.rpc).mockResolvedValue({
      data: {
        success: true,
        statement_id: "stmt-inv-uuid-1",
        holdings_added: 2,
        holdings_updated: 0,
        transactions_imported: 4,
        duplicates_skipped: 0,
      },
      error: null,
    } as unknown as Awaited<ReturnType<typeof supabaseAdmin.rpc>>);

    vi.mocked(supabaseAdmin.from).mockImplementation((table: string): SupabaseFromReturn => {
      if (table === "gmail_integrations") {
        return createChain({
          maybeSingleData: {
            id: "int-1",
            user_id: userId,
            sync_status: "ACTIVE",
            access_token_encrypted: "tok",
            token_expiry: new Date(Date.now() + 3600_000).toISOString(),
          },
        });
      }
      if (table === "statement_attachment_jobs") {
        return createChain({
          onUpsert: (payload) => upsertedJobs.push(payload),
        });
      }
      return createChain();
    });

    const result = await syncUserGmailStatements(userId, {
      bankPasswords: { "NSDL e-CAS": "ABCDE1234F" },
    });

    expect(result.success).toBe(true);
    expect(result.casStatementsCount).toBe(1);
    expect(upsertedJobs).toHaveLength(1);
    expect(upsertedJobs[0].status).toBe("RECONCILED");
    expect(upsertedJobs[0].error_code).toBeNull();
    expect(upsertedJobs[0].metadata?.investment_statement_id).toBe("stmt-inv-uuid-1");
  });

  it("automation status separates CAS password jobs and includes quarantined investments", async () => {
    vi.mocked(getAuthenticatedUser).mockResolvedValueOnce({
      user: { id: userId } as unknown as AuthUser,
      userId,
      error: null,
    });

    vi.mocked(supabaseAdmin.from).mockImplementation((table: string): SupabaseFromReturn => {
      if (table === "statement_attachment_jobs") {
        return createChain({
          queryData: [
            {
              id: "job-cas-1",
              filename: "NSDL_CAS_Nov2026.pdf",
              bank_name: "NSDL e-CAS",
              status: "FAILED",
              error_code: "PASSWORD_REQUIRED",
              error_message: "Statement is password-protected.",
              metadata: { is_cas: true },
              updated_at: "2026-12-10T10:00:00Z",
            },
          ],
        });
      }
      if (table === "investment_statements") {
        return createChain({
          queryData: [
            {
              id: "inv-q-1",
              source_type: "CAMS_CAS",
              file_name: "CAMS_NoPan.pdf",
              import_status: "QUARANTINED",
              reconciliation_status: "PENDING_REVIEW",
              holdings_count: 3,
              transactions_count: 5,
            },
          ],
        });
      }
      return createChain();
    });

    const req = new NextRequest("http://localhost:3000/api/v1/automation/status");
    const res = await getAutomationStatus(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    const pending = json.automation.pendingAttachments;

    expect(pending.casPasswordRequiredCount).toBe(1);
    expect(pending.casSourcesRequiringPassword).toEqual(["NSDL e-CAS"]);
    expect(pending.passwordHints["NSDL e-CAS"]).toContain("PAN");
    expect(pending.items[0].is_cas).toBe(true);
    expect(pending.quarantinedInvestments).toHaveLength(1);
    expect(pending.quarantinedInvestments[0].id).toBe("inv-q-1");
  });

  it("excludes EMPTY_DOCUMENT_TEXT and dismissed attachment jobs from pendingAttachments and supports dismiss action", async () => {
    vi.mocked(getAuthenticatedUser).mockResolvedValue({
      user: { id: userId } as unknown as AuthUser,
      userId,
      error: null,
    });

    const updatedPayloads: JobPayload[] = [];
    vi.mocked(supabaseAdmin.from).mockImplementation((table: string): SupabaseFromReturn => {
      if (table === "statement_attachment_jobs") {
        return createChain({
          maybeSingleData: { id: "33333333-3333-4333-8333-333333333333", metadata: { is_cas: false } },
          queryData: [
            {
              id: "job-empty-txt",
              filename: "MAR2026_AA60899868_TXN.pdf",
              bank_name: "CAS Statement",
              status: "FAILED",
              error_code: "EMPTY_DOCUMENT_TEXT",
              error_message: "PDF contains no extractable text (scanned/image-only PDFs are not supported).",
              metadata: { is_cas: true },
              updated_at: "2026-12-13T05:00:00Z",
            },
            {
              id: "job-dismissed",
              filename: "old_failed.pdf",
              bank_name: "SBI",
              status: "FAILED",
              error_code: "DISMISSED",
              error_message: "Old failure",
              metadata: { dismissed: true },
              updated_at: "2026-12-13T04:00:00Z",
            },
            {
              id: "job-legacy-bank",
              filename: "Email_Statement.pdf",
              bank_name: "SBI",
              status: "FAILED",
              error_code: "UNSUPPORTED_FORMAT",
              error_message: "Unsupported format",
              metadata: {},
              updated_at: "2026-12-13T03:30:00Z",
            },
            {
              id: "33333333-3333-4333-8333-333333333333",
              filename: "cdsl_cas_failed.pdf",
              bank_name: "CDSL e-CAS",
              status: "FAILED",
              error_code: "UNSUPPORTED_FORMAT",
              error_message: "Unsupported format",
              metadata: { is_cas: true },
              updated_at: "2026-12-13T03:00:00Z",
            },
          ],
          onUpdate: (payload) => updatedPayloads.push(payload),
        });
      }
      return createChain();
    });

    const getReq = new NextRequest("http://localhost:3000/api/v1/automation/status");
    const getRes = await getAutomationStatus(getReq);
    expect(getRes.status).toBe(200);
    const getJson = await getRes.json();
    expect(getJson.automation.pendingAttachments.items).toHaveLength(1);
    expect(getJson.automation.pendingAttachments.items[0].id).toBe("33333333-3333-4333-8333-333333333333");

    const postReq = new NextRequest("http://localhost:3000/api/v1/automation/status", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "dismiss_attachment", jobId: "33333333-3333-4333-8333-333333333333" }),
    });
    const postRes = await postAutomationStatus(postReq);
    expect(postRes.status).toBe(200);
    expect(updatedPayloads).toHaveLength(1);
    expect(updatedPayloads[0].error_code).toBe("DISMISSED");
    expect(updatedPayloads[0].metadata?.dismissed).toBe(true);
  });
});
