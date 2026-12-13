import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const {
  mockGetAuthenticatedUser,
  mockRateLimit,
  mockFrom,
  mockRpc,
  mockLoggerInfo,
  mockLoggerWarn,
  mockLoggerError,
  mockSyncUserGmailStatements,
} = vi.hoisted(() => ({
  mockGetAuthenticatedUser: vi.fn(),
  mockRateLimit: vi.fn(),
  mockFrom: vi.fn(),
  mockRpc: vi.fn(),
  mockLoggerInfo: vi.fn(),
  mockLoggerWarn: vi.fn(),
  mockLoggerError: vi.fn(),
  mockSyncUserGmailStatements: vi.fn(),
}));

vi.mock("@/utils/auth", () => ({
  getAuthenticatedUser: mockGetAuthenticatedUser,
}));

vi.mock("@/utils/supabase/admin", () => ({
  supabaseAdmin: {
    from: mockFrom,
    rpc: mockRpc,
  },
}));

vi.mock("@/utils/rateLimit", () => ({
  rateLimit: mockRateLimit,
  checkAndSetIdempotency: vi.fn().mockResolvedValue(true),
  releaseIdempotency: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/utils/logger", () => ({
  logger: {
    info: mockLoggerInfo,
    warn: mockLoggerWarn,
    error: mockLoggerError,
    debug: vi.fn(),
  },
}));

vi.mock("@/utils/redis", () => ({
  invalidateCachedData: vi.fn().mockResolvedValue(true),
  getUserCacheKey: vi.fn((uid: string, key: string) => `user:${uid}:${key}`),
  CACHE_KEYS: {
    ACCOUNTS: "accounts",
    EXPENSES: "expenses",
    INCOME: "income",
    PORTFOLIO: "portfolio",
    LEDGER: "ledger",
    TRANSFERS: "transfers",
    BUDGETS: "budgets",
    MUTUAL_FUNDS: "mutual_funds",
    STOCKS: "stocks",
    BONDS: "bonds",
    BULLION: "bullion",
  },
}));

vi.mock("@/utils/gmail", () => ({
  syncUserGmailStatements: mockSyncUserGmailStatements,
}));

vi.mock("@/lib/backend/classificationContext", () => ({
  fetchUserFamilyMembers: vi.fn().mockResolvedValue([]),
}));

vi.mock("@/utils/oauthSecurity", () => ({
  getTrustedOrigin: vi.fn(() => "https://arthax.vercel.app"),
}));

import { POST as gmailSyncPost } from "@/app/api/v1/integrations/gmail/sync/route";
import { GET as workspaceExportGet } from "@/app/api/v1/workspace/export/route";
import { GET as authCallbackGet } from "@/app/auth/callback/route";
import { POST as rulesPost } from "@/app/api/v1/transactions/rules/route";
import { POST as mfHoldingsPost } from "@/app/api/v1/mutual-funds/holdings/route";
import { DELETE as zerodhaDelete } from "@/app/api/v1/integrations/zerodha/route";
import { POST as telegramLinkPost } from "@/app/api/v1/integrations/telegram/link/route";
import { POST as shortcutsExpensePost } from "@/app/api/shortcuts/expense/route";

describe("Audit Remediation 2026-12 Regressions", () => {
  const userId = "11111111-1111-4111-8111-111111111111";

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetAuthenticatedUser.mockResolvedValue({
      user: { id: userId },
      userId,
      error: null,
    });
    mockRateLimit.mockResolvedValue({ success: true, remaining: 10, backend: "memory" });
  });

  describe("Gmail Sync Input Validation (/api/v1/integrations/gmail/sync)", () => {
    it("rejects afterDate query injection payloads with 422", async () => {
      const req = new NextRequest("https://arthax.vercel.app/api/v1/integrations/gmail/sync", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          afterDate: "2026/01/01 OR from:attacker@evil.com",
        }),
      });

      const res = await gmailSyncPost(req);
      expect(res.status).toBe(422);
      expect(mockSyncUserGmailStatements).not.toHaveBeenCalled();
    });

    it("rejects out-of-range lookbackDays and unknown keys with 422", async () => {
      const req = new NextRequest("https://arthax.vercel.app/api/v1/integrations/gmail/sync", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          lookbackDays: 999999,
          unexpectedFlag: true,
        }),
      });

      const res = await gmailSyncPost(req);
      expect(res.status).toBe(422);
      expect(mockSyncUserGmailStatements).not.toHaveBeenCalled();
    });

    it("accepts strictly valid YYYY-MM-DD afterDate and bounded fields", async () => {
      mockFrom.mockReturnValue({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        maybeSingle: vi.fn().mockResolvedValue({
          data: { sync_status: "ACTIVE", email_address: "user@gmail.com" },
          error: null,
        }),
      });
      mockSyncUserGmailStatements.mockResolvedValue({
        success: true,
        status: "COMPLETED",
        statementsCount: 1,
        transactionsImported: 2,
        duplicatesSkipped: 0,
        transfersMatched: 0,
      });

      const req = new NextRequest("https://arthax.vercel.app/api/v1/integrations/gmail/sync", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          maxMessages: 20,
          lookbackDays: 30,
          afterDate: "2026-11-01",
        }),
      });

      const res = await gmailSyncPost(req);
      expect(res.status).toBe(200);
      expect(mockSyncUserGmailStatements).toHaveBeenCalledWith(userId, {
        maxMessages: 20,
        customQuery: undefined,
        lookbackDays: 30,
        afterDate: "2026-11-01",
      });
    });
  });

  describe("Workspace Export Validation (/api/v1/workspace/export)", () => {
    it("rejects header-injection or unsupported entity names with 400", async () => {
      const req = new NextRequest(
        'https://arthax.vercel.app/api/v1/workspace/export?format=csv&entity=evil";filename=hack.exe'
      );
      const res = await workspaceExportGet(req);
      expect(res.status).toBe(400);
      expect(mockFrom).not.toHaveBeenCalled();
    });

    it("rejects unsupported format with 400", async () => {
      const req = new NextRequest(
        "https://arthax.vercel.app/api/v1/workspace/export?format=xml&entity=all"
      );
      const res = await workspaceExportGet(req);
      expect(res.status).toBe(400);
    });

    it("exports CSV with sanitized Content-Disposition and nosniff header", async () => {
      mockFrom.mockImplementation(() => ({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        order: vi.fn().mockReturnThis(),
        limit: vi.fn().mockResolvedValue({ data: [], error: null }),
        then: (resolve: (v: unknown) => void) => resolve({ data: [], error: null }),
      }));

      const req = new NextRequest(
        "https://arthax.vercel.app/api/v1/workspace/export?format=csv&entity=expenses"
      );
      const res = await workspaceExportGet(req);
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Disposition")).toMatch(/^attachment; filename="arthax_export_expenses_\d{4}-\d{2}-\d{2}\.csv"$/);
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    });
  });

  describe("Auth Callback Query Separator (/auth/callback)", () => {
    it("appends &error= cleanly when redirecting back to /?tab=settings", async () => {
      const req = new NextRequest(
        "https://arthax.vercel.app/auth/callback?error=access_denied&error_description=User+denied&next=/?tab=settings"
      );
      const res = await authCallbackGet(req);
      expect(res.status).toBe(307);
      const location = res.headers.get("location")!;
      expect(location).toBe("https://arthax.vercel.app/?tab=settings&error=User%20denied");
      expect(location.match(/\?/g)?.length).toBe(1);
    });

    it("appends &error=auth_callback_failed when code is missing for /?tab=settings", async () => {
      const req = new NextRequest("https://arthax.vercel.app/auth/callback?next=/?tab=settings");
      const res = await authCallbackGet(req);
      expect(res.status).toBe(307);
      expect(res.headers.get("location")).toBe(
        "https://arthax.vercel.app/?tab=settings&error=auth_callback_failed"
      );
    });
  });

  describe("Classification Rules Unoverridden Scope (/api/v1/transactions/rules)", () => {
    it("filters canonical_transactions lookup strictly by user_overridden=false before updating", async () => {
      const callOrder: string[] = [];
      let lookupFilterSawUnoverridden = false;

      mockFrom.mockImplementation((table: string) => {
        if (table === "user_classification_rules") {
          return {
            upsert: vi.fn().mockReturnThis(),
            select: vi.fn().mockReturnThis(),
            single: vi.fn().mockResolvedValue({
              data: {
                id: "rule-1",
                user_id: userId,
                match_field: "NARATION_CONTAINS",
                match_pattern: "SWIGGY",
                assigned_category: "Food & Dining",
                assigned_type: "EXPENSE",
              },
              error: null,
            }),
          };
        }
        if (table === "canonical_transactions") {
          let mode: "select" | "update" = "select";
          interface ChainBuilder {
            select: ReturnType<typeof vi.fn>;
            update: ReturnType<typeof vi.fn>;
            eq: ReturnType<typeof vi.fn>;
            ilike: ReturnType<typeof vi.fn>;
          }
          const qb: ChainBuilder = {
            select: vi.fn().mockImplementation(() => {
              mode = "select";
              callOrder.push("canonical:select");
              return qb;
            }),
            update: vi.fn().mockImplementation(() => {
              mode = "update";
              callOrder.push("canonical:update");
              return qb;
            }),
            eq: vi.fn().mockImplementation((col: string, val: unknown) => {
              if (mode === "select" && col === "user_overridden" && val === false) {
                lookupFilterSawUnoverridden = true;
              }
              return qb;
            }),
            ilike: vi.fn().mockImplementation(() =>
              Promise.resolve(
                mode === "select"
                  ? { data: [{ id: "ctx-unoverridden", direction: "DEBIT", original_narration: "UPI SWIGGY" }], error: null }
                  : { error: null }
              )
            ),
          };
          return qb;
        }
        if (table === "expenses") {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            in: vi.fn().mockImplementation((_col: string, ids: string[]) => {
              expect(ids).toEqual(["ctx-unoverridden"]);
              return Promise.resolve({ data: [{ id: "exp-1", tags: ["family"] }], error: null });
            }),
            update: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                eq: vi.fn().mockResolvedValue({ error: null }),
              }),
            }),
          };
        }
        return {};
      });

      const req = new NextRequest("https://arthax.vercel.app/api/v1/transactions/rules", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          match_field: "NARATION_CONTAINS",
          match_pattern: "SWIGGY",
          assigned_category: "Food & Dining",
          assigned_type: "EXPENSE",
        }),
      });

      const res = await rulesPost(req);
      expect(res.status).toBe(201);
      expect(lookupFilterSawUnoverridden).toBe(true);
      expect(callOrder.slice(0, 2)).toEqual(["canonical:select", "canonical:update"]);
    });

    it("supports collapsed-RRN // patterns, restores is_transfer rows into expenses, and updates unlinked expenses", async () => {
      let seenIlikePattern: string | null = null;
      let insertedExpenses: Array<Record<string, unknown>> = [];
      let updatedUnlinkedId: string | null = null;
      const updatedUnlinkedPayloads: Array<Record<string, unknown>> = [];

      mockFrom.mockImplementation((table: string) => {
        if (table === "user_classification_rules") {
          return {
            upsert: vi.fn().mockReturnThis(),
            select: vi.fn().mockReturnThis(),
            single: vi.fn().mockResolvedValue({
              data: {
                id: "rule-rent",
                user_id: userId,
                match_field: "NARATION_CONTAINS",
                match_pattern: "UPI/DR//MEERA D/KVBL/devanmeera/UPI -",
                assigned_category: "Housing & Rent",
                assigned_type: "EXPENSE",
              },
              error: null,
            }),
          };
        }
        if (table === "canonical_transactions") {
          let mode: "select" | "update" = "select";
          const qb: Record<string, unknown> = {
            select: vi.fn().mockImplementation(() => {
              mode = "select";
              return qb;
            }),
            update: vi.fn().mockImplementation(() => {
              mode = "update";
              return qb;
            }),
            eq: vi.fn().mockImplementation(() => qb),
            ilike: vi.fn().mockImplementation((_col: string, pattern: string) => {
              seenIlikePattern = pattern;
              return Promise.resolve(
                mode === "select"
                  ? {
                      data: [
                        {
                          id: "ctx-rent-transfer",
                          account_id: "acc-1",
                          transaction_date: "2026-12-05",
                          amount: 18000,
                          direction: "DEBIT",
                          original_narration: "TO TRANSFER-UPI/DR/634412345678/MEERA D/KVBL/devanmeera/UPI -",
                          normalized_narration: "UPI/DR/634412345678/MEERA D/KVBL/devanmeera/UPI",
                          counterparty_name: "MEERA D",
                          merchant_name: "Meera D",
                          is_transfer: true,
                        },
                      ],
                      error: null,
                    }
                  : { error: null }
              );
            }),
          };
          return qb;
        }
        if (table === "expenses") {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockImplementation((col: string, val: string) => {
              if (col === "id") {
                updatedUnlinkedId = val;
                return {
                  eq: vi.fn().mockResolvedValue({ error: null }),
                };
              }
              return {
                in: vi.fn().mockResolvedValue({ data: [], error: null }),
                is: vi.fn().mockResolvedValue({
                  data: [
                    {
                      id: "exp-unlinked-rent",
                      title: "Meera D",
                      notes: "Statement import: TO TRANSFER-UPI/DR/634400001111/MEERA D/KVBL/devanmeera/UPI",
                      tags: ["statement_import"],
                    },
                  ],
                  error: null,
                }),
              };
            }),
            insert: vi.fn().mockImplementation((rows: Array<Record<string, unknown>>) => {
              insertedExpenses = rows;
              return Promise.resolve({ error: null });
            }),
            update: vi.fn().mockImplementation((payload: Record<string, unknown>) => {
              updatedUnlinkedPayloads.push(payload);
              return {
                eq: vi.fn().mockImplementation((col: string, val: string) => {
                  if (col === "id") updatedUnlinkedId = val;
                  return {
                    eq: vi.fn().mockResolvedValue({ error: null }),
                  };
                }),
              };
            }),
          };
        }
        return {};
      });

      const req = new NextRequest("https://arthax.vercel.app/api/v1/transactions/rules", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          match_field: "NARATION_CONTAINS",
          match_pattern: "UPI/DR//MEERA D/KVBL/devanmeera/UPI -",
          assigned_category: "Housing & Rent",
          assigned_type: "EXPENSE",
        }),
      });

      const res = await rulesPost(req);
      expect(res.status).toBe(201);
      expect(seenIlikePattern).toBe("%UPI/DR/%/MEERA D/KVBL/devanmeera/UPI%");
      expect(insertedExpenses).toHaveLength(1);
      expect(insertedExpenses[0].canonical_transaction_id).toBe("ctx-rent-transfer");
      expect(insertedExpenses[0].category).toBe("Housing & Rent");
      expect(updatedUnlinkedId).toBe("exp-unlinked-rent");
      expect(updatedUnlinkedPayloads[0]?.category).toBe("Housing & Rent");
    });
  });

  describe("Mutual Funds Explicit Invested Amount Averaging", () => {
    it("uses explicit invested_amount when averaging into an existing holding", async () => {
      let updatedHoldingPayload: Record<string, unknown> | null = null;
      let insertedTxPayload: Record<string, unknown> | null = null;

      mockFrom.mockImplementation((table: string) => {
        if (table === "mutual_fund_holdings") {
          interface MfBuilder {
            select: ReturnType<typeof vi.fn>;
            eq: ReturnType<typeof vi.fn>;
            maybeSingle: ReturnType<typeof vi.fn>;
            update: ReturnType<typeof vi.fn>;
            single: ReturnType<typeof vi.fn>;
          }
          const qb: MfBuilder = {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn().mockResolvedValue({
              data: {
                id: "mf-holding-1",
                units: 100,
                avg_nav: 50,
                invested_amount: 5000,
                nav_date: "2026-11-01",
                is_sip_active: false,
                sip_amount: 0,
                sip_frequency: "MONTHLY",
                sip_day: 5,
                sip_step_up_percent: 0,
                account_id: null,
                notes: null,
              },
              error: null,
            }),
            update: vi.fn().mockImplementation((payload: Record<string, unknown>) => {
              updatedHoldingPayload = payload;
              return qb;
            }),
            single: vi.fn().mockResolvedValue({
              data: { id: "mf-holding-1", units: 200, invested_amount: 15005 },
              error: null,
            }),
          };
          return qb;
        }
        if (table === "mutual_fund_transactions") {
          return {
            insert: vi.fn().mockImplementation((payload: Record<string, unknown>) => {
              insertedTxPayload = payload;
              return Promise.resolve({ error: null });
            }),
          };
        }
        return {};
      });

      const req = new NextRequest("https://arthax.vercel.app/api/v1/mutual-funds/holdings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          scheme_code: "120503",
          scheme_name: "Axis ELSS Tax Saver",
          units: 100,
          avg_nav: 100,
          invested_amount: 10005, // Includes Rs 5 stamp duty
        }),
      });

      const res = await mfHoldingsPost(req);
      expect(res.status).toBe(200);
      expect(updatedHoldingPayload).not.toBeNull();
      expect(updatedHoldingPayload!.invested_amount).toBe(15005);
      expect(updatedHoldingPayload!.avg_nav).toBe(75.03);
      expect(insertedTxPayload).not.toBeNull();
      expect(insertedTxPayload!.amount).toBe(10005);
    });
  });

  describe("Rate Limit & Token Logging Hardening", () => {
    it("rate-limits DELETE /api/v1/integrations/zerodha fail-closed (503)", async () => {
      mockRateLimit.mockResolvedValueOnce({ success: false, remaining: 0, backend: "fail_closed" });

      const req = new NextRequest("https://arthax.vercel.app/api/v1/integrations/zerodha", {
        method: "DELETE",
      });
      const res = await zerodhaDelete(req);
      expect(res.status).toBe(503);
      expect(mockRateLimit).toHaveBeenCalledWith(`api_zerodha_delete:${userId}`, 20, 60, { failClosed: true });
    });

    it("enforces failClosed rate limiting on POST /api/shortcuts/expense", async () => {
      mockRateLimit.mockResolvedValueOnce({ success: false, remaining: 0, backend: "fail_closed" });

      const req = new NextRequest("https://arthax.vercel.app/api/shortcuts/expense", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.5" },
        body: JSON.stringify({ text: "Coffee 120" }),
      });
      const res = await shortcutsExpensePost(req);
      expect(res.status).toBe(429);
      expect(mockRateLimit).toHaveBeenCalledWith("shortcuts_ip:203.0.113.5", 30, 60, { failClosed: true });
    });

    it("does not log plaintext Telegram link tokens when generating a new link code", async () => {
      mockFrom.mockReturnValue({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        maybeSingle: vi.fn().mockResolvedValue({ data: { telegram_chat_id: null }, error: null }),
        upsert: vi.fn().mockResolvedValue({ error: null }),
      });

      const req = new NextRequest("https://arthax.vercel.app/api/v1/integrations/telegram/link", {
        method: "POST",
      });
      const res = await telegramLinkPost(req);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.link_token).toMatch(/^AX-[0-9A-F]{12}$/);

      const loggedMessages = mockLoggerInfo.mock.calls.map((c) => JSON.stringify(c)).join("\n");
      expect(loggedMessages).not.toContain(body.link_token);
    });
  });
});
