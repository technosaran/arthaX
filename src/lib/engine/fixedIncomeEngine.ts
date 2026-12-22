/**
 * TypeScript Fixed Income & Bond Analytics Engine (1:1 parity with
 * calculation_engine/modules/fixed_income_engine.py)
 */

import { roundMoney } from "@/utils/money";

export interface FixedIncomeInstrumentInput {
  name?: string;
  symbol?: string;
  instrument_type?: string;
  type?: string;
  quantity?: number;
  face_value?: number;
  principal?: number;
  current_price?: number;
  avg_buy_price?: number;
  coupon_rate?: number;
  interest_rate?: number;
  coupon_frequency?: number;
  maturity_date?: string | null;
  last_coupon_date?: string | null;
  years_to_maturity?: number;
  reinvest_years?: number;
  payout_method?: string;
}

function parseIsoDateUTC(raw?: string | null): Date | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return null;
  const [y, m, d] = trimmed.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== m - 1 ||
    dt.getUTCDate() !== d
  ) {
    return null;
  }
  return dt;
}

function formatIsoDateUTC(dt: Date): string {
  return dt.toISOString().slice(0, 10);
}

function diffDaysUTC(later: Date, earlier: Date): number {
  return Math.round((later.getTime() - earlier.getTime()) / 86_400_000);
}

function addMonthsUTC(d: Date, months: number): Date {
  const totalM = d.getUTCMonth() + months;
  const yr = d.getUTCFullYear() + Math.floor(totalM / 12);
  const mo = ((totalM % 12) + 12) % 12;
  const origDay = d.getUTCDate();
  for (const dayTry of [origDay, 30, 29, 28]) {
    const candidate = new Date(Date.UTC(yr, mo, dayTry));
    if (candidate.getUTCFullYear() === yr && candidate.getUTCMonth() === mo) {
      return candidate;
    }
  }
  return new Date(Date.UTC(yr, mo, 28));
}

export function calculateAccruedInterestTS(
  faceValue: number,
  couponRatePct: number,
  lastCouponDate: Date,
  settlementDate: Date,
  frequencyPerYear = 2,
  dayCount = "ACTUAL_ACTUAL"
): { accrued_interest: number; days_accrued: number; day_count: string } {
  if (
    settlementDate <= lastCouponDate ||
    faceValue <= 0 ||
    couponRatePct <= 0
  ) {
    return { accrued_interest: 0.0, days_accrued: 0, day_count: dayCount };
  }

  const freq = Math.max(1, Math.min(12, frequencyPerYear));
  const annualCoupon = faceValue * (couponRatePct / 100.0);
  const periodCoupon = annualCoupon / freq;

  if (dayCount.toUpperCase() === "30_360") {
    const d1 = Math.min(30, lastCouponDate.getUTCDate());
    const sDay = settlementDate.getUTCDate();
    const d2 = sDay === 31 && d1 === 30 ? 30 : Math.min(30, sDay);
    const days360 =
      (settlementDate.getUTCFullYear() - lastCouponDate.getUTCFullYear()) * 360 +
      (settlementDate.getUTCMonth() - lastCouponDate.getUTCMonth()) * 30 +
      (d2 - d1);
    const periodDays = 360.0 / freq;
    const accrued = periodCoupon * (Math.max(0, days360) / periodDays);
    return {
      accrued_interest: roundMoney(accrued),
      days_accrued: Math.max(0, days360),
      day_count: "30_360",
    };
  }

  const nextCoupon = addMonthsUTC(lastCouponDate, Math.floor(12 / freq));
  const periodDays = Math.max(1, diffDaysUTC(nextCoupon, lastCouponDate));
  const daysElapsed = Math.max(0, diffDaysUTC(settlementDate, lastCouponDate));
  const accrued = periodCoupon * Math.min(1.0, daysElapsed / periodDays);
  return {
    accrued_interest: roundMoney(accrued),
    days_accrued: daysElapsed,
    day_count: "ACTUAL_ACTUAL",
  };
}

export function solveBondYtmTS(
  cleanOrDirtyPrice: number,
  faceValue: number,
  couponRatePct: number,
  yearsToMaturity: number,
  frequencyPerYear = 2
): {
  ytm_pct: number | null;
  macaulay_duration_years: number | null;
  modified_duration_years: number | null;
  status: string;
} {
  if (cleanOrDirtyPrice <= 0 || faceValue <= 0 || yearsToMaturity <= 0) {
    return {
      ytm_pct: null,
      macaulay_duration_years: null,
      modified_duration_years: null,
      status: "INVALID_INPUT",
    };
  }

  const freq = Math.max(1, Math.min(12, frequencyPerYear));
  const nPeriods = Math.max(1, Math.round(yearsToMaturity * freq));
  const cPerPeriod = (faceValue * (couponRatePct / 100.0)) / freq;

  const pvAndDeriv = (yAnn: number): [number, number] => {
    const r = yAnn / freq;
    if (r <= -0.99) return [Infinity, -Infinity];
    let pv = 0.0;
    let dpv = 0.0;
    for (let t = 1; t <= nPeriods; t++) {
      const cf = cPerPeriod + (t === nPeriods ? faceValue : 0.0);
      const disc = Math.pow(1.0 + r, t);
      pv += cf / disc;
      dpv -= (t / freq) * cf / Math.pow(1.0 + r, t + 1);
    }
    return [pv, dpv];
  };

  let lo = -0.45;
  let hi = 2.0;
  let fLo = pvAndDeriv(lo)[0] - cleanOrDirtyPrice;
  let fHi = pvAndDeriv(hi)[0] - cleanOrDirtyPrice;

  let y = Math.max(0.01, couponRatePct / 100.0);
  for (let i = 0; i < 80; i++) {
    const [pv, dpv] = pvAndDeriv(y);
    const diff = pv - cleanOrDirtyPrice;
    if (Math.abs(diff) < 1e-6) break;
    if (Math.abs(dpv) > 1e-9) {
      const cand = y - diff / dpv;
      if (cand > lo && cand < hi) {
        y = cand;
        continue;
      }
    }
    if (fLo * fHi <= 0) {
      const mid = (lo + hi) / 2.0;
      const fMid = pvAndDeriv(mid)[0] - cleanOrDirtyPrice;
      if (fLo * fMid <= 0) {
        hi = mid;
        fHi = fMid;
      } else {
        lo = mid;
        fLo = fMid;
      }
      y = (lo + hi) / 2.0;
    } else {
      break;
    }
  }

  const rFinal = y / freq;
  let macNum = 0.0;
  let pvTotal = 0.0;
  for (let t = 1; t <= nPeriods; t++) {
    const cf = cPerPeriod + (t === nPeriods ? faceValue : 0.0);
    const pvT = cf / Math.pow(1.0 + rFinal, t);
    pvTotal += pvT;
    macNum += (t / freq) * pvT;
  }

  const [pvFinal] = pvAndDeriv(y);
  const residualDiff = Math.abs(pvFinal - cleanOrDirtyPrice);
  const converged =
    Number.isFinite(y) &&
    Number.isFinite(residualDiff) &&
    residualDiff <= Math.max(1e-3, Math.abs(cleanOrDirtyPrice) * 1e-4);

  const macDur = pvTotal > 0 ? macNum / pvTotal : yearsToMaturity;
  const modDur = 1.0 + rFinal > 0 ? macDur / (1.0 + rFinal) : macDur;

  return {
    ytm_pct: Math.round(y * 100.0 * 1000) / 1000,
    macaulay_duration_years: Math.round(macDur * 1000) / 1000,
    modified_duration_years: Math.round(modDur * 1000) / 1000,
    status: converged ? "CONVERGED" : "NOT_CONVERGED",
  };
}

export function compoundingPeriodsPerYear(
  freq: string | number | undefined | null
): number {
  if (typeof freq === "number" && Number.isFinite(freq)) {
    return Math.max(1, Math.min(12, Math.round(freq)));
  }
  switch (String(freq || "QUARTERLY").toUpperCase()) {
    case "MONTHLY":
      return 12;
    case "HALF_YEARLY":
    case "SEMI_ANNUAL":
      return 2;
    case "ANNUAL":
    case "YEARLY":
      return 1;
    case "QUARTERLY":
    default:
      return 4;
  }
}

function computeFdMaturityUnroundedTS(
  principal: number,
  annualRatePct: number,
  tenureDays: number,
  compoundingFrequency = 4,
  reinvestRatePct?: number | null,
  reinvestYears = 0,
  payoutMethod = "CUMULATIVE"
): {
  principal: number;
  maturity_value: number;
  interest_earned: number;
  total_payout_received: number;
  periodic_payout_amount: number;
  payout_method: string;
  compounding_applied: boolean;
  reinvested_projected_value: number | null;
} {
  const method = String(payoutMethod || "CUMULATIVE").trim().toUpperCase();
  if (!Number.isFinite(principal) || !Number.isFinite(annualRatePct) || principal <= 0 || tenureDays <= 0) {
    return {
      principal: 0,
      maturity_value: 0,
      interest_earned: 0,
      total_payout_received: 0,
      periodic_payout_amount: 0,
      payout_method: method,
      compounding_applied: false,
      reinvested_projected_value: null,
    };
  }
  const years = tenureDays / 365.0;
  const r = Math.max(0.0, annualRatePct) / 100.0;

  if (method !== "CUMULATIVE") {
    const payoutFreq = method.includes("MONTH") ? 12 : method.includes("QUARTER") ? 4 : 1;
    const totalInterest = principal * r * years;
    const periodicPayout = (principal * r) / payoutFreq;
    const totalReceived = principal + totalInterest;
    let reinvested: number | null = null;
    if (reinvestYears > 0) {
      const rr = Math.max(0, reinvestRatePct ?? annualRatePct) / 100.0;
      const n = Math.max(1, compoundingFrequency);
      reinvested = principal * Math.pow(1.0 + rr / n, n * reinvestYears);
    }
    return {
      principal,
      maturity_value: principal,
      interest_earned: totalInterest,
      total_payout_received: totalReceived,
      periodic_payout_amount: periodicPayout,
      payout_method: method,
      compounding_applied: false,
      reinvested_projected_value: reinvested,
    };
  }

  const n = Math.max(1, compoundingFrequency);
  const maturity = principal * Math.pow(1.0 + r / n, n * years);
  let reinvested: number | null = null;
  if (reinvestYears > 0) {
    const rr = Math.max(0, reinvestRatePct ?? annualRatePct) / 100.0;
    reinvested = maturity * Math.pow(1.0 + rr / n, n * reinvestYears);
  }
  return {
    principal,
    maturity_value: maturity,
    interest_earned: maturity - principal,
    total_payout_received: maturity,
    periodic_payout_amount: 0.0,
    payout_method: "CUMULATIVE",
    compounding_applied: true,
    reinvested_projected_value: reinvested,
  };
}

export function calculateFdMaturityTS(
  principal: number,
  annualRatePct: number,
  tenureDays: number,
  compoundingFrequency = 4,
  reinvestRatePct?: number | null,
  reinvestYears = 0,
  payoutMethod = "CUMULATIVE"
): {
  principal?: number;
  maturity_value: number;
  interest_earned: number;
  total_payout_received?: number;
  periodic_payout_amount?: number;
  payout_method?: string;
  compounding_applied?: boolean;
  reinvested_projected_value?: number | null;
} {
  const raw = computeFdMaturityUnroundedTS(
    principal,
    annualRatePct,
    tenureDays,
    compoundingFrequency,
    reinvestRatePct,
    reinvestYears,
    payoutMethod
  );
  if (raw.principal <= 0) {
    return {
      maturity_value: 0.0,
      interest_earned: 0.0,
      total_payout_received: 0.0,
      periodic_payout_amount: 0.0,
      payout_method: raw.payout_method,
      compounding_applied: false,
    };
  }
  return {
    principal: roundMoney(raw.principal),
    maturity_value: roundMoney(raw.maturity_value),
    interest_earned: roundMoney(raw.interest_earned),
    total_payout_received: roundMoney(raw.total_payout_received),
    periodic_payout_amount: roundMoney(raw.periodic_payout_amount),
    payout_method: raw.payout_method,
    compounding_applied: raw.compounding_applied,
    reinvested_projected_value:
      raw.reinvested_projected_value !== null ? roundMoney(raw.reinvested_projected_value) : null,
  };
}

export function calculateFdPrematureWithdrawalTS(params: {
  principal: number;
  contractedRatePct: number;
  penaltyPct: number;
  elapsedDays: number;
  totalTenureDays: number;
  compoundingFrequency?: string | number;
  payoutMethod?: string;
}): {
  effective_rate_pct: number;
  premature_value: number;
  interest_earned: number;
  full_maturity_value: number;
  penalty_foregone_interest: number;
} {
  const n = compoundingPeriodsPerYear(params.compoundingFrequency);
  const payoutMethod = String(params.payoutMethod || "CUMULATIVE").trim().toUpperCase();
  const elapsed = Math.max(0, params.elapsedDays);
  const contracted = Number.isFinite(params.contractedRatePct) ? Math.max(0, params.contractedRatePct) : 0;
  const penalty = Number.isFinite(params.penaltyPct) ? Math.max(0, params.penaltyPct) : 0;
  const effectiveRate = Math.max(0, contracted - penalty);
  const safePrincipal = Number.isFinite(params.principal) ? Math.max(0, params.principal) : 0;

  const prematureRaw =
    elapsed > 0 && safePrincipal > 0
      ? computeFdMaturityUnroundedTS(safePrincipal, effectiveRate, elapsed, n, null, 0, payoutMethod)
      : { maturity_value: safePrincipal, interest_earned: 0, total_payout_received: safePrincipal };
  const contractedToDateRaw =
    elapsed > 0 && safePrincipal > 0
      ? computeFdMaturityUnroundedTS(safePrincipal, contracted, elapsed, n, null, 0, payoutMethod)
      : { maturity_value: safePrincipal, interest_earned: 0, total_payout_received: safePrincipal };
  const fullMatRaw = computeFdMaturityUnroundedTS(
    safePrincipal,
    contracted,
    Math.max(1, params.totalTenureDays),
    n,
    null,
    0,
    payoutMethod
  );

  return {
    effective_rate_pct: Math.round(effectiveRate * 1000) / 1000,
    premature_value: roundMoney(prematureRaw.maturity_value),
    interest_earned: roundMoney(prematureRaw.interest_earned),
    full_maturity_value: roundMoney(fullMatRaw.maturity_value),
    penalty_foregone_interest: roundMoney(
      Math.max(0, contractedToDateRaw.total_payout_received - prematureRaw.total_payout_received)
    ),
  };
}

export function executeFixedIncomeTS(inputs: {
  currency?: string;
  as_of_date?: string;
  instruments?: FixedIncomeInstrumentInput[];
  bonds?: FixedIncomeInstrumentInput[];
}) {
  const currency = String(inputs.currency || "INR").toUpperCase();
  const asOf =
    parseIsoDateUTC(inputs.as_of_date) ||
    new Date(
      Date.UTC(
        new Date().getUTCFullYear(),
        new Date().getUTCMonth(),
        new Date().getUTCDate()
      )
    );
  const instruments = inputs.instruments || inputs.bonds || [];

  const analyzed: Array<Record<string, unknown>> = [];
  const maturityCalendar: Array<{
    date: string;
    event_type: string;
    instrument: string;
    amount: number;
    days_remaining: number;
  }> = [];

  let totalFace = 0;
  let totalMarket = 0;
  let totalAccrued = 0;
  let weightedYtmNum = 0;
  let weightedDurNum = 0;
  let weightedDenom = 0;

  for (let idx = 0; idx < instruments.length; idx++) {
    const inst = instruments[idx];
    if (!inst || typeof inst !== "object") continue;
    const name = String(inst.name || inst.symbol || `Instrument ${idx + 1}`);
    const instType = String(inst.instrument_type || inst.type || "BOND").toUpperCase();
    const qty = Math.max(0, Number(inst.quantity ?? 1) || 0);
    if (qty <= 0) continue;

    const face = Math.max(0, Number(inst.face_value ?? inst.principal ?? 1000) || 0);
    const price = Math.max(0, Number(inst.current_price ?? inst.avg_buy_price ?? face) || 0);
    const couponPct = Math.max(0, Number(inst.coupon_rate ?? inst.interest_rate ?? 0) || 0);
    const freq = Math.max(1, Math.min(12, Math.round(Number(inst.coupon_frequency ?? 2) || 2)));

    const matDate = parseIsoDateUTC(inst.maturity_date);
    const lastCpn = parseIsoDateUTC(inst.last_coupon_date);
    const yrsToMat =
      matDate && matDate > asOf
        ? Math.max(0.01, diffDaysUTC(matDate, asOf) / 365.0)
        : Number(inst.years_to_maturity || 0);

    let accruedUnit = 0;
    if (lastCpn && couponPct > 0) {
      accruedUnit = calculateAccruedInterestTS(face, couponPct, lastCpn, asOf, freq).accrued_interest;
    }

    const ytmRes =
      yrsToMat > 0 && price > 0 && face > 0
        ? solveBondYtmTS(price, face, couponPct, yrsToMat, freq)
        : {
            ytm_pct: null,
            macaulay_duration_years: null,
            modified_duration_years: null,
            status: "MATURED_OR_UNKNOWN",
          };

    const posFace = face * qty;
    const posMarket = price * qty;
    const posAccrued = accruedUnit * qty;
    totalFace += posFace;
    totalMarket += posMarket;
    totalAccrued += posAccrued;

    if (ytmRes.ytm_pct !== null && posMarket > 0) {
      weightedYtmNum += ytmRes.ytm_pct * posMarket;
      weightedDurNum += (ytmRes.modified_duration_years ?? 0) * posMarket;
      weightedDenom += posMarket;
    }

    if (matDate && matDate >= asOf) {
      maturityCalendar.push({
        date: formatIsoDateUTC(matDate),
        event_type: "MATURITY_PRINCIPAL",
        instrument: name,
        amount: roundMoney(posFace),
        days_remaining: diffDaysUTC(matDate, asOf),
      });
      if (couponPct > 0 && instType !== "FD") {
        const stepM = Math.max(1, Math.floor(12 / freq));
        let nextCpn = lastCpn ? addMonthsUTC(lastCpn, stepM) : addMonthsUTC(asOf, stepM);
        while (nextCpn <= matDate && diffDaysUTC(nextCpn, asOf) <= 365) {
          if (nextCpn >= asOf) {
            maturityCalendar.push({
              date: formatIsoDateUTC(nextCpn),
              event_type: "COUPON_PAYOUT",
              instrument: name,
              amount: roundMoney((posFace * (couponPct / 100.0)) / freq),
              days_remaining: diffDaysUTC(nextCpn, asOf),
            });
          }
          nextCpn = addMonthsUTC(nextCpn, stepM);
        }
      }
    }

    let fdProj = null;
    if (instType === "FD" && matDate && matDate > asOf) {
      fdProj = calculateFdMaturityTS(
        posFace,
        couponPct,
        Math.max(1, diffDaysUTC(matDate, asOf)),
        4,
        null,
        Number(inst.reinvest_years || 0),
        String(inst.payout_method || "CUMULATIVE")
      );
    }

    analyzed.push({
      name,
      instrument_type: instType,
      quantity: qty,
      face_value_total: roundMoney(posFace),
      market_value_total: roundMoney(posMarket),
      accrued_interest_total: roundMoney(posAccrued),
      coupon_rate_pct: couponPct,
      maturity_date: matDate ? formatIsoDateUTC(matDate) : null,
      ytm_pct: ytmRes.ytm_pct,
      macaulay_duration_years: ytmRes.macaulay_duration_years,
      modified_duration_years: ytmRes.modified_duration_years,
      fd_projection: fdProj,
    });
  }

  maturityCalendar.sort((a, b) => a.date.localeCompare(b.date));

  return {
    currency,
    as_of_date: formatIsoDateUTC(asOf),
    instruments_count: analyzed.length,
    total_face_value: roundMoney(totalFace),
    total_market_value: roundMoney(totalMarket),
    total_accrued_interest: roundMoney(totalAccrued),
    weighted_average_ytm_pct:
      weightedDenom > 0 ? Math.round((weightedYtmNum / weightedDenom) * 1000) / 1000 : null,
    weighted_modified_duration_years:
      weightedDenom > 0 ? Math.round((weightedDurNum / weightedDenom) * 1000) / 1000 : null,
    instruments: analyzed,
    upcoming_calendar: maturityCalendar,
  };
}
