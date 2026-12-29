/**
 * ArthaX Financial Calculation Engine - Wealth Forecasting & Scenario Simulator (TS Parity)
 * Mirrors calculation_engine/modules/wealth_forecast_engine.py identically.
 */

import {
  roundMoney,
  parseDecimalToScaledBigInt,
  roundHalfAwayFromZeroDivBigInt,
} from "@/utils/money";

function toPaiseBigInt(val: unknown): bigint {
  try {
    if (val === null || val === undefined) return 0n;
    if (typeof val === "number" && !Number.isFinite(val)) return 0n;
    return parseDecimalToScaledBigInt(String(val), 2) ?? 0n;
  } catch {
    return 0n;
  }
}

function toNonNegPaiseBigInt(val: unknown): bigint {
  const p = toPaiseBigInt(val);
  return p > 0n ? p : 0n;
}

function fromPaise(p: bigint): number {
  return Number(p) / 100;
}

const RATIO_SCALE_DIGITS = 16;
const RATIO_SCALE_FACTOR = 10_000_000_000_000_000n;

function mulPaise(p: bigint, ratio: number): bigint {
  if (!Number.isFinite(ratio)) return 0n;
  try {
    const scaledRatio = parseDecimalToScaledBigInt(ratio.toFixed(RATIO_SCALE_DIGITS), RATIO_SCALE_DIGITS);
    if (scaledRatio === null) return 0n;
    return roundHalfAwayFromZeroDivBigInt(p * scaledRatio, RATIO_SCALE_FACTOR);
  } catch {
    return 0n;
  }
}

function divPaise(p: bigint, divisor: number): bigint {
  if (!Number.isFinite(divisor) || divisor === 0) return 0n;
  try {
    const scaledDiv = parseDecimalToScaledBigInt(divisor.toFixed(RATIO_SCALE_DIGITS), RATIO_SCALE_DIGITS);
    if (scaledDiv === null || scaledDiv === 0n) return 0n;
    return roundHalfAwayFromZeroDivBigInt(p * RATIO_SCALE_FACTOR, scaledDiv);
  } catch {
    return 0n;
  }
}

function minPaise(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

function maxPaise(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

function futureValueLumpAndSip(
  principal: number,
  monthlySip: number,
  annualReturnPct: number,
  months: number,
  stepUpAnnualPct = 0
): number {
  let bal = Math.max(0, principal);
  const rM = annualReturnPct / 100 / 12;
  let sip = Math.max(0, monthlySip);
  for (let m = 1; m <= months; m++) {
    if (m > 1 && (m - 1) % 12 === 0 && stepUpAnnualPct !== 0) {
      sip = Math.max(0, sip * (1 + stepUpAnnualPct / 100));
    }
    bal = bal * (1 + rM) + sip;
  }
  return bal;
}

function computeMonthlyEmiPaise(principalPaise: bigint, annualRatePct: number, tenureMonths: number): bigint {
  if (principalPaise <= 0n || tenureMonths <= 0) return 0n;
  const r = annualRatePct / 100 / 12;
  if (r <= 0) return divPaise(principalPaise, tenureMonths);
  const factor = (1 + r) ** tenureMonths;
  return mulPaise(principalPaise, (r * factor) / (factor - 1));
}

function remainingTenureAfterPrepayment(
  principal: number,
  annualRatePct: number,
  monthlyEmi: number,
  prepayment: number,
  origTenureMonths: number
) {
  const newPrincipal = Math.max(0, principal - Math.max(0, prepayment));
  if (newPrincipal <= 0) {
    const origTotalPaid = monthlyEmi * origTenureMonths;
    return {
      new_principal: 0,
      new_tenure_months: 0,
      months_saved: origTenureMonths,
      interest_saved: roundMoney(Math.max(0, origTotalPaid - principal)),
    };
  }
  const r = annualRatePct / 100 / 12;
  if (r <= 0) {
    const newMonths = monthlyEmi > 0 ? Math.ceil(newPrincipal / monthlyEmi) : origTenureMonths;
    return {
      new_principal: roundMoney(newPrincipal),
      new_tenure_months: newMonths,
      months_saved: Math.max(0, origTenureMonths - newMonths),
      interest_saved: 0,
    };
  }
  let bal = newPrincipal;
  let months = 0;
  let totalPaidNew = 0;
  while (bal > 0.01 && months < 600) {
    const interest = bal * r;
    if (monthlyEmi <= interest) {
      months = origTenureMonths;
      break;
    }
    const payment = Math.min(monthlyEmi, bal + interest);
    bal = bal + interest - payment;
    totalPaidNew += payment;
    months++;
  }
  const origTotalInterest = Math.max(0, monthlyEmi * origTenureMonths - principal);
  const newTotalInterest = Math.max(0, totalPaidNew - newPrincipal);
  return {
    new_principal: roundMoney(newPrincipal),
    new_tenure_months: months,
    months_saved: Math.max(0, origTenureMonths - months),
    interest_saved: roundMoney(Math.max(0, origTotalInterest - newTotalInterest)),
  };
}

export function forecastCashflow306090TS(inputs: Record<string, unknown>) {
  const currency = String(inputs.currency || "INR").trim().toUpperCase() || "INR";
  const startingCashP = toPaiseBigInt(inputs.liquid_cash ?? 0);
  const monthlyIncomeP = toNonNegPaiseBigInt(inputs.expected_monthly_income ?? 0);
  const monthlyRecurringP = toNonNegPaiseBigInt(inputs.recurring_monthly_expenses ?? 0);
  const monthlyEmiP = toNonNegPaiseBigInt(inputs.monthly_emi_obligations ?? 0);
  const monthlySipP = toNonNegPaiseBigInt(inputs.monthly_sip_obligations ?? 0);
  const upcomingBills30dP = toNonNegPaiseBigInt(inputs.upcoming_bills_30d ?? 0);
  const predictedVarP = toNonNegPaiseBigInt(inputs.predicted_variable_monthly_spend ?? 0);

  const scheduled = Array.isArray(inputs.scheduled_obligations)
    ? (inputs.scheduled_obligations as Array<Record<string, unknown>>)
    : [];
  let item30P = 0n;
  let item60P = 0n;
  let item90P = 0n;
  for (const it of scheduled) {
    const d = Number(it.days_until_due ?? 30);
    const aP = toNonNegPaiseBigInt(it.amount ?? 0);
    if (d >= 0 && d <= 30) item30P += aP;
    if (d >= 0 && d <= 60) item60P += aP;
    if (d >= 0 && d <= 90) item90P += aP;
  }

  const horizons = [];
  const shortfallWarnings: string[] = [];

  for (const [days, mult] of [
    [30, 1n],
    [60, 2n],
    [90, 3n],
  ] as const) {
    const estIncomeP = monthlyIncomeP * mult;
    const estRecurringP = monthlyRecurringP * mult;
    const estEmiP = monthlyEmiP * mult;
    const estSipP = monthlySipP * mult;
    const itemizedExtraP = days === 30 ? item30P : days === 60 ? item60P : item90P;
    const estBillsP = maxPaise(upcomingBills30dP, itemizedExtraP);
    const predVarP = predictedVarP * mult;
    const totalOutflowP = estRecurringP + estEmiP + estSipP + estBillsP + predVarP;
    const netChangeP = estIncomeP - totalOutflowP;
    const projectedBalP = startingCashP + netChangeP;

    if (projectedBalP < 0n) {
      shortfallWarnings.push(`${days}-day projected cash balance turns negative (${fromPaise(projectedBalP)} ${currency}).`);
    } else if (startingCashP > 0n && projectedBalP < mulPaise(startingCashP, 0.25)) {
      shortfallWarnings.push(`${days}-day projected cash drops below 25% of current liquid reserves.`);
    }

    horizons.push({
      horizon_days: days,
      starting_liquid_balance: fromPaise(startingCashP),
      expected_income: fromPaise(estIncomeP),
      recurring_expenses: fromPaise(estRecurringP),
      emi_obligations: fromPaise(estEmiP),
      sip_obligations: fromPaise(estSipP),
      upcoming_bills: fromPaise(estBillsP),
      predicted_variable_spend: fromPaise(predVarP),
      total_projected_outflows: fromPaise(totalOutflowP),
      projected_net_cashflow: fromPaise(netChangeP),
      projected_cash_balance: fromPaise(projectedBalP),
      status: projectedBalP < 0n ? "DEFICIT" : projectedBalP < estEmiP + estBillsP ? "TIGHT" : "HEALTHY",
    });
  }

  return {
    currency,
    starting_liquid_balance: fromPaise(startingCashP),
    data_classification: {
      starting_liquid_balance: "ACTUAL",
      expected_income: "ESTIMATED",
      recurring_expenses: "ESTIMATED",
      emi_obligations: "ESTIMATED",
      sip_obligations: "ESTIMATED",
      upcoming_bills: "ESTIMATED",
      predicted_variable_spend: "PREDICTED",
      projected_cash_balance: "PREDICTED",
    },
    horizons,
    shortfall_warnings: shortfallWarnings,
  };
}

export function forecastWealthScenariosTS(inputs: Record<string, unknown>) {
  const currency = String(inputs.currency || "INR").trim().toUpperCase() || "INR";
  const currentNw = Number(inputs.current_net_worth ?? 0) || 0;
  const currentInv = Math.max(0, Number(inputs.current_investments ?? currentNw) || 0);
  const monthlyInv = Math.max(0, Number(inputs.monthly_investment ?? 0) || 0);
  const stepUpPct = Number(inputs.annual_sip_step_up_pct ?? 5.0) || 0;
  const horizonYears = Math.max(1, Math.min(50, Math.trunc(Number(inputs.horizon_years ?? 20))));
  const inflationPct = Math.max(0, Math.min(20, Number(inputs.inflation_pct ?? 6.0) || 0));

  const baseReturnPct = Number(inputs.base_annual_return_pct ?? 11.0);
  const bestReturnPct = Number(inputs.best_annual_return_pct ?? baseReturnPct + 3.0);
  const adverseReturnPct = Number(inputs.adverse_annual_return_pct ?? Math.max(2.0, baseReturnPct - 4.0));

  const trajectory = [];
  const nonInvDelta = currentNw - currentInv;
  for (let yr = 1; yr <= horizonYears; yr++) {
    const months = yr * 12;
    const inflFactor = (1 + inflationPct / 100) ** yr;
    const baseNom = nonInvDelta + futureValueLumpAndSip(currentInv, monthlyInv, baseReturnPct, months, stepUpPct);
    const bestNom = nonInvDelta + futureValueLumpAndSip(currentInv, monthlyInv, bestReturnPct, months, stepUpPct);
    const advNom = nonInvDelta + futureValueLumpAndSip(currentInv, monthlyInv, adverseReturnPct, months, stepUpPct);
    trajectory.push({
      year: yr,
      base_nominal: roundMoney(baseNom),
      base_real_inflation_adjusted: roundMoney(baseNom / inflFactor),
      best_nominal: roundMoney(bestNom),
      best_real_inflation_adjusted: roundMoney(bestNom / inflFactor),
      adverse_nominal: roundMoney(advNom),
      adverse_real_inflation_adjusted: roundMoney(advNom / inflFactor),
    });
  }

  let retirementEstimate = null;
  if (inputs.current_age !== undefined && inputs.retirement_age !== undefined) {
    const yrsToRet = Math.max(0, Math.trunc(Number(inputs.retirement_age)) - Math.trunc(Number(inputs.current_age)));
    const retInfl = (1 + inflationPct / 100) ** yrsToRet;
    const projCorpus = futureValueLumpAndSip(currentInv, monthlyInv, baseReturnPct, yrsToRet * 12, stepUpPct);
    const monthlyToday = Math.max(0, Number(inputs.expected_monthly_retirement_expense ?? 0) || 0);
    const inflatedMonthly = monthlyToday * retInfl;
    const swrPct = Number(inputs.safe_withdrawal_rate_pct ?? 4.0) || 4.0;
    const requiredCorpus = swrPct > 0 ? (inflatedMonthly * 12) / (swrPct / 100) : inflatedMonthly * 12 * 25;
    const shortfall = Math.max(0, requiredCorpus - projCorpus);
    retirementEstimate = {
      years_to_retirement: yrsToRet,
      projected_corpus_nominal: roundMoney(projCorpus),
      projected_corpus_real_today: roundMoney(retInfl > 0 ? projCorpus / retInfl : projCorpus),
      inflated_monthly_expense_at_retirement: roundMoney(inflatedMonthly),
      required_corpus_for_swr: roundMoney(requiredCorpus),
      shortfall: roundMoney(shortfall),
      surplus: roundMoney(Math.max(0, projCorpus - requiredCorpus)),
      on_track: shortfall <= 0,
      safe_withdrawal_rate_pct: swrPct,
    };
  }

  const last = trajectory[trajectory.length - 1];

  const milestoneYears = [1, 3, 5, 10];
  const milestoneHorizons: Record<string, {
    year: number;
    base_nominal: number;
    base_real_inflation_adjusted: number;
    best_nominal: number;
    adverse_nominal: number;
  }> = {};
  for (const mYr of milestoneYears) {
    const mMonths = mYr * 12;
    const mInfl = (1 + inflationPct / 100) ** mYr;
    const mBase = nonInvDelta + futureValueLumpAndSip(currentInv, monthlyInv, baseReturnPct, mMonths, stepUpPct);
    const mBest = nonInvDelta + futureValueLumpAndSip(currentInv, monthlyInv, bestReturnPct, mMonths, stepUpPct);
    const mAdv = nonInvDelta + futureValueLumpAndSip(currentInv, monthlyInv, adverseReturnPct, mMonths, stepUpPct);
    milestoneHorizons[`${mYr}y`] = {
      year: mYr,
      base_nominal: roundMoney(mBase),
      base_real_inflation_adjusted: roundMoney(mBase / mInfl),
      best_nominal: roundMoney(mBest),
      adverse_nominal: roundMoney(mAdv),
    };
  }

  // Deterministic-seeded Monte Carlo fan chart (matching Python WealthForecastEngine)
  const annualVolPct = Math.max(0, Math.min(60, Number(inputs.annual_volatility_pct ?? 15.0) || 0));
  const numSims = Math.max(100, Math.min(2000, Math.trunc(Number(inputs.num_simulations ?? 500))));
  const seedVal = inputs.random_seed !== undefined && inputs.random_seed !== null ? Math.trunc(Number(inputs.random_seed)) : 42;
  let rngState = (seedVal >>> 0) || 1;
  const nextRand = () => {
    rngState = (1664525 * rngState + 1013904223) >>> 0;
    return Math.max(1e-12, rngState / 4294967296);
  };
  const nextNormal = () => {
    const u1 = nextRand();
    const u2 = nextRand();
    return Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
  };

  const muAnn = baseReturnPct / 100;
  const sigmaAnn = annualVolPct / 100;
  const muM = (muAnn - 0.5 * sigmaAnn * sigmaAnn) / 12;
  const sigmaM = sigmaAnn / Math.sqrt(12);
  const totalMonths = horizonYears * 12;
  const checkpoints = Array.from(new Set([1, 3, 5, 10, horizonYears].filter((y) => y >= 1 && y <= horizonYears))).sort((a, b) => a - b);
  const mcByYear = new Map<number, number[]>();
  for (const y of checkpoints) mcByYear.set(y, []);

  for (let s = 0; s < numSims; s++) {
    let balF = currentInv;
    for (let m = 1; m <= totalMonths; m++) {
      const yrIdx = Math.floor((m - 1) / 12);
      const sipM = Math.max(0, monthlyInv * (1 + stepUpPct / 100) ** yrIdx);
      const rM = Math.exp(muM + sigmaM * nextNormal());
      balF = balF * rM + sipM;
      if (m % 12 === 0) {
        const y = m / 12;
        const bucket = mcByYear.get(y);
        if (bucket) bucket.push(balF + nonInvDelta);
      }
    }
  }

  const pctSorted = (arr: number[], q: number) => {
    if (arr.length === 0) return 0;
    const pos = q * (arr.length - 1);
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    const v = lo === hi ? arr[lo] : arr[lo] * (1 - (pos - lo)) + arr[hi] * (pos - lo);
    return roundMoney(v);
  };

  const monteCarloBands = checkpoints.map((y) => {
    const pts = (mcByYear.get(y) || []).sort((a, b) => a - b);
    const inflF = (1 + inflationPct / 100) ** y;
    const p50 = pctSorted(pts, 0.5);
    return {
      year: y,
      p10_nominal: pctSorted(pts, 0.1),
      p25_nominal: pctSorted(pts, 0.25),
      p50_median_nominal: p50,
      p75_nominal: pctSorted(pts, 0.75),
      p90_nominal: pctSorted(pts, 0.9),
      p50_median_real: roundMoney(p50 / inflF),
    };
  });

  return {
    currency,
    assumptions: {
      horizon_years: horizonYears,
      inflation_pct: inflationPct,
      step_up_annual_pct: stepUpPct,
      returns_pct: { best_case: bestReturnPct, base_case: baseReturnPct, adverse_case: adverseReturnPct },
    },
    summary: {
      current_net_worth: roundMoney(currentNw),
      base_case_end_nominal: last.base_nominal,
      base_case_end_real: last.base_real_inflation_adjusted,
      best_case_end_nominal: last.best_nominal,
      adverse_case_end_nominal: last.adverse_nominal,
    },
    milestone_horizons: milestoneHorizons,
    monte_carlo_bands: monteCarloBands,
    assumptions_vs_historical: {
      return_model: "ASSUMED_PARAMETRIC_LOGNORMAL",
      expected_annual_return_pct: roundMoney(baseReturnPct),
      assumed_annual_volatility_pct: roundMoney(annualVolPct),
      assumed_inflation_pct: roundMoney(inflationPct),
      simulations: numSims,
      is_assumption_driven: true,
      historical_backtest_used: false,
    },
    trajectory,
    retirement_estimate: retirementEstimate,
    data_classification: "PREDICTED_DETERMINISTIC",
  };
}

interface WhatIfTrajectoryResult {
  endLiquidP: bigint;
  endMarketP: bigint;
  cumulativeDeficitP: bigint;
  exhaustionMonth: number | null;
  effectiveMonthlySipP: bigint;
  finalMonthlySipP: bigint;
}

function projectWhatIfTrajectoryTS(
  liquidStartP: bigint,
  marketStartP: bigint,
  totalMonths: number,
  jobLossMonths: number,
  monthlyIncomeP: bigint,
  baseMonthlyExpenseP: bigint,
  plannedSipP: bigint,
  annualReturnPct: number,
  addedLoanEmiP = 0n,
  addedLoanTenureMonths = 0,
  stepUpAnnualPct = 0,
  existingLoanEmiSavedAfterMonth = 0,
  existingLoanEmiAmountP = 0n
): WhatIfTrajectoryResult {
  const onePlusRm = 1 + annualReturnPct / 100 / 12;
  let runningLiquid = maxPaise(0n, liquidStartP);
  let runningMarket = maxPaise(0n, marketStartP);
  let cumulativeDeficit = 0n;
  let exhaustionMonth: number | null = null;
  let firstSip = 0n;
  let lastSip = 0n;

  for (let m = 1; m <= totalMonths; m += 1) {
    if (m <= jobLossMonths) {
      runningMarket = mulPaise(runningMarket, onePlusRm);
      continue;
    }

    const yearIdx = Math.floor((m - 1) / 12);
    const sipTarget = maxPaise(0n, mulPaise(plannedSipP, (1 + Math.max(0, stepUpAnnualPct) / 100) ** yearIdx));
    const ongoingAddedEmi = addedLoanEmiP > 0n && m <= addedLoanTenureMonths ? addedLoanEmiP : 0n;
    const prepayFreedCash =
      existingLoanEmiSavedAfterMonth > 0 && existingLoanEmiAmountP > 0n && m > existingLoanEmiSavedAfterMonth
        ? existingLoanEmiAmountP
        : 0n;
    const mExpense = maxPaise(0n, baseMonthlyExpenseP + ongoingAddedEmi - prepayFreedCash);
    const mDisposable = monthlyIncomeP - mExpense;

    let mSip = 0n;
    if (mDisposable < 0n) {
      const burn = -mDisposable;
      const fromLiq = minPaise(runningLiquid, burn);
      runningLiquid = maxPaise(0n, runningLiquid - fromLiq);
      let rem = maxPaise(0n, burn - fromLiq);
      if (rem > 0n) {
        const fromMkt = minPaise(runningMarket, rem);
        runningMarket = maxPaise(0n, runningMarket - fromMkt);
        rem = maxPaise(0n, rem - fromMkt);
      }
      if (rem > 0n) {
        cumulativeDeficit += rem;
      }
      if (exhaustionMonth === null && runningLiquid <= 0n) {
        exhaustionMonth = m;
      }
    } else {
      mSip = minPaise(sipTarget, mDisposable);
      const mUninvested = maxPaise(0n, mDisposable - mSip);
      runningLiquid += mUninvested;
    }

    if (m === jobLossMonths + 1) {
      firstSip = mSip;
    }
    lastSip = mSip;
    runningMarket = mulPaise(runningMarket + mSip, onePlusRm);
  }

  return {
    endLiquidP: runningLiquid,
    endMarketP: runningMarket,
    cumulativeDeficitP: cumulativeDeficit,
    exhaustionMonth,
    effectiveMonthlySipP: totalMonths > jobLossMonths ? firstSip : 0n,
    finalMonthlySipP: totalMonths > jobLossMonths ? lastSip : 0n,
  };
}

export function simulateWhatIfScenarioTS(inputs: Record<string, unknown>) {
  const currency = String(inputs.currency || "INR").trim().toUpperCase() || "INR";
  const liquidCashP = toNonNegPaiseBigInt(inputs.liquid_cash ?? 0);
  const marketAssetsP = toNonNegPaiseBigInt(inputs.invested_market_assets ?? 0);
  const otherAssetsP = toNonNegPaiseBigInt(inputs.other_assets ?? 0);
  const totalLiabilitiesP = toNonNegPaiseBigInt(inputs.total_liabilities ?? 0);
  const monthlyIncomeP = toNonNegPaiseBigInt(inputs.monthly_income ?? 0);
  const monthlyExpenseP = toNonNegPaiseBigInt(inputs.monthly_expense ?? 0);
  const monthlySipP = toNonNegPaiseBigInt(inputs.monthly_investment ?? 0);
  const horizonYears = Math.max(1, Math.min(40, Math.trunc(Number(inputs.horizon_years ?? 10))));
  const horizonMonths = horizonYears * 12;
  const expectedReturnPct = Number(inputs.base_annual_return_pct ?? 11.0);
  const stepUpAnnualPct = Math.max(0, Math.min(30, Number(inputs.step_up_annual_pct ?? 0) || 0));

  const salaryChangePct = Number(inputs.salary_change_pct ?? 0) || 0;
  const jobLossMonths = Math.max(0, Math.min(36, Math.trunc(Number(inputs.job_loss_months ?? 0))));
  const majorExpenseP = toNonNegPaiseBigInt(inputs.major_expense ?? 0);
  const additionalMonthlyInvP = toPaiseBigInt(inputs.additional_monthly_investment ?? 0);
  const monthlySavingsDeltaP = toPaiseBigInt(inputs.monthly_savings_delta ?? 0);
  const marketShockPct = Math.max(-95, Math.min(200, Number(inputs.market_shock_pct ?? 0) || 0));

  const baseInflationPct = Math.max(0, Math.min(20, Number(inputs.inflation_pct ?? 6.0) || 0));
  const inflationDeltaPct = Math.max(-5, Math.min(15, Number(inputs.inflation_delta_pct ?? 0) || 0));
  const interestRateDeltaPct = Math.max(-5, Math.min(10, Number(inputs.interest_rate_delta_pct ?? 0) || 0));
  const fxUsdInrShockPct = Math.max(-50, Math.min(100, Number(inputs.fx_usd_inr_shock_pct ?? 0) || 0));
  const realEstateShockPct = Math.max(-70, Math.min(100, Number(inputs.real_estate_shock_pct ?? 0) || 0));
  const realEstateAssetsP = toNonNegPaiseBigInt(inputs.real_estate_assets ?? 0);
  const fxExposedAssetsP = toNonNegPaiseBigInt(inputs.fx_exposed_assets ?? 0);
  const bondExposureP = toNonNegPaiseBigInt(inputs.bond_exposure ?? 0);
  const fixedIncomeDurationYears = Math.max(0, Math.min(30, Number(inputs.fixed_income_duration_years ?? 4.0) || 0));

  const loanPrincipalP = toNonNegPaiseBigInt(inputs.loan_principal ?? 0);
  const loanRatePct = Math.max(0, Number(inputs.loan_interest_rate_pct ?? 9.0) || 0);
  const loanTenureMonths = Math.max(0, Math.trunc(Number(inputs.loan_remaining_months ?? 0)));
  const loanPrepaymentP = toNonNegPaiseBigInt(inputs.loan_prepayment_amount ?? 0);

  const purchasedAssetInitialP = toNonNegPaiseBigInt(inputs.purchased_asset_initial_value ?? 0);
  const purchasedAssetAnnualChangePct = Math.max(
    -90,
    Math.min(50, Number(inputs.purchased_asset_annual_change_pct ?? 0) || 0)
  );
  const purchaseTxnCostsP = toNonNegPaiseBigInt(inputs.purchase_transaction_costs ?? 0);
  const addedLoanPrincipalP = toNonNegPaiseBigInt(inputs.added_loan_principal ?? 0);
  const addedLoanRatePct = Math.max(0, Number(inputs.added_loan_rate_pct ?? 9.5) || 0);
  const addedLoanTenureMonths = Math.max(0, Math.min(480, Math.trunc(Number(inputs.added_loan_tenure_months ?? 0))));

  const baselineNwP = liquidCashP + marketAssetsP + otherAssetsP - totalLiabilitiesP;
  const baselineSurplusP = monthlyIncomeP - monthlyExpenseP;
  const baselineRunway = monthlyExpenseP > 0n ? Number(liquidCashP) / Number(monthlyExpenseP) : null;
  const baselineTraj = projectWhatIfTrajectoryTS(
    liquidCashP,
    marketAssetsP,
    horizonMonths,
    0,
    monthlyIncomeP,
    monthlyExpenseP,
    monthlySipP,
    expectedReturnPct,
    0n,
    0,
    stepUpAnnualPct
  );
  const baselineHorizonNwP =
    baselineTraj.endLiquidP + otherAssetsP + baselineTraj.endMarketP - (totalLiabilitiesP + baselineTraj.cumulativeDeficitP);
  const baselineInflFactor = (1 + baseInflationPct / 100) ** horizonYears;
  const baselineRealHorizonNwP = divPaise(baselineHorizonNwP, baselineInflFactor);

  let monthlyEmiDeltaP = 0n;
  if (loanPrincipalP > 0n && loanTenureMonths > 0 && interestRateDeltaPct !== 0) {
    const remainingPrincipalP = maxPaise(0n, loanPrincipalP - loanPrepaymentP);
    const baseEmiRemP = computeMonthlyEmiPaise(remainingPrincipalP, loanRatePct, loanTenureMonths);
    const stressedEmiRemP = computeMonthlyEmiPaise(
      remainingPrincipalP,
      Math.max(0, loanRatePct + interestRateDeltaPct),
      loanTenureMonths
    );
    monthlyEmiDeltaP = stressedEmiRemP - baseEmiRemP;
  }

  const addedLoanEmiP =
    addedLoanPrincipalP > 0n && addedLoanTenureMonths > 0
      ? computeMonthlyEmiPaise(addedLoanPrincipalP, Math.max(0, addedLoanRatePct + interestRateDeltaPct), addedLoanTenureMonths)
      : 0n;

  const realEstateDeltaP = mulPaise(realEstateAssetsP, realEstateShockPct / 100);
  const fxDeltaP = mulPaise(fxExposedAssetsP, fxUsdInrShockPct / 100);
  const bondRateDeltaP = maxPaise(-bondExposureP, mulPaise(bondExposureP, -fixedIncomeDurationYears * (interestRateDeltaPct / 100)));

  const simIncomeP = maxPaise(0n, mulPaise(monthlyIncomeP, 1 + salaryChangePct / 100));
  const baseSimExpenseExclAddedLoanP = maxPaise(0n, monthlyExpenseP - monthlySavingsDeltaP + monthlyEmiDeltaP);
  const simExpenseP = maxPaise(0n, baseSimExpenseExclAddedLoanP + addedLoanEmiP);
  let simMarketAssetsP = maxPaise(0n, mulPaise(marketAssetsP, 1 + marketShockPct / 100));
  const simOtherAssetsP = maxPaise(0n, otherAssetsP + realEstateDeltaP + fxDeltaP + bondRateDeltaP);

  const cashDrainP = majorExpenseP + purchaseTxnCostsP + BigInt(jobLossMonths) * simExpenseP + loanPrepaymentP;
  const simLiquidRawP = liquidCashP - cashDrainP;
  const emergencyDeficitP = simLiquidRawP < 0n ? -simLiquidRawP : 0n;
  const effectiveLiquidP = maxPaise(0n, simLiquidRawP);
  let uncoveredDeficitP = 0n;
  if (emergencyDeficitP > 0n) {
    const liquidatedFromInvP = minPaise(simMarketAssetsP, emergencyDeficitP);
    simMarketAssetsP = maxPaise(0n, simMarketAssetsP - liquidatedFromInvP);
    uncoveredDeficitP = maxPaise(0n, emergencyDeficitP - liquidatedFromInvP);
  }

  const simLiabilitiesP = maxPaise(0n, totalLiabilitiesP - minPaise(totalLiabilitiesP, loanPrepaymentP));
  let prepaymentImpact: Record<string, number> | null = null;
  let existingLoanEmiP = 0n;
  let existingLoanNewTenure = 0;
  if (loanPrincipalP > 0n && loanTenureMonths > 0 && loanPrepaymentP > 0n) {
    existingLoanEmiP = computeMonthlyEmiPaise(loanPrincipalP, loanRatePct, loanTenureMonths);
    prepaymentImpact = remainingTenureAfterPrepayment(
      fromPaise(loanPrincipalP),
      loanRatePct,
      fromPaise(existingLoanEmiP),
      fromPaise(loanPrepaymentP),
      loanTenureMonths
    );
    existingLoanNewTenure = Number(prepaymentImpact.new_tenure_months ?? loanTenureMonths);
  }

  const plannedSipP = maxPaise(0n, monthlySipP + additionalMonthlyInvP);
  const simTraj = projectWhatIfTrajectoryTS(
    effectiveLiquidP,
    simMarketAssetsP,
    horizonMonths,
    jobLossMonths,
    simIncomeP,
    baseSimExpenseExclAddedLoanP,
    plannedSipP,
    expectedReturnPct,
    addedLoanEmiP,
    addedLoanTenureMonths,
    stepUpAnnualPct,
    existingLoanNewTenure,
    existingLoanEmiP
  );

  const purchasedAssetHorizonP = maxPaise(
    0n,
    mulPaise(purchasedAssetInitialP, (1 + purchasedAssetAnnualChangePct / 100) ** horizonYears)
  );
  let remainingAddedLoanHorizonP = 0n;
  if (addedLoanPrincipalP > 0n && addedLoanTenureMonths > 0) {
    const elapsedM = Math.min(horizonMonths, addedLoanTenureMonths);
    if (elapsedM < addedLoanTenureMonths) {
      const effAnnual = Math.max(0, addedLoanRatePct + interestRateDeltaPct);
      const rM = effAnnual / 100 / 12;
      if (rM <= 0) {
        remainingAddedLoanHorizonP = mulPaise(addedLoanPrincipalP, 1 - elapsedM / addedLoanTenureMonths);
      } else {
        const fN = (1 + rM) ** addedLoanTenureMonths;
        const fE = (1 + rM) ** elapsedM;
        remainingAddedLoanHorizonP = maxPaise(0n, mulPaise(addedLoanPrincipalP, (fN - fE) / (fN - 1)));
      }
    }
  }

  const simImmediateNwP =
    effectiveLiquidP +
    simMarketAssetsP +
    simOtherAssetsP +
    purchasedAssetInitialP -
    (simLiabilitiesP + addedLoanPrincipalP + uncoveredDeficitP);
  const totalHorizonDeficitP = uncoveredDeficitP + simTraj.cumulativeDeficitP;
  const simHorizonNwP =
    simTraj.endLiquidP +
    simOtherAssetsP +
    simTraj.endMarketP +
    purchasedAssetHorizonP -
    (simLiabilitiesP + remainingAddedLoanHorizonP + totalHorizonDeficitP);
  const stressedInflationPct = Math.max(0, baseInflationPct + inflationDeltaPct);
  const simInflFactor = (1 + stressedInflationPct / 100) ** horizonYears;
  const simRealHorizonNwP = divPaise(simHorizonNwP, simInflFactor);
  const simRunway = simExpenseP > 0n ? Number(effectiveLiquidP) / Number(simExpenseP) : null;

  const computeBandNw = (retPct: number, inflPct: number) => {
    const t = projectWhatIfTrajectoryTS(
      effectiveLiquidP,
      simMarketAssetsP,
      horizonMonths,
      jobLossMonths,
      simIncomeP,
      baseSimExpenseExclAddedLoanP,
      plannedSipP,
      retPct,
      addedLoanEmiP,
      addedLoanTenureMonths,
      stepUpAnnualPct,
      existingLoanNewTenure,
      existingLoanEmiP
    );
    const nomP =
      t.endLiquidP +
      simOtherAssetsP +
      t.endMarketP +
      purchasedAssetHorizonP -
      (simLiabilitiesP + remainingAddedLoanHorizonP + uncoveredDeficitP + t.cumulativeDeficitP);
    const infF = (1 + Math.max(0, inflPct) / 100) ** horizonYears;
    return {
      annual_return_pct: roundMoney(retPct),
      inflation_pct: roundMoney(Math.max(0, inflPct)),
      projected_horizon_net_worth: fromPaise(nomP),
      real_horizon_net_worth: fromPaise(divPaise(nomP, infF)),
    };
  };

  const scenario_bands = {
    optimistic: computeBandNw(expectedReturnPct + 3.0, Math.max(1.0, stressedInflationPct - 1.0)),
    base: computeBandNw(expectedReturnPct, stressedInflationPct),
    pessimistic: computeBandNw(Math.max(1.0, expectedReturnPct - 4.0), stressedInflationPct + 1.5),
  };

  const returnSensitivity = [-2.0, 0.0, 2.0].map((deltaRet) => {
    const band = computeBandNw(Math.max(0, expectedReturnPct + deltaRet), stressedInflationPct);
    return {
      return_delta_pct: deltaRet,
      annual_return_pct: band.annual_return_pct,
      projected_horizon_net_worth: band.projected_horizon_net_worth,
    };
  });

  const loanRateSensitivity =
    addedLoanPrincipalP > 0n && addedLoanTenureMonths > 0
      ? [-1.0, 0.0, 2.0].map((deltaRate) => {
          const rEff = Math.max(0, addedLoanRatePct + interestRateDeltaPct + deltaRate);
          return {
            rate_delta_pct: deltaRate,
            loan_rate_pct: roundMoney(rEff),
            monthly_emi: fromPaise(computeMonthlyEmiPaise(addedLoanPrincipalP, rEff, addedLoanTenureMonths)),
          };
        })
      : [];

  return {
    currency,
    mutated_records: false,
    scenario_classification: "HYPOTHETICAL_STRESS_TEST_NOT_A_FORECAST",
    baseline: {
      immediate_net_worth: fromPaise(baselineNwP),
      monthly_surplus: fromPaise(baselineSurplusP),
      emergency_runway_months: baselineRunway !== null ? roundMoney(baselineRunway) : null,
      horizon_years: horizonYears,
      projected_horizon_net_worth: fromPaise(baselineHorizonNwP),
      real_horizon_net_worth: fromPaise(baselineRealHorizonNwP),
    },
    simulated: {
      immediate_net_worth: fromPaise(simImmediateNwP),
      monthly_income: fromPaise(simIncomeP),
      monthly_expense: fromPaise(simExpenseP),
      monthly_surplus: fromPaise(simIncomeP - simExpenseP),
      effective_monthly_sip: fromPaise(simTraj.effectiveMonthlySipP),
      horizon_liquid_cash: fromPaise(simTraj.endLiquidP),
      cumulative_cashflow_deficit: fromPaise(totalHorizonDeficitP),
      cashflow_exhaustion_month: simTraj.exhaustionMonth,
      liquid_cash_after_shock: fromPaise(effectiveLiquidP),
      cash_shortfall_requiring_liquidation: fromPaise(emergencyDeficitP),
      emergency_runway_months: simRunway !== null ? roundMoney(simRunway) : null,
      projected_horizon_net_worth: fromPaise(simHorizonNwP),
      real_horizon_net_worth: fromPaise(simRealHorizonNwP),
      stressed_inflation_pct: roundMoney(stressedInflationPct),
    },
    delta: {
      immediate_net_worth_delta: fromPaise(simImmediateNwP - baselineNwP),
      horizon_net_worth_delta: fromPaise(simHorizonNwP - baselineHorizonNwP),
      real_horizon_net_worth_delta: fromPaise(simRealHorizonNwP - baselineRealHorizonNwP),
      monthly_surplus_delta: fromPaise(simIncomeP - simExpenseP - baselineSurplusP),
    },
    scenario_bands,
    sensitivity_matrix: {
      return_rate: returnSensitivity,
      loan_rate: loanRateSensitivity,
    },
    stress_impacts: {
      real_estate_delta: fromPaise(realEstateDeltaP),
      fx_delta: fromPaise(fxDeltaP),
      bond_rate_delta: fromPaise(bondRateDeltaP),
      monthly_emi_delta: fromPaise(monthlyEmiDeltaP),
    },
    loan_prepayment_impact: prepaymentImpact,
  };
}
