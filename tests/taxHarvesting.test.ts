import { describe, it, expect } from "vitest";
import { resolveTaxYearPreset } from "@/utils/taxRules";
import { calculateTaxHarvesting } from "../mobile/src/engine/afceCore";

describe("Union Budget 2024 Indian Capital Gains & Tax-Loss Harvesting Engine", () => {
  const rules = resolveTaxYearPreset("2025-26").rules;
  const LTCG_EXEMPTION_LIMIT = rules.equity.ltcgExemptionLimit; // ₹1.25 Lakh under revised Section 112A
  const EQUITY_LTCG_RATE = rules.equity.ltcgRate; // 12.5%
  const EQUITY_STCG_RATE = rules.equity.stcgRate; // 20% flat under Section 111A

  it("applies the revised ₹1.25 Lakh exemption limit for Equity LTCG via real engine", () => {
    const res1 = calculateTaxHarvesting(
      [],
      [],
      {
        realizedTrades: [
          { assetClass: "EQUITY", gain: 100000, acquisitionDate: "2023-01-01", saleDate: "2025-05-01" },
        ],
      },
      { referenceDate: "2025-06-01" }
    );
    expect(res1.ltcgExemptionLimit).toBe(LTCG_EXEMPTION_LIMIT);
    expect(res1.ltcgTaxable).toBe(0);
    expect(res1.taxBreakdown?.equityLtcgTax).toBe(0);

    const res2 = calculateTaxHarvesting(
      [],
      [],
      {
        realizedTrades: [
          { assetClass: "EQUITY", gain: 225000, acquisitionDate: "2023-01-01", saleDate: "2025-05-01" },
        ],
      },
      { referenceDate: "2025-06-01" }
    );
    expect(res2.ltcgTaxable).toBe(100000);
    expect(res2.taxBreakdown?.equityLtcgTax).toBe(100000 * EQUITY_LTCG_RATE); // 12.5% of ₹1,00,000 = ₹12,500
  });

  it("applies the flat 20% tax rate on Equity STCG via real engine", () => {
    const res = calculateTaxHarvesting(
      [],
      [],
      {
        realizedTrades: [
          { assetClass: "EQUITY", gain: 50000, acquisitionDate: "2025-01-01", saleDate: "2025-05-01" },
        ],
      },
      { referenceDate: "2025-06-01" }
    );
    expect(res.taxBreakdown?.equityStcgTax).toBe(50000 * EQUITY_STCG_RATE); // 20% of ₹50,000 = ₹10,000
  });

  it("identifies tax-loss harvesting opportunities on unrealized losses via real calculateTaxHarvesting", () => {
    const res = calculateTaxHarvesting(
      [
        {
          id: "stk-1",
          symbol: "TATAMOTORS",
          name: "Tata Motors",
          quantity: 100,
          avgPrice: 1000,
          ltp: 750,
          currentValue: 75000,
          totalPnl: -25000,
          pnlPercentage: -25,
          dayChangePercentage: 0,
          holdingDays: 120,
          purchaseDate: "2025-02-01",
        },
        {
          id: "stk-2",
          symbol: "HDFCBANK",
          name: "HDFC Bank",
          quantity: 100,
          avgPrice: 2000,
          ltp: 2400,
          currentValue: 240000,
          totalPnl: 40000,
          pnlPercentage: 20,
          dayChangePercentage: 0,
          holdingDays: 450,
          purchaseDate: "2024-01-01",
        },
        {
          id: "stk-3",
          symbol: "INFY",
          name: "Infosys",
          quantity: 100,
          avgPrice: 1500,
          ltp: 1200,
          currentValue: 120000,
          totalPnl: -30000,
          pnlPercentage: -20,
          dayChangePercentage: 0,
          holdingDays: 457,
          purchaseDate: "2024-03-01",
        },
      ],
      [],
      undefined,
      { referenceDate: "2025-06-01" }
    );

    expect(res.confirmedHarvestingCandidates).toHaveLength(2);
    expect(res.confirmedHarvestingLoss).toBe(55000);
    expect(res.confirmedHarvestingCandidates?.find((c) => c.name === "TATAMOTORS")?.holdingPeriodStatus).toBe("SHORT_TERM");
    expect(res.confirmedHarvestingCandidates?.find((c) => c.name === "INFY")?.holdingPeriodStatus).toBe("LONG_TERM");
  });
});
