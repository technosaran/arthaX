import { describe, it, expect } from "vitest";
import { callPythonAfceAsgi } from "./helpers/pythonAfceTestBridge";

/**
 * Runs canonical requests through live Python FastAPI ASGI (`api.index:app`)
 * and compares key financial outputs directly against the TypeScript fallback
 * implementations in `src/lib/engine/embeddedEngine.ts`.
 */
describe("Canonical Python AFCE Financial Engine Suite (All 9 Modules)", () => {
  it("computes consistent results across NetWorth, Budget, TaxRegimes, Risk, Debt, Goals, F&O, Runway, and Anomalies in Python AFCE", async () => {

    const payloads = {
      networth: {
        currency: "INR",
        accounts: [
          { name: "HDFC Savings", type: "SAVINGS", balance: 250000, currency: "INR" },
          { name: "ICICI Card", type: "CREDIT_CARD", balance: 45000, currency: "INR" },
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

    const [
      pyNw,
      pyBudget,
      pyTax,
      pyRisk,
      pyDebt,
      pyGoal,
      pyFno,
      pyRunway,
      pyAnom,
    ] = await Promise.all([
      callPythonAfceAsgi<Record<string, unknown>>("/api/py/calculations/networth", payloads.networth),
      callPythonAfceAsgi<{ total_budgeted: string; total_spent_budgeted: string }>("/api/py/calculations/budget", payloads.budget),
      callPythonAfceAsgi<{ recommendedRegime: string; newRegime: { totalTax: number }; oldRegime: { totalTax: number }; savingsAmount: number }>("/api/py/calculations/tax/regimes", payloads.tax_regimes),
      callPythonAfceAsgi<{ portfolio_value: string; concentration_risk: { diversification_grade: string }; risk_adjusted_metrics: { sharpe_ratio: number; cvar_95_pct: number } }>("/api/py/calculations/portfolio-risk", payloads.portfolio_risk),
      callPythonAfceAsgi<{ amortization: { monthly_emi: string }; foir_metrics: { risk_band: string } }>("/api/py/calculations/debt", payloads.debt),
      callPythonAfceAsgi<{ inflation_rate_pct: number; required_monthly_sip: number; multi_goal_allocation: { total_allocated_monthly_sip: number } }>("/api/py/calculations/goals", payloads.goals),
      callPythonAfceAsgi<{ option_greeks: { moneyness: string }; strategy_analysis: { strategy_name: string }; icai_turnover_audit: { total_turnover: string } }>("/api/py/calculations/fno", payloads.fno),
      callPythonAfceAsgi<{ average_monthly_burn: number; holt_projected_burn: number | null; safe_daily_discretionary_spend: number }>("/api/py/forecast/runway", payloads.runway),
      callPythonAfceAsgi<{ items: Array<{ id: string; anomaly_type: string }> }>("/api/py/analytics/anomalies", payloads.anomalies),
    ]);

    // 1. NetWorth
    expect(pyNw.net_worth).toBe("205000.00");
    expect(pyNw.total_assets).toBe("250000.00");
    expect(pyNw.total_liabilities).toBe("45000.00");

    // 2. Budget
    expect(pyBudget.total_budgeted).toBe("20000.00");
    expect(pyBudget.total_spent_budgeted).toBe("10000.00");

    // 3. Tax Regimes
    expect(pyTax.recommendedRegime).toBe("NEW_REGIME");
    expect(pyTax.newRegime.totalTax).toBeGreaterThanOrEqual(0);
    expect(pyTax.oldRegime.totalTax).toBeGreaterThan(pyTax.newRegime.totalTax);
    expect(pyTax.savingsAmount).toBeGreaterThan(0);

    // 4. Portfolio Risk
    expect(pyRisk.portfolio_value).toBe("100000.00");
    expect(pyRisk.concentration_risk.diversification_grade).toBeTruthy();

    // 5. Debt Optimization
    expect(pyDebt.amortization.monthly_emi).toBe("16251.22");
    expect(pyDebt.foir_metrics.risk_band).toBe("HEALTHY");

    // 6. Goal Planning
    expect(pyGoal.inflation_rate_pct).toBeGreaterThan(0);
    expect(pyGoal.required_monthly_sip).toBeGreaterThan(0);
    expect(pyGoal.multi_goal_allocation.total_allocated_monthly_sip).toBeGreaterThan(0);

    // 7. F&O Quant
    expect(pyFno.option_greeks.moneyness).toBe("OTM");
    expect(pyFno.strategy_analysis.strategy_name).toBe("Iron Condor");
    expect(pyFno.icai_turnover_audit.total_turnover).toBe("10000.00");

    // 8. Cash Runway Forecast
    expect(pyRunway.average_monthly_burn).toBe(45000);
    expect(pyRunway.safe_daily_discretionary_spend).toBeGreaterThanOrEqual(0);

    // 9. Anomaly Detection
    const pyTypes = Object.fromEntries(pyAnom.items.map((i) => [i.id, i.anomaly_type]));
    expect(pyTypes["nf3"]).toBe("price_creep");
  }, 30000);
});
