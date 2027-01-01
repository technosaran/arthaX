import { roundMoney } from "@/utils/money";

export interface SipResult {
  invested: number;
  estimatedReturns: number;
  totalValue: number;
}

export function calculateSip(
  monthlyAmount: number,
  annualRatePct: number,
  years: number
): SipResult {
  const p = Math.max(0, Number(monthlyAmount) || 0);
  const n = Math.max(1, Math.round((Number(years) || 0) * 12));
  const r = Math.max(0, Number(annualRatePct) || 0) / 100 / 12;
  const invested = roundMoney(p * n);
  if (r === 0) {
    return { invested, estimatedReturns: 0, totalValue: invested };
  }
  const totalValue = roundMoney(p * (((Math.pow(1 + r, n) - 1) / r) * (1 + r)));
  return {
    invested,
    estimatedReturns: roundMoney(totalValue - invested),
    totalValue,
  };
}

export function calculateLumpsum(
  principal: number,
  annualRatePct: number,
  years: number
): SipResult {
  const p = Math.max(0, Number(principal) || 0);
  const t = Math.max(0, Number(years) || 0);
  const r = Math.max(0, Number(annualRatePct) || 0) / 100;
  const totalValue = roundMoney(p * Math.pow(1 + r, t));
  return {
    invested: roundMoney(p),
    estimatedReturns: roundMoney(totalValue - p),
    totalValue,
  };
}

export function calculateCagr(
  initialValue: number,
  finalValue: number,
  years: number
): { cagrPct: number; absoluteGain: number; multiple: number } {
  const start = Number(initialValue) || 0;
  const end = Number(finalValue) || 0;
  const t = Number(years) || 0;
  if (start <= 0 || end <= 0 || t <= 0) {
    return { cagrPct: 0, absoluteGain: roundMoney(end - start), multiple: 0 };
  }
  const cagrPct = roundMoney((Math.pow(end / start, 1 / t) - 1) * 100);
  return {
    cagrPct,
    absoluteGain: roundMoney(end - start),
    multiple: roundMoney(end / start),
  };
}

export function calculateEmi(
  principal: number,
  annualRatePct: number,
  tenureMonths: number
): { monthlyEmi: number; totalInterest: number; totalPayment: number } {
  const p = Math.max(0, Number(principal) || 0);
  const n = Math.max(1, Math.round(Number(tenureMonths) || 1));
  const r = Math.max(0, Number(annualRatePct) || 0) / 100 / 12;
  if (r === 0) {
    const emi = roundMoney(p / n);
    return { monthlyEmi: emi, totalInterest: 0, totalPayment: roundMoney(p) };
  }
  const factor = Math.pow(1 + r, n);
  const monthlyEmi = roundMoney((p * r * factor) / (factor - 1));
  const totalPayment = roundMoney(monthlyEmi * n);
  return {
    monthlyEmi,
    totalInterest: roundMoney(totalPayment - p),
    totalPayment,
  };
}

export function calculateInflationFutureCost(
  currentCost: number,
  inflationPct: number,
  years: number
): { futureCost: number; purchasingPowerToday: number; inflationImpact: number } {
  const c = Math.max(0, Number(currentCost) || 0);
  const i = Math.max(0, Number(inflationPct) || 0) / 100;
  const t = Math.max(0, Number(years) || 0);
  const futureCost = roundMoney(c * Math.pow(1 + i, t));
  const purchasingPowerToday = roundMoney(c / Math.pow(1 + i, t));
  return {
    futureCost,
    purchasingPowerToday,
    inflationImpact: roundMoney(futureCost - c),
  };
}

export function calculateFdMaturity(
  principal: number,
  annualRatePct: number,
  years: number,
  compoundingPerYear: 1 | 2 | 4 | 12 = 4
): { maturityAmount: number; interestEarned: number; effectiveYieldPct: number } {
  const p = Math.max(0, Number(principal) || 0);
  const r = Math.max(0, Number(annualRatePct) || 0) / 100;
  const t = Math.max(0, Number(years) || 0);
  const n = compoundingPerYear;
  const maturityAmount = roundMoney(p * Math.pow(1 + r / n, n * t));
  const effectiveYieldPct = roundMoney((Math.pow(1 + r / n, n) - 1) * 100);
  return {
    maturityAmount,
    interestEarned: roundMoney(maturityAmount - p),
    effectiveYieldPct,
  };
}

export function calculateSwpWithInflation(
  initialCorpus: number,
  monthlyWithdrawal: number,
  annualReturnPct: number,
  annualWithdrawalInflationPct: number,
  years: number
): {
  finalCorpus: number;
  totalWithdrawn: number;
  depletedYear: number | null;
} {
  let corpus = Math.max(0, Number(initialCorpus) || 0);
  let withdrawal = Math.max(0, Number(monthlyWithdrawal) || 0);
  const monthlyRate = Math.max(0, Number(annualReturnPct) || 0) / 100 / 12;
  const infRate = Math.max(0, Number(annualWithdrawalInflationPct) || 0) / 100;
  const totalYears = Math.max(1, Math.min(60, Math.round(Number(years) || 1)));

  let totalWithdrawn = 0;
  let depletedYear: number | null = null;

  for (let yr = 1; yr <= totalYears; yr++) {
    for (let m = 1; m <= 12; m++) {
      corpus = corpus * (1 + monthlyRate);
      const actualDraw = Math.min(corpus, withdrawal);
      corpus -= actualDraw;
      totalWithdrawn += actualDraw;
      if (corpus <= 0.01 && depletedYear === null) {
        depletedYear = yr;
      }
    }
    withdrawal = withdrawal * (1 + infRate);
  }

  return {
    finalCorpus: roundMoney(corpus),
    totalWithdrawn: roundMoney(totalWithdrawn),
    depletedYear,
  };
}

export function calculateRetirementNeeds(params: {
  currentAge: number;
  retirementAge: number;
  lifeExpectancy: number;
  currentMonthlyExpense: number;
  inflationPct: number;
  preRetirementReturnPct: number;
  postRetirementReturnPct: number;
}): {
  yearsToRetire: number;
  retirementDurationYears: number;
  monthlyExpenseAtRetirement: number;
  requiredCorpus: number;
  requiredMonthlySip: number;
} {
  const yearsToRetire = Math.max(1, params.retirementAge - params.currentAge);
  const retirementDurationYears = Math.max(5, params.lifeExpectancy - params.retirementAge);
  const inf = Math.max(0, params.inflationPct) / 100;
  const monthlyExpenseAtRetirement = roundMoney(
    params.currentMonthlyExpense * Math.pow(1 + inf, yearsToRetire)
  );

  const postRealAnnual =
    (1 + Math.max(0, params.postRetirementReturnPct) / 100) / (1 + inf) - 1;
  const postMonthlyReal = postRealAnnual / 12;
  const postMonths = retirementDurationYears * 12;

  let requiredCorpus: number;
  if (Math.abs(postMonthlyReal) < 1e-6) {
    requiredCorpus = roundMoney(monthlyExpenseAtRetirement * postMonths);
  } else {
    requiredCorpus = roundMoney(
      monthlyExpenseAtRetirement *
        ((1 - Math.pow(1 + postMonthlyReal, -postMonths)) / postMonthlyReal) *
        (1 + postMonthlyReal)
    );
  }

  const preMonthly = Math.max(0, params.preRetirementReturnPct) / 100 / 12;
  const preMonths = yearsToRetire * 12;
  let requiredMonthlySip: number;
  if (preMonthly === 0) {
    requiredMonthlySip = roundMoney(requiredCorpus / preMonths);
  } else {
    requiredMonthlySip = roundMoney(
      requiredCorpus / (((Math.pow(1 + preMonthly, preMonths) - 1) / preMonthly) * (1 + preMonthly))
    );
  }

  return {
    yearsToRetire,
    retirementDurationYears,
    monthlyExpenseAtRetirement,
    requiredCorpus,
    requiredMonthlySip,
  };
}

export interface CashFlowEntry {
  date: string; // YYYY-MM-DD
  amount: number; // negative for outflow, positive for inflow
}

export function calculateXirr(flows: CashFlowEntry[]): number | null {
  if (flows.length < 2) return null;
  const hasPos = flows.some((f) => f.amount > 0);
  const hasNeg = flows.some((f) => f.amount < 0);
  if (!hasPos || !hasNeg) return null;

  const sorted = [...flows].sort((a, b) => a.date.localeCompare(b.date));
  const t0 = new Date(sorted[0].date).getTime();
  if (!Number.isFinite(t0)) return null;

  const yearFracs = sorted.map((f) => (new Date(f.date).getTime() - t0) / (365 * 86400000));

  let rate = 0.12;
  for (let iter = 0; iter < 80; iter++) {
    let npv = 0;
    let dNpv = 0;
    for (let i = 0; i < sorted.length; i++) {
      const t = yearFracs[i];
      const base = 1 + rate;
      if (base <= 0) return null;
      const denom = Math.pow(base, t);
      npv += sorted[i].amount / denom;
      dNpv -= (t * sorted[i].amount) / (denom * base);
    }
    if (Math.abs(npv) < 1e-6) {
      return roundMoney(rate * 100);
    }
    if (Math.abs(dNpv) < 1e-10) break;
    const next = rate - npv / dNpv;
    if (!Number.isFinite(next) || next <= -0.99 || next > 100) break;
    rate = next;
  }
  return Number.isFinite(rate) ? roundMoney(rate * 100) : null;
}
