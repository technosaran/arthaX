import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { execFileSync } from "child_process";
import path from "path";
import { executeHealthScoreTS } from "@/lib/engine/healthScoreEngine";
import {
  forecastCashflow306090TS,
  simulateWhatIfScenarioTS,
} from "@/lib/engine/wealthForecastEngine";
import { validateUploadedStatementFile } from "@/lib/backend/uploadValidation";
import { calculateGenuineCashFlow } from "../mobile/src/engine/afceCore";

describe("ArthaX 2027 Product Evolution & Security Fixes", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("matches Python HealthScoreEngine & WealthForecastEngine with zero calculation drift", () => {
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

    const tsHs = executeHealthScoreTS(hsInput);
    const tsCf = forecastCashflow306090TS(cfInput);
    const tsSim = simulateWhatIfScenarioTS(simInput);

    const pyScript = `
import json, sys
from calculation_engine.modules.health_score_engine import HealthScoreEngine
from calculation_engine.modules.wealth_forecast_engine import (
    forecast_cashflow_30_60_90,
    forecast_wealth_scenarios,
    simulate_what_if_scenario,
)
payload = json.loads(sys.stdin.read())
out = {
    "hs": HealthScoreEngine().calculate(payload["hs"]),
    "cf": forecast_cashflow_30_60_90(payload["cf"]),
    "wf": forecast_wealth_scenarios(payload["wf"]),
    "sim": simulate_what_if_scenario(payload["sim"]),
}
print(json.dumps(out))
`;
    const runPython = path.resolve(process.cwd(), "scripts/runPython.mjs");
    const stdout = execFileSync("node", [runPython, "-c", pyScript], {
      input: JSON.stringify({
        hs: hsInput,
        cf: cfInput,
        wf: {
          current_net_worth: 2000000,
          current_investments: 1500000,
          monthly_investment: 30000,
          horizon_years: 10,
          inflation_pct: 6,
          current_age: 30,
          retirement_age: 55,
          expected_monthly_retirement_expense: 70000,
        },
        sim: simInput,
      }),
      encoding: "utf8",
    });
    const py = JSON.parse(stdout);

    expect(tsHs.overall_score).toBe(py.hs.overall_score);
    expect(tsHs.grade).toBe(py.hs.grade);
    expect(tsHs.score_delta).toBe(py.hs.score_delta);
    expect(tsCf.horizons).toEqual(py.cf.horizons);
    expect(py.wf.summary.current_net_worth).toBe(2000000);
    expect(py.wf.retirement_estimate.years_to_retirement).toBe(25);
    expect(tsSim.baseline).toEqual(py.sim.baseline);
    expect(tsSim.simulated).toEqual(py.sim.simulated);
    expect(tsSim.delta).toEqual(py.sim.delta);
    expect(tsSim.loan_prepayment_impact).toEqual(py.sim.loan_prepayment_impact);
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

  it("aligns mobile afceCore cashflow exclusions for family_member_id and excluded_from_cashflow", () => {
    const cf = calculateGenuineCashFlow([
      {
        id: "1",
        user_id: "u1",
        account_id: "a1",
        transaction_date: "2026-06-01",
        amount: 100000,
        currency: "INR",
        direction: "CREDIT",
        original_narration: "Salary",
        normalized_narration: "Salary",
      },
      {
        id: "2",
        user_id: "u1",
        account_id: "a1",
        transaction_date: "2026-06-02",
        amount: 20000,
        currency: "INR",
        direction: "DEBIT",
        original_narration: "Groceries",
        normalized_narration: "Groceries",
      },
      {
        id: "3",
        user_id: "u1",
        account_id: "a1",
        transaction_date: "2026-06-03",
        amount: 15000,
        currency: "INR",
        direction: "DEBIT",
        original_narration: "Sent to Mom",
        normalized_narration: "Sent to Mom",
        family_member_id: "fam-1",
      },
      {
        id: "4",
        user_id: "u1",
        account_id: "a1",
        transaction_date: "2026-06-04",
        amount: 5000,
        currency: "INR",
        direction: "DEBIT",
        original_narration: "Reimbursable office expense",
        normalized_narration: "Reimbursable office expense",
        excluded_from_cashflow: true,
      },
    ]);
    expect(cf.genuineIncome).toBe(100000);
    expect(cf.genuineExpense).toBe(20000);
    expect(cf.internalTransfersTotal).toBe(20000);
  });

  it("registers Forex tab in Sidebar NAV_ITEMS and omits removed Wealth Vault", async () => {
    const { NAV_ITEMS } = await import("@/components/Sidebar");
    const forexTab = NAV_ITEMS.find((item) => item.id === "forex");
    expect(forexTab).toBeDefined();
    expect(forexTab?.label).toBe("Forex");
    expect(NAV_ITEMS.find((item) => item.id === "wealth")).toBeUndefined();
  });
});
