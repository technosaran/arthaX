import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/utils/supabase/admin", () => ({
  supabaseAdmin: {
    from: vi.fn(),
    rpc: vi.fn(),
  },
}));

import { supabaseAdmin } from "@/utils/supabase/admin";
import {
  resolveAlertAccountMatch,
  buildAccountSpecForAlert,
  backfillUnallocatedGmailAlerts,
} from "@/utils/gmail/unallocatedBackfill";
import { ingestBankAlertTransactionsFromGmail } from "@/utils/gmail/alertIngestion";
import type { CachedGmailAccount } from "@/utils/gmail/types";

describe("Unallocated Gmail Alert Account Linking & Backfill", () => {
  const userId = "usr-alert-link-1";

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("matches bank/card alerts accurately and refuses cross-bank misallocation", () => {
    const sbiAcc: CachedGmailAccount = {
      id: "acc-sbi",
      name: "SBI Savings Account",
      type: "Savings Account",
      classification: "asset",
      last_four: "3722",
    };
    const cashAcc: CachedGmailAccount = {
      id: "00000000-0000-0000-0000-000000000001",
      name: "Cash in Hand",
      type: "Liquid Cash",
      classification: "asset",
      last_four: "CASH",
    };

    expect(
      resolveAlertAccountMatch([cashAcc, sbiAcc], { bankName: "SBI", isCard: true, cardType: "DEBIT_CARD" })
    ).toBe("acc-sbi");

    // Must never cross-link an HDFC alert to the single SBI account
    expect(
      resolveAlertAccountMatch([cashAcc, sbiAcc], { bankName: "HDFC", isCard: false })
    ).toBeNull();

    // Must never fall back to Cash in Hand
    expect(
      resolveAlertAccountMatch([cashAcc], { bankName: "SBI", isCard: true })
    ).toBeNull();
  });

  it("builds proper Savings Account and Credit Card specs for non-generic banks", () => {
    expect(
      buildAccountSpecForAlert({ bankName: "SBI", isCard: true, cardType: "DEBIT_CARD", accountLastFour: "3028" })
    ).toEqual({
      name: "SBI Savings Account",
      type: "Savings Account",
      classification: "asset",
      last_four: null,
    });

    expect(
      buildAccountSpecForAlert({ bankName: "HDFC", isCard: true, cardType: "CREDIT_CARD", cardLastFour: "9142" })
    ).toEqual({
      name: "HDFC Credit Card",
      type: "Credit Card",
      classification: "liability",
      last_four: "9142",
    });

    expect(buildAccountSpecForAlert({ bankName: "GENERIC" })).toBeNull();
  });

  it("auto-creates a bank account when none exists for a non-generic alert and links duplicate unallocated rows", async () => {
    const insertedAccounts: Array<Record<string, unknown>> = [];
    const updatedExpenses: Array<{ payload: Record<string, unknown>; id?: string }> = [];

    vi.mocked(supabaseAdmin.rpc).mockResolvedValue({ data: { expense_id: "exp-1" }, error: null } as never);
    vi.mocked(supabaseAdmin.from).mockImplementation((table: string) => {
      if (table === "accounts") {
        return {
          insert: vi.fn((payload: Record<string, unknown>) => {
            insertedAccounts.push(payload);
            return {
              select: vi.fn(() => ({
                single: vi.fn().mockResolvedValue({
                  data: { id: "acc-new-sbi", ...payload },
                  error: null,
                }),
              })),
            };
          }),
        } as never;
      }
      if (table === "expenses") {
        const selectChain: Record<string, unknown> = {
          eq: vi.fn(() => selectChain),
          gte: vi.fn(() => selectChain),
          lte: vi.fn().mockResolvedValue({
            data: [
              {
                id: "exp-existing-unalloc",
                amount: 8324,
                expense_date: "2026-12-11",
                account_id: null,
                notes: "Gmail alert import: POS/634513793001/M S SRI SAKTHI AMMA HEA/VELLORE",
                tags: ["gmail_alert", "debit_card"],
              },
            ],
            error: null,
          }),
          is: vi.fn(() => ({
            limit: vi.fn().mockResolvedValue({ data: [], error: null }),
          })),
        };
        return {
          select: vi.fn(() => selectChain),
          update: vi.fn((payload: Record<string, unknown>) => ({
            eq: vi.fn((col: string, val: string) => {
              const inner: Record<string, unknown> = {
                eq: vi.fn(() => Promise.resolve({ error: null })),
              };
              if (col === "id") {
                updatedExpenses.push({ payload, id: val });
              }
              return inner;
            }),
          })),
        } as never;
      }
      if (table === "income") {
        const incChain: Record<string, unknown> = {
          eq: vi.fn(() => incChain),
          gte: vi.fn(() => incChain),
          lte: vi.fn().mockResolvedValue({ data: [], error: null }),
          is: vi.fn(() => ({
            limit: vi.fn().mockResolvedValue({ data: [], error: null }),
          })),
        };
        return { select: vi.fn(() => incChain) } as never;
      }
      if (table === "statement_attachment_jobs") {
        return {
          upsert: vi.fn().mockResolvedValue({ error: null }),
        } as never;
      }
      return {} as never;
    });

    const cached: CachedGmailAccount[] = [];
    const res = await ingestBankAlertTransactionsFromGmail({
      userId,
      pyAlertTransactions: [
        {
          message_id: "msg-sbi-1",
          bank_name: "SBI",
          direction: "DEBIT",
          amount: 8324,
          transaction_date: "2026-12-11",
          transaction_reference: "634513793001",
          original_narration: "POS/634513793001/M S SRI SAKTHI AMMA HEA/VELLORE",
          is_card: true,
          card_type: "DEBIT_CARD",
        },
      ],
      getOrLoadUserAccounts: async () => cached,
      appendCachedAccount: (acc) => cached.push(acc),
    });

    expect(insertedAccounts).toHaveLength(1);
    expect(insertedAccounts[0].name).toBe("SBI Savings Account");
    expect(updatedExpenses).toEqual([
      { id: "exp-existing-unalloc", payload: { account_id: "acc-new-sbi" } },
    ]);
    expect(res.duplicatesSkipped).toBe(1);
  });

  it("backfills unallocated gmail_alert rows in expenses and income without touching manual unlinked rows", async () => {
    const updatedExpenseIds: string[] = [];
    const updatedIncomeIds: string[] = [];

    const makeTableMock = (rows: Array<Record<string, unknown>>, tracker: string[]) => ({
      select: vi.fn(() => ({
        eq: vi.fn(() => ({
          is: vi.fn(() => ({
            limit: vi.fn().mockResolvedValue({ data: rows, error: null }),
          })),
        })),
      })),
      update: vi.fn(() => ({
        eq: vi.fn((col: string, val: string) => {
          if (col === "id") tracker.push(val);
          return {
            eq: vi.fn(() => ({
              is: vi.fn().mockResolvedValue({ error: null }),
            })),
          };
        }),
      })),
    });

    vi.mocked(supabaseAdmin.from).mockImplementation((table: string) => {
      if (table === "expenses") {
        return makeTableMock(
          [
            {
              id: "exp-alert-1",
              title: "Sri Sakthi Amma Health",
              notes: "Gmail alert import: POS/634513793001/M S SRI SAKTHI AMMA HEA",
              tags: ["gmail_alert", "debit_card"],
              account_id: null,
            },
            {
              id: "exp-manual-unlinked",
              title: "Street snacks",
              notes: "Paid friend",
              tags: [],
              account_id: null,
            },
          ],
          updatedExpenseIds
        ) as never;
      }
      if (table === "income") {
        return makeTableMock(
          [
            {
              id: "inc-alert-1",
              title: "Deposit of Cash at S5NL014619622 CDM",
              notes: "Gmail alert import: CDM Cash Deposit at S5NL014619622",
              tags: ["gmail_alert"],
              account_id: null,
            },
          ],
          updatedIncomeIds
        ) as never;
      }
      return {} as never;
    });

    const result = await backfillUnallocatedGmailAlerts({
      userId,
      accounts: [
        {
          id: "acc-sbi-1",
          name: "SBI Savings Account",
          type: "Savings Account",
          classification: "asset",
        },
      ],
    });

    expect(result).toEqual({ linkedExpenses: 1, linkedIncome: 1 });
    expect(updatedExpenseIds).toEqual(["exp-alert-1"]);
    expect(updatedIncomeIds).toEqual(["inc-alert-1"]);
  });
});
