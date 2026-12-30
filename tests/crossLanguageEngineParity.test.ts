import { execFileSync } from "node:child_process";
import { describe, it, expect } from "vitest";
import {
  executeAnomalyDetectionTS,
  executeCashRunwayTS,
  executeNetWorthTS,
  executeTaxRegimesTS,
} from "@/lib/engine/embeddedEngine";
import { resolvePythonExecutable } from "@/utils/pythonService";

/**
 * Runs canonical requests through live Python FastAPI ASGI (`api.index:app`)
 * and compares key financial outputs directly against the TypeScript fallback
 * implementations in `src/lib/engine/embeddedEngine.ts`.
 */
describe("Cross-Language Financial Engine Parity (Live Python AFCE <-> TypeScript)", () => {
  it("matches outputs across NetWorth, TaxRegimes, Runway, and Anomalies (and verifies Python Budget, Risk, Debt, Goals, F&O)", () => {
    const pyExe = resolvePythonExecutable();
    expect(pyExe, "Python interpreter must be available").toBeTruthy();

    const payloads = {
      networth: {
        currency: "INR",
        accounts: [
          { name: "HDFC Savings", account_type: "SAVINGS", balance: 250000, currency: "INR" },
          { name: "ICICI Card", account_type: "CREDIT_CARD", balance: 45000, currency: "INR" },
        ],
        investments: [
          { name: "TCS", asset_type: "STOCKS", invested_amount: 35000, current_value: 40000, currency: "INR" },
          { name: "PPFAS", asset_type: "MUTUAL_FUNDS", invested_amount: 100000, current_value: 120000, currency: "INR" },
        ],
        monthly_expenses: 50000,
      },
      budget: {
        currency: "INR",
        target_month: "2026-11",
        budgets: [
          { category: "Food & Dining", amount: 12000 },
          { category: "Groceries & Essentials", monthly_limit: 8000 },
        ],
        expenses: [
          { category: "Food & Dining", amount: 6000, expense_date: "2026-11-10" },
          { category: "Groceries", amount: 4000, expense_date: "2026-11-05" },
        ],
      },
      tax_regimes: {
        gross_income: 1250000,
        assessment_year: "2026-2027",
        deductions_80c: 150000,
        deductions_80d: 25000,
        nps_80ccd_2: 50000,
      },
      portfolio_risk: {
        holdings: [
          { symbol: "NIFTY50", asset_class: "equity", current_value: "80000.00" },
          { symbol: "GILT", asset_class: "debt_bonds", current_value: "15000.00" },
          { symbol: "SGB", asset_class: "bullion", current_value: "5000.00" },
        ],
        monthly_investment_surplus: "20000.00",
        return_series: [0.02, 0.03, -0.04, 0.05, 0.01, -0.02, 0.03, 0.025],
        periods_per_year: 12,
      },
      debt: {
        loan: { principal: 500000, apr_pct: 10.5, tenure_months: 36 },
        debts: [
          { id: "cc1", name: "Card", balance: 50000, apr_pct: 42.0, min_payment: 2500 },
          { id: "auto1", name: "Auto", balance: 200000, apr_pct: 9.5, min_payment: 6500 },
        ],
        extra_monthly_budget: 5000,
        arbitrage: {
          surplus_amount: 100000,
          loan_apr_pct: 9.5,
          expected_investment_return_pct: 12.0,
        },
        credit_cards: [{ id: "c1", name: "HDFC Regalia", credit_limit: 100000, outstanding: 50000 }],
        monthly_net_income: 80000,
      },
      goals: {
        category: "Education",
        target_amount: 1000000,
        current_amount: 100000,
        months_remaining: 84,
        expected_return_pct: 12.0,
        annual_step_up_pct: 10.0,
        num_simulations: 300,
        random_seed: 42,
        goals: [
          { id: "g1", title: "Emergency", priority: "critical", target_date: "2027-03-01", required_monthly_sip: 15000 },
          { id: "g2", title: "Home", priority: "high", target_date: "2029-12-01", required_monthly_sip: 25000 },
        ],
        available_monthly_surplus: 30000,
        reference_date: "2026-12-01",
      },
      fno: {
        option: {
          spot: 24000,
          strike: 24200,
          time_to_expiry_years: 30 / 365.0,
          volatility: 0.16,
          option_type: "CE" as const,
        },
        legs: [
          { instrument_type: "PE" as const, side: "BUY" as const, strike: 23600, quantity: 50, entry_price: 50 },
          { instrument_type: "PE" as const, side: "SELL" as const, strike: 23800, quantity: 50, entry_price: 110 },
          { instrument_type: "CE" as const, side: "SELL" as const, strike: 24200, quantity: 50, entry_price: 105 },
          { instrument_type: "CE" as const, side: "BUY" as const, strike: 24400, quantity: 50, entry_price: 45 },
        ],
        spot: 24000,
        trades: [{ instrument_type: "FUT" as const, side: "BUY" as const, quantity: 50, entry_price: 24000, exit_price: 24200 }],
      },
      runway: {
        liquid_cash: 180000.0,
        monthly_expenses: [35000.0, 42000.0, 48000.0, 55000.0],
        monthly_income: [50000.0, 65000.0, 52000.0, 61000.0],
        recurring_monthly_commitments: 22000.0,
      },
      anomalies: {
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
      },
    };

    const pyScript = `
import json, os, sys
os.environ["SENTRY_DSN"] = ""
os.environ["INTERNAL_SERVICE_KEY"] = "parity-test-internal-key"
os.environ["SERVICE_DELEGATION_SECRET"] = "parity-test-delegation-secret"

from fastapi.testclient import TestClient
from calculation_engine.api.auth import create_service_delegation_token
from api.index import app

payloads = json.loads(sys.stdin.read())
client = TestClient(app)
def call(path, body):
    headers = {
        "X-Internal-Service-Key": "parity-test-internal-key",
        "X-Service-Delegation-Token": create_service_delegation_token("parity_user_1"),
        "X-User-Id": "parity_user_1",
    }
    res = client.post(path, json=body, headers=headers)
    assert res.status_code == 200, (path, res.status_code, res.text)
    raw = res.json()
    return raw.get("data") or raw.get("result") or raw

print(json.dumps({
    "networth": call("/api/calculations/networth", payloads["networth"]),
    "budget": call("/api/calculations/budget", payloads["budget"]),
    "tax_regimes": call("/api/calculations/tax/regimes", payloads["tax_regimes"]),
    "portfolio_risk": call("/api/calculations/portfolio-risk", payloads["portfolio_risk"]),
    "debt": call("/api/calculations/debt", payloads["debt"]),
    "goals": call("/api/calculations/goals", payloads["goals"]),
    "fno": call("/api/calculations/fno", payloads["fno"]),
    "runway": call("/api/py/forecast/runway", payloads["runway"]),
    "anomalies": call("/api/py/analytics/anomalies", payloads["anomalies"]),
}))
`;

    const pyOut = JSON.parse(
      execFileSync(pyExe!, ["-c", pyScript], {
        input: JSON.stringify(payloads),
        encoding: "utf8",
        timeout: 30000,
        env: {
          ...process.env,
          NODE_ENV: "test",
          ARTHAX_ENV: "test",
          ARTHAX_DISABLE_DOTENV: "1",
          NEXT_PUBLIC_SUPABASE_URL: "",
          NEXT_PUBLIC_SUPABASE_ANON_KEY: "",
          SUPABASE_SERVICE_ROLE_KEY: "",
          UPSTASH_REDIS_REST_URL: "",
          UPSTASH_REDIS_REST_TOKEN: "",
          SENTRY_DSN: "",
          INTERNAL_SERVICE_KEY: "parity-test-internal-key",
          SERVICE_DELEGATION_SECRET: "parity-test-delegation-secret",
        },
      })
    ) as Record<string, Record<string, unknown>>;

    // 1. NetWorth parity
    const tsNw = executeNetWorthTS(payloads.networth) as Record<string, unknown>;
    expect(tsNw.net_worth).toEqual(pyOut.networth.net_worth);
    expect(tsNw.total_assets).toEqual(pyOut.networth.total_assets);
    expect(tsNw.total_liabilities).toEqual(pyOut.networth.total_liabilities);

    // 2. Budget (Python-canonical)
    const pyBudget = pyOut.budget as { total_budgeted: string; total_spent_budgeted: string };
    expect(pyBudget.total_budgeted).toBe("20000.00");
    expect(pyBudget.total_spent_budgeted).toBe("10000.00");

    // 3. Tax Regimes parity
    const tsTax = executeTaxRegimesTS(payloads.tax_regimes) as {
      recommendedRegime: string;
      newRegime: { totalTax: number };
      oldRegime: { totalTax: number };
      savingsAmount: number;
    };
    const pyTax = pyOut.tax_regimes as typeof tsTax;
    expect(tsTax.recommendedRegime).toBe(pyTax.recommendedRegime);
    expect(tsTax.newRegime.totalTax).toBe(pyTax.newRegime.totalTax);
    expect(tsTax.oldRegime.totalTax).toBe(pyTax.oldRegime.totalTax);
    expect(tsTax.savingsAmount).toBe(pyTax.savingsAmount);

    // 4. Portfolio Risk (Python-canonical)
    const pyRisk = pyOut.portfolio_risk as {
      portfolio_value: string;
      concentration_risk: { diversification_grade: string };
      risk_adjusted_metrics: { sharpe_ratio: number; cvar_95_pct: number };
    };
    expect(pyRisk.portfolio_value).toBe("100000.00");
    expect(pyRisk.concentration_risk.diversification_grade).toBeTruthy();

    // 5. Debt Optimization (Python-canonical)
    const pyDebt = pyOut.debt as {
      amortization: { monthly_emi: string };
      payoff_simulation: { recommended_strategy: string };
      credit_card_analysis: { cards: Array<{ paydown_for_30_pct: string }> };
      foir_metrics: { risk_band: string };
    };
    expect(pyDebt.amortization.monthly_emi).toBe("16251.22");
    expect(pyDebt.foir_metrics.risk_band).toBe("HEALTHY");

    // 6. Goal Planning (Python-canonical)
    const pyGoal = pyOut.goals as {
      inflation_rate_pct: number;
      required_monthly_sip: number;
      glide_path: { equity_pct: number };
      multi_goal_allocation: { total_allocated_monthly_sip: number };
    };
    expect(pyGoal.inflation_rate_pct).toBeGreaterThan(0);
    expect(pyGoal.required_monthly_sip).toBeGreaterThan(0);
    expect(pyGoal.multi_goal_allocation.total_allocated_monthly_sip).toBeGreaterThan(0);

    // 7. F&O Quant (Python-canonical)
    const pyFno = pyOut.fno as {
      option_greeks: { moneyness: string; theoretical_price: number; delta: number };
      strategy_analysis: { strategy_name: string; breakevens: number[] };
      icai_turnover_audit: { total_turnover: string };
    };
    expect(pyFno.option_greeks.moneyness).toBe("OTM");
    expect(pyFno.strategy_analysis.strategy_name).toBe("Iron Condor");
    expect(pyFno.icai_turnover_audit.total_turnover).toBe("10000.00");

    // 8. Cash Runway Forecast parity
    const tsRunway = executeCashRunwayTS(payloads.runway) as {
      average_monthly_burn: number;
      holt_projected_burn: number | null;
      safe_daily_discretionary_spend: number;
    };
    const pyRunway = pyOut.runway as typeof tsRunway;
    expect(tsRunway.average_monthly_burn).toBe(pyRunway.average_monthly_burn);
    expect(Math.abs((tsRunway.holt_projected_burn ?? 0) - (pyRunway.holt_projected_burn ?? 0))).toBeLessThanOrEqual(1);
    expect(Math.abs(tsRunway.safe_daily_discretionary_spend - pyRunway.safe_daily_discretionary_spend)).toBeLessThanOrEqual(0.05);

    // 9. Anomaly Detection parity
    const tsAnom = executeAnomalyDetectionTS(payloads.anomalies) as {
      items: Array<{ id: string; anomaly_type: string }>;
    };
    const pyAnom = pyOut.anomalies as typeof tsAnom;
    const tsTypes = Object.fromEntries(tsAnom.items.map((i) => [i.id, i.anomaly_type]));
    const pyTypes = Object.fromEntries(pyAnom.items.map((i) => [i.id, i.anomaly_type]));
    expect(tsTypes["nf3"]).toBe("price_creep");
    expect(pyTypes["nf3"]).toBe("price_creep");
  }, 30000);
});
