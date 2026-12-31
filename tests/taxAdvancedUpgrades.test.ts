import { describe, it, expect } from "vitest";
import {
  SURCHARGE_TIERS,
  ADVANCE_TAX_INSTALLMENTS,
  calculateSurchargeWithMarginalRelief,
  calculateAdvanceTaxSchedule,
  analyzeTaxGainHarvesting,
  solveRegimeBreakevenDeductions,
} from "@/utils/taxRules";
import { callPythonAfceAsgi } from "./helpers/pythonAfceTestBridge";

describe("TypeScript TaxRules Upgrades (Surcharge, Sec 234C, Tax-Gain Harvesting, Breakeven Solver)", () => {
  it("computes statutory surcharge tiers, 15% Equity 111A/112A cap, and marginal relief", () => {
    expect(SURCHARGE_TIERS).toHaveLength(5);

    // 51L normal income under New Regime AY 2027-28 -> Marginal Relief reduces surcharge to 70,000
    const res51L = calculateSurchargeWithMarginalRelief({
      taxableIncome: 5_100_000,
      isNewRegime: true,
      assessmentYear: "2027-2028",
    });
    expect(res51L.normalSurchargeRate).toBe(0.1);
    expect(res51L.surchargeMarginalRelief).toBe(41_000);
    expect(res51L.surcharge).toBe(70_000);

    // >2Cr-5Cr with normal income 2.5Cr (25%) and equity STCG/LTCG 1Cr (capped at 15%)
    const res35Cr = calculateSurchargeWithMarginalRelief({
      taxableIncome: 35_000_000,
      normalIncome: 25_000_000,
      equityStcgIncome: 5_000_000,
      equityLtcgTaxable: 5_000_000,
      isNewRegime: true,
      assessmentYear: "2027-2028",
    });
    expect(res35Cr.normalSurchargeRate).toBe(0.25);
    expect(res35Cr.equitySurchargeRate).toBe(0.15);
    expect(res35Cr.capApplied).toBe(true);
    expect(res35Cr.equitySpecialTax).toBe(1_625_000);

    // >5Cr: Old Regime 37% vs New Regime 25% cap, Equity still capped at 15%
    const old6Cr = calculateSurchargeWithMarginalRelief({
      taxableIncome: 70_000_000,
      normalIncome: 60_000_000,
      equityStcgIncome: 10_000_000,
      isNewRegime: false,
      assessmentYear: "2027-2028",
    });
    const new6Cr = calculateSurchargeWithMarginalRelief({
      taxableIncome: 70_000_000,
      normalIncome: 60_000_000,
      equityStcgIncome: 10_000_000,
      isNewRegime: true,
      assessmentYear: "2027-2028",
    });
    expect(old6Cr.normalSurchargeRate).toBe(0.37);
    expect(old6Cr.equitySurchargeRate).toBe(0.15);
    expect(new6Cr.normalSurchargeRate).toBe(0.25);
    expect(new6Cr.equitySurchargeRate).toBe(0.15);
    expect(old6Cr.surcharge).toBeGreaterThan(new6Cr.surcharge);
  });

  it("computes Sec 234C advance tax quarterly schedule and exempts later-quarter capital gains", () => {
    expect(ADVANCE_TAX_INSTALLMENTS.map((q) => q.cumulativePct)).toEqual([0.15, 0.45, 0.75, 1.0]);

    // Below 10,000 net tax -> not applicable
    const exempt = calculateAdvanceTaxSchedule({
      netTaxPayable: 25_000,
      tdsTcsPaid: 18_000,
      assessmentYear: "2027-2028",
    });
    expect(exempt.isAdvanceTaxApplicable).toBe(false);
    expect(exempt.totalInterest234c).toBe(0);

    // Standard shortfall: 100,000 net tax -> Q1 5k short (150), Q2 15k short (450), Q3 0, Q4 10k short (100)
    const std = calculateAdvanceTaxSchedule({
      netTaxPayable: 120_000,
      tdsTcsPaid: 20_000,
      advanceTaxPaidByQuarter: { Q1: 10_000, Q2: 20_000, Q3: 45_000, Q4: 15_000 },
      assessmentYear: "2027-2028",
    });
    expect(std.netTaxPayable).toBe(100_000);
    expect(std.quarters[0].interest234c).toBe(150);
    expect(std.quarters[1].interest234c).toBe(450);
    expect(std.quarters[2].interest234c).toBe(0);
    expect(std.quarters[3].interest234c).toBe(100);
    expect(std.totalInterest234c).toBe(700);

    // Q3 Capital Gains exempted from Q1/Q2 penalty
    const cgExempt = calculateAdvanceTaxSchedule({
      netTaxPayable: 160_000,
      capitalGainsTaxByQuarter: { Q3: 60_000 },
      advanceTaxPaidByQuarter: { Q1: 15_000, Q2: 30_000, Q3: 75_000, Q4: 40_000 },
      assessmentYear: "2027-2028",
    });
    expect(cgExempt.quarters[0].cumulativeRequired).toBe(15_000);
    expect(cgExempt.quarters[1].cumulativeRequired).toBe(45_000);
    expect(cgExempt.quarters[2].cumulativeRequired).toBe(120_000);
    expect(cgExempt.totalInterest234c).toBe(0);
  });

  it("identifies Sec 112A tax-gain harvesting units and future tax saved", () => {
    const res = analyzeTaxGainHarvesting({
      assessmentYear: "2027-2028",
      referenceDate: "2027-02-15",
      realizedEquityLtcg: 25_000,
      unrealizedHoldings: [
        {
          id: "h1",
          symbol: "TCS",
          assetClass: "equity",
          buyDate: "2025-01-01",
          quantity: 500,
          investedAmount: 1_000_000,
          currentValue: 1_200_000,
        },
        {
          id: "h2",
          symbol: "SHORTTERM",
          assetClass: "equity",
          buyDate: "2026-10-01",
          quantity: 100,
          investedAmount: 100_000,
          currentValue: 130_000,
        },
      ],
    });

    expect(res.remainingLtcgExemption).toBe(100_000);
    expect(res.tax_free_gain_harvestable).toBe(100_000);
    expect(res.future_tax_saved).toBe(12_500);
    expect(res.opportunities).toHaveLength(1);
    expect(res.opportunities[0].unitsToHarvest).toBe(250);
    expect(res.opportunities[0].sellValueToHarvest).toBe(600_000);
  });

  it("solves exact Old vs New regime breakeven deductions and handles always-better cases", () => {
    const res12L = solveRegimeBreakevenDeductions({
      grossIncome: 1_200_000,
      assessmentYear: "2027-2028",
    });
    expect(res12L.status).toBe("NEW_ALWAYS_BETTER");
    expect(res12L.breakeven_total_deductions).toBeNull();

    const res20L = solveRegimeBreakevenDeductions({
      grossIncome: 2_000_000,
      assessmentYear: "2027-2028",
    });
    expect(res20L.status).toBe("SOLVED");
    expect(res20L.breakeven_total_deductions).toBeCloseTo(758333.33, 1);

    const resOld = solveRegimeBreakevenDeductions({
      grossIncome: 1_500_000,
      assessmentYear: "2027-2028",
      customOverride: { oldRegime: { standardDeduction: 800_000 } },
    });
    expect(resOld.status).toBe("OLD_ALWAYS_BETTER");
    expect(resOld.breakeven_total_deductions).toBeNull();
  });

  it("includes special-rate STCG/LTCG in Sec 87A total-income threshold and excludes special-rate income from rebate parity via Python AFCE", async () => {
    type PyTaxSpecialRes = {
      specialRateIncomeExcludedFrom87a?: number;
      newRegime: {
        baseIncomeTax: number;
        section87aRebate: number;
        taxAfterRebate: number;
      };
    };
    // Combined total income = 9L (normal) + 2L (STCG 111A) = 11L <= 12L -> full 30k rebate on normal slab tax
    const under = await callPythonAfceAsgi<PyTaxSpecialRes>("/api/py/calculations/tax/regimes", {
      gross_income: 975_000,
      special_rate_income: 200_000,
      assessment_year: "2026-2027",
    });
    expect(under.specialRateIncomeExcludedFrom87a).toBe(200_000);
    expect(under.newRegime.baseIncomeTax).toBe(30_000);
    expect(under.newRegime.section87aRebate).toBe(30_000);
    expect(under.newRegime.taxAfterRebate).toBe(0);

    // Combined total income = 10L (normal) + 3L (STCG 111A) = 13L > 12L -> zero 87A rebate on 40k normal tax
    const over = await callPythonAfceAsgi<PyTaxSpecialRes>("/api/py/calculations/tax/regimes", {
      gross_income: 1_075_000,
      special_rate_income: 300_000,
      assessment_year: "2026-2027",
    });
    expect(over.specialRateIncomeExcludedFrom87a).toBe(300_000);
    expect(over.newRegime.baseIncomeTax).toBe(40_000);
    expect(over.newRegime.section87aRebate).toBe(0);
    expect(over.newRegime.taxAfterRebate).toBe(40_000);
  });
});
