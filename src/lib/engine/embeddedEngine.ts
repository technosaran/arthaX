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
  parseCleanNumber,
} from "@/utils/money";
import { normalizeCategoryName } from "@/utils/budgetUtils";
import { getCurrentMonthYear, getLocalDateString } from "@/utils/monthUtils";
import {
  TaxRuleOverride,
  TaxSlab,
  calculateProgressiveSlabTax,
  resolveTaxYearPreset,
} from "@/utils/taxRules";
import { resolveUsdInrFxTS } from "./fxPolicy";
import {
  analyzeFnoStrategy,
  calculateIcaiFnoTurnover,
  calculateOptionGreeks,
  evaluateFnoPortfolio,
  reconcilePositionExecutions,
  resolveContractOrEstimatedFnoCharges,
  solveImpliedVolatility,
  type FnoCostBasisMethod,
  type FnoExecutionRecordInput,
  type FnoPortfolioPositionInput,
  type IcaiTradeInput,
  type InstrumentType,
  type OptionChainQuote,
  type OptionType,
  type StrategyLegInput,
  type TradeSide,
  type ZerodhaChargesBreakdown,
} from "@/utils/fnoCalculations";

export { executeRiskAllocationTS } from "./riskAllocationEngine";
export { executeDebtOptimizationTS } from "./debtEngine";
export { executeGoalPlanningTS } from "./goalEngine";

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
  usd_inr_rate?: number | string | null;
  usd_inr_rate_source?: string | null;
  usd_inr_rate_timestamp?: string | null;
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
  const fx = resolveUsdInrFxTS(
    inputs.usd_inr_rate,
    inputs.usd_inr_rate_source,
    inputs.usd_inr_rate_timestamp,
    crypto.length > 0
  );
  const usdInrRate = fx.rate;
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
      if (bal < 0) {
        // Negative liability balance (e.g. overpaid credit card) is a credit surplus, not debt
        liquidCash = addMoney(liquidCash, Math.abs(bal));
      } else {
        if (typeStr.includes("credit") || nameStr.includes("credit")) {
          creditCardDebt = addMoney(creditCardDebt, bal);
        } else if (typeStr.includes("loan") || nameStr.includes("loan")) {
          loanLiabilities = addMoney(loanLiabilities, bal);
        } else {
          otherLiabilities = addMoney(otherLiabilities, bal);
        }
        totalLiabilities = addMoney(totalLiabilities, bal);
      }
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
    const w = parseCleanNumber(bul.weight_grams || 0);
    const qty = parseCleanNumber(bul.quantity ?? 1);
    if (w <= 0 || qty <= 0) continue;
    const rate = parseCleanNumber(bul.current_rate_per_gram || 0);
    if (rate <= 0) unpricedBullion += 1;
    const totalWeight = qty === 1 ? w : Number((w * qty).toPrecision(12));
    const val = mulMoney(rate, totalWeight);
    bullionValuation = addMoney(bullionValuation, val > 0 ? val : parseCleanNumber(bul.total_buy_price || 0));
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
  const cryptoInr = usdInrRate !== null ? mulMoney(cryptoUsd, usdInrRate) : 0;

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
  const hasFxFallback = crypto.length > 0 && (!fx.available || fx.isStale);
  const pricingFidelity = totalUnpriced > 0 || hasFxFallback ? "PARTIAL_FALLBACK" : "FULL_MARKET";
  const valuationWarnings: string[] = [];
  if (totalUnpriced > 0) {
    valuationWarnings.push(`${totalUnpriced} holding(s) lack live market quotes and fell back to cost basis.`);
  }
  if (fx.warning) {
    valuationWarnings.push(fx.warning);
  }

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

  const nwCalcStatus =
    crypto.length > 0 && !fx.available
      ? "MISSING_INPUT"
      : totalUnpriced > 0 || hasFxFallback
        ? "STALE_MARKET_DATA"
        : "VALID";

  return {
    currency,
    calculation_status: nwCalcStatus,
    metric_statuses: {
      liquidity_ratio: totalAssets > 0 ? "VALID" : "ZERO_DENOMINATOR",
      debt_to_asset_ratio: totalAssets > 0 ? "VALID" : "ZERO_DENOMINATOR",
      leverage_multiplier: netWorth > 0 ? "VALID" : "ZERO_DENOMINATOR",
      fx_conversion:
        crypto.length === 0 || (fx.available && !fx.isStale)
          ? "VALID"
          : fx.available
            ? "STALE_MARKET_DATA"
            : "MISSING_INPUT",
    },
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
      usd_inr_exchange_rate: fx.rateStr,
      fx_available: fx.available,
      fx_unavailable: !fx.available,
      fx_valuation: {
        rate: fx.rateStr,
        available: fx.available,
        source: fx.source,
        timestamp: fx.timestamp,
        age_hours: fx.ageHours,
        is_stale: fx.isStale,
        fallback_policy: fx.fallbackPolicy,
        warning: fx.warning,
      },
      valuation_warnings: valuationWarnings,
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
  special_rate_income?: number;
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
  const specialRateIncome = Math.max(0, Number(inputs.special_rate_income || 0) || 0);

  // --- New Regime ---
  const newStdDed = newRules.standardDeduction;
  const newTaxable = Math.max(0, gross - newStdDed - nps2);
  const newBaseTax = calculateProgressiveSlabTax(newTaxable, newRules.slabs);

  let newRebate87a = 0;
  let newMarginalRelief87a = 0;
  let newTaxAfterRebate = newBaseTax;
  const newCombinedFor87a = newTaxable + specialRateIncome;

  if (newCombinedFor87a <= newRules.rebate87aMaxIncome) {
    newRebate87a = Math.min(newBaseTax, newRules.rebate87aMaxAmount);
    newTaxAfterRebate = Math.max(0, roundMoney(newBaseTax - newRebate87a));
  } else if (newRules.marginalRelief87a) {
    const excessOverThreshold = newCombinedFor87a - newRules.rebate87aMaxIncome;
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
  if (oldTaxable + specialRateIncome <= oldRules.rebate87aMaxIncome) {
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
    specialRateIncomeExcludedFrom87a: roundMoney(specialRateIncome),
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
  monthly_income?: number[];
  recurring_monthly_commitments?: number;
}

/**
 * Computes deterministic liquidity runway, EWMA burn, burn volatility, linear trend,
 * net cash burn, and conservative/median/optimistic depletion percentiles when Python `/forecast/runway` is unreachable.
 */
export function executeCashRunwayTS(inputs: CashRunwayInputs) {
  const liquidCash = Math.max(0, Number(inputs.liquid_cash || 0));
  const validExpenses = (inputs.monthly_expenses || [])
    .map((x) => Number(x))
    .filter((x) => Number.isFinite(x) && x >= 0);

  const validIncome = (inputs.monthly_income || [])
    .map((x) => Number(x))
    .filter((x) => Number.isFinite(x) && x >= 0);
  const avgIncome =
    validIncome.length > 0 ? validIncome.reduce((acc, v) => acc + v, 0) / validIncome.length : null;
  const incomeStd =
    avgIncome !== null && validIncome.length > 1
      ? Math.sqrt(validIncome.reduce((acc, v) => acc + (v - avgIncome) ** 2, 0) / validIncome.length)
      : 0;
  const recurringCommitments =
    inputs.recurring_monthly_commitments !== undefined &&
    inputs.recurring_monthly_commitments !== null &&
    Number.isFinite(Number(inputs.recurring_monthly_commitments))
      ? Math.max(0, Number(inputs.recurring_monthly_commitments))
      : null;
  const safeDailyDiscretionary =
    avgIncome !== null
      ? roundMoney(Math.max(0, (avgIncome - (recurringCommitments ?? 0)) / 30))
      : null;

  if (validExpenses.length === 0) {
    return {
      average_monthly_burn: 0,
      median_monthly_burn: 0,
      ewma_monthly_burn: 0,
      holt_projected_burn: 0,
      burn_volatility_std: 0,
      income_volatility_std: avgIncome !== null ? roundMoney(incomeStd) : null,
      net_monthly_burn: avgIncome !== null ? roundMoney(-avgIncome) : null,
      committed_burn_ratio: null,
      cashflow_at_risk_95_monthly: null,
      safe_daily_discretionary_spend: safeDailyDiscretionary,
      runway_months: 999,
      status: "infinite",
      burn_trend: "stable",
      trend_slope: 0,
      forecast_insight: "No burn data provided; liquid runway is unconstrained.",
      monte_carlo: null,
    };
  }

  let ewmaBurn = validExpenses[0];
  for (let i = 1; i < validExpenses.length; i++) {
    ewmaBurn = 0.4 * validExpenses[i] + 0.6 * ewmaBurn;
  }

  // Holt's Damped-Trend Double Exponential Smoothing (level + trend forecast for next month)
  let holtProjectedBurn = ewmaBurn;
  if (validExpenses.length >= 2) {
    const alpha = 0.45;
    const beta = 0.25;
    const phi = 0.85;
    let level = validExpenses[0];
    let holtTrend = validExpenses[1] - validExpenses[0];
    for (let i = 1; i < validExpenses.length; i++) {
      const prevLevel = level;
      level = alpha * validExpenses[i] + (1 - alpha) * (level + phi * holtTrend);
      holtTrend = beta * (level - prevLevel) + (1 - beta) * phi * holtTrend;
    }
    holtProjectedBurn = Math.max(0, roundMoney(level + phi * holtTrend));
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

  const effectiveBurn = validExpenses.length >= 3 ? ewmaBurn : burnRate;
  const netBurn = avgIncome !== null ? roundMoney(effectiveBurn - avgIncome) : null;
  const committedRatio =
    recurringCommitments !== null && burnRate > 0
      ? +Math.min(1, recurringCommitments / Math.max(burnRate, 1)).toFixed(3)
      : null;

  if (burnRate <= 0) {
    return {
      average_monthly_burn: 0,
      median_monthly_burn: 0,
      ewma_monthly_burn: 0,
      holt_projected_burn: 0,
      burn_volatility_std: 0,
      income_volatility_std: avgIncome !== null ? roundMoney(incomeStd) : null,
      net_monthly_burn: netBurn,
      committed_burn_ratio: committedRatio,
      cashflow_at_risk_95_monthly: null,
      safe_daily_discretionary_spend: safeDailyDiscretionary,
      runway_months: 999,
      status: "infinite",
      burn_trend: "stable",
      trend_slope: 0,
      forecast_insight: "Zero average burn detected; liquid runway is unconstrained.",
      monte_carlo: null,
    };
  }

  const runway = +(liquidCash / burnRate).toFixed(1);
  const status = runway < 3.0 ? "critical" : runway < 6.0 ? "caution" : "healthy";

  let monteCarlo: {
    p10_conservative_months: number;
    p50_median_months: number;
    p90_optimistic_months: number;
    probability_depleted_6m: number;
    probability_depleted_12m: number;
    cashflow_at_risk_95_monthly: number;
    models_income_volatility: boolean;
  } | null = null;
  let cashflowAtRisk95: number | null = null;
  if (validExpenses.length >= 2 && (stdDev > 0 || incomeStd > 0)) {
    const simCenter = validExpenses.length >= 3 ? 0.5 * burnRate + 0.5 * ewmaBurn : burnRate;
    const floorBurn = Math.max(1, (recurringCommitments ?? 0) * 0.85);
    const nSims = 500;
    const maxHorizon = 120;

    // Deterministic seeded Mulberry32 + Box-Muller Net-Cashflow Monte Carlo matching Python
    let seed = 42;
    const nextRand = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const nextGauss = (mean: number, std: number) => {
      if (std <= 0) return mean;
      const u1 = Math.max(1e-12, nextRand());
      const u2 = nextRand();
      const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
      return mean + std * z;
    };

    const exhaustionMonths: number[] = new Array(nSims);
    const allOutflows: number[] = [];
    const expScale = Math.max(stdDev, 1);

    for (let s = 0; s < nSims; s++) {
      let cum = 0;
      let depletedAt = maxHorizon;
      for (let m = 1; m <= maxHorizon; m++) {
        const burnM = Math.max(floorBurn, stdDev > 0 ? nextGauss(simCenter, expScale) : simCenter);
        let netM = burnM;
        if (avgIncome !== null) {
          const incM = Math.max(0, incomeStd > 0 ? nextGauss(avgIncome, incomeStd) : avgIncome);
          netM = burnM - incM;
        }
        allOutflows.push(netM);
        cum += netM;
        if (depletedAt === maxHorizon && cum >= liquidCash) {
          depletedAt = m;
        }
      }
      exhaustionMonths[s] = depletedAt;
    }

    exhaustionMonths.sort((a, b) => a - b);
    allOutflows.sort((a, b) => a - b);
    const pctSorted = (arr: number[], p: number) => {
      const pos = (p / 100) * (arr.length - 1);
      const lo = Math.floor(pos);
      const hi = Math.min(arr.length - 1, lo + 1);
      return arr[lo] + (pos - lo) * (arr[hi] - arr[lo]);
    };

    const p10 = +pctSorted(exhaustionMonths, 10).toFixed(1);
    const p50 = +pctSorted(exhaustionMonths, 50).toFixed(1);
    const p90 = +pctSorted(exhaustionMonths, 90).toFixed(1);
    const prob6m = +(exhaustionMonths.filter((m) => m <= 6).length / nSims).toFixed(3);
    const prob12m = +(exhaustionMonths.filter((m) => m <= 12).length / nSims).toFixed(3);
    cashflowAtRisk95 = roundMoney(pctSorted(allOutflows, 95));

    monteCarlo = {
      p10_conservative_months: p10,
      p50_median_months: p50,
      p90_optimistic_months: p90,
      probability_depleted_6m: prob6m,
      probability_depleted_12m: prob12m,
      cashflow_at_risk_95_monthly: cashflowAtRisk95,
      models_income_volatility: Boolean(avgIncome !== null && incomeStd > 0),
    };
  }

  let forecastInsight = `Liquid buffer covers ~${runway.toFixed(1)} months at ₹${Math.round(burnRate).toLocaleString("en-IN")}/mo average burn.`;
  if (netBurn !== null && netBurn <= 0) {
    forecastInsight = `Cashflow-positive by ₹${Math.round(Math.abs(netBurn)).toLocaleString("en-IN")}/mo; liquid buffer (${runway.toFixed(1)}m gross) is compounding.`;
  } else if (trend === "increasing_burn") {
    forecastInsight = `Recent burn (EWMA ₹${Math.round(ewmaBurn).toLocaleString("en-IN")}/mo, Holt ₹${Math.round(holtProjectedBurn).toLocaleString("en-IN")}/mo) is trending upward; target 6+ months liquid buffer.`;
  } else if (committedRatio !== null && committedRatio >= 0.6) {
    forecastInsight = `${Math.round(committedRatio * 100)}% of burn is fixed recurring commitments; discretionary flexibility is low.`;
  }

  return {
    average_monthly_burn: roundMoney(burnRate),
    median_monthly_burn: roundMoney(medianBurn),
    ewma_monthly_burn: roundMoney(ewmaBurn),
    holt_projected_burn: roundMoney(holtProjectedBurn),
    burn_volatility_std: roundMoney(stdDev),
    income_volatility_std: avgIncome !== null ? roundMoney(incomeStd) : null,
    net_monthly_burn: netBurn,
    committed_burn_ratio: committedRatio,
    cashflow_at_risk_95_monthly: cashflowAtRisk95,
    safe_daily_discretionary_spend: safeDailyDiscretionary,
    runway_months: runway,
    status,
    burn_trend: trend,
    trend_slope: trendSlope,
    forecast_insight: forecastInsight,
    monte_carlo: monteCarlo,
  };
}

// ---------------------------------------------------------------------------
// 4. Anomaly Detection Engine (TS Embedded Fallback — Category-Stratified MAD + IQR + Duplicate Guard)
// ---------------------------------------------------------------------------
function computeBaselineStatsTS(vals: number[]) {
  const n = vals.length;
  const mean = vals.reduce((s, v) => s + v, 0) / n;
  const std = Math.sqrt(vals.reduce((s, v) => s + (v - mean) ** 2, 0) / n);
  const sorted = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(n / 2);
  const median = n % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
  const absDevs = vals.map((v) => Math.abs(v - median)).sort((a, b) => a - b);
  const mad = n % 2 === 0 ? (absDevs[mid - 1] + absDevs[mid]) / 2 : absDevs[mid];
  const q1 = sorted[Math.floor(n / 4)];
  const q3 = sorted[Math.floor((3 * n) / 4)];
  return { mean, std, median, mad, q1, q3, iqr: Math.max(0, q3 - q1) };
}

function parseAnomalyTxMsTS(tx: Record<string, unknown>): number | null {
  const raw = String(tx.date ?? tx.expense_date ?? tx.transaction_date ?? "").trim();
  if (!raw) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const ms = Date.parse(`${raw}T00:00:00Z`);
    return Number.isFinite(ms) ? ms : null;
  }
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function normalizeAnomalyMerchantTS(rawTitle: string): { key: string; display: string } {
  const raw = String(rawTitle || "").trim();
  const key = raw
    .toLowerCase()
    .replace(/\d{3,}/g, " ")
    .replace(/\b(?:upi|imps|neft|rtgs|nach|ach|ecs|pos|ecom|dr|cr|wdl|tfr|dep|p2m|p2p)\b/gi, " ")
    .replace(/[^a-z0-9\s]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const display = raw.replace(/\s+/g, " ").slice(0, 60) || key;
  return { key, display };
}

export function executeAnomalyDetectionTS(inputs: {
  transactions?: Array<Record<string, unknown>>;
}) {
  const transactions = inputs.transactions || [];
  if (transactions.length < 4) {
    return {
      total_analyzed: transactions.length,
      anomalies_found: 0,
      threshold_z_score: 2.5,
      detection_mode: "insufficient_samples",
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
      detection_mode: "insufficient_samples",
      items: [],
    };
  }

  const amounts = valid.map((v) => v.amt);
  const globalStats = computeBaselineStatsTS(amounts);

  const catGroups = new Map<string, number[]>();
  const merchantGroups = new Map<
    string,
    {
      display: string;
      vals: number[];
      entries: Array<{ idx: number; amt: number; dtMs: number | null; isRec: boolean }>;
    }
  >();
  const normMerchs: Array<{ key: string; display: string }> = [];

  valid.forEach(({ tx, amt }, idx) => {
    const rawCat = String(tx.category ?? "").trim().toLowerCase();
    if (rawCat && rawCat !== "other" && rawCat !== "uncategorized" && rawCat !== "unknown") {
      const arr = catGroups.get(rawCat) || [];
      arr.push(amt);
      catGroups.set(rawCat, arr);
    }

    const rawTitle = String(tx.title ?? tx.merchant_name ?? "").trim();
    const merch = normalizeAnomalyMerchantTS(rawTitle);
    normMerchs.push(merch);
    if (merch.key.length >= 3) {
      const mGroup = merchantGroups.get(merch.key) || { display: merch.display, vals: [], entries: [] };
      mGroup.vals.push(amt);
      mGroup.entries.push({
        idx,
        amt,
        dtMs: parseAnomalyTxMsTS(tx),
        isRec: Boolean(tx.is_recurring),
      });
      merchantGroups.set(merch.key, mGroup);
    }
  });

  const catBaselines = new Map<string, ReturnType<typeof computeBaselineStatsTS>>();
  for (const [cat, vals] of catGroups.entries()) {
    if (vals.length >= 4) {
      catBaselines.set(cat, computeBaselineStatsTS(vals));
    }
  }

  const merchantBaselines = new Map<string, { display: string; stats: ReturnType<typeof computeBaselineStatsTS> }>();
  for (const [mKey, info] of merchantGroups.entries()) {
    if (info.vals.length >= 4) {
      merchantBaselines.set(mKey, {
        display: info.display,
        stats: computeBaselineStatsTS(info.vals),
      });
    }
  }

  // Track same-day identical non-recurring duplicate charges
  const seenDup = new Set<string>();
  const dupIndices = new Set<number>();
  valid.forEach(({ tx, amt }, idx) => {
    const titleNorm = String(tx.title ?? "").toLowerCase().replace(/\s+/g, " ").trim();
    const dateVal = String(tx.date ?? tx.expense_date ?? "").slice(0, 10);
    const isRec = Boolean(tx.is_recurring);
    const roundedAmt = Math.round(amt * 100) / 100;
    if (!isRec && titleNorm.length >= 3 && dateVal && roundedAmt >= 50) {
      const key = `${titleNorm}|${roundedAmt}|${dateVal}`;
      if (seenDup.has(key)) {
        dupIndices.add(idx);
      } else {
        seenDup.add(key);
      }
    }
  });

  // 48h Velocity Burst & Subscription/Periodic Price Creep detection
  const velocityBurstInfo = new Map<number, { count: number; total: number; median: number; display: string }>();
  const priceCreepInfo = new Map<number, { prior_median: number; pct_jump: number; display: string }>();
  const HOURS_48_MS = 48 * 3600 * 1000;

  for (const [, info] of merchantGroups.entries()) {
    const dated = info.entries
      .filter((e): e is { idx: number; amt: number; dtMs: number; isRec: boolean } => e.dtMs !== null)
      .sort((a, b) => a.dtMs - b.dtMs);
    if (dated.length < 3) continue;

    const mMedian = medianNumTS(dated.map((e) => e.amt));
    if (mMedian > 0) {
      let left = 0;
      for (let right = 0; right < dated.length; right++) {
        while (dated[right].dtMs - dated[left].dtMs > HOURS_48_MS) {
          left += 1;
        }
        const window = dated.slice(left, right + 1);
        if (window.length >= 3) {
          const winTotal = window.reduce((s, e) => s + e.amt, 0);
          if (winTotal > 2 * mMedian) {
            for (const w of window) {
              velocityBurstInfo.set(w.idx, {
                count: window.length,
                total: roundMoney(winTotal),
                median: roundMoney(mMedian),
                display: info.display,
              });
            }
          }
        }
      }
    }

    const anyRecurring = dated.some((e) => e.isRec);
    const gapsDays: number[] = [];
    for (let k = 1; k < dated.length; k++) {
      gapsDays.push((dated[k].dtMs - dated[k - 1].dtMs) / 86_400_000);
    }
    let isPeriodic = false;
    if (gapsDays.length > 0) {
      const medGap = medianNumTS(gapsDays);
      if (medGap >= 5) {
        const tol = Math.max(5, 0.25 * medGap);
        const withinTol = gapsDays.filter((g) => Math.abs(g - medGap) <= tol).length;
        if (withinTol / gapsDays.length >= 0.6) {
          isPeriodic = true;
        }
      }
    }

    if (anyRecurring || isPeriodic) {
      const priorMedian = medianNumTS(dated.slice(0, -1).map((e) => e.amt));
      const latest = dated[dated.length - 1];
      if (priorMedian > 0 && latest.amt > priorMedian * 1.12) {
        const pctJump = +(((latest.amt - priorMedian) / priorMedian) * 100).toFixed(1);
        priceCreepInfo.set(latest.idx, {
          prior_median: roundMoney(priorMedian),
          pct_jump: pctJump,
          display: info.display,
        });
      }
    }
  }

  const threshold = 2.5;
  const items: Array<Record<string, unknown>> = [];

  valid.forEach(({ tx, amt }, idx) => {
    const rawCat = String(tx.category ?? "").trim();
    const normCat = rawCat.toLowerCase();
    const normMerch = normMerchs[idx].key;
    const merchantBaseEntry = merchantBaselines.get(normMerch);

    const usedCat = catBaselines.has(normCat);
    const base = usedCat ? catBaselines.get(normCat)! : globalStats;

    const zScore = base.std > 0 ? +((amt - base.mean) / base.std).toFixed(2) : 0;
    const modZ = base.mad > 0 ? +((0.6745 * Math.abs(amt - base.median)) / base.mad).toFixed(2) : 0;
    const iqrFence = base.iqr > 0 ? base.q3 + 1.5 * base.iqr : Infinity;
    const isCatOrGlobalSpike =
      zScore >= threshold ||
      modZ >= 3.5 ||
      (base.iqr > 0 && amt > iqrFence && amt > base.median * 2.0);

    let isMerchantSpike = false;
    let merchantModZ = 0;
    if (merchantBaseEntry && merchantBaseEntry.stats.median > 0) {
      const mStats = merchantBaseEntry.stats;
      merchantModZ = mStats.mad > 0 ? +((0.6745 * Math.abs(amt - mStats.median)) / mStats.mad).toFixed(2) : 0;
      const mIqrFence = mStats.iqr > 0 ? mStats.q3 + 1.5 * mStats.iqr : Infinity;
      if (
        (amt >= mStats.median * 2.5 && (mStats.mad === 0 || merchantModZ >= 3.0)) ||
        (mStats.iqr > 0 && amt > mIqrFence && amt >= mStats.median * 2.5)
      ) {
        isMerchantSpike = true;
      }
    }

    const isSpike = isCatOrGlobalSpike || isMerchantSpike;
    const isDup = dupIndices.has(idx);
    const vb = velocityBurstInfo.get(idx);
    const pc = priceCreepInfo.get(idx);
    if (!isSpike && !isDup && !vb && !pc) return;

    const dateVal = String(tx.date ?? tx.expense_date ?? "");
    let anomalyType = "global_spike";
    let reason = "";
    let score = 0.7;
    let baselineMedian = roundMoney(base.median);

    if (isDup && !isSpike) {
      anomalyType = "duplicate_charge";
      reason = `Possible duplicate charge: identical ₹${Math.round(amt).toLocaleString("en-IN")} transaction on ${dateVal.slice(0, 10)}`;
      score = 0.82;
    } else if (isMerchantSpike && !isCatOrGlobalSpike && merchantBaseEntry) {
      anomalyType = "merchant_spike";
      const ratio = +(amt / Math.max(merchantBaseEntry.stats.median, 1)).toFixed(1);
      reason = `${ratio}x higher than your usual ${merchantBaseEntry.display} spend (median ₹${Math.round(merchantBaseEntry.stats.median).toLocaleString("en-IN")})`;
      score = +Math.min(0.97, Math.max(0.68, merchantModZ / 6.0)).toFixed(2);
      baselineMedian = roundMoney(merchantBaseEntry.stats.median);
    } else if (pc && !isSpike) {
      anomalyType = "price_creep";
      reason = `Recurring ${pc.display} charge jumped +${pc.pct_jump.toFixed(1)}% (₹${Math.round(amt).toLocaleString("en-IN")} vs prior median ₹${Math.round(pc.prior_median).toLocaleString("en-IN")})`;
      score = +Math.min(0.9, Math.max(0.65, 0.55 + pc.pct_jump / 100)).toFixed(2);
      baselineMedian = pc.prior_median;
    } else if (vb && !isSpike) {
      anomalyType = "velocity_burst";
      reason = `Velocity burst: ${vb.count} ${vb.display} transactions within 48h totaling ₹${Math.round(vb.total).toLocaleString("en-IN")} (>2x median ₹${Math.round(vb.median).toLocaleString("en-IN")})`;
      score = 0.78;
      baselineMedian = vb.median;
    } else {
      anomalyType = usedCat ? "category_spike" : "global_spike";
      const ratio = +(amt / Math.max(base.median, 1)).toFixed(1);
      reason = usedCat
        ? `${ratio}x higher than typical ${rawCat} spend (median ₹${Math.round(base.median).toLocaleString("en-IN")})`
        : `${ratio}x higher than overall median spend (₹${Math.round(base.median).toLocaleString("en-IN")})`;
      score = +Math.min(0.99, Math.max(0.55, Math.max(zScore / 4.0, modZ / 6.0))).toFixed(2);
    }

    items.push({
      id: String(tx.id ?? ""),
      title: String(tx.title ?? ""),
      category: rawCat || null,
      amount: amt,
      date: dateVal,
      z_score: zScore,
      modified_z_score: modZ,
      is_anomaly: true,
      anomaly_type: anomalyType,
      anomaly_score: score,
      baseline_median: baselineMedian,
      anomaly_reason: reason,
    });
  });

  items.sort((a, b) => Number(b.anomaly_score || 0) - Number(a.anomaly_score || 0) || Number(b.amount || 0) - Number(a.amount || 0));

  return {
    total_analyzed: transactions.length,
    anomalies_found: items.length,
    mean_amount: roundMoney(globalStats.mean),
    std_deviation: roundMoney(globalStats.std),
    threshold_z_score: threshold,
    detection_mode: catBaselines.size > 0 ? "category_stratified_mad" : "global_mad",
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
    const txType = String(exp.transaction_type || "expense").trim().toLowerCase();
    const tags = Array.isArray(exp.tags) ? exp.tags.map((t) => String(t).toLowerCase()) : [];
    const notesLow = String(exp.notes || "").toLowerCase();
    if (
      Boolean(exp.is_transfer) ||
      txType === "transfer_out" ||
      txType === "transfer" ||
      txType === "transfer_in" ||
      txType === "internal_transfer" ||
      txType === "self_transfer" ||
      Boolean(exp.transfer_id) ||
      tags.some((t) => t === "transfer" || t === "internal_transfer" || t === "family_transfer" || t === "self_transfer") ||
      /\b(?:internal transfer|self transfer|family transfer)\b/i.test(notesLow)
    ) {
      continue;
    }
    const dStr = String(exp.expense_date || exp.transaction_date || "");
    if (targetMonth && dStr && !dStr.startsWith(targetMonth)) {
      continue;
    }
    const amtRaw = parseCleanNumber(exp.amount as number | string | null | undefined);
    if (amtRaw === 0) continue;

    const titleLow = String(exp.title || "").toLowerCase();
    const isRefund =
      amtRaw < 0 ||
      Boolean(exp.is_refund) ||
      txType === "refund" ||
      txType === "refund_payout" ||
      txType === "reversal" ||
      (/\b(?:refund|refunded|reversal)\b/i.test(titleLow) && !titleLow.includes("fee"));

    const canonical = normalizeCategoryName(String(exp.category || "Other"));
    const key = canonical.toLowerCase();
    const cur = spendingByKey.get(key) || { display: canonical, amount: 0, count: 0 };
    if (isRefund) {
      cur.amount = subMoney(cur.amount, Math.abs(amtRaw));
    } else {
      cur.amount = addMoney(cur.amount, Math.abs(amtRaw));
      cur.count += 1;
    }
    spendingByKey.set(key, cur);
  }

  let totalBudgeted = 0;
  let totalSpentBudgeted = 0;
  let totalOverspentAmount = 0;
  let overspentCount = 0;
  let warningCount = 0;
  let onTrackCount = 0;
  const budgetedKeys = new Set<string>();

  const mergedBudgets = new Map<string, { category: string; amount: number; alertThreshold: number }>();
  for (const b of rawBudgets) {
    const bMonth = String(b.month_year || "").slice(0, 7);
    if (targetMonth && bMonth && bMonth !== targetMonth) continue;
    const category = normalizeCategoryName(String(b.category || "Other"));
    const key = category.toLowerCase();
    const amt = roundMoney(parseCleanNumber((b.amount ?? b.monthly_limit ?? 0) as number | string));
    const threshold = Number(b.alert_threshold || 80);
    const existing = mergedBudgets.get(key);
    if (existing) {
      existing.amount = addMoney(existing.amount, amt);
      existing.alertThreshold = Math.min(existing.alertThreshold, threshold);
    } else {
      mergedBudgets.set(key, { category, amount: amt, alertThreshold: threshold });
    }
  }

  const categoryBudgets = Array.from(mergedBudgets.entries())
    .map(([key, b]) => {
      budgetedKeys.add(key);
      const budgetAmt = roundMoney(b.amount);
      const spendEntry = spendingByKey.get(key);
      const spent = spendEntry ? Math.max(0, roundMoney(spendEntry.amount)) : 0;
      const remaining = subMoney(budgetAmt, spent);
      const utilization = budgetAmt > 0 ? percentMoney(spent, budgetAmt, { clamp: false }) : 0;
      const isOver = spent > budgetAmt;
      const isWarning = !isOver && utilization >= b.alertThreshold;

      totalBudgeted = addMoney(totalBudgeted, budgetAmt);
      totalSpentBudgeted = addMoney(totalSpentBudgeted, spent);
      if (isOver) {
        totalOverspentAmount = addMoney(totalOverspentAmount, Math.abs(remaining));
        overspentCount += 1;
      } else if (isWarning) {
        warningCount += 1;
      } else {
        onTrackCount += 1;
      }

      return {
        category: b.category,
        budget_amount: budgetAmt.toFixed(2),
        spent_amount: spent.toFixed(2),
        remaining_amount: remaining.toFixed(2),
        utilization_percent: utilization,
        alert_threshold: b.alertThreshold,
        is_over_budget: isOver,
        is_warning: isWarning,
        overspent_amount: isOver ? subMoney(spent, budgetAmt).toFixed(2) : "0.00",
        status: isOver ? "OVER_BUDGET" : isWarning ? "WARNING" : "ON_TRACK",
        expense_count: spendEntry?.count || 0,
      };
    })
    .sort((a, b) => b.utilization_percent - a.utilization_percent);

  let unbudgetedSpent = 0;
  const unbudgetedCategories: Array<Record<string, unknown>> = [];
  for (const [key, entry] of spendingByKey.entries()) {
    const netAmt = Math.max(0, roundMoney(entry.amount));
    if (!budgetedKeys.has(key) && netAmt > 0) {
      unbudgetedSpent = addMoney(unbudgetedSpent, netAmt);
      unbudgetedCategories.push({
        category: entry.display,
        spent_amount: netAmt.toFixed(2),
        expense_count: entry.count,
      });
    }
  }

  const totalActualSpent = addMoney(totalSpentBudgeted, unbudgetedSpent);
  const totalRemaining = subMoney(totalBudgeted, totalSpentBudgeted);
  const overallUtil = totalBudgeted > 0 ? percentMoney(totalSpentBudgeted, totalBudgeted, { clamp: false }) : 0;

  const [yNum, mNum] = targetMonth.split("-").map(Number);
  const daysInMonth = yNum && mNum ? new Date(Date.UTC(yNum, mNum, 0)).getUTCDate() : 30;
  const istToday = getLocalDateString(new Date(), "Asia/Kolkata");
  const todayY = Number(istToday.slice(0, 4));
  const todayM = Number(istToday.slice(5, 7));
  const todayD = Number(istToday.slice(8, 10));
  let daysElapsed = daysInMonth;
  let daysRemaining = 1;
  if (yNum && mNum) {
    if (yNum === todayY && mNum === todayM) {
      daysElapsed = Math.max(1, todayD);
      daysRemaining = Math.max(1, daysInMonth - daysElapsed);
    } else if (yNum > todayY || (yNum === todayY && mNum > todayM)) {
      daysElapsed = 0;
      daysRemaining = daysInMonth;
    } else {
      daysElapsed = daysInMonth;
      daysRemaining = 1;
    }
  }
  const monthElapsedPct = percentMoney(daysElapsed, daysInMonth);
  const pacingIndex = monthElapsedPct > 0 ? roundMoney(overallUtil / monthElapsedPct) : 1;
  const projectedSpend =
    daysElapsed > 0
      ? roundMoney(mulMoney(divMoney(totalActualSpent, daysElapsed), daysInMonth))
      : roundMoney(totalActualSpent);
  const safeDailyAllowance = totalRemaining > 0 && daysRemaining > 0 ? roundMoney(divMoney(totalRemaining, daysRemaining)) : 0;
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

  const rawEvalStr = String(inputs.valuation_date || "").slice(0, 10);
  const evalDateStr = /^\d{4}-\d{2}-\d{2}$/.test(rawEvalStr)
    ? rawEvalStr
    : getLocalDateString(new Date(), "Asia/Kolkata");
  const nowMs = Date.parse(`${evalDateStr}T00:00:00Z`);

  const openHoldingRecords: Array<{ invested: number; keys: Set<string> }> = [];

  const holdingSummaries = holdings.map((h) => {
    const qty = Number(h.quantity ?? h.units ?? 0);
    const avgCost = Number(h.avg_buy_price ?? h.avg_price ?? h.avg_nav ?? 0);
    const curPriceRaw = Number(h.current_price ?? h.current_nav ?? 0);
    let isPriceFallback = false;
    if (qty > 0 && curPriceRaw <= 0) {
      isPriceFallback = true;
      unpricedCount += 1;
    }
    const unitPrice = curPriceRaw > 0 ? curPriceRaw : avgCost;

    const invested =
      qty <= 0
        ? 0
        : Number(h.invested_amount || 0) > 0
          ? roundMoney(Number(h.invested_amount))
          : mulMoney(qty, avgCost);
    let currentVal: number;
    if (qty <= 0) {
      currentVal = 0;
    } else if (isPriceFallback && h.current_value !== undefined && h.current_value !== null && Number(h.current_value) > 0) {
      currentVal = roundMoney(Number(h.current_value));
      isPriceFallback = false;
      unpricedCount = Math.max(0, unpricedCount - 1);
    } else {
      currentVal = mulMoney(qty, unitPrice);
    }
    const pnl = subMoney(currentVal, invested);

    totalInvested = addMoney(totalInvested, invested);
    computedValuation = addMoney(computedValuation, currentVal);

    if (qty > 0 && invested > 0) {
      const hKeys = new Set<string>();
      for (const v of [h.isin, h.symbol_or_scheme, h.symbol, h.scheme_name, h.scheme_code, h.name]) {
        if (v !== undefined && v !== null && String(v).trim()) {
          hKeys.add(String(v).trim().toUpperCase());
        }
      }
      openHoldingRecords.push({ invested, keys: hKeys });
    }

    const buyStr = String(h.purchase_date || h.created_at || "").slice(0, 10);
    let daysHeld = 0;
    if (buyStr) {
      const ms = Date.parse(`${buyStr}T00:00:00Z`);
      if (Number.isFinite(ms)) {
        earliestMs = Math.min(earliestMs, ms);
        daysHeld = Math.max(0, Math.floor((nowMs - ms) / 86_400_000));
      }
    }
    const assetClass = String(h.asset_class || h.type || "equity").trim().toLowerCase();
    const ltcgThreshold = /bullion|gold|silver|debt/.test(assetClass) ? 730 : 365;
    const taxHoldingStatus = buyStr ? (daysHeld >= ltcgThreshold ? "LTCG" : "STCG") : "UNKNOWN";

    return {
      symbol: String(h.symbol || h.scheme_name || h.name || "Asset"),
      asset_class: assetClass,
      invested: invested.toFixed(2),
      current_value: currentVal.toFixed(2),
      unrealized_pnl: pnl.toFixed(2),
      return_percent: invested > 0 ? percentMoney(pnl, invested, { clamp: false }) : 0,
      return_percent_defined: invested > 0 ? percentMoney(pnl, invested, { clamp: false }) : null,
      return_status: invested > 0 ? "VALID" : "ZERO_DENOMINATOR",
      days_held: daysHeld,
      tax_holding_status: taxHoldingStatus,
    };
  });

  const finalValuation =
    inputs.current_valuation !== undefined && inputs.current_valuation !== null && Number.isFinite(Number(inputs.current_valuation))
      ? roundMoney(Number(inputs.current_valuation))
      : computedValuation;

  const BUY_TYPES = new Set(["BUY", "SIP", "INVESTMENT", "PURCHASE", "SWITCH_IN", "RIGHTS", "MERGER_IN"]);
  const CONTRIBUTION_TYPES = new Set(["CONTRIBUTION", "DEPOSIT", "TOP_UP", "CASH_IN", "CAPITAL_IN"]);
  const SELL_TYPES = new Set(["SELL", "REDEEM", "SWP", "SWITCH_OUT", "MATURITY_REDEMPTION", "MERGER_OUT"]);
  const WITHDRAWAL_TYPES = new Set(["WITHDRAWAL", "CASH_OUT", "PAYOUT", "CAPITAL_OUT"]);
  const INCOME_TYPES = new Set(["DIVIDEND", "COUPON_PAYOUT", "INTEREST"]);
  const CHARGE_TYPES = new Set(["CHARGE", "CHARGES", "FEE", "FEES", "BROKERAGE", "AMC", "STT", "STAMP_DUTY", "TAX", "TAXES", "DP_CHARGE"]);

  const datedFlows: Array<{ ms: number; amount: number }> = [];
  const fifoEvents: Array<{
    ms: number;
    order: number;
    idx: number;
    tType: string;
    instrKey: string;
    aliasKeys: string[];
    amt: number;
    qty: number;
    charges: number;
    splitRatio: number;
    buyChargePerUnit: number;
  }> = [];

  let dividendsInterest = 0;
  let totalCharges = 0;
  let totalWithdrawals = 0;
  let totalContributions = 0;
  let anonymousBuyTotal = 0;
  let zeroAmtSellIncomplete = false;
  let negativeQtyIncomplete = false;
  const backedHoldingKeys = new Set<string>();

  transactions.forEach((tx, idx) => {
    const tType = String(tx.type || tx.tx_type || "").toUpperCase();
    const qty = Number(tx.quantity ?? tx.units ?? 0);
    const unitPx = Number(tx.price ?? tx.price_or_nav ?? tx.nav ?? 0);
    const baseCharges = tx.charges ?? tx.brokerage_charges ?? tx.brokerage ?? tx.stamp_duty ?? 0;
    const charges = roundMoney(Number(baseCharges || 0) + Number(tx.taxes || 0));

    let amt = Number(tx.amount ?? tx.total_amount ?? 0);
    if (!Number.isFinite(amt)) amt = 0;
    if (amt <= 0 && Number.isFinite(qty) && qty > 0 && Number.isFinite(unitPx) && unitPx > 0) {
      amt = mulMoney(qty, unitPx);
    }
    const dStr = String(tx.transaction_date || tx.tx_date || tx.date || "").slice(0, 10);
    const ms = /^\d{4}-\d{2}-\d{2}$/.test(dStr) ? Date.parse(`${dStr}T00:00:00Z`) : Date.parse(dStr);

    if (CHARGE_TYPES.has(tType)) {
      const txCharge = addMoney(Math.max(0, amt), charges);
      totalCharges = addMoney(totalCharges, txCharge);
      if (Number.isFinite(ms) && txCharge > 0) {
        datedFlows.push({ ms, amount: -txCharge });
        earliestMs = Math.min(earliestMs, ms);
      }
      return;
    }

    if ((BUY_TYPES.has(tType) || SELL_TYPES.has(tType)) && Number.isFinite(qty) && qty < 0) {
      negativeQtyIncomplete = true;
      return;
    }

    totalCharges = addMoney(totalCharges, charges);
    if (!Number.isFinite(ms)) {
      if (INCOME_TYPES.has(tType) && amt > 0) {
        dividendsInterest = addMoney(dividendsInterest, amt);
      }
      return;
    }

    const txKeys = new Set<string>();
    for (const v of [tx.isin, tx.symbol_or_scheme, tx.symbol, tx.scheme_name, tx.scheme_code, tx.name]) {
      if (v !== undefined && v !== null && String(v).trim()) {
        txKeys.add(String(v).trim().toUpperCase());
      }
    }

    const aliasKeys = [tx.isin, tx.symbol_or_scheme, tx.symbol, tx.name, tx.scheme_name, tx.scheme_code]
      .filter((v) => v !== undefined && v !== null && String(v).trim() !== "")
      .map((v) => String(v).trim().toUpperCase());
    const instrKey = aliasKeys[0] || "DEFAULT";

    if (tType === "SPLIT") {
      fifoEvents.push({
        ms,
        order: 0,
        idx,
        tType,
        instrKey,
        aliasKeys,
        amt: Math.max(0, amt),
        qty,
        charges,
        splitRatio: Number(tx.split_ratio ?? tx.ratio ?? 0),
        buyChargePerUnit: 0,
      });
      if (charges > 0) {
        datedFlows.push({ ms, amount: -charges });
      }
      return;
    }
    if (tType === "BONUS") {
      fifoEvents.push({
        ms,
        order: 1,
        idx,
        tType,
        instrKey,
        aliasKeys,
        amt: Math.max(0, amt),
        qty,
        charges,
        splitRatio: 0,
        buyChargePerUnit: 0,
      });
      txKeys.forEach((k) => backedHoldingKeys.add(k));
      if (charges > 0) {
        datedFlows.push({ ms, amount: -charges });
      }
      return;
    }

    if (amt <= 0) {
      if (SELL_TYPES.has(tType) && qty > 0) {
        zeroAmtSellIncomplete = true;
      }
      if (charges > 0) {
        datedFlows.push({ ms, amount: -charges });
      }
      return;
    }

    earliestMs = Math.min(earliestMs, ms);
    if (BUY_TYPES.has(tType)) {
      datedFlows.push({ ms, amount: -addMoney(amt, charges) });
      totalContributions = addMoney(totalContributions, amt);
      fifoEvents.push({ ms, order: 2, idx, tType, instrKey, aliasKeys, amt, qty, charges, splitRatio: 0, buyChargePerUnit: qty > 0 ? charges / qty : 0 });
      if (txKeys.size > 0) {
        txKeys.forEach((k) => backedHoldingKeys.add(k));
      } else {
        anonymousBuyTotal = addMoney(anonymousBuyTotal, amt);
      }
    } else if (CONTRIBUTION_TYPES.has(tType)) {
      datedFlows.push({ ms, amount: -addMoney(amt, charges) });
      totalContributions = addMoney(totalContributions, amt);
    } else if (SELL_TYPES.has(tType)) {
      const netInflow = subMoney(amt, charges);
      if (netInflow !== 0) {
        datedFlows.push({ ms, amount: netInflow });
      }
      totalWithdrawals = addMoney(totalWithdrawals, amt);
      fifoEvents.push({ ms, order: 3, idx, tType, instrKey, aliasKeys, amt, qty, charges, splitRatio: 0, buyChargePerUnit: 0 });
    } else if (WITHDRAWAL_TYPES.has(tType)) {
      const netInflow = subMoney(amt, charges);
      if (netInflow !== 0) {
        datedFlows.push({ ms, amount: netInflow });
      }
      totalWithdrawals = addMoney(totalWithdrawals, amt);
    } else if (INCOME_TYPES.has(tType)) {
      const netInflow = subMoney(amt, charges);
      if (netInflow !== 0) {
        datedFlows.push({ ms, amount: netInflow });
      }
      dividendsInterest = addMoney(dividendsInterest, amt);
    }
  });

  const fifoLots = new Map<string, Array<{ units: number; unitCost: number; buyChargePerUnit: number }>>();
  const aliasToBucket = new Map<string, string>();
  let realizedPnl = 0;
  let matchedFifoCharges = 0;
  let realizedPnlIncomplete = zeroAmtSellIncomplete || negativeQtyIncomplete;
  let sellExceededLots = false;
  fifoEvents.sort((a, b) => a.ms - b.ms || a.order - b.order || a.idx - b.idx);
  for (const ev of fifoEvents) {
    let bucketKey = ev.instrKey;
    if (ev.aliasKeys.length > 0) {
      const matchedBuckets = Array.from(
        new Set(ev.aliasKeys.map((k) => aliasToBucket.get(k)).filter((b): b is string => Boolean(b)))
      );
      bucketKey = matchedBuckets[0] ?? ev.aliasKeys[0];
      for (const oldB of matchedBuckets) {
        if (oldB !== bucketKey) {
          const oldLots = fifoLots.get(oldB);
          if (oldLots && oldLots.length > 0) {
            const targetLots = fifoLots.get(bucketKey) || [];
            targetLots.push(...oldLots);
            fifoLots.set(bucketKey, targetLots);
          }
          fifoLots.delete(oldB);
          for (const [kMap, vMap] of aliasToBucket.entries()) {
            if (vMap === oldB) aliasToBucket.set(kMap, bucketKey);
          }
        }
      }
      for (const k of ev.aliasKeys) {
        aliasToBucket.set(k, bucketKey);
      }
    }
    const lots = fifoLots.get(bucketKey) || [];
    if (!fifoLots.has(bucketKey)) fifoLots.set(bucketKey, lots);

    if (ev.tType === "BONUS" && ev.qty > 0) {
      lots.push({ units: ev.qty, unitCost: 0, buyChargePerUnit: 0 });
      continue;
    }
    if (ev.tType === "SPLIT") {
      let ratio = ev.splitRatio;
      if (ratio <= 0 && ev.qty > 0 && lots.length > 0) {
        const openQty = lots.reduce((s, lot) => s + lot.units, 0);
        if (openQty > 0) ratio = (openQty + ev.qty) / openQty;
      }
      if (ratio > 0) {
        for (const lot of lots) {
          lot.units *= ratio;
          lot.unitCost /= ratio;
          lot.buyChargePerUnit /= ratio;
        }
      }
      continue;
    }
    if (BUY_TYPES.has(ev.tType)) {
      if (ev.qty > 0) {
        lots.push({ units: ev.qty, unitCost: (ev.amt + ev.charges) / ev.qty, buyChargePerUnit: ev.buyChargePerUnit });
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
        matchedFifoCharges += (lot.buyChargePerUnit + chargesPerUnit) * take;
        lot.units -= take;
        remaining -= take;
        if (lot.units <= 1e-6) lots.shift();
      }
      if (remaining > 1e-4) {
        realizedPnlIncomplete = true;
        sellExceededLots = true;
      }
    }
  }
  realizedPnl = roundMoney(realizedPnl);

  let unmatchedOpenInvested = 0;
  for (const rec of openHoldingRecords) {
    const matched = Array.from(rec.keys).some((k) => backedHoldingKeys.has(k));
    if (!matched) {
      unmatchedOpenInvested = addMoney(unmatchedOpenInvested, rec.invested);
    }
  }
  const unbackedOpenInvested = Math.max(0, subMoney(unmatchedOpenInvested, anonymousBuyTotal));
  const totalCapitalInvested = addMoney(totalContributions, unbackedOpenInvested);

  const distinctTxDates = new Set(datedFlows.map((f) => Math.floor(f.ms / 86_400_000)));
  const hasInflowWithdrawals = datedFlows.some((f) => f.amount > 0);
  const hasIrregularCashflows = distinctTxDates.size > 1 || hasInflowWithdrawals;

  if (totalContributions === 0 && Number.isFinite(earliestMs) && unbackedOpenInvested > 0) {
    datedFlows.push({ ms: earliestMs, amount: -unbackedOpenInvested });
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
  const singlePositionAlerts: Array<Record<string, unknown>> = [];
  const assetClassTotals = new Map<string, { invested: number; currentVal: number; pnl: number }>();
  const denomVal =
    holdingSummaries.reduce((acc, h) => addMoney(acc, Number(h.current_value)), 0) || finalValuation;
  if (denomVal > 0 && holdingSummaries.length > 0) {
    const weights = holdingSummaries.map((h) => (Number(h.current_value) / denomVal) * 100);
    hhiScore = roundMoney(weights.reduce((acc, w) => acc + w * w, 0));
    const sumSqDec = weights.reduce((acc, w) => acc + (w / 100) ** 2, 0);
    effectiveBets = sumSqDec > 0 ? roundMoney(1 / sumSqDec) : weights.length;
    if (hhiScore > 2500) concentrationTier = "HEAVILY_CONCENTRATED";
    else if (hhiScore >= 1500) concentrationTier = "MODERATELY_CONCENTRATED";

    holdingSummaries.forEach((h, i) => {
      const w = weights[i];
      const curBucket = assetClassTotals.get(h.asset_class) || { invested: 0, currentVal: 0, pnl: 0 };
      curBucket.invested = addMoney(curBucket.invested, Number(h.invested));
      curBucket.currentVal = addMoney(curBucket.currentVal, Number(h.current_value));
      curBucket.pnl = addMoney(curBucket.pnl, Number(h.unrealized_pnl));
      assetClassTotals.set(h.asset_class, curBucket);
      if (holdingSummaries.length >= 2 && w >= 25) {
        singlePositionAlerts.push({
          symbol: h.symbol,
          weight_percent: roundMoney(w),
          severity: w >= 40 ? "HIGH" : "MEDIUM",
          recommendation: `Consider trimming ${h.symbol} (${w.toFixed(1)}% weight) below 25% to reduce single-asset concentration risk.`,
        });
      }
    });
  }

  const assetClassAllocation = Array.from(assetClassTotals.entries())
    .sort((a, b) => b[1].currentVal - a[1].currentVal)
    .map(([ac, vals]) => ({
      asset_class: ac,
      invested_amount: vals.invested.toFixed(2),
      current_value: vals.currentVal.toFixed(2),
      unrealized_pnl: vals.pnl.toFixed(2),
      weight_percent: denomVal > 0 ? percentMoney(vals.currentVal, denomVal, { clamp: false }) : 0,
    }));

  let ltcgGains = 0;
  let stclLosses = 0;
  let ltclLosses = 0;
  const harvestCandidates: Array<Record<string, unknown>> = [];
  for (const h of holdingSummaries) {
    const upnl = Number(h.unrealized_pnl);
    if (h.tax_holding_status === "LTCG" && upnl > 0) {
      ltcgGains = addMoney(ltcgGains, upnl);
      harvestCandidates.push({
        symbol: h.symbol,
        action: "HARVEST_LTCG_EXEMPTION",
        unrealized_pnl: upnl.toFixed(2),
        tax_holding_status: h.tax_holding_status,
        rationale: "Eligible for ₹1.25L annual Section 112A LTCG tax-free step-up.",
      });
    } else if (h.tax_holding_status === "STCG" && upnl < 0) {
      stclLosses = addMoney(stclLosses, Math.abs(upnl));
      harvestCandidates.push({
        symbol: h.symbol,
        action: "HARVEST_STCL_OFFSET",
        unrealized_pnl: upnl.toFixed(2),
        tax_holding_status: h.tax_holding_status,
        rationale: "Short-term loss can offset both STCG (20%) and LTCG (12.5%).",
      });
    } else if (h.tax_holding_status === "LTCG" && upnl < 0) {
      ltclLosses = addMoney(ltclLosses, Math.abs(upnl));
      harvestCandidates.push({
        symbol: h.symbol,
        action: "HARVEST_LTCL_OFFSET",
        unrealized_pnl: upnl.toFixed(2),
        tax_holding_status: h.tax_holding_status,
        rationale: "Long-term loss can offset taxable LTCG (12.5%).",
      });
    }
  }
  harvestCandidates.sort((a, b) => Math.abs(Number(b.unrealized_pnl)) - Math.abs(Number(a.unrealized_pnl)));
  const ltcgFreeHeadroom = Math.min(ltcgGains, 125000);

  const unrealizedPnl = subMoney(finalValuation, totalInvested);
  let reconciliationMode: string;
  let totalPnl: number;
  if (sellExceededLots) {
    reconciliationMode = "INCOMPLETE_COST_BASIS";
    const unmatchedAndStandaloneCharges = Math.max(0, subMoney(totalCharges, roundMoney(matchedFifoCharges)));
    totalPnl = subMoney(addMoney(addMoney(unrealizedPnl, realizedPnl), dividendsInterest), unmatchedAndStandaloneCharges);
  } else {
    if (totalContributions > 0 && unbackedOpenInvested === 0) {
      reconciliationMode = "COMPLETE_CASHFLOW_HISTORY";
    } else if (totalContributions > 0) {
      reconciliationMode = "MIXED_HOLDINGS_AND_CASHFLOWS";
    } else {
      reconciliationMode = "HOLDINGS_SNAPSHOT_ONLY";
    }
    totalPnl = subMoney(
      subMoney(addMoney(addMoney(finalValuation, totalWithdrawals), dividendsInterest), totalCapitalInvested),
      totalCharges
    );
  }
  const absReturnDenom = totalCapitalInvested > 0 ? totalCapitalInvested : totalInvested;
  const absReturnComputed = absReturnDenom > 0 ? percentMoney(totalPnl, absReturnDenom, { clamp: false }) : 0;
  const absReturnStatus = sellExceededLots
    ? "INCOMPLETE_COST_BASIS"
    : unpricedCount > 0
      ? "STALE_MARKET_DATA"
      : absReturnDenom > 0
        ? "VALID"
        : "ZERO_DENOMINATOR";
  const absReturnDefined = absReturnStatus === "VALID" ? absReturnComputed : null;
  const portfolioCalcStatus = sellExceededLots
    ? "INCOMPLETE_COST_BASIS"
    : unpricedCount > 0
      ? "STALE_MARKET_DATA"
      : totalCapitalInvested <= 0
        ? "ZERO_DENOMINATOR"
        : "VALID";
  const cagrStatus =
    cagrPercent !== null
      ? "VALID"
      : cagrInapplicableReason
        ? "INVALID_INPUT"
        : totalInvested <= 0 || portfolioYears <= 0
          ? "ZERO_DENOMINATOR"
          : "MISSING_INPUT";
  const sortedByPnl = [...holdingSummaries].sort(
    (a, b) => Number(b.unrealized_pnl) - Number(a.unrealized_pnl)
  );

  return {
    currency,
    calculation_status: portfolioCalcStatus,
    metric_statuses: {
      absolute_return: absReturnStatus,
      cagr: cagrStatus,
      xirr: xirrDiag.status === "CONVERGED" ? "VALID" : xirrDiag.status,
      realized_pnl: realizedPnlIncomplete ? "INCOMPLETE_COST_BASIS" : "VALID",
      market_valuation: unpricedCount > 0 ? "STALE_MARKET_DATA" : "VALID",
    },
    total_invested: totalInvested.toFixed(2),
    total_contributions: totalContributions.toFixed(2),
    total_capital_invested: totalCapitalInvested.toFixed(2),
    current_valuation: finalValuation.toFixed(2),
    total_pnl: totalPnl.toFixed(2),
    unrealized_pnl: unrealizedPnl.toFixed(2),
    realized_pnl: realizedPnl.toFixed(2),
    realized_pnl_incomplete: realizedPnlIncomplete,
    dividends_interest: dividendsInterest.toFixed(2),
    total_charges: totalCharges.toFixed(2),
    total_withdrawals: totalWithdrawals.toFixed(2),
    absolute_return_percent: absReturnComputed,
    absolute_return_percent_defined: absReturnDefined,
    absolute_return_status: absReturnStatus,
    cashflow_reconciliation: {
      total_contributions: totalContributions.toFixed(2),
      unbacked_open_invested: unbackedOpenInvested.toFixed(2),
      total_capital_invested: totalCapitalInvested.toFixed(2),
      total_withdrawals_and_proceeds: totalWithdrawals.toFixed(2),
      dividends_and_interest: dividendsInterest.toFixed(2),
      total_charges: totalCharges.toFixed(2),
      ending_valuation: finalValuation.toFixed(2),
      realized_pnl: realizedPnl.toFixed(2),
      unrealized_pnl: unrealizedPnl.toFixed(2),
      reconciled_total_pnl: totalPnl.toFixed(2),
      net_cash_outflow: subMoney(
        subMoney(addMoney(totalCapitalInvested, totalCharges), totalWithdrawals),
        dividendsInterest
      ).toFixed(2),
      reconciliation_mode: reconciliationMode,
      realized_pnl_incomplete: realizedPnlIncomplete,
    },
    portfolio_holding_years: portfolioYears,
    cagr_percent: cagrPercent,
    cagr_applicable: cagrApplicable,
    cagr_inapplicable_reason: cagrInapplicableReason,
    xirr_percent: xirrDiag.rate !== null ? roundMoney(xirrDiag.rate * 100) : null,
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
      single_position_risk_alerts: singlePositionAlerts,
    },
    asset_class_allocation: assetClassAllocation,
    tax_harvesting_signals: {
      ltcg_unrealized_gains: ltcgGains.toFixed(2),
      ltcg_125k_exemption_harvestable: ltcgFreeHeadroom.toFixed(2),
      stcl_harvestable_losses: stclLosses.toFixed(2),
      ltcl_harvestable_losses: ltclLosses.toFixed(2),
      candidate_holdings: harvestCandidates.slice(0, 8),
    },
    holdings: holdingSummaries,
    cash_flows_count: datedFlows.length,
  };
}

// ---------------------------------------------------------------------------
// 7. Cadence-Based Recurring Bill & Subscription Predictor (TS Embedded Fallback)
// ---------------------------------------------------------------------------
const REC_BOILERPLATE_RE =
  /\b(?:upi|imps|neft|rtgs|nach|ach|ecs|pos|ecom|dr|cr|wdl|tfr|dep|p2m|p2p|mandate|autopay)\b/gi;

const CADENCE_SPECS: Array<{
  name: string;
  lo: number;
  hi: number;
  tol: number;
  monthlyFactor: number;
}> = [
  { name: "WEEKLY", lo: 5, hi: 9, tol: 2, monthlyFactor: 4.333 },
  { name: "BIWEEKLY", lo: 12, hi: 17, tol: 3, monthlyFactor: 2.167 },
  { name: "MONTHLY", lo: 25, hi: 35, tol: 5, monthlyFactor: 1.0 },
  { name: "QUARTERLY", lo: 82, hi: 98, tol: 8, monthlyFactor: 1 / 3 },
  { name: "YEARLY", lo: 350, hi: 380, tol: 12, monthlyFactor: 1 / 12 },
];

function normalizeRecurringMerchantKeyTS(rawTitle: string): { key: string; display: string } {
  const clean = String(rawTitle || "")
    .trim()
    .replace(/^(?:money sent to|paid to|via)\s+/i, "")
    .trim();
  const tokens = clean
    .toLowerCase()
    .replace(/\b\d{4,}\b/g, " ")
    .replace(REC_BOILERPLATE_RE, " ")
    .replace(/[^a-z0-9\s]+/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2);
  const key = tokens.slice(0, 4).join(" ");
  const display = clean.replace(/\s+/g, " ").slice(0, 60) || key;
  return { key, display };
}

function medianNumTS(vals: number[]): number {
  const s = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[mid - 1] + s[mid]) / 2 : s[mid];
}

export function executeRecurringPredictionTS(inputs: {
  transactions?: Array<Record<string, unknown>>;
  horizon_days?: number;
  reference_date?: string;
}) {
  const transactions = inputs.transactions || [];
  const horizonDays = Math.max(1, Math.min(365, Math.trunc(Number(inputs.horizon_days || 30))));
  const refStr =
    inputs.reference_date && /^\d{4}-\d{2}-\d{2}$/.test(inputs.reference_date)
      ? inputs.reference_date
      : getLocalDateString(new Date(), "Asia/Kolkata");
  const refMs = Date.parse(`${refStr}T00:00:00Z`);
  const horizonEndMs = refMs + horizonDays * 86_400_000;

  type ClusterItem = {
    dateMs: number;
    dateStr: string;
    amount: number;
    display: string;
    category: string;
    isTracked: boolean;
  };
  const clusters = new Map<string, ClusterItem[]>();

  for (const tx of transactions) {
    const txType = String(tx.transaction_type || "").toLowerCase();
    if (
      Boolean(tx.is_transfer) ||
      Boolean(tx.transfer_id) ||
      ["transfer", "transfer_out", "transfer_in", "internal_transfer", "self_transfer", "refund", "refund_payout", "reversal"].includes(txType)
    ) {
      continue;
    }
    const amt = Number(tx.amount ?? 0);
    if (!Number.isFinite(amt) || amt <= 0) continue;

    const rawDate = String(tx.date ?? tx.expense_date ?? tx.transaction_date ?? "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) continue;
    const dateMs = Date.parse(`${rawDate}T00:00:00Z`);
    if (!Number.isFinite(dateMs)) continue;

    const rawTitle = String(tx.title ?? tx.merchant_name ?? tx.original_narration ?? "").trim();
    const { key, display } = normalizeRecurringMerchantKeyTS(rawTitle);
    if (key.length < 3) continue;

    const arr = clusters.get(key) || [];
    arr.push({
      dateMs,
      dateStr: rawDate,
      amount: amt,
      display,
      category: String(tx.category || "Other").trim(),
      isTracked: Boolean(tx.is_recurring || tx.recurring_rule_id),
    });
    clusters.set(key, arr);
  }

  const detected: Array<Record<string, unknown>> = [];

  for (const [key, rows] of clusters.entries()) {
    if (rows.length < 2) continue;
    const byDate = new Map<string, ClusterItem[]>();
    for (const r of rows) {
      const list = byDate.get(r.dateStr) || [];
      list.push(r);
      byDate.set(r.dateStr, list);
    }
    const sortedDates = Array.from(byDate.keys()).sort();
    if (sortedDates.length < 2) continue;

    const firstMs = Date.parse(`${sortedDates[0]}T00:00:00Z`);
    const lastMs = Date.parse(`${sortedDates[sortedDates.length - 1]}T00:00:00Z`);
    if ((lastMs - firstMs) / 86_400_000 < 5) continue;

    const gaps: number[] = [];
    for (let i = 1; i < sortedDates.length; i++) {
      gaps.push(
        Math.round(
          (Date.parse(`${sortedDates[i]}T00:00:00Z`) - Date.parse(`${sortedDates[i - 1]}T00:00:00Z`)) /
            86_400_000
        )
      );
    }

    const medianGap = medianNumTS(gaps);
    const cadence = CADENCE_SPECS.find((c) => medianGap >= c.lo && medianGap <= c.hi);
    if (!cadence) continue;

    const withinTol = gaps.filter((g) => Math.abs(g - medianGap) <= cadence.tol).length;
    const consistency = withinTol / gaps.length;
    if (consistency < 0.6) continue;

    const amounts = sortedDates.map((d) =>
      byDate.get(d)!.reduce((sum, item) => sum + item.amount, 0)
    );
    const meanAmt = amounts.reduce((s, a) => s + a, 0) / amounts.length;
    const stdAmt = Math.sqrt(amounts.reduce((s, a) => s + (a - meanAmt) ** 2, 0) / amounts.length);
    const cv = meanAmt > 0 ? stdAmt / meanAmt : 1;
    if (cv > 0.35) continue;

    const typicalAmt = roundMoney(medianNumTS(amounts));
    const monthlyEquiv = roundMoney(typicalAmt * cadence.monthlyFactor);
    const isTracked = rows.some((r) => r.isTracked);
    const stepDays = Math.max(1, Math.round(medianGap));

    let nextMs = lastMs + stepDays * 86_400_000;
    let steps = 0;
    while (nextMs < refMs - 3 * 86_400_000 && steps < 12) {
      nextMs += stepDays * 86_400_000;
      steps += 1;
    }
    const nextDateStr = new Date(nextMs).toISOString().slice(0, 10);
    const dueWithinHorizon = nextMs >= refMs && nextMs <= horizonEndMs;

    const countBonus = Math.min(0.15, (sortedDates.length - 2) * 0.05);
    const confidence = +Math.min(
      0.97,
      Math.max(0.62, 0.55 + 0.22 * consistency + 0.15 * (1 - Math.min(1, cv / 0.35)) + countBonus)
    ).toFixed(3);

    const latestItems = byDate.get(sortedDates[sortedDates.length - 1])!;
    const latestRow = latestItems[latestItems.length - 1];

    detected.push({
      merchant_key: key,
      title: latestRow.display,
      category: latestRow.category,
      cadence: cadence.name,
      interval_days: stepDays,
      occurrences: sortedDates.length,
      typical_amount: typicalAmt,
      monthly_equivalent_burn: monthlyEquiv,
      amount_stability_cv: +cv.toFixed(3),
      last_paid_date: sortedDates[sortedDates.length - 1],
      next_expected_date: nextDateStr,
      due_within_horizon: dueWithinHorizon,
      is_already_tracked: isTracked,
      confidence,
    });
  }

  detected.sort((a, b) => {
    if (Boolean(a.due_within_horizon) !== Boolean(b.due_within_horizon)) {
      return a.due_within_horizon ? -1 : 1;
    }
    const dCmp = String(a.next_expected_date).localeCompare(String(b.next_expected_date));
    return dCmp !== 0 ? dCmp : Number(b.confidence) - Number(a.confidence);
  });

  const estMonthlyBurn = roundMoney(
    detected.reduce((sum, item) => sum + Number(item.monthly_equivalent_burn || 0), 0)
  );
  const upcomingTotal = roundMoney(
    detected
      .filter((item) => Boolean(item.due_within_horizon))
      .reduce((sum, item) => sum + Number(item.typical_amount || 0), 0)
  );
  const untrackedCount = detected.filter((item) => !item.is_already_tracked).length;

  return {
    reference_date: refStr,
    horizon_days: horizonDays,
    subscriptions_detected: detected.length,
    untracked_count: untrackedCount,
    estimated_monthly_recurring_burn: estMonthlyBurn,
    upcoming_horizon_total: upcomingTotal,
    items: detected,
  };
}

// ---------------------------------------------------------------------------
// 8. Quantitative F&O Engine (TS Embedded Fallback matching Python FnoQuantEngine)
// ---------------------------------------------------------------------------
export interface FnoQuantInputs {
  option?: {
    spot: number;
    strike: number;
    time_to_expiry_years: number;
    risk_free_rate?: number;
    volatility: number;
    option_type: OptionType;
    dividend_yield?: number;
  };
  iv_solve?: {
    market_price: number;
    spot: number;
    strike: number;
    time_to_expiry_years: number;
    risk_free_rate?: number;
    option_type: OptionType;
    dividend_yield?: number;
  };
  legs?: StrategyLegInput[];
  spot?: number;
  risk_free_rate?: number;
  dividend_yield?: number;
  default_iv?: number;
  default_expiry_days?: number;
  option_chain?: OptionChainQuote[];
  valuation_date?: string;
  positions?: FnoPortfolioPositionInput[];
  executions?: FnoExecutionRecordInput[];
  cost_method?: FnoCostBasisMethod;
  reconcile?: {
    position_id?: string | null;
    position_side?: TradeSide;
    instrument_type?: InstrumentType;
    executions: FnoExecutionRecordInput[];
    cost_method?: FnoCostBasisMethod;
    auto_compute_charges?: boolean;
  };
  include_icai_audit?: boolean;
  trades?: IcaiTradeInput[];
  charges?: {
    instrument_type: InstrumentType;
    side: TradeSide;
    quantity: number;
    price: number;
  };
}

export interface FnoQuantData {
  option_greeks?: {
    theoretical_price: number;
    delta: number;
    gamma: number;
    theta_per_day: number;
    vega_per_1pct: number;
    rho: number;
    intrinsic_value: number;
    time_value: number;
    moneyness: string;
  };
  implied_volatility?: {
    iv: number | null;
    converged: boolean;
    iterations: number;
    reason: string;
  };
  strategy_analysis?: Record<string, unknown>;
  portfolio_valuation?: Record<string, unknown>;
  execution_reconciliation?: Record<string, unknown>;
  icai_turnover_audit?: Record<string, unknown>;
  zerodha_charges?: Record<string, string>;
}

function formatZerodhaChargesNumbersSnake(ch: ZerodhaChargesBreakdown) {
  return {
    brokerage: ch.brokerage,
    stt: ch.stt,
    exchange_charges: ch.exchangeCharges,
    sebi_charges: ch.sebiCharges,
    stamp_duty: ch.stampDuty,
    gst: ch.gst,
    total_charges: ch.totalCharges,
    turnover: ch.turnover,
  };
}

/**
 * Executes F&O BSM Greeks, IV solver, multi-leg strategy payoff/stress matrix,
 * Zerodha charges, and ICAI Sec 44AB turnover audit with EmbeddedEngineResult parity.
 */
export function executeFnoQuantTS(inputs: FnoQuantInputs): EmbeddedEngineResult<FnoQuantData> {
  const data: FnoQuantData = {};

  if (inputs.option) {
    const opt = inputs.option;
    const g = calculateOptionGreeks(
      opt.spot,
      opt.strike,
      opt.time_to_expiry_years,
      opt.risk_free_rate ?? 0.065,
      opt.volatility,
      opt.option_type,
      opt.dividend_yield ?? 0
    );
    data.option_greeks = {
      theoretical_price: g.theoreticalPrice,
      delta: g.delta,
      gamma: g.gamma,
      theta_per_day: g.thetaPerDay,
      vega_per_1pct: g.vegaPer1Pct,
      rho: g.rho,
      intrinsic_value: g.intrinsicValue,
      time_value: g.timeValue,
      moneyness: g.moneyness,
    };
  }

  if (inputs.iv_solve) {
    const ivs = inputs.iv_solve;
    data.implied_volatility = solveImpliedVolatility(
      ivs.market_price,
      ivs.spot,
      ivs.strike,
      ivs.time_to_expiry_years,
      ivs.risk_free_rate ?? 0.065,
      ivs.option_type,
      ivs.dividend_yield ?? 0
    );
  }

  if (inputs.legs) {
    if (inputs.spot === undefined || inputs.spot === null) {
      throw new Error("spot is required when analyzing F&O strategy legs");
    }
    const sa = analyzeFnoStrategy(inputs.legs, Number(inputs.spot), {
      riskFreeRate: inputs.risk_free_rate,
      dividendYield: inputs.dividend_yield,
      defaultIv: inputs.default_iv,
      defaultExpiryDays: inputs.default_expiry_days,
      optionChain: inputs.option_chain,
      valuationDate: inputs.valuation_date,
    });
    data.strategy_analysis = {
      strategy_name: sa.strategyName,
      spot: sa.spot,
      net_entry_cashflow: sa.netEntryCashflow.toFixed(2),
      cashflow_type: sa.cashflowType,
      total_charges: sa.totalCharges.toFixed(2),
      leg_charges: sa.legCharges.map(formatZerodhaChargesNumbersSnake),
      breakevens: sa.breakevens,
      max_profit: sa.maxProfit,
      max_loss: sa.maxLoss,
      risk_reward_ratio: sa.riskRewardRatio,
      payoff_curve: sa.payoffCurve.map((pt) => ({
        spot: pt.spot,
        payoff: pt.payoff,
        net_payoff: pt.netPayoff,
      })),
      portfolio_greeks: {
        available: sa.portfolioGreeks.available,
        status: sa.portfolioGreeks.status,
        methodology: sa.portfolioGreeks.methodology,
        missing_reasons: sa.portfolioGreeks.missingReasons,
        missing_legs: sa.portfolioGreeks.missingLegs.map((ml) => ({
          index: ml.index,
          ...(ml.symbol ? { symbol: ml.symbol } : {}),
          missing_fields: ml.missingFields,
        })),
        net_delta: sa.portfolioGreeks.netDelta,
        net_gamma: sa.portfolioGreeks.netGamma,
        net_theta_per_day: sa.portfolioGreeks.netThetaPerDay,
        net_vega_per_1pct: sa.portfolioGreeks.netVegaPer1Pct,
        net_rho: sa.portfolioGreeks.netRho,
      },
      broker_greeks: {
        available: sa.brokerGreeks.available,
        status: sa.brokerGreeks.status,
        methodology: sa.brokerGreeks.methodology,
        covered_legs_count: sa.brokerGreeks.coveredLegsCount,
        missing_legs_count: sa.brokerGreeks.missingLegsCount,
        sources: sa.brokerGreeks.sources,
        net_delta: sa.brokerGreeks.netDelta,
        net_gamma: sa.brokerGreeks.netGamma,
        net_theta_per_day: sa.brokerGreeks.netThetaPerDay,
        net_vega_per_1pct: sa.brokerGreeks.netVegaPer1Pct,
        net_rho: sa.brokerGreeks.netRho,
      },
      stress_matrix: {
        available: sa.stressMatrix.available,
        status: sa.stressMatrix.status,
        missing_reasons: sa.stressMatrix.missingReasons,
        spot_shocks_pct: sa.stressMatrix.spotShocksPct,
        iv_shocks_pct: sa.stressMatrix.ivShocksPct,
        rows: sa.stressMatrix.rows.map((r) => ({
          spot_shock_pct: r.spotShockPct,
          shocked_spot: r.shockedSpot,
          scenarios: r.scenarios.map((sc) => ({
            spot_shock_pct: sc.spotShockPct,
            iv_shock_pct: sc.ivShockPct,
            shocked_spot: sc.shockedSpot,
            pnl: sc.pnl,
            net_pnl: sc.netPnl,
            available: sc.available,
          })),
        })),
      },
    };
  }

  if (inputs.positions) {
    const pv = evaluateFnoPortfolio({
      positions: inputs.positions,
      executions: inputs.executions,
      trades: inputs.executions ? undefined : (inputs.trades as unknown as FnoExecutionRecordInput[] | undefined),
      optionChain: inputs.option_chain,
      valuationDate: inputs.valuation_date,
      riskFreeRate: inputs.risk_free_rate,
      dividendYield: inputs.dividend_yield,
      costMethod: inputs.cost_method,
    });
    data.portfolio_valuation = {
      positions: pv.positions.map((p) => ({
        position_id: p.positionId,
        symbol: p.symbol,
        instrument_type: p.instrumentType,
        side: p.side,
        status: p.status,
        open_quantity: p.openQuantity,
        closed_quantity: p.closedQuantity,
        avg_entry_price: p.avgEntryPrice,
        live_ltp: p.liveLtp,
        mtm_status: p.mtmStatus,
        unrealized_pnl: p.unrealizedPnl !== null ? p.unrealizedPnl.toFixed(2) : null,
        realized_pnl: p.realizedPnl.toFixed(2),
        realized_pnl_source: p.realizedPnlSource,
        capital_deployed: p.capitalDeployed !== null ? p.capitalDeployed.toFixed(2) : null,
        margin_source: p.marginSource,
        margin_verified: p.marginVerified,
        pnl_percent: p.pnlPercent,
        theoretical_greeks: {
          status: p.theoreticalGreeks.status,
          methodology: p.theoreticalGreeks.methodology,
          missing_fields: p.theoreticalGreeks.missingFields,
          spot_used: p.theoreticalGreeks.spotUsed,
          iv_used: p.theoreticalGreeks.ivUsed,
          iv_source: p.theoreticalGreeks.ivSource,
          time_to_expiry_years: p.theoreticalGreeks.timeToExpiryYears,
          theoretical_price: p.theoreticalGreeks.theoreticalPrice,
          delta: p.theoreticalGreeks.delta,
          unit_delta: p.theoreticalGreeks.unitDelta,
          gamma: p.theoreticalGreeks.gamma,
          theta_per_day: p.theoreticalGreeks.thetaPerDay,
          vega_per_1pct: p.theoreticalGreeks.vegaPer1Pct,
          rho: p.theoreticalGreeks.rho,
          moneyness: p.theoreticalGreeks.moneyness,
        },
        broker_greeks: {
          status: p.brokerGreeks.status,
          source: p.brokerGreeks.source,
          delta: p.brokerGreeks.delta,
          gamma: p.brokerGreeks.gamma,
          theta_per_day: p.brokerGreeks.thetaPerDay,
          vega_per_1pct: p.brokerGreeks.vegaPer1Pct,
          rho: p.brokerGreeks.rho,
          iv: p.brokerGreeks.iv,
        },
      })),
      summary: {
        open_count: pv.summary.openCount,
        closed_count: pv.summary.closedCount,
        total_open_lots: pv.summary.totalOpenLots,
        total_unrealized_pnl:
          pv.summary.totalUnrealizedPnL !== null ? pv.summary.totalUnrealizedPnL.toFixed(2) : null,
        known_unrealized_pnl: pv.summary.knownUnrealizedPnL.toFixed(2),
        priced_open_positions_count: pv.summary.pricedOpenPositionsCount,
        unpriced_open_positions_count: pv.summary.unpricedOpenPositionsCount,
        unrealized_pnl_status: pv.summary.unrealizedPnlStatus,
        total_realized_pnl: pv.summary.totalRealizedPnL.toFixed(2),
        net_total_pnl: pv.summary.netTotalPnL !== null ? pv.summary.netTotalPnL.toFixed(2) : null,
        total_capital_deployed:
          pv.summary.totalCapitalDeployed !== null ? pv.summary.totalCapitalDeployed.toFixed(2) : null,
        verified_capital_deployed: pv.summary.verifiedCapitalDeployed.toFixed(2),
        unverified_margin_positions_count: pv.summary.unverifiedMarginPositionsCount,
        margin_status: pv.summary.marginStatus,
        long_option_premium_deployed: pv.summary.longOptionPremiumDeployed.toFixed(2),
        broker_margin_total:
          pv.summary.brokerMarginTotal !== null ? pv.summary.brokerMarginTotal.toFixed(2) : null,
        user_supplied_margin_total:
          pv.summary.userSuppliedMarginTotal !== null ? pv.summary.userSuppliedMarginTotal.toFixed(2) : null,
        theoretical_bsm_greeks: {
          available: pv.summary.theoreticalBsmGreeks.available,
          status: pv.summary.theoreticalBsmGreeks.status,
          methodology: pv.summary.theoreticalBsmGreeks.methodology,
          missing_reasons: pv.summary.theoreticalBsmGreeks.missingReasons,
          missing_legs: pv.summary.theoreticalBsmGreeks.missingLegs.map((ml) => ({
            index: ml.index,
            ...(ml.symbol ? { symbol: ml.symbol } : {}),
            missing_fields: ml.missingFields,
          })),
          net_delta: pv.summary.theoreticalBsmGreeks.netDelta,
          net_gamma: pv.summary.theoreticalBsmGreeks.netGamma,
          net_theta_per_day: pv.summary.theoreticalBsmGreeks.netThetaPerDay,
          net_vega_per_1pct: pv.summary.theoreticalBsmGreeks.netVegaPer1Pct,
          net_rho: pv.summary.theoreticalBsmGreeks.netRho,
        },
        broker_reported_greeks: {
          available: pv.summary.brokerReportedGreeks.available,
          status: pv.summary.brokerReportedGreeks.status,
          methodology: pv.summary.brokerReportedGreeks.methodology,
          covered_legs_count: pv.summary.brokerReportedGreeks.coveredLegsCount,
          missing_legs_count: pv.summary.brokerReportedGreeks.missingLegsCount,
          sources: pv.summary.brokerReportedGreeks.sources,
          net_delta: pv.summary.brokerReportedGreeks.netDelta,
          net_gamma: pv.summary.brokerReportedGreeks.netGamma,
          net_theta_per_day: pv.summary.brokerReportedGreeks.netThetaPerDay,
          net_vega_per_1pct: pv.summary.brokerReportedGreeks.netVegaPer1Pct,
          net_rho: pv.summary.brokerReportedGreeks.netRho,
        },
        win_rate: pv.summary.winRate,
        winning_trades: pv.summary.winningTrades,
        losing_trades: pv.summary.losingTrades,
      },
      reconciliation: {
        cost_method: pv.reconciliation.costMethod,
        duplicate_executions_skipped: pv.reconciliation.duplicateExecutionsSkipped,
        duplicate_execution_ids: pv.reconciliation.duplicateExecutionIds,
        over_exit_position_ids: pv.reconciliation.overExitPositionIds,
        unlinked_executions_realized_pnl: pv.reconciliation.unlinkedExecutionsRealizedPnl.toFixed(2),
      },
    };
  } else if (inputs.reconcile) {
    const rec = inputs.reconcile;
    const recon = reconcilePositionExecutions({
      executions: rec.executions,
      positionId: rec.position_id,
      positionSide: rec.position_side,
      instrumentType: rec.instrument_type,
      costMethod: rec.cost_method,
      autoComputeCharges: rec.auto_compute_charges,
    });
    data.execution_reconciliation = {
      position_id: recon.positionId,
      cost_method: recon.costMethod,
      open_quantity: recon.openQuantity,
      closed_quantity: recon.closedQuantity,
      avg_entry_price: recon.avgEntryPrice,
      remaining_unallocated_entry_charges: recon.remainingUnallocatedEntryCharges.toFixed(2),
      gross_realized_pnl: recon.grossRealizedPnl.toFixed(2),
      net_realized_pnl: recon.netRealizedPnl.toFixed(2),
      total_charges: recon.totalCharges.toFixed(2),
      status: recon.status,
      execution_count: recon.executionCount,
      duplicate_execution_count: recon.duplicateExecutionCount,
      duplicate_execution_ids: recon.duplicateExecutionIds,
      over_exit_detected: recon.overExitDetected,
      over_exit_quantity: recon.overExitQuantity,
      reconciliation_status: recon.reconciliationStatus,
    };
  }

  if (inputs.trades && (!inputs.positions || inputs.include_icai_audit !== false)) {
    const ia = calculateIcaiFnoTurnover(inputs.trades);
    data.icai_turnover_audit = {
      total_turnover: ia.totalTurnover.toFixed(2),
      futures_turnover: ia.futuresTurnover.toFixed(2),
      options_turnover: ia.optionsTurnover.toFixed(2),
      gross_pnl: ia.grossPnl.toFixed(2),
      total_charges: ia.totalCharges.toFixed(2),
      net_pnl: ia.netPnl.toFixed(2),
      sec_44ab_threshold: ia.sec44abThreshold.toFixed(2),
      tax_audit_required: ia.taxAuditRequired,
      advisory_warning: ia.advisoryWarning,
      audit_status: ia.auditStatus,
      audit_message: ia.auditMessage,
      trade_count: ia.tradeCount,
      trade_breakdowns: ia.tradeBreakdowns.map((b) => ({
        index: b.index,
        instrument_type: b.instrumentType,
        side: b.side,
        gross_pnl: b.grossPnl.toFixed(2),
        charges: b.charges.toFixed(2),
        net_pnl: b.netPnl.toFixed(2),
        sell_turnover: b.sellTurnover.toFixed(2),
        icai_turnover: b.icaiTurnover.toFixed(2),
      })),
    };
  }

  if (inputs.charges) {
    const ch = inputs.charges as Record<string, unknown>;
    const res = resolveContractOrEstimatedFnoCharges({
      instrumentType: ch.instrument_type as InstrumentType,
      side: ch.side as TradeSide,
      quantity: Number(ch.quantity),
      price: Number(ch.price),
      tradeDate: typeof ch.trade_date === "string" ? ch.trade_date : typeof ch.executed_at === "string" ? ch.executed_at : null,
      isExercise: Boolean(ch.is_exercise),
      contractCharges: ch as {
        brokerage?: number | null;
        stt?: number | null;
        exchange_charges?: number | null;
        sebi_charges?: number | null;
        stamp_duty?: number | null;
        gst?: number | null;
        total_charges?: number | null;
        charges?: number | null;
      },
    });
    data.zerodha_charges = {
      brokerage: res.brokerage.toFixed(2),
      stt: res.stt.toFixed(2),
      exchange_charges: res.exchangeCharges.toFixed(2),
      sebi_charges: res.sebiCharges.toFixed(2),
      stamp_duty: res.stampDuty.toFixed(2),
      gst: res.gst.toFixed(2),
      total_charges: res.totalCharges.toFixed(2),
      turnover: res.turnover.toFixed(2),
      charge_source: res.chargeSource ?? "ESTIMATED_STATUTORY_FALLBACK",
      ...(res.sttScheduleVersion ? { stt_schedule_version: res.sttScheduleVersion } : {}),
      ...(res.sttEffectiveDate ? { stt_effective_date: res.sttEffectiveDate } : {}),
    };
  }

  if (Object.keys(data).length === 0) {
    throw new Error(
      "No recognized F&O calculation section provided (expected one of: option, iv_solve, legs, positions, reconcile, trades, charges)"
    );
  }

  return {
    success: true,
    data,
    _engine: "ts_embedded_engine",
    calculated_at: new Date().toISOString(),
  };
}
