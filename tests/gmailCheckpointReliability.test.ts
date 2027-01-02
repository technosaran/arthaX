import { describe, it, expect, vi, beforeEach } from "vitest";
import { syncUserGmailStatements, resetGmailSyncGuardsForTests } from "@/utils/gmail";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { logger } from "@/utils/logger";

vi.mock("@/utils/supabase/admin", () => {
  const mockFrom = vi.fn();
  const mockRpc = vi.fn();
  return {
    supabaseAdmin: {
      from: mockFrom,
      rpc: mockRpc,
    },
  };
});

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

describe("Gmail Synchronization Checkpoint & Retry Reliability Suite", () => {
  const userId = "usr-gmail-checkpoint-test";

  beforeEach(() => {
    vi.clearAllMocks();
    global.fetch = vi.fn();
  });

  type SupabaseFromReturn = ReturnType<typeof supabaseAdmin.from>;
  type MockRow = Record<string, unknown>;

  function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }

  function createChainedMock(options?: {
    singleData?: MockRow | null;
    maybeSingleData?: MockRow | null;
    queryData?: MockRow[];
    onUpsert?: (data: MockRow) => void;
    onUpdate?: (data: MockRow) => void;
    errorMap?: Record<string, { message: string; code?: string }>;
  }) {
    const chain: Record<string, unknown> & {
      select: ReturnType<typeof vi.fn>;
      insert: ReturnType<typeof vi.fn>;
      update: ReturnType<typeof vi.fn>;
      upsert: ReturnType<typeof vi.fn>;
      delete: ReturnType<typeof vi.fn>;
      eq: ReturnType<typeof vi.fn>;
      gt: ReturnType<typeof vi.fn>;
      gte: ReturnType<typeof vi.fn>;
      is: ReturnType<typeof vi.fn>;
      in: ReturnType<typeof vi.fn>;
      order: ReturnType<typeof vi.fn>;
      limit: ReturnType<typeof vi.fn>;
      maybeSingle: ReturnType<typeof vi.fn>;
      single: ReturnType<typeof vi.fn>;
    } = {
      select: vi.fn().mockReturnThis(),
      insert: vi.fn().mockImplementation(() => {
        if (options?.errorMap?.insert) {
          return Promise.resolve({ data: null, error: options.errorMap.insert });
        }
        return chain;
      }),
      update: vi.fn().mockImplementation((data: MockRow) => {
        if (options?.onUpdate) options.onUpdate(data);
        if (options?.errorMap?.update) {
          return Promise.resolve({ data: null, error: options.errorMap.update });
        }
        return chain;
      }),
      upsert: vi.fn().mockImplementation((data: MockRow) => {
        if (options?.onUpsert) options.onUpsert(data);
        if (options?.errorMap?.upsert) {
          return Promise.resolve({ data: null, error: options.errorMap.upsert });
        }
        return chain;
      }),
      delete: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      gt: vi.fn().mockReturnThis(),
      gte: vi.fn().mockReturnThis(),
      is: vi.fn().mockReturnThis(),
      in: vi.fn().mockImplementation(() => Promise.resolve({ data: options?.queryData ?? [], error: null })),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockImplementation(() => Promise.resolve({ data: options?.queryData ?? [], error: null })),
      maybeSingle: vi.fn().mockImplementation(() => Promise.resolve({ data: options?.maybeSingleData ?? null, error: null })),
      single: vi.fn().mockImplementation(() => {
        if (options?.errorMap?.single) {
          return Promise.resolve({ data: null, error: options.errorMap.single });
        }
        return Promise.resolve({ data: options?.singleData ?? { id: "test-id" }, error: null });
      }),
    };
    return chain as unknown as SupabaseFromReturn & typeof chain;
  }

  it("passes configurable bounded batch size to Python calculation service", async () => {
    let capturedPayload: Record<string, unknown> | null = null;

    vi.mocked(global.fetch).mockImplementation(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (typeof url === "string" && url.includes("/api/py/statements/gmail/sync")) {
        capturedPayload = JSON.parse(String(init?.body || "{}"));
        return jsonResponse({ statements: [] });
      }
      return jsonResponse({});
    });

    vi.mocked(supabaseAdmin.from).mockImplementation((table: string): SupabaseFromReturn => {
      if (table === "gmail_integrations") {
        return createChainedMock({
          maybeSingleData: {
            id: "int-1",
            user_id: userId,
            sync_status: "ACTIVE",
            access_token_encrypted: "plain-access-token",
            token_expiry: new Date(Date.now() + 3600000).toISOString(),
            last_sync_at: "2026-03-01T00:00:00.000Z",
          },
        });
      }
      return createChainedMock();
    });

    const result = await syncUserGmailStatements(userId, { maxMessages: 50 });

    expect(result.success).toBe(true);
    expect(capturedPayload).not.toBeNull();
    // Verified: Configurable batch size of 50 passed
    expect((capturedPayload as Record<string, unknown> | null)?.max_messages).toBe(50);
  });

  it("tracks attachment states in statement_attachment_jobs with stable deterministic identifiers (no random strings)", async () => {
    const recordedAttachmentJobs: MockRow[] = [];

    vi.mocked(global.fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        statements: [],
        investment_statements: [],
        failed_statements: [
          {
            success: false,
            is_cas: true,
            file_name: "cas_encrypted.pdf",
            file_hash: "hash-cas-123",
            message_id: "gmail_msg_101",
            attachment_id: "gmail_att_202",
            bank_name: "CAMS_CAS",
            error_code: "PASSWORD_REQUIRED",
            errors: ["Password required"],
            email_metadata: { message_id: "gmail_msg_101", date: "2026-03-05" },
          },
        ],
      }),
    } as Response);

    vi.mocked(supabaseAdmin.from).mockImplementation((table: string): SupabaseFromReturn => {
      if (table === "gmail_integrations") {
        return createChainedMock({
          maybeSingleData: {
            id: "int-1",
            user_id: userId,
            sync_status: "ACTIVE",
            access_token_encrypted: "plain-access-token",
            token_expiry: new Date(Date.now() + 3600000).toISOString(),
            last_sync_at: "2026-03-01T00:00:00.000Z",
          },
        });
      }
      if (table === "statement_attachment_jobs") {
        return createChainedMock({
          onUpsert: (data) => {
            recordedAttachmentJobs.push(data);
          },
        });
      }
      return createChainedMock();
    });

    const result = await syncUserGmailStatements(userId);

    expect(result.passwordRequired).toBe(true);
    expect(recordedAttachmentJobs).toHaveLength(1);
    // Verified: Stable durable message and attachment IDs are preserved
    expect(recordedAttachmentJobs[0].message_id).toBe("gmail_msg_101");
    expect(recordedAttachmentJobs[0].attachment_id).toBe("gmail_att_202");
    expect(recordedAttachmentJobs[0].status).toBe("FAILED");
  });

  it("does not advance last_sync_at past a failed message's timestamp (durable checkpointing)", async () => {
    let updatedLastSyncAt: string | null = null;
    const initialCheckpoint = "2026-03-01T00:00:00.000Z";

    vi.mocked(global.fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        statements: [],
        investment_statements: [],
        failed_statements: [
          {
            success: false,
            is_cas: true,
            file_name: "corrupt_cas.pdf",
            email_metadata: { message_id: "msg-fail", date: "2026-03-03T10:00:00.000Z" },
            errors: ["Corrupted PDF stream"],
          },
        ],
      }),
    } as Response);

    vi.mocked(supabaseAdmin.from).mockImplementation((table: string): SupabaseFromReturn => {
      if (table === "gmail_integrations") {
        return createChainedMock({
          maybeSingleData: {
            id: "int-1",
            user_id: userId,
            sync_status: "ACTIVE",
            access_token_encrypted: "plain-access-token",
            token_expiry: new Date(Date.now() + 3600000).toISOString(),
            last_sync_at: initialCheckpoint,
          },
          onUpdate: (data) => {
            if (typeof data.last_sync_at === "string") updatedLastSyncAt = data.last_sync_at;
          },
        });
      }
      return createChainedMock();
    });

    const result = await syncUserGmailStatements(userId);

    expect(result.status).toBe("FAILED");
    // Verified: When CAS fails, last_sync_at is NOT advanced past the failed message's timestamp
    expect(updatedLastSyncAt).not.toBeNull();
    expect(Date.parse(String(updatedLastSyncAt))).toBeLessThan(Date.parse("2026-03-03T10:00:00.000Z"));
  });

  it("does not swallow Supabase write errors when recording statement attachment jobs", async () => {
    const warnSpy = vi.spyOn(logger, "warn");

    vi.mocked(global.fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        statements: [],
        investment_statements: [],
        failed_statements: [
          {
            success: false,
            is_cas: true,
            file_name: "cas_write_err.pdf",
            message_id: "msg_err_101",
            attachment_id: "att_err_202",
            errors: ["Password required"],
          },
        ],
      }),
    } as Response);

    vi.mocked(supabaseAdmin.from).mockImplementation((table: string): SupabaseFromReturn => {
      if (table === "gmail_integrations") {
        return createChainedMock({
          maybeSingleData: {
            id: "int-1",
            user_id: userId,
            sync_status: "ACTIVE",
            access_token_encrypted: "plain-access-token",
            token_expiry: new Date(Date.now() + 3600000).toISOString(),
          },
        });
      }
      if (table === "statement_attachment_jobs") {
        return createChainedMock({
          errorMap: {
            upsert: { message: "Database connection failed during attachment job write" },
          },
        });
      }
      return createChainedMock();
    });

    await syncUserGmailStatements(userId);

    // Verified: Error is NOT swallowed; logged
    expect(warnSpy).toHaveBeenCalledWith(
      "Failed to persist CAS statement attachment job",
      "GmailService",
      expect.objectContaining({ error: expect.stringContaining("Database connection failed") })
    );
  });

  it("passes processed skip_message_ids from statement_attachment_jobs and enforces quota cooldown after 429", async () => {
    const quotaUserId = "usr-quota-guard-test";
    resetGmailSyncGuardsForTests();

    const fetchMock = vi.mocked(global.fetch).mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          detail: "Gmail API quota temporarily exceeded (totalQueryCostPerMinutePerUser)",
          retry_after_seconds: 65,
        }),
        { status: 429, headers: { "retry-after": "65", "Content-Type": "application/json" } }
      )
    );

    vi.mocked(supabaseAdmin.from).mockImplementation((table: string): SupabaseFromReturn => {
      if (table === "gmail_integrations") {
        return createChainedMock({
          maybeSingleData: {
            id: "int-q1",
            user_id: quotaUserId,
            sync_status: "ACTIVE",
            access_token_encrypted: "plain-access-token",
            token_expiry: new Date(Date.now() + 3600000).toISOString(),
          },
        });
      }
      if (table === "statement_attachment_jobs") {
        return createChainedMock({
          queryData: [
            {
              message_id: "gmail_settled_1",
              attachment_id: "att_settled_1",
              status: "RECONCILED",
              error_code: null,
            },
            {
              message_id: "gmail_pending_2",
              attachment_id: "att_pending_2",
              status: "FAILED",
              error_code: "PASSWORD_REQUIRED",
            },
          ],
        });
      }
      return createChainedMock();
    });

    try {
      const firstRes = await syncUserGmailStatements(quotaUserId, { maxMessages: 100 });
      expect(firstRes.rateLimited).toBe(true);
      expect(firstRes.retryAfterSeconds).toBe(65);
      expect(firstRes.status).toBe("FAILED");

      // Verify skip_message_ids & skip_attachment_keys were forwarded and max_messages was capped to 50
      const sentBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body || "{}"));
      expect(sentBody.max_messages).toBe(50);
      expect(sentBody.skip_message_ids).toContain("gmail_settled_1");
      expect(sentBody.skip_message_ids).not.toContain("gmail_pending_2");
      expect(sentBody.skip_attachment_keys).toContain("gmail_settled_1:att_settled_1");

      // Immediate second call must short-circuit via server-side cooldown without calling fetch again
      const secondRes = await syncUserGmailStatements(quotaUserId);
      expect(secondRes.rateLimited).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      resetGmailSyncGuardsForTests();
    }
  });

  it("persists real-time alert_transactions into expenses and records email_alert job checkpoints", async () => {
    const alertUserId = "usr-alert-persist-test";
    resetGmailSyncGuardsForTests();

    const insertedExpenses: Array<Record<string, unknown>> = [];
    const recordedAlertJobs: Array<Record<string, unknown>> = [];

    vi.mocked(global.fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        statements: [],
        investment_statements: [],
        failed_statements: [],
        messages_scanned: 1,
        alert_transactions: [
          {
            message_id: "msg_sbi_hosp_1",
            bank_name: "SBI",
            direction: "DEBIT",
            amount: 8324,
            transaction_date: "2026-12-11",
            transaction_reference: "634513793001",
            original_narration: "POS/634513793001/M S SRI SAKTHI AMMA HEA/VELLORE",
            normalized_narration: "M S SRI SAKTHI AMMA HEA",
            counterparty_name: "Sri Sakthi Amma Health",
            merchant_name: "Sri Sakthi Amma Health",
            category: "Healthcare & Fitness",
            channel: "CARD",
            account_last_four: "3028",
            is_card: true,
            card_type: "DEBIT_CARD",
            tags: ["gmail_alert", "debit_card"],
            is_transfer: false,
            subject: "Transaction alert for your State Bank of India Debit Card",
            raw_metadata: {
              source: "GMAIL_TRANSACTION_ALERT",
              message_id: "msg_sbi_hosp_1",
              subject: "Transaction alert for your State Bank of India Debit Card",
            },
          },
        ],
      }),
    } as Response);

    vi.mocked(supabaseAdmin.from).mockImplementation((table: string): SupabaseFromReturn => {
      if (table === "gmail_integrations") {
        return createChainedMock({
          maybeSingleData: {
            id: "int-alert-1",
            user_id: alertUserId,
            sync_status: "ACTIVE",
            access_token_encrypted: "plain-access-token",
            token_expiry: new Date(Date.now() + 3600000).toISOString(),
          },
        });
      }
      if (table === "accounts") {
        const chain = createChainedMock();
        chain.eq = vi.fn().mockResolvedValue({
          data: [
            {
              id: "acc-sbi-savings",
              name: "SBI Savings",
              type: "Savings Account",
              last_four: "3722",
              classification: "asset",
            },
          ],
          error: null,
        });
        return chain;
      }
      if (table === "expenses") {
        const chain = createChainedMock({ queryData: [] });
        chain.insert = vi.fn(async (row: Record<string, unknown>) => {
          insertedExpenses.push(row);
          return { data: null, error: null };
        }) as unknown as typeof chain.insert;
        return chain;
      }
      if (table === "statement_attachment_jobs") {
        return createChainedMock({
          onUpsert: (data) => recordedAlertJobs.push(data),
        });
      }
      return createChainedMock();
    });

    const result = await syncUserGmailStatements(alertUserId);

    expect(result.success).toBe(true);
    expect(result.alertTransactionsImported).toBe(1);
    expect(result.transactionsImported).toBe(1);
    expect(insertedExpenses).toHaveLength(1);
    expect(insertedExpenses[0].title).toBe("Sri Sakthi Amma Health");
    expect(insertedExpenses[0].category).toBe("Health & Medical");
    expect(insertedExpenses[0].account_id).toBe("acc-sbi-savings");
    expect(insertedExpenses[0].amount).toBe(8324);
    expect(recordedAlertJobs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          user_id: alertUserId,
          message_id: "msg_sbi_hosp_1",
          attachment_id: "email_alert",
          status: "RECONCILED",
        }),
      ])
    );
  });

  it("does not mark Gmail integration EXPIRED on transient 503 during OAuth token refresh", async () => {
    resetGmailSyncGuardsForTests();
    const transientUserId = "usr-gmail-transient-503";
    const statusUpdates: Array<Record<string, unknown>> = [];
    process.env.GOOGLE_CLIENT_ID = "client-id";
    process.env.GOOGLE_CLIENT_SECRET = "client-secret";

    vi.mocked(global.fetch).mockResolvedValueOnce({
      ok: false,
      status: 503,
      text: async () => "Service Unavailable",
    } as Response);

    vi.mocked(supabaseAdmin.from).mockImplementation((table: string): SupabaseFromReturn => {
      if (table === "gmail_integrations") {
        return createChainedMock({
          maybeSingleData: {
            id: "int-503",
            user_id: transientUserId,
            sync_status: "ACTIVE",
            access_token_encrypted: "old-token",
            refresh_token_encrypted: "refresh-token-valid",
            token_expiry: new Date(Date.now() - 120_000).toISOString(),
          },
          onUpdate: (data) => statusUpdates.push(data),
        });
      }
      return createChainedMock();
    });

    const result = await syncUserGmailStatements(transientUserId);
    expect(result.success).toBe(false);
    expect(statusUpdates.some((u) => u.sync_status === "EXPIRED")).toBe(false);
  });

  it("refreshes access token on mid-sync 401 and retries Python Gmail sync once", async () => {
    resetGmailSyncGuardsForTests();
    const refreshUserId = "usr-gmail-401-retry";
    process.env.GOOGLE_CLIENT_ID = "client-id";
    process.env.GOOGLE_CLIENT_SECRET = "client-secret";

    let pyCalls = 0;
    vi.mocked(global.fetch).mockImplementation(async (url: RequestInfo | URL, init?: RequestInit) => {
      const s = String(url);
      if (s.includes("/api/py/statements/gmail/sync")) {
        pyCalls++;
        const payload = JSON.parse(String(init?.body || "{}"));
        if (pyCalls === 1) {
          expect(payload.access_token).toBe("stale-access-token");
          return jsonResponse({ detail: "Invalid Credentials" }, 401);
        }
        expect(payload.access_token).toBe("fresh-access-token-after-401");
        return jsonResponse({ statements: [] });
      }
      if (s.includes("oauth2.googleapis.com/token")) {
        return jsonResponse({ access_token: "fresh-access-token-after-401", expires_in: 3600 });
      }
      return jsonResponse({});
    });

    vi.mocked(supabaseAdmin.from).mockImplementation((table: string): SupabaseFromReturn => {
      if (table === "gmail_integrations") {
        return createChainedMock({
          maybeSingleData: {
            id: "int-401",
            user_id: refreshUserId,
            sync_status: "ACTIVE",
            access_token_encrypted: "stale-access-token",
            refresh_token_encrypted: "valid-refresh-token",
            token_expiry: new Date(Date.now() + 3600_000).toISOString(),
          },
        });
      }
      return createChainedMock();
    });

    const result = await syncUserGmailStatements(refreshUserId);
    expect(result.success).toBe(true);
    expect(pyCalls).toBe(2);
  });

  it("enforces retry cap + exponential backoff per parser_version on failed statement jobs", async () => {
    resetGmailSyncGuardsForTests();
    const retryUserId = "usr-gmail-retry-cap";

    const fetchMock = vi.mocked(global.fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        statements: [],
        investment_statements: [],
        failed_statements: [],
      }),
    } as Response);

    vi.mocked(supabaseAdmin.from).mockImplementation((table: string): SupabaseFromReturn => {
      if (table === "gmail_integrations") {
        return createChainedMock({
          maybeSingleData: {
            id: "int-retry-cap",
            user_id: retryUserId,
            sync_status: "ACTIVE",
            access_token_encrypted: "plain-access-token",
            token_expiry: new Date(Date.now() + 3600_000).toISOString(),
          },
        });
      }
      if (table === "statement_attachment_jobs") {
        return createChainedMock({
          queryData: [
            {
              message_id: "gmail_hdfc_capped",
              attachment_id: "att_hdfc_capped",
              bank_name: "HDFC",
              status: "FAILED",
              error_code: "DISCREPANCY",
              retry_count: 3,
              updated_at: new Date(Date.now() - 48 * 3600_000).toISOString(),
              metadata: { parser_version: "2.0.0" },
            },
            {
              message_id: "gmail_sbi_backoff",
              attachment_id: "att_sbi_backoff",
              bank_name: "SBI",
              status: "FAILED",
              error_code: "DISCREPANCY",
              retry_count: 1,
              updated_at: new Date(Date.now() - 10 * 60_000).toISOString(),
              metadata: { parser_version: "2.2.0" },
            },
            {
              message_id: "gmail_sbi_old_parser",
              attachment_id: "att_sbi_old_parser",
              bank_name: "SBI",
              status: "FAILED",
              error_code: "DISCREPANCY",
              retry_count: 3,
              updated_at: new Date(Date.now() - 10 * 60_000).toISOString(),
              metadata: { parser_version: "2.1.0" },
            },
          ],
        });
      }
      return createChainedMock();
    });

    await syncUserGmailStatements(retryUserId);

    const sentBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body || "{}"));
    expect(sentBody.skip_message_ids).toContain("gmail_hdfc_capped");
    expect(sentBody.skip_message_ids).toContain("gmail_sbi_backoff");
    expect(sentBody.skip_message_ids).not.toContain("gmail_sbi_old_parser");
  });

  it("deduplicates attachment skip history by (message_id, filename) when attachment_id rotates and skips reclassify on 0 imports", async () => {
    const uid = "usr-dedup-fn-1";
    resetGmailSyncGuardsForTests();

    const queriedTables: string[] = [];
    const fetchMock = vi.mocked(global.fetch).mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        status: "SUCCESS",
        statements: [],
        alert_transactions: [],
      }),
    } as Response);

    vi.mocked(supabaseAdmin.from).mockImplementation((table: string): SupabaseFromReturn => {
      queriedTables.push(table);
      if (table === "gmail_integrations") {
        return createChainedMock({
          maybeSingleData: {
            id: "int-dedup",
            user_id: uid,
            sync_status: "ACTIVE",
            access_token_encrypted: "plain-access-token",
            token_expiry: new Date(Date.now() + 3600000).toISOString(),
          },
        });
      }
      if (table === "statement_attachment_jobs") {
        return createChainedMock({
          queryData: [
            // Older FAILED row for same message + filename with stale attachment_id
            {
              message_id: "1a27538a424e0277",
              attachment_id: "att_old_1",
              filename: "Email_Statement_14122026.pdf",
              status: "FAILED",
              error_code: "DISCREPANCY",
              updated_at: "2026-12-15T08:00:00.000Z",
            },
            // Newer RECONCILED row with rotated attachment_id
            {
              message_id: "1a27538a424e0277",
              attachment_id: "att_new_2",
              filename: "Email_Statement_14122026.pdf",
              status: "RECONCILED",
              error_code: null,
              updated_at: "2026-12-16T08:00:00.000Z",
            },
          ],
        });
      }
      return createChainedMock();
    });

    const res = await syncUserGmailStatements(uid);
    expect(res.success).toBe(true);
    expect(res.transactionsImported).toBe(0);

    const sentBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body || "{}"));
    expect(sentBody.skip_message_ids).toContain("1a27538a424e0277");
    expect(sentBody.skip_attachment_keys).toContain("1a27538a424e0277:att_new_2");
    expect(sentBody.skip_attachment_keys).toContain("1a27538a424e0277::filename:email_statement_14122026.pdf");

    // Zero-import sync must not scan expenses via reclassifyUserTransactions
    expect(queriedTables).not.toContain("expenses");
  });

  it("sanitizes Render/Cloudflare HTML 502 responses instead of persisting raw HTML", async () => {
    const uid = "usr-html-502-1";
    resetGmailSyncGuardsForTests();

    const recordedFailures: MockRow[] = [];
    vi.mocked(global.fetch).mockResolvedValue(
      new Response(
        "<!DOCTYPE html><html><head><title>502 Bad Gateway</title></head><body><h1>Bad Gateway</h1></body></html>",
        { status: 502, headers: { "Content-Type": "text/html" } }
      )
    );

    vi.mocked(supabaseAdmin.from).mockImplementation((table: string): SupabaseFromReturn => {
      if (table === "gmail_integrations") {
        return createChainedMock({
          maybeSingleData: {
            id: "int-502",
            user_id: uid,
            sync_status: "ACTIVE",
            access_token_encrypted: "plain-access-token",
            token_expiry: new Date(Date.now() + 3600000).toISOString(),
          },
        });
      }
      if (table === "automation_jobs") {
        return {
          ...createChainedMock({ maybeSingleData: { id: "job-502" } }),
          update: vi.fn((payload: MockRow) => {
            recordedFailures.push(payload);
            return createChainedMock();
          }),
        } as unknown as SupabaseFromReturn;
      }
      return createChainedMock();
    });

    const res = await syncUserGmailStatements(uid);
    expect(res.success).toBe(false);
    expect(res.error).toContain("HTTP 502: Calculation engine gateway error");
    expect(res.error).not.toContain("<html");
    expect(recordedFailures.some((p) => String(p.error_message || "").includes("HTTP 502") && !String(p.error_message || "").includes("<html"))).toBe(true);
  });

  it("preserves prior last_sync_at and marks PARTIAL when Python reports time_budget_exceeded", async () => {
    const uid = "usr-budget-partial-1";
    resetGmailSyncGuardsForTests();
    const priorSyncAt = "2026-12-01T10:00:00.000Z";
    const integrationUpdates: MockRow[] = [];

    const fetchMock = vi.mocked(global.fetch).mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        status: "PARTIAL",
        time_budget_exceeded: true,
        messages_scanned: 10,
        statements: [],
        alert_transactions: [],
        investment_statements: [],
        skipped_pan_mismatch: [],
        review_required_cas: [],
        rate_limited: false,
      }),
    } as Response);

    vi.mocked(supabaseAdmin.from).mockImplementation((table: string): SupabaseFromReturn => {
      if (table === "gmail_integrations") {
        const mock = createChainedMock({
          maybeSingleData: {
            id: "int-budget-1",
            user_id: uid,
            sync_status: "ACTIVE",
            last_sync_at: priorSyncAt,
            access_token_encrypted: "plain-access-token",
            token_expiry: new Date(Date.now() + 3600000).toISOString(),
          },
          onUpdate: (payload) => integrationUpdates.push(payload),
        });
        return mock;
      }
      return createChainedMock();
    });

    const res = await syncUserGmailStatements(uid);
    const sentBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body || "{}"));
    expect(sentBody.time_budget_seconds).toBe(50);
    expect(res.status).toBe("PARTIAL");
    expect(res.timeBudgetExceeded).toBe(true);
    expect(integrationUpdates.some((u) => u.last_sync_at === priorSyncAt)).toBe(true);
  });

  it("fails explicitly and logs when persisting a refreshed OAuth token fails", async () => {
    const uid = "usr-token-persist-err";
    resetGmailSyncGuardsForTests();
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});

    vi.mocked(global.fetch).mockResolvedValueOnce(
      jsonResponse({ access_token: "fresh-access-tok", expires_in: 3600 }, 200)
    );

    vi.mocked(supabaseAdmin.from).mockImplementation((table: string): SupabaseFromReturn => {
      if (table === "gmail_integrations") {
        const mock = createChainedMock({
          maybeSingleData: {
            id: "int-tok-fail",
            user_id: uid,
            sync_status: "ACTIVE",
            refresh_token_encrypted: "enc-refresh-tok",
            token_expiry: new Date(Date.now() - 60_000).toISOString(),
          },
        });
        const failingChain = {
          eq: vi.fn().mockImplementation(() => ({
            eq: vi.fn().mockResolvedValue({
              data: null,
              error: { message: "connection lost during token update", code: "08006" },
            }),
          })),
        };
        mock.update = vi.fn().mockReturnValue(failingChain);
        return mock;
      }
      return createChainedMock();
    });

    try {
      const res = await syncUserGmailStatements(uid);
      expect(res.success).toBe(false);
      expect(res.error).toContain("Failed to persist refreshed Google OAuth credentials");
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("token_refreshed"),
        "GmailService",
        expect.objectContaining({ code: "08006" }),
        expect.objectContaining({ userId: uid })
      );
    } finally {
      errorSpy.mockRestore();
      resetGmailSyncGuardsForTests();
    }
  });

  it("mints a fresh single-use delegation token on each Gmail Python retry instead of replaying jti", async () => {
    const uid = "usr-delegation-retry-1";
    resetGmailSyncGuardsForTests();
    const prevSecret = process.env.SERVICE_DELEGATION_SECRET;
    process.env.SERVICE_DELEGATION_SECRET = "test-delegation-secret-at-least-32-chars!!";

    const sentTokens: string[] = [];
    let callIdx = 0;
    vi.mocked(global.fetch).mockImplementation(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).includes("/api/py/statements/gmail/sync")) {
        const hdrs = new Headers(init?.headers);
        sentTokens.push(hdrs.get("X-Service-Delegation-Token") || "");
        callIdx += 1;
        if (callIdx === 1) {
          return jsonResponse({ detail: "Bad Gateway" }, 502);
        }
        return jsonResponse({ statements: [], status: "COMPLETED" }, 200);
      }
      return jsonResponse({}, 200);
    });

    vi.mocked(supabaseAdmin.from).mockImplementation((table: string): SupabaseFromReturn => {
      if (table === "gmail_integrations") {
        return createChainedMock({
          maybeSingleData: {
            id: "int-del-retry",
            user_id: uid,
            sync_status: "ACTIVE",
            access_token_encrypted: "plain-access-token",
            token_expiry: new Date(Date.now() + 3600_000).toISOString(),
          },
        });
      }
      return createChainedMock();
    });

    try {
      const res = await syncUserGmailStatements(uid);
      expect(res.success).toBe(true);
      expect(sentTokens.length).toBe(2);
      expect(sentTokens[0]).toBeTruthy();
      expect(sentTokens[1]).toBeTruthy();
      expect(sentTokens[0]).not.toBe(sentTokens[1]);
      const jti0 = JSON.parse(Buffer.from(sentTokens[0].split(".")[1], "base64url").toString("utf8")).jti;
      const jti1 = JSON.parse(Buffer.from(sentTokens[1].split(".")[1], "base64url").toString("utf8")).jti;
      expect(jti0).toBeTruthy();
      expect(jti1).toBeTruthy();
      expect(jti0).not.toBe(jti1);
    } finally {
      if (prevSecret === undefined) {
        delete process.env.SERVICE_DELEGATION_SECRET;
      } else {
        process.env.SERVICE_DELEGATION_SECRET = prevSecret;
      }
      resetGmailSyncGuardsForTests();
    }
  });

  it("does not refresh Google OAuth token when Python rejects service delegation auth with 401", async () => {
    const uid = "usr-delegation-401-no-oauth";
    resetGmailSyncGuardsForTests();
    let oauthCalls = 0;

    vi.mocked(global.fetch).mockImplementation(async (url: RequestInfo | URL) => {
      const s = String(url);
      if (s.includes("oauth2.googleapis.com/token")) {
        oauthCalls += 1;
        return jsonResponse({ access_token: "should-not-happen", expires_in: 3600 }, 200);
      }
      if (s.includes("/api/py/statements/gmail/sync")) {
        return jsonResponse({ detail: "Unauthorized: Invalid or expired service delegation token" }, 401);
      }
      return jsonResponse({}, 200);
    });

    vi.mocked(supabaseAdmin.from).mockImplementation((table: string): SupabaseFromReturn => {
      if (table === "gmail_integrations") {
        return createChainedMock({
          maybeSingleData: {
            id: "int-del-401",
            user_id: uid,
            sync_status: "ACTIVE",
            access_token_encrypted: "valid-access-token",
            refresh_token_encrypted: "valid-refresh-token",
            token_expiry: new Date(Date.now() + 3600_000).toISOString(),
          },
        });
      }
      return createChainedMock();
    });

    const res = await syncUserGmailStatements(uid);
    expect(res.success).toBe(false);
    expect(oauthCalls).toBe(0);
    resetGmailSyncGuardsForTests();
  });

  it("mints fresh delegation tokens on retries in postPythonStatementRequest and callPythonCalculationService", async () => {
    const prevSecret = process.env.SERVICE_DELEGATION_SECRET;
    process.env.SERVICE_DELEGATION_SECRET = "test-delegation-secret-at-least-32-chars!!";
    const { postPythonStatementRequest } = await import("@/lib/backend/pythonStatementBridge");
    const { callPythonCalculationService, resetPythonServiceHealthStatsForTests } = await import("@/utils/pythonService");
    const { createServiceDelegationToken } = await import("@/utils/crypto");
    resetPythonServiceHealthStatsForTests();

    const bridgeTokens: string[] = [];
    let bridgeCalls = 0;
    vi.mocked(global.fetch).mockImplementation(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const hdrs = new Headers(init?.headers);
      bridgeTokens.push(hdrs.get("X-Service-Delegation-Token") || "");
      bridgeCalls += 1;
      if (bridgeCalls === 1) {
        return jsonResponse({ detail: "Gateway timeout" }, 504);
      }
      return jsonResponse({ ok: true }, 200);
    });

    try {
      const bridgeRes = await postPythonStatementRequest({
        endpointPath: "/api/py/investments/parse-statement",
        userId: "usr-bridge-retry",
        payload: { test: true },
        timeoutMs: 5000,
      });
      expect(bridgeRes.ok).toBe(true);
      expect(bridgeTokens.length).toBe(2);
      expect(bridgeTokens[0]).not.toBe(bridgeTokens[1]);

      const calcTokens: string[] = [];
      let calcCalls = 0;
      vi.mocked(global.fetch).mockImplementation(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const hdrs = new Headers(init?.headers);
        calcTokens.push(hdrs.get("X-Service-Delegation-Token") || "");
        calcCalls += 1;
        if (calcCalls === 1) {
          return jsonResponse({ detail: "Service unavailable" }, 503);
        }
        return jsonResponse({ value: 42 }, 200);
      });

      const calcRes = await callPythonCalculationService({
        baseUrl: "http://127.0.0.1:8000",
        path: "/api/py/test",
        maxRetries: 1,
        getHeaders: () => ({
          "X-Service-Delegation-Token": createServiceDelegationToken("usr-calc-retry"),
        }),
      });
      expect(calcRes.ok).toBe(true);
      expect(calcTokens.length).toBe(2);
      expect(calcTokens[0]).not.toBe(calcTokens[1]);
    } finally {
      resetPythonServiceHealthStatsForTests();
      if (prevSecret === undefined) {
        delete process.env.SERVICE_DELEGATION_SECRET;
      } else {
        process.env.SERVICE_DELEGATION_SECRET = prevSecret;
      }
    }
  });

  it("un-skips non-terminal failed/discrepant jobs when retryFailedAttachments is true while keeping reconciled/dismissed skipped", async () => {
    resetGmailSyncGuardsForTests();
    const uid = "usr-retry-failed-banner";
    const fetchMock = vi.mocked(global.fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ status: "COMPLETED", statements: [], alert_transactions: [] }),
    } as Response);

    vi.mocked(supabaseAdmin.from).mockImplementation((table: string): SupabaseFromReturn => {
      if (table === "gmail_integrations") {
        return createChainedMock({
          maybeSingleData: {
            id: "int-retry-failed",
            user_id: uid,
            sync_status: "ACTIVE",
            access_token_encrypted: "plain-access-token",
            token_expiry: new Date(Date.now() + 3600_000).toISOString(),
          },
        });
      }
      if (table === "statement_attachment_jobs") {
        return createChainedMock({
          queryData: [
            {
              message_id: "gmail_failed_capped",
              attachment_id: "att_failed",
              filename: "Email_Statement_29112026140435867562.pdf",
              bank_name: "SBI",
              status: "FAILED",
              error_code: "DISCREPANCY",
              retry_count: 3,
              updated_at: new Date().toISOString(),
              metadata: { parser_version: "2.2.0" },
            },
            {
              message_id: "gmail_reconciled",
              attachment_id: "att_reconciled",
              filename: "reconciled.pdf",
              bank_name: "SBI",
              status: "RECONCILED",
              error_code: null,
              retry_count: 0,
              updated_at: new Date().toISOString(),
              metadata: {},
            },
            {
              message_id: "gmail_dismissed",
              attachment_id: "att_dismissed",
              filename: "dismissed.pdf",
              bank_name: "SBI",
              status: "FAILED",
              error_code: "DISMISSED",
              retry_count: 1,
              updated_at: new Date().toISOString(),
              metadata: { dismissed: true },
            },
          ],
        });
      }
      return createChainedMock();
    });

    await syncUserGmailStatements(uid, { retryFailedAttachments: true });

    const sentBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body || "{}"));
    expect(sentBody.skip_message_ids).not.toContain("gmail_failed_capped");
    expect(sentBody.skip_message_ids).toContain("gmail_reconciled");
    expect(sentBody.skip_message_ids).toContain("gmail_dismissed");
  });
});
