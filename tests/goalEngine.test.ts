import { describe, it, expect } from "vitest";
import {
  executeGoalPlanningTS,
  allocateMultiGoalSurplusTS,
  recommendGlidePathTS,
  resolveCategoryInflationPct,
  simulateDeterministicCorpusTS,
  runMonteCarloGBMTS,
} from "@/lib/engine/goalEngine";

describe("Goal Planning Engine (TypeScript Parity)", () => {
  it("resolves category-aware inflation defaults and explicit overrides", () => {
    expect(resolveCategoryInflationPct("Education")).toBe(9.0);
    expect(resolveCategoryInflationPct("Child Education")).toBe(9.0);
    expect(resolveCategoryInflationPct("Health & Medical")).toBe(8.0);
    expect(resolveCategoryInflationPct("Vacation & Travel")).toBe(7.0);
    expect(resolveCategoryInflationPct("Home & Real Estate")).toBe(7.0);
    expect(resolveCategoryInflationPct("Emergency Fund")).toBe(6.0);
    expect(resolveCategoryInflationPct("Custom Category")).toBe(6.0);
    expect(resolveCategoryInflationPct("Education", 0)).toBe(0);
    expect(resolveCategoryInflationPct("Education", 11.5)).toBe(11.5);

    const res = executeGoalPlanningTS({
      category: "Education",
      target_amount: 1_000_000,
      current_amount: 0,
      months_remaining: 60,
      expected_return_pct: 12,
      random_seed: 7,
    });
    expect(res.inflation_rate_pct).toBe(9.0);
    expect(res.inflation_adjusted_target).toBeCloseTo(1_538_623.95, 2);
  });

  it("solves exact fixed SIP, annual step-up SIP to 1-paisa precision, and funding statuses", () => {
    const res = executeGoalPlanningTS({
      category: "Education",
      target_amount: 1_000_000,
      current_amount: 100_000,
      months_remaining: 120,
      expected_return_pct: 12,
      annual_step_up_pct: 10,
      random_seed: 42,
    });

    const adjTarget = res.inflation_adjusted_target!;
    const fixedSip = res.required_monthly_sip!;
    const stepUpSip = res.required_step_up_initial_sip!;

    expect(fixedSip).toBeGreaterThan(0);
    expect(stepUpSip).toBeGreaterThan(0);
    expect(stepUpSip).toBeLessThan(fixedSip);

    const fvFixed = simulateDeterministicCorpusTS(100_000, fixedSip, 120, 12, 0);
    expect(Math.abs(fvFixed - adjTarget)).toBeLessThan(5);

    const fvStepUp = simulateDeterministicCorpusTS(100_000, stepUpSip, 120, 12, 10);
    expect(Math.abs(fvStepUp - adjTarget)).toBeLessThan(5);

    const noStep = executeGoalPlanningTS({
      category: "Education",
      target_amount: 1_000_000,
      current_amount: 100_000,
      months_remaining: 120,
      expected_return_pct: 12,
      annual_step_up_pct: 0,
      planned_monthly_sip: fixedSip,
      random_seed: 42,
    });
    expect(noStep.required_step_up_initial_sip).toBe(noStep.required_monthly_sip);
    expect(noStep.funding_status).toBe("ON_TRACK");
    expect(noStep.funding_gap).toBeLessThanOrEqual(5);

    const slightGap = executeGoalPlanningTS({
      category: "Education",
      target_amount: 1_000_000,
      current_amount: 0,
      months_remaining: 60,
      expected_return_pct: 12,
      planned_monthly_sip: Math.round(noStep.required_monthly_sip! * 0.85 * 100) / 100,
      random_seed: 42,
    });
    const req60 = slightGap.required_monthly_sip!;
    const slightExact = executeGoalPlanningTS({
      category: "Education",
      target_amount: 1_000_000,
      current_amount: 0,
      months_remaining: 60,
      expected_return_pct: 12,
      planned_monthly_sip: Math.round(req60 * 0.85 * 100) / 100,
      random_seed: 42,
    });
    expect(slightExact.funding_status).toBe("SLIGHT_GAP");

    const atRisk = executeGoalPlanningTS({
      category: "Education",
      target_amount: 1_000_000,
      current_amount: 0,
      months_remaining: 60,
      expected_return_pct: 12,
      planned_monthly_sip: Math.round(req60 * 0.4 * 100) / 100,
      random_seed: 42,
    });
    expect(atRisk.funding_status).toBe("AT_RISK");

    const funded = executeGoalPlanningTS({
      category: "Emergency Fund",
      target_amount: 500_000,
      current_amount: 600_000,
      months_remaining: 12,
      expected_return_pct: 6,
      random_seed: 42,
    });
    expect(funded.funding_status).toBe("FUNDED");
    expect(funded.required_monthly_sip).toBe(0);
    expect(funded.funding_gap).toBe(0);
  });

  it("runs deterministic Mulberry32 + Box-Muller Monte Carlo GBM and solves 80% confidence top-up", () => {
    const baseInputs = {
      category: "Home & Real Estate",
      target_amount: 2_000_000,
      current_amount: 200_000,
      months_remaining: 84,
      expected_return_pct: 12,
      volatility_pct: 16,
      planned_monthly_sip: 15_000,
      num_simulations: 1000,
      random_seed: 12345,
    };

    const res1 = executeGoalPlanningTS(baseInputs);
    const res2 = executeGoalPlanningTS(baseInputs);
    expect(res1.monte_carlo).toEqual(res2.monte_carlo);

    const mc = res1.monte_carlo!;
    expect(mc.p10_corpus).toBeLessThanOrEqual(mc.p50_corpus);
    expect(mc.p50_corpus).toBeLessThanOrEqual(mc.p90_corpus);
    expect(mc.probability_of_success).toBeGreaterThanOrEqual(0);
    expect(mc.probability_of_success).toBeLessThan(0.8);
    expect(mc.recommended_monthly_topup_for_80pct_confidence).toBeGreaterThan(0);

    const lifted = executeGoalPlanningTS({
      ...baseInputs,
      planned_monthly_sip:
        baseInputs.planned_monthly_sip + mc.recommended_monthly_topup_for_80pct_confidence,
    });
    expect(lifted.monte_carlo!.probability_of_success).toBeGreaterThanOrEqual(0.8);
    expect(lifted.monte_carlo!.recommended_monthly_topup_for_80pct_confidence).toBe(0);
  });

  it("handles 0-month horizon and 0% return edge cases cleanly", () => {
    const zeroReturn = executeGoalPlanningTS({
      target_amount: 120_000,
      current_amount: 0,
      months_remaining: 12,
      inflation_rate_pct: 0,
      expected_return_pct: 0,
      random_seed: 1,
    });
    expect(zeroReturn.required_monthly_sip).toBe(10_000);

    const mcImmediate = runMonteCarloGBMTS({
      targetCorpus: 100_000,
      currentAmount: 40_000,
      baseMonthlySip: 0,
      monthsRemaining: 0,
      expectedReturnPct: 12,
      randomSeed: 1,
    });
    expect(mcImmediate.probability_of_success).toBe(0);
    expect(mcImmediate.shortfall_at_p50).toBe(60_000);
    expect(mcImmediate.recommended_monthly_topup_for_80pct_confidence).toBe(60_000);
  });

  it("maps glide-path asset allocation across all four horizon buckets", () => {
    expect(recommendGlidePathTS(12)).toMatchObject({
      equity_pct: 0,
      debt_pct: 100,
      gold_pct: 0,
    });
    expect(recommendGlidePathTS(24)).toMatchObject({
      equity_pct: 20,
      debt_pct: 80,
      gold_pct: 0,
    });
    expect(recommendGlidePathTS(48)).toMatchObject({
      equity_pct: 50,
      debt_pct: 40,
      gold_pct: 10,
    });
    expect(recommendGlidePathTS(84)).toMatchObject({
      equity_pct: 75,
      debt_pct: 15,
      gold_pct: 10,
      taper_starts_at_months_remaining: 24,
    });
  });

  it("allocates multi-goal monthly surplus by priority and urgency", () => {
    const alloc = allocateMultiGoalSurplusTS(
      [
        {
          id: "g-low",
          title: "Euro Trip",
          priority: "low",
          target_date: "2027-06-01",
          required_monthly_sip: 15000,
        },
        {
          id: "g-high-later",
          title: "Home Downpayment",
          priority: "high",
          target_date: "2029-12-01",
          required_monthly_sip: 25000,
        },
        {
          id: "g-critical",
          title: "Emergency Corpus",
          priority: "critical",
          target_date: "2027-03-01",
          required_monthly_sip: 20000,
        },
        {
          id: "g-high-sooner",
          title: "Child Schooling",
          priority: "high",
          target_date: "2027-09-01",
          required_monthly_sip: 15000,
        },
      ],
      45000,
      "2026-12-01"
    );

    expect(alloc.allocations.map((a) => a.id)).toEqual([
      "g-critical",
      "g-high-sooner",
      "g-high-later",
      "g-low",
    ]);

    const byId = Object.fromEntries(alloc.allocations.map((a) => [a.id, a]));
    expect(byId["g-critical"].allocated_monthly_sip).toBe(20000);
    expect(byId["g-critical"].funded_pct).toBe(100);
    expect(byId["g-high-sooner"].allocated_monthly_sip).toBe(15000);
    expect(byId["g-high-later"].allocated_monthly_sip).toBe(10000);
    expect(byId["g-high-later"].unmet_surplus_needed).toBe(15000);
    expect(byId["g-high-later"].funded_pct).toBe(40);
    expect(byId["g-low"].allocated_monthly_sip).toBe(0);
    expect(byId["g-low"].recommended_action).toBe("DEFER_OR_INCREASE_SURPLUS");
    expect(alloc.overall_funded_pct).toBe(60);
  });
});
