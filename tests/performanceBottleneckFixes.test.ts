import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

describe("Performance Bottleneck Fixes", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("batches syncUserReconciliationIssues into constant DB roundtrips instead of N+1 per-issue loops", async () => {
    const upsertCalls: unknown[] = [];
    const updateInCalls: unknown[] = [];
    const eventInsertCalls: unknown[] = [];

    const existingRows = [
      { id: "iss-reopen-1", issue_fingerprint: "fp-reopen-1", status: "RESOLVED" },
      { id: "iss-stale-1", issue_fingerprint: "fp-stale-1", status: "OPEN" },
      { id: "iss-stale-2", issue_fingerprint: "fp-stale-2", status: "OPEN" },
    ];

    const fakeStocks = Array.from({ length: 12 }, (_, idx) => ({
      id: `stk-${idx}`,
      symbol: `SYM${idx}`,
      quantity: 10,
      avg_buy_price: 0,
      updated_at: "2026-12-29T00:00:00Z",
    }));

    vi.doMock("@/utils/supabase/admin", () => ({
      supabaseAdmin: {
        from: vi.fn((table: string) => {
          if (table === "reconciliation_issues") {
            return {
              select: vi.fn(() => ({
                eq: vi.fn(async () => ({ data: existingRows, error: null })),
              })),
              upsert: vi.fn((rows: unknown[]) => {
                upsertCalls.push(rows);
                const arr = Array.isArray(rows) ? rows : [rows];
                return {
                  select: vi.fn(async () => ({
                    data: arr.map((r, i) => ({
                      id: `new-iss-${i}`,
                      issue_fingerprint: (r as { issue_fingerprint?: string }).issue_fingerprint,
                    })),
                    error: null,
                  })),
                };
              }),
              update: vi.fn(() => ({
                eq: vi.fn(() => ({
                  in: vi.fn(async (_col: string, ids: string[]) => {
                    updateInCalls.push(ids);
                    return { error: null };
                  }),
                })),
              })),
            };
          }
          if (table === "reconciliation_issue_events") {
            return {
              insert: vi.fn(async (rows: unknown) => {
                eventInsertCalls.push(rows);
                return { error: null };
              }),
            };
          }
          if (table === "stock_holdings") {
            return {
              select: vi.fn(() => ({
                eq: vi.fn(() => ({
                  limit: vi.fn(async () => ({ data: fakeStocks, error: null })),
                })),
              })),
            };
          }
          const emptyChain: Record<string, unknown> = {
            select: vi.fn(() => emptyChain),
            eq: vi.fn(() => emptyChain),
            order: vi.fn(() => emptyChain),
            limit: vi.fn(async () => ({ data: [], error: null })),
          };
          return emptyChain;
        }),
      },
    }));

    const { syncUserReconciliationIssues } = await import("@/lib/backend/reconciliationScanner");
    const res = await syncUserReconciliationIssues("11111111-1111-4111-8111-111111111111");

    expect(res.detectedCount).toBe(12);
    expect(res.autoResolvedCount).toBe(2);
    // Single batched upsert for all 12 new issues instead of 12 sequential upserts
    expect(upsertCalls).toHaveLength(1);
    expect(Array.isArray(upsertCalls[0])).toBe(true);
    expect((upsertCalls[0] as unknown[]).length).toBe(12);
    // Single batched update for the 2 stale OPEN issues
    expect(updateInCalls).toHaveLength(1);
    expect(updateInCalls[0]).toEqual(["iss-stale-1", "iss-stale-2"]);
    // Single batched insert for all 14 audit events (12 DETECTED + 2 RESOLVED)
    expect(eventInsertCalls).toHaveLength(1);
    expect((eventInsertCalls[0] as unknown[]).length).toBe(14);
  });

  it("avoids mount-time write storms and sequential waterfalls in TopNav, WealthIntelligencePanel, and ReconciliationCentreTab", () => {
    const readRepo = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), "utf8");

    const topNav = readRepo("src/components/TopNav.tsx");
    expect(topNav).toContain("loadNotifications(false)");
    expect(topNav).toContain("lastNotifSyncAtRef");

    const intel = readRepo("src/components/WealthIntelligencePanel.tsx");
    expect(intel).toContain("usePassiveIncomeQuery");
    expect(intel).not.toContain('await fetch("/api/v1/wealth/passive-income")');

    const reconTab = readRepo("src/components/intelligence/ReconciliationCentreTab.tsx");
    expect(reconTab).toContain("if (initialIssues) return;");
    expect(reconTab).toContain("loadIssues(false)");
  });
});
