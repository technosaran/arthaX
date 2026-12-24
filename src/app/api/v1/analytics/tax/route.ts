import { NextResponse } from "next/server";
import { z } from "zod";
import { buildXlsxWorkbook, type XlsxSheetSpec } from "@/utils/xlsxExport";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { apiError } from "@/utils/apiResponse";
import { getLocalDateString } from "@/utils/monthUtils";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { fetchAllPagedRows } from "@/lib/backend/queryParams";
import { roundMoney, addMoney, subMoney, mulMoney, sumMoney } from "@/utils/money";
import { isTransferOrExcludedIncome } from "@/utils/expenseFilter";
import { coalesceInFlight } from "@/utils/coalesce";
import { getTenantVersionedCache, setTenantVersionedCache } from "@/utils/tenantCache";

export const maxDuration = 60;
import {
  computeBullionHoldingValuation,
  fetchBatchStockQuotes,
  fetchLiveBullionRates,
  resolveStockUnitPrice,
} from "@/lib/backend/marketValuation";
import {
  calculateFdMaturityTS,
  compoundingPeriodsPerYear,
} from "@/lib/engine/fixedIncomeEngine";
import {
  assessMutualFundProvenance,
  CanonicalMfCategory,
  isValidCalendarIsoDate,
  MfProvenanceAssessment,
} from "@/utils/mfMetadataVerifier";
import {
  AutoTaxUpdateRecord,
  checkAndAutoUpdateTaxRules,
  getCachedAutoTaxRecord,
} from "@/utils/taxAutoUpdater";
import {
  TaxRuleOverride,
  TaxRuleOverrideSchema,
  TaxRuleOverridesMapSchema,
  TaxRuleSet,
  getCurrentIndianAssessmentYear,
  getFiscalYearDateRange,
  normalizeAssessmentYear,
  resolveTaxYearPreset,
} from "@/utils/taxRules";

export interface TaxHarvestingOpportunity {
  id: string;
  symbol: string;
  assetClass: "equity" | "mutual_fund" | "debt_fund" | "bullion" | "crypto";
  buyDate: string;
  investedAmount: number;
  currentValue: number;
  unrealizedLoss: number;
  holdingPeriodMonths: number;
  gainType: "LTCG" | "STCG" | "VDA_LOSS_UNOFFSETTABLE" | "REVIEW_REQUIRED";
  potentialTaxSavings: number;
  effectiveTaxRate: number;
  recommendation: string;
  holdingPeriodVerified?: boolean;
  metadataStatus?: "VERIFIED" | "USER_DECLARED" | "STALE" | "UNVERIFIED";
  classificationSource?: string;
  sourceReference?: string;
  classificationDate?: string;
  applicableRule?: string;
  requiresReview?: boolean;
  reason?: string;
}

export interface TaxAnalysisPayload {
  assessmentYear: string;
  financialYear: string;
  fiscalYearStart: string;
  fiscalYearEnd: string;
  taxSlabRate: number;
  taxRulesVersion: string;
  statuteReference: string;
  isCustomized: boolean;
  rulesUsed: TaxRuleSet;
  disclaimer: string;
  realized: {
    equityLtcgGain: number;
    equityLtcgTaxable: number;
    equityLtcgTax: number;
    equityStcgGain: number;
    equityStcgTax: number;
    debtGain: number;
    debtTax: number;
    nonEquityLtcgGain?: number;
    nonEquityLtcgTax?: number;
    bullionLtcgGain: number;
    bullionLtcgTax: number;
    bullionStcgGain: number;
    bullionStcgTax: number;
    bondsLtcgGain: number;
    bondsLtcgTax: number;
    bondsStcgGain: number;
    bondsStcgTax: number;
    cryptoGain: number;
    cryptoLosses: number;
    cryptoTax: number;
    fnoIncome: number;
    fnoTax: number;
    totalRealizedGains: number;
    totalEstimatedTax: number;
    healthEducationCess?: number;
    totalEstimatedTaxWithCess?: number;
  };
  harvestingOpportunities: TaxHarvestingOpportunity[];
  potentialUnverifiedOpportunities?: TaxHarvestingOpportunity[];
  reviewRequiredOpportunities?: TaxHarvestingOpportunity[];
  reviewRequiredRealizedTrades?: Array<{ symbol: string; assetClass: string; gain: number; reason: string }>;
  unmatchedSellLots?: Array<{
    assetClass: string;
    symbol: string;
    unmatchedQty: number;
    salePrice: number;
    saleDate: string;
    reason: string;
  }>;
  costBasisStatus?: "COMPLETE" | "INCOMPLETE_COST_BASIS";
  totalHarvestableLoss: number;
  totalPotentialTaxSavings: number;
  autoUpdateStatus?: Pick<
    AutoTaxUpdateRecord,
    | "source"
    | "checkedAt"
    | "updated"
    | "approvalStatus"
    | "requiresApproval"
    | "autoActivated"
    | "rulesVersion"
    | "statuteReference"
    | "citations"
    | "authoritativeCitations"
    | "proposedOverride"
  >;
  regimeComparison?: Record<string, unknown>;
  dividendAndInterestSummary?: {
    dividendIncomeFy: number;
    interestAndCouponIncomeFy: number;
    fdEstimatedAnnualInterest: number;
    totalOtherSourcesTaxableIncome: number;
    estimatedSlabTaxOnOtherSources: number;
  };
  suggestedDeductions?: {
    epfPpf80c: number;
    insurance80c: number;
    health80d: number;
    nps80ccd1b: number;
    homeLoan24bEstimate: number;
  };
  openTaxLots?: Array<{
    assetClass: "STOCK" | "MUTUAL_FUND";
    symbolOrName: string;
    buyDate: string;
    quantity: number;
    buyPrice: number;
    daysHeld: number;
    ltcgThresholdDays: number;
    daysUntilLtcg: number;
    classification: "LONG_TERM" | "SHORT_TERM";
  }>;
  calculationExplanation?: {
    formulaVersion: string;
    statuteReference: string;
    roundingMethodology: "ROUND_HALF_UP_PAISE";
    calculatedAt: string;
    dataCompletenessStatus: "COMPLETE" | "INCOMPLETE_COST_BASIS" | "REVIEW_REQUIRED";
    reconciliationStatus: "VERIFIED" | "REVIEW_REQUIRED";
    sourceTransactionCounts: Record<string, number>;
    inputsSummary: {
      assessmentYear: string;
      financialYear: string;
      taxSlabRate: number;
      isCustomized: boolean;
    };
  };
  advice: string[];
}

interface FifoLot {
  quantity: number;
  price: number;
  timestampMs: number;
  dateStr: string;
}

const MS_PER_DAY = 1000 * 60 * 60 * 24;
const SEC_50AA_EFFECTIVE_DATE = "2023-04-01";
const FINANCE_ACT_2024_EFFECTIVE_DATE = "2024-07-23";
const SEC_50AA_AMENDMENT_EFFECTIVE_DATE = "2025-04-01";

function parseStrictIsoDateOnly(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const str = String(raw).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(str)) {
    const candidate = str.slice(0, 10);
    return isValidCalendarIsoDate(candidate) ? candidate : null;
  }
  const ms = Date.parse(str);
  if (Number.isNaN(ms)) return null;
  const iso = new Date(ms).toISOString().split("T")[0];
  return isValidCalendarIsoDate(iso) ? iso : null;
}

function classifyMfOutcome(params: {
  category: Exclude<CanonicalMfCategory, "UNKNOWN_MF">;
  equityAllocationPct?: number;
  acquisitionDate?: string | null;
  saleDate: string;
  holdingDays?: number;
  rules: TaxRuleSet;
  slabRate: number;
}): {
  status: "EQUITY_LTCG" | "EQUITY_STCG" | "NON_EQUITY_LTCG_12_5" | "NON_EQUITY_LTCG_INDEXED_20" | "SLAB_RATE" | "REVIEW_REQUIRED";
  isLtcg: boolean;
  taxRate: number;
  applicableRule: string;
} {
  const { category, equityAllocationPct, acquisitionDate, saleDate, holdingDays, rules, slabRate } = params;
  if (!isValidCalendarIsoDate(saleDate)) {
    return { status: "REVIEW_REQUIRED", isLtcg: false, taxRate: 0, applicableRule: "INVALID_SALE_DATE_REVIEW_REQUIRED" };
  }

  const isPostFa24 = saleDate >= FINANCE_ACT_2024_EFFECTIVE_DATE;
  const isPost50aaAmend = saleDate >= SEC_50AA_AMENDMENT_EFFECTIVE_DATE;
  const acqRaw = acquisitionDate ? String(acquisitionDate).trim() : "";
  const acqIso = acqRaw ? parseStrictIsoDateOnly(acqRaw) : null;
  if (acqRaw && !acqIso) {
    return { status: "REVIEW_REQUIRED", isLtcg: false, taxRate: 0, applicableRule: "INVALID_ACQUISITION_DATE_REVIEW_REQUIRED" };
  }

  let days = holdingDays;
  if (acqIso) {
    if (acqIso > saleDate) {
      return { status: "REVIEW_REQUIRED", isLtcg: false, taxRate: 0, applicableRule: "CHRONOLOGICAL_DATE_INVERSION_REVIEW_REQUIRED" };
    }
    const diff = Date.parse(`${saleDate}T00:00:00Z`) - Date.parse(`${acqIso}T00:00:00Z`);
    const dateDerivedDays = Math.floor(diff / MS_PER_DAY);
    if (days !== undefined && Math.abs(days - dateDerivedDays) > 1) {
      return { status: "REVIEW_REQUIRED", isLtcg: false, taxRate: 0, applicableRule: "HOLDING_PERIOD_CONFLICT_REVIEW_REQUIRED" };
    }
    days = dateDerivedDays;
  } else if (days !== undefined && (!Number.isFinite(days) || days < 0)) {
    return { status: "REVIEW_REQUIRED", isLtcg: false, taxRate: 0, applicableRule: "INVALID_HOLDING_DAYS_REVIEW_REQUIRED" };
  }

  if (
    category === "EQUITY_MF" ||
    (category === "HYBRID_MF" && typeof equityAllocationPct === "number" && equityAllocationPct >= 65)
  ) {
    if (days === undefined) {
      return { status: "REVIEW_REQUIRED", isLtcg: false, taxRate: 0, applicableRule: "ITA_SEC_111A_112A_HOLDING_REQUIRED" };
    }
    const lt = days >= rules.equity.ltcgThresholdDays;
    return {
      status: lt ? "EQUITY_LTCG" : "EQUITY_STCG",
      isLtcg: lt,
      taxRate: lt ? rules.equity.ltcgRate : rules.equity.stcgRate,
      applicableRule: lt ? "ITA_SEC_112A_EQUITY_MF" : "ITA_SEC_111A_EQUITY_MF",
    };
  }

  if (category === "GOLD_ETF" || category === "SILVER_ETF") {
    const metalTag = category === "SILVER_ETF" ? "SILVER_ETF" : "GOLD_ETF";
    if (!isPost50aaAmend) {
      if (!acqIso) return { status: "REVIEW_REQUIRED", isLtcg: false, taxRate: 0, applicableRule: "ITA_SEC_50AA_ACQUISITION_DATE_REQUIRED" };
      if (acqIso >= SEC_50AA_EFFECTIVE_DATE) {
        return { status: "SLAB_RATE", isLtcg: false, taxRate: slabRate, applicableRule: `ITA_SEC_50AA_${metalTag}_PRE_2025_SLAB_RATE` };
      }
    }
    const threshold = isPostFa24 ? 365 : 1095;
    if (days === undefined) return { status: "REVIEW_REQUIRED", isLtcg: false, taxRate: 0, applicableRule: `ITA_${metalTag}_HOLDING_REQUIRED` };
    const lt = days >= threshold;
    return {
      status: lt ? (isPostFa24 ? "NON_EQUITY_LTCG_12_5" : "NON_EQUITY_LTCG_INDEXED_20") : "SLAB_RATE",
      isLtcg: lt,
      taxRate: lt ? (isPostFa24 ? 0.125 : 0.2) : slabRate,
      applicableRule: lt ? (isPostFa24 ? `ITA_FA2_2024_LISTED_${metalTag}_12M` : `ITA_PRE_FA2_${metalTag}_36M`) : "ITA_STCG_SLAB_RATE",
    };
  }

  if (category === "COMMODITY_ETF") {
    if (!isPost50aaAmend) {
      if (!acqIso) return { status: "REVIEW_REQUIRED", isLtcg: false, taxRate: 0, applicableRule: "ITA_SEC_50AA_ACQUISITION_DATE_REQUIRED" };
      if (acqIso >= SEC_50AA_EFFECTIVE_DATE) {
        return { status: "SLAB_RATE", isLtcg: false, taxRate: slabRate, applicableRule: "ITA_SEC_50AA_COMMODITY_ETF_PRE_2025_SLAB_RATE" };
      }
    }
    const threshold = isPostFa24 ? 730 : 1095;
    if (days === undefined) return { status: "REVIEW_REQUIRED", isLtcg: false, taxRate: 0, applicableRule: "ITA_COMMODITY_ETF_HOLDING_REQUIRED" };
    const lt = days >= threshold;
    return {
      status: lt ? (isPostFa24 ? "NON_EQUITY_LTCG_12_5" : "NON_EQUITY_LTCG_INDEXED_20") : "SLAB_RATE",
      isLtcg: lt,
      taxRate: lt ? (isPostFa24 ? 0.125 : 0.2) : slabRate,
      applicableRule: lt ? (isPostFa24 ? "ITA_FA2_2024_COMMODITY_ETF_24M_12_5PCT" : "ITA_PRE_FA2_COMMODITY_ETF_36M") : "ITA_STCG_SLAB_RATE",
    };
  }

  if (category === "HYBRID_MF" && typeof equityAllocationPct === "number" && equityAllocationPct >= 35 && equityAllocationPct < 65) {
    const threshold = isPostFa24 ? 730 : 1095;
    if (days === undefined) return { status: "REVIEW_REQUIRED", isLtcg: false, taxRate: 0, applicableRule: "ITA_HYBRID_24M_HOLDING_REQUIRED" };
    const lt = days >= threshold;
    return {
      status: lt ? (isPostFa24 ? "NON_EQUITY_LTCG_12_5" : "NON_EQUITY_LTCG_INDEXED_20") : "SLAB_RATE",
      isLtcg: lt,
      taxRate: lt ? (isPostFa24 ? 0.125 : 0.2) : slabRate,
      applicableRule: lt ? (isPostFa24 ? "ITA_FA2_2024_BALANCED_HYBRID_24M" : "ITA_PRE_FA2_BALANCED_HYBRID_36M") : "ITA_STCG_SLAB_RATE",
    };
  }

  if (!acqIso) {
    return { status: "REVIEW_REQUIRED", isLtcg: false, taxRate: 0, applicableRule: "ITA_SEC_50AA_ACQUISITION_DATE_REQUIRED" };
  }
  if (acqIso >= SEC_50AA_EFFECTIVE_DATE) {
    if (category === "INTL_MF" && isPost50aaAmend) {
      if (days === undefined) return { status: "REVIEW_REQUIRED", isLtcg: false, taxRate: 0, applicableRule: "ITA_INTL_MF_24M_HOLDING_REQUIRED" };
      const lt = days >= 730;
      return {
        status: lt ? "NON_EQUITY_LTCG_12_5" : "SLAB_RATE",
        isLtcg: lt,
        taxRate: lt ? 0.125 : slabRate,
        applicableRule: lt ? "ITA_FA2_2024_INTL_MF_POST_2025_24M_12_5PCT" : "ITA_STCG_SLAB_RATE",
      };
    }
    return { status: "SLAB_RATE", isLtcg: false, taxRate: slabRate, applicableRule: "ITA_SEC_50AA_SPECIFIED_MF_SLAB_RATE" };
  }

  const grandfatheredThreshold = isPostFa24 ? 730 : 1095;
  if (days === undefined) return { status: "REVIEW_REQUIRED", isLtcg: false, taxRate: 0, applicableRule: "ITA_PRE_50AA_HOLDING_REQUIRED" };
  const lt = days >= grandfatheredThreshold;
  return {
    status: lt ? (isPostFa24 ? "NON_EQUITY_LTCG_12_5" : "NON_EQUITY_LTCG_INDEXED_20") : "SLAB_RATE",
    isLtcg: lt,
    taxRate: lt ? (isPostFa24 ? 0.125 : 0.2) : slabRate,
    applicableRule: lt ? (isPostFa24 ? "ITA_PRE_50AA_FA2_24M_12_5PCT" : "ITA_PRE_50AA_36M_INDEXED_20PCT") : "ITA_STCG_SLAB_RATE",
  };
}

const PostTaxAnalysisSchema = z.object({
  assessmentYear: z.string().optional(),
  taxSlabRate: z.number().min(0).max(0.45).optional(),
  customRulesOverride: TaxRuleOverrideSchema.optional().nullable(),
});

function buildDisclaimer(rulesVersion: string, statuteReference: string): string {
  return (
    `Estimated Indian capital gains tax analysis based on ${rulesVersion} (${statuteReference}). ` +
    "Calculations are simulated for personal portfolio planning and tax-loss harvesting only. " +
    "They do not constitute certified tax filings under the Income Tax Department. " +
    "Please consult a certified Chartered Accountant or tax advisor before filing ITR."
  );
}

async function loadSavedRuleOverrideForYear(
  userId: string,
  assessmentYear: string
): Promise<TaxRuleOverride | null> {
  try {
    const { data, error } = await supabaseAdmin
      .from("user_settings")
      .select("tax_rule_overrides")
      .eq("id", userId)
      .maybeSingle();

    if (error || !data) return null;
    const parsed = TaxRuleOverridesMapSchema.safeParse(
      (data as Record<string, unknown>).tax_rule_overrides
    );
    return parsed.success ? parsed.data[assessmentYear] || null : null;
  } catch {
    return null;
  }
}

interface FifoProcessorConfig<T> {
  rows: T[] | null;
  fyStart: string;
  fyEnd: string;
  qtyPrecision?: number;
  epsilon?: number;
  getKey: (row: T) => string;
  getSide: (row: T) => "BUY" | "BONUS" | "SPLIT" | "SELL" | "SKIP";
  getQty: (row: T) => number;
  getPrice: (row: T) => number;
  getCharges?: (row: T) => number;
  getSplitRatio?: (row: T) => number;
  getRawDate: (row: T) => string | null | undefined;
  requirePositivePrice?: boolean;
  onRealized: (key: string, gain: number, holdingDays: number, buyDateStr?: string, sellDateStr?: string) => void;
  onUnmatchedSell?: (key: string, unmatchedQty: number, salePrice: number, saleDateStr: string) => void;
  onMissingDate?: (key: string, side: "BUY" | "SELL", qty: number) => void;
  openLotsOut?: Map<string, FifoLot[]>;
}

/**
 * Shared FIFO inventory matcher that builds cost basis from all prior BUY lots,
 * records realized gains strictly for disposals settling within [fyStart, fyEnd],
 * rejects rows lacking valid calendar dates without fabricating today's date,
 * reports unmatched sell inventory explicitly, and returns the earliest open BUY lot date per key.
 */
function processFifoRealized<T>(cfg: FifoProcessorConfig<T>): Map<string, string> {
  const openBuyDateByKey = new Map<string, string>();
  if (!cfg.rows?.length) return openBuyDateByKey;
  const inventory = new Map<string, FifoLot[]>();
  const qtyPrecision = cfg.qtyPrecision ?? 6;
  const epsilon = cfg.epsilon ?? 0.000001;
  const requirePrice = cfg.requirePositivePrice ?? true;

  const validRows: Array<{
    idx: number;
    key: string;
    side: "BUY" | "BONUS" | "SPLIT" | "SELL";
    qty: number;
    price: number;
    charges: number;
    splitRatio: number;
    txDateStr: string;
  }> = [];

  for (let idx = 0; idx < cfg.rows.length; idx++) {
    const row = cfg.rows[idx];
    const key = cfg.getKey(row);
    const side = cfg.getSide(row);
    const qty = cfg.getQty(row);
    const price = cfg.getPrice(row);
    const charges = Math.max(0, Number(cfg.getCharges ? cfg.getCharges(row) : 0) || 0);
    const splitRatio = cfg.getSplitRatio ? cfg.getSplitRatio(row) : 1;
    if (!key || side === "SKIP") continue;
    if (side === "SPLIT") {
      if (!Number.isFinite(splitRatio) || splitRatio <= 0) continue;
    } else if (side === "BONUS") {
      if (!Number.isFinite(qty) || qty <= 0) continue;
    } else {
      if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(price) || (requirePrice && price <= 0)) {
        continue;
      }
    }

    const txDateStr = parseStrictIsoDateOnly(cfg.getRawDate(row));
    if (!txDateStr) {
      cfg.onMissingDate?.(key, side === "SELL" ? "SELL" : "BUY", qty);
      continue;
    }
    if (txDateStr > cfg.fyEnd) continue;
    validRows.push({ idx, key, side, qty, price: side === "BONUS" ? 0 : price, charges, splitRatio, txDateStr });
  }

  const sideOrder: Record<"BUY" | "BONUS" | "SPLIT" | "SELL", number> = {
    BUY: 0,
    BONUS: 1,
    SPLIT: 2,
    SELL: 3,
  };

  validRows.sort((a, b) => {
    if (a.txDateStr !== b.txDateStr) return a.txDateStr < b.txDateStr ? -1 : 1;
    if (a.side !== b.side) return sideOrder[a.side] - sideOrder[b.side];
    return a.idx - b.idx;
  });

  const seenSplits = new Set<string>();
  for (const row of validRows) {
    const { key, side, qty, price, charges, splitRatio, txDateStr } = row;
    if (side === "BUY" || side === "BONUS") {
      const effectiveUnitCost = side === "BONUS" ? 0 : +(price + charges / qty).toFixed(6);
      const lots = inventory.get(key) || [];
      lots.push({ quantity: qty, price: effectiveUnitCost, timestampMs: Date.parse(`${txDateStr}T00:00:00Z`), dateStr: txDateStr });
      inventory.set(key, lots);
      continue;
    }
    if (side === "SPLIT") {
      const splitKey = `${key}|${txDateStr}|${splitRatio}`;
      if (seenSplits.has(splitKey)) continue;
      seenSplits.add(splitKey);
      const lots = inventory.get(key) || [];
      for (const lot of lots) {
        lot.quantity = +(lot.quantity * splitRatio).toFixed(qtyPrecision);
        lot.price = +(lot.price / splitRatio).toFixed(6);
      }
      continue;
    }

    const inSelectedFy = txDateStr >= cfg.fyStart;
    const sellMs = Date.parse(`${txDateStr}T00:00:00Z`);
    const effectiveSalePrice = Math.max(0, price - charges / qty);
    const lots = inventory.get(key) || [];
    let unfilled = qty;

    while (unfilled > epsilon && lots.length > 0) {
      const lot = lots[0];
      const matched = Math.min(unfilled, lot.quantity);
      if (inSelectedFy) {
        const gain = subMoney(mulMoney(matched, effectiveSalePrice), mulMoney(matched, lot.price));
        const holdingDays = Math.max(0, Math.floor((sellMs - lot.timestampMs) / MS_PER_DAY));
        cfg.onRealized(key, gain, holdingDays, lot.dateStr, txDateStr);
      }
      lot.quantity = Math.max(0, +(lot.quantity - matched).toFixed(qtyPrecision));
      unfilled = Math.max(0, +(unfilled - matched).toFixed(qtyPrecision));
      if (lot.quantity <= epsilon) lots.shift();
    }

    if (unfilled > epsilon && inSelectedFy) {
      cfg.onUnmatchedSell?.(key, unfilled, price, txDateStr);
    }
  }

  for (const [k, lots] of inventory.entries()) {
    if (lots.length > 0) {
      openBuyDateByKey.set(k, lots[0].dateStr);
      if (cfg.openLotsOut) {
        cfg.openLotsOut.set(k, lots);
      }
    }
  }
  return openBuyDateByKey;
}

interface HarvestingParams {
  id: string;
  symbol: string;
  assetClass: TaxHarvestingOpportunity["assetClass"];
  verifiedBuyDate?: string | null;
  invested: number;
  currentValue: number;
  isLtcg: (diffDays: number, buyDateStr: string) => boolean;
  taxRate: (isLtcg: boolean, buyDateStr: string) => number;
  recommendation: (loss: number, savings: number, gainType: "LTCG" | "STCG") => string;
  nowMs: number;
  fallbackIso: string;
  applicableRule?: string;
}

function buildHarvestingOpportunity(p: HarvestingParams): {
  confirmed?: TaxHarvestingOpportunity;
  unverified?: TaxHarvestingOpportunity;
} | null {
  if (!(p.currentValue < p.invested && p.invested > 0)) return null;
  const loss = subMoney(p.invested, p.currentValue);
  if (!p.verifiedBuyDate) {
    return {
      unverified: {
        id: p.id,
        symbol: p.symbol,
        assetClass: p.assetClass,
        buyDate: "",
        investedAmount: roundMoney(p.invested),
        currentValue: roundMoney(p.currentValue),
        unrealizedLoss: loss,
        holdingPeriodMonths: 0,
        gainType: "REVIEW_REQUIRED",
        potentialTaxSavings: 0,
        effectiveTaxRate: 0,
        holdingPeriodVerified: false,
        requiresReview: true,
        reason: "HOLDING_PERIOD_UNVERIFIED_POTENTIAL_ONLY",
        recommendation: `Potential unrealized loss of ₹${loss.toLocaleString("en-IN")} requires a verified purchase date before confirming tax-loss harvesting.`,
      },
    };
  }
  const buyDateStr = parseStrictIsoDateOnly(p.verifiedBuyDate);
  if (!buyDateStr || buyDateStr > p.fallbackIso) {
    return {
      unverified: {
        id: p.id,
        symbol: p.symbol,
        assetClass: p.assetClass,
        buyDate: "",
        investedAmount: roundMoney(p.invested),
        currentValue: roundMoney(p.currentValue),
        unrealizedLoss: loss,
        holdingPeriodMonths: 0,
        gainType: "REVIEW_REQUIRED",
        potentialTaxSavings: 0,
        effectiveTaxRate: 0,
        holdingPeriodVerified: false,
        requiresReview: true,
        reason: buyDateStr && buyDateStr > p.fallbackIso
          ? "CHRONOLOGICAL_DATE_INVERSION_REVIEW_REQUIRED"
          : "INVALID_PURCHASE_DATE_REVIEW_REQUIRED",
        recommendation: `Potential unrealized loss of ₹${loss.toLocaleString("en-IN")} requires a valid historical purchase date before confirming tax-loss harvesting.`,
      },
    };
  }
  const evalMs = Date.parse(`${p.fallbackIso}T00:00:00Z`);
  const diffDays = Math.max(0, Math.floor((evalMs - Date.parse(`${buyDateStr}T00:00:00Z`)) / MS_PER_DAY));
  const isLtcg = p.isLtcg(diffDays, buyDateStr);
  const gainType: "LTCG" | "STCG" = isLtcg ? "LTCG" : "STCG";
  const rate = p.taxRate(isLtcg, buyDateStr);
  const savings = roundMoney(mulMoney(loss, rate));

  return {
    confirmed: {
      id: p.id,
      symbol: p.symbol,
      assetClass: p.assetClass,
      buyDate: buyDateStr,
      investedAmount: roundMoney(p.invested),
      currentValue: roundMoney(p.currentValue),
      unrealizedLoss: loss,
      holdingPeriodMonths: Math.round((diffDays / 30.4) * 10) / 10,
      gainType,
      potentialTaxSavings: savings,
      effectiveTaxRate: Math.round(rate * 1000) / 10,
      holdingPeriodVerified: true,
      ...(p.applicableRule ? { applicableRule: p.applicableRule } : {}),
      recommendation: p.recommendation(loss, savings, gainType),
    },
  };
}

async function computeTaxAnalysis(
  userId: string,
  rawAssessmentYear?: string | null,
  rawSlabRate?: number,
  explicitOverride?: TaxRuleOverride | null
): Promise<TaxAnalysisPayload> {
  const assessmentYear = normalizeAssessmentYear(rawAssessmentYear || getCurrentIndianAssessmentYear());
  const slabRate = Math.min(Math.max(Number.isFinite(rawSlabRate) ? rawSlabRate! : 0.3, 0.0), 0.45);
  const { financialYear, start: fyStart, end: fyEnd } = getFiscalYearDateRange(assessmentYear);

  const safeOpt = async (
    fn: () => PromiseLike<{
      data?: unknown[] | null;
      error?: { code?: string | null; message: string } | null;
    } | undefined>
  ) => {
    try {
      const r = await fn();
      if (
        r?.error &&
        (r.error.code === "PAGINATION_LIMIT_EXCEEDED" ||
          r.error.code === "PAGINATION_CONCURRENCY_ERROR")
      ) {
        throw new Error(`Tax analysis pagination failed: ${r.error.message}`);
      }
      return Array.isArray(r?.data) ? (r.data as Array<Record<string, unknown>>) : [];
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("Tax analysis pagination failed:")) {
        throw err;
      }
      return [];
    }
  };

  const [
    savedOverride,
    initialAutoRecord,
    stocksRes,
    mfRes,
    bondsRes,
    bullionRes,
    stockTxRes,
    mfTxRes,
    bondTxRes,
    bullionTxRes,
    fnoTradesRes,
    cryptoTradesRes,
    fyInc,
    fyFds,
    retRows,
    insRows,
    loanRows,
  ] = await Promise.all([
    explicitOverride !== undefined ? Promise.resolve(null) : loadSavedRuleOverrideForYear(userId, assessmentYear),
    getCachedAutoTaxRecord(assessmentYear),
    fetchAllPagedRows<Record<string, unknown>>(() =>
      supabaseAdmin
        .from("stock_holdings")
        .select("id, symbol, exchange, quantity, avg_buy_price, created_at")
        .eq("user_id", userId)
        .order("id", { ascending: true })
    ),
    fetchAllPagedRows<Record<string, unknown>>(() =>
      supabaseAdmin
        .from("mutual_fund_holdings")
        .select("*")
        .eq("user_id", userId)
        .order("id", { ascending: true })
    ),
    fetchAllPagedRows<Record<string, unknown>>(() =>
      supabaseAdmin
        .from("bond_holdings")
        .select("id, name, isin, quantity, avg_buy_price, current_price, invested_amount, issue_date, created_at")
        .eq("user_id", userId)
        .order("id", { ascending: true })
    ),
    fetchAllPagedRows<Record<string, unknown>>(() =>
      supabaseAdmin
        .from("bullion_holdings")
        .select("id, metal, purity, purity_percentage, weight_grams, quantity, total_buy_price, purchase_date, created_at")
        .eq("user_id", userId)
        .order("id", { ascending: true })
    ),
    fetchAllPagedRows<{
      id?: string;
      symbol?: string | null;
      type?: string | null;
      quantity?: number | string | null;
      price?: number | string | null;
      split_ratio?: number | string | null;
      brokerage_charges?: number | string | null;
      transaction_date?: string | null;
      created_at?: string | null;
    }>(() =>
      supabaseAdmin
        .from("stock_transactions")
        .select("id, symbol, type, quantity, price, split_ratio, brokerage_charges, transaction_date, created_at")
        .eq("user_id", userId)
        .order("transaction_date", { ascending: true })
        .order("id", { ascending: true })
    ),
    fetchAllPagedRows<{
      id?: string;
      scheme_code?: string | null;
      scheme_name?: string | null;
      type?: string | null;
      units?: number | string | null;
      nav?: number | string | null;
      stamp_duty?: number | string | null;
      transaction_date?: string | null;
      created_at?: string | null;
    }>(() =>
      supabaseAdmin
        .from("mutual_fund_transactions")
        .select("id, scheme_code, scheme_name, type, units, nav, stamp_duty, transaction_date, created_at")
        .eq("user_id", userId)
        .order("transaction_date", { ascending: true })
        .order("id", { ascending: true })
    ),
    fetchAllPagedRows<{
      id?: string;
      isin?: string | null;
      type?: string | null;
      quantity?: number | string | null;
      price?: number | string | null;
      transaction_date?: string | null;
      created_at?: string | null;
    }>(() =>
      supabaseAdmin
        .from("bond_transactions")
        .select("id, isin, type, quantity, price, transaction_date, created_at")
        .eq("user_id", userId)
        .order("transaction_date", { ascending: true })
        .order("id", { ascending: true })
    ),
    fetchAllPagedRows<{
      id?: string;
      metal?: string | null;
      type?: string | null;
      weight_grams?: number | string | null;
      price_per_gram?: number | string | null;
      transaction_date?: string | null;
      created_at?: string | null;
    }>(() =>
      supabaseAdmin
        .from("bullion_transactions")
        .select("id, metal, type, weight_grams, price_per_gram, transaction_date, created_at")
        .eq("user_id", userId)
        .order("transaction_date", { ascending: true })
        .order("id", { ascending: true })
    ),
    fetchAllPagedRows<{
      id?: string;
      pnl?: number | string | null;
      trade_date?: string | null;
      created_at?: string | null;
    }>(() =>
      supabaseAdmin
        .from("fno_trades")
        .select("id, pnl, trade_date, created_at")
        .eq("user_id", userId)
        .order("trade_date", { ascending: true })
        .order("id", { ascending: true })
    ),
    fetchAllPagedRows<{
      id?: string;
      symbol?: string | null;
      is_buyer?: boolean | null;
      side?: string | null;
      qty?: number | string | null;
      price?: number | string | null;
      executed_at?: string | null;
      created_at?: string | null;
    }>(() =>
      supabaseAdmin
        .from("crypto_trades")
        .select("id, symbol, is_buyer, side, qty, price, executed_at, created_at")
        .eq("user_id", userId)
        .order("executed_at", { ascending: true })
        .order("id", { ascending: true })
    ),
    safeOpt(() =>
      fetchAllPagedRows<Record<string, unknown>>(() =>
        supabaseAdmin
          .from("income")
          .select("id, amount, category, title, received_date, transaction_type, transfer_id")
          .eq("user_id", userId)
          .gte("received_date", fyStart)
          .lte("received_date", fyEnd)
          .order("received_date", { ascending: true })
          .order("id", { ascending: true })
      )
    ),
    safeOpt(() =>
      fetchAllPagedRows<Record<string, unknown>>(() =>
        supabaseAdmin
          .from("fixed_deposits")
          .select("id, principal_amount, interest_rate_pct, compounding_frequency, payout_method, status")
          .eq("user_id", userId)
          .order("id", { ascending: true })
      )
    ),
    safeOpt(() =>
      fetchAllPagedRows<Record<string, unknown>>(() =>
        supabaseAdmin
          .from("retirement_accounts")
          .select("id, scheme_type, monthly_contribution")
          .eq("user_id", userId)
          .order("id", { ascending: true })
      )
    ),
    safeOpt(() =>
      fetchAllPagedRows<Record<string, unknown>>(() =>
        supabaseAdmin
          .from("insurance_policies")
          .select("id, policy_type, premium_amount, premium_frequency, is_active")
          .eq("user_id", userId)
          .order("id", { ascending: true })
      )
    ),
    safeOpt(() =>
      fetchAllPagedRows<Record<string, unknown>>(() =>
        supabaseAdmin
          .from("loans")
          .select("id, loan_type, outstanding_principal, annual_interest_rate, status")
          .eq("user_id", userId)
          .order("id", { ascending: true })
      )
    ),
  ]);

  const autoRecord = initialAutoRecord;
  if (
    !autoRecord &&
    explicitOverride === undefined &&
    process.env.NODE_ENV !== "test" &&
    (process.env.TAX_RULES_FEED_URL || process.env.GEMINI_API_KEY)
  ) {
    // Warm Redis in background instead of blocking user GET latency on external feed / Gemini calls
    void checkAndAutoUpdateTaxRules({ assessmentYear }).catch(() => {});
  }

  // Unapproved AI/feed proposals must never silently alter live tax calculations.
  // Only explicit per-request overrides or user/admin-approved persisted overrides apply.
  const override = explicitOverride !== undefined ? explicitOverride : savedOverride ?? null;
  const preset = resolveTaxYearPreset(assessmentYear, override);
  const rules = preset.rules;

  const queryErr =
    stocksRes.error ||
    mfRes.error ||
    bondsRes.error ||
    bullionRes.error ||
    stockTxRes.error ||
    mfTxRes.error ||
    bondTxRes.error ||
    bullionTxRes.error ||
    fnoTradesRes.error ||
    cryptoTradesRes.error;
  if (queryErr) {
    throw new Error(`Tax analysis database query failed: ${queryErr.message}`);
  }

  const nowMs = Date.now();
  const fallbackIso = getLocalDateString(new Date(nowMs), "Asia/Kolkata");

  const mfProvenanceByCode = new Map<string, MfProvenanceAssessment>();
  for (const fund of (mfRes.data || []) as Array<Record<string, unknown>>) {
    const prov = assessMutualFundProvenance(fund, fallbackIso);
    const code = String(fund.scheme_code || "").trim().toUpperCase();
    if (code) mfProvenanceByCode.set(code, prov);
  }

  let equityLtcgGain = 0;
  let equityStcgGain = 0;
  let debtGain = 0;
  let nonEquityLtcg12_5Gain = 0;
  let nonEquityLtcgIndexedGain = 0;
  let bullionLtcgGain = 0;
  let bullionStcgGain = 0;
  let bondsLtcgGain = 0;
  let bondsStcgGain = 0;
  let cryptoGain = 0;
  let cryptoLosses = 0;
  let fnoIncome = 0;
  const reviewRequiredRealizedTrades: Array<{ symbol: string; assetClass: string; gain: number; reason: string }> = [];
  const unmatchedSellLots: Array<{
    assetClass: string;
    symbol: string;
    unmatchedQty: number;
    salePrice: number;
    saleDate: string;
    reason: string;
  }> = [];

  const recordUnmatched = (assetClass: string, symbol: string, unmatchedQty: number, salePrice: number, saleDate: string) => {
    unmatchedSellLots.push({
      assetClass,
      symbol,
      unmatchedQty,
      salePrice,
      saleDate,
      reason: "UNMATCHED_SELL_INSUFFICIENT_FIFO_INVENTORY",
    });
    reviewRequiredRealizedTrades.push({
      symbol,
      assetClass,
      gain: 0,
      reason: "UNMATCHED_SELL_INSUFFICIENT_FIFO_INVENTORY",
    });
  };

  const recordMissingDate = (assetClass: string, symbol: string) => {
    reviewRequiredRealizedTrades.push({
      symbol,
      assetClass,
      gain: 0,
      reason: "MISSING_OR_INVALID_TRANSACTION_DATE_REVIEW_REQUIRED",
    });
  };

  const stockQueues = new Map<string, FifoLot[]>();
  const mfQueues = new Map<string, FifoLot[]>();

  const openStockBuyDate = processFifoRealized({
    rows: stockTxRes.data,
    fyStart,
    fyEnd,
    openLotsOut: stockQueues,
    getKey: (tx) => (tx.symbol || "").trim().toUpperCase(),
    getSide: (tx) => {
      const t = (tx.type || "").toUpperCase();
      if (t === "BUY" || t === "RIGHTS" || t === "ALLOTMENT" || t === "MERGER_IN" || t === "DRIP" || t === "DIVIDEND_REINVEST") return "BUY";
      if (t === "BONUS") return "BONUS";
      if (t === "SPLIT") return "SPLIT";
      if (t === "SELL" || t === "MERGER_OUT" || t === "BUYBACK") return "SELL";
      return "SKIP";
    },
    getQty: (tx) => Number(tx.quantity || 0),
    getPrice: (tx) => Number(tx.price || 0),
    getCharges: (tx) => Number((tx as Record<string, unknown>).brokerage_charges ?? (tx as Record<string, unknown>).charges ?? 0),
    getSplitRatio: (tx) => Number(tx.split_ratio || 1),
    getRawDate: (tx) => tx.transaction_date || tx.created_at,
    onRealized: (_sym, gain, days) => {
      if (days >= rules.equity.ltcgThresholdDays) equityLtcgGain = addMoney(equityLtcgGain, gain);
      else equityStcgGain = addMoney(equityStcgGain, gain);
    },
    onUnmatchedSell: (sym, qty, price, dt) => recordUnmatched("equity", sym, qty, price, dt),
    onMissingDate: (sym) => recordMissingDate("equity", sym),
  });

  const openMfBuyDate = processFifoRealized({
    rows: mfTxRes.data,
    fyStart,
    fyEnd,
    openLotsOut: mfQueues,
    getKey: (tx) => (tx.scheme_code || tx.scheme_name || "").trim().toUpperCase(),
    getSide: (tx) => {
      const t = (tx.type || "").toUpperCase();
      if (t === "BUY" || t === "SIP" || t === "PURCHASE" || t === "SWITCH_IN" || t === "ALLOTMENT" || t === "MERGER_IN" || t === "DRIP" || t === "DIVIDEND_REINVEST") return "BUY";
      if (t === "BONUS") return "BONUS";
      if (t === "SPLIT") return "SPLIT";
      if (t === "SELL" || t === "REDEEM" || t === "SWP" || t === "SWITCH_OUT" || t === "MERGER_OUT") return "SELL";
      return "SKIP";
    },
    getQty: (tx) => Number(tx.units || 0),
    getPrice: (tx) => Number(tx.nav || 0),
    getCharges: (tx) => Number((tx as Record<string, unknown>).stamp_duty ?? (tx as Record<string, unknown>).charges ?? 0),
    getSplitRatio: (tx) => Number((tx as Record<string, unknown>).split_ratio || 1),
    getRawDate: (tx) => tx.transaction_date || tx.created_at,
    onRealized: (code, gain, days, buyDateStr, sellDateStr) => {
      const prov = mfProvenanceByCode.get(code);
      if (!prov || prov.metadataStatus !== "VERIFIED" || prov.mappedCategory === "UNKNOWN_MF" || prov.reason) {
        reviewRequiredRealizedTrades.push({
          symbol: code,
          assetClass: "UNKNOWN_MF",
          gain,
          reason: prov?.reason || "UNVERIFIED_SOURCE_METADATA_REVIEW_REQUIRED",
        });
        return;
      }
      const outcome = classifyMfOutcome({
        category: prov.mappedCategory,
        equityAllocationPct: prov.equityAllocationPct,
        acquisitionDate: buyDateStr,
        saleDate: sellDateStr || fallbackIso,
        holdingDays: days,
        rules,
        slabRate,
      });
      if (outcome.status === "REVIEW_REQUIRED") {
        reviewRequiredRealizedTrades.push({
          symbol: code,
          assetClass: prov.mappedCategory,
          gain,
          reason: outcome.applicableRule,
        });
      } else if (outcome.status === "EQUITY_LTCG") {
        equityLtcgGain = addMoney(equityLtcgGain, gain);
      } else if (outcome.status === "EQUITY_STCG") {
        equityStcgGain = addMoney(equityStcgGain, gain);
      } else if (outcome.status === "NON_EQUITY_LTCG_12_5") {
        nonEquityLtcg12_5Gain = addMoney(nonEquityLtcg12_5Gain, gain);
      } else if (outcome.status === "NON_EQUITY_LTCG_INDEXED_20") {
        nonEquityLtcgIndexedGain = addMoney(nonEquityLtcgIndexedGain, gain);
      } else {
        debtGain = addMoney(debtGain, gain);
      }
    },
    onUnmatchedSell: (code, qty, price, dt) => recordUnmatched("mutual_fund", code, qty, price, dt),
    onMissingDate: (code) => recordMissingDate("mutual_fund", code),
  });

  const openBullionBuyDate = processFifoRealized({
    rows: bullionTxRes.data,
    fyStart,
    fyEnd,
    getKey: (tx) => (tx.metal || "GOLD").trim().toUpperCase(),
    getSide: (tx) => {
      const t = (tx.type || "").toUpperCase();
      return t === "BUY" ? "BUY" : t === "SELL" ? "SELL" : "SKIP";
    },
    getQty: (tx) => Number(tx.weight_grams || 0),
    getPrice: (tx) => Number(tx.price_per_gram || 0),
    getRawDate: (tx) => tx.transaction_date || tx.created_at,
    onRealized: (_metal, gain, days) => {
      if (days >= rules.bullion.ltcgThresholdDays) bullionLtcgGain = addMoney(bullionLtcgGain, gain);
      else bullionStcgGain = addMoney(bullionStcgGain, gain);
    },
    onUnmatchedSell: (metal, qty, price, dt) => recordUnmatched("bullion", metal, qty, price, dt),
    onMissingDate: (metal) => recordMissingDate("bullion", metal),
  });

  const openBondBuyDate = processFifoRealized({
    rows: bondTxRes.data,
    fyStart,
    fyEnd,
    requirePositivePrice: false,
    getKey: (tx) => (tx.isin || "").trim().toUpperCase(),
    getSide: (tx) => {
      const t = (tx.type || "").toUpperCase();
      if (t === "BUY") return "BUY";
      if (t === "SELL" || t === "MATURITY_REDEMPTION") return "SELL";
      return "SKIP";
    },
    getQty: (tx) => Number(tx.quantity || 0),
    getPrice: (tx) => Number(tx.price || 0),
    getRawDate: (tx) => tx.transaction_date || tx.created_at,
    onRealized: (_isin, gain, days) => {
      if (days >= rules.bondsListed.ltcgThresholdDays) bondsLtcgGain = addMoney(bondsLtcgGain, gain);
      else bondsStcgGain = addMoney(bondsStcgGain, gain);
    },
    onUnmatchedSell: (isin, qty, price, dt) => recordUnmatched("bonds", isin, qty, price, dt),
    onMissingDate: (isin) => recordMissingDate("bonds", isin),
  });

  const harvestingOpportunities: TaxHarvestingOpportunity[] = [];
  const potentialUnverifiedOpportunities: TaxHarvestingOpportunity[] = [];
  const reviewRequiredOpportunities: TaxHarvestingOpportunity[] = [];
  let totalHarvestableLoss = 0;
  let totalPotentialTaxSavings = 0;

  const pushResult = (res: { confirmed?: TaxHarvestingOpportunity; unverified?: TaxHarvestingOpportunity } | null) => {
    if (!res) return;
    if (res.confirmed) {
      harvestingOpportunities.push(res.confirmed);
      totalHarvestableLoss = addMoney(totalHarvestableLoss, res.confirmed.unrealizedLoss);
      totalPotentialTaxSavings = addMoney(totalPotentialTaxSavings, res.confirmed.potentialTaxSavings);
    }
    if (res.unverified) {
      potentialUnverifiedOpportunities.push(res.unverified);
      reviewRequiredOpportunities.push(res.unverified);
    }
  };

  const stockHoldingsList = (stocksRes.data || []) as Array<Record<string, unknown>>;
  const bullionHoldingsList = (bullionRes.data || []) as Array<Record<string, unknown>>;

  const [taxStockQuotesRes, taxBullionRatesRes] = await Promise.all([
    stockHoldingsList.length > 0
      ? fetchBatchStockQuotes(
          stockHoldingsList.map((s) => ({
            symbol: String(s.symbol || ""),
            exchange: (s.exchange as string | undefined) || "NSE",
          }))
        )
      : Promise.resolve({ quotes: {}, cachedCount: 0, fetchedCount: 0, anyFallback: false }),
    bullionHoldingsList.length > 0
      ? fetchLiveBullionRates({ allowEmergencyFallback: false })
      : Promise.resolve({ rates: null, cached: false, source: "unavailable" as const, isFallback: true }),
  ]);

  for (const s of stockHoldingsList) {
    const qty = Number(s.quantity || 0);
    const sym = String(s.symbol || "").trim().toUpperCase();
    const verifiedBuy =
      ((s as Record<string, unknown>).purchase_date as string | undefined) || openStockBuyDate.get(sym) || null;
    const priceInfo = resolveStockUnitPrice(
      {
        symbol: String(s.symbol || ""),
        exchange: (s.exchange as string | undefined) || "NSE",
        current_price: (s as Record<string, unknown>).current_price as number | undefined,
        avg_buy_price: s.avg_buy_price as number | undefined,
      },
      taxStockQuotesRes.quotes
    );
    pushResult(
      buildHarvestingOpportunity({
        id: String(s.id),
        symbol: String(s.symbol),
        assetClass: "equity",
        verifiedBuyDate: verifiedBuy,
        invested: mulMoney(qty, Number(s.avg_buy_price || 0)),
        currentValue: mulMoney(qty, priceInfo.unitPrice),
        isLtcg: (d) => d >= rules.equity.ltcgThresholdDays,
        taxRate: (ltcg) => (ltcg ? rules.equity.ltcgRate : rules.equity.stcgRate),
        recommendation: (loss, savings, gt) =>
          `Harvest ₹${loss.toLocaleString("en-IN")} in ${gt} loss by booking before March 31st to save up to ₹${savings.toLocaleString("en-IN")} in tax.`,
        nowMs,
        fallbackIso,
      })
    );
  }

  for (const fund of (mfRes.data || []) as Array<Record<string, unknown>>) {
    const units = Number(fund.units || 0);
    const curNav = Number(fund.current_nav || fund.avg_nav || 0);
    const invested = Number(fund.invested_amount || mulMoney(units, Number(fund.avg_nav || 0)) || 0);
    const currentValue = Number(fund.current_value || mulMoney(units, curNav) || 0);
    if (!(currentValue < invested && invested > 0)) continue;

    const loss = subMoney(invested, currentValue);
    const code = String(fund.scheme_code || fund.scheme_name || "").trim().toUpperCase();
    const prov = mfProvenanceByCode.get(code) || assessMutualFundProvenance(fund, fallbackIso);

    if (prov.metadataStatus !== "VERIFIED" || prov.mappedCategory === "UNKNOWN_MF" || prov.reason) {
      reviewRequiredOpportunities.push({
        id: String(fund.id),
        symbol: String(fund.scheme_name),
        assetClass: "mutual_fund",
        buyDate: "",
        investedAmount: roundMoney(invested),
        currentValue: roundMoney(currentValue),
        unrealizedLoss: loss,
        holdingPeriodMonths: 0,
        gainType: "REVIEW_REQUIRED",
        potentialTaxSavings: 0,
        effectiveTaxRate: 0,
        holdingPeriodVerified: false,
        metadataStatus: prov.metadataStatus,
        classificationSource: prov.classificationSource,
        ...(prov.sourceReference ? { sourceReference: prov.sourceReference } : {}),
        ...(prov.classificationDate ? { classificationDate: prov.classificationDate } : {}),
        requiresReview: true,
        reason: prov.reason || "UNVERIFIED_SOURCE_METADATA_REVIEW_REQUIRED",
        recommendation: `Verify AMFI/RTA category metadata for ${String(fund.scheme_name)} before harvesting ₹${loss.toLocaleString("en-IN")} unrealized loss.`,
      });
      continue;
    }

    const rawVerifiedBuy = (fund.purchase_date as string | undefined) || openMfBuyDate.get(code) || null;
    const verifiedBuy = parseStrictIsoDateOnly(rawVerifiedBuy);
    if (!verifiedBuy || verifiedBuy > fallbackIso) {
      const unverifiedOpp: TaxHarvestingOpportunity = {
        id: String(fund.id),
        symbol: String(fund.scheme_name),
        assetClass: prov.mappedCategory === "DEBT_MF" ? "debt_fund" : "mutual_fund",
        buyDate: "",
        investedAmount: roundMoney(invested),
        currentValue: roundMoney(currentValue),
        unrealizedLoss: loss,
        holdingPeriodMonths: 0,
        gainType: "REVIEW_REQUIRED",
        potentialTaxSavings: 0,
        effectiveTaxRate: 0,
        holdingPeriodVerified: false,
        metadataStatus: prov.metadataStatus,
        classificationSource: prov.classificationSource,
        sourceReference: prov.sourceReference,
        classificationDate: prov.classificationDate,
        requiresReview: true,
        reason: verifiedBuy && verifiedBuy > fallbackIso
          ? "CHRONOLOGICAL_DATE_INVERSION_REVIEW_REQUIRED"
          : "HOLDING_PERIOD_UNVERIFIED_POTENTIAL_ONLY",
        recommendation: `Potential loss of ₹${loss.toLocaleString("en-IN")} requires purchase date verification (e.g. Section 50AA cutoff check).`,
      };
      potentialUnverifiedOpportunities.push(unverifiedOpp);
      reviewRequiredOpportunities.push(unverifiedOpp);
      continue;
    }

    const mfCat = prov.mappedCategory;
    const outcome = classifyMfOutcome({
      category: mfCat,
      equityAllocationPct: prov.equityAllocationPct,
      acquisitionDate: verifiedBuy,
      saleDate: fallbackIso,
      holdingDays: typeof fund.holding_days === "number" ? fund.holding_days : undefined,
      rules,
      slabRate,
    });
    if (outcome.status === "REVIEW_REQUIRED") {
      reviewRequiredOpportunities.push({
        id: String(fund.id),
        symbol: String(fund.scheme_name),
        assetClass: mfCat === "DEBT_MF" ? "debt_fund" : "mutual_fund",
        buyDate: verifiedBuy,
        investedAmount: roundMoney(invested),
        currentValue: roundMoney(currentValue),
        unrealizedLoss: loss,
        holdingPeriodMonths: 0,
        gainType: "REVIEW_REQUIRED",
        potentialTaxSavings: 0,
        effectiveTaxRate: 0,
        holdingPeriodVerified: false,
        metadataStatus: prov.metadataStatus,
        classificationSource: prov.classificationSource,
        sourceReference: prov.sourceReference,
        classificationDate: prov.classificationDate,
        applicableRule: outcome.applicableRule,
        requiresReview: true,
        reason: outcome.applicableRule,
        recommendation: `Verify holding details for ${String(fund.scheme_name)} (${outcome.applicableRule}).`,
      });
      continue;
    }

    const isEquityBucket = outcome.status === "EQUITY_LTCG" || outcome.status === "EQUITY_STCG";
    const diffDays = Math.max(0, Math.floor((Date.parse(`${fallbackIso}T00:00:00Z`) - Date.parse(`${verifiedBuy}T00:00:00Z`)) / MS_PER_DAY));
    const gainType: "LTCG" | "STCG" = outcome.isLtcg ? "LTCG" : "STCG";
    const savings = roundMoney(mulMoney(loss, outcome.taxRate));
    const opp: TaxHarvestingOpportunity = {
      id: String(fund.id),
      symbol: String(fund.scheme_name),
      assetClass: isEquityBucket ? "mutual_fund" : "debt_fund",
      buyDate: verifiedBuy,
      investedAmount: roundMoney(invested),
      currentValue: roundMoney(currentValue),
      unrealizedLoss: loss,
      holdingPeriodMonths: Math.round((diffDays / 30.4) * 10) / 10,
      gainType,
      potentialTaxSavings: savings,
      effectiveTaxRate: Math.round(outcome.taxRate * 1000) / 10,
      holdingPeriodVerified: true,
      metadataStatus: prov.metadataStatus,
      classificationSource: prov.classificationSource,
      sourceReference: prov.sourceReference,
      classificationDate: prov.classificationDate,
      applicableRule: outcome.applicableRule,
      recommendation: `Switch or redeem to harvest ₹${loss.toLocaleString("en-IN")} loss, reducing your taxable capital gains by up to ₹${savings.toLocaleString("en-IN")}.`,
    };
    harvestingOpportunities.push(opp);
    totalHarvestableLoss = addMoney(totalHarvestableLoss, loss);
    totalPotentialTaxSavings = addMoney(totalPotentialTaxSavings, savings);
  }

  for (const bul of bullionHoldingsList) {
    const qty = Number(bul.quantity ?? 1);
    const weight = Number(bul.weight_grams || 0);
    if (qty <= 0 || weight <= 0) continue;
    const invested = Number(bul.total_buy_price || 0);
    const metalKey = String(bul.metal || "GOLD").trim().toUpperCase();
    const verifiedBuy = (bul.purchase_date as string | undefined) || openBullionBuyDate.get(metalKey) || null;
    const bullionVal = computeBullionHoldingValuation(
      {
        metal: bul.metal as string | undefined,
        purity: bul.purity as string | undefined,
        purity_percentage: bul.purity_percentage as number | undefined,
        weight_grams: weight,
        quantity: qty,
        total_buy_price: invested,
        current_rate_per_gram: bul.current_rate_per_gram as number | undefined,
      },
      taxBullionRatesRes.rates
    );
    pushResult(
      buildHarvestingOpportunity({
        id: String(bul.id),
        symbol: `${bul.metal || "Gold"} Bullion`,
        assetClass: "bullion",
        verifiedBuyDate: verifiedBuy,
        invested,
        currentValue: bullionVal.currentValue,
        isLtcg: (d) => d >= rules.bullion.ltcgThresholdDays,
        taxRate: (ltcg) => (ltcg ? rules.bullion.ltcgRate : slabRate),
        recommendation: (loss, savings) =>
          `Harvest ₹${loss.toLocaleString("en-IN")} bullion loss to offset other capital gains and save ~₹${savings.toLocaleString("en-IN")}.`,
        nowMs,
        fallbackIso,
      })
    );
  }

  for (const bond of (bondsRes.data || []) as Array<Record<string, unknown>>) {
    const qty = Number(bond.quantity ?? 0);
    if (qty <= 0) continue;
    const avgPrice = Number(bond.avg_buy_price || 1000);
    const curPrice = Number(bond.current_price) > 0 ? Number(bond.current_price) : avgPrice;
    const isinKey = String(bond.isin || "").trim().toUpperCase();
    const verifiedBuy =
      (bond.issue_date as string | undefined) ||
      ((bond as Record<string, unknown>).purchase_date as string | undefined) ||
      (isinKey ? openBondBuyDate.get(isinKey) : null) ||
      null;
    pushResult(
      buildHarvestingOpportunity({
        id: String(bond.id),
        symbol: String(bond.name || bond.isin || "Bond"),
        assetClass: "debt_fund",
        verifiedBuyDate: verifiedBuy,
        invested: Number(bond.invested_amount || mulMoney(qty, avgPrice)),
        currentValue: mulMoney(qty, curPrice),
        isLtcg: (d) => d >= rules.bondsListed.ltcgThresholdDays,
        taxRate: (ltcg) => (ltcg ? rules.bondsListed.ltcgRate : slabRate),
        recommendation: (loss, savings) =>
          `Harvest ₹${loss.toLocaleString("en-IN")} bond loss to offset gains and save ~₹${savings.toLocaleString("en-IN")}.`,
        nowMs,
        fallbackIso,
      })
    );
  }

  harvestingOpportunities.sort((a, b) => b.potentialTaxSavings - a.potentialTaxSavings);

  for (const trade of fnoTradesRes.data || []) {
    const dt = parseStrictIsoDateOnly(trade.trade_date || trade.created_at);
    if (dt && dt >= fyStart && dt <= fyEnd && trade.pnl != null) {
      fnoIncome = addMoney(fnoIncome, Number(trade.pnl) || 0);
    } else if (!dt && trade.pnl != null) {
      recordMissingDate("fno", "FNO_TRADE");
    }
  }

  processFifoRealized({
    rows: cryptoTradesRes.data,
    fyStart,
    fyEnd,
    qtyPrecision: 8,
    epsilon: 0.00000001,
    getKey: (t) => (t.symbol || "").trim().toUpperCase(),
    getSide: (t) => (t.is_buyer === true || (t.side || "").toUpperCase() === "BUY" ? "BUY" : "SELL"),
    getQty: (t) => Number(t.qty || 0),
    getPrice: (t) => Number(t.price || 0),
    getRawDate: (t) => t.executed_at || t.created_at,
    onRealized: (_sym, gain) => {
      if (gain > 0) cryptoGain = addMoney(cryptoGain, gain);
      else cryptoLosses = addMoney(cryptoLosses, Math.abs(gain));
    },
    onUnmatchedSell: (sym, qty, price, dt) => recordUnmatched("crypto", sym, qty, price, dt),
    onMissingDate: (sym) => recordMissingDate("crypto", sym),
  });

  // Section 70 & 71 intra-head & inter-head loss set-off (STCL -> STCG & LTCG; LTCL -> LTCG)
  let adjustedEquityLtcg = equityLtcgGain;
  let adjustedEquityStcg = equityStcgGain;
  let adjustedNonEq12_5 = nonEquityLtcg12_5Gain;
  let adjustedNonEqIndexed = nonEquityLtcgIndexedGain;
  let adjustedDebt = debtGain;
  let adjustedBullionLtcg = bullionLtcgGain;
  let adjustedBullionStcg = bullionStcgGain;
  let adjustedBondsLtcg = bondsLtcgGain;
  let adjustedBondsStcg = bondsStcgGain;

  // Indian Income Tax Loss Set-Off Pooling (matches TaxEngine Python parity: highest-taxed gains first)
  const stcgBuckets = {
    debt: adjustedDebt,
    bullionStcg: adjustedBullionStcg,
    bondsStcg: adjustedBondsStcg,
    equityStcg: adjustedEquityStcg,
  };
  const ltcgBuckets = {
    nonEqIndexed: adjustedNonEqIndexed,
    nonEq12_5: adjustedNonEq12_5,
    bullionLtcg: adjustedBullionLtcg,
    bondsLtcg: adjustedBondsLtcg,
    equityLtcg: adjustedEquityLtcg,
  };

  // 1. Short-Term Capital Losses (can offset both STCG and LTCG)
  let totalStclPool = 0;
  (Object.keys(stcgBuckets) as Array<keyof typeof stcgBuckets>).forEach((k) => {
    if (stcgBuckets[k] < 0) {
      totalStclPool = addMoney(totalStclPool, Math.abs(stcgBuckets[k]));
      stcgBuckets[k] = 0;
    }
  });
  for (const k of ["debt", "bullionStcg", "bondsStcg", "equityStcg"] as const) {
    if (totalStclPool <= 0) break;
    if (stcgBuckets[k] > 0) {
      const used = Math.min(totalStclPool, stcgBuckets[k]);
      stcgBuckets[k] = subMoney(stcgBuckets[k], used);
      totalStclPool = subMoney(totalStclPool, used);
    }
  }
  for (const k of ["nonEqIndexed", "nonEq12_5", "bullionLtcg", "bondsLtcg", "equityLtcg"] as const) {
    if (totalStclPool <= 0) break;
    if (ltcgBuckets[k] > 0) {
      const used = Math.min(totalStclPool, ltcgBuckets[k]);
      ltcgBuckets[k] = subMoney(ltcgBuckets[k], used);
      totalStclPool = subMoney(totalStclPool, used);
    }
  }

  // 2. Long-Term Capital Losses (Sec 70(3): LTCL can offset ONLY LTCG)
  let totalLtclPool = 0;
  (Object.keys(ltcgBuckets) as Array<keyof typeof ltcgBuckets>).forEach((k) => {
    if (ltcgBuckets[k] < 0) {
      totalLtclPool = addMoney(totalLtclPool, Math.abs(ltcgBuckets[k]));
      ltcgBuckets[k] = 0;
    }
  });
  for (const k of ["nonEqIndexed", "nonEq12_5", "bullionLtcg", "bondsLtcg", "equityLtcg"] as const) {
    if (totalLtclPool <= 0) break;
    if (ltcgBuckets[k] > 0) {
      const used = Math.min(totalLtclPool, ltcgBuckets[k]);
      ltcgBuckets[k] = subMoney(ltcgBuckets[k], used);
      totalLtclPool = subMoney(totalLtclPool, used);
    }
  }

  adjustedDebt = stcgBuckets.debt;
  adjustedBullionStcg = stcgBuckets.bullionStcg;
  adjustedBondsStcg = stcgBuckets.bondsStcg;
  adjustedEquityStcg = stcgBuckets.equityStcg;
  adjustedNonEqIndexed = ltcgBuckets.nonEqIndexed;
  adjustedNonEq12_5 = ltcgBuckets.nonEq12_5;
  adjustedBullionLtcg = ltcgBuckets.bullionLtcg;
  adjustedBondsLtcg = ltcgBuckets.bondsLtcg;
  adjustedEquityLtcg = ltcgBuckets.equityLtcg;

  const ltcgExemption = rules.equity.ltcgExemptionLimit;
  const equityLtcgTaxable = Math.max(0, subMoney(adjustedEquityLtcg, ltcgExemption));
  const equityLtcgTax = roundMoney(mulMoney(equityLtcgTaxable, rules.equity.ltcgRate));
  const equityStcgTax = roundMoney(mulMoney(Math.max(0, adjustedEquityStcg), rules.equity.stcgRate));

  const nonEquityLtcgGain = addMoney(nonEquityLtcg12_5Gain, nonEquityLtcgIndexedGain);
  const nonEquityLtcgTax = addMoney(
    roundMoney(mulMoney(Math.max(0, adjustedNonEq12_5), 0.125)),
    roundMoney(mulMoney(Math.max(0, adjustedNonEqIndexed), 0.2))
  );
  const debtTax = roundMoney(mulMoney(Math.max(0, adjustedDebt), slabRate));
  const bullionLtcgTax = roundMoney(mulMoney(Math.max(0, adjustedBullionLtcg), rules.bullion.ltcgRate));
  const bullionStcgTax = roundMoney(mulMoney(Math.max(0, adjustedBullionStcg), slabRate));
  const bondsLtcgTax = roundMoney(mulMoney(Math.max(0, adjustedBondsLtcg), rules.bondsListed.ltcgRate));
  const bondsStcgTax = roundMoney(mulMoney(Math.max(0, adjustedBondsStcg), slabRate));
  const fnoTax = roundMoney(mulMoney(Math.max(0, fnoIncome), slabRate));
  const cryptoTaxable = rules.cryptoVda.allowLossSetoff
    ? Math.max(0, subMoney(cryptoGain, cryptoLosses))
    : cryptoGain;
  const cryptoTax = roundMoney(mulMoney(cryptoTaxable, rules.cryptoVda.effectiveRate));

  const totalRealizedGains = roundMoney(
    sumMoney([
      equityLtcgGain,
      equityStcgGain,
      nonEquityLtcgGain,
      debtGain,
      bullionLtcgGain,
      bullionStcgGain,
      bondsLtcgGain,
      bondsStcgGain,
      cryptoGain,
      fnoIncome,
    ])
  );
  const totalEstimatedTax = roundMoney(
    sumMoney([
      equityLtcgTax,
      equityStcgTax,
      nonEquityLtcgTax,
      debtTax,
      bullionLtcgTax,
      bullionStcgTax,
      bondsLtcgTax,
      bondsStcgTax,
      cryptoTax,
      fnoTax,
    ])
  );

  const healthEducationCess = roundMoney(mulMoney(totalEstimatedTax, 0.04));
  const totalEstimatedTaxWithCess = addMoney(totalEstimatedTax, healthEducationCess);

  const ltcgPct = +(rules.equity.ltcgRate * 100).toFixed(2);
  const stcgPct = +(rules.equity.stcgRate * 100).toFixed(2);
  const advice: string[] = [];
  if (equityLtcgTaxable > 0) {
    advice.push(
      `Equity LTCG exceeds the Section 112A ₹${ltcgExemption.toLocaleString("en-IN")} exemption limit by ₹${equityLtcgTaxable.toLocaleString("en-IN")}. You have an estimated ${ltcgPct}% tax liability of ₹${equityLtcgTax.toLocaleString("en-IN")}.`
    );
  } else if (adjustedEquityLtcg > 0) {
    const remainingExemption = Math.max(0, subMoney(ltcgExemption, adjustedEquityLtcg));
    advice.push(
      `You have ₹${remainingExemption.toLocaleString("en-IN")} of tax-exempt Equity LTCG room available under Section 112A for AY ${preset.assessmentYear}.`
    );
  }
  if (adjustedEquityStcg > 0) {
    advice.push(
      `You have ₹${adjustedEquityStcg.toLocaleString("en-IN")} in taxable STCG (taxed at ${stcgPct}% under Section 111A). You can harvest available short-term losses to directly neutralize this liability.`
    );
  }
  if (cryptoLosses > 0) {
    advice.push(
      `Note: You have ₹${cryptoLosses.toLocaleString("en-IN")} in cryptocurrency losses. Section 115BBH strictly prohibits setting off crypto losses against capital gains from stocks, mutual funds, or other crypto.`
    );
  }
  if (totalHarvestableLoss > 0) {
    advice.push(
      `Found ${harvestingOpportunities.length} verified harvestable positions with ₹${totalHarvestableLoss.toLocaleString("en-IN")} total unrealized loss, saving up to ₹${totalPotentialTaxSavings.toLocaleString("en-IN")} in tax if harvested.`
    );
  }
  if (unmatchedSellLots.length > 0) {
    advice.push(
      `Incomplete Cost Basis: ${unmatchedSellLots.length} sell disposal(s) lack prior FIFO purchase lots and were flagged for review instead of estimating gains.`
    );
  }
  if (reviewRequiredOpportunities.length > 0 || reviewRequiredRealizedTrades.length > 0) {
    advice.push(
      `Review Required: ${reviewRequiredOpportunities.length} unrealized holding(s) and ${reviewRequiredRealizedTrades.length} realized trade(s) lack verified AMFI/RTA metadata or purchase dates and were excluded from confirmed tax calculations.`
    );
  }

  return {
    assessmentYear: preset.assessmentYear,
    financialYear,
    fiscalYearStart: fyStart,
    fiscalYearEnd: fyEnd,
    taxSlabRate: slabRate,
    taxRulesVersion: preset.rulesVersion,
    statuteReference: preset.statuteReference,
    isCustomized: preset.isCustomized,
    rulesUsed: rules,
    disclaimer: buildDisclaimer(preset.rulesVersion, preset.statuteReference),
    realized: {
      equityLtcgGain: roundMoney(equityLtcgGain),
      equityLtcgTaxable: roundMoney(equityLtcgTaxable),
      equityLtcgTax,
      equityStcgGain: roundMoney(equityStcgGain),
      equityStcgTax,
      debtGain: roundMoney(debtGain),
      debtTax,
      nonEquityLtcgGain: roundMoney(nonEquityLtcgGain),
      nonEquityLtcgTax,
      bullionLtcgGain: roundMoney(bullionLtcgGain),
      bullionLtcgTax,
      bullionStcgGain: roundMoney(bullionStcgGain),
      bullionStcgTax,
      bondsLtcgGain: roundMoney(bondsLtcgGain),
      bondsLtcgTax,
      bondsStcgGain: roundMoney(bondsStcgGain),
      bondsStcgTax,
      cryptoGain: roundMoney(cryptoGain),
      cryptoLosses: roundMoney(cryptoLosses),
      cryptoTax,
      fnoIncome: roundMoney(fnoIncome),
      fnoTax,
      totalRealizedGains,
      totalEstimatedTax,
      healthEducationCess,
      totalEstimatedTaxWithCess,
    },
    harvestingOpportunities,
    potentialUnverifiedOpportunities,
    reviewRequiredOpportunities,
    reviewRequiredRealizedTrades,
    unmatchedSellLots,
    costBasisStatus: unmatchedSellLots.length > 0 ? "INCOMPLETE_COST_BASIS" : "COMPLETE",
    totalHarvestableLoss: roundMoney(totalHarvestableLoss),
    totalPotentialTaxSavings: roundMoney(totalPotentialTaxSavings),
    ...(autoRecord
      ? {
          autoUpdateStatus: {
            source: autoRecord.source,
            checkedAt: autoRecord.checkedAt,
            updated: autoRecord.updated,
            approvalStatus: autoRecord.approvalStatus ?? (autoRecord.updated ? "PENDING_APPROVAL" : "BUILTIN"),
            requiresApproval: autoRecord.requiresApproval ?? Boolean(autoRecord.updated),
            autoActivated: false as const,
            rulesVersion: autoRecord.rulesVersion,
            statuteReference: autoRecord.statuteReference,
            citations: autoRecord.citations,
            authoritativeCitations: autoRecord.authoritativeCitations ?? [],
            proposedOverride: autoRecord.proposedOverride ?? null,
          },
        }
      : {}),
    openTaxLots: (() => {
      const lots: NonNullable<TaxAnalysisPayload["openTaxLots"]> = [];
      for (const [sym, q] of stockQueues.entries()) {
        for (const lot of q) {
          if (lot.quantity <= 0.0001) continue;
          const daysHeld = Math.max(0, Math.floor((nowMs - lot.timestampMs) / 86_400_000));
          const threshold = 365;
          lots.push({
            assetClass: "STOCK",
            symbolOrName: sym,
            buyDate: lot.dateStr,
            quantity: roundMoney(lot.quantity),
            buyPrice: roundMoney(lot.price),
            daysHeld,
            ltcgThresholdDays: threshold,
            daysUntilLtcg: Math.max(0, threshold - daysHeld),
            classification: daysHeld >= threshold ? "LONG_TERM" : "SHORT_TERM",
          });
        }
      }
      for (const [code, q] of mfQueues.entries()) {
        const prov = mfProvenanceByCode.get(code);
        const mfRow = ((mfRes.data || []) as Array<Record<string, unknown>>).find(
          (f) => String(f.scheme_code || "").trim().toUpperCase() === code
        );
        const isEqMf =
          prov?.mappedCategory === "EQUITY_MF" ||
          (prov?.mappedCategory === "HYBRID_MF" && Number(prov?.equityAllocationPct || 0) >= 65);
        const threshold = isEqMf ? rules.equity.ltcgThresholdDays : 1095;
        const mfName = String(mfRow?.scheme_name || code);
        for (const lot of q) {
          if (lot.quantity <= 0.0001) continue;
          const daysHeld = Math.max(0, Math.floor((nowMs - lot.timestampMs) / 86_400_000));
          lots.push({
            assetClass: "MUTUAL_FUND",
            symbolOrName: mfName,
            buyDate: lot.dateStr,
            quantity: Math.round(lot.quantity * 10000) / 10000,
            buyPrice: roundMoney(lot.price),
            daysHeld,
            ltcgThresholdDays: threshold,
            daysUntilLtcg: Math.max(0, threshold - daysHeld),
            classification: daysHeld >= threshold ? "LONG_TERM" : "SHORT_TERM",
          });
        }
      }
      lots.sort((a, b) => a.daysUntilLtcg - b.daysUntilLtcg);
      return lots.slice(0, 120);
    })(),
    dividendAndInterestSummary: (() => {
      let divInc = 0;
      let intInc = 0;
      for (const st of stockTxRes.data || []) {
        const dt = String(st.transaction_date || st.created_at || "").slice(0, 10);
        if (String(st.type || "").toUpperCase() === "DIVIDEND" && dt >= fyStart && dt <= fyEnd) {
          divInc = addMoney(divInc, roundMoney(Number(st.quantity || 0) * Number(st.price || 0)));
        }
      }
      for (const mf of mfTxRes.data || []) {
        const dt = String(mf.transaction_date || mf.created_at || "").slice(0, 10);
        if (String(mf.type || "").toUpperCase().includes("DIVIDEND") && dt >= fyStart && dt <= fyEnd) {
          divInc = addMoney(divInc, roundMoney(Number(mf.units || 0) * Number(mf.nav || 0)));
        }
      }
      for (const bt of bondTxRes.data || []) {
        const dt = String(bt.transaction_date || bt.created_at || "").slice(0, 10);
        if (String(bt.type || "").toUpperCase() === "COUPON_PAYOUT" && dt >= fyStart && dt <= fyEnd) {
          intInc = addMoney(intInc, roundMoney(Number(bt.quantity || 0) * Number(bt.price || 0)));
        }
      }
      for (const inc of fyInc) {
        if (isTransferOrExcludedIncome(inc as { category?: string | null; transaction_type?: string | null; transfer_id?: string | null })) {
          continue;
        }
        const txt = `${inc.category || ""} ${inc.title || ""}`.toLowerCase();
        const amt = Math.max(0, roundMoney(Number(inc.amount || 0)));
        if (/\b(dividend|div)\b/.test(txt)) divInc = addMoney(divInc, amt);
        else if (/\b(interest|coupon|fd|rd)\b/.test(txt)) intInc = addMoney(intInc, amt);
      }
      const fdEst = sumMoney(
        fyFds
          .filter((f) => String(f.status || "ACTIVE").toUpperCase() === "ACTIVE")
          .map(
            (f) =>
              calculateFdMaturityTS(
                Number(f.principal_amount) || 0,
                Number(f.interest_rate_pct) || 0,
                365,
                compoundingPeriodsPerYear(
                  typeof f.compounding_frequency === "string" ? f.compounding_frequency : undefined
                ),
                null,
                0,
                String(f.payout_method || "CUMULATIVE")
              ).interest_earned
          )
      );
      const totalOther = addMoney(divInc, intInc);
      return {
        dividendIncomeFy: divInc,
        interestAndCouponIncomeFy: intInc,
        fdEstimatedAnnualInterest: fdEst,
        totalOtherSourcesTaxableIncome: totalOther,
        estimatedSlabTaxOnOtherSources: mulMoney(mulMoney(totalOther, slabRate), 1.04),
      };
    })(),
    suggestedDeductions: (() => {
      const epfPpf80c = Math.min(
        150000,
        roundMoney(
          retRows
            .filter((r) => ["EPF", "PPF", "VPF"].includes(String(r.scheme_type || "").toUpperCase()))
            .reduce((acc, r) => acc + (Number(r.monthly_contribution) || 0) * 12, 0)
        )
      );
      const nps80ccd1b = Math.min(
        50000,
        roundMoney(
          retRows
            .filter((r) => String(r.scheme_type || "").toUpperCase() === "NPS")
            .reduce((acc, r) => acc + (Number(r.monthly_contribution) || 0) * 12, 0)
        )
      );
      const annFactor = (freq: unknown) =>
        freq === "MONTHLY" ? 12 : freq === "QUARTERLY" ? 4 : freq === "HALF_YEARLY" ? 2 : 1;
      const insurance80c = roundMoney(
        insRows
          .filter((i) => i.is_active !== false && ["LIFE", "TERM"].includes(String(i.policy_type || "").toUpperCase()))
          .reduce((acc, i) => acc + (Number(i.premium_amount) || 0) * annFactor(i.premium_frequency), 0)
      );
      const health80d = roundMoney(
        insRows
          .filter((i) => i.is_active !== false && ["HEALTH", "CRITICAL_ILLNESS"].includes(String(i.policy_type || "").toUpperCase()))
          .reduce((acc, i) => acc + (Number(i.premium_amount) || 0) * annFactor(i.premium_frequency), 0)
      );
      const homeLoan24bEstimate = Math.min(
        200000,
        roundMoney(
          loanRows
            .filter((l) => String(l.status || "ACTIVE") === "ACTIVE" && String(l.loan_type || "") === "HOME")
            .reduce((acc, l) => acc + ((Number(l.outstanding_principal) || 0) * (Number(l.annual_interest_rate) || 0)) / 100, 0)
        )
      );
      return { epfPpf80c, insurance80c, health80d, nps80ccd1b, homeLoan24bEstimate };
    })(),
    calculationExplanation: {
      formulaVersion: preset.rulesVersion,
      statuteReference: preset.statuteReference,
      roundingMethodology: "ROUND_HALF_UP_PAISE",
      calculatedAt: new Date(nowMs).toISOString(),
      dataCompletenessStatus:
        unmatchedSellLots.length > 0
          ? "INCOMPLETE_COST_BASIS"
          : reviewRequiredRealizedTrades.length > 0 || reviewRequiredOpportunities.length > 0
          ? "REVIEW_REQUIRED"
          : "COMPLETE",
      reconciliationStatus:
        unmatchedSellLots.length > 0 ||
        reviewRequiredRealizedTrades.length > 0 ||
        reviewRequiredOpportunities.length > 0
          ? "REVIEW_REQUIRED"
          : "VERIFIED",
      sourceTransactionCounts: {
        stockHoldings: stockHoldingsList.length,
        mutualFundHoldings: (mfRes.data || []).length,
        bondHoldings: (bondsRes.data || []).length,
        bullionHoldings: bullionHoldingsList.length,
        stockTransactions: (stockTxRes.data || []).length,
        mutualFundTransactions: (mfTxRes.data || []).length,
        bondTransactions: (bondTxRes.data || []).length,
        bullionTransactions: (bullionTxRes.data || []).length,
        fnoTrades: (fnoTradesRes.data || []).length,
        cryptoTrades: (cryptoTradesRes.data || []).length,
        incomeEntries: fyInc.length,
        fixedDeposits: fyFds.length,
      },
      inputsSummary: {
        assessmentYear: preset.assessmentYear,
        financialYear: financialYear,
        taxSlabRate: slabRate,
        isCustomized: preset.isCustomized,
      },
    },
    advice,
  };
}

export const GET = createApiRoute({
  rateLimit: { limit: 60, windowSeconds: 60 },
  handler: async ({ userId, query, req }) => {
    const rawSlab = query.get("slab");
    let parsedSlab = 0.3;
    if (rawSlab !== null && rawSlab !== "") {
      parsedSlab = Number(rawSlab);
      if (!Number.isFinite(parsedSlab) || parsedSlab < 0 || parsedSlab > 0.45) {
        return apiError("Invalid tax slab rate. Expected a number between 0 and 0.45.", "VALIDATION_ERROR", 400, undefined, req);
      }
    }
    const ay = normalizeAssessmentYear(query.get("ay") || getCurrentIndianAssessmentYear());
    const exportFormat = (query.get("format") || "").trim().toLowerCase();
    const bypassCache = query.get("refresh") === "true" || exportFormat === "xlsx";
    const cacheLookup = await getTenantVersionedCache<TaxAnalysisPayload>(
      userId!,
      "tax",
      `${ay}:${parsedSlab}`,
      {
        bypassCache,
        validate: (val): val is TaxAnalysisPayload =>
          Boolean(
            val &&
              typeof val === "object" &&
              typeof (val as TaxAnalysisPayload).assessmentYear === "string" &&
              (val as TaxAnalysisPayload).realized &&
              typeof (val as TaxAnalysisPayload).realized === "object" &&
              Array.isArray((val as TaxAnalysisPayload).harvestingOpportunities)
          ),
      }
    );
    const cacheKey = cacheLookup.cacheKey;

    let result: TaxAnalysisPayload | null = !bypassCache && cacheLookup.hit ? cacheLookup.data : null;

    if (!result) {
      result = await coalesceInFlight(
        bypassCache ? `${cacheLookup.coalesceKey}:refresh` : cacheLookup.coalesceKey,
        () => computeTaxAnalysis(userId!, ay, parsedSlab)
      );
      setTenantVersionedCache(userId!, "tax", `${ay}:${parsedSlab}`, cacheLookup.version, cacheKey, result, {
        ttlSeconds: 300,
      });
    }

    if (exportFormat === "xlsx") {
      const r = result.realized;
      const sheets: XlsxSheetSpec[] = [
        {
          name: "Tax Summary",
          columns: ["Metric", "Value"],
          rows: [
            ["Assessment Year", result.assessmentYear],
            ["Financial Year", result.financialYear],
            ["Tax Rules Version", result.taxRulesVersion],
            ["Equity LTCG Gain", r.equityLtcgGain],
            ["Equity LTCG Taxable", r.equityLtcgTaxable],
            ["Equity LTCG Tax", r.equityLtcgTax],
            ["Equity STCG Gain", r.equityStcgGain],
            ["Equity STCG Tax", r.equityStcgTax],
            ["Debt / Slab Gain", r.debtGain],
            ["Debt / Slab Tax", r.debtTax],
            ["Bullion LTCG Gain", r.bullionLtcgGain],
            ["Bullion STCG Gain", r.bullionStcgGain],
            ["Bonds LTCG Gain", r.bondsLtcgGain],
            ["Bonds STCG Gain", r.bondsStcgGain],
            ["Crypto VDA Gain", r.cryptoGain],
            ["Crypto Tax (Sec 115BBH)", r.cryptoTax],
            ["F&O Business P&L", r.fnoIncome],
            ["F&O Tax", r.fnoTax],
            ["Total Realized Gains", r.totalRealizedGains],
            ["Total Base Tax", r.totalEstimatedTax],
            ["Health & Education Cess (4%)", r.healthEducationCess ?? 0],
            ["Total Estimated Tax With Cess", r.totalEstimatedTaxWithCess ?? r.totalEstimatedTax],
          ],
        },
        {
          name: "Open Tax Lots",
          columns: ["Asset Class", "Instrument", "Buy Date", "Qty/Units", "Buy Price", "Days Held", "LTCG Threshold", "Days Until LTCG", "Classification"],
          rows: (result.openTaxLots || []).map((l) => [
            l.assetClass,
            l.symbolOrName,
            l.buyDate,
            l.quantity,
            l.buyPrice,
            l.daysHeld,
            l.ltcgThresholdDays,
            l.daysUntilLtcg,
            l.classification,
          ]),
        },
        {
          name: "Dividend & Interest",
          columns: ["Source", "Amount (INR)"],
          rows: [
            ["Dividends (FY Confirmed)", result.dividendAndInterestSummary?.dividendIncomeFy ?? 0],
            ["Interest & Coupons (FY Confirmed)", result.dividendAndInterestSummary?.interestAndCouponIncomeFy ?? 0],
            ["FD Estimated Annual Interest", result.dividendAndInterestSummary?.fdEstimatedAnnualInterest ?? 0],
            ["Total Other Sources Taxable Income", result.dividendAndInterestSummary?.totalOtherSourcesTaxableIncome ?? 0],
            ["Estimated Slab Tax (+4% Cess)", result.dividendAndInterestSummary?.estimatedSlabTaxOnOtherSources ?? 0],
          ],
        },
        {
          name: "Harvesting Opportunities",
          columns: ["Symbol", "Asset Class", "Buy Date", "Invested", "Current Value", "Unrealized Loss", "Gain Type", "Potential Tax Savings"],
          rows: result.harvestingOpportunities.map((h) => [
            h.symbol,
            h.assetClass,
            h.buyDate,
            h.investedAmount,
            h.currentValue,
            h.unrealizedLoss,
            h.gainType,
            h.potentialTaxSavings,
          ]),
        },
      ];
      const bytes = buildXlsxWorkbook(sheets);
      const today = getLocalDateString(new Date(), "Asia/Kolkata");
      return new NextResponse(Buffer.from(bytes), {
        status: 200,
        headers: {
          "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "Content-Disposition": `attachment; filename="arthax-tax-workbook-AY-${result.assessmentYear}-${today}.xlsx"`,
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    return result;
  },
});

export const POST = createApiRoute({
  rateLimit: { limit: 60, windowSeconds: 60, failClosed: true },
  schema: PostTaxAnalysisSchema,
  handler: async ({ userId, body, query, req }) => {
    let slab = body.taxSlabRate;
    if (slab === undefined) {
      const rawSlab = query.get("slab");
      if (rawSlab !== null && rawSlab !== "") {
        const parsed = Number(rawSlab);
        if (!Number.isFinite(parsed) || parsed < 0 || parsed > 0.45) {
          return apiError("Invalid tax slab rate. Expected a number between 0 and 0.45.", "VALIDATION_ERROR", 400, undefined, req);
        }
        slab = parsed;
      } else {
        slab = 0.3;
      }
    }
    return computeTaxAnalysis(
      userId!,
      body.assessmentYear || query.get("ay"),
      slab,
      body.customRulesOverride
    );
  },
});
