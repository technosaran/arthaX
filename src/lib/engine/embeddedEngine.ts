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
  calculateProgressiveSlabTax,
  calculateSurchargeWithMarginalRelief,
  resolveTaxYearPreset,
} from "@/utils/taxRules";
import { resolveUsdInrFxTS } from "./fxPolicy";
import { executeHealthScoreTS, type HealthScoreInput } from "./healthScoreEngine";
import {
  forecastCashflow306090TS,
  forecastWealthScenariosTS,
  simulateWhatIfScenarioTS,
} from "./wealthForecastEngine";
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
import {
  executeCashRunwayTS,
  executeAnomalyDetectionTS,
  medianNumTS,
  type CashRunwayInputs,
} from "./forecastAnomalyEngine";
export { executeCashRunwayTS, executeAnomalyDetectionTS, type CashRunwayInputs };
export { executePortfolioMetricsTS } from "./portfolioEngine";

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
    purity?: string;
    purity_percentage?: number;
    weight_grams?: number;
    quantity?: number;
    current_rate_per_gram?: number;
    fine_rate_per_gram?: number;
    spot_rate_per_gram?: number;
    rate_is_24k?: boolean;
    apply_purity_adjustment?: boolean;
    total_buy_price?: number;
  }>;
  crypto?: Array<{
    total_value_usd?: number;
    total_quantity?: number;
    current_price_usd?: number;
    avg_buy_price_usd?: number;
  }>;
  real_estate?: Array<{ current_valuation?: number; outstanding_loan?: number; linked_loan_account_id?: string | null }>;
  retirement_accounts?: Array<{ current_balance?: number }>;
  fixed_deposits?: Array<{ principal_amount?: number; linked_account_id?: string | null; status?: string }>;
  vehicles?: Array<{ current_estimated_value?: number }>;
  loans?: Array<{ outstanding_principal?: number; linked_account_id?: string | null; status?: string }>;
  usd_inr_rate?: number | string | null;
  usd_inr_rate_source?: string | null;
  usd_inr_rate_timestamp?: string | null;
  currency?: string;
  include_crypto_in_net_worth?: boolean;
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
      (classStr !== "asset" && (/credit|loan|borrow/.test(typeStr) || nameStr.includes("credit")));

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
  let unavailableStocks = 0;
  let stocksValuation = 0;
  for (const s of stocks) {
    const q = Number(s.quantity || 0);
    if (q <= 0) continue;
    const cur = Number(s.current_price || 0);
    const avg = Number(s.avg_buy_price || 0);
    if (cur <= 0) {
      unpricedStocks += 1;
      if (avg <= 0) unavailableStocks += 1;
    }
    const p = cur > 0 ? cur : avg;
    stocksValuation = addMoney(stocksValuation, mulMoney(q, p));
  }

  // Mutual Funds Valuation (never silently substitute invested_amount for market value)
  let unpricedMf = 0;
  let unavailableMf = 0;
  let mfValuation = 0;
  for (const m of mutualFunds) {
    const u = Number(m.units || 0);
    if (u <= 0) continue;
    const curNav = Number(m.current_nav || 0);
    const avgNav = Number(m.avg_nav || 0);
    if (curNav <= 0) {
      unpricedMf += 1;
      if (avgNav <= 0) unavailableMf += 1;
    }
    const nav = curNav > 0 ? curNav : avgNav;
    const val = mulMoney(u, nav);
    mfValuation = addMoney(mfValuation, val);
  }

  // Bonds Valuation (matches Python NetWorthEngine quantity=1 default & no invested_amount market substitution)
  let unpricedBonds = 0;
  let unavailableBonds = 0;
  let bondsValuation = 0;
  for (const b of bonds) {
    const q = Number(b.quantity !== undefined && b.quantity !== null ? b.quantity : 1);
    if (q <= 0) continue;
    const curPrice = Number(b.current_price || 0);
    const face = Number(b.face_value !== undefined && b.face_value !== null ? b.face_value : 1000);
    const buyPrice =
      b.avg_buy_price !== undefined && b.avg_buy_price !== null ? Number(b.avg_buy_price) : face;
    if (curPrice <= 0) {
      unpricedBonds += 1;
      if (buyPrice <= 0) unavailableBonds += 1;
    }
    const p = curPrice > 0 ? curPrice : buyPrice;
    const val = mulMoney(q, p);
    bondsValuation = addMoney(bondsValuation, val);
  }

  let unpricedBullion = 0;
  let unavailableBullion = 0;
  let bullionValuation = 0;
  let goldTotalWeightGrams = 0;
  let goldPureWeightGrams = 0;
  let silverTotalWeightGrams = 0;
  let silverPureWeightGrams = 0;
  for (const bul of bullion) {
    const metal = String(bul.metal || "GOLD").toUpperCase();
    const w = parseCleanNumber(bul.weight_grams || 0);
    const qty = parseCleanNumber(bul.quantity ?? 1);
    if (w <= 0 || qty <= 0) continue;
    const rawPct = Number(bul.purity_percentage || 0);
    const purityPct = rawPct > 0 ? Math.min(100, Math.max(0.1, rawPct)) : 99.9;
    let rate = parseCleanNumber(bul.current_rate_per_gram || 0);
    const fineRate = parseCleanNumber(bul.fine_rate_per_gram ?? bul.spot_rate_per_gram ?? 0);
    if (rate <= 0 && fineRate > 0) {
      rate = roundMoney((fineRate * purityPct) / 99.9);
    } else if (rate > 0 && (bul.rate_is_24k === true || bul.apply_purity_adjustment === true)) {
      rate = roundMoney((rate * purityPct) / 99.9);
    }
    const buyTotal = parseCleanNumber(bul.total_buy_price || 0);
    if (rate <= 0) {
      unpricedBullion += 1;
      if (buyTotal <= 0) unavailableBullion += 1;
    }
    const totalWeight = qty === 1 ? w : Number((w * qty).toPrecision(12));
    const pureWeight = Number((totalWeight * (purityPct / 100)).toFixed(3));
    if (metal === "GOLD") {
      goldTotalWeightGrams = Number((goldTotalWeightGrams + totalWeight).toFixed(3));
      goldPureWeightGrams = Number((goldPureWeightGrams + pureWeight).toFixed(3));
    } else {
      silverTotalWeightGrams = Number((silverTotalWeightGrams + totalWeight).toFixed(3));
      silverPureWeightGrams = Number((silverPureWeightGrams + pureWeight).toFixed(3));
    }
    const val = mulMoney(rate, totalWeight);
    bullionValuation = addMoney(bullionValuation, val > 0 ? val : buyTotal);
  }

  // Optional Wealth Vault sleeves (deduplicated against linked accounts)
  const accountIdsSet = new Set(accounts.map((a) => String(a.id || "")).filter(Boolean));
  let realEstateVal = 0;
  for (const p of inputs.real_estate || []) {
    realEstateVal = addMoney(realEstateVal, Math.max(0, roundMoney(p.current_valuation || 0)));
    if (!(p.linked_loan_account_id && accountIdsSet.has(String(p.linked_loan_account_id)))) {
      const ol = Math.max(0, roundMoney(p.outstanding_loan || 0));
      if (ol > 0) {
        loanLiabilities = addMoney(loanLiabilities, ol);
        totalLiabilities = addMoney(totalLiabilities, ol);
      }
    }
  }
  let retirementVal = 0;
  for (const r of inputs.retirement_accounts || []) {
    retirementVal = addMoney(retirementVal, Math.max(0, roundMoney(r.current_balance || 0)));
  }
  let vaultFdVal = 0;
  for (const fd of inputs.fixed_deposits || []) {
    if (String(fd.status || "ACTIVE").toUpperCase() !== "ACTIVE") continue;
    if (fd.linked_account_id && accountIdsSet.has(String(fd.linked_account_id))) continue;
    vaultFdVal = addMoney(vaultFdVal, Math.max(0, roundMoney(fd.principal_amount || 0)));
  }
  let vehiclesVal = 0;
  for (const v of inputs.vehicles || []) {
    vehiclesVal = addMoney(vehiclesVal, Math.max(0, roundMoney(v.current_estimated_value || 0)));
  }
  for (const ln of inputs.loans || []) {
    if (String(ln.status || "ACTIVE").toUpperCase() !== "ACTIVE") continue;
    if (ln.linked_account_id && accountIdsSet.has(String(ln.linked_account_id))) continue;
    const op = Math.max(0, roundMoney(ln.outstanding_principal || 0));
    if (op > 0) {
      loanLiabilities = addMoney(loanLiabilities, op);
      totalLiabilities = addMoney(totalLiabilities, op);
    }
  }
  const wealthVaultAssets = sumMoney([realEstateVal, retirementVal, vaultFdVal, vehiclesVal]);

  let unpricedCrypto = 0;
  let unavailableCrypto = 0;
  let cryptoUsd = 0;
  for (const c of crypto) {
    const hasExplicitQty = c.total_quantity !== undefined && c.total_quantity !== null;
    const qty = hasExplicitQty ? Number(c.total_quantity) : 0;
    if (hasExplicitQty && qty <= 0) continue;
    let valUsd = Number(c.total_value_usd || 0);
    if (valUsd <= 0 && qty > 0) {
      let unitUsd = Number(c.current_price_usd || 0);
      if (unitUsd <= 0) {
        unitUsd = Number(c.avg_buy_price_usd || 0);
        unpricedCrypto += 1;
        if (unitUsd <= 0) unavailableCrypto += 1;
      }
      valUsd = mulMoney(qty, unitUsd);
    } else if (valUsd < 0) {
      continue;
    }
    cryptoUsd = addMoney(cryptoUsd, valUsd);
  }
  const cryptoInr = usdInrRate !== null ? mulMoney(cryptoUsd, usdInrRate) : 0;

  const includeCryptoInNetWorth = inputs.include_crypto_in_net_worth !== false;
  const currencyPolicy = includeCryptoInNetWorth
    ? "INR_CRYPTO_CONSOLIDATED"
    : "STRICT_INR_USD_SEPARATED";

  const totalInvestmentsInrOnly = sumMoney([
    stocksValuation,
    mfValuation,
    bondsValuation,
    bullionValuation,
  ]);
  const totalAssetsInrOnly = addMoney(addMoney(liquidCash, totalInvestmentsInrOnly), wealthVaultAssets);
  const netWorthInrOnly = subMoney(totalAssetsInrOnly, totalLiabilities);

  const totalInvestmentsConsolidated = addMoney(totalInvestmentsInrOnly, cryptoInr);
  const totalAssetsConsolidated = addMoney(addMoney(liquidCash, totalInvestmentsConsolidated), wealthVaultAssets);
  const netWorthConsolidatedInr = subMoney(totalAssetsConsolidated, totalLiabilities);

  const totalInvestments = includeCryptoInNetWorth
    ? totalInvestmentsConsolidated
    : totalInvestmentsInrOnly;
  const totalAssets = includeCryptoInNetWorth
    ? totalAssetsConsolidated
    : totalAssetsInrOnly;
  const netWorth = subMoney(totalAssets, totalLiabilities);
  const totalUnpriced = unpricedStocks + unpricedMf + unpricedBonds + unpricedBullion + unpricedCrypto;
  const totalUnavailable = unavailableStocks + unavailableMf + unavailableBonds + unavailableBullion + unavailableCrypto;
  const costFallbackCount = totalUnpriced - totalUnavailable;
  const hasFxFallback = crypto.length > 0 && (!fx.available || fx.isStale);
  const pricingFidelity = totalUnpriced > 0 || hasFxFallback ? "PARTIAL_FALLBACK" : "FULL_MARKET";
  const valuationWarnings: string[] = [];
  if (costFallbackCount > 0) {
    valuationWarnings.push(`${costFallbackCount} holding(s) lack live market quotes and fell back to cost basis.`);
  }
  if (totalUnavailable > 0) {
    valuationWarnings.push(
      `${totalUnavailable} holding(s) have no market price or unit cost basis (valuation UNAVAILABLE; excluded from market value).`
    );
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
    (includeCryptoInNetWorth && crypto.length > 0 && !fx.available) || totalUnavailable > 0
      ? "MISSING_INPUT"
      : totalUnpriced > 0 || (includeCryptoInNetWorth && hasFxFallback)
        ? "STALE_MARKET_DATA"
        : "VALID";

  return {
    currency,
    currency_policy: currencyPolicy,
    calculation_status: nwCalcStatus,
    metric_statuses: {
      liquidity_ratio: totalAssets > 0 ? "VALID" : "ZERO_DENOMINATOR",
      debt_to_asset_ratio: totalAssets > 0 ? "VALID" : "ZERO_DENOMINATOR",
      leverage_multiplier: netWorth > 0 ? "VALID" : "ZERO_DENOMINATOR",
      holdings_valuation:
        totalUnavailable > 0
          ? "MISSING_INPUT"
          : totalUnpriced > 0
            ? "STALE_MARKET_DATA"
            : "VALID",
      fx_conversion:
        crypto.length === 0 || (fx.available && !fx.isStale)
          ? "VALID"
          : fx.available
            ? "STALE_MARKET_DATA"
            : "MISSING_INPUT",
    },
    net_worth: netWorth.toFixed(2),
    net_worth_inr_only: netWorthInrOnly.toFixed(2),
    net_worth_consolidated_inr: netWorthConsolidatedInr.toFixed(2),
    total_assets: totalAssets.toFixed(2),
    total_assets_inr_only: totalAssetsInrOnly.toFixed(2),
    total_liabilities: totalLiabilities.toFixed(2),
    total_liquid_accounts: liquidCash.toFixed(2),
    total_investments: totalInvestments.toFixed(2),
    total_investments_inr_only: totalInvestmentsInrOnly.toFixed(2),
    assets_breakdown: {
      liquid_cash: liquidCash.toFixed(2),
      stocks: stocksValuation.toFixed(2),
      mutual_funds: mfValuation.toFixed(2),
      bonds: bondsValuation.toFixed(2),
      bullion: bullionValuation.toFixed(2),
      crypto_inr: cryptoInr.toFixed(2),
      crypto_usd: cryptoUsd.toFixed(2),
      real_estate: realEstateVal.toFixed(2),
      retirement: retirementVal.toFixed(2),
      vehicles: vehiclesVal.toFixed(2),
    },
    bullion_purity_summary: {
      gold_total_weight_grams: goldTotalWeightGrams.toFixed(3),
      gold_pure_weight_grams: goldPureWeightGrams.toFixed(3),
      silver_total_weight_grams: silverTotalWeightGrams.toFixed(3),
      silver_pure_weight_grams: silverPureWeightGrams.toFixed(3),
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
      crypto: includeCryptoInNetWorth && totalAssets > 0 ? percentMoney(cryptoInr, totalAssets) : 0,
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
      unavailable_holdings_count: totalUnavailable,
      unavailable_details: {
        stocks: unavailableStocks,
        mutual_funds: unavailableMf,
        bonds: unavailableBonds,
        bullion: unavailableBullion,
        crypto: unavailableCrypto,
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

  const newSurchargeRes = calculateSurchargeWithMarginalRelief({
    taxableIncome: newTaxable,
    baseTax: newTaxAfterRebate,
    slabs: newRules.slabs,
    isNewRegime: true,
    assessmentYear: preset.assessmentYear,
    customOverride: inputs.custom_rules,
  });
  const newCess = newSurchargeRes.cess;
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
  const oldCombinedFor87a = oldTaxable + specialRateIncome;
  if (oldCombinedFor87a <= oldRules.rebate87aMaxIncome) {
    oldRebate87a = Math.min(oldBaseTax, oldRules.rebate87aMaxAmount);
    oldTaxAfterRebate = Math.max(0, roundMoney(oldBaseTax - oldRebate87a));
  } else if (oldRules.marginalRelief87a) {
    const excessOverThreshold = oldCombinedFor87a - oldRules.rebate87aMaxIncome;
    oldTaxAfterRebate = Math.min(oldBaseTax, roundMoney(excessOverThreshold));
  }

  const oldSurchargeRes = calculateSurchargeWithMarginalRelief({
    taxableIncome: oldTaxable,
    baseTax: oldTaxAfterRebate,
    slabs: oldRules.slabs,
    isNewRegime: false,
    assessmentYear: preset.assessmentYear,
    customOverride: inputs.custom_rules,
  });
  const oldCess = oldSurchargeRes.cess;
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
      surchargeMarginalRelief: newSurchargeRes.surchargeMarginalRelief,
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
      surchargeMarginalRelief: oldSurchargeRes.surchargeMarginalRelief,
      cess: oldCess,
      totalTax: oldTotalTax,
      effectiveRatePercent: gross > 0 ? percentMoney(oldTotalTax, gross) : 0,
    },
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

export function executeHealthScoreFallbackTS(inputs: HealthScoreInput) {
  return {
    success: true,
    data: executeHealthScoreTS(inputs),
    _engine: "ts_embedded_engine",
    calculated_at: new Date().toISOString(),
  };
}

export function executeCashflow306090TS(inputs: Record<string, unknown>) {
  return {
    success: true,
    data: forecastCashflow306090TS(inputs),
    _engine: "ts_embedded_engine",
    calculated_at: new Date().toISOString(),
  };
}

export function executeWealthForecastTS(inputs: Record<string, unknown>) {
  return {
    success: true,
    data: forecastWealthScenariosTS(inputs),
    _engine: "ts_embedded_engine",
    calculated_at: new Date().toISOString(),
  };
}

export function executeScenarioSimulateTS(inputs: Record<string, unknown>) {
  return {
    success: true,
    data: simulateWhatIfScenarioTS(inputs),
    _engine: "ts_embedded_engine",
    calculated_at: new Date().toISOString(),
  };
}
