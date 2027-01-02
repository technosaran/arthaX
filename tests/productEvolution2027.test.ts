import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { validateUploadedStatementFile } from "@/lib/backend/uploadValidation";
import { callPythonAfceAsgi } from "./helpers/pythonAfceTestBridge";

describe("ArthaX 2027 Product Evolution & Security Fixes", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("computes Python HealthScoreEngine & WealthForecastEngine outputs canonically", async () => {
    const hsInput = {
      monthly_income: 150000,
      monthly_expense: 85000,
      monthly_emi_obligations: 25000,
      liquid_cash: 550000,
      total_assets: 3000000,
      total_liabilities: 400000,
      hhi_score: 1400,
      asset_sleeves_count: 3,
      monthly_expense_history: [82000, 86000, 85000, 87000],
      credit_limit: 400000,
      credit_used: 40000,
      previous_score: 74.5,
    };
    const cfInput = {
      liquid_cash: 250000,
      expected_monthly_income: 110000,
      recurring_monthly_expenses: 35000,
      monthly_emi_obligations: 25000,
      monthly_sip_obligations: 20000,
      upcoming_bills_30d: 10000,
      predicted_variable_monthly_spend: 18000,
    };
    const wfInput = {
      current_net_worth: 2000000,
      current_investments: 1500000,
      monthly_investment: 30000,
      horizon_years: 10,
      inflation_pct: 6,
      current_age: 30,
      retirement_age: 55,
      expected_monthly_retirement_expense: 70000,
    };
    const simInput = {
      liquid_cash: 400000,
      invested_market_assets: 1200000,
      other_assets: 200000,
      total_liabilities: 600000,
      monthly_income: 125000,
      monthly_expense: 70000,
      monthly_investment: 30000,
      salary_change_pct: 10,
      job_loss_months: 2,
      major_expense: 100000,
      additional_monthly_investment: 5000,
      market_shock_pct: -20,
      loan_principal: 600000,
      loan_interest_rate_pct: 9.0,
      loan_remaining_months: 48,
      loan_prepayment_amount: 150000,
    };

    const [hs, cf, wf, sim] = await Promise.all([
      callPythonAfceAsgi<{ overall_score: number; grade: string; score_delta: number }>("/api/py/calculations/health-score", hsInput),
      callPythonAfceAsgi<{ horizons: Array<unknown> }>("/api/py/calculations/forecast/cashflow", cfInput),
      callPythonAfceAsgi<{ summary: { current_net_worth: number }; retirement_estimate: { years_to_retirement: number } }>("/api/py/calculations/wealth-forecast", wfInput),
      callPythonAfceAsgi<{ baseline: Record<string, number>; simulated: Record<string, number>; delta: Record<string, number>; loan_prepayment_impact: Record<string, unknown> }>("/api/py/calculations/scenario-simulate", simInput),
    ]);

    expect(hs.overall_score).toBeGreaterThan(0);
    expect(hs.grade).toBeTruthy();
    expect(typeof hs.score_delta).toBe("number");
    expect(cf.horizons).toHaveLength(3);
    expect(wf.summary.current_net_worth).toBe(2000000);
    expect(wf.retirement_estimate.years_to_retirement).toBe(25);
    expect(sim.baseline.immediate_net_worth).toBe(1200000);
    expect(sim.delta.immediate_net_worth_delta).toBeDefined();
    expect(sim.loan_prepayment_impact).toBeDefined();
  });

  it("validates .xlsx OOXML ZIP headers and rejects spoofed CSV/XLSX uploads", async () => {
    const zlib = await import("node:zlib");
    const entries = [
      { name: "[Content_Types].xml", content: Buffer.from("<Types/>", "utf8") },
      { name: "xl/workbook.xml", content: Buffer.from("<workbook/>", "utf8") },
    ];
    const localParts: Buffer[] = [];
    const cdParts: Buffer[] = [];
    let offset = 0;
    for (const e of entries) {
      const nameBuf = Buffer.from(e.name, "utf8");
      const comp = zlib.deflateRawSync(e.content);
      const local = Buffer.alloc(30 + nameBuf.length);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(8, 8);
      local.writeUInt32LE(comp.length, 18);
      local.writeUInt32LE(e.content.length, 22);
      local.writeUInt16LE(nameBuf.length, 26);
      nameBuf.copy(local, 30);
      const cd = Buffer.alloc(46 + nameBuf.length);
      cd.writeUInt32LE(0x02014b50, 0);
      cd.writeUInt16LE(20, 4);
      cd.writeUInt16LE(20, 6);
      cd.writeUInt16LE(8, 10);
      cd.writeUInt32LE(comp.length, 20);
      cd.writeUInt32LE(e.content.length, 24);
      cd.writeUInt16LE(nameBuf.length, 28);
      cd.writeUInt32LE(offset, 42);
      nameBuf.copy(cd, 46);
      localParts.push(local, comp);
      cdParts.push(cd);
      offset += local.length + comp.length;
    }
    const cdBuf = Buffer.concat(cdParts);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cdBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    const zipBytes = Buffer.concat([...localParts, cdBuf, eocd]);

    const validZip = new File([new Uint8Array(zipBytes)], "bank_export.xlsx", {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
    const ok = await validateUploadedStatementFile(validZip, { allowXlsx: true });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.extension).toBe(".xlsx");
    }

    const fakeXlsx = new File([Buffer.from("plain text pretending to be xlsx")], "fake.xlsx", {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
    const bad = await validateUploadedStatementFile(fakeXlsx, { allowXlsx: true });
    expect(bad.ok).toBe(false);
  });

  it("returns HTTP 503 on Telegram webhook when Redis idempotency backend is unavailable", async () => {
    vi.resetModules();
    vi.doMock("@/utils/rateLimit", () => ({
      rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 40, reset: 60 }),
      checkAndSetIdempotency: vi.fn().mockResolvedValue(true),
      checkAndSetIdempotencyStrict: vi.fn().mockResolvedValue("unavailable"),
      releaseIdempotency: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/utils/telegram", () => ({
      verifyTelegramSecret: vi.fn().mockReturnValue(true),
      sendTelegramMessage: vi.fn(),
      sendTelegramPhoto: vi.fn(),
      getQuickChartSpendingUrl: vi.fn(),
      escapeTelegramHtml: (s: string) => s,
      sanitizeTelegramAiHtml: (s: string) => s,
      answerTelegramCallbackQuery: vi.fn(),
      formatExpenseConfirmation: vi.fn(),
      formatIncomeConfirmation: vi.fn(),
      formatTransferConfirmation: vi.fn(),
      formatBalanceSummary: vi.fn(),
      formatRecentExpenses: vi.fn(),
      formatSpendingSummary: vi.fn(),
      formatBudgetSummary: vi.fn(),
      formatBudgetSetConfirmation: vi.fn(),
      formatUndoConfirmation: vi.fn(),
      formatWelcomeMessage: vi.fn(),
      formatHelpMessage: vi.fn(),
      formatStatusMessage: vi.fn(),
      formatPortfolioOverview: vi.fn(),
      formatStocksSummary: vi.fn(),
      formatStockQuote: vi.fn(),
      formatStockAddConfirmation: vi.fn(),
      formatMutualFundsSummary: vi.fn(),
      formatBullionSummary: vi.fn(),
      getStandardInlineKeyboard: vi.fn(),
      getExpenseActionKeyboard: vi.fn(),
      getIncomeActionKeyboard: vi.fn(),
      getUnlinkedInlineKeyboard: vi.fn(),
      extractTelegramLinkCandidate: vi.fn(),
      normalizeLinkTokenCandidates: vi.fn(),
      formatCurrencyINR: vi.fn(),
      getTelegramFileBuffer: vi.fn(),
      getAmbiguousExpenseKeyboard: vi.fn(),
    }));

    const { POST } = await import("@/app/api/webhooks/telegram/route");
    const req = new NextRequest("https://arthax.vercel.app/api/webhooks/telegram", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        update_id: 987654321,
        message: { chat: { id: 12345 }, from: { first_name: "Test" }, text: "/networth" },
      }),
    });
    const res = await POST(req);
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.status).toBe("idempotency_backend_unavailable");
  });

  it("supports both GET and POST on /api/v1/jobs/recurring", async () => {
    vi.resetModules();
    vi.doMock("@/utils/recurringJobs", () => ({
      runRecurringJobs: vi.fn().mockResolvedValue({ processed: 2, skipped: 0, errors: 0 }),
    }));
    const { GET, POST } = await import("@/app/api/v1/jobs/recurring/route");
    const getRes = await GET(new NextRequest("https://arthax.vercel.app/api/v1/jobs/recurring"));
    const postRes = await POST(new NextRequest("https://arthax.vercel.app/api/v1/jobs/recurring", { method: "POST" }));
    expect(getRes.status).toBe(200);
    expect(postRes.status).toBe(200);
  });

  it("aligns Python AFCE & web analytics cashflow exclusions for family_member_id and excluded_from_cashflow", async () => {
    const cf = await callPythonAfceAsgi<{
      cash_flow_analysis: { total_income: string; total_expense: string };
      transfers_excluded: number;
    }>("/api/py/calculations/income", {
      income_records: [{ id: "1", category: "Salary", amount: 100000, received_date: "2026-06-01" }],
      expense_records: [
        { id: "2", category: "Groceries", amount: 20000, expense_date: "2026-06-02" },
        { id: "3", category: "Support", amount: 15000, expense_date: "2026-06-03", family_member_id: "fam-1" },
        { id: "4", category: "Reimbursement", amount: 5000, expense_date: "2026-06-04", excluded_from_cashflow: true },
      ],
    });
    expect(Number(cf.cash_flow_analysis.total_income)).toBe(100000);
    // Let's also check Python ExpenseEngine directly for exclusion count if applicable
    expect(Number(cf.cash_flow_analysis.total_expense)).toBe(20000);
  });

  it("exposes Forex as a dedicated Sidebar tab (hidden by default in preferences) and omits removed Wealth Vault", async () => {
    const { NAV_ITEMS, resolveSidebarNavId } = await import("@/components/Sidebar");
    const { DEFAULT_HIDDEN_SIDEBAR_TABS } = await import("@/utils/sidebarPreferences");
    expect(resolveSidebarNavId("forex")).toBe("forex");
    const forexTab = NAV_ITEMS.find((item) => item.id === "forex");
    expect(forexTab).toBeDefined();
    expect(forexTab?.label).toBe("Currency");
    expect(DEFAULT_HIDDEN_SIDEBAR_TABS).toContain("forex");
    expect(DEFAULT_HIDDEN_SIDEBAR_TABS).toContain("fno");
    expect(NAV_ITEMS.find((item) => item.id === "wealth")).toBeUndefined();
    expect(NAV_ITEMS.find((item) => item.id === "allocation")).toBeUndefined();
  });
});
