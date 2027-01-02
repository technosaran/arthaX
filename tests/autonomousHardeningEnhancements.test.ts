import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

describe("Autonomous Hardening & Product Enhancements", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it("gates Forex writes safely across test, preview, and production environments", async () => {
    const { getForexWriteGateStatus } = await import("@/lib/backend/forexWriteGate");

    delete process.env.VERCEL_ENV;
    delete process.env.FOREX_WRITES_ENABLED;
    expect(getForexWriteGateStatus().enabled).toBe(true);

    process.env.FOREX_WRITES_ENABLED = "false";
    expect(getForexWriteGateStatus()).toMatchObject({
      enabled: false,
      code: "FOREX_WRITES_DISABLED",
    });

    delete process.env.FOREX_WRITES_ENABLED;
    process.env.VERCEL_ENV = "production";
    expect(getForexWriteGateStatus()).toMatchObject({
      enabled: false,
      code: "FOREX_WRITES_DISABLED",
    });

    process.env.FOREX_WRITES_ENABLED = "true";
    expect(getForexWriteGateStatus().enabled).toBe(true);
  });

  it("generates bounded deduplicated alerts for failed/discrepant imports and high/critical reconciliation issues", async () => {
    const upsertedRows: Array<Record<string, unknown>> = [];

    const makeChain = (rows: unknown[]) => {
      const chain: Record<string, unknown> = {
        select: vi.fn(() => chain),
        eq: vi.fn(() => chain),
        in: vi.fn(() => chain),
        order: vi.fn(() => chain),
        limit: vi.fn(async () => ({ data: rows, error: null })),
        maybeSingle: vi.fn(async () => ({ data: null, error: null })),
        then: (resolve: (val: { data: unknown[]; error: null }) => void) =>
          Promise.resolve({ data: rows, error: null }).then(resolve),
      };
      return chain;
    };

    vi.doMock("@/utils/supabase/admin", () => ({
      supabaseAdmin: {
        from: vi.fn((table: string) => {
          if (table === "notification_preferences") return makeChain([]);
          if (table === "investment_statements") {
            return makeChain([
              {
                id: "inv-1",
                file_name: "cams_cas.pdf",
                source_type: "CAMS_CAS",
                import_status: "QUARANTINED",
              },
            ]);
          }
          if (table === "reconciliation_issues") {
            return makeChain([
              {
                id: "iss-1",
                title: "INFY ledger qty differs from holdings",
                severity: "HIGH",
                source_module: "stocks",
              },
            ]);
          }
          if (table === "in_app_notifications") {
            return {
              upsert: vi.fn(async (rows: Array<Record<string, unknown>>) => {
                upsertedRows.push(...rows);
                return { error: null };
              }),
            };
          }
          return makeChain([]);
        }),
      },
    }));

    const { syncInAppNotificationsForUser } = await import("@/lib/backend/inAppNotifications");
    const result = await syncInAppNotificationsForUser("user-notif-test");

    expect(result.generated).toBe(2);
    expect(upsertedRows.map((r) => r.dedup_key)).toEqual([
      "inv_stmt_alert:inv-1:QUARANTINED",
      "recon_issue_alert:iss-1",
    ]);
    expect(upsertedRows[0].action_tab).toBe("investments");
    expect(upsertedRows[1].action_tab).toBe("reconciliation");
  });
});
