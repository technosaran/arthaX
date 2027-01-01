import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import { NextRequest } from "next/server";

const rootDir = path.resolve(__dirname, "..");

function readRel(relPath: string): string {
  return fs.readFileSync(path.join(rootDir, relPath), "utf8");
}

describe("Production Audit Fixes Regression Suite", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("saveToCache stays local-only by default and skips remote POST /api/cache when syncRemote payloads exceed 240 KB", async () => {
    const storageMap = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (k: string) => storageMap.get(k) ?? null,
        setItem: (k: string, v: string) => {
          storageMap.set(k, v);
        },
        removeItem: (k: string) => {
          storageMap.delete(k);
        },
        clear: () => {
          storageMap.clear();
        },
        get length() {
          return storageMap.size;
        },
        key: (i: number) => Array.from(storageMap.keys())[i] ?? null,
      },
      dispatchEvent: () => true,
    });

    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ success: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const { saveToCache, getFromLocalCache, clearLocalFinancialCache } = await import("../src/utils/cacheClient");
    clearLocalFinancialCache();

    // Default behavior: local-only, zero /api/cache writes even for small payloads
    await saveToCache("arthax:cache:u1:accounts", [{ id: "acc_1", balance: 1000 }], 3600);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getFromLocalCache("arthax:cache:u1:accounts")).toHaveLength(1);

    // Large payload (> 256 KB server limit) with opt-in syncRemote skips POST /api/cache
    const largeItems = Array.from({ length: 2500 }, (_, i) => ({
      id: `tx_${i}`,
      title: `Transaction description number ${i} with extra padding text for realistic size`,
      amount: 100 + i,
    }));
    await saveToCache("arthax:cache:u1:ledger", largeItems, 3600, { syncRemote: true });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getFromLocalCache("arthax:cache:u1:ledger")).toHaveLength(2500);

    // Small payload (< 240 KB) with explicit opt-in syncRemote posts to /api/cache
    await saveToCache("arthax:cache:u1:accounts", [{ id: "acc_1", balance: 1000 }], 3600, { syncRemote: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("/api/cache", expect.objectContaining({ method: "POST" }));

    clearLocalFinancialCache();
  });

  it("GET /api/v1/crypto/icon returns HTTP 200 SVG monogram fallback when upstream CDNs 404", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("Not Found", { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);

    const { GET } = await import("../src/app/api/v1/crypto/icon/route");
    const req = new NextRequest("http://localhost:3000/api/v1/crypto/icon?symbol=TNSR");
    const res = await GET(req);

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("image/svg+xml");
    const svg = await res.text();
    expect(svg).toContain("<svg");
    expect(svg).toContain("TNS");
  });

  it("keeps Asset Allocation sorting deterministic across DashboardSection and AccountsSection", () => {
    const dashboard = readRel("src/components/DashboardSection.tsx");
    const accounts = readRel("src/components/AccountsSection.tsx");
    expect(dashboard).toContain(".sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))");
    expect(accounts).toContain(".sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))");
  });

  it("reconciles unassigned family expenses into Support Allocation and Family Members banner", () => {
    const family = readRel("src/components/FamilySection.tsx");
    expect(family).toContain("unassignedFamilyExpenses");
    expect(family).toContain('label: "Unassigned / General"');
    expect(family).toContain("membersSum + unassignedSpending");
  });

  it("uses Net Worth-specific telemetry badges in InteractiveLineChart instead of 6M Total /mo", () => {
    const lineChart = readRel("src/components/charts/InteractiveLineChart.tsx");
    expect(lineChart).toContain('const isNetWorth = type === "networth"');
    expect(lineChart).toContain("Latest:");
    expect(lineChart).toContain("Change:");
    expect(lineChart).toContain("!isNetWorth && totalVal > 0");
  });

  it("uses container queries in InteractiveDonutChart and safe overflow guards in KPI cards, Wallet card, Ledger, Goals, MCP, and Gmail sync", () => {
    const donut = readRel("src/components/charts/InteractiveDonutChart.tsx");
    const statCard = readRel("src/components/ui/StatCard.tsx");
    const wallet = readRel("src/components/AppleWalletCard.tsx");
    const ledger = readRel("src/components/LedgerSection.tsx");
    const goals = readRel("src/components/GoalsSection.tsx");
    const mcp = readRel("src/components/McpIntegrationCard.tsx");
    const settings = `${readRel("src/components/SettingsSection.tsx")}\n${readRel("src/components/settings/SettingsGmailCard.tsx")}`;

    expect(donut).toContain("@container");
    expect(donut).toContain("@md:flex-row");
    expect(statCard).toContain("min-w-0 overflow-hidden");
    expect(wallet).toContain("shrink-0");
    expect(wallet).toContain("min-w-0 flex-1");
    expect(ledger).toContain("min-w-[140px] max-w-[180px] xl:max-w-[250px]");
    expect(goals).toContain('className="shrink-0"');
    expect(mcp).toContain("Reveal Token");
    expect(mcp).toContain("Hide Token");
    expect(mcp).toContain("maskedToken");
    expect(settings).toContain("Last checked:");
  });

  it("removes the Recurring UI section, modal, and buttons across Income, Expenses, and Dashboard", () => {
    const income = readRel("src/components/IncomeSection.tsx");
    const expenses = readRel("src/components/ExpensesSection.tsx");
    const dashboard = readRel("src/components/DashboardSection.tsx");

    expect(fs.existsSync(path.join(rootDir, "src/components/RecurringRulesModal.tsx"))).toBe(false);
    expect(income).not.toContain("RecurringRulesModal");
    expect(income).not.toContain("setIsRecurringOpen");
    expect(expenses).not.toContain("RecurringRulesModal");
    expect(expenses).not.toContain("setIsRecurringOpen");
    expect(dashboard).not.toContain("/api/v1/recurring");
    expect(dashboard).not.toContain("Goals &amp; Scheduled");
  });

  it("resolves Indian corporate legal names to consumer brands deterministically without Gemini calls", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const { enrichAmbiguousTransactions, clearEnrichmentCache } = await import("../src/utils/statementEnricher");
    clearEnrichmentCache();

    const result = await enrichAmbiguousTransactions<import("../src/utils/statementEnricher").EnrichableTransaction>(
      [
        {
          direction: "DEBIT",
          amount: 459,
          original_narration: "UPI/P2M/123456789012/BUNDL TECHNOLOGIES PVT LTD/swiggy@icici",
          normalized_narration: "BUNDL TECHNOLOGIES PVT LTD",
          counterparty_name: "BUNDL TECHNOLOGIES PVT LTD",
          category: "Other & Contingency",
          classification_confidence: 0.4,
        },
        {
          direction: "DEBIT",
          amount: 1290,
          original_narration: "POS/634512345678/AVENUE SUPERMARTS LIMITED",
          normalized_narration: "AVENUE SUPERMARTS LIMITED",
          counterparty_name: "AVENUE SUPERMARTS LIMITED",
          category: "Other & Contingency",
          classification_confidence: 0.4,
        },
      ],
      { apiKey: "test-key" }
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result[0].merchant_name).toBe("Swiggy");
    expect(result[0].category).toBe("Food & Dining");
    expect(result[1].merchant_name).toBe("DMart");
    expect(result[1].category).toBe("Groceries & Essentials");
  });

  it("falls back to Gemini Google Search Grounding for unresolved merchant entities while skipping private P2P transfers", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const parsedBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      calls.push({ url: String(url), body: parsedBody });

      // Call 1 (Tier 1 batched JSON): returns empty items so unresolved merchant falls back to Tier 2 Search Grounding
      if (!("tools" in parsedBody)) {
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: JSON.stringify({ items: [] }) }] } }],
          }),
          { status: 200 }
        );
      }

      // Call 2 (Tier 2 Google Search Grounding): resolves unknown business entity
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: '```json\n{"items":[{"id":0,"category":"Books & Courses","merchant_name":"Notion Labs","confidence":0.89}]}\n```',
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 }
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const { enrichAmbiguousTransactions, clearEnrichmentCache } = await import("../src/utils/statementEnricher");
    clearEnrichmentCache();

    const result = await enrichAmbiguousTransactions<import("../src/utils/statementEnricher").EnrichableTransaction>(
      [
        {
          direction: "DEBIT",
          amount: 850,
          original_narration: "UPI/P2M/987654321098/RAZORPAY*ZYNQOR MATRIX PVT LTD",
          normalized_narration: "RAZORPAY*ZYNQOR MATRIX PVT LTD",
          counterparty_name: "RAZORPAY*ZYNQOR MATRIX PVT LTD",
          counterparty_identifier: "zynqor@okbizaxis",
          counterparty_type: "UNKNOWN",
          category: "Other & Contingency",
          classification_confidence: 0.4,
        },
        {
          direction: "DEBIT",
          amount: 500,
          original_narration: "UPI/P2P/987654321099/KARTHIK RAJAN/karthik@okicici",
          normalized_narration: "KARTHIK RAJAN",
          counterparty_name: "KARTHIK RAJAN",
          counterparty_identifier: "karthik@okicici",
          counterparty_type: "UNKNOWN",
          category: "Other & Contingency",
          classification_confidence: 0.4,
        },
      ],
      { apiKey: "test-gemini-key" }
    );

    // Tier 1 called once, Tier 2 Google Search Grounding called once (only for the business entity, not P2P)
    expect(calls).toHaveLength(2);
    expect(calls[1].body.tools).toEqual([{ google_search: {} }]);
    expect(JSON.stringify(calls[1].body)).toContain("ZYNQOR MATRIX");
    expect(JSON.stringify(calls[1].body)).not.toContain("KARTHIK RAJAN");

    expect(result[0].category).toBe("Books & Courses");
    expect(result[0].merchant_name).toBe("Notion Labs");
    expect(result[0].classification_reason).toBe("AI_ENRICHMENT:GEMINI_SEARCH");
    expect(result[1].category).toBe("Other & Contingency");
  });

  it("strips payment gateway prefixes and avoids raw QR VPA codes in formatTransactionDisplay", async () => {
    const { formatTransactionDisplay } = await import("../src/utils/transactionDisplay");

    const rzp = formatTransactionDisplay({
      title: "RAZORPAY*URBANBREW ROASTERY",
      notes: "Bank statement import: UPI/P2M/634512345678/RAZORPAY*URBANBREW ROASTERY/paytmqr281005050101@paytm",
      category: "Food & Dining",
      tags: ["statement_import"],
      direction: "DEBIT",
    });
    expect(rzp.displayTitle).toBe("Urbanbrew Roastery");
    expect(rzp.displayTitle).not.toContain("RAZORPAY");
  });

  it("reclassifies existing income rows even when expenses has zero ambiguous candidates", async () => {
    const { reclassifyUserTransactions } = await import("../src/lib/backend/reclassifyTransactions");
    const updatedIncome: Array<Record<string, unknown>> = [];

    const mockSupabase = {
      from: vi.fn((table: string) => {
        if (table === "expenses") {
          const chain: Record<string, unknown> = {
            select: vi.fn(() => chain),
            eq: vi.fn(() => chain),
            order: vi.fn(() => chain),
            limit: vi.fn(async () => ({ data: [], error: null })),
          };
          return chain;
        }
        if (table === "income") {
          const chain: Record<string, unknown> = {
            select: vi.fn(() => chain),
            eq: vi.fn(() => chain),
            order: vi.fn(() => chain),
            limit: vi.fn(async () => ({
              data: [
                {
                  id: "inc-1",
                  title: "Via Navi , Cr",
                  category: "Other Inflow",
                  notes: "Bank statement import: SBIN0011942/DIVIDEND TCS/navi@ybl/Via Navi , Cr",
                  tags: ["statement_import"],
                  canonical_transaction_id: null,
                },
              ],
              error: null,
            })),
            update: vi.fn((payload: Record<string, unknown>) => ({
              eq: vi.fn(() => ({
                eq: vi.fn(async () => {
                  updatedIncome.push(payload);
                  return { error: null };
                }),
              })),
            })),
          };
          return chain;
        }
        return {};
      }),
    } as unknown as Parameters<typeof reclassifyUserTransactions>[0];

    const summary = await reclassifyUserTransactions(mockSupabase, "user-1");
    expect(summary.updated).toBe(1);
    expect(summary.incomeUpdated).toBe(1);
    expect(updatedIncome).toHaveLength(1);
    expect(updatedIncome[0].title).toBe("Dividend Tcs");
    expect(updatedIncome[0].category).toBe("Dividend");
  });
});
