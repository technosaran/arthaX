import { describe, expect, it } from "vitest";
import {
  calculateNetWorth,
  calculateTaxHarvesting,
  verifyStatementChecksum,
} from "../mobile/src/engine/afceCore";

describe("Mobile AFCE Core Integrity", () => {
  it("never injects hardcoded bullion or fake savings/burn figures when calculating net worth", () => {
    const res = calculateNetWorth(
      [
        {
          id: "a1",
          user_id: "u1",
          name: "Savings",
          institution: "HDFC",
          type: "SAVINGS",
          current_balance: 50000,
          currency: "INR",
          is_active: true,
          updated_at: "2026-11-29",
        },
        {
          id: "a2",
          user_id: "u1",
          name: "Overdraft",
          institution: "ICICI",
          type: "CURRENT",
          current_balance: -5000,
          currency: "INR",
          is_active: true,
          updated_at: "2026-11-29",
        },
      ],
      [],
      [],
      [],
      []
    );

    expect(res.liquidCash).toBe(45000);
    expect(res.investmentsTotal).toBe(0);
    expect(res.netWorth).toBe(45000);
    expect(res.monthlySavingsRate).toBe(0);
    expect(res.monthlyBurnRate).toBe(0);
    expect(res.projectedRunwayDays).toBe(0);
  });

  it("defaults realized LTCG/STCG to 0 instead of hardcoded figures and checks mutual funds for harvesting", () => {
    const res = calculateTaxHarvesting(
      [
        {
          id: "s1",
          symbol: "TCS",
          name: "TCS Ltd",
          quantity: 10,
          avgPrice: 4000,
          ltp: 3500,
          currentValue: 35000,
          totalPnl: -5000,
          pnlPercentage: -12.5,
          dayChangePercentage: 0,
        },
      ],
      [
        {
          id: "m1",
          fundName: "Nifty 50 Index",
          amfiCode: "120716",
          investedValue: 20000,
          currentValue: 18000,
          pnl: -2000,
          xirr: -10,
          nav: 180,
          folioNumber: "12345",
        },
      ]
    );

    expect(res.ltcgRealized).toBe(0);
    expect(res.stcgRealized).toBe(0);
    expect(res.estimatedTaxPayable).toBe(0);
    expect(res.taxLossHarvestingPotential).toBe(7000);
    expect(res.harvestingCandidates).toHaveLength(2);
  });

  it("validates statement balance equation deterministically", () => {
    const balanced = verifyStatementChecksum(10000, 15000, 8000, 3000);
    expect(balanced.isBalanced).toBe(true);
    expect(balanced.variance).toBe(0);

    const broken = verifyStatementChecksum(10000, 14000, 8000, 3000);
    expect(broken.isBalanced).toBe(false);
    expect(broken.variance).toBe(1000);
  });
});
