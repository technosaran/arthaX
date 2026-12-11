import { describe, it, expect, vi, afterEach } from "vitest";
import {
  isNeedsReviewExpense,
  isNeedsReviewTransaction,
  extractUpiVpaFromText,
  extractRuleSuggestionFromExpense,
  extractRuleSuggestionFromTransaction,
  detectRecurringReviewCandidates,
} from "../src/utils/expenseClassifierHelpers";
import {
  isAmbiguousTransaction,
  enrichAmbiguousTransactions,
  type EnrichableTransaction,
} from "../src/utils/statementEnricher";
import { parseExpenseMessage } from "../src/utils/expenseParser";
import { syncCanonicalRowsToLedger } from "../src/utils/canonicalLedgerSync";

describe("expenseClassifierHelpers", () => {
  it("flags Other Expense, Person-to-Person, and Other & Contingency as needing review", () => {
    expect(isNeedsReviewExpense({ category: "Other Expense" })).toBe(true);
    expect(isNeedsReviewExpense({ category: "Person-to-Person" })).toBe(true);
    expect(isNeedsReviewExpense({ category: "Other & Contingency" })).toBe(true);
    expect(isNeedsReviewExpense({ category: "Housing & Rent" })).toBe(false);
    expect(isNeedsReviewExpense({ category: "Food & Dining" })).toBe(false);
  });

  it("extracts UPI VPA handles while ignoring normal email addresses", () => {
    expect(
      extractUpiVpaFromText("Statement import: UPI/P2P/123456789012/Suresh/suresh.landlord@okicici/Rent")
    ).toBe("suresh.landlord@okicici");
    expect(extractUpiVpaFromText("receipt sent to user@gmail.com")).toBeNull();
  });

  it("prefers UPI_VPA rule suggestion over narration substring when VPA is present", () => {
    const sug = extractRuleSuggestionFromExpense({
      title: "Suresh Sharma",
      notes: "Statement import: UPI/P2P/631982736122/SURESH SHARMA/suresh@okicici/UPI",
    });
    expect(sug).toEqual({
      matchField: "UPI_VPA",
      matchPattern: "suresh@okicici",
      displayLabel: "Suresh Sharma",
    });
  });

  it("falls back to NARATION_CONTAINS when no VPA is present and title is meaningful", () => {
    const sug = extractRuleSuggestionFromExpense({
      title: "Sri Balaji Traders",
      notes: "Statement import: POS DEBIT SRI BALAJI TRADERS",
    });
    expect(sug).toEqual({
      matchField: "NARATION_CONTAINS",
      matchPattern: "Sri Balaji Traders",
      displayLabel: "Sri Balaji Traders",
    });
  });

  it("detects recurring monthly P2P rent candidates across multiple months", () => {
    const candidates = detectRecurringReviewCandidates([
      {
        id: "e1",
        title: "Suresh Sharma",
        amount: 18000,
        category: "Person-to-Person",
        expense_date: "2026-10-03",
        notes: "Statement import: UPI/P2P/111111111111/SURESH SHARMA/suresh@okicici/UPI",
      },
      {
        id: "e2",
        title: "Suresh Sharma",
        amount: 18000,
        category: "Person-to-Person",
        expense_date: "2026-11-04",
        notes: "Statement import: UPI/P2P/222222222222/SURESH SHARMA/suresh@okicici/UPI",
      },
      {
        id: "e3",
        title: "Swiggy",
        amount: 350,
        category: "Food & Dining",
        expense_date: "2026-11-05",
      },
    ]);

    expect(candidates).toHaveLength(1);
    expect(candidates[0].matchField).toBe("UPI_VPA");
    expect(candidates[0].matchPattern).toBe("suresh@okicici");
    expect(candidates[0].suggestedCategory).toBe("Housing & Rent");
    expect(candidates[0].monthsCount).toBe(2);
    expect(candidates[0].typicalAmount).toBe(18000);
  });
});

describe("statementEnricher", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("only treats un-overridden ambiguous non-family debits as enrichable", () => {
    expect(
      isAmbiguousTransaction({
        direction: "DEBIT",
        category: "Other Expense",
        classification_confidence: 0.6,
      })
    ).toBe(true);

    expect(
      isAmbiguousTransaction({
        direction: "DEBIT",
        category: "Other Expense",
        classification_reason: "USER_RULE:MYSHOP",
        classification_confidence: 0.99,
      })
    ).toBe(false);

    expect(
      isAmbiguousTransaction({
        direction: "DEBIT",
        category: "Family & Child Care",
        counterparty_type: "FAMILY_MEMBER",
        classification_confidence: 0.9,
      })
    ).toBe(false);
  });

  it("enriches ambiguous shop narrations with Gemini while keeping plain P2P people unguessed", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    items: [
                      {
                        id: 0,
                        category: "Health & Medical",
                        merchant_name: "Sri Lakshmi Pharmacy",
                        confidence: 0.91,
                      },
                      {
                        id: 1,
                        category: "Person-to-Person",
                        merchant_name: null,
                        confidence: 0.6,
                      },
                    ],
                  }),
                },
              ],
            },
          },
        ],
      }),
    } as Response);

    const input: EnrichableTransaction[] = [
      {
        direction: "DEBIT",
        amount: 420,
        original_narration: "UPI/P2M/123456789012/SRI LAKSHMI PHARMA/q9988@ybl/UPI",
        normalized_narration: "UPI/P2M/123456789012/SRI LAKSHMI PHARMA/q9988@ybl/UPI",
        counterparty_name: "SRI LAKSHMI PHARMA",
        counterparty_identifier: "q9988@ybl",
        counterparty_type: "UNKNOWN",
        category: "Other Expense",
        classification_confidence: 0.75,
      },
      {
        direction: "DEBIT",
        amount: 15000,
        original_narration: "UPI/P2P/999999999999/SURESH SHARMA/suresh@okicici/UPI",
        normalized_narration: "UPI/P2P/999999999999/SURESH SHARMA/suresh@okicici/UPI",
        counterparty_name: "SURESH SHARMA",
        counterparty_identifier: "suresh@okicici",
        counterparty_type: "INDIVIDUAL",
        category: "Person-to-Person",
        classification_confidence: 0.75,
      },
    ];
    const result = await enrichAmbiguousTransactions(input, { apiKey: "test-gemini-key" });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(result[0].category).toBe("Health & Medical");
    expect(result[0].merchant_name).toBe("Sri Lakshmi Pharmacy");
    expect(result[0].classification_reason).toBe("AI_ENRICHMENT:GEMINI");
    expect(result[0].counterparty_type).toBe("MERCHANT");

    // Plain P2P person must stay Person-to-Person
    expect(result[1].category).toBe("Person-to-Person");
    expect(result[1].counterparty_type).toBe("INDIVIDUAL");
  });

  it("enriches gateway-prefixed Indian local businesses deterministically without requiring Gemini API key", async () => {
    const input: EnrichableTransaction[] = [
      {
        direction: "DEBIT",
        amount: 640,
        original_narration: "UPI/P2M/123456789012/RAZORPAY*SRI BALAJI MEDICALS/rzp@icici/UPI",
        normalized_narration: "UPI/P2M/123456789012/RAZORPAY*SRI BALAJI MEDICALS/rzp@icici/UPI",
        counterparty_name: "RAZORPAY*SRI BALAJI MEDICALS",
        counterparty_identifier: "rzp@icici",
        counterparty_type: "UNKNOWN",
        category: "Payment Gateway",
        classification_confidence: 0.7,
      },
      {
        direction: "DEBIT",
        amount: 2000,
        original_narration: "UPI/P2P/999999999998/RAMESH KUMAR/ramesh@okicici/UPI",
        normalized_narration: "UPI/P2P/999999999998/RAMESH KUMAR/ramesh@okicici/UPI",
        counterparty_name: "RAMESH KUMAR",
        counterparty_identifier: "ramesh@okicici",
        counterparty_type: "INDIVIDUAL",
        category: "Person-to-Person",
        classification_confidence: 0.75,
      },
    ];

    const result = await enrichAmbiguousTransactions(input, { apiKey: "" });
    expect(result[0].category).toBe("Health & Medical");
    expect(result[0].merchant_name).toBe("Sri Balaji Medicals");
    expect(result[0].classification_reason).toBe("DETERMINISTIC_LOCAL_ENRICHMENT");
    expect(result[1].category).toBe("Person-to-Person");
  });
});

describe("parser and sync bug fixes", () => {
  it("preserves payee name when account phrase follows preposition in parseExpenseMessage", () => {
    const parsed = parseExpenseMessage("Paid 500 to Ramesh via HDFC bank", [
      { id: "acc-1", name: "HDFC Savings", type: "Savings", balance: 10000 },
    ]);
    expect(parsed.amount).toBe(500);
    expect(parsed.title.toLowerCase()).toContain("ramesh");
    expect(parsed.accountQuery).toBe("HDFC Savings");
  });

  it("normalizes legacy Python category names and uses counterparty_name fallback in syncCanonicalRowsToLedger", async () => {
    const insertedExpenses: Array<Record<string, unknown>> = [];
    const mockSupabase = {
      from: vi.fn((table: string) => {
        const b: Record<string, unknown> = {
          select: vi.fn(() => b),
          eq: vi.fn(() => b),
          in: vi.fn(async () => ({ data: [], error: null })),
          insert: vi.fn(async (rows: Array<Record<string, unknown>>) => {
            if (table === "expenses") insertedExpenses.push(...rows);
            return { error: null };
          }),
        };
        return b;
      }),
    } as unknown as Parameters<typeof syncCanonicalRowsToLedger>[0]["supabaseAdmin"];

    await syncCanonicalRowsToLedger({
      supabaseAdmin: mockSupabase,
      userId: "u-1",
      accountId: "acc-1",
      dedupToCanonicalIdMap: new Map([["h1", "ct-1"]]),
      canonicalRows: [
        {
          amount: 320,
          category: "Groceries",
          transaction_date: "2026-12-01",
          direction: "DEBIT",
          normalized_narration: "UPI/P2M/123456789012/BALAJI STORE/q1@ybl",
          counterparty_name: "Balaji Store",
          is_transfer: false,
          dedup_hash: "h1",
        },
      ],
    });

    expect(insertedExpenses).toHaveLength(1);
    expect(insertedExpenses[0].category).toBe("Groceries & Essentials");
    expect(insertedExpenses[0].title).toBe("Balaji Store");
  });

  it("extracts matchable raw narration rule pattern for statement-imported income inflows", () => {
    expect(isNeedsReviewTransaction({ category: "Other Inflow" })).toBe(true);

    const sug = extractRuleSuggestionFromTransaction({
      title: "Via Navi , Cr",
      notes: "Bank statement import: SBIN0011942/ALBERT/NAVI",
    });
    expect(sug).toEqual({
      matchField: "NARATION_CONTAINS",
      matchPattern: "Navi",
      displayLabel: "Navi",
    });

    const fallbackSug = extractRuleSuggestionFromTransaction({
      title: "Dividend Payout",
      notes: "Bank statement import: SBIN0011942/ALBERT/NAVI",
    });
    expect(fallbackSug).toEqual({
      matchField: "NARATION_CONTAINS",
      matchPattern: "NAVI",
      displayLabel: "Dividend Payout",
    });
  });
});
