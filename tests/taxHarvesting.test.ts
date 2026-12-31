import { describe, it, expect } from "vitest";
import { resolveTaxYearPreset } from "@/utils/taxRules";
import { callPythonAfceAsgi } from "./helpers/pythonAfceTestBridge";

describe("Union Budget 2024 Indian Capital Gains & Tax-Loss Harvesting Engine", () => {
  const rules = resolveTaxYearPreset("2025-26").rules;
  const LTCG_EXEMPTION_LIMIT = rules.equity.ltcgExemptionLimit; // ₹1.25 Lakh under revised Section 112A
  const EQUITY_LTCG_RATE = rules.equity.ltcgRate; // 12.5%
  const EQUITY_STCG_RATE = rules.equity.stcgRate; // 20% flat under Section 111A

  it("applies the revised ₹1.25 Lakh exemption limit for Equity LTCG via Python AFCE", async () => {
    const res1 = await callPythonAfceAsgi<{
      realized: { equityLtcgTax: number; equityLtcgTaxable: number };
    }>("/api/py/calculations/tax", {
      assessment_year: "2025-26",
      realized_trades: [
        { asset_class: "EQUITY", gain: 100000, buy_date: "2023-01-01", sell_date: "2025-05-01" },
      ],
    });
    expect(LTCG_EXEMPTION_LIMIT).toBe(125000);
    expect(res1.realized.equityLtcgTaxable).toBe(0);
    expect(res1.realized.equityLtcgTax).toBe(0);

    const res2 = await callPythonAfceAsgi<{
      realized: { equityLtcgTax: number; equityLtcgTaxable: number };
    }>("/api/py/calculations/tax", {
      assessment_year: "2025-26",
      realized_trades: [
        { asset_class: "EQUITY", gain: 225000, buy_date: "2023-01-01", sell_date: "2025-05-01" },
      ],
    });
    expect(res2.realized.equityLtcgTaxable).toBe(100000);
    expect(res2.realized.equityLtcgTax).toBe(100000 * EQUITY_LTCG_RATE);
  });

  it("applies the flat 20% tax rate on Equity STCG via Python AFCE", async () => {
    const res = await callPythonAfceAsgi<{
      realized: { equityStcgTax: number };
    }>("/api/py/calculations/tax", {
      assessment_year: "2025-26",
      realized_trades: [
        { asset_class: "EQUITY", gain: 50000, buy_date: "2025-01-01", sell_date: "2025-05-01" },
      ],
    });
    expect(res.realized.equityStcgTax).toBe(50000 * EQUITY_STCG_RATE);
  });

  it("identifies tax-loss harvesting opportunities on unrealized losses via Python AFCE", async () => {
    const res = await callPythonAfceAsgi<{
      totalHarvestableLoss: number;
      harvestingOpportunities: Array<{ symbol: string; gainType: string }>;
    }>("/api/py/calculations/tax", {
      assessment_year: "2025-26",
      unrealized_holdings: [
        {
          id: "stk-1",
          symbol: "TATAMOTORS",
          asset_class: "equity",
          invested_amount: 100000,
          current_value: 75000,
          holding_days: 120,
        },
        {
          id: "stk-2",
          symbol: "HDFCBANK",
          asset_class: "equity",
          invested_amount: 200000,
          current_value: 240000,
          holding_days: 450,
        },
        {
          id: "stk-3",
          symbol: "INFY",
          asset_class: "equity",
          invested_amount: 150000,
          current_value: 120000,
          holding_days: 457,
        },
      ],
    });

    expect(res.harvestingOpportunities).toHaveLength(2);
    expect(res.totalHarvestableLoss).toBe(55000);
    expect(res.harvestingOpportunities.find((c) => c.symbol === "TATAMOTORS")?.gainType).toBe("STCG");
    expect(res.harvestingOpportunities.find((c) => c.symbol === "INFY")?.gainType).toBe("LTCG");
  });
});
