/**
 * ArthaX Enterprise Embedded Financial Calculation Engine (TypeScript / Zero-Downtime)
 * Provides high-precision financial calculations locally in Node.js / Vercel Serverless
 * when the external Python microservice is offline or unreachable.
 * Guaranteed IEEE-754 precision compliance via integer-paise math.
 */

import {
  addMoney,
  subMoney,
  mulMoney,
  divMoney,
  sumMoney,
  roundMoney,
  percentMoney,
} from "@/utils/money";
import { normalizeCategoryName } from "@/utils/budgetUtils";
import { getCurrentMonthYear, getLocalDateString } from "@/utils/monthUtils";
import {
  TaxRuleOverride,
  TaxSlab,
  calculateProgressiveSlabTax,
  resolveTaxYearPreset,
} from "@/utils/taxRules";

export interface EmbeddedEngineResult<T = unknown> {
  success: boolean;
  data: T;
  _engine: "ts_embedded_engine";
  calculated_at: string;
}

// ---------------------------------------------------------------------------
// 1. Net Worth Calculation Engine
// ---------------------------------------------------------------------------
export interface NetWorthInputs {
  accounts?: Array<{
    id?: string;
    name?: string;
    type?: string;
    classification?: string;
    balance?: number | string;
  }>;
  stocks?: Array<{
    quantity?: number;
    current_price?: number;
    avg_buy_price?: number;
  }>;
  mutual_funds?: Array<{
    units?: number;
    current_nav?: number;
    avg_nav?: number;
    invested_amount?: number;
  }>;
  bonds?: Array<{
    quantity?: number;
    current_price?: number;
    avg_buy_price?: number;
    invested_amount?: number;
    face_value?: number;
  }>;
  bullion?: Array<{
    metal?: string;
    weight_grams?: number;
    quantity?: number;
    current_rate_per_gram?: number;
    total_buy_price?: number;
  }>;
  crypto?: Array<{
    total_value_usd?: number;
    total_quantity?: number;
    current_price_usd?: number;
  }>;
  usd_inr_rate?: number;
  currency?: string;
}

function resolveIndianWealthMilestone(netWorth: number) {
  const milestones: Array<[number, string]> = [
    [1_000_000, "10 Lakhs (First Financial Foothold)"],
    [2_500_000, "25 Lakhs (Quarter Crore)"],
    [5_000_000, "50 Lakhs (Half Crore Milestone)"],
    [10_000_000, "1 Crore (Crorepati Club / HNI Tier)"],
    [25_000_000, "2.5 Crores (Multi-Crore Wealth)"],
    [50_000_000, "5 Crores (Mid-HNI Freedom Tier)"],
    [100_000_000, "10 Crores (Deca-Crorepati / UHNI Tier)"],
  ];

  let currentTier = "ACCUMULATOR_TIER";
  let nextTarget = milestones[0][0];
  let nextLabel = milestones[0][1];

  if (netWorth >= 100_000_000) {
    currentTier = "UHNI_TIER";
    nextTarget = 250_000_000;
    nextLabel = "25 Crores (Centimillionaire)";
  } else if (netWorth >= 10_000_000) {
    currentTier = "HNI_TIER";
    for (const [val, lbl] of milestones.slice(4)) {
      if (netWorth < val) {
        nextTarget = val;
        nextLabel = lbl;
        break;
      }
    }
  } else if (netWorth >= 5_000_000) {
    currentTier = "AFFLUENT_TIER";
    nextTarget = 10_000_000;
    nextLabel = "1 Crore (Crorepati Club / HNI Tier)";
  } else if (netWorth >= 1_000_000) {
    currentTier = "BUILDER_TIER";
    for (const [val, lbl] of milestones.slice(1, 3)) {
      if (netWorth < val) {
        nextTarget = val;
        nextLabel = lbl;
        break;
      }
    }
  }

  const distance = Math.max(0, subMoney(nextTarget, netWorth));
  const progress = nextTarget > 0 ? percentMoney(Math.max(0, netWorth), nextTarget) : 100;

  return {
    current_wealth_tier: currentTier,
    next_milestone_target: nextTarget.toFixed(2),
    next_milestone_label: nextLabel,
    distance_to_next_milestone: distance.toFixed(2),
    progress_to_next_milestone_percent: progress,
  };
}

/**
 * Deterministic Net Worth Engine mirroring Python `NetWorthEngine` output shape.
 */
export function executeNetWorthTS(inputs: NetWorthInputs) {
  const accounts = inputs.accounts || [];
  const stocks = inputs.stocks || [];
  const mutualFunds = inputs.mutual_funds || [];
  const bonds = inputs.bonds || [];
  const bullion = inputs.bullion || [];
  const crypto = inputs.crypto || [];
  const usdInrRate = Number(inputs.usd_inr_rate) > 0 ? Number(inputs.usd_inr_rate) : 85.5;
  const currency = inputs.currency || "INR";

  let liquidCash = 0;
  let creditCardDebt = 0;
  let loanLiabilities = 0;
  let otherLiabilities = 0;
  let totalLiabilities = 0;

  for (const acc of accounts) {
    const bal = roundMoney(acc.balance);
    const typeStr = (acc.type || "").toLowerCase();
    const nameStr = (acc.name || "").toLowerCase();
    const classStr = (acc.classification || "").toLowerCase();
    const isLiab =
      classStr === "liability" ||
      (classStr !== "asset" && /credit|loan|borrow/.test(typeStr));

    if (isLiab) {
      const debtAmt = Math.abs(bal);
      if (typeStr.includes("credit") || nameStr.includes("credit")) {
        creditCardDebt = addMoney(creditCardDebt, debtAmt);
      } else if (typeStr.includes("loan") || nameStr.includes("loan")) {
        loanLiabilities = addMoney(loanLiabilities, debtAmt);
      } else {
        otherLiabilities = addMoney(otherLiabilities, debtAmt);
      }
      totalLiabilities = addMoney(totalLiabilities, debtAmt);
    } else {
      liquidCash = addMoney(liquidCash, bal);
    }
  }

  let unpricedStocks = 0;
  let stocksValuation = 0;
  for (const s of stocks) {
    const q = Number(s.quantity || 0);
    if (q <= 0) continue;
    const cur = Number(s.current_price || 0);
    if (cur <= 0) unpricedStocks += 1;
    const p = cur > 0 ? cur : Number(s.avg_buy_price || 0);
    stocksValuation = addMoney(stocksValuation, mulMoney(q, p));
  }

  let unpricedMf = 0;
  let mfValuation = 0;
  for (const m of mutualFunds) {
    const u = Number(m.units || 0);
    if (u <= 0) continue;
    const curNav = Number(m.current_nav || 0);
    if (curNav <= 0) unpricedMf += 1;
    const nav = curNav > 0 ? curNav : Number(m.avg_nav || 0);
    const val = mulMoney(u, nav);
    mfValuation = addMoney(mfValuation, val > 0 ? val : Number(m.invested_amount || 0));
  }

  let unpricedBonds = 0;
  let bondsValuation = 0;
  for (const b of bonds) {
    const q = Number(b.quantity ?? 0);
    if (q <= 0) continue;
    const curPrice = Number(b.current_price || 0);
    if (curPrice <= 0) unpricedBonds += 1;
    const p = curPrice > 0 ? curPrice : Number(b.avg_buy_price || b.face_value || 1000);
    const val = mulMoney(q, p);
    bondsValuation = addMoney(bondsValuation, val > 0 ? val : Number(b.invested_amount || 0));
  }

  let unpricedBullion = 0;
  let bullionValuation = 0;
  for (const bul of bullion) {
    const w = Number(bul.weight_grams || 0);
    const qty = Number(bul.quantity ?? 1);
    if (w <= 0 || qty <= 0) continue;
    const rate = Number(bul.current_rate_per_gram || 0);
    if (rate <= 0) unpricedBullion += 1;
    const val = mulMoney(mulMoney(w, qty), rate);
    bullionValuation = addMoney(bullionValuation, val > 0 ? val : Number(bul.total_buy_price || 0));
  }

  let unpricedCrypto = 0;
  let cryptoUsd = 0;
  for (const c of crypto) {
    const qty = Number(c.total_quantity || 0);
    const unitUsd = Number(c.current_price_usd || 0);
    if (qty > 0 && unitUsd <= 0 && !(Number(c.total_value_usd || 0) > 0)) {
      unpricedCrypto += 1;
    }
    const v = Number(c.total_value_usd || 0) || mulMoney(qty, unitUsd);
    cryptoUsd = addMoney(cryptoUsd, v);
  }
  const cryptoInr = mulMoney(cryptoUsd, usdInrRate);

  const totalInvestments = sumMoney([
    stocksValuation,
    mfValuation,
    bondsValuation,
    bullionValuation,
    cryptoInr,
  ]);

  const totalAssets = addMoney(liquidCash, totalInvestments);
  const netWorth = subMoney(totalAssets, totalLiabilities);
  const totalUnpriced = unpricedStocks + unpricedMf + unpricedBonds + unpricedBullion + unpricedCrypto;
  const hasExplicitFx = Number(inputs.usd_inr_rate) > 0;
  const pricingFidelity = totalUnpriced > 0 || (crypto.length > 0 && !hasExplicitFx) ? "PARTIAL_FALLBACK" : "FULL_MARKET";

  const positiveLiquid = Math.max(0, liquidCash);
  const netCashCushion = subMoney(positiveLiquid, creditCardDebt);
  const leverageMultiplier =
    netWorth > 0
      ? roundMoney(divMoney(totalAssets, netWorth))
      : totalAssets > 0 && totalLiabilities > 0
      ? 99.99
      : 1.0;
  const debtToNetWorthPercent =
    netWorth > 0
      ? percentMoney(totalLiabilities, netWorth, { clamp: false })
      : totalLiabilities > 0
      ? 999.99
      : 0;

  return {
    currency,
    net_worth: netWorth.toFixed(2),
    total_assets: totalAssets.toFixed(2),
    total_liabilities: totalLiabilities.toFixed(2),
    total_liquid_accounts: liquidCash.toFixed(2),
    total_investments: totalInvestments.toFixed(2),
    assets_breakdown: {
      liquid_cash: liquidCash.toFixed(2),
      stocks: stocksValuation.toFixed(2),
      mutual_funds: mfValuation.toFixed(2),
      bonds: bondsValuation.toFixed(2),
      bullion: bullionValuation.toFixed(2),
      crypto_inr: cryptoInr.toFixed(2),
      crypto_usd: cryptoUsd.toFixed(2),
    },
    liabilities_breakdown: {
      credit_cards: creditCardDebt.toFixed(2),
      loans: loanLiabilities.toFixed(2),
      other_liabilities: otherLiabilities.toFixed(2),
      total_liabilities: totalLiabilities.toFixed(2),
    },
    allocation_percentages: {
      liquid_accounts: totalAssets > 0 ? percentMoney(liquidCash, totalAssets) : 0,
      stocks: totalAssets > 0 ? percentMoney(stocksValuation, totalAssets) : 0,
      mutual_funds: totalAssets > 0 ? percentMoney(mfValuation, totalAssets) : 0,
      bonds: totalAssets > 0 ? percentMoney(bondsValuation, totalAssets) : 0,
      bullion: totalAssets > 0 ? percentMoney(bullionValuation, totalAssets) : 0,
      crypto: totalAssets > 0 ? percentMoney(cryptoInr, totalAssets) : 0,
    },
    liquidity_percentage: totalAssets > 0 ? percentMoney(positiveLiquid, totalAssets, { clamp: false }) : 100,
    debt_to_asset_ratio_percent: totalAssets > 0 ? percentMoney(totalLiabilities, totalAssets, { clamp: false }) : 0,
    solvency_metrics: {
      net_cash_cushion: netCashCushion.toFixed(2),
      leverage_multiplier: leverageMultiplier,
      debt_to_net_worth_percent: debtToNetWorthPercent,
      is_credit_card_debt_free: creditCardDebt === 0,
    },
    wealth_milestones: resolveIndianWealthMilestone(netWorth),
    is_solvent: netWorth >= 0,
    valuation_metadata: {
      pricing_fidelity: pricingFidelity,
      unpriced_holdings_count: totalUnpriced,
      unpriced_details: {
        stocks: unpricedStocks,
        mutual_funds: unpricedMf,
        bonds: unpricedBonds,
        bullion: unpricedBullion,
        crypto: unpricedCrypto,
      },
      usd_inr_exchange_rate: usdInrRate.toFixed(2),
      valuation_timestamp: new Date().toISOString(),
    },
  };
}

// ---------------------------------------------------------------------------
// 2. Tax Regime Comparison Engine (TS Embedded — Dynamic FY & Budget Rules)
// ---------------------------------------------------------------------------
export interface TaxRegimesInputs {
  gross_income: number;
  assessment_year?: string;
  custom_rules?: TaxRuleOverride | null;
  deductions_80c?: number;
  deductions_80d?: number;
  nps_80ccd_1b?: number;
  nps_80ccd_2?: number;
  home_loan_interest_24b?: number;
  hra_exemption?: number;
  other_deductions?: number;
}

function computeSurchargeWithMarginalRelief(
  taxableIncome: number,
  baseTax: number,
  slabs: TaxSlab[],
  isNewRegime: boolean
): { surcharge: number; relief: number } {
  if (taxableIncome <= 5000000 || baseTax <= 0) {
    return { surcharge: 0, relief: 0 };
  }

  let nominalRate = 0.1;
  let threshold = 5000000;
  let priorSurchargeRateAtThreshold = 0;

  if (taxableIncome <= 10000000) {
    nominalRate = 0.1;
    threshold = 5000000;
    priorSurchargeRateAtThreshold = 0;
  } else if (taxableIncome <= 20000000) {
    nominalRate = 0.15;
    threshold = 10000000;
    priorSurchargeRateAtThreshold = 0.1;
  } else if (taxableIncome <= 50000000) {
    nominalRate = 0.25;
    threshold = 20000000;
    priorSurchargeRateAtThreshold = 0.15;
  } else {
    nominalRate = isNewRegime ? 0.25 : 0.37;
    threshold = 50000000;
    priorSurchargeRateAtThreshold = 0.25;
  }

  const taxAtThreshold = calculateProgressiveSlabTax(threshold, slabs);
  const priorSurcharge = taxAtThreshold * priorSurchargeRateAtThreshold;
  const maxPayable = taxAtThreshold + priorSurcharge + (taxableIncome - threshold);
  const nominalSurcharge = baseTax * nominalRate;
  const totalUnderNominal = baseTax + nominalSurcharge;

  if (totalUnderNominal > maxPayable) {
    const relief = roundMoney(totalUnderNominal - maxPayable);
    return {
      surcharge: roundMoney(Math.max(0, nominalSurcharge - relief)),
      relief,
    };
  }
  return { surcharge: roundMoney(nominalSurcharge), relief: 0 };
}

/**
 * Tax regime comparison mirroring Python `TaxEngine.compare_regimes()`.
 */
export function executeTaxRegimesTS(inputs: TaxRegimesInputs) {
  const preset = resolveTaxYearPreset(inputs.assessment_year, inputs.custom_rules);
  const { newRegime: newRules, oldRegime: oldRules } = preset.rules;

  const gross = Math.max(0, inputs.gross_income || 0);
  const nps2 = Math.max(0, inputs.nps_80ccd_2 || 0);

  // --- New Regime ---
  const newStdDed = newRules.standardDeduction;
  const newTaxable = Math.max(0, gross - newStdDed - nps2);
  const newBaseTax = calculateProgressiveSlabTax(newTaxable, newRules.slabs);

  let newRebate87a = 0;
  let newMarginalRelief87a = 0;
  let newTaxAfterRebate = newBaseTax;

  if (newTaxable <= newRules.rebate87aMaxIncome) {
    newRebate87a = Math.min(newBaseTax, newRules.rebate87aMaxAmount);
    newTaxAfterRebate = Math.max(0, roundMoney(newBaseTax - newRebate87a));
  } else if (newRules.marginalRelief87a) {
    const excessOverThreshold = newTaxable - newRules.rebate87aMaxIncome;
    if (newBaseTax > excessOverThreshold) {
      newMarginalRelief87a = roundMoney(newBaseTax - excessOverThreshold);
      newTaxAfterRebate = roundMoney(excessOverThreshold);
    }
  }

  const newSurchargeRes = computeSurchargeWithMarginalRelief(
    newTaxable,
    newTaxAfterRebate,
    newRules.slabs,
    true
  );
  const newCess = roundMoney((newTaxAfterRebate + newSurchargeRes.surcharge) * 0.04);
  const newTotalTax = roundMoney(newTaxAfterRebate + newSurchargeRes.surcharge + newCess);

  // --- Old Regime ---
  const safeNonNeg = (val: unknown) => {
    const n = Number(val ?? 0);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const oldStdDed = oldRules.standardDeduction;
  const capped80c = Math.min(safeNonNeg(inputs.deductions_80c), 150000);
  const capped80d = Math.min(safeNonNeg(inputs.deductions_80d), 100000);
  const cappedNps1b = Math.min(safeNonNeg(inputs.nps_80ccd_1b), 50000);
  const capped24b = Math.min(safeNonNeg(inputs.home_loan_interest_24b), 200000);
  const totalOldDeductions =
    oldStdDed +
    capped80c +
    capped80d +
    cappedNps1b +
    safeNonNeg(nps2) +
    capped24b +
    safeNonNeg(inputs.hra_exemption) +
    safeNonNeg(inputs.other_deductions);

  const oldTaxable = Math.max(0, gross - totalOldDeductions);
  const oldBaseTax = calculateProgressiveSlabTax(oldTaxable, oldRules.slabs);

  let oldRebate87a = 0;
  let oldTaxAfterRebate = oldBaseTax;
  if (oldTaxable <= oldRules.rebate87aMaxIncome) {
    oldRebate87a = Math.min(oldBaseTax, oldRules.rebate87aMaxAmount);
    oldTaxAfterRebate = Math.max(0, roundMoney(oldBaseTax - oldRebate87a));
  }

  const oldSurchargeRes = computeSurchargeWithMarginalRelief(
    oldTaxable,
    oldTaxAfterRebate,
    oldRules.slabs,
    false
  );
  const oldCess = roundMoney((oldTaxAfterRebate + oldSurchargeRes.surcharge) * 0.04);
  const oldTotalTax = roundMoney(oldTaxAfterRebate + oldSurchargeRes.surcharge + oldCess);

  const savingsAmount = roundMoney(Math.abs(oldTotalTax - newTotalTax));
  const recommendedRegime: "NEW_REGIME" | "OLD_REGIME" | "EQUAL" =
    newTotalTax < oldTotalTax ? "NEW_REGIME" : oldTotalTax < newTotalTax ? "OLD_REGIME" : "EQUAL";

  const advice =
    recommendedRegime === "NEW_REGIME"
      ? `New Tax Regime saves ₹${savingsAmount.toLocaleString("en-IN")} under ${preset.rulesVersion} (₹${newStdDed.toLocaleString("en-IN")} standard deduction, Section 87A relief up to ₹${newRules.rebate87aMaxIncome.toLocaleString("en-IN")}).`
      : recommendedRegime === "OLD_REGIME"
      ? `Old Tax Regime saves ₹${savingsAmount.toLocaleString("en-IN")} due to deductions (₹${roundMoney(totalOldDeductions).toLocaleString("en-IN")} claimed across 80C, 80D, HRA, and Home Loan).`
      : "Both tax regimes yield the exact same tax liability.";

  return {
    assessmentYear: preset.assessmentYear,
    financialYear: preset.financialYear,
    rulesVersion: preset.rulesVersion,
    taxRulesVersion: preset.rulesVersion,
    statuteReference: preset.statuteReference,
    recommendedRegime,
    savingsAmount,
    advice,
    newRegime: {
      grossIncome: roundMoney(gross),
      standardDeduction: newStdDed,
      corporateNpsDeduction: roundMoney(nps2),
      taxableIncome: roundMoney(newTaxable),
      baseIncomeTax: roundMoney(newBaseTax),
      section87aRebate: roundMoney(newRebate87a),
      section87aMarginalRelief: roundMoney(newMarginalRelief87a),
      taxAfterRebate: roundMoney(newTaxAfterRebate),
      surcharge: newSurchargeRes.surcharge,
      surchargeMarginalRelief: newSurchargeRes.relief,
      cess: newCess,
      totalTax: newTotalTax,
      effectiveRatePercent: gross > 0 ? percentMoney(newTotalTax, gross) : 0,
    },
    oldRegime: {
      grossIncome: roundMoney(gross),
      standardDeduction: oldStdDed,
      corporateNpsDeduction: roundMoney(nps2),
      totalDeductions: roundMoney(totalOldDeductions),
      taxableIncome: roundMoney(oldTaxable),
      baseIncomeTax: roundMoney(oldBaseTax),
      section87aRebate: roundMoney(oldRebate87a),
      taxAfterRebate: roundMoney(oldTaxAfterRebate),
      surcharge: oldSurchargeRes.surcharge,
      surchargeMarginalRelief: oldSurchargeRes.relief,
      cess: oldCess,
      totalTax: oldTotalTax,
      effectiveRatePercent: gross > 0 ? percentMoney(oldTotalTax, gross) : 0,
    },
  };
}

// ---------------------------------------------------------------------------
// 3. Cash Runway Forecast Engine (TS Embedded Fallback)
// ---------------------------------------------------------------------------
export interface CashRunwayInputs {
  liquid_cash?: number;
  monthly_expenses?: number[];
}

/**
 * Computes deterministic liquidity runway, burn volatility, linear trend, and
 * conservative/median/optimistic depletion percentiles when Python `/forecast/runway` is unreachable.
 */
export function executeCashRunwayTS(inputs: CashRunwayInputs) {
  const liquidCash = Math.max(0, Number(inputs.liquid_cash || 0));
  const validExpenses = (inputs.monthly_expenses || [])
    .map((x) => Number(x))
    .filter((x) => Number.isFinite(x) && x >= 0);

  if (validExpenses.length === 0) {
    return {
      average_monthly_burn: 0,
      median_monthly_burn: 0,
      burn_volatility_std: 0,
      runway_months: 999,
      status: "infinite",
      burn_trend: "stable",
      trend_slope: 0,
      monte_carlo: null,
    };
  }

  const burnRate = validExpenses.reduce((acc, v) => acc + v, 0) / validExpenses.length;
  const sorted = [...validExpenses].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const medianBurn =
    sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
  const variance =
    validExpenses.length > 1
      ? validExpenses.reduce((acc, v) => acc + (v - burnRate) ** 2, 0) / validExpenses.length
      : 0;
  const stdDev = Math.sqrt(variance);

  let trendSlope = 0;
  let trend = "stable";
  if (validExpenses.length >= 3 && burnRate > 0) {
    const n = validExpenses.length;
    const meanX = (n - 1) / 2;
    let num = 0;
    let den = 0;
    for (let i = 0; i < n; i++) {
      num += (i - meanX) * (validExpenses[i] - burnRate);
      den += (i - meanX) ** 2;
    }
    const slope = den > 0 ? num / den : 0;
    trendSlope = roundMoney(slope);
    if (slope > 0.05 * burnRate) trend = "increasing_burn";
    else if (slope < -0.05 * burnRate) trend = "decreasing_burn";
  } else if (validExpenses.length === 2) {
    const recent = validExpenses[validExpenses.length - 1];
    const previous = validExpenses[validExpenses.length - 2];
    if (recent > previous * 1.15) trend = "increasing_burn";
    else if (recent < previous * 0.85) trend = "decreasing_burn";
  }

  if (burnRate <= 0) {
    return {
      average_monthly_burn: 0,
      median_monthly_burn: 0,
      burn_volatility_std: 0,
      runway_months: 999,
      status: "infinite",
      burn_trend: "stable",
      trend_slope: 0,
      monte_carlo: null,
    };
  }

  const runway = +(liquidCash / burnRate).toFixed(1);
  const status = runway < 3.0 ? "critical" : runway < 6.0 ? "caution" : "healthy";

  let monteCarlo = null;
  if (validExpenses.length >= 2 && stdDev > 0) {
    const highBurn = Math.max(1, burnRate + 1.28 * stdDev / Math.sqrt(Math.max(1, runway)));
    const lowBurn = Math.max(1, burnRate - 1.28 * stdDev / Math.sqrt(Math.max(1, runway)));
    const p10 = Math.min(120, +(liquidCash / highBurn).toFixed(1));
    const p50 = Math.min(120, runway);
    const p90 = Math.min(120, +(liquidCash / lowBurn).toFixed(1));
    const prob6m = p10 >= 6 ? 0 : p50 <= 6 ? +(1 - Math.max(0, (p90 - 6) / Math.max(1, p90 - p10)) * 0.5).toFixed(3) : +((6 - p10) / Math.max(1, p90 - p10) * 0.5).toFixed(3);
    const prob12m = p10 >= 12 ? 0 : p50 <= 12 ? +(1 - Math.max(0, (p90 - 12) / Math.max(1, p90 - p10)) * 0.5).toFixed(3) : +((12 - p10) / Math.max(1, p90 - p10) * 0.5).toFixed(3);
    monteCarlo = {
      p10_conservative_months: p10,
      p50_median_months: p50,
      p90_optimistic_months: p90,
      probability_depleted_6m: Math.min(1, Math.max(0, prob6m)),
      probability_depleted_12m: Math.min(1, Math.max(0, prob12m)),
    };
  }

  return {
    average_monthly_burn: roundMoney(burnRate),
    median_monthly_burn: roundMoney(medianBurn),
    burn_volatility_std: roundMoney(stdDev),
    runway_months: runway,
    status,
    burn_trend: trend,
    trend_slope: trendSlope,
    monte_carlo: monteCarlo,
  };
}

// ---------------------------------------------------------------------------
// 4. Anomaly Detection Engine (TS Embedded Fallback — Z-Score + Modified MAD)
// ---------------------------------------------------------------------------
export function executeAnomalyDetectionTS(inputs: {
  transactions?: Array<Record<string, unknown>>;
}) {
  const transactions = inputs.transactions || [];
  if (transactions.length < 4) {
    return {
      total_analyzed: transactions.length,
      anomalies_found: 0,
      threshold_z_score: 2.5,
      items: [],
    };
  }

  const valid: Array<{ tx: Record<string, unknown>; amt: number }> = [];
  for (const tx of transactions) {
    const amt = Number(tx?.amount ?? 0);
    if (Number.isFinite(amt) && amt > 0) {
      valid.push({ tx, amt });
    }
  }

  if (valid.length < 4) {
    return {
      total_analyzed: transactions.length,
      anomalies_found: 0,
      threshold_z_score: 2.5,
      items: [],
    };
  }

  const amounts = valid.map((v) => v.amt);
  const mean = amounts.reduce((s, v) => s + v, 0) / amounts.length;
  const variance = amounts.reduce((s, v) => s + (v - mean) ** 2, 0) / amounts.length;
  const stdDev = Math.sqrt(variance);

  const sorted = [...amounts].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
  const absDevs = amounts.map((v) => Math.abs(v - median)).sort((a, b) => a - b);
  const rawMad = absDevs.length % 2 === 0 ? (absDevs[mid - 1] + absDevs[mid]) / 2 : absDevs[mid];

  const threshold = 2.5;
  const items: Array<Record<string, unknown>> = [];

  for (const { tx, amt } of valid) {
    const zScore = stdDev > 0 ? +((amt - mean) / stdDev).toFixed(2) : 0;
    const modZ = rawMad > 0 ? +((0.6745 * Math.abs(amt - median)) / rawMad).toFixed(2) : 0;
    const isAnomaly = zScore >= threshold || modZ >= 3.5;
    if (!isAnomaly) continue;
    items.push({
      id: String(tx.id ?? ""),
      title: String(tx.title ?? ""),
      amount: amt,
      date: String(tx.date ?? tx.expense_date ?? ""),
      z_score: zScore,
      modified_z_score: modZ,
      is_anomaly: true,
    });
  }

  return {
    total_analyzed: transactions.length,
    anomalies_found: items.length,
    mean_amount: roundMoney(mean),
    std_deviation: roundMoney(stdDev),
    threshold_z_score: threshold,
    items,
  };
}

// ---------------------------------------------------------------------------
// 5. Budget Analytics Engine (TS Embedded Fallback)
// ---------------------------------------------------------------------------
export function executeBudgetAnalysisTS(inputs: {
  budgets?: Array<Record<string, unknown>>;
  expenses?: Array<Record<string, unknown>>;
  target_month?: string;
  currency?: string;
}) {
  const rawBudgets = inputs.budgets || [];
  const rawExpenses = inputs.expenses || [];
  const targetMonth = inputs.target_month || getCurrentMonthYear();
  const currency = inputs.currency || "INR";

  const spendingByKey = new Map<string, { display: string; amount: number; count: number }>();
  for (const exp of rawExpenses) {
    const txType = String(exp.transaction_type || "expense").toLowerCase();
    if (txType === "transfer_out" || txType === "transfer" || txType === "transfer_in" || exp.transfer_id) {
      continue;
    }
    const dStr = String(exp.expense_date || exp.transaction_date || "");
    if (targetMonth && dStr && !dStr.startsWith(targetMonth)) {
      continue;
    }
    const canonical = normalizeCategoryName(String(exp.category || "Other"));
    const key = canonical.toLowerCase();
    const cur = spendingByKey.get(key) || { display: canonical, amount: 0, count: 0 };
    cur.amount = addMoney(cur.amount, Number(exp.amount || 0));
    cur.count += 1;
    spendingByKey.set(key, cur);
  }

  let totalBudgeted = 0;
  let totalSpentBudgeted = 0;
  let totalOverspentAmount = 0;
  let overspentCount = 0;
  let warningCount = 0;
  let onTrackCount = 0;
  const budgetedKeys = new Set<string>();

  const categoryBudgets = rawBudgets
    .filter((b) => !b.month_year || !targetMonth || String(b.month_year) === targetMonth)
    .map((b) => {
      const category = normalizeCategoryName(String(b.category || "Other"));
      const key = category.toLowerCase();
      budgetedKeys.add(key);
      const budgetAmt = roundMoney(Number(b.amount ?? b.monthly_limit ?? 0));
      const spendEntry = spendingByKey.get(key);
      const spent = spendEntry ? roundMoney(spendEntry.amount) : 0;
      const remaining = subMoney(budgetAmt, spent);
      const utilization = budgetAmt > 0 ? percentMoney(spent, budgetAmt, { clamp: false }) : 0;

      totalBudgeted = addMoney(totalBudgeted, budgetAmt);
      totalSpentBudgeted = addMoney(totalSpentBudgeted, spent);
      if (remaining < 0) {
        totalOverspentAmount = addMoney(totalOverspentAmount, Math.abs(remaining));
        overspentCount += 1;
      } else if (utilization >= 80) {
        warningCount += 1;
      } else {
        onTrackCount += 1;
      }

      return {
        category,
        budget_amount: budgetAmt.toFixed(2),
        spent_amount: spent.toFixed(2),
        remaining_amount: remaining.toFixed(2),
        utilization_percent: utilization,
        is_over_budget: remaining < 0,
        status: remaining < 0 ? "OVER_BUDGET" : utilization >= 80 ? "WARNING" : "ON_TRACK",
        expense_count: spendEntry?.count || 0,
      };
    })
    .sort((a, b) => b.utilization_percent - a.utilization_percent);

  let unbudgetedSpent = 0;
  const unbudgetedCategories: Array<Record<string, unknown>> = [];
  for (const [key, entry] of spendingByKey.entries()) {
    if (!budgetedKeys.has(key) && entry.amount > 0) {
      unbudgetedSpent = addMoney(unbudgetedSpent, entry.amount);
      unbudgetedCategories.push({
        category: entry.display,
        spent_amount: entry.amount.toFixed(2),
        expense_count: entry.count,
      });
    }
  }

  const totalActualSpent = addMoney(totalSpentBudgeted, unbudgetedSpent);
  const totalRemaining = subMoney(totalBudgeted, totalSpentBudgeted);
  const overallUtil = totalBudgeted > 0 ? percentMoney(totalSpentBudgeted, totalBudgeted, { clamp: false }) : 0;

  const [yNum, mNum] = targetMonth.split("-").map(Number);
  const daysInMonth = yNum && mNum ? new Date(yNum, mNum, 0).getDate() : 30;
  const istToday = getLocalDateString(new Date(), "Asia/Kolkata");
  const isCurr = targetMonth === getCurrentMonthYear();
  const daysElapsed = isCurr ? Math.max(1, Number(istToday.slice(8, 10))) : daysInMonth;
  const daysRemaining = Math.max(1, daysInMonth - daysElapsed);
  const monthElapsedPct = percentMoney(daysElapsed, daysInMonth);
  const pacingIndex = monthElapsedPct > 0 ? +(overallUtil / monthElapsedPct).toFixed(2) : 0;
  const dailyBurn = divMoney(totalActualSpent, daysElapsed);
  const projectedSpend = roundMoney(mulMoney(dailyBurn, daysInMonth));
  const safeDailyAllowance = totalRemaining > 0 ? roundMoney(divMoney(totalRemaining, daysRemaining)) : 0;
  const pacingStatus =
    pacingIndex > 1.25
      ? "OVERPACING_BURNING_FAST"
      : pacingIndex < 0.75
      ? "UNDERPACING_THRIFTY"
      : "ON_TRACK";

  return {
    target_month: targetMonth,
    currency,
    total_budgeted: totalBudgeted.toFixed(2),
    total_spent_budgeted: totalSpentBudgeted.toFixed(2),
    total_actual_spent: totalActualSpent.toFixed(2),
    unbudgeted_spent: unbudgetedSpent.toFixed(2),
    remaining_budget: totalRemaining.toFixed(2),
    overall_utilization_percent: overallUtil,
    is_overall_over_budget: totalSpentBudgeted > totalBudgeted,
    total_overspent_amount: totalOverspentAmount.toFixed(2),
    overspent_categories_count: overspentCount,
    warning_categories_count: warningCount,
    on_track_categories_count: onTrackCount,
    pacing_analytics: {
      days_in_month: daysInMonth,
      days_elapsed: daysElapsed,
      days_remaining: daysRemaining,
      month_elapsed_percent: monthElapsedPct,
      pacing_index: pacingIndex,
      pacing_status: pacingStatus,
      projected_month_end_spend: projectedSpend.toFixed(2),
      safe_daily_allowance_remaining: safeDailyAllowance.toFixed(2),
    },
    category_budgets: categoryBudgets,
    unbudgeted_categories: unbudgetedCategories,
  };
}

// ---------------------------------------------------------------------------
// 6. Portfolio XIRR, CAGR & HHI Concentration Engine (TS Embedded Fallback)
// ---------------------------------------------------------------------------
type XirrStatus =
  | "CONVERGED"
  | "MULTIPLE_ROOTS"
  | "INVALID_CASHFLOWS"
  | "FAILED_NO_BRACKET"
  | "FAILED_RESIDUAL";

interface XirrDiagnostics {
  rate: number | null;
  status: XirrStatus;
  npvResidual: number | null;
  multipleRoots: boolean;
}

function solveXirrWithDiagnostics(flowsInput: Array<{ dayOffset: number; amount: number }>): XirrDiagnostics {
  if (flowsInput.length < 2) {
    return { rate: null, status: "INVALID_CASHFLOWS", npvResidual: null, multipleRoots: false };
  }

  // Aggregate identical day offsets cleanly
  const dailyMap = new Map<number, number>();
  for (const f of flowsInput) {
    if (!Number.isFinite(f.dayOffset) || !Number.isFinite(f.amount)) {
      return { rate: null, status: "INVALID_CASHFLOWS", npvResidual: null, multipleRoots: false };
    }
    const day = Math.round(f.dayOffset * 1000) / 1000;
    dailyMap.set(day, (dailyMap.get(day) || 0) + f.amount);
  }
  const flows = Array.from(dailyMap.entries())
    .map(([dayOffset, amount]) => ({ dayOffset, amount }))
    .filter((f) => Math.abs(f.amount) > 1e-9)
    .sort((a, b) => a.dayOffset - b.dayOffset);

  if (flows.length < 2) {
    return { rate: null, status: "INVALID_CASHFLOWS", npvResidual: null, multipleRoots: false };
  }
  const hasPos = flows.some((f) => f.amount > 0);
  const hasNeg = flows.some((f) => f.amount < 0);
  if (!hasPos || !hasNeg || flows[flows.length - 1].dayOffset <= flows[0].dayOffset) {
    return { rate: null, status: "INVALID_CASHFLOWS", npvResidual: null, multipleRoots: false };
  }

  const cashScale = Math.max(...flows.map((f) => Math.abs(f.amount)), 1);
  const npvTol = Math.max(1e-7, 1e-9 * cashScale);

  const npv = (rate: number): number => {
    if (rate <= -1) return Infinity;
    const base = 1 + rate;
    let sum = 0;
    for (const f of flows) {
      const t = f.dayOffset / 365;
      const logTerm = t * Math.log(base);
      if (logTerm > 700) continue;
      if (logTerm < -700) return f.amount > 0 ? Infinity : -Infinity;
      sum += f.amount / Math.exp(logTerm);
    }
    return sum;
  };

  const npvPrime = (rate: number): number => {
    if (rate <= -1) return -Infinity;
    const base = 1 + rate;
    let sum = 0;
    for (const f of flows) {
      if (f.dayOffset === 0) continue;
      const t = f.dayOffset / 365;
      const logTerm = (t + 1) * Math.log(base);
      if (logTerm > 700) continue;
      if (logTerm < -700) return f.amount > 0 ? -Infinity : Infinity;
      sum -= (t * f.amount) / Math.exp(logTerm);
    }
    return sum;
  };

  const scanGrid = [
    -0.999999, -0.9999, -0.999, -0.99, -0.95, -0.9, -0.75, -0.5, -0.25, -0.1,
    0, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 50, 250, 1000,
  ];
  let expHi = 1000;
  for (let i = 0; i < 8; i++) {
    expHi *= 10;
    scanGrid.push(expHi);
  }
  const brackets: Array<[number, number]> = [];
  let prevR: number | null = null;
  let prevV: number | null = null;
  for (const rPt of scanGrid) {
    const val = npv(rPt);
    if (!Number.isFinite(val)) continue;
    if (Math.abs(val) <= npvTol) {
      brackets.push([rPt, rPt]);
    } else if (prevR !== null && prevV !== null && prevV * val < 0) {
      brackets.push([prevR, rPt]);
    }
    prevR = rPt;
    prevV = val;
  }

  const multipleRoots = brackets.length > 1;

  let rate = 0.1;
  for (let i = 0; i < 80; i++) {
    const fVal = npv(rate);
    if (Number.isFinite(fVal) && Math.abs(fVal) <= npvTol) {
      return {
        rate,
        status: multipleRoots ? "MULTIPLE_ROOTS" : "CONVERGED",
        npvResidual: +fVal.toFixed(8),
        multipleRoots,
      };
    }
    const fDer = npvPrime(rate);
    if (!Number.isFinite(fDer) || Math.abs(fDer) < 1e-12) break;
    const next = rate - fVal / fDer;
    if (!Number.isFinite(next) || next <= -0.9999995 || next > 1e11) break;
    if (Math.abs(next - rate) < 1e-8) {
      const resNext = npv(next);
      if (Number.isFinite(resNext) && Math.abs(resNext) <= npvTol) {
        return {
          rate: next,
          status: multipleRoots ? "MULTIPLE_ROOTS" : "CONVERGED",
          npvResidual: +resNext.toFixed(8),
          multipleRoots,
        };
      }
      break;
    }
    rate = next;
  }

  if (brackets.length === 0) {
    return { rate: null, status: "FAILED_NO_BRACKET", npvResidual: null, multipleRoots: false };
  }

  brackets.sort((a, b) => Math.abs((a[0] + a[1]) / 2 - 0.1) - Math.abs((b[0] + b[1]) / 2 - 0.1));
  let [lo, hi] = brackets[0];
  if (lo === hi) {
    const res = npv(lo);
    return {
      rate: lo,
      status: multipleRoots ? "MULTIPLE_ROOTS" : "CONVERGED",
      npvResidual: +res.toFixed(8),
      multipleRoots,
    };
  }

  let fLo = npv(lo);
  for (let i = 0; i < 140; i++) {
    const mid = (lo + hi) / 2;
    const fMid = npv(mid);
    if (!Number.isFinite(fMid)) {
      return { rate: null, status: "FAILED_RESIDUAL", npvResidual: null, multipleRoots };
    }
    if (Math.abs(fMid) <= npvTol || (hi - lo) / 2 < 1e-8) {
      if (Math.abs(fMid) <= Math.max(npvTol * 100, 1e-3)) {
        return {
          rate: mid,
          status: multipleRoots ? "MULTIPLE_ROOTS" : "CONVERGED",
          npvResidual: +fMid.toFixed(8),
          multipleRoots,
        };
      }
      return { rate: null, status: "FAILED_RESIDUAL", npvResidual: +fMid.toFixed(8), multipleRoots };
    }
    if (fLo * fMid <= 0) {
      hi = mid;
    } else {
      lo = mid;
      fLo = fMid;
    }
  }
  const finalMid = (lo + hi) / 2;
  const finalRes = npv(finalMid);
  if (Number.isFinite(finalRes) && Math.abs(finalRes) <= Math.max(npvTol * 100, 1e-3)) {
    return {
      rate: finalMid,
      status: multipleRoots ? "MULTIPLE_ROOTS" : "CONVERGED",
      npvResidual: +finalRes.toFixed(8),
      multipleRoots,
    };
  }
  return {
    rate: null,
    status: "FAILED_RESIDUAL",
    npvResidual: Number.isFinite(finalRes) ? +finalRes.toFixed(8) : null,
    multipleRoots,
  };
}

function exactCalendarYearsTS(startMs: number, endMs: number): number {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return 0;
  let cur = new Date(startMs);
  const end = new Date(endMs);
  let total = 0;
  while (cur.getUTCFullYear() < end.getUTCFullYear()) {
    const year = cur.getUTCFullYear();
    const yearEnd = new Date(Date.UTC(year + 1, 0, 1));
    const isLeap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const yearDays = isLeap ? 366 : 365;
    total += (yearEnd.getTime() - cur.getTime()) / (86_400_000 * yearDays);
    cur = yearEnd;
  }
  const endYear = end.getUTCFullYear();
  const isEndLeap = endYear % 4 === 0 && (endYear % 100 !== 0 || endYear % 400 === 0);
  const endYearDays = isEndLeap ? 366 : 365;
  total += (end.getTime() - cur.getTime()) / (86_400_000 * endYearDays);
  return total;
}

/**
 * Computes portfolio return attribution, XIRR, CAGR, and HHI concentration risk
 * matching Python `PortfolioEngine.calculate()`.
 */
export function executePortfolioMetricsTS(inputs: {
  holdings?: Array<Record<string, unknown>>;
  transactions?: Array<Record<string, unknown>>;
  currency?: string;
  valuation_date?: string;
  current_valuation?: number;
}) {
  const holdings = inputs.holdings || [];
  const transactions = inputs.transactions || [];
  const currency = inputs.currency || "INR";

  let totalInvested = 0;
  let computedValuation = 0;
  let unpricedCount = 0;
  let earliestMs = Infinity;

  const holdingSummaries = holdings.map((h) => {
    const qty = Number(h.quantity ?? h.units ?? 0);
    const avgCost = Number(h.avg_buy_price ?? h.avg_price ?? h.avg_nav ?? 0);
    const curPriceRaw = Number(h.current_price ?? h.current_nav ?? 0);
    if (qty > 0 && curPriceRaw <= 0) unpricedCount += 1;
    const unitPrice = curPriceRaw > 0 ? curPriceRaw : avgCost;

    const invested =
      qty <= 0
        ? 0
        : Number(h.invested_amount || 0) > 0
          ? roundMoney(Number(h.invested_amount))
          : mulMoney(qty, avgCost);
    const currentVal =
      qty <= 0
        ? 0
        : Number(h.current_value || 0) > 0
          ? roundMoney(Number(h.current_value))
          : mulMoney(qty, unitPrice);
    const pnl = subMoney(currentVal, invested);

    totalInvested = addMoney(totalInvested, invested);
    computedValuation = addMoney(computedValuation, currentVal);

    const buyStr = String(h.purchase_date || h.created_at || "").slice(0, 10);
    if (buyStr) {
      const ms = Date.parse(`${buyStr}T00:00:00Z`);
      if (Number.isFinite(ms)) earliestMs = Math.min(earliestMs, ms);
    }

    return {
      symbol: String(h.symbol || h.scheme_name || h.name || "Asset"),
      invested: invested.toFixed(2),
      current_value: currentVal.toFixed(2),
      unrealized_pnl: pnl.toFixed(2),
      return_percent: invested > 0 ? percentMoney(pnl, invested, { clamp: false }) : 0,
    };
  });

  const finalValuation =
    inputs.current_valuation !== undefined && inputs.current_valuation !== null && Number.isFinite(Number(inputs.current_valuation))
      ? roundMoney(Number(inputs.current_valuation))
      : computedValuation;

  const BUY_TYPES = new Set(["BUY", "SIP", "INVESTMENT", "PURCHASE", "SWITCH_IN", "RIGHTS", "MERGER_IN"]);
  const SELL_TYPES = new Set(["SELL", "REDEEM", "SWP", "SWITCH_OUT", "MATURITY_REDEMPTION", "MERGER_OUT"]);
  const INCOME_TYPES = new Set(["DIVIDEND", "COUPON_PAYOUT", "INTEREST"]);

  const datedFlows: Array<{ ms: number; amount: number }> = [];
  const fifoEvents: Array<{
    ms: number;
    order: number;
    idx: number;
    tType: string;
    instrKey: string;
    amt: number;
    qty: number;
    charges: number;
    splitRatio: number;
  }> = [];

  let dividendsInterest = 0;
  let totalCharges = 0;
  let totalWithdrawals = 0;

  transactions.forEach((tx, idx) => {
    const tType = String(tx.type || tx.tx_type || "").toUpperCase();
    const qty = Number(tx.quantity ?? tx.units ?? 0);
    const unitPx = Number(tx.price ?? tx.price_or_nav ?? tx.nav ?? 0);
    const charges = roundMoney(Number(tx.charges || 0) + Number(tx.taxes || 0));
    totalCharges = addMoney(totalCharges, charges);

    let amt = Number(tx.amount ?? tx.total_amount ?? 0);
    if (!Number.isFinite(amt)) amt = 0;
    if (amt <= 0 && Number.isFinite(qty) && qty > 0 && Number.isFinite(unitPx) && unitPx > 0) {
      amt = mulMoney(qty, unitPx);
    }
    const dStr = String(tx.transaction_date || tx.tx_date || tx.date || "").slice(0, 10);
    const ms = /^\d{4}-\d{2}-\d{2}$/.test(dStr) ? Date.parse(`${dStr}T00:00:00Z`) : Date.parse(dStr);
    if (!Number.isFinite(ms)) return;

    const instrKey = String(tx.isin || tx.symbol_or_scheme || tx.symbol || tx.name || "DEFAULT")
      .trim()
      .toUpperCase();

    if (amt <= 0) {
      if (tType === "BONUS" || tType === "SPLIT") {
        fifoEvents.push({
          ms,
          order: 0,
          idx,
          tType,
          instrKey,
          amt: 0,
          qty,
          charges,
          splitRatio: Number(tx.split_ratio ?? tx.ratio ?? 0),
        });
      }
      return;
    }

    earliestMs = Math.min(earliestMs, ms);
    if (BUY_TYPES.has(tType)) {
      datedFlows.push({ ms, amount: -amt });
      fifoEvents.push({ ms, order: 0, idx, tType, instrKey, amt, qty, charges, splitRatio: 0 });
    } else if (SELL_TYPES.has(tType)) {
      datedFlows.push({ ms, amount: amt });
      totalWithdrawals = addMoney(totalWithdrawals, amt);
      fifoEvents.push({ ms, order: 1, idx, tType, instrKey, amt, qty, charges, splitRatio: 0 });
    } else if (INCOME_TYPES.has(tType)) {
      datedFlows.push({ ms, amount: amt });
      dividendsInterest = addMoney(dividendsInterest, amt);
    }
  });

  const fifoLots = new Map<string, Array<{ units: number; unitCost: number }>>();
  let realizedPnl = 0;
  let realizedPnlIncomplete = false;
  fifoEvents.sort((a, b) => a.ms - b.ms || a.order - b.order || a.idx - b.idx);
  for (const ev of fifoEvents) {
    const lots = fifoLots.get(ev.instrKey) || [];
    if (!fifoLots.has(ev.instrKey)) fifoLots.set(ev.instrKey, lots);

    if (ev.tType === "BONUS" && ev.qty > 0) {
      lots.push({ units: ev.qty, unitCost: 0 });
      continue;
    }
    if (ev.tType === "SPLIT") {
      if (ev.splitRatio > 0) {
        for (const lot of lots) {
          lot.units *= ev.splitRatio;
          lot.unitCost /= ev.splitRatio;
        }
      }
      continue;
    }
    if (BUY_TYPES.has(ev.tType)) {
      if (ev.qty > 0) {
        lots.push({ units: ev.qty, unitCost: (ev.amt + ev.charges) / ev.qty });
      }
    } else if (SELL_TYPES.has(ev.tType)) {
      if (ev.qty <= 0) {
        realizedPnlIncomplete = true;
        continue;
      }
      const proceedsPerUnit = ev.amt / ev.qty;
      const chargesPerUnit = ev.charges / ev.qty;
      let remaining = ev.qty;
      while (remaining > 1e-6 && lots.length > 0) {
        const lot = lots[0];
        const take = Math.min(remaining, lot.units);
        realizedPnl += (proceedsPerUnit - lot.unitCost - chargesPerUnit) * take;
        lot.units -= take;
        remaining -= take;
        if (lot.units <= 1e-6) lots.shift();
      }
      if (remaining > 1e-4) {
        realizedPnlIncomplete = true;
      }
    }
  }
  realizedPnl = roundMoney(realizedPnl);

  const distinctTxDates = new Set(datedFlows.map((f) => Math.floor(f.ms / 86_400_000)));
  const hasInflowWithdrawals = datedFlows.some((f) => f.amount > 0);
  const hasIrregularCashflows = distinctTxDates.size > 1 || hasInflowWithdrawals;

  const rawEvalStr = String(inputs.valuation_date || "").slice(0, 10);
  const evalDateStr = /^\d{4}-\d{2}-\d{2}$/.test(rawEvalStr)
    ? rawEvalStr
    : getLocalDateString(new Date(), "Asia/Kolkata");
  const nowMs = Date.parse(`${evalDateStr}T00:00:00Z`);

  if (datedFlows.length === 0 && Number.isFinite(earliestMs) && totalInvested > 0) {
    datedFlows.push({ ms: earliestMs, amount: -totalInvested });
  }
  if (finalValuation > 0) {
    datedFlows.push({ ms: nowMs, amount: finalValuation });
  }

  datedFlows.sort((a, b) => a.ms - b.ms);
  const d0Ms = datedFlows[0]?.ms ?? nowMs;
  const xirrDiag = solveXirrWithDiagnostics(
    datedFlows.map((f) => ({
      dayOffset: Math.round((f.ms - d0Ms) / 86_400_000),
      amount: f.amount,
    }))
  );

  const exactYearsRaw =
    Number.isFinite(earliestMs) && nowMs > earliestMs ? exactCalendarYearsTS(earliestMs, nowMs) : 0;
  const portfolioYears = roundMoney(exactYearsRaw);
  const cagrApplicable = !hasIrregularCashflows;
  const cagrInapplicableReason = hasIrregularCashflows ? "IRREGULAR_CASHFLOWS_USE_XIRR" : null;
  const cagrPercent =
    cagrApplicable &&
    totalInvested > 0 &&
    finalValuation > 0 &&
    exactYearsRaw > 0 &&
    (nowMs - earliestMs) / 86_400_000 >= 30
      ? +((Math.pow(finalValuation / totalInvested, 1 / exactYearsRaw) - 1) * 100).toFixed(2)
      : null;

  let hhiScore = 0;
  let effectiveBets = 0;
  let concentrationTier = "WELL_DIVERSIFIED";
  const denomVal =
    holdingSummaries.reduce((acc, h) => addMoney(acc, Number(h.current_value)), 0) || finalValuation;
  if (denomVal > 0 && holdingSummaries.length > 0) {
    const weights = holdingSummaries.map((h) => (Number(h.current_value) / denomVal) * 100);
    hhiScore = roundMoney(weights.reduce((acc, w) => acc + w * w, 0));
    const sumSqDec = weights.reduce((acc, w) => acc + (w / 100) ** 2, 0);
    effectiveBets = sumSqDec > 0 ? roundMoney(1 / sumSqDec) : weights.length;
    if (hhiScore > 2500) concentrationTier = "HEAVILY_CONCENTRATED";
    else if (hhiScore >= 1500) concentrationTier = "MODERATELY_CONCENTRATED";
  }

  const totalPnl = subMoney(finalValuation, totalInvested);
  const sortedByPnl = [...holdingSummaries].sort(
    (a, b) => Number(b.unrealized_pnl) - Number(a.unrealized_pnl)
  );

  return {
    currency,
    total_invested: totalInvested.toFixed(2),
    current_valuation: finalValuation.toFixed(2),
    total_pnl: totalPnl.toFixed(2),
    unrealized_pnl: totalPnl.toFixed(2),
    realized_pnl: realizedPnl.toFixed(2),
    realized_pnl_incomplete: realizedPnlIncomplete,
    dividends_interest: dividendsInterest.toFixed(2),
    total_charges: totalCharges.toFixed(2),
    total_withdrawals: totalWithdrawals.toFixed(2),
    absolute_return_percent: totalInvested > 0 ? percentMoney(totalPnl, totalInvested, { clamp: false }) : 0,
    portfolio_holding_years: portfolioYears,
    cagr_percent: cagrPercent,
    cagr_applicable: cagrApplicable,
    cagr_inapplicable_reason: cagrInapplicableReason,
    xirr_percent: xirrDiag.rate !== null ? +(xirrDiag.rate * 100).toFixed(2) : null,
    xirr_status: xirrDiag.status,
    xirr_npv_residual: xirrDiag.npvResidual,
    xirr_multiple_roots: xirrDiag.multipleRoots,
    holdings_count: holdings.length,
    unpriced_holdings_count: unpricedCount,
    performance_attribution: {
      top_winners: sortedByPnl.filter((h) => Number(h.unrealized_pnl) > 0).slice(0, 3),
      top_laggards: [...sortedByPnl].reverse().filter((h) => Number(h.unrealized_pnl) < 0).slice(0, 3),
      profitable_holdings_count: holdingSummaries.filter((h) => Number(h.unrealized_pnl) > 0).length,
      loss_making_holdings_count: holdingSummaries.filter((h) => Number(h.unrealized_pnl) < 0).length,
    },
    concentration_analytics: {
      herfindahl_index_hhi: hhiScore,
      effective_number_of_bets: effectiveBets,
      concentration_tier: concentrationTier,
    },
    holdings: holdingSummaries,
    cash_flows_count: datedFlows.length,
  };
}
