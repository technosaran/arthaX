import { describe, expect, it, vi } from "vitest";
import { syncCanonicalRowsToLedger } from "@/utils/canonicalLedgerSync";

function createMockSupabase({
  existingCanonicalByHash = [] as Array<{ id: string; dedup_hash: string }>,
  existingExpenseCanonicalIds = [] as string[],
  existingIncomeCanonicalIds = [] as string[],
} = {}) {
  const insertedExpenses: Array<Record<string, unknown>> = [];
  const insertedIncome: Array<Record<string, unknown>> = [];

  const from = vi.fn((table: string) => {
    const state: { inValues: string[] } = { inValues: [] };

    const builder: Record<string, unknown> = {
      select: vi.fn(() => builder),
      eq: vi.fn(() => builder),
      in: vi.fn((_col: string, vals: string[]) => {
        state.inValues = vals;
        if (table === "canonical_transactions") {
          return Promise.resolve({
            data: existingCanonicalByHash.filter((r) => vals.includes(r.dedup_hash)),
            error: null,
          });
        }
        if (table === "expenses") {
          return Promise.resolve({
            data: existingExpenseCanonicalIds
              .filter((id) => vals.includes(id))
              .map((id) => ({ canonical_transaction_id: id })),
            error: null,
          });
        }
        if (table === "income") {
          return Promise.resolve({
            data: existingIncomeCanonicalIds
              .filter((id) => vals.includes(id))
              .map((id) => ({ canonical_transaction_id: id })),
            error: null,
          });
        }
        return Promise.resolve({ data: [], error: null });
      }),
      insert: vi.fn(async (rows: Array<Record<string, unknown>> | Record<string, unknown>) => {
        const list = Array.isArray(rows) ? rows : [rows];
        if (table === "expenses") insertedExpenses.push(...list);
        if (table === "income") insertedIncome.push(...list);
        return { error: null };
      }),
    };

    return builder;
  });

  return {
    supabaseAdmin: { from } as unknown as Parameters<typeof syncCanonicalRowsToLedger>[0]["supabaseAdmin"],
    insertedExpenses,
    insertedIncome,
  };
}

describe("syncCanonicalRowsToLedger", () => {
  it("inserts missing Indian Bank expenses & income without ON CONFLICT 42P10", async () => {
    const { supabaseAdmin, insertedExpenses, insertedIncome } = createMockSupabase();

    const result = await syncCanonicalRowsToLedger({
      supabaseAdmin,
      userId: "user-1",
      accountId: "indian-bank-1",
      dedupToCanonicalIdMap: new Map([
        ["hash-debit", "ct-debit-1"],
        ["hash-credit", "ct-credit-1"],
        ["hash-transfer", "ct-transfer-1"],
      ]),
      canonicalRows: [
        {
          amount: 8000,
          category: "Person-to-Person",
          transaction_date: "2026-11-26",
          direction: "DEBIT",
          original_narration: "UPI DR",
          normalized_narration: "UPI DR",
          merchant_name: "R Saran",
          is_transfer: false,
          dedup_hash: "hash-debit",
        },
        {
          amount: 8000,
          category: "Other Inflow",
          transaction_date: "2026-11-26",
          direction: "CREDIT",
          original_narration: "NEFT CR",
          normalized_narration: "NEFT CR",
          counterparty_name: "Settu",
          is_transfer: false,
          dedup_hash: "hash-credit",
        },
        {
          amount: 5000,
          category: "Transfer",
          transaction_date: "2026-11-26",
          direction: "DEBIT",
          original_narration: "SELF TFR",
          normalized_narration: "SELF TFR",
          is_transfer: true,
          dedup_hash: "hash-transfer",
        },
      ],
    });

    expect(result.errors).toEqual([]);
    expect(result.insertedExpenses).toBe(1);
    expect(result.insertedIncome).toBe(1);
    expect(insertedExpenses).toHaveLength(1);
    expect(insertedExpenses[0].canonical_transaction_id).toBe("ct-debit-1");
    expect(insertedExpenses[0].account_id).toBe("indian-bank-1");
    expect(insertedIncome).toHaveLength(1);
    expect(insertedIncome[0].canonical_transaction_id).toBe("ct-credit-1");
    expect(insertedIncome[0].account_id).toBe("indian-bank-1");
  });

  it("recovers already-imported canonical rows missing from income/expenses and skips duplicates", async () => {
    const { supabaseAdmin, insertedExpenses, insertedIncome } = createMockSupabase({
      existingCanonicalByHash: [
        { id: "ct-old-debit", dedup_hash: "hash-old-debit" },
        { id: "ct-old-credit", dedup_hash: "hash-old-credit" },
        { id: "ct-already-synced", dedup_hash: "hash-already-synced" },
      ],
      existingExpenseCanonicalIds: ["ct-already-synced"],
    });

    const result = await syncCanonicalRowsToLedger({
      supabaseAdmin,
      userId: "user-1",
      accountId: "indian-bank-1",
      dedupToCanonicalIdMap: new Map(), // simulates re-scan where canonical_transactions already existed
      canonicalRows: [
        {
          amount: 100,
          category: "Food & Dining",
          transaction_date: "2026-11-20",
          direction: "DEBIT",
          normalized_narration: "Tea",
          is_transfer: false,
          dedup_hash: "hash-old-debit",
        },
        {
          amount: 250,
          category: "Food & Dining",
          transaction_date: "2026-11-21",
          direction: "DEBIT",
          normalized_narration: "Already synced",
          is_transfer: false,
          dedup_hash: "hash-already-synced",
        },
        {
          amount: 50000,
          category: "Salary",
          transaction_date: "2026-11-01",
          direction: "CREDIT",
          normalized_narration: "Salary",
          is_transfer: false,
          dedup_hash: "hash-old-credit",
        },
      ],
    });

    expect(result.errors).toEqual([]);
    expect(result.insertedExpenses).toBe(1);
    expect(result.insertedIncome).toBe(1);
    expect(insertedExpenses.map((r) => r.canonical_transaction_id)).toEqual(["ct-old-debit"]);
    expect(insertedIncome[0].category).toBe("Salary");
  });

  it("tags auto-detected family member debits with family support metadata", async () => {
    const { supabaseAdmin, insertedExpenses } = createMockSupabase();

    const result = await syncCanonicalRowsToLedger({
      supabaseAdmin,
      userId: "user-1",
      accountId: "hdfc-1",
      dedupToCanonicalIdMap: new Map([["hash-fam", "ct-fam-1"]]),
      canonicalRows: [
        {
          amount: 5000,
          category: "Family & Child Care",
          transaction_date: "2026-11-28",
          direction: "DEBIT",
          original_narration: "UPI/P2P/631982736999/SUNITA/sunita.sharma@okaxis/MONTHLY",
          normalized_narration: "UPI/P2P/631982736999/SUNITA/sunita.sharma@okaxis/MONTHLY",
          counterparty_name: "Mom",
          counterparty_type: "FAMILY_MEMBER",
          matched_family_member_name: "Mom",
          merchant_name: "Money sent to Mom",
          tags: ["statement_import", "verified", "family", "family_support"],
          is_transfer: false,
          dedup_hash: "hash-fam",
        },
      ],
    });

    expect(result.errors).toEqual([]);
    expect(result.insertedExpenses).toBe(1);
    expect(insertedExpenses[0].title).toBe("Money sent to Mom");
    expect(insertedExpenses[0].category).toBe("Family & Child Care");
    expect(insertedExpenses[0].tags).toEqual(
      expect.arrayContaining(["statement_import", "verified", "family", "family_support"])
    );
  });

  it("removes earlier gmail_alert unlinked expenses when matching statement debit arrives", async () => {
    const deletedBatches: string[][] = [];
    const { deduplicateUnlinkedExpensesAfterStatementImport } = await import("@/utils/canonicalLedgerSync");

    const mockSupabase = {
      from: vi.fn(() => {
        const b: Record<string, unknown> = {
          select: vi.fn(() => b),
          eq: vi.fn(() => b),
          gte: vi.fn(() => b),
          lte: vi.fn(() => b),
          is: vi.fn(async () => ({
            data: [
              {
                id: "exp-alert-1",
                amount: 8324,
                expense_date: "2026-12-11",
                account_id: "acc-sbi-1",
                notes: "Gmail alert import: POS/634513793001/M S SRI SAKTHI AMMA HEA/VELLORE",
                tags: ["gmail_alert", "debit_card"],
              },
            ],
            error: null,
          })),
          delete: vi.fn(() => ({
            eq: vi.fn(() => ({
              is: vi.fn(() => ({
                in: vi.fn(async (_col: string, ids: string[]) => {
                  deletedBatches.push(ids);
                  return { error: null };
                }),
              })),
            })),
          })),
        };
        return b;
      }),
    } as unknown as Parameters<typeof deduplicateUnlinkedExpensesAfterStatementImport>[0]["supabaseAdmin"];

    const removed = await deduplicateUnlinkedExpensesAfterStatementImport({
      supabaseAdmin: mockSupabase,
      userId: "user-1",
      accountId: "acc-sbi-1",
      transactions: [
        {
          amount: 8324,
          direction: "DEBIT",
          transaction_date: "2026-12-11",
          transaction_reference: "",
          is_transfer: false,
        },
      ],
    });

    expect(removed).toBe(1);
    expect(deletedBatches).toEqual([["exp-alert-1"]]);
  });
});
