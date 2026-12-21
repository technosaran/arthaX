/**
 * ArthaX Financial Calculation Engine - Wealth Forecasting & Scenario Simulator (TS Parity)
 * Mirrors calculation_engine/modules/wealth_forecast_engine.py identically.
 */

function round2(val: number): number {
  return Math.round(val * 100) / 100;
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

function computeMonthlyEmi(principal: number, annualRatePct: number, tenureMonths: number): number {
  if (principal <= 0 || tenureMonths <= 0) return 0;
  const r = annualRatePct / 100 / 12;
  if (r <= 0) return principal / tenureMonths;
  const factor = (1 + r) ** tenureMonths;
  return (principal * r * factor) / (factor - 1);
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
      interest_saved: round2(Math.max(0, origTotalPaid - principal)),
    };
  }
  const r = annualRatePct / 100 / 12;
  if (r <= 0) {
    const newMonths = monthlyEmi > 0 ? Math.ceil(newPrincipal / monthlyEmi) : origTenureMonths;
    return {
      new_principal: round2(newPrincipal),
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
    new_principal: round2(newPrincipal),
    new_tenure_months: months,
    months_saved: Math.max(0, origTenureMonths - months),
    interest_saved: round2(Math.max(0, origTotalInterest - newTotalInterest)),
  };
}

export function forecastCashflow306090TS(inputs: Record<string, unknown>) {
  const currency = String(inputs.currency || "INR").trim().toUpperCase() || "INR";
  const startingCash = Number(inputs.liquid_cash ?? 0) || 0;
  const monthlyIncome = Math.max(0, Number(inputs.expected_monthly_income ?? 0) || 0);
  const monthlyRecurring = Math.max(0, Number(inputs.recurring_monthly_expenses ?? 0) || 0);
  const monthlyEmi = Math.max(0, Number(inputs.monthly_emi_obligations ?? 0) || 0);
  const monthlySip = Math.max(0, Number(inputs.monthly_sip_obligations ?? 0) || 0);
  const upcomingBills30d = Math.max(0, Number(inputs.upcoming_bills_30d ?? 0) || 0);
  const predictedVar = Math.max(0, Number(inputs.predicted_variable_monthly_spend ?? 0) || 0);

  const scheduled = Array.isArray(inputs.scheduled_obligations)
    ? (inputs.scheduled_obligations as Array<Record<string, unknown>>)
    : [];
  let item30 = 0;
  let item60 = 0;
  let item90 = 0;
  for (const it of scheduled) {
    const d = Number(it.days_until_due ?? 30);
    const a = Math.max(0, Number(it.amount ?? 0) || 0);
    if (d >= 0 && d <= 30) item30 += a;
    if (d >= 0 && d <= 60) item60 += a;
    if (d >= 0 && d <= 90) item90 += a;
  }

  const horizons = [];
  const shortfallWarnings: string[] = [];

  for (const [days, mult] of [
    [30, 1.0],
    [60, 2.0],
    [90, 3.0],
  ] as const) {
    const estIncome = monthlyIncome * mult;
    const estRecurring = monthlyRecurring * mult;
    const estEmi = monthlyEmi * mult;
    const estSip = monthlySip * mult;
    const itemizedExtra = days === 30 ? item30 : days === 60 ? item60 : item90;
    const estBills = Math.max(upcomingBills30d, itemizedExtra);
    const predVar = predictedVar * mult;
    const totalOutflow = estRecurring + estEmi + estSip + estBills + predVar;
    const netChange = estIncome - totalOutflow;
    const projectedBal = startingCash + netChange;

    if (projectedBal < 0) {
      shortfallWarnings.push(`${days}-day projected cash balance turns negative (${round2(projectedBal)} ${currency}).`);
    } else if (startingCash > 0 && projectedBal < startingCash * 0.25) {
      shortfallWarnings.push(`${days}-day projected cash drops below 25% of current liquid reserves.`);
    }

    horizons.push({
      horizon_days: days,
      starting_liquid_balance: round2(startingCash),
      expected_income: round2(estIncome),
      recurring_expenses: round2(estRecurring),
      emi_obligations: round2(estEmi),
      sip_obligations: round2(estSip),
      upcoming_bills: round2(estBills),
      predicted_variable_spend: round2(predVar),
      total_projected_outflows: round2(totalOutflow),
      projected_net_cashflow: round2(netChange),
      projected_cash_balance: round2(projectedBal),
      status: projectedBal < 0 ? "DEFICIT" : projectedBal < estEmi + estBills ? "TIGHT" : "HEALTHY",
    });
  }

  return {
    currency,
    starting_liquid_balance: round2(startingCash),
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
      base_nominal: round2(baseNom),
      base_real_inflation_adjusted: round2(baseNom / inflFactor),
      best_nominal: round2(bestNom),
      best_real_inflation_adjusted: round2(bestNom / inflFactor),
      adverse_nominal: round2(advNom),
      adverse_real_inflation_adjusted: round2(advNom / inflFactor),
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
      projected_corpus_nominal: round2(projCorpus),
      projected_corpus_real_today: round2(retInfl > 0 ? projCorpus / retInfl : projCorpus),
      inflated_monthly_expense_at_retirement: round2(inflatedMonthly),
      required_corpus_for_swr: round2(requiredCorpus),
      shortfall: round2(shortfall),
      surplus: round2(Math.max(0, projCorpus - requiredCorpus)),
      on_track: shortfall <= 0,
      safe_withdrawal_rate_pct: swrPct,
    };
  }

  const last = trajectory[trajectory.length - 1];
  return {
    currency,
    assumptions: {
      horizon_years: horizonYears,
      inflation_pct: inflationPct,
      step_up_annual_pct: stepUpPct,
      returns_pct: { best_case: bestReturnPct, base_case: baseReturnPct, adverse_case: adverseReturnPct },
    },
    summary: {
      current_net_worth: round2(currentNw),
      base_case_end_nominal: last.base_nominal,
      base_case_end_real: last.base_real_inflation_adjusted,
      best_case_end_nominal: last.best_nominal,
      adverse_case_end_nominal: last.adverse_nominal,
    },
    trajectory,
    retirement_estimate: retirementEstimate,
    data_classification: "PREDICTED_DETERMINISTIC",
  };
}

interface WhatIfTrajectoryResult {
  endLiquid: number;
  endMarket: number;
  cumulativeDeficit: number;
  exhaustionMonth: number | null;
  effectiveMonthlySip: number;
  finalMonthlySip: number;
}

function projectWhatIfTrajectoryTS(
  liquidStart: number,
  marketStart: number,
  totalMonths: number,
  jobLossMonths: number,
  monthlyIncome: number,
  baseMonthlyExpense: number,
  plannedSip: number,
  annualReturnPct: number,
  addedLoanEmi = 0,
  addedLoanTenureMonths = 0,
  stepUpAnnualPct = 0,
  existingLoanEmiSavedAfterMonth = 0,
  existingLoanEmiAmount = 0
): WhatIfTrajectoryResult {
  const rM = annualReturnPct / 100 / 12;
  let runningLiquid = Math.max(0, liquidStart);
  let runningMarket = Math.max(0, marketStart);
  let cumulativeDeficit = 0;
  let exhaustionMonth: number | null = null;
  let firstSip = 0;
  let lastSip = 0;

  for (let m = 1; m <= totalMonths; m += 1) {
    if (m <= jobLossMonths) {
      runningMarket = runningMarket * (1 + rM);
      continue;
    }

    const yearIdx = Math.floor((m - 1) / 12);
    const sipTarget = Math.max(0, plannedSip * (1 + Math.max(0, stepUpAnnualPct) / 100) ** yearIdx);
    const ongoingAddedEmi = addedLoanEmi > 0 && m <= addedLoanTenureMonths ? addedLoanEmi : 0;
    const prepayFreedCash =
      existingLoanEmiSavedAfterMonth > 0 && existingLoanEmiAmount > 0 && m > existingLoanEmiSavedAfterMonth
        ? existingLoanEmiAmount
        : 0;
    const mExpense = Math.max(0, baseMonthlyExpense + ongoingAddedEmi - prepayFreedCash);
    const mDisposable = monthlyIncome - mExpense;

    let mSip = 0;
    if (mDisposable < 0) {
      const burn = Math.abs(mDisposable);
      const fromLiq = Math.min(runningLiquid, burn);
      runningLiquid = Math.max(0, runningLiquid - fromLiq);
      let rem = Math.max(0, burn - fromLiq);
      if (rem > 0) {
        const fromMkt = Math.min(runningMarket, rem);
        runningMarket = Math.max(0, runningMarket - fromMkt);
        rem = Math.max(0, rem - fromMkt);
      }
      if (rem > 0) {
        cumulativeDeficit += rem;
      }
      if (exhaustionMonth === null && runningLiquid <= 0) {
        exhaustionMonth = m;
      }
    } else {
      mSip = Math.min(sipTarget, mDisposable);
      const mUninvested = Math.max(0, mDisposable - mSip);
      runningLiquid += mUninvested;
    }

    if (m === jobLossMonths + 1) {
      firstSip = mSip;
    }
    lastSip = mSip;
    runningMarket = (runningMarket + mSip) * (1 + rM);
  }

  return {
    endLiquid: runningLiquid,
    endMarket: runningMarket,
    cumulativeDeficit,
    exhaustionMonth,
    effectiveMonthlySip: totalMonths > jobLossMonths ? firstSip : 0,
    finalMonthlySip: totalMonths > jobLossMonths ? lastSip : 0,
  };
}

export function simulateWhatIfScenarioTS(inputs: Record<string, unknown>) {
  const currency = String(inputs.currency || "INR").trim().toUpperCase() || "INR";
  const liquidCash = Math.max(0, Number(inputs.liquid_cash ?? 0) || 0);
  const marketAssets = Math.max(0, Number(inputs.invested_market_assets ?? 0) || 0);
  const otherAssets = Math.max(0, Number(inputs.other_assets ?? 0) || 0);
  const totalLiabilities = Math.max(0, Number(inputs.total_liabilities ?? 0) || 0);
  const monthlyIncome = Math.max(0, Number(inputs.monthly_income ?? 0) || 0);
  const monthlyExpense = Math.max(0, Number(inputs.monthly_expense ?? 0) || 0);
  const monthlySip = Math.max(0, Number(inputs.monthly_investment ?? 0) || 0);
  const horizonYears = Math.max(1, Math.min(40, Math.trunc(Number(inputs.horizon_years ?? 10))));
  const horizonMonths = horizonYears * 12;
  const expectedReturnPct = Number(inputs.base_annual_return_pct ?? 11.0);
  const stepUpAnnualPct = Math.max(0, Math.min(30, Number(inputs.step_up_annual_pct ?? 0) || 0));

  const salaryChangePct = Number(inputs.salary_change_pct ?? 0) || 0;
  const jobLossMonths = Math.max(0, Math.min(36, Math.trunc(Number(inputs.job_loss_months ?? 0))));
  const majorExpense = Math.max(0, Number(inputs.major_expense ?? 0) || 0);
  const additionalMonthlyInv = Number(inputs.additional_monthly_investment ?? 0) || 0;
  const monthlySavingsDelta = Number(inputs.monthly_savings_delta ?? 0) || 0;
  const marketShockPct = Math.max(-95, Math.min(200, Number(inputs.market_shock_pct ?? 0) || 0));

  const baseInflationPct = Math.max(0, Math.min(20, Number(inputs.inflation_pct ?? 6.0) || 0));
  const inflationDeltaPct = Math.max(-5, Math.min(15, Number(inputs.inflation_delta_pct ?? 0) || 0));
  const interestRateDeltaPct = Math.max(-5, Math.min(10, Number(inputs.interest_rate_delta_pct ?? 0) || 0));
  const fxUsdInrShockPct = Math.max(-50, Math.min(100, Number(inputs.fx_usd_inr_shock_pct ?? 0) || 0));
  const realEstateShockPct = Math.max(-70, Math.min(100, Number(inputs.real_estate_shock_pct ?? 0) || 0));
  const realEstateAssets = Math.max(0, Number(inputs.real_estate_assets ?? 0) || 0);
  const fxExposedAssets = Math.max(0, Number(inputs.fx_exposed_assets ?? 0) || 0);
  const bondExposure = Math.max(0, Number(inputs.bond_exposure ?? 0) || 0);
  const fixedIncomeDurationYears = Math.max(0, Math.min(30, Number(inputs.fixed_income_duration_years ?? 4.0) || 0));

  const loanPrincipal = Math.max(0, Number(inputs.loan_principal ?? 0) || 0);
  const loanRatePct = Math.max(0, Number(inputs.loan_interest_rate_pct ?? 9.0) || 0);
  const loanTenureMonths = Math.max(0, Math.trunc(Number(inputs.loan_remaining_months ?? 0)));
  const loanPrepayment = Math.max(0, Number(inputs.loan_prepayment_amount ?? 0) || 0);

  const purchasedAssetInitial = Math.max(0, Number(inputs.purchased_asset_initial_value ?? 0) || 0);
  const purchasedAssetAnnualChangePct = Math.max(
    -90,
    Math.min(50, Number(inputs.purchased_asset_annual_change_pct ?? 0) || 0)
  );
  const purchaseTxnCosts = Math.max(0, Number(inputs.purchase_transaction_costs ?? 0) || 0);
  const addedLoanPrincipal = Math.max(0, Number(inputs.added_loan_principal ?? 0) || 0);
  const addedLoanRatePct = Math.max(0, Number(inputs.added_loan_rate_pct ?? 9.5) || 0);
  const addedLoanTenureMonths = Math.max(0, Math.min(480, Math.trunc(Number(inputs.added_loan_tenure_months ?? 0))));

  const baselineNw = liquidCash + marketAssets + otherAssets - totalLiabilities;
  const baselineSurplus = monthlyIncome - monthlyExpense;
  const baselineRunway = monthlyExpense > 0 ? liquidCash / monthlyExpense : null;
  const baselineTraj = projectWhatIfTrajectoryTS(
    liquidCash,
    marketAssets,
    horizonMonths,
    0,
    monthlyIncome,
    monthlyExpense,
    monthlySip,
    expectedReturnPct,
    0,
    0,
    stepUpAnnualPct
  );
  const baselineHorizonNw =
    baselineTraj.endLiquid + otherAssets + baselineTraj.endMarket - (totalLiabilities + baselineTraj.cumulativeDeficit);
  const baselineInflFactor = (1 + baseInflationPct / 100) ** horizonYears;
  const baselineRealHorizonNw = baselineHorizonNw / baselineInflFactor;

  let monthlyEmiDelta = 0;
  if (loanPrincipal > 0 && loanTenureMonths > 0 && interestRateDeltaPct !== 0) {
    const remainingPrincipal = Math.max(0, loanPrincipal - loanPrepayment);
    const baseEmiRem = computeMonthlyEmi(remainingPrincipal, loanRatePct, loanTenureMonths);
    const stressedEmiRem = computeMonthlyEmi(
      remainingPrincipal,
      Math.max(0, loanRatePct + interestRateDeltaPct),
      loanTenureMonths
    );
    monthlyEmiDelta = stressedEmiRem - baseEmiRem;
  }

  const addedLoanEmi =
    addedLoanPrincipal > 0 && addedLoanTenureMonths > 0
      ? computeMonthlyEmi(addedLoanPrincipal, Math.max(0, addedLoanRatePct + interestRateDeltaPct), addedLoanTenureMonths)
      : 0;

  const realEstateDelta = realEstateAssets * (realEstateShockPct / 100);
  const fxDelta = fxExposedAssets * (fxUsdInrShockPct / 100);
  const bondRateDelta = Math.max(-bondExposure, -bondExposure * fixedIncomeDurationYears * (interestRateDeltaPct / 100));

  const simIncome = Math.max(0, monthlyIncome * (1 + salaryChangePct / 100));
  const baseSimExpenseExclAddedLoan = Math.max(0, monthlyExpense - monthlySavingsDelta + monthlyEmiDelta);
  const simExpense = Math.max(0, baseSimExpenseExclAddedLoan + addedLoanEmi);
  let simMarketAssets = Math.max(0, marketAssets * (1 + marketShockPct / 100));
  const simOtherAssets = Math.max(0, otherAssets + realEstateDelta + fxDelta + bondRateDelta);

  const cashDrain = majorExpense + purchaseTxnCosts + jobLossMonths * simExpense + loanPrepayment;
  const simLiquidRaw = liquidCash - cashDrain;
  const emergencyDeficit = Math.abs(Math.min(0, simLiquidRaw));
  const effectiveLiquid = Math.max(0, simLiquidRaw);
  let uncoveredDeficit = 0;
  if (emergencyDeficit > 0) {
    const liquidatedFromInvestments = Math.min(simMarketAssets, emergencyDeficit);
    simMarketAssets = Math.max(0, simMarketAssets - liquidatedFromInvestments);
    uncoveredDeficit = Math.max(0, emergencyDeficit - liquidatedFromInvestments);
  }

  const simLiabilities = Math.max(0, totalLiabilities - Math.min(totalLiabilities, loanPrepayment));
  let prepaymentImpact: Record<string, number> | null = null;
  let existingLoanEmi = 0;
  let existingLoanNewTenure = 0;
  if (loanPrincipal > 0 && loanTenureMonths > 0 && loanPrepayment > 0) {
    existingLoanEmi = computeMonthlyEmi(loanPrincipal, loanRatePct, loanTenureMonths);
    prepaymentImpact = remainingTenureAfterPrepayment(loanPrincipal, loanRatePct, existingLoanEmi, loanPrepayment, loanTenureMonths);
    existingLoanNewTenure = Number(prepaymentImpact.new_tenure_months ?? loanTenureMonths);
  }

  const plannedSip = Math.max(0, monthlySip + additionalMonthlyInv);
  const simTraj = projectWhatIfTrajectoryTS(
    effectiveLiquid,
    simMarketAssets,
    horizonMonths,
    jobLossMonths,
    simIncome,
    baseSimExpenseExclAddedLoan,
    plannedSip,
    expectedReturnPct,
    addedLoanEmi,
    addedLoanTenureMonths,
    stepUpAnnualPct,
    existingLoanNewTenure,
    existingLoanEmi
  );

  const purchasedAssetHorizon = Math.max(
    0,
    purchasedAssetInitial * (1 + purchasedAssetAnnualChangePct / 100) ** horizonYears
  );
  let remainingAddedLoanHorizon = 0;
  if (addedLoanPrincipal > 0 && addedLoanTenureMonths > 0) {
    const elapsedM = Math.min(horizonMonths, addedLoanTenureMonths);
    if (elapsedM < addedLoanTenureMonths) {
      const effAnnual = Math.max(0, addedLoanRatePct + interestRateDeltaPct);
      const rM = effAnnual / 100 / 12;
      if (rM <= 0) {
        remainingAddedLoanHorizon = addedLoanPrincipal * (1 - elapsedM / addedLoanTenureMonths);
      } else {
        const fN = (1 + rM) ** addedLoanTenureMonths;
        const fE = (1 + rM) ** elapsedM;
        remainingAddedLoanHorizon = Math.max(0, (addedLoanPrincipal * (fN - fE)) / (fN - 1));
      }
    }
  }

  const simImmediateNw =
    effectiveLiquid +
    simMarketAssets +
    simOtherAssets +
    purchasedAssetInitial -
    (simLiabilities + addedLoanPrincipal + uncoveredDeficit);
  const totalHorizonDeficit = uncoveredDeficit + simTraj.cumulativeDeficit;
  const simHorizonNw =
    simTraj.endLiquid +
    simOtherAssets +
    simTraj.endMarket +
    purchasedAssetHorizon -
    (simLiabilities + remainingAddedLoanHorizon + totalHorizonDeficit);
  const stressedInflationPct = Math.max(0, baseInflationPct + inflationDeltaPct);
  const simInflFactor = (1 + stressedInflationPct / 100) ** horizonYears;
  const simRealHorizonNw = simHorizonNw / simInflFactor;
  const simRunway = simExpense > 0 ? effectiveLiquid / simExpense : null;

  const computeBandNw = (retPct: number, inflPct: number) => {
    const t = projectWhatIfTrajectoryTS(
      effectiveLiquid,
      simMarketAssets,
      horizonMonths,
      jobLossMonths,
      simIncome,
      baseSimExpenseExclAddedLoan,
      plannedSip,
      retPct,
      addedLoanEmi,
      addedLoanTenureMonths,
      stepUpAnnualPct,
      existingLoanNewTenure,
      existingLoanEmi
    );
    const nom =
      t.endLiquid +
      simOtherAssets +
      t.endMarket +
      purchasedAssetHorizon -
      (simLiabilities + remainingAddedLoanHorizon + uncoveredDeficit + t.cumulativeDeficit);
    const infF = (1 + Math.max(0, inflPct) / 100) ** horizonYears;
    return {
      annual_return_pct: round2(retPct),
      inflation_pct: round2(Math.max(0, inflPct)),
      projected_horizon_net_worth: round2(nom),
      real_horizon_net_worth: round2(nom / infF),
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
    addedLoanPrincipal > 0 && addedLoanTenureMonths > 0
      ? [-1.0, 0.0, 2.0].map((deltaRate) => {
          const rEff = Math.max(0, addedLoanRatePct + interestRateDeltaPct + deltaRate);
          return {
            rate_delta_pct: deltaRate,
            loan_rate_pct: round2(rEff),
            monthly_emi: round2(computeMonthlyEmi(addedLoanPrincipal, rEff, addedLoanTenureMonths)),
          };
        })
      : [];

  return {
    currency,
    mutated_records: false,
    scenario_classification: "HYPOTHETICAL_STRESS_TEST_NOT_A_FORECAST",
    baseline: {
      immediate_net_worth: round2(baselineNw),
      monthly_surplus: round2(baselineSurplus),
      emergency_runway_months: baselineRunway !== null ? round2(baselineRunway) : null,
      horizon_years: horizonYears,
      projected_horizon_net_worth: round2(baselineHorizonNw),
      real_horizon_net_worth: round2(baselineRealHorizonNw),
    },
    simulated: {
      immediate_net_worth: round2(simImmediateNw),
      monthly_income: round2(simIncome),
      monthly_expense: round2(simExpense),
      monthly_surplus: round2(simIncome - simExpense),
      effective_monthly_sip: round2(simTraj.effectiveMonthlySip),
      horizon_liquid_cash: round2(simTraj.endLiquid),
      cumulative_cashflow_deficit: round2(totalHorizonDeficit),
      cashflow_exhaustion_month: simTraj.exhaustionMonth,
      liquid_cash_after_shock: round2(effectiveLiquid),
      cash_shortfall_requiring_liquidation: round2(emergencyDeficit),
      emergency_runway_months: simRunway !== null ? round2(simRunway) : null,
      projected_horizon_net_worth: round2(simHorizonNw),
      real_horizon_net_worth: round2(simRealHorizonNw),
      stressed_inflation_pct: round2(stressedInflationPct),
    },
    delta: {
      immediate_net_worth_delta: round2(simImmediateNw - baselineNw),
      horizon_net_worth_delta: round2(simHorizonNw - baselineHorizonNw),
      real_horizon_net_worth_delta: round2(simRealHorizonNw - baselineRealHorizonNw),
      monthly_surplus_delta: round2(simIncome - simExpense - baselineSurplus),
    },
    scenario_bands,
    sensitivity_matrix: {
      return_rate: returnSensitivity,
      loan_rate: loanRateSensitivity,
    },
    stress_impacts: {
      real_estate_delta: round2(realEstateDelta),
      fx_delta: round2(fxDelta),
      bond_rate_delta: round2(bondRateDelta),
      monthly_emi_delta: round2(monthlyEmiDelta),
    },
    loan_prepayment_impact: prepaymentImpact,
  };
}
