import { describe, expect, it, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/utils/supabase/admin", () => ({
  supabaseAdmin: {
    from: vi.fn(() => ({
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
    })),
    rpc: vi.fn().mockResolvedValue({ data: { success: true }, error: null }),
  },
}));

vi.mock("@/utils/auth", () => ({
  getAuthenticatedUser: vi.fn().mockResolvedValue({
    user: { id: "11111111-1111-4111-8111-111111111111", email: "user@example.com" },
    userId: "11111111-1111-4111-8111-111111111111",
    error: null,
  }),
}));

vi.mock("@/utils/rateLimit", () => ({
  rateLimit: vi.fn().mockResolvedValue({ success: true, limit: 60, remaining: 59, reset: 9999999999, backend: "memory" }),
  checkAndSetIdempotency: vi.fn().mockResolvedValue({ isDuplicate: false, locked: true }),
  releaseIdempotency: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/backend/requestSecurity", () => ({
  verifyMutationCsrfOrigin: vi.fn().mockReturnValue(null),
  validateMutationContentType: vi.fn().mockReturnValue({ ok: true }),
}));

describe("2027-01-01 Launch Cutoff Guard (Opt-In Only, Unrestricted by Default)", () => {
  afterEach(() => {
    delete process.env.ENFORCE_LAUNCH_CUTOFF;
  });

  it("allows unrestricted pre-2027 dates and lookbackDays=0 full history scan by default", async () => {
    delete process.env.ENFORCE_LAUNCH_CUTOFF;
    const {
      isLaunchCutoffActive,
      isBeforeLaunchCutoff,
      clampDateStringToLaunchCutoff,
    } = await import("@/utils/launchCutoff");
    const { computeGmailSyncDates } = await import("@/utils/gmail/checkpoint");

    expect(isLaunchCutoffActive()).toBe(false);
    expect(isBeforeLaunchCutoff("2025-05-10")).toBe(false);
    expect(clampDateStringToLaunchCutoff("2025-05-10")).toBe("2025-05-10");

    const allTime = computeGmailSyncDates({ id: "int-1" }, { lookbackDays: 0 });
    expect(allTime.afterDateStr).toBeUndefined();
    expect(allTime.casAfterDateStr).toBeUndefined();

    const oneYear = computeGmailSyncDates({ id: "int-1" }, { lookbackDays: 365 });
    expect(oneYear.afterDateStr).toBeDefined();
    expect(oneYear.afterDateStr! < "2027/01/01").toBe(true);
  });

  it("clamps dates, strings, and filters pre-2027 rows when ENFORCE_LAUNCH_CUTOFF=1", async () => {
    process.env.ENFORCE_LAUNCH_CUTOFF = "1";
    const {
      LAUNCH_CUTOFF_DATE,
      LAUNCH_CUTOFF_GMAIL_DATE,
      clampDateStringToLaunchCutoff,
      clampDateToLaunchCutoff,
      filterRowsFromLaunchCutoff,
      isBeforeLaunchCutoff,
    } = await import("@/utils/launchCutoff");

    expect(isBeforeLaunchCutoff("2026-12-31")).toBe(true);
    expect(isBeforeLaunchCutoff("2027-01-01")).toBe(false);
    expect(isBeforeLaunchCutoff("2027-02-15")).toBe(false);

    // IST boundary: 2026-12-31T18:30:00Z == 2027-01-01 00:00:00 IST
    expect(isBeforeLaunchCutoff("2026-12-31T18:29:59Z")).toBe(true);
    expect(isBeforeLaunchCutoff("2026-12-31T18:30:00Z")).toBe(false);

    expect(clampDateStringToLaunchCutoff("2026-01-15")).toBe(LAUNCH_CUTOFF_DATE);
    expect(clampDateStringToLaunchCutoff("2026/12/20")).toBe(LAUNCH_CUTOFF_GMAIL_DATE);
    expect(clampDateStringToLaunchCutoff("2027/01/05")).toBe("2027/01/05");

    const clamped = clampDateToLaunchCutoff(new Date("2026-06-01T00:00:00Z"));
    expect(clamped.toISOString()).toBe(new Date("2027-01-01T00:00:00+05:30").toISOString());

    const { kept, skippedCount } = filterRowsFromLaunchCutoff(
      [
        { transaction_date: "2026-12-30", amount: 100 },
        { transaction_date: "2027-01-01", amount: 200 },
        { transaction_date: "2027-03-10", amount: 300 },
      ],
      (r) => r.transaction_date
    );
    expect(skippedCount).toBe(1);
    expect(kept).toEqual([
      { transaction_date: "2027-01-01", amount: 200 },
      { transaction_date: "2027-03-10", amount: 300 },
    ]);
  });

  it("blocks pre-2027 manual transactions and transfers when ENFORCE_LAUNCH_CUTOFF=1", async () => {
    process.env.ENFORCE_LAUNCH_CUTOFF = "1";
    const { POST: postTx } = await import("@/app/api/v1/transactions/route");
    const { POST: postTransfer } = await import("@/app/api/v1/transfers/route");

    const txRes = await postTx(
      new NextRequest("http://localhost:3000/api/v1/transactions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: "expense",
          title: "Old 2026 Coffee",
          amount: 150,
          category: "Food & Dining",
          date: "2026-12-31",
        }),
      })
    );
    expect(txRes.status).toBe(400);
    const txJson = await txRes.json();
    expect(txJson.error?.message || txJson.error).toContain("January 1, 2027");

    const trRes = await postTransfer(
      new NextRequest("http://localhost:3000/api/v1/transfers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          from_account_id: "11111111-1111-4111-8111-111111111111",
          to_account_id: "22222222-2222-4222-8222-222222222222",
          amount: 500,
          transfer_date: "2026-12-20",
        }),
      })
    );
    expect(trRes.status).toBe(400);
  });

  it("blocks pre-2027 investment statements and filters pre-2027 CAS transactions when ENFORCE_LAUNCH_CUTOFF=1", async () => {
    process.env.ENFORCE_LAUNCH_CUTOFF = "1";
    const { enrichAndIngestInvestmentStatement } = await import("@/utils/investmentIngestor");

    const blockedRes = await enrichAndIngestInvestmentStatement("11111111-1111-4111-8111-111111111111", {
      source_type: "CAMS_CAS",
      file_name: "cas_2026.pdf",
      file_hash: "hash-2026",
      statement_date: "2026-12-31",
      period_end: "2026-12-31",
      holdings: [],
      transactions: [{ transaction_date: "2026-12-15", amount: 5000 }],
    });
    expect(blockedRes.success).toBe(false);
    expect(blockedRes.blocked).toBe(true);
    expect(blockedRes.status).toBe("PRE_LAUNCH_BLOCKED");
  });
});
