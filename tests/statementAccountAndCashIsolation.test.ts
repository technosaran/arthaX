import fs from "fs";
import path from "path";
import { describe, expect, it, vi } from "vitest";

describe("Statement Account Matching & Cash-in-Hand Isolation", () => {
  it("never falls back to Cash in Hand for Gmail bank alert transactions", async () => {
    vi.resetModules();
    const recordedCalls: Array<Record<string, unknown>> = [];

    vi.doMock("@/utils/supabase/admin", () => ({
      supabaseAdmin: {
        from: vi.fn((table: string) => {
          if (table === "expenses" || table === "income") {
            const chain: Record<string, unknown> = {
              select: vi.fn(() => chain),
              eq: vi.fn(() => chain),
              gte: vi.fn(() => chain),
              lte: vi.fn(async () => ({ data: [], error: null })),
            };
            return chain;
          }
          return {
            upsert: vi.fn(async () => ({ error: null })),
          };
        }),
        rpc: vi.fn(async (_fn: string, params: Record<string, unknown>) => {
          recordedCalls.push(params);
          return { data: { expense_id: "exp-1" }, error: null };
        }),
      },
    }));

    const { ingestBankAlertTransactionsFromGmail } = await import("@/utils/gmail/alertIngestion");
    const res = await ingestBankAlertTransactionsFromGmail({
      userId: "user-1",
      pyAlertTransactions: [
        {
          message_id: "msg-1",
          bank_name: "SBI",
          transaction_date: "2027-01-01",
          amount: 500,
          direction: "DEBIT",
          original_narration: "UPI/DR/12345678/MERCHANT",
        },
      ],
      getOrLoadUserAccounts: async () => [
        { id: "cash-1", name: "Cash in Hand", type: "Liquid Cash", classification: "asset", last_four: "CASH" },
        { id: "cc-1", name: "SBI Credit Card", type: "Credit Card", classification: "liability", last_four: null },
      ],
    });

    expect(res.importedCount).toBe(1);
    expect(recordedCalls).toHaveLength(1);
    expect(recordedCalls[0].p_account_id).toBeNull();
    vi.doUnmock("@/utils/supabase/admin");
  });

  it("renders Credit Card badge and proper capitalization in AppleWalletCard", () => {
    const walletSrc = fs.readFileSync(path.join(process.cwd(), "src/components/AppleWalletCard.tsx"), "utf-8");
    expect(walletSrc).toContain("CREDIT • CREDIT CARD");
    expect(walletSrc).toContain("LIABILITY • ${account.type}");
    expect(walletSrc).not.toContain('word.length <= 4 && !lower.includes("bank")');
  });

  it("un-skips capped PASSWORD_REQUIRED jobs when retrySavedPasswords is true", async () => {
    vi.resetModules();
    vi.doMock("@/utils/supabase/admin", () => ({
      supabaseAdmin: {
        from: vi.fn((table: string) => {
          if (table === "statement_password_hints") {
            const chain: Record<string, unknown> = {
              select: vi.fn(() => chain),
              eq: vi.fn(async () => ({ data: [{ updated_at: "2027-01-01T10:00:00Z" }], error: null })),
            };
            return chain;
          }
          if (table === "statement_attachment_jobs") {
            const chain: Record<string, unknown> = {
              select: vi.fn(() => chain),
              eq: vi.fn(() => chain),
              order: vi.fn(() => chain),
              limit: vi.fn(async () => ({
                data: [
                  {
                    message_id: "msg-ib-1",
                    attachment_id: "att-1",
                    filename: "Statement_for_Account_XXXXXXX333.pdf",
                    status: "FAILED",
                    error_code: "PASSWORD_REQUIRED",
                    bank_name: "INDIAN_BANK",
                    retry_count: 3,
                    updated_at: "2027-01-01T12:00:00Z",
                    metadata: { parser_version: "2.0.0" },
                  },
                ],
                error: null,
              })),
            };
            return chain;
          }
          return {};
        }),
      },
    }));

    const { loadProcessedGmailSkips } = await import("@/utils/gmail/checkpoint");
    const defaultSkips = await loadProcessedGmailSkips("user-1", { hasUserProvidedPasswords: false });
    expect(defaultSkips.skipMessageIds).toContain("msg-ib-1");

    const retrySkips = await loadProcessedGmailSkips("user-1", {
      hasUserProvidedPasswords: false,
      retrySavedPasswords: true,
    });
    expect(retrySkips.skipMessageIds).not.toContain("msg-ib-1");
    expect(retrySkips.skipAttachmentKeys).toEqual([]);
    vi.doUnmock("@/utils/supabase/admin");
  });
});
