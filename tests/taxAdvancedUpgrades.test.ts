import { describe, it, expect } from "vitest";
import { callPythonAfceAsgi, callPythonAfceFn } from "./helpers/pythonAfceTestBridge";

describe("Python AFCE TaxEngine Upgrades (Surcharge, Sec 234C, Tax-Gain Harvesting, Breakeven Solver)", () => {
  it("computes statutory surcharge tiers, 15% Equity 111A/112A cap, and marginal relief via Python AFCE", async () => {
    type SurchargeResult = {
      normalSurchargeRate: number;
      equitySurchargeRate: number;
      surchargeMarginalRelief: number;
      surcharge: number;
      capApplied: boolean;
      equitySpecialTax: number;
    };

    // 51L normal income under New Regime AY 2027-28 -> Marginal Relief reduces surcharge to 70,000
    const res51L = await callPythonAfceFn<SurchargeResult>("tax_surcharge", {
      taxable_income: 5_100_000,
      is_new_regime: true,
      assessment_year: "2027-2028",
    });
    expect(res51L.normalSurchargeRate).toBe(0.1);
    expect(res51L.surchargeMarginalRelief).toBe(41_000);
    expect(res51L.surcharge).toBe(70_000);

    // >2Cr-5Cr with normal income 2.5Cr (25%) and equity STCG/LTCG 1Cr (capped at 15%)
    const res35Cr = await callPythonAfceFn<SurchargeResult>("tax_surcharge", {
      taxable_income: 35_000_000,
      normal_income: 25_000_000,
      equity_stcg_income: 5_000_000,
      equity_ltcg_taxable: 5_000_000,
      is_new_regime: true,
      assessment_year: "2027-2028",
    });
    expect(res35Cr.normalSurchargeRate).toBe(0.25);
    expect(res35Cr.equitySurchargeRate).toBe(0.15);
    expect(res35Cr.capApplied).toBe(true);
    expect(res35Cr.equitySpecialTax).toBe(1_625_000);

    // >5Cr: Old Regime 37% vs New Regime 25% cap, Equity still capped at 15%
    const [old6Cr, new6Cr] = await Promise.all([
      callPythonAfceFn<SurchargeResult>("tax_surcharge", {
        taxable_income: 70_000_000,
        normal_income: 60_000_000,
        equity_stcg_income: 10_000_000,
        is_new_regime: false,
        assessment_year: "2027-2028",
      }),
      callPythonAfceFn<SurchargeResult>("tax_surcharge", {
        taxable_income: 70_000_000,
        normal_income: 60_000_000,
        equity_stcg_income: 10_000_000,
        is_new_regime: true,
        assessment_year: "2027-2028",
      }),
    ]);
    expect(old6Cr.normalSurchargeRate).toBe(0.37);
    expect(old6Cr.equitySurchargeRate).toBe(0.15);
    expect(new6Cr.normalSurchargeRate).toBe(0.25);
    expect(new6Cr.equitySurchargeRate).toBe(0.15);
    expect(old6Cr.surcharge).toBeGreaterThan(new6Cr.surcharge);
  });

  it("computes Sec 234C advance tax quarterly schedule and exempts later-quarter capital gains via Python AFCE", async () => {
    type AdvanceResult = {
      isAdvanceTaxApplicable: boolean;
      netTaxPayable: number;
      totalInterest234c: number;
      quarters: Array<{ cumulativeRequired: number; cumulativePercent: number; interest234c: number }>;
    };

    const exempt = await callPythonAfceFn<AdvanceResult>("tax_advance", {
      net_tax_payable: 25_000,
      tds_tcs_paid: 18_000,
      assessment_year: "2027-2028",
    });
    expect(exempt.isAdvanceTaxApplicable).toBe(false);
    expect(exempt.totalInterest234c).toBe(0);

    const std = await callPythonAfceFn<AdvanceResult>("tax_advance", {
      net_tax_payable: 120_000,
      tds_tcs_paid: 20_000,
      advance_tax_paid_by_quarter: { Q1: 10_000, Q2: 20_000, Q3: 45_000, Q4: 15_000 },
      assessment_year: "2027-2028",
    });
    expect(std.quarters.map((q) => q.cumulativePercent)).toEqual([15, 45, 75, 100]);
    expect(std.netTaxPayable).toBe(100_000);
    expect(std.quarters[0].interest234c).toBe(150);
    expect(std.quarters[1].interest234c).toBe(450);
    expect(std.quarters[2].interest234c).toBe(0);
    expect(std.quarters[3].interest234c).toBe(100);
    expect(std.totalInterest234c).toBe(700);

    const cgExempt = await callPythonAfceFn<AdvanceResult>("tax_advance", {
      net_tax_payable: 160_000,
      capital_gains_tax_by_quarter: { Q3: 60_000 },
      advance_tax_paid_by_quarter: { Q1: 15_000, Q2: 30_000, Q3: 75_000, Q4: 40_000 },
    });
    expect(cgExempt.quarters[0].cumulativeRequired).toBe(15_000);
    expect(cgExempt.quarters[1].cumulativeRequired).toBe(45_000);
    expect(cgExempt.quarters[2].cumulativeRequired).toBe(120_000);
    expect(cgExempt.totalInterest234c).toBe(0);
  });

  it("identifies Sec 112A tax-gain harvesting units and future tax saved via Python AFCE", async () => {
    const res = await callPythonAfceFn<{
      remainingLtcgExemption: number;
      tax_free_gain_harvestable: number;
      future_tax_saved: number;
      opportunities: Array<{ unitsToHarvest: number; sellValueToHarvest: number }>;
    }>("tax_gain_harvesting", {
      assessment_year: "2027-2028",
      eval_date: "2027-02-15",
      realized_equity_ltcg: 25_000,
      unrealized_holdings: [
        {
          id: "h1",
          symbol: "TCS",
          asset_class: "equity",
          buy_date: "2025-01-01",
          quantity: 500,
          invested_amount: 1_000_000,
          current_value: 1_200_000,
        },
        {
          id: "h2",
          symbol: "SHORTTERM",
          asset_class: "equity",
          buy_date: "2026-10-01",
          quantity: 100,
          invested_amount: 100_000,
          current_value: 130_000,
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

  it("solves exact Old vs New regime breakeven deductions via Python AFCE", async () => {
    type BreakevenResult = {
      status: string;
      breakeven_total_deductions: number | null;
    };

    const res12L = await callPythonAfceFn<BreakevenResult>("tax_breakeven", {
      gross_income: 1_200_000,
      assessment_year: "2027-2028",
    });
    expect(res12L.status).toBe("NEW_ALWAYS_BETTER");
    expect(res12L.breakeven_total_deductions).toBeNull();

    const res20L = await callPythonAfceFn<BreakevenResult>("tax_breakeven", {
      gross_income: 2_000_000,
      assessment_year: "2027-2028",
    });
    expect(res20L.status).toBe("SOLVED");
    expect(res20L.breakeven_total_deductions).toBeCloseTo(758333.33, 1);

    const resOld = await callPythonAfceFn<BreakevenResult>("tax_breakeven", {
      gross_income: 1_500_000,
      assessment_year: "2027-2028",
      custom_rules: { oldRegime: { standardDeduction: 800_000 } },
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
