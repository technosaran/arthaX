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

  it("persists Python statement validator reconciliation figures and strips binary PDF bytes", async () => {
    const { buildStatementRawMetadata } = await import("@/lib/backend/statementRawMetadata");

    const meta = buildStatementRawMetadata({
      parserRawMetadata: {
        parser_bank: "HDFC",
        original_bytes_b64: "JVBERi0xLjQK...",
      },
      validation: {
        calculated_closing_balance: 14250.5,
        discrepancy_amount: 125.0,
        reported_total_credits: 5000,
        reported_total_debits: 1200,
        errors: ["Mathematical discrepancy detected"],
        warnings: ["OCR low confidence on 1 row"],
      },
      reconciliationTier: "DISCREPANCY",
      emailMetadata: { gmail_message_id: "msg-123" },
    });

    expect(meta.gmail_message_id).toBe("msg-123");
    expect((meta.parser_raw_metadata as Record<string, unknown>).original_bytes_b64).toBeUndefined();
    expect(meta.calculated_closing_balance).toBe(14250.5);
    expect(meta.discrepancy_amount).toBe(125);
    expect(meta.reported_total_credits).toBe(5000);
    expect(meta.reported_total_debits).toBe(1200);
    expect(meta.reconciliation_tier).toBe("DISCREPANCY");
    expect(meta.validation_errors).toEqual(["Mathematical discrepancy detected"]);
    expect(meta.validation_warnings).toEqual(["OCR low confidence on 1 row"]);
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
          if (table === "bank_statements") {
            return makeChain([
              {
                id: "stmt-1",
                bank_name: "HDFC",
                file_name: "hdfc_dec.pdf",
                reconciliation_status: "DISCREPANCY",
                reconciliation_error: "Closing balance mismatch of Rs 125.00",
              },
            ]);
          }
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

    expect(result.generated).toBe(3);
    expect(upsertedRows.map((r) => r.dedup_key)).toEqual([
      "bank_stmt_alert:stmt-1:DISCREPANCY",
      "inv_stmt_alert:inv-1:QUARANTINED",
      "recon_issue_alert:iss-1",
    ]);
    expect(upsertedRows[0].action_tab).toBe("accounts");
    expect(upsertedRows[1].action_tab).toBe("investments");
    expect(upsertedRows[2].action_tab).toBe("reconciliation");
  });
});
