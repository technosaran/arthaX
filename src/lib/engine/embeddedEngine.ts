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
  simulateWhatIfScenarioTS,
} from "./wealthForecastEngine";
import {
  executeCashRunwayTS,
  executeAnomalyDetectionTS,
  type CashRunwayInputs,
} from "./forecastAnomalyEngine";
export { executeCashRunwayTS, executeAnomalyDetectionTS, type CashRunwayInputs };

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

export function executeScenarioSimulateTS(inputs: Record<string, unknown>) {
  return {
    success: true,
    data: simulateWhatIfScenarioTS(inputs),
    _engine: "ts_embedded_engine",
    calculated_at: new Date().toISOString(),
  };
}
