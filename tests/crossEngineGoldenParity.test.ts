import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { roundMoney } from "@/utils/money";
import { calculateFdMaturityTS, compoundingPeriodsPerYear } from "@/lib/engine/fixedIncomeEngine";
import { executeNetWorthTS, executeTaxRegimesTS } from "@/lib/engine/embeddedEngine";
import { forecastWealthScenariosTS } from "@/lib/engine/wealthForecastEngine";
import { calculateProgressiveSlabTax, resolveTaxYearPreset } from "@/utils/taxRules";

const CORPUS_PATH = path.resolve(process.cwd(), "tests/fixtures/cross_engine_golden_corpus.json");
const corpus = JSON.parse(fs.readFileSync(CORPUS_PATH, "utf8"));

describe("Cross-Engine Golden Corpus & Property-Based Parity (TypeScript)", () => {
  it("matches shared ROUND_HALF_UP golden vectors", () => {
    for (const v of corpus.rounding_half_up) {
      expect(roundMoney(v.input)).toBe(v.expected);
    }
  });

  it("matches shared Tax Regime golden vectors across AY 2025-26 and AY 2027-28", () => {
    for (const tc of corpus.tax_regimes) {
      const res = executeTaxRegimesTS(tc.inputs);
      if (tc.expected.new_taxable_income !== undefined) {
        expect(res.newRegime.taxableIncome, tc.name).toBe(tc.expected.new_taxable_income);
      }
      if (tc.expected.new_total_tax !== undefined) {
        expect(res.newRegime.totalTax, tc.name).toBe(tc.expected.new_total_tax);
      }
      if (tc.expected.old_taxable_income !== undefined) {
        expect(res.oldRegime.taxableIncome, tc.name).toBe(tc.expected.old_taxable_income);
      }
      if (tc.expected.recommended_regime !== undefined) {
        expect(res.recommendedRegime, tc.name).toBe(tc.expected.recommended_regime);
      }
    }
  });

  it("matches shared Fixed Deposit compounding & leap-year golden vectors", () => {
    for (const fd of corpus.fixed_income_fd) {
      const res = calculateFdMaturityTS(
        fd.principal,
        fd.rate_pct,
        fd.tenure_days,
        fd.compounding_per_year,
        null,
        0,
        fd.payout_method
      );
      expect(res.maturity_value, fd.name).toBe(fd.expected_maturity);
      expect(res.interest_earned, fd.name).toBe(fd.expected_interest);
      if (fd.expected_total_payout !== undefined) {
        expect(res.total_payout_received, fd.name).toBe(fd.expected_total_payout);
      }
    }
    expect(compoundingPeriodsPerYear("QUARTERLY")).toBe(4);
    expect(compoundingPeriodsPerYear("MONTHLY")).toBe(12);
  });

  it("matches shared Net Worth golden vectors including negative overdraft balances and INR/USD crypto policies", () => {
    for (const nw of corpus.net_worth) {
      const res = executeNetWorthTS(nw.inputs);
      expect(Number(res.total_assets), nw.name).toBe(nw.expected.total_assets);
      expect(Number(res.total_liabilities), nw.name).toBe(nw.expected.total_liabilities);
      expect(Number(res.net_worth), nw.name).toBe(nw.expected.net_worth);
      if (nw.expected.currency_policy !== undefined) {
        expect(res.currency_policy, nw.name).toBe(nw.expected.currency_policy);
      }
      if (nw.expected.net_worth_inr_only !== undefined) {
        expect(Number(res.net_worth_inr_only), nw.name).toBe(nw.expected.net_worth_inr_only);
      }
      if (nw.expected.net_worth_consolidated_inr !== undefined) {
        expect(Number(res.net_worth_consolidated_inr), nw.name).toBe(nw.expected.net_worth_consolidated_inr);
      }
      if (nw.expected.calculation_status !== undefined) {
        expect(res.calculation_status, nw.name).toBe(nw.expected.calculation_status);
      }
    }
  });

  it("satisfies deterministic property-based invariants for rounding, tax monotonicity, FD compounding, and net worth", () => {
    let seed = 20261223;
    const nextRand = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };

    for (let i = 0; i < 200; i++) {
      const raw = (nextRand() * 2 - 1) * 1_000_000;
      const rPos = roundMoney(raw);
      const rNeg = roundMoney(-raw);
      expect(rPos + rNeg).toBe(0);
      expect(Number.isFinite(rPos)).toBe(true);

      const g1 = Math.floor(nextRand() * 4_000_000);
      const g2 = g1 + Math.floor(nextRand() * 1_000_000) + 1;
      const t1 = executeTaxRegimesTS({ gross_income: g1, assessment_year: "2027-2028" });
      const t2 = executeTaxRegimesTS({ gross_income: g2, assessment_year: "2027-2028" });
      expect(t2.newRegime.totalTax).toBeGreaterThanOrEqual(t1.newRegime.totalTax);
      expect(t2.oldRegime.totalTax).toBeGreaterThanOrEqual(t1.oldRegime.totalTax);

      const principal = Math.round(nextRand() * 5_000_000) + 1000;
      const rate = Math.round(nextRand() * 1200) / 100 + 1;
      const days = Math.floor(nextRand() * 1825) + 30;
      const cumFd = calculateFdMaturityTS(principal, rate, days, 4, null, 0, "CUMULATIVE");
      const payFd = calculateFdMaturityTS(principal, rate, days, 4, null, 0, "MONTHLY_PAYOUT");
      expect(cumFd.maturity_value).toBeGreaterThanOrEqual(payFd.maturity_value);

      const cash = roundMoney((nextRand() * 2 - 0.5) * 500_000);
      const debt = roundMoney(nextRand() * 300_000);
      const nw = executeNetWorthTS({
        accounts: [
          { name: "Main", type: "Savings", classification: "asset", balance: cash },
          { name: "Card", type: "Credit Card", classification: "liability", balance: debt },
        ],
      });
      expect(roundMoney(Number(nw.total_assets) - Number(nw.total_liabilities))).toBe(Number(nw.net_worth));
    }

    // Phase 5/6 regression: BigInt ROUND_HALF_UP in wealthForecastEngine & taxRules policy parity
    const wf = forecastWealthScenariosTS({
      current_net_worth: 1.005,
      monthly_surplus: 0,
      years: 1,
    });
    expect(wf.summary.current_net_worth).toBe(1.01);

    const ay27 = resolveTaxYearPreset("2027-2028");
    expect(ay27.isAdvisoryOnly).toBe(true);
    expect(ay27.statutoryVerificationStatus).toBe("PENDING_EXTERNAL_CA_REVIEW");
    expect(ay27.rules.debtMutualFunds?.taxTreatment).toBe("SLAB_RATE");
    expect(ay27.rules.fnoDerivatives?.taxTreatment).toBe("SLAB_RATE");
    expect(calculateProgressiveSlabTax(600000, ay27.rules.newRegime.slabs)).toBe(10000);
  });
});
