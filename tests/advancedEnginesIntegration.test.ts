import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import {
  executeAnomalyDetectionTS,
  executeCashRunwayTS,
  executeDebtOptimizationTS,
  executeFnoQuantTS,
  executeGoalPlanningTS,
  executeRiskAllocationTS,
} from "@/lib/engine/embeddedEngine";

const mockAuthUser = vi.fn();
const mockFetch = vi.fn();

vi.mock("@/utils/auth", () => ({
  getAuthenticatedUser: (...args: unknown[]) => mockAuthUser(...args),
}));

vi.mock("@/utils/rateLimit", () => ({
  rateLimit: vi.fn(async () => ({ success: true, remaining: 50, limit: 60, reset: 0 })),
}));

vi.mock("@/utils/pythonService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/utils/pythonService")>();
  return {
    ...actual,
    getPythonServiceUrl: () => "http://127.0.0.1:8000",
    getPythonProtectionBypassHeaders: () => ({}),
  };
});

vi.stubGlobal("fetch", mockFetch);

describe("Embedded Engine Phase-2 Re-exports, FnoQuant Wrapper & Parity Fields", () => {
  it("exports executeRiskAllocationTS, executeDebtOptimizationTS, executeGoalPlanningTS, and executeFnoQuantTS", () => {
    const risk = executeRiskAllocationTS({
      holdings: [
        { symbol: "NIFTY", asset_class: "equity", current_value: 75000 },
        { symbol: "GILT", asset_class: "debt_bonds", current_value: 25000 },
      ],
      monthly_investment_surplus: 10000,
    });
    expect(risk.portfolio_value).toBe("100000.00");
    expect(risk.asset_allocation.inflow_only_rebalance.applicable).toBe(true);

    const debt = executeDebtOptimizationTS({
      loan: { principal: 500000, apr_pct: 10.5, tenure_months: 36 },
      monthly_net_income: 80000,
    });
    expect(debt.amortization?.monthly_emi).toBe("16251.22");
    expect(debt.foir_metrics?.risk_band).toBe("HEALTHY");

    const goal = executeGoalPlanningTS({
      category: "Education",
      target_amount: 1000000,
      current_amount: 100000,
      months_remaining: 60,
      expected_return_pct: 12,
      random_seed: 42,
    });
    expect(goal.inflation_rate_pct).toBe(9);
    expect(goal.required_monthly_sip).toBeGreaterThan(0);

    const fno = executeFnoQuantTS({
      option: {
        spot: 24000,
        strike: 24200,
        time_to_expiry_years: 30 / 365,
        volatility: 0.16,
        option_type: "CE",
      },
      iv_solve: {
        market_price: 250,
        spot: 24000,
        strike: 24000,
        time_to_expiry_years: 30 / 365,
        option_type: "CE",
      },
      legs: [
        { instrument_type: "CE", side: "BUY", strike: 24000, quantity: 50, entry_price: 200 },
        { instrument_type: "CE", side: "SELL", strike: 24200, quantity: 50, entry_price: 110 },
      ],
      spot: 24000,
      trades: [
        { instrument_type: "FUT", side: "BUY", quantity: 50, entry_price: 24000, exit_price: 24200 },
      ],
      charges: { instrument_type: "CE", side: "BUY", quantity: 25, price: 150 },
    });

    expect(fno.success).toBe(true);
    expect(fno._engine).toBe("ts_embedded_engine");
    expect(fno.data.option_greeks?.moneyness).toBe("OTM");
    expect(fno.data.implied_volatility?.converged).toBe(true);
    expect(fno.data.strategy_analysis?.strategy_name).toBe("Bull Call Spread");
    expect(fno.data.strategy_analysis?.net_entry_cashflow).toBe("-4500.00");
    expect(fno.data.icai_turnover_audit?.total_turnover).toBe("10000.00");
    expect(fno.data.zerodha_charges?.brokerage).toBe("1.13");

    expect(() =>
      executeFnoQuantTS({
        legs: [{ instrument_type: "CE", side: "BUY", strike: 24000, quantity: 50, entry_price: 150 }],
      })
    ).toThrow(/spot/i);
  });

  it("exposes cashflow_at_risk_95_monthly and safe_daily_discretionary_spend in executeCashRunwayTS", () => {
    const res = executeCashRunwayTS({
      liquid_cash: 180000,
      monthly_expenses: [35000, 42000, 48000, 55000],
      monthly_income: [50000, 65000, 52000, 61000],
      recurring_monthly_commitments: 22000,
    });
    expect(res.holt_projected_burn).toBeGreaterThan(50000);
    expect(res.safe_daily_discretionary_spend).toBeCloseTo(1166.67, 2);
    expect(res.cashflow_at_risk_95_monthly).not.toBeNull();
    expect(res.monte_carlo?.cashflow_at_risk_95_monthly).toBe(res.cashflow_at_risk_95_monthly);
    expect(res.monte_carlo?.models_income_volatility).toBe(true);
  });

  it("detects velocity_burst and price_creep in executeAnomalyDetectionTS", () => {
    const res = executeAnomalyDetectionTS({
      transactions: [
        { id: "fd1", title: "Fine Dine", category: "Food & Dining", amount: 2800, date: "2026-11-01" },
        { id: "fd2", title: "Hotel Buffet", category: "Food & Dining", amount: 3200, date: "2026-11-02" },
        { id: "fd3", title: "Team Dinner", category: "Food & Dining", amount: 2900, date: "2026-11-03" },
        { id: "fd4", title: "Family Feast", category: "Food & Dining", amount: 2700, date: "2026-11-04" },
        { id: "qm_base", title: "QuickMart", category: "Groceries", amount: 400, date: "2026-11-01" },
        { id: "qm_b1", title: "QuickMart", category: "Groceries", amount: 380, date: "2026-11-25" },
        { id: "qm_b2", title: "QuickMart", category: "Groceries", amount: 410, date: "2026-11-26" },
        { id: "qm_b3", title: "QuickMart", category: "Groceries", amount: 420, date: "2026-11-27" },
        { id: "nf1", title: "Netflix India", category: "Entertainment", amount: 499, date: "2026-09-15", is_recurring: true },
        { id: "nf2", title: "Netflix India", category: "Entertainment", amount: 499, date: "2026-10-15", is_recurring: true },
        { id: "nf3", title: "Netflix India", category: "Entertainment", amount: 649, date: "2026-11-15", is_recurring: true },
      ],
    });
    const byId = new Map(res.items.map((i) => [i.id, i.anomaly_type]));
    expect(byId.get("nf3")).toBe("price_creep");
    expect(["qm_b1", "qm_b2", "qm_b3"].some((id) => byId.get(id) === "velocity_burst")).toBe(true);
  });
});

describe("API Route /api/v1/calculations/[...path] Embedded Fallbacks", () => {
  const userId = "11111111-1111-4111-8111-111111111111";

  beforeEach(() => {
    vi.clearAllMocks();
    mockAuthUser.mockResolvedValue({ user: { id: userId }, userId, error: null });
    mockFetch.mockRejectedValue(new Error("Python service unreachable"));
  });

  it("serves embedded TS fallback for portfolio-risk, debt, goals, fno, and GET health", async () => {
    const { GET, POST } = await import("@/app/api/v1/calculations/[...path]/route");

    const healthRes = await GET(new NextRequest("https://arthax.vercel.app/api/v1/calculations/health"), {
      params: Promise.resolve({ path: ["health"] }),
    });
    expect(healthRes.status).toBe(200);
    const healthJson = await healthRes.json();
    expect(healthJson.active_modules).toContain("RiskAllocationEngine");
    expect(healthJson.active_modules).toContain("DebtOptimizationEngine");
    expect(healthJson.active_modules).toContain("GoalPlanningEngine");
    expect(healthJson.active_modules).toContain("FnoQuantEngine");

    const postFallback = async (subPath: string, payload: Record<string, unknown>) => {
      const req = new NextRequest(`https://arthax.vercel.app/api/v1/calculations/${subPath}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      return POST(req, { params: Promise.resolve({ path: subPath.split("/") }) });
    };

    const riskRes = await postFallback("portfolio-risk", {
      holdings: [{ symbol: "TCS", asset_class: "equity", current_value: 100000 }],
    });
    expect(riskRes.status).toBe(200);
    const riskJson = await riskRes.json();
    expect(riskJson._engine).toBe("ts_embedded_fallback");
    expect(riskJson.portfolio_value).toBe("100000.00");

    const debtRes = await postFallback("debt", {
      loan: { principal: 500000, apr_pct: 10.5, tenure_months: 36 },
    });
    expect(debtRes.status).toBe(200);
    const debtJson = await debtRes.json();
    expect(debtJson._engine).toBe("ts_embedded_fallback");
    expect(debtJson.amortization.monthly_emi).toBe("16251.22");

    const goalsRes = await postFallback("goals", {
      category: "Emergency Fund",
      target_amount: 300000,
      current_amount: 100000,
      months_remaining: 24,
      expected_return_pct: 7,
      random_seed: 42,
    });
    expect(goalsRes.status).toBe(200);
    const goalsJson = await goalsRes.json();
    expect(goalsJson._engine).toBe("ts_embedded_fallback");
    expect(goalsJson.inflation_rate_pct).toBe(6);

    const fnoRes = await postFallback("fno", {
      legs: [
        { instrument_type: "CE", side: "BUY", strike: 24000, quantity: 50, entry_price: 200 },
        { instrument_type: "CE", side: "SELL", strike: 24200, quantity: 50, entry_price: 110 },
      ],
      spot: 24000,
    });
    expect(fnoRes.status).toBe(200);
    const fnoJson = await fnoRes.json();
    expect(fnoJson._engine).toBe("ts_embedded_fallback");
    expect(fnoJson.strategy_analysis.strategy_name).toBe("Bull Call Spread");
  });
});
