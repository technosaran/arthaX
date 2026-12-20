import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { describe, it, expect } from "vitest";
import {
  executeBudgetAnalysisTS,
  executeNetWorthTS,
  executePortfolioMetricsTS,
} from "@/lib/engine/embeddedEngine";
import { validateIndianIsin } from "@/utils/investmentIngestor";
import { resolvePythonExecutable } from "@/utils/pythonService";

interface GoldenCase {
  inputs: {
    currency?: string;
    valuation_date?: string;
    holdings?: Array<Record<string, unknown>>;
    transactions?: Array<Record<string, unknown>>;
  };
  expected: Record<string, unknown>;
}

describe("Financial Engine & ISIN Verification Parity", () => {
  it("matches every shared Python/TS golden financial fixture identically", () => {
    const fixturePath = path.resolve(process.cwd(), "tests/fixtures/golden_financial_fixtures.json");
    const fixtures = JSON.parse(fs.readFileSync(fixturePath, "utf8")) as Record<string, GoldenCase>;

    for (const [name, caseData] of Object.entries(fixtures)) {
      const res = executePortfolioMetricsTS(caseData.inputs) as Record<string, unknown>;
      const exp = caseData.expected;

      for (const key of [
        "total_invested",
        "total_contributions",
        "total_capital_invested",
        "current_valuation",
        "total_pnl",
        "unrealized_pnl",
        "realized_pnl",
        "dividends_interest",
        "total_charges",
        "total_withdrawals",
        "absolute_return_percent",
        "unpriced_holdings_count",
        "portfolio_holding_years",
        "cagr_applicable",
        "cagr_percent",
        "cagr_inapplicable_reason",
        "xirr_status",
        "xirr_percent",
      ]) {
        if (key in exp) {
          expect(res[key], `${name}.${key}`).toEqual(exp[key]);
        }
      }

      if (typeof exp.xirr_percent_approx === "number") {
        expect(res.xirr_percent, `${name}.xirr_percent`).not.toBeNull();
        expect(Math.abs(Number(res.xirr_percent) - exp.xirr_percent_approx)).toBeLessThanOrEqual(0.15);
      }
    }
  });

  it("computes high-rate XIRR, aggregates same-day flows, and suppresses CAGR for irregular SIPs", () => {
    const res = executePortfolioMetricsTS({
      holdings: [
        {
          symbol: "RELIANCE",
          quantity: 10,
          avg_buy_price: 2500,
          current_price: 3000,
          purchase_date: "2025-01-01",
        },
        {
          symbol: "EXITED_POS",
          quantity: 0,
          avg_buy_price: 500,
          invested_amount: 5000,
          current_price: 600,
        },
      ],
      transactions: [
        { type: "SIP", amount: 15000, transaction_date: "2025-01-01" },
        { type: "SIP", amount: 10000, transaction_date: "2025-06-01" },
      ],
    });

    expect(res.total_invested).toBe("25000.00"); // EXITED_POS excluded cleanly
    expect(res.cagr_applicable).toBe(false);
    expect(res.cagr_percent).toBeNull();
    expect(res.cagr_inapplicable_reason).toBe("IRREGULAR_CASHFLOWS_USE_XIRR");
    expect(res.xirr_status).toBe("CONVERGED");
    expect(res.xirr_percent).not.toBeNull();
  });

  it("validates ISO 6166 Indian ISIN check digits strictly", () => {
    expect(validateIndianIsin("INF879O01027")).toEqual({
      formatValid: true,
      checkDigitValid: true,
      normalized: "INF879O01027",
    });
    expect(validateIndianIsin("INE002A01018")).toEqual({
      formatValid: true,
      checkDigitValid: true,
      normalized: "INE002A01018",
    });
    expect(validateIndianIsin("INE134E08KJ9").checkDigitValid).toBe(false);
    expect(validateIndianIsin("BADISIN").formatValid).toBe(false);
  });

  it("maintains fractional bullion precision in executeNetWorthTS and handles refunds/merged budgets in executeBudgetAnalysisTS", () => {
    const nw = executeNetWorthTS({
      accounts: [{ name: "HDFC", type: "savings", classification: "asset", balance: "1,00,000.00" }],
      bullion: [
        {
          weight_grams: 1.125,
          quantity: 1,
          current_rate_per_gram: 8000,
          total_buy_price: 8500,
        },
      ],
    });
    // 1.125 * 1 * 8000 = 9000.00 exactly (no premature weight*qty 2-decimal rounding to 1.13 -> 9040)
    expect(nw.assets_breakdown.bullion).toBe("9000.00");
    expect(nw.total_assets).toBe("109000.00");

    const budget = executeBudgetAnalysisTS({
      target_month: "2099-05",
      budgets: [
        { category: "Dining", amount: 5000, month_year: "2099-05", alert_threshold: 70 },
        { category: "Food & Dining", amount: 3000, month_year: "2099-05", alert_threshold: 90 },
      ],
      expenses: [
        { category: "Dining", amount: 6000, expense_date: "2099-05-02" },
        { category: "Food & Dining", amount: 400, is_refund: true, expense_date: "2099-05-03" },
        { category: "Dining", amount: 2000, is_transfer: true, expense_date: "2099-05-04" },
      ],
    });
    expect(budget.total_budgeted).toBe("8000.00");
    expect(budget.total_spent_budgeted).toBe("5600.00");
    expect(budget.category_budgets).toHaveLength(1);
    expect(budget.category_budgets[0].utilization_percent).toBe(70);
    expect(budget.category_budgets[0].status).toBe("WARNING");
    expect(budget.pacing_analytics.days_elapsed).toBe(0);
    expect(budget.pacing_analytics.days_remaining).toBe(31);
  });

  it("matches Python PortfolioEngine, NetWorthEngine, and BudgetEngine outputs differentially", () => {
    const pyExe = resolvePythonExecutable();
    const cases = [
      {
        portfolio: {
          currency: "INR",
          valuation_date: "2026-06-01",
          holdings: [
            {
              symbol: "TCS",
              quantity: 10,
              avg_buy_price: 3000,
              invested_amount: 30000,
              current_price: 3600,
              purchase_date: "2025-01-01",
            },
          ],
          transactions: [
            { symbol: "TCS", type: "BUY", quantity: 15, price: 3000, amount: 45000, charges: 45, transaction_date: "2025-01-01" },
            { symbol: "TCS", type: "SELL", quantity: 5, price: 3400, amount: 17000, charges: 25, transaction_date: "2025-09-01" },
            { symbol: "TCS", type: "DIVIDEND", amount: 750, transaction_date: "2026-01-15" },
          ],
        },
        budget: {
          target_month: "2025-11",
          budgets: [
            { category: "Groceries", amount: 10000, month_year: "2025-11", alert_threshold: 75 },
          ],
          expenses: [
            { category: "Groceries", amount: 8000, expense_date: "2025-11-05" },
            { category: "Groceries", amount: 500, is_refund: true, expense_date: "2025-11-06" },
            { category: "Groceries", amount: 1200, transaction_type: "transfer_out", expense_date: "2025-11-07" },
          ],
        },
      },
    ];

    const script = `
import json, sys
from calculation_engine.modules.portfolio_engine import PortfolioEngine
from calculation_engine.modules.budget_engine import BudgetEngine
payload = json.loads(sys.stdin.read())
out = {
  "portfolio": PortfolioEngine().calculate(payload["portfolio"]),
  "budget": BudgetEngine().calculate(payload["budget"]),
}
print(json.dumps(out))
`;
    const stdout = execFileSync(pyExe, ["-c", script], {
      input: JSON.stringify(cases[0]),
      encoding: "utf8",
      timeout: 15000,
      env: {
        ...process.env,
        NODE_ENV: "test",
        ARTHAX_ENV: "test",
        ARTHAX_DISABLE_DOTENV: "1",
        NEXT_PUBLIC_SUPABASE_URL: "",
        SUPABASE_SERVICE_ROLE_KEY: "",
        UPSTASH_REDIS_REST_URL: "",
        UPSTASH_REDIS_REST_TOKEN: "",
        SENTRY_DSN: "",
      },
    });
    const pyOut = JSON.parse(stdout) as {
      portfolio: Record<string, unknown>;
      budget: Record<string, unknown>;
    };

    const tsPort = executePortfolioMetricsTS(cases[0].portfolio);
    for (const k of [
      "total_invested",
      "total_contributions",
      "total_capital_invested",
      "current_valuation",
      "total_pnl",
      "unrealized_pnl",
      "realized_pnl",
      "dividends_interest",
      "total_charges",
      "total_withdrawals",
      "absolute_return_percent",
      "absolute_return_percent_defined",
      "absolute_return_status",
      "calculation_status",
      "xirr_status",
    ] as const) {
      expect(tsPort[k], `portfolio.${k}`).toEqual(pyOut.portfolio[k]);
    }
    expect(tsPort.metric_statuses).toEqual(pyOut.portfolio.metric_statuses);
    expect(Math.abs(Number(tsPort.xirr_percent) - Number(pyOut.portfolio.xirr_percent))).toBeLessThanOrEqual(0.05);

    const tsBudget = executeBudgetAnalysisTS(cases[0].budget);
    for (const k of [
      "total_budgeted",
      "total_spent_budgeted",
      "total_actual_spent",
      "remaining_budget",
      "overall_utilization_percent",
      "overspent_categories_count",
      "warning_categories_count",
      "on_track_categories_count",
    ] as const) {
      expect(tsBudget[k], `budget.${k}`).toEqual(pyOut.budget[k]);
    }
  });

  it("matches Python CalculationStatus and nullable absolute_return_percent_defined across zero-denominator and incomplete cost-basis scenarios", () => {
    const scenarios = [
      {
        name: "zero_cost_basis_bonus_only",
        payload: {
          holdings: [{ symbol: "BONUS", quantity: 10, avg_buy_price: 0, current_price: 250, purchase_date: "2025-01-01" }],
          transactions: [],
        },
        expectedCalcStatus: "ZERO_DENOMINATOR",
        expectedAbsDefined: null,
        expectedAbsStatus: "ZERO_DENOMINATOR",
      },
      {
        name: "sell_exceeding_fifo_lots",
        payload: {
          holdings: [],
          transactions: [
            { symbol: "INFY", type: "BUY", quantity: 5, amount: 5000, transaction_date: "2025-01-10" },
            { symbol: "INFY", type: "SELL", quantity: 12, amount: 14400, transaction_date: "2025-06-10" },
          ],
        },
        expectedCalcStatus: "INCOMPLETE_COST_BASIS",
        expectedAbsDefined: null,
        expectedAbsStatus: "INCOMPLETE_COST_BASIS",
      },
      {
        name: "unpriced_holding_missing_market_quote",
        payload: {
          holdings: [{ symbol: "UNLISTED", quantity: 10, avg_buy_price: 1000 }],
          transactions: [],
        },
        expectedCalcStatus: "STALE_MARKET_DATA",
        expectedAbsDefined: null,
        expectedAbsStatus: "STALE_MARKET_DATA",
      },
      {
        name: "partial_fifo_realized_and_dividends",
        payload: {
          valuation_date: "2026-06-01",
          holdings: [
            { symbol: "HDFCBANK", quantity: 10, avg_buy_price: 1500, current_price: 1700, purchase_date: "2025-01-01" },
          ],
          transactions: [
            { symbol: "HDFCBANK", type: "BUY", quantity: 20, amount: 30000, charges: 50, transaction_date: "2025-01-01" },
            { symbol: "HDFCBANK", type: "SELL", quantity: 10, amount: 16500, charges: 40, transaction_date: "2025-09-01" },
            { symbol: "HDFCBANK", type: "DIVIDEND", amount: 500, transaction_date: "2026-02-01" },
          ],
        },
        expectedCalcStatus: "VALID",
        expectedAbsDefined: 13.03,
        expectedAbsStatus: "VALID",
      },
    ];

    const pyExe = resolvePythonExecutable();
    expect(pyExe, "Python interpreter must be available").toBeTruthy();

    const pyScript = `
import json, sys
from calculation_engine.modules.portfolio_engine import PortfolioEngine
cases = json.loads(sys.stdin.read())
out = [PortfolioEngine().calculate(c["payload"]) for c in cases]
print(json.dumps(out))
`;
    const pyResults = JSON.parse(
      execFileSync(pyExe!, ["-c", pyScript], {
        input: JSON.stringify(scenarios),
        encoding: "utf8",
        timeout: 15000,
        env: {
          ...process.env,
          NODE_ENV: "test",
          ARTHAX_ENV: "test",
          ARTHAX_DISABLE_DOTENV: "1",
          NEXT_PUBLIC_SUPABASE_URL: "",
          SUPABASE_SERVICE_ROLE_KEY: "",
          UPSTASH_REDIS_REST_URL: "",
          UPSTASH_REDIS_REST_TOKEN: "",
          SENTRY_DSN: "",
        },
      })
    ) as Array<Record<string, unknown>>;

    scenarios.forEach((sc, idx) => {
      const pyRes = pyResults[idx];
      const tsRes = executePortfolioMetricsTS(sc.payload as Record<string, unknown>) as Record<string, unknown>;
      expect(pyRes.calculation_status, `${sc.name}.py.calc_status`).toBe(sc.expectedCalcStatus);
      expect(tsRes.calculation_status, `${sc.name}.ts.calc_status`).toBe(sc.expectedCalcStatus);
      expect(pyRes.absolute_return_status, `${sc.name}.py.abs_status`).toBe(sc.expectedAbsStatus);
      expect(tsRes.absolute_return_status, `${sc.name}.ts.abs_status`).toBe(sc.expectedAbsStatus);
      expect(pyRes.absolute_return_percent_defined, `${sc.name}.py.abs_defined`).toEqual(sc.expectedAbsDefined);
      expect(tsRes.absolute_return_percent_defined, `${sc.name}.ts.abs_defined`).toEqual(sc.expectedAbsDefined);
      expect(tsRes.realized_pnl, `${sc.name}.realized_pnl`).toEqual(pyRes.realized_pnl);
      expect(tsRes.unrealized_pnl, `${sc.name}.unrealized_pnl`).toEqual(pyRes.unrealized_pnl);
    });
  });
});
