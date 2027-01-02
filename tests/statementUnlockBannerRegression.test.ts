import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/utils/supabase/admin", () => ({
  supabaseAdmin: {
    from: vi.fn(),
    rpc: vi.fn(),
  },
}));

vi.mock("@/utils/auth", () => ({
  getAuthenticatedUser: vi.fn(),
}));

vi.mock("@/utils/rateLimit", () => ({
  rateLimit: vi.fn().mockResolvedValue({ success: true }),
}));

vi.mock("@/utils/redis", () => ({
  getCachedData: vi.fn().mockResolvedValue(null),
  setCachedData: vi.fn().mockResolvedValue(undefined),
  getUserCacheKey: vi.fn((userId: string, suffix: string) => `arthax:cache:${userId}:${suffix}`),
  invalidateCachedData: vi.fn().mockResolvedValue(undefined),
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

import { supabaseAdmin } from "@/utils/supabase/admin";
import { getAuthenticatedUser } from "@/utils/auth";
import { GET as getAutomationStatus } from "@/app/api/v1/automation/status/route";
import { deduplicateAttachmentJobRows } from "@/utils/gmail/attachmentJobSettlement";
import { loadProcessedGmailSkips } from "@/utils/gmail/checkpoint";

type MockTableRow = Record<string, unknown>;

function makeQueryChain(rows: MockTableRow[] = [], maybeSingle: MockTableRow | null = null) {
  const result = { data: rows, count: rows.length, error: null };
  const singleResult = { data: maybeSingle, error: null };
  const chain: Record<string, unknown> = {
    select: vi.fn(() => chain),
    eq: vi.fn(() => chain),
    order: vi.fn(() => chain),
    limit: vi.fn(() => Promise.resolve(result)),
    maybeSingle: vi.fn(() => Promise.resolve(singleResult)),
    then: (onFulfilled: (v: typeof result) => unknown, onRejected?: (r: unknown) => unknown) =>
      Promise.resolve(result).then(onFulfilled, onRejected),
  };
  return chain;
}

describe("Statement Unlock Banner & Attachment Job Deduplication", () => {
  const userId = "usr-unlock-banner-fix";

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getAuthenticatedUser).mockResolvedValue({
      user: { id: userId } as never,
      userId,
      error: null,
    });
  });

  it("hides stale PASSWORD_REQUIRED rows when a newer RECONCILED row exists for the same (message_id, filename) or file_hash", async () => {
    vi.mocked(supabaseAdmin.from).mockImplementation((table: string) => {
      if (table === "statement_attachment_jobs") {
        return makeQueryChain([
          {
            id: "job-old-rotating-att",
            message_id: "msg-bank-1",
            filename: "Statement_for_Account_XXXXXXXX333.pdf",
            file_hash: "hash-333-a",
            bank_name: "INDIAN_BANK",
            status: "FAILED",
            error_code: "PASSWORD_REQUIRED",
            error_message: "Statement is password-protected.",
            metadata: {},
            updated_at: "2027-01-01T10:00:00.000Z",
          },
          {
            id: "job-new-reconciled",
            message_id: "msg-bank-1",
            filename: "Statement_for_Account_XXXXXXXX333.pdf",
            file_hash: "hash-333-a",
            bank_name: "INDIAN_BANK",
            status: "RECONCILED",
            error_code: null,
            error_message: null,
            metadata: {},
            updated_at: "2027-01-01T12:00:00.000Z",
          },
          {
            id: "job-old-forwarded-copy",
            message_id: "msg-bank-2",
            filename: "Statement_for_Account_XXXXXXXX333.pdf",
            file_hash: "hash-333-a",
            bank_name: "INDIAN_BANK",
            status: "FAILED",
            error_code: "PASSWORD_REQUIRED",
            error_message: "Statement is password-protected.",
            metadata: {},
            updated_at: "2027-01-01T09:00:00.000Z",
          },
        ]) as never;
      }
      return makeQueryChain([]) as never;
    });

    const req = new NextRequest("http://localhost:3000/api/v1/automation/status");
    const res = await getAutomationStatus(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    const pending = json.automation.pendingAttachments;

    expect(pending.totalPending).toBe(0);
    expect(pending.passwordRequiredCount).toBe(0);
    expect(pending.items).toEqual([]);
  });

  it("hides legacy bank PASSWORD_REQUIRED attachment jobs and excludes them when investment_statements already reconciled CAS imports", async () => {
    vi.mocked(supabaseAdmin.from).mockImplementation((table: string) => {
      if (table === "investment_statements") {
        return makeQueryChain([
          {
            id: "inv-cas-1",
            source_type: "NSDL_ECAS",
            import_status: "IMPORTED",
            created_at: "2027-01-01T13:00:00.000Z",
            file_hash: "hash-cas-uploaded",
          },
        ]) as never;
      }
      if (table === "statement_attachment_jobs") {
        return makeQueryChain([
          {
            id: "job-stale-cas",
            message_id: "msg-cas-1",
            filename: "NSDL_eCAS_Jan2027.pdf",
            file_hash: "hash-cas-uploaded",
            bank_name: "NSDL_ECAS",
            status: "FAILED",
            error_code: "PASSWORD_REQUIRED",
            error_message: "CAS PDF is password-protected.",
            metadata: {},
            updated_at: "2027-01-01T08:00:00.000Z",
          },
          {
            id: "job-legacy-bank",
            message_id: "msg-bank-manual",
            filename: "Statement_for_Account_XXXXXXXX333.pdf",
            file_hash: "hash-legacy-bank",
            bank_name: "INDIAN_BANK",
            status: "FAILED",
            error_code: "PASSWORD_REQUIRED",
            error_message: "Statement is password-protected.",
            metadata: {},
            updated_at: "2027-01-01T08:00:00.000Z",
          },
        ]) as never;
      }
      return makeQueryChain([]) as never;
    });

    const req = new NextRequest("http://localhost:3000/api/v1/automation/status");
    const res = await getAutomationStatus(req);
    expect(res.status).toBe(200);
    const json = await res.json();

    expect(json.automation.pendingAttachments.passwordRequiredCount).toBe(0);
    expect(json.automation.pendingAttachments.items).toEqual([]);
  });

  it("preserves distinct minimal fixture rows in deduplicateAttachmentJobRows when message_id and file_hash are omitted", () => {
    const deduped = deduplicateAttachmentJobRows([
      { id: "j1", file_name: "hdfc.pdf", status: "FAILED", error_code: "PASSWORD_REQUIRED" },
      { id: "j2", file_name: "sbi.pdf", status: "FAILED", error_code: "PASSWORD_REQUIRED" },
    ]);
    expect(deduped).toHaveLength(2);
  });

  it("does not skip capped PASSWORD_REQUIRED jobs when a password hint was updated after the failure", async () => {
    vi.mocked(supabaseAdmin.from).mockImplementation((table: string) => {
      if (table === "statement_password_hints") {
        return makeQueryChain([{ updated_at: "2027-01-01T15:00:00.000Z" }]) as never;
      }
      if (table === "statement_attachment_jobs") {
        return makeQueryChain([
          {
            message_id: "msg-capped-pwd",
            attachment_id: "att-1",
            filename: "Statement_for_Account_XXXXXXXX333.pdf",
            status: "FAILED",
            error_code: "PASSWORD_REQUIRED",
            bank_name: "INDIAN_BANK",
            retry_count: 3,
            updated_at: "2027-01-01T10:00:00.000Z",
            metadata: { parser_version: "2.0.0" },
          },
        ]) as never;
      }
      return makeQueryChain([]) as never;
    });

    const { skipMessageIds, skipAttachmentKeys } = await loadProcessedGmailSkips(userId, {
      hasUserProvidedPasswords: false,
    });
    expect(skipMessageIds).not.toContain("msg-capped-pwd");
    expect(skipAttachmentKeys).toEqual([]);
  });
});
