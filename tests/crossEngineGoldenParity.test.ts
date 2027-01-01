import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { roundMoney } from "@/utils/money";
import { resolveTaxYearPreset } from "@/utils/taxRules";
import { callPythonAfceAsgi, callPythonAfceBatchSync, callPythonAfceFn } from "./helpers/pythonAfceTestBridge";

const CORPUS_PATH = path.resolve(process.cwd(), "tests/fixtures/cross_engine_golden_corpus.json");
const corpus = JSON.parse(fs.readFileSync(CORPUS_PATH, "utf8"));

describe("Golden Corpus & Property-Based Verification (Web Precision + Python AFCE)", () => {
  it("matches shared ROUND_HALF_UP golden vectors", () => {
    for (const v of corpus.rounding_half_up) {
      expect(roundMoney(v.input)).toBe(v.expected);
    }
  });

  it("matches shared Tax Regime golden vectors across AY 2025-26 and AY 2027-28 via Python AFCE", async () => {
    for (const tc of corpus.tax_regimes) {
      const res = await callPythonAfceAsgi<{
        recommendedRegime: string;
        newRegime: { taxableIncome: number; totalTax: number };
        oldRegime: { taxableIncome: number };
      }>("/api/py/calculations/tax/regimes", tc.inputs);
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

  it("matches shared Fixed Deposit compounding & leap-year golden vectors via Python AFCE", async () => {
    for (const fd of corpus.fixed_income_fd) {
      const res = await callPythonAfceFn<{
        maturity_value: number;
        interest_earned: number;
        total_payout_received?: number;
      }>("fd_maturity", {
        principal: fd.principal,
        annual_rate_pct: fd.rate_pct,
        tenure_days: fd.tenure_days,
        compounding_frequency: fd.compounding_per_year,
        payout_method: fd.payout_method,
      });
      expect(res.maturity_value, fd.name).toBe(fd.expected_maturity);
      expect(res.interest_earned, fd.name).toBe(fd.expected_interest);
      if (fd.expected_total_payout !== undefined) {
        expect(res.total_payout_received, fd.name).toBe(fd.expected_total_payout);
      }
    }
    expect(await callPythonAfceFn("compounding_periods_per_year", { freq: "QUARTERLY" })).toBe(4);
    expect(await callPythonAfceFn("compounding_periods_per_year", { freq: "MONTHLY" })).toBe(12);
  });

  it("matches shared Net Worth golden vectors including negative overdraft balances and INR/USD crypto policies via Python AFCE", async () => {
    for (const nw of corpus.net_worth) {
      const res = await callPythonAfceAsgi<Record<string, unknown>>("/api/py/calculations/networth", nw.inputs);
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

  it("satisfies deterministic property-based invariants for rounding, tax monotonicity, FD compounding, and net worth in Python AFCE", async () => {
    let seed = 20261223;
    const nextRand = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };

    const requests: Parameters<typeof callPythonAfceBatchSync>[0] = [];
    const SAMPLES = 25;

    for (let i = 0; i < SAMPLES; i++) {
      const raw = (nextRand() * 2 - 1) * 1_000_000;
      const rPos = roundMoney(raw);
      const rNeg = roundMoney(-raw);
      expect(rPos + rNeg).toBe(0);
      expect(Number.isFinite(rPos)).toBe(true);

      const g1 = Math.floor(nextRand() * 4_000_000);
      const g2 = g1 + Math.floor(nextRand() * 1_000_000) + 1;
      requests.push({ kind: "asgi", method: "POST", path: "/api/py/calculations/tax/regimes", body: { gross_income: g1, assessment_year: "2027-2028" } });
      requests.push({ kind: "asgi", method: "POST", path: "/api/py/calculations/tax/regimes", body: { gross_income: g2, assessment_year: "2027-2028" } });

      const principal = Math.round(nextRand() * 5_000_000) + 1000;
      const rate = Math.round(nextRand() * 1200) / 100 + 1;
      const days = Math.floor(nextRand() * 1825) + 30;
      requests.push({ kind: "fn", fn: "fd_maturity", args: { principal, annual_rate_pct: rate, tenure_days: days, compounding_frequency: 4, payout_method: "CUMULATIVE" } });
      requests.push({ kind: "fn", fn: "fd_maturity", args: { principal, annual_rate_pct: rate, tenure_days: days, compounding_frequency: 4, payout_method: "MONTHLY_PAYOUT" } });

      const cash = roundMoney((nextRand() * 2 - 0.5) * 500_000);
      const debt = roundMoney(nextRand() * 300_000);
      requests.push({
        kind: "asgi",
        method: "POST",
        path: "/api/py/calculations/networth",
        body: {
          accounts: [
            { name: "Main", type: "Savings", classification: "asset", balance: cash },
            { name: "Card", type: "Credit Card", classification: "liability", balance: debt },
          ],
        },
      });
    }

    const results = callPythonAfceBatchSync(requests);
    expect(results).toHaveLength(SAMPLES * 5);

    for (let i = 0; i < SAMPLES; i++) {
      const baseIdx = i * 5;
      const r1Raw = results[baseIdx].data as Record<string, unknown>;
      const r2Raw = results[baseIdx + 1].data as Record<string, unknown>;
      const t1 = (r1Raw.data ?? r1Raw.result ?? r1Raw) as { newRegime: { totalTax: number }; oldRegime: { totalTax: number } };
      const t2 = (r2Raw.data ?? r2Raw.result ?? r2Raw) as { newRegime: { totalTax: number }; oldRegime: { totalTax: number } };
      expect(t2.newRegime.totalTax).toBeGreaterThanOrEqual(t1.newRegime.totalTax);
      expect(t2.oldRegime.totalTax).toBeGreaterThanOrEqual(t1.oldRegime.totalTax);

      const cumFd = results[baseIdx + 2].data as { maturity_value: number };
      const payFd = results[baseIdx + 3].data as { maturity_value: number };
      expect(cumFd.maturity_value).toBeGreaterThanOrEqual(payFd.maturity_value);

      const nwRaw = results[baseIdx + 4].data as { data: { total_assets: string; total_liabilities: string; net_worth: string } };
      const nw = nwRaw.data ?? nwRaw;
      expect(roundMoney(Number(nw.total_assets) - Number(nw.total_liabilities))).toBe(Number(nw.net_worth));
    }

    // Phase 5/6 regression: BigInt ROUND_HALF_UP & taxRules policy parity
    expect(roundMoney(1.005)).toBe(1.01);

    const ay27 = resolveTaxYearPreset("2027-2028");
    expect(ay27.isAdvisoryOnly).toBe(true);
    expect(ay27.statutoryVerificationStatus).toBe("PENDING_EXTERNAL_CA_REVIEW");
    expect(ay27.rules.debtMutualFunds?.taxTreatment).toBe("SLAB_RATE");
    expect(ay27.rules.fnoDerivatives?.taxTreatment).toBe("SLAB_RATE");
    const ay27RegimeCheck = await callPythonAfceAsgi<{ newRegime: { taxableIncome: number; baseIncomeTax: number } }>(
      "/api/py/calculations/tax/regimes",
      { gross_income: 675000, assessment_year: "2027-2028" }
    );
    expect(ay27RegimeCheck.newRegime.taxableIncome).toBe(600000);
    expect(ay27RegimeCheck.newRegime.baseIncomeTax).toBe(10000);
  }, 15000);
});
