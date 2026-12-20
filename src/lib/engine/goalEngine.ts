/**
 * ArthaX Enterprise Goal Planning Engine (TypeScript)
 * 100% parity with calculation_engine/modules/goal_engine.py.
 * Uses @/utils/money integer-paise arithmetic and deterministic Mulberry32 + Box-Muller GBM.
 */

import {
  percentMoney,
  roundMoney,
  subMoney,
  toCents,
  fromCents,
} from "@/utils/money";

export type GoalPriority = "critical" | "high" | "medium" | "low";
export type FundingStatus = "ON_TRACK" | "SLIGHT_GAP" | "AT_RISK" | "FUNDED";

export interface GoalInputItem {
  id?: string;
  title?: string;
  name?: string;
  priority?: GoalPriority | string;
  target_date?: string | null;
  months_remaining?: number | null;
  required_monthly_sip?: number | string | null;
  target_amount?: number | string;
  current_amount?: number | string;
  category?: string;
  inflation_rate_pct?: number | string | null;
  expected_return_pct?: number | string;
}

export interface GoalPlanningInputs {
  currency?: string;
  category?: string | null;
  target_amount?: number | string | null;
  current_amount?: number | string | null;
  months_remaining?: number | null;
  target_date?: string | null;
  reference_date?: string | null;
  inflation_rate_pct?: number | string | null;
  expected_return_pct?: number | string | null;
  annual_step_up_pct?: number | string | null;
  planned_monthly_sip?: number | string | null;
  volatility_pct?: number | string | null;
  num_simulations?: number | null;
  random_seed?: number | null;
  goals?: GoalInputItem[] | null;
  available_monthly_surplus?: number | string | null;
}

export interface MonteCarloResult {
  num_simulations: number;
  volatility_pct: number;
  simulated_base_sip: number;
  probability_of_success: number;
  probability_of_success_pct: number;
  p10_corpus: number;
  p50_corpus: number;
  p90_corpus: number;
  shortfall_at_p50: number;
  recommended_monthly_topup_for_80pct_confidence: number;
}

export interface GlidePathRecommendation {
  bucket: string;
  risk_profile: string;
  equity_pct: number;
  debt_pct: number;
  gold_pct: number;
  debt_instrument: string;
  taper_starts_at_months_remaining: number;
  taper_note: string;
}

export interface GoalAllocationItem {
  id: string;
  title: string;
  priority: GoalPriority;
  target_date: string | null;
  months_remaining: number | null;
  allocation_rank: number;
  required_monthly_sip: number;
  allocated_monthly_sip: number;
  unmet_surplus_needed: number;
  funded_pct: number;
  recommended_action:
    | "NO_SIP_NEEDED"
    | "FULLY_FUND_SIP"
    | "PARTIAL_FUND_AND_STEP_UP_OR_EXTEND"
    | "DEFER_OR_INCREASE_SURPLUS";
}

export interface MultiGoalAllocationResult {
  available_monthly_surplus: number;
  total_required_monthly_sip: number;
  total_allocated_monthly_sip: number;
  unallocated_surplus: number;
  total_unmet_surplus_needed: number;
  overall_funded_pct: number;
  allocations: GoalAllocationItem[];
}

export interface GoalPlanningResult {
  currency: string;
  category?: string;
  months_remaining?: number;
  years_remaining?: number;
  inflation_rate_pct?: number;
  expected_return_pct?: number;
  annual_step_up_pct?: number;
  target_amount?: number;
  current_amount?: number;
  inflation_adjusted_target?: number;
  required_monthly_sip?: number;
  required_step_up_initial_sip?: number;
  planned_monthly_sip?: number | null;
  projected_corpus_at_planned_sip?: number | null;
  funding_gap?: number;
  funding_status?: FundingStatus;
  monte_carlo?: MonteCarloResult;
  glide_path?: GlidePathRecommendation;
  multi_goal_allocation: MultiGoalAllocationResult | null;
}

export const CATEGORY_INFLATION_DEFAULTS: Record<string, number> = {
  education: 9.0,
  "health & medical": 8.0,
  "vacation & travel": 7.0,
  "home & real estate": 7.0,
  "emergency fund": 6.0,
};

const DEFAULT_INFLATION_PCT = 6.0;
const DEFAULT_EXPECTED_RETURN_PCT = 12.0;
const DEFAULT_SIMULATIONS = 1000;
const MAX_SIMULATIONS = 50000;

const PRIORITY_RANKS: Record<GoalPriority, number> = {
  critical: 1,
  high: 2,
  medium: 3,
  low: 4,
};

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function ceilPaisa(val: number): number {
  if (!Number.isFinite(val)) {
    throw new Error(`Non-finite monetary value encountered: ${val}`);
  }
  const paise = Math.ceil(Math.max(0, val) * 100 - 1e-12);
  return fromCents(paise);
}

function parseDateUTC(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? `${trimmed}T00:00:00Z` : trimmed;
  const ts = Date.parse(iso);
  return Number.isFinite(ts) ? ts : null;
}

export function resolveCategoryInflationPct(
  category?: string | null,
  explicitInflationPct?: number | string | null
): number {
  if (explicitInflationPct !== undefined && explicitInflationPct !== null) {
    const val = Number(explicitInflationPct);
    if (!Number.isFinite(val) || val < -50 || val > 100) {
      throw new Error(`inflation_rate_pct must be between -50 and 100, got ${explicitInflationPct}`);
    }
    return Math.round(val * 10000) / 10000;
  }

  if (!category) return DEFAULT_INFLATION_PCT;
  const norm = category.trim().toLowerCase();
  if (norm in CATEGORY_INFLATION_DEFAULTS) {
    return CATEGORY_INFLATION_DEFAULTS[norm];
  }

  if (/(education|child|college|school|study|tuition)/.test(norm)) return 9.0;
  if (/(health|medical|hospital|doctor)/.test(norm)) return 8.0;
  if (/(vacation|travel|trip|holiday|flight)/.test(norm)) return 7.0;
  if (/(home|real estate|house|property|flat|housing)/.test(norm)) return 7.0;
  if (/(emergency|contingency|rainy)/.test(norm)) return 6.0;

  return DEFAULT_INFLATION_PCT;
}

export function resolveMonthsRemaining(
  monthsRemaining?: number | null,
  targetDate?: string | null,
  referenceDate?: string | null
): number {
  if (monthsRemaining !== undefined && monthsRemaining !== null) {
    const m = Math.trunc(Number(monthsRemaining));
    if (!Number.isFinite(m) || m < 0) {
      throw new Error(`Invalid months_remaining: ${monthsRemaining}`);
    }
    return m;
  }

  if (targetDate) {
    const targetTs = parseDateUTC(targetDate);
    if (targetTs === null) {
      throw new Error(`Invalid target_date: ${targetDate}`);
    }
    const nowParts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Kolkata",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(new Date());
    const y = nowParts.find((p) => p.type === "year")?.value ?? String(new Date().getUTCFullYear());
    const m = nowParts.find((p) => p.type === "month")?.value ?? String(new Date().getUTCMonth() + 1).padStart(2, "0");
    const d = nowParts.find((p) => p.type === "day")?.value ?? String(new Date().getUTCDate()).padStart(2, "0");
    const todayIso = `${y}-${m}-${d}T00:00:00Z`;
    const refTs = (referenceDate ? parseDateUTC(referenceDate) : null) ?? Date.parse(todayIso);
    const diffDays = Math.round((targetTs - refTs) / (1000 * 60 * 60 * 24));
    if (diffDays <= 0) return 0;
    return Math.max(1, Math.round(diffDays / 30.4375));
  }

  return 0;
}

function defaultVolatilityPct(expectedReturnPct: number): number {
  if (expectedReturnPct <= 0) return 0;
  if (expectedReturnPct >= 10) return 15.0;
  if (expectedReturnPct >= 7) return 10.0;
  return 4.0;
}

export function simulateDeterministicCorpusTS(
  currentAmount: number,
  initialMonthlySip: number,
  monthsRemaining: number,
  expectedReturnPct: number,
  annualStepUpPct = 0
): number {
  const r = expectedReturnPct / 100 / 12;
  const stepRate = annualStepUpPct / 100;
  let corpus = currentAmount;
  for (let m = 0; m < monthsRemaining; m++) {
    const yearIdx = Math.floor(m / 12);
    const sipM = initialMonthlySip * Math.pow(1 + stepRate, yearIdx);
    corpus = (corpus + sipM) * (1 + r);
  }
  return corpus;
}

export function solveExactFixedSipTS(
  targetCorpus: number,
  currentAmount: number,
  monthsRemaining: number,
  expectedReturnPct: number
): number {
  if (targetCorpus <= 0) return 0;
  if (monthsRemaining <= 0) {
    return roundMoney(Math.max(0, subMoney(targetCorpus, currentAmount)));
  }

  const r = expectedReturnPct / 100 / 12;
  const fvCurrent = currentAmount * Math.pow(1 + r, monthsRemaining);
  const gap = targetCorpus - fvCurrent;
  if (gap <= 0) return 0;

  let sip: number;
  if (Math.abs(r) < 1e-12) {
    sip = gap / monthsRemaining;
  } else {
    const annuityFactor = ((Math.pow(1 + r, monthsRemaining) - 1) / r) * (1 + r);
    sip = gap / annuityFactor;
  }
  return roundMoney(Math.max(0, sip));
}

export function solveStepUpInitialSipTS(
  targetCorpus: number,
  currentAmount: number,
  monthsRemaining: number,
  expectedReturnPct: number,
  annualStepUpPct: number
): number {
  if (targetCorpus <= 0) return 0;
  if (monthsRemaining <= 0) {
    return roundMoney(Math.max(0, subMoney(targetCorpus, currentAmount)));
  }

  const r = expectedReturnPct / 100 / 12;
  const fvCurrent = currentAmount * Math.pow(1 + r, monthsRemaining);
  if (fvCurrent >= targetCorpus) return 0;

  if (Math.abs(annualStepUpPct) < 1e-12) {
    return solveExactFixedSipTS(targetCorpus, currentAmount, monthsRemaining, expectedReturnPct);
  }

  let lo = 0;
  let hi = Math.max(1, ((targetCorpus - fvCurrent) / Math.max(1, monthsRemaining)) * 2);
  while (
    simulateDeterministicCorpusTS(
      currentAmount,
      hi,
      monthsRemaining,
      expectedReturnPct,
      annualStepUpPct
    ) < targetCorpus
  ) {
    hi *= 2;
    if (hi > 1e14) break;
  }

  for (let i = 0; i < 80; i++) {
    const mid = 0.5 * (lo + hi);
    const val = simulateDeterministicCorpusTS(
      currentAmount,
      mid,
      monthsRemaining,
      expectedReturnPct,
      annualStepUpPct
    );
    if (val >= targetCorpus) {
      hi = mid;
    } else {
      lo = mid;
    }
    if (hi - lo <= 1e-6) break;
  }

  return roundMoney(0.5 * (lo + hi));
}

function percentileSorted(sortedVals: number[], pct: number): number {
  const n = sortedVals.length;
  if (n === 0) return 0;
  if (n === 1) return sortedVals[0];
  const pos = (pct / 100) * (n - 1);
  const loIdx = Math.floor(pos);
  const hiIdx = Math.min(n - 1, loIdx + 1);
  const frac = pos - loIdx;
  return sortedVals[loIdx] + frac * (sortedVals[hiIdx] - sortedVals[loIdx]);
}

export function runMonteCarloGBMTS(params: {
  targetCorpus: number;
  currentAmount: number;
  baseMonthlySip: number;
  monthsRemaining: number;
  expectedReturnPct: number;
  annualStepUpPct?: number;
  volatilityPct?: number | null;
  numSimulations?: number | null;
  randomSeed?: number | null;
}): MonteCarloResult {
  const nSims = Math.max(
    1,
    Math.min(MAX_SIMULATIONS, Math.trunc(params.numSimulations ?? DEFAULT_SIMULATIONS))
  );
  const volPct =
    params.volatilityPct !== undefined && params.volatilityPct !== null
      ? Number(params.volatilityPct)
      : defaultVolatilityPct(params.expectedReturnPct);
  if (!Number.isFinite(volPct) || volPct < 0) {
    throw new Error("volatility_pct cannot be negative");
  }

  if (params.monthsRemaining <= 0 || params.targetCorpus <= 0) {
    const prob = params.currentAmount >= params.targetCorpus ? 1 : 0;
    const curRounded = roundMoney(params.currentAmount);
    const shortfall = roundMoney(Math.max(0, subMoney(params.targetCorpus, params.currentAmount)));
    return {
      num_simulations: nSims,
      volatility_pct: Math.round(volPct * 100) / 100,
      simulated_base_sip: roundMoney(params.baseMonthlySip),
      probability_of_success: Math.round(prob * 10000) / 10000,
      probability_of_success_pct: Math.round(prob * 10000) / 100,
      p10_corpus: curRounded,
      p50_corpus: curRounded,
      p90_corpus: curRounded,
      shortfall_at_p50: shortfall,
      recommended_monthly_topup_for_80pct_confidence: shortfall,
    };
  }

  const dt = 1 / 12;
  const mu = params.expectedReturnPct / 100;
  const sigma = volPct / 100;
  const drift = (mu - 0.5 * sigma * sigma) * dt;
  const volStep = sigma * Math.sqrt(dt);
  const stepRate = (params.annualStepUpPct ?? 0) / 100;
  const seed =
    params.randomSeed !== undefined && params.randomSeed !== null
      ? params.randomSeed
      : Date.now();
  const rng = mulberry32(seed);

  const corpora: number[] = new Array(nSims);
  const unitCorpora: number[] = new Array(nSims);
  let successCount = 0;

  for (let s = 0; s < nSims; s++) {
    let c = params.currentAmount;
    let u = 0;
    for (let m = 0; m < params.monthsRemaining; m++) {
      let g: number;
      if (sigma > 0) {
        const u1 = Math.max(1e-12, rng());
        const u2 = rng();
        const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
        g = Math.exp(drift + volStep * z);
      } else {
        g = Math.exp(drift);
      }
      const sipM = params.baseMonthlySip * Math.pow(1 + stepRate, Math.floor(m / 12));
      c = (c + sipM) * g;
      u = (u + 1) * g;
    }
    corpora[s] = c;
    unitCorpora[s] = u;
    if (c >= params.targetCorpus) successCount++;
  }

  const prob = successCount / nSims;
  const sortedC = [...corpora].sort((a, b) => a - b);
  const p10 = percentileSorted(sortedC, 10);
  const p50 = percentileSorted(sortedC, 50);
  const p90 = percentileSorted(sortedC, 90);

  let topup = 0;
  if (prob < 0.8) {
    const k = Math.ceil(0.8 * nSims);
    const needed = corpora.map((c, idx) =>
      c >= params.targetCorpus ? 0 : (params.targetCorpus - c) / Math.max(unitCorpora[idx], 1e-9)
    );
    needed.sort((a, b) => a - b);
    topup = ceilPaisa(needed[k - 1]);
  }

  return {
    num_simulations: nSims,
    volatility_pct: Math.round(volPct * 100) / 100,
    simulated_base_sip: roundMoney(params.baseMonthlySip),
    probability_of_success: Math.round(prob * 10000) / 10000,
    probability_of_success_pct: Math.round(prob * 10000) / 100,
    p10_corpus: roundMoney(p10),
    p50_corpus: roundMoney(p50),
    p90_corpus: roundMoney(p90),
    shortfall_at_p50: roundMoney(Math.max(0, params.targetCorpus - p50)),
    recommended_monthly_topup_for_80pct_confidence: topup,
  };
}

export function recommendGlidePathTS(monthsRemaining: number): GlidePathRecommendation {
  const m = Math.max(0, Math.trunc(monthsRemaining));
  if (m < 18) {
    return {
      bucket: "UNDER_18_MONTHS",
      risk_profile: "CONSERVATIVE",
      equity_pct: 0,
      debt_pct: 100,
      gold_pct: 0,
      debt_instrument: "Liquid / Overnight Debt",
      taper_starts_at_months_remaining: 24,
      taper_note: "Capital preservation phase: 100% Liquid/Overnight Debt.",
    };
  }
  if (m < 36) {
    return {
      bucket: "18_TO_36_MONTHS",
      risk_profile: "MODERATELY_CONSERVATIVE",
      equity_pct: 20,
      debt_pct: 80,
      gold_pct: 0,
      debt_instrument: "Short-Duration Debt",
      taper_starts_at_months_remaining: 24,
      taper_note:
        "Near-term horizon: taper remaining equity into Liquid/Overnight Debt below 18 months.",
    };
  }
  if (m <= 60) {
    return {
      bucket: "36_TO_60_MONTHS",
      risk_profile: "BALANCED",
      equity_pct: 50,
      debt_pct: 40,
      gold_pct: 10,
      debt_instrument: "Short-to-Medium Duration Debt",
      taper_starts_at_months_remaining: 24,
      taper_note:
        "Medium horizon: shift equity toward debt starting 24 months before target date.",
    };
  }
  return {
    bucket: "OVER_60_MONTHS",
    risk_profile: "GROWTH",
    equity_pct: 75,
    debt_pct: 15,
    gold_pct: 10,
    debt_instrument: "Core Debt / Dynamic Bond",
    taper_starts_at_months_remaining: 24,
    taper_note:
      "Long horizon growth allocation; automatically taper equity into debt during the final 24 months.",
  };
}

export function allocateMultiGoalSurplusTS(
  goals: GoalInputItem[],
  availableMonthlySurplus: number | string,
  referenceDate?: string | null,
  defaultExpectedReturnPct = DEFAULT_EXPECTED_RETURN_PCT
): MultiGoalAllocationResult {
  const surplusPaise = toCents(availableMonthlySurplus ?? 0);
  if (surplusPaise < 0) {
    throw new Error("available_monthly_surplus cannot be negative");
  }

  interface PreparedGoal {
    pRank: number;
    urgencyKey: number;
    idx: number;
    id: string;
    title: string;
    priority: GoalPriority;
    targetDate: string | null;
    monthsRemaining: number | null;
    requiredPaise: number;
  }

  const prepared: PreparedGoal[] = goals.map((g, idx) => {
    const rawP = String(g.priority ?? "medium").trim().toLowerCase();
    const priorityNorm: GoalPriority =
      rawP === "critical" || rawP === "high" || rawP === "medium" || rawP === "low"
        ? rawP
        : "medium";
    const pRank = PRIORITY_RANKS[priorityNorm];

    const hasDeadline =
      (g.months_remaining !== undefined && g.months_remaining !== null) ||
      Boolean(g.target_date);
    const months = resolveMonthsRemaining(g.months_remaining, g.target_date, referenceDate);
    const urgencyKey = hasDeadline ? months : 1e9;

    let requiredSip: number;
    if (g.required_monthly_sip !== undefined && g.required_monthly_sip !== null) {
      requiredSip = Math.max(0, roundMoney(g.required_monthly_sip));
    } else {
      const tAmt = Math.max(0, roundMoney(g.target_amount ?? 0));
      const cAmt = Math.max(0, roundMoney(g.current_amount ?? 0));
      const infPct = resolveCategoryInflationPct(g.category, g.inflation_rate_pct);
      const retPct =
        g.expected_return_pct !== undefined && g.expected_return_pct !== null
          ? Number(g.expected_return_pct)
          : defaultExpectedReturnPct;
      const adjTarget = roundMoney(tAmt * Math.pow(1 + infPct / 100, months / 12));
      requiredSip = solveExactFixedSipTS(adjTarget, cAmt, months, retPct);
    }

    return {
      pRank,
      urgencyKey,
      idx,
      id: String(g.id ?? `goal-${idx + 1}`),
      title: String(g.title ?? g.name ?? `Goal ${idx + 1}`),
      priority: priorityNorm,
      targetDate: g.target_date ?? null,
      monthsRemaining: hasDeadline ? months : null,
      requiredPaise: toCents(requiredSip),
    };
  });

  prepared.sort((a, b) => {
    if (a.pRank !== b.pRank) return a.pRank - b.pRank;
    if (a.urgencyKey !== b.urgencyKey) return a.urgencyKey - b.urgencyKey;
    return a.idx - b.idx;
  });

  let remainingPaise = surplusPaise;
  let totalRequiredPaise = 0;
  let totalAllocatedPaise = 0;
  const allocations: GoalAllocationItem[] = [];

  prepared.forEach((item, i) => {
    const reqPaise = item.requiredPaise;
    totalRequiredPaise += reqPaise;
    const allocatedPaise = Math.min(remainingPaise, reqPaise);
    remainingPaise -= allocatedPaise;
    totalAllocatedPaise += allocatedPaise;
    const unmetPaise = Math.max(0, reqPaise - allocatedPaise);

    const req = fromCents(reqPaise);
    const allocated = fromCents(allocatedPaise);
    const unmet = fromCents(unmetPaise);

    let fundedPct: number;
    let action: GoalAllocationItem["recommended_action"];
    if (reqPaise <= 0) {
      fundedPct = 100;
      action = "NO_SIP_NEEDED";
    } else {
      fundedPct = percentMoney(allocated, req, { clamp: false });
      if (allocatedPaise >= reqPaise) {
        action = "FULLY_FUND_SIP";
      } else if (allocatedPaise > 0) {
        action = "PARTIAL_FUND_AND_STEP_UP_OR_EXTEND";
      } else {
        action = "DEFER_OR_INCREASE_SURPLUS";
      }
    }

    allocations.push({
      id: item.id,
      title: item.title,
      priority: item.priority,
      target_date: item.targetDate,
      months_remaining: item.monthsRemaining,
      allocation_rank: i + 1,
      required_monthly_sip: req,
      allocated_monthly_sip: allocated,
      unmet_surplus_needed: unmet,
      funded_pct: fundedPct,
      recommended_action: action,
    });
  });

  const totalReq = fromCents(totalRequiredPaise);
  const totalAlloc = fromCents(totalAllocatedPaise);
  const totalUnmet = fromCents(Math.max(0, totalRequiredPaise - totalAllocatedPaise));
  const overallFundedPct =
    totalRequiredPaise <= 0 ? 100 : percentMoney(totalAlloc, totalReq, { clamp: false });

  return {
    available_monthly_surplus: fromCents(surplusPaise),
    total_required_monthly_sip: totalReq,
    total_allocated_monthly_sip: totalAlloc,
    unallocated_surplus: fromCents(remainingPaise),
    total_unmet_surplus_needed: totalUnmet,
    overall_funded_pct: overallFundedPct,
    allocations,
  };
}

export function executeGoalPlanningTS(inputs: GoalPlanningInputs): GoalPlanningResult {
  const currency = String(inputs.currency || "INR");
  const referenceDate = inputs.reference_date ?? null;

  let multiGoalResult: MultiGoalAllocationResult | null = null;
  if (Array.isArray(inputs.goals) && inputs.goals.length > 0) {
    const defaultRet =
      inputs.expected_return_pct !== undefined && inputs.expected_return_pct !== null
        ? Number(inputs.expected_return_pct)
        : DEFAULT_EXPECTED_RETURN_PCT;
    multiGoalResult = allocateMultiGoalSurplusTS(
      inputs.goals,
      inputs.available_monthly_surplus ?? 0,
      referenceDate,
      defaultRet
    );
  }

  if (inputs.target_amount === undefined || inputs.target_amount === null) {
    return {
      currency,
      multi_goal_allocation: multiGoalResult,
    };
  }

  const targetAmount = roundMoney(inputs.target_amount);
  const currentAmount = roundMoney(inputs.current_amount ?? 0);
  if (targetAmount < 0 || currentAmount < 0) {
    throw new Error("target_amount and current_amount must be non-negative");
  }

  const category = inputs.category ?? null;
  const inflationPct = resolveCategoryInflationPct(category, inputs.inflation_rate_pct);
  const monthsRemaining = resolveMonthsRemaining(
    inputs.months_remaining,
    inputs.target_date,
    referenceDate
  );
  const expectedReturnPct =
    inputs.expected_return_pct !== undefined && inputs.expected_return_pct !== null
      ? Number(inputs.expected_return_pct)
      : DEFAULT_EXPECTED_RETURN_PCT;
  const annualStepUpPct =
    inputs.annual_step_up_pct !== undefined && inputs.annual_step_up_pct !== null
      ? Number(inputs.annual_step_up_pct)
      : 0;
  if (!Number.isFinite(annualStepUpPct) || annualStepUpPct < 0) {
    throw new Error("annual_step_up_pct cannot be negative");
  }

  const yearsRemaining = monthsRemaining / 12;
  const inflationAdjustedTarget = roundMoney(
    targetAmount * Math.pow(1 + inflationPct / 100, yearsRemaining)
  );

  const requiredMonthlySip = solveExactFixedSipTS(
    inflationAdjustedTarget,
    currentAmount,
    monthsRemaining,
    expectedReturnPct
  );
  const requiredStepUpInitialSip = solveStepUpInitialSipTS(
    inflationAdjustedTarget,
    currentAmount,
    monthsRemaining,
    expectedReturnPct,
    annualStepUpPct
  );

  let plannedSip: number | null = null;
  let projectedCorpusAtPlannedSip: number | null = null;
  if (inputs.planned_monthly_sip !== undefined && inputs.planned_monthly_sip !== null) {
    plannedSip = roundMoney(inputs.planned_monthly_sip);
    if (plannedSip < 0) {
      throw new Error("planned_monthly_sip cannot be negative");
    }
    projectedCorpusAtPlannedSip = roundMoney(
      simulateDeterministicCorpusTS(
        currentAmount,
        plannedSip,
        monthsRemaining,
        expectedReturnPct,
        annualStepUpPct
      )
    );
  }

  const fvCurrent = roundMoney(
    simulateDeterministicCorpusTS(currentAmount, 0, monthsRemaining, expectedReturnPct, 0)
  );
  const effectiveProjected =
    projectedCorpusAtPlannedSip !== null ? projectedCorpusAtPlannedSip : fvCurrent;
  const fundingGap = roundMoney(Math.max(0, subMoney(inflationAdjustedTarget, effectiveProjected)));

  let fundingStatus: FundingStatus;
  if (currentAmount >= inflationAdjustedTarget || fvCurrent >= inflationAdjustedTarget) {
    fundingStatus = "FUNDED";
  } else if (
    inflationAdjustedTarget <= 0 ||
    effectiveProjected >= inflationAdjustedTarget * 0.98
  ) {
    fundingStatus = "ON_TRACK";
  } else if (effectiveProjected >= inflationAdjustedTarget * 0.75) {
    fundingStatus = "SLIGHT_GAP";
  } else {
    fundingStatus = "AT_RISK";
  }

  const mcBaseSip =
    plannedSip !== null
      ? plannedSip
      : annualStepUpPct > 0
      ? requiredStepUpInitialSip
      : requiredMonthlySip;

  const monteCarlo = runMonteCarloGBMTS({
    targetCorpus: inflationAdjustedTarget,
    currentAmount,
    baseMonthlySip: mcBaseSip,
    monthsRemaining,
    expectedReturnPct,
    annualStepUpPct,
    volatilityPct:
      inputs.volatility_pct !== undefined && inputs.volatility_pct !== null
        ? Number(inputs.volatility_pct)
        : null,
    numSimulations: inputs.num_simulations,
    randomSeed: inputs.random_seed,
  });

  const glidePath = recommendGlidePathTS(monthsRemaining);

  return {
    currency,
    category: category || "General Milestone",
    months_remaining: monthsRemaining,
    years_remaining: Math.round(yearsRemaining * 100) / 100,
    inflation_rate_pct: inflationPct,
    expected_return_pct: expectedReturnPct,
    annual_step_up_pct: annualStepUpPct,
    target_amount: targetAmount,
    current_amount: currentAmount,
    inflation_adjusted_target: inflationAdjustedTarget,
    required_monthly_sip: requiredMonthlySip,
    required_step_up_initial_sip: requiredStepUpInitialSip,
    planned_monthly_sip: plannedSip,
    projected_corpus_at_planned_sip: projectedCorpusAtPlannedSip,
    funding_gap: fundingGap,
    funding_status: fundingStatus,
    monte_carlo: monteCarlo,
    glide_path: glidePath,
    multi_goal_allocation: multiGoalResult,
  };
}
