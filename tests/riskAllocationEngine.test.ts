import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { executeRiskAllocationTS, normalizeSleeve } from "@/lib/engine/riskAllocationEngine";
import { InvalidMoneyError } from "@/utils/money";

describe("Risk & Asset Allocation Engine (TS & Python Parity)", () => {
  it("normalizes Indian asset class aliases into canonical sleeves", () => {
    expect(normalizeSleeve("stock")).toBe("equity");
    expect(normalizeSleeve("Equity_MF")).toBe("equity");
    expect(normalizeSleeve("Fixed Deposit")).toBe("debt_bonds");
    expect(normalizeSleeve("SGB")).toBe("bullion");
    expect(normalizeSleeve("Bitcoin")).toBe("crypto");
    expect(normalizeSleeve("Liquid Fund")).toBe("cash");
  });

  it("handles empty holdings and missing return series explicitly without fake metrics", () => {
    const res = executeRiskAllocationTS({ holdings: [] });
    expect(res.portfolio_value).toBe("0.00");
    expect(res.concentration_risk.diversification_grade).toBe("NO_HOLDINGS");
    expect(res.concentration_risk.hhi).toBe(0);
    expect(res.risk_adjusted_metrics.metrics_available).toBe(false);
    expect(res.risk_adjusted_metrics.reason).toContain("NO_RETURN_OR_VALUATION_SERIES");
  });

  it("computes HHI, Effective N, diversification grade, and threshold warnings", () => {
    const equalHoldings = Array.from({ length: 10 }, (_, i) => ({
      symbol: `STK${i}`,
      asset_class: "equity",
      current_value: "10000.00",
    }));
    const divRes = executeRiskAllocationTS({ holdings: equalHoldings });
    expect(divRes.concentration_risk.hhi).toBe(1000);
    expect(divRes.concentration_risk.effective_n).toBe(10);
    expect(divRes.concentration_risk.diversification_grade).toBe("DIVERSIFIED");
    expect(divRes.concentration_risk.warnings).toHaveLength(0);

    const modRes = executeRiskAllocationTS({
      holdings: [
        { symbol: "A", asset_class: "equity", current_value: 25000 },
        { symbol: "B", asset_class: "equity", current_value: 20000 },
        { symbol: "C", asset_class: "debt_bonds", current_value: 20000 },
        { symbol: "D", asset_class: "bullion", current_value: 15000 },
        { symbol: "E", asset_class: "cash", current_value: 10000 },
        { symbol: "F", asset_class: "equity", current_value: 10000 },
      ],
    });
    expect(modRes.concentration_risk.hhi).toBe(1850);
    expect(modRes.concentration_risk.diversification_grade).toBe("MODERATE");
    expect(modRes.concentration_risk.top_1_concentration_pct).toBe(25);
    expect(modRes.concentration_risk.top_3_concentration_pct).toBe(65);
    const singleWarnSymbols = modRes.concentration_risk.warnings
      .filter((w) => w.code === "SINGLE_HOLDING_CONCENTRATION")
      .map((w) => w.symbol);
    expect(singleWarnSymbols).toEqual(["A", "B", "C"]);
    expect(modRes.concentration_risk.warnings.some((w) => w.code === "TOP_3_CONCENTRATION")).toBe(true);
  });

  it("computes paise-exact buy/sell legs and tax-free inflow-only rebalance plan", () => {
    const res = executeRiskAllocationTS({
      holdings: [
        { symbol: "NIFTY50", asset_class: "stock", current_value: "80000.00" },
        { symbol: "GILT", asset_class: "bond", current_value: "15000.00" },
        { symbol: "SGB", asset_class: "gold", current_value: "5000.00" },
      ],
      monthly_investment_surplus: "20000.00",
    });

    const aa = res.asset_allocation;
    expect(aa.target_source).toBe("DEFAULT_BALANCED");
    expect(aa.rebalance_summary.total_buy_inr).toBe("20000.00");
    expect(aa.rebalance_summary.total_sell_inr).toBe("20000.00");
    expect(aa.rebalance_summary.net_cashflow_inr).toBe("0.00");

    const inflow = aa.inflow_only_rebalance;
    expect(inflow.applicable).toBe(true);
    expect(inflow.post_inflow_portfolio_value).toBe("120000.00");
    expect(inflow.allocations.find((a) => a.sleeve === "equity")).toBeUndefined();
    expect(inflow.post_inflow_total_drift_abs_pct).toBeLessThan(inflow.pre_inflow_total_drift_abs_pct);
    expect(inflow.drift_reduction_pct).toBeGreaterThan(0);

    // Non-100% target normalization with Hamilton exact paise distribution
    const normRes = executeRiskAllocationTS({
      holdings: [{ symbol: "EQ", asset_class: "equity", current_value: "100.00" }],
      target_allocation: { equity: 1, debt_bonds: 1, bullion: 1 },
      monthly_investment_surplus: "100.00",
    });
    expect(normRes.asset_allocation.targets_normalized).toBe(true);
    expect(normRes.asset_allocation.rebalance_summary.net_cashflow_inr).toBe("0.00");
  });

  it("computes Sharpe, Sortino, Max Drawdown, Calmar, VaR 95%, and CVaR 95%", () => {
    const res = executeRiskAllocationTS({
      holdings: [{ symbol: "NIFTY", asset_class: "equity", current_value: 100000 }],
      valuation_series: [
        { date: "2025-01-01", value: 100000 },
        { date: "2025-02-01", value: 120000 },
        { date: "2025-03-01", value: 90000 },
        { date: "2025-04-01", value: 110000 },
      ],
    });
    const m = res.risk_adjusted_metrics;
    expect(m.metrics_available).toBe(true);
    expect(m.observation_count).toBe(3);
    expect(m.max_drawdown_pct).toBe(25);
    expect(m.max_drawdown_peak_index).toBe(1);
    expect(m.max_drawdown_trough_index).toBe(2);
    expect(m.max_drawdown_peak_date).toBe("2025-02-01");
    expect(m.max_drawdown_trough_date).toBe("2025-03-01");
    expect(m.cvar_95_pct!).toBeLessThanOrEqual(m.historical_var_95_pct!);

    // Rejects negative surplus strictly
    expect(() =>
      executeRiskAllocationTS({ holdings: [], monthly_investment_surplus: -100 })
    ).toThrow(InvalidMoneyError);
  });

  it("achieves exact output parity with Python RiskAllocationEngine", () => {
    const payload = {
      currency: "INR",
      holdings: [
        { symbol: "TCS", asset_class: "equity", quantity: 100, current_price: 4125.5 },
        { symbol: "INFY", asset_class: "equity", quantity: 120, current_price: 1650.25 },
        { symbol: "HDFCBANK", asset_class: "equity", current_value: "185000.00" },
        { symbol: "GILT_MF", asset_class: "debt", current_value: "145000.00" },
        { symbol: "SGB2029", asset_class: "bullion", current_value: "75000.00" },
        { symbol: "LIQUID", asset_class: "cash", current_value: "42000.00" },
        { symbol: "BTC", asset_class: "crypto", current_value: "25000.00" },
      ],
      target_allocation: { equity: 55, debt_bonds: 25, bullion: 10, crypto: 5, cash: 5 },
      monthly_investment_surplus: "45000.00",
      return_series: [0.021, -0.014, 0.032, 0.008, -0.028, 0.019, 0.011, -0.009, 0.025, 0.017, -0.012, 0.029],
      periods_per_year: 12,
      risk_free_rate: 0.065,
    };

    const tsResult = executeRiskAllocationTS(payload);
    const pyScript = [
      "import json",
      "from calculation_engine.modules.risk_allocation_engine import RiskAllocationEngine",
      `payload = json.loads(${JSON.stringify(JSON.stringify(payload))})`,
      "print(json.dumps(RiskAllocationEngine().calculate(payload)))",
    ].join("\n");

    const rawPy = execFileSync("node", [path.resolve(process.cwd(), "scripts/runPython.mjs"), "-"], {
      input: pyScript,
      encoding: "utf8",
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
    const pyResult = JSON.parse(rawPy.trim());

    expect(tsResult).toEqual(pyResult);
  });
});
