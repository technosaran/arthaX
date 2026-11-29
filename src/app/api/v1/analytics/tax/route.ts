import { z } from "zod";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { roundMoney, addMoney, subMoney, mulMoney, sumMoney } from "@/utils/money";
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
  };
  harvestingOpportunities: TaxHarvestingOpportunity[];
  potentialUnverifiedOpportunities?: TaxHarvestingOpportunity[];
  reviewRequiredOpportunities?: TaxHarvestingOpportunity[];
  reviewRequiredRealizedTrades?: Array<{ symbol: string; assetClass: string; gain: number; reason: string }>;
  totalHarvestableLoss: number;
  totalPotentialTaxSavings: number;
  autoUpdateStatus?: Pick<AutoTaxUpdateRecord, "source" | "checkedAt" | "updated" | "citations">;
  regimeComparison?: Record<string, unknown>;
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
const PLACEHOLDER_REF_RE = /^(unknown|n\/a|na|none|null|undefined|-|0+)$/i;

type ResolvedMfCategory = "EQUITY_MF" | "DEBT_MF" | "HYBRID_MF" | "INTL_MF" | "GOLD_ETF" | "UNKNOWN_MF";

interface MfProvenanceInfo {
  mappedCategory: ResolvedMfCategory;
  metadataStatus: "VERIFIED" | "USER_DECLARED" | "STALE" | "UNVERIFIED";
  classificationSource: "AMFI_VERIFIED" | "RTA_VERIFIED" | "USER_DECLARED" | "UNVERIFIED";
  sourceReference?: string;
  classificationDate?: string;
  equityAllocationPct?: number;
  reason?: string;
}

function evaluateMfProvenance(fund: Record<string, unknown>, evalIso: string): MfProvenanceInfo {
  const rawSource = String(fund.classification_source || "UNVERIFIED").toUpperCase();
  const classificationSource: MfProvenanceInfo["classificationSource"] =
    rawSource === "AMFI_VERIFIED" || rawSource === "RTA_VERIFIED" || rawSource === "USER_DECLARED"
      ? rawSource
      : "UNVERIFIED";

  const sourceRef = String(
    fund.source_reference || (classificationSource === "AMFI_VERIFIED" ? fund.scheme_code || "" : "")
  ).trim();
  const hasValidSourceRef = Boolean(sourceRef) && !PLACEHOLDER_REF_RE.test(sourceRef);
  const clsDateRaw = fund.classification_date ? String(fund.classification_date).slice(0, 10) : undefined;
  const clsDateMs = clsDateRaw && /^\d{4}-\d{2}-\d{2}$/.test(clsDateRaw) ? Date.parse(`${clsDateRaw}T00:00:00Z`) : NaN;
  const evalMs = Date.parse(`${evalIso}T00:00:00Z`);
  const ageMs = !Number.isNaN(clsDateMs) && !Number.isNaN(evalMs) ? evalMs - clsDateMs : NaN;
  const isFresh = !Number.isNaN(ageMs) && ageMs <= 365 * MS_PER_DAY && ageMs >= -MS_PER_DAY;
  const isStale = !Number.isNaN(ageMs) && ageMs > 365 * MS_PER_DAY;

  const metadataStatus: MfProvenanceInfo["metadataStatus"] =
    classificationSource === "USER_DECLARED"
      ? "USER_DECLARED"
      : (classificationSource === "AMFI_VERIFIED" || classificationSource === "RTA_VERIFIED") && hasValidSourceRef && isFresh
        ? "VERIFIED"
        : isStale
          ? "STALE"
          : "UNVERIFIED";

  const equityPct =
    typeof fund.equity_allocation_pct === "number" && !Number.isNaN(fund.equity_allocation_pct)
      ? fund.equity_allocation_pct
      : undefined;

  if (metadataStatus !== "VERIFIED") {
    return {
      mappedCategory: "UNKNOWN_MF",
      metadataStatus,
      classificationSource,
      ...(hasValidSourceRef ? { sourceReference: sourceRef } : {}),
      ...(clsDateRaw ? { classificationDate: clsDateRaw } : {}),
      ...(equityPct !== undefined ? { equityAllocationPct: equityPct } : {}),
      reason:
        metadataStatus === "USER_DECLARED"
          ? "USER_DECLARED_METADATA_REQUIRES_VERIFICATION"
          : metadataStatus === "STALE"
            ? "STALE_FUND_METADATA_REQUIRES_REFRESH"
            : "UNVERIFIED_SOURCE_METADATA_REVIEW_REQUIRED",
    };
  }

  // Only inspect explicit verified category / asset_class fields (never scheme_name heuristics)
  const rawCat = `${String(fund.asset_class || "")} ${String(fund.category || "")} ${String(fund.sub_category || "")}`
    .trim()
    .toLowerCase();

  let mappedCategory: ResolvedMfCategory = "UNKNOWN_MF";
  if (rawCat.includes("intl") || rawCat.includes("international") || rawCat.includes("overseas")) {
    mappedCategory = "INTL_MF";
  } else if (rawCat.includes("gold") || rawCat.includes("silver") || rawCat.includes("etf") || rawCat.includes("commodity")) {
    mappedCategory = "GOLD_ETF";
  } else if (rawCat.includes("hybrid") || rawCat.includes("balanced") || rawCat.includes("multi asset")) {
    mappedCategory = "HYBRID_MF";
  } else if (rawCat.includes("debt") || rawCat.includes("liquid") || rawCat.includes("gilt") || rawCat.includes("overnight")) {
    mappedCategory = "DEBT_MF";
  } else if (rawCat.includes("equity") || rawCat.includes("elss") || rawCat.includes("flexi") || rawCat.includes("cap") || rawCat.includes("index")) {
    mappedCategory = "EQUITY_MF";
  }

  if (mappedCategory === "UNKNOWN_MF") {
    return {
      mappedCategory,
      metadataStatus: "UNVERIFIED",
      classificationSource,
      sourceReference: sourceRef,
      ...(clsDateRaw ? { classificationDate: clsDateRaw } : {}),
      reason: "UNKNOWN_FUND_CATEGORY_REVIEW_REQUIRED",
    };
  }

  if (mappedCategory === "HYBRID_MF" && equityPct === undefined) {
    return {
      mappedCategory,
      metadataStatus,
      classificationSource,
      sourceReference: sourceRef,
      ...(clsDateRaw ? { classificationDate: clsDateRaw } : {}),
      reason: "HYBRID_EQUITY_ALLOCATION_UNVERIFIED_REVIEW_REQUIRED",
    };
  }

  return {
    mappedCategory,
    metadataStatus,
    classificationSource,
    sourceReference: sourceRef,
    ...(clsDateRaw ? { classificationDate: clsDateRaw } : {}),
    ...(equityPct !== undefined ? { equityAllocationPct: equityPct } : {}),
  };
}

function classifyMfOutcome(params: {
  category: Exclude<ResolvedMfCategory, "UNKNOWN_MF">;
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
  const isPostFa24 = saleDate >= FINANCE_ACT_2024_EFFECTIVE_DATE;
  const isPost50aaAmend = saleDate >= SEC_50AA_AMENDMENT_EFFECTIVE_DATE;
  const acqIso = acquisitionDate ? acquisitionDate.slice(0, 10) : null;

  let days = holdingDays;
  if (days === undefined && acqIso && /^\d{4}-\d{2}-\d{2}$/.test(acqIso)) {
    const diff = Date.parse(`${saleDate}T00:00:00Z`) - Date.parse(`${acqIso}T00:00:00Z`);
    if (!Number.isNaN(diff) && diff >= 0) days = Math.floor(diff / MS_PER_DAY);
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

  if (category === "GOLD_ETF") {
    if (!isPost50aaAmend) {
      if (!acqIso) return { status: "REVIEW_REQUIRED", isLtcg: false, taxRate: 0, applicableRule: "ITA_SEC_50AA_ACQUISITION_DATE_REQUIRED" };
      if (acqIso >= SEC_50AA_EFFECTIVE_DATE) {
        return { status: "SLAB_RATE", isLtcg: false, taxRate: slabRate, applicableRule: "ITA_SEC_50AA_GOLD_ETF_PRE_2025_SLAB_RATE" };
      }
    }
    const threshold = isPostFa24 ? 365 : 1095;
    if (days === undefined) return { status: "REVIEW_REQUIRED", isLtcg: false, taxRate: 0, applicableRule: "ITA_GOLD_ETF_HOLDING_REQUIRED" };
    const lt = days >= threshold;
    return {
      status: lt ? (isPostFa24 ? "NON_EQUITY_LTCG_12_5" : "NON_EQUITY_LTCG_INDEXED_20") : "SLAB_RATE",
      isLtcg: lt,
      taxRate: lt ? (isPostFa24 ? 0.125 : 0.2) : slabRate,
      applicableRule: lt ? (isPostFa24 ? "ITA_FA2_2024_LISTED_GOLD_ETF_12M" : "ITA_PRE_FA2_GOLD_ETF_36M") : "ITA_STCG_SLAB_RATE",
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

function toIsoDateOnly(raw: string | null | undefined, fallbackIso: string): string {
  if (!raw) return fallbackIso;
  const str = String(raw).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(str)) return str.slice(0, 10);
  const ms = Date.parse(str);
  return Number.isNaN(ms) ? fallbackIso : new Date(ms).toISOString().split("T")[0];
}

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
  fallbackIso: string;
  qtyPrecision?: number;
  epsilon?: number;
  unmatchedCostRatio?: number | null;
  getKey: (row: T) => string;
  getSide: (row: T) => "BUY" | "SELL" | "SKIP";
  getQty: (row: T) => number;
  getPrice: (row: T) => number;
  getRawDate: (row: T) => string | null | undefined;
  requirePositivePrice?: boolean;
  onRealized: (key: string, gain: number, holdingDays: number, buyDateStr?: string, sellDateStr?: string) => void;
}

/**
 * Shared FIFO inventory matcher that builds cost basis from all prior BUY lots,
 * records realized gains strictly for disposals settling within [fyStart, fyEnd],
 * and returns the earliest open BUY lot date per key for holding-period verification.
 */
function processFifoRealized<T>(cfg: FifoProcessorConfig<T>): Map<string, string> {
  const openBuyDateByKey = new Map<string, string>();
  if (!cfg.rows?.length) return openBuyDateByKey;
  const inventory = new Map<string, FifoLot[]>();
  const qtyPrecision = cfg.qtyPrecision ?? 6;
  const epsilon = cfg.epsilon ?? 0.000001;
  const requirePrice = cfg.requirePositivePrice ?? true;

  for (const row of cfg.rows) {
    const key = cfg.getKey(row);
    const side = cfg.getSide(row);
    const qty = cfg.getQty(row);
    const price = cfg.getPrice(row);
    if (!key || side === "SKIP" || qty <= 0 || (requirePrice && price <= 0)) continue;

    const txDateStr = toIsoDateOnly(cfg.getRawDate(row), cfg.fallbackIso);
    if (txDateStr > cfg.fyEnd) continue;

    if (side === "BUY") {
      const lots = inventory.get(key) || [];
      lots.push({ quantity: qty, price, timestampMs: Date.parse(txDateStr), dateStr: txDateStr });
      inventory.set(key, lots);
      continue;
    }

    const inSelectedFy = txDateStr >= cfg.fyStart;
    const sellMs = Date.parse(txDateStr);
    const lots = inventory.get(key) || [];
    let unfilled = qty;

    while (unfilled > 0 && lots.length > 0) {
      const lot = lots[0];
      const matched = Math.min(unfilled, lot.quantity);
      if (inSelectedFy) {
        const gain = subMoney(mulMoney(matched, price), mulMoney(matched, lot.price));
        const holdingDays = Math.max(0, Math.floor((sellMs - lot.timestampMs) / MS_PER_DAY));
        cfg.onRealized(key, gain, holdingDays, lot.dateStr, txDateStr);
      }
      lot.quantity = Math.max(0, +(lot.quantity - matched).toFixed(qtyPrecision));
      unfilled = Math.max(0, +(unfilled - matched).toFixed(qtyPrecision));
      if (lot.quantity <= epsilon) lots.shift();
    }

    if (unfilled > epsilon && inSelectedFy && cfg.unmatchedCostRatio != null) {
      const saleProceeds = mulMoney(unfilled, price);
      cfg.onRealized(key, subMoney(saleProceeds, mulMoney(saleProceeds, cfg.unmatchedCostRatio)), 0, undefined, txDateStr);
    }
  }

  for (const [k, lots] of inventory.entries()) {
    if (lots.length > 0) {
      openBuyDateByKey.set(k, lots[0].dateStr);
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
  const buyDateStr = toIsoDateOnly(p.verifiedBuyDate, p.fallbackIso);
  const diffDays = Math.max(0, Math.floor((p.nowMs - Date.parse(buyDateStr)) / MS_PER_DAY));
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

  const [savedOverride, initialAutoRecord] = await Promise.all([
    explicitOverride !== undefined ? Promise.resolve(null) : loadSavedRuleOverrideForYear(userId, assessmentYear),
    getCachedAutoTaxRecord(assessmentYear),
  ]);

  let autoRecord = initialAutoRecord;
  if (
    !autoRecord &&
    explicitOverride === undefined &&
    process.env.NODE_ENV !== "test" &&
    (process.env.TAX_RULES_FEED_URL || process.env.GEMINI_API_KEY)
  ) {
    autoRecord = await checkAndAutoUpdateTaxRules({ assessmentYear });
  }

  const override = explicitOverride !== undefined ? explicitOverride : savedOverride ?? autoRecord?.override ?? null;
  const preset = resolveTaxYearPreset(assessmentYear, override);
  const rules = preset.rules;
  const { financialYear, start: fyStart, end: fyEnd } = getFiscalYearDateRange(preset.assessmentYear);

  const [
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
  ] = await Promise.all([
    supabaseAdmin
      .from("stock_holdings")
      .select("id, symbol, quantity, avg_buy_price, current_price, created_at")
      .eq("user_id", userId),
    supabaseAdmin
      .from("mutual_fund_holdings")
      .select("*")
      .eq("user_id", userId),
    supabaseAdmin
      .from("bond_holdings")
      .select("id, name, isin, quantity, avg_buy_price, current_price, invested_amount, created_at")
      .eq("user_id", userId),
    supabaseAdmin
      .from("bullion_holdings")
      .select("id, metal, weight_grams, total_buy_price, current_rate_per_gram, created_at")
      .eq("user_id", userId),
    supabaseAdmin
      .from("stock_transactions")
      .select("symbol, type, quantity, price, transaction_date, created_at")
      .eq("user_id", userId)
      .order("transaction_date", { ascending: true }),
    supabaseAdmin
      .from("mutual_fund_transactions")
      .select("scheme_code, scheme_name, type, units, nav, transaction_date, created_at")
      .eq("user_id", userId)
      .order("transaction_date", { ascending: true }),
    supabaseAdmin
      .from("bond_transactions")
      .select("isin, type, quantity, price, transaction_date, created_at")
      .eq("user_id", userId)
      .order("transaction_date", { ascending: true }),
    supabaseAdmin
      .from("bullion_transactions")
      .select("metal, type, weight_grams, price_per_gram, transaction_date, created_at")
      .eq("user_id", userId)
      .order("transaction_date", { ascending: true }),
    supabaseAdmin
      .from("fno_trades")
      .select("pnl, trade_date, created_at")
      .eq("user_id", userId)
      .order("trade_date", { ascending: true }),
    supabaseAdmin
      .from("crypto_trades")
      .select("symbol, is_buyer, side, qty, price, executed_at, created_at")
      .eq("user_id", userId)
      .order("executed_at", { ascending: true }),
  ]);

  const nowMs = Date.now();
  const fallbackIso = new Date(nowMs).toISOString().split("T")[0];

  const mfProvenanceByCode = new Map<string, MfProvenanceInfo>();
  for (const fund of (mfRes.data || []) as Array<Record<string, unknown>>) {
    const prov = evaluateMfProvenance(fund, fallbackIso);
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

  const openStockBuyDate = processFifoRealized({
    rows: stockTxRes.data,
    fyStart,
    fyEnd,
    fallbackIso,
    unmatchedCostRatio: 0.85,
    getKey: (tx) => (tx.symbol || "").trim().toUpperCase(),
    getSide: (tx) => {
      const t = (tx.type || "").toUpperCase();
      return t === "BUY" ? "BUY" : t === "SELL" ? "SELL" : "SKIP";
    },
    getQty: (tx) => Number(tx.quantity || 0),
    getPrice: (tx) => Number(tx.price || 0),
    getRawDate: (tx) => tx.transaction_date || tx.created_at,
    onRealized: (_sym, gain, days) => {
      if (days >= rules.equity.ltcgThresholdDays) equityLtcgGain = addMoney(equityLtcgGain, gain);
      else equityStcgGain = addMoney(equityStcgGain, gain);
    },
  });

  const openMfBuyDate = processFifoRealized({
    rows: mfTxRes.data,
    fyStart,
    fyEnd,
    fallbackIso,
    getKey: (tx) => (tx.scheme_code || tx.scheme_name || "").trim().toUpperCase(),
    getSide: (tx) => {
      const t = (tx.type || "").toUpperCase();
      if (t === "BUY" || t === "SIP" || t === "PURCHASE") return "BUY";
      if (t === "SELL" || t === "REDEEM" || t === "SWP") return "SELL";
      return "SKIP";
    },
    getQty: (tx) => Number(tx.units || 0),
    getPrice: (tx) => Number(tx.nav || 0),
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
  });

  const openBullionBuyDate = processFifoRealized({
    rows: bullionTxRes.data,
    fyStart,
    fyEnd,
    fallbackIso,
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
  });

  const openBondBuyDate = processFifoRealized({
    rows: bondTxRes.data,
    fyStart,
    fyEnd,
    fallbackIso,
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

  for (const s of (stocksRes.data || []) as Array<Record<string, unknown>>) {
    const qty = Number(s.quantity || 0);
    const sym = String(s.symbol || "").trim().toUpperCase();
    const verifiedBuy = (s.purchase_date as string | undefined) || openStockBuyDate.get(sym) || null;
    pushResult(
      buildHarvestingOpportunity({
        id: String(s.id),
        symbol: String(s.symbol),
        assetClass: "equity",
        verifiedBuyDate: verifiedBuy,
        invested: mulMoney(qty, Number(s.avg_buy_price || 0)),
        currentValue: mulMoney(qty, Number(s.current_price || s.avg_buy_price || 0)),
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
    const prov = mfProvenanceByCode.get(code) || evaluateMfProvenance(fund, fallbackIso);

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

    const verifiedBuy = (fund.purchase_date as string | undefined) || openMfBuyDate.get(code) || null;
    if (!verifiedBuy) {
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
        reason: "HOLDING_PERIOD_UNVERIFIED_POTENTIAL_ONLY",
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
    const diffDays = Math.max(0, Math.floor((nowMs - Date.parse(toIsoDateOnly(verifiedBuy, fallbackIso))) / MS_PER_DAY));
    const gainType: "LTCG" | "STCG" = outcome.isLtcg ? "LTCG" : "STCG";
    const savings = roundMoney(mulMoney(loss, outcome.taxRate));
    const opp: TaxHarvestingOpportunity = {
      id: String(fund.id),
      symbol: String(fund.scheme_name),
      assetClass: isEquityBucket ? "mutual_fund" : "debt_fund",
      buyDate: toIsoDateOnly(verifiedBuy, fallbackIso),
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

  for (const bul of (bullionRes.data || []) as Array<Record<string, unknown>>) {
    const invested = Number(bul.total_buy_price || 0);
    const curRate = Number(bul.current_rate_per_gram || 0);
    const metalKey = String(bul.metal || "GOLD").trim().toUpperCase();
    const verifiedBuy = (bul.purchase_date as string | undefined) || openBullionBuyDate.get(metalKey) || null;
    pushResult(
      buildHarvestingOpportunity({
        id: String(bul.id),
        symbol: `${bul.metal || "Gold"} Bullion`,
        assetClass: "bullion",
        verifiedBuyDate: verifiedBuy,
        invested,
        currentValue: curRate > 0 ? mulMoney(Number(bul.weight_grams || 0), curRate) : invested,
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
    const qty = Number(bond.quantity || 1);
    const avgPrice = Number(bond.avg_buy_price || 1000);
    const curPrice = Number(bond.current_price) > 0 ? Number(bond.current_price) : avgPrice;
    const isinKey = String(bond.isin || "").trim().toUpperCase();
    const verifiedBuy = (bond.purchase_date as string | undefined) || (isinKey ? openBondBuyDate.get(isinKey) : null) || null;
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
    const dt = toIsoDateOnly(trade.trade_date || trade.created_at, fallbackIso);
    if (dt >= fyStart && dt <= fyEnd && trade.pnl != null) {
      fnoIncome = addMoney(fnoIncome, Number(trade.pnl) || 0);
    }
  }

  processFifoRealized({
    rows: cryptoTradesRes.data,
    fyStart,
    fyEnd,
    fallbackIso,
    qtyPrecision: 8,
    epsilon: 0.00000001,
    unmatchedCostRatio: 0.9,
    getKey: (t) => (t.symbol || "").trim().toUpperCase(),
    getSide: (t) => (t.is_buyer === true || (t.side || "").toUpperCase() === "BUY" ? "BUY" : "SELL"),
    getQty: (t) => Number(t.qty || 0),
    getPrice: (t) => Number(t.price || 0),
    getRawDate: (t) => t.executed_at || t.created_at,
    onRealized: (_sym, gain) => {
      if (gain > 0) cryptoGain = addMoney(cryptoGain, gain);
      else cryptoLosses = addMoney(cryptoLosses, Math.abs(gain));
    },
  });

  // Section 70 & 71 STCL -> LTCG intra-head offset
  let adjustedEquityLtcg = equityLtcgGain;
  let adjustedEquityStcg = equityStcgGain;
  if (adjustedEquityStcg < 0 && adjustedEquityLtcg > 0) {
    const offset = Math.min(Math.abs(adjustedEquityStcg), adjustedEquityLtcg);
    adjustedEquityLtcg = subMoney(adjustedEquityLtcg, offset);
    adjustedEquityStcg = addMoney(adjustedEquityStcg, offset);
  }

  const ltcgExemption = rules.equity.ltcgExemptionLimit;
  const equityLtcgTaxable = Math.max(0, subMoney(adjustedEquityLtcg, ltcgExemption));
  const equityLtcgTax = roundMoney(mulMoney(equityLtcgTaxable, rules.equity.ltcgRate));
  const equityStcgTax = roundMoney(mulMoney(Math.max(0, adjustedEquityStcg), rules.equity.stcgRate));

  const nonEquityLtcgGain = addMoney(nonEquityLtcg12_5Gain, nonEquityLtcgIndexedGain);
  const nonEquityLtcgTax = addMoney(
    roundMoney(mulMoney(Math.max(0, nonEquityLtcg12_5Gain), 0.125)),
    roundMoney(mulMoney(Math.max(0, nonEquityLtcgIndexedGain), 0.2))
  );
  const debtTax = roundMoney(mulMoney(Math.max(0, debtGain), slabRate));
  const bullionLtcgTax = roundMoney(mulMoney(Math.max(0, bullionLtcgGain), rules.bullion.ltcgRate));
  const bullionStcgTax = roundMoney(mulMoney(Math.max(0, bullionStcgGain), slabRate));
  const bondsLtcgTax = roundMoney(mulMoney(Math.max(0, bondsLtcgGain), rules.bondsListed.ltcgRate));
  const bondsStcgTax = roundMoney(mulMoney(Math.max(0, bondsStcgGain), slabRate));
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

  const ltcgPct = +(rules.equity.ltcgRate * 100).toFixed(2);
  const stcgPct = +(rules.equity.stcgRate * 100).toFixed(2);
  const advice: string[] = [];
  if (equityLtcgTaxable > 0) {
    advice.push(
      `Equity LTCG exceeds the Section 112A ₹${ltcgExemption.toLocaleString("en-IN")} exemption limit by ₹${equityLtcgTaxable.toLocaleString("en-IN")}. You have an estimated ${ltcgPct}% tax liability of ₹${equityLtcgTax.toLocaleString("en-IN")}.`
    );
  } else if (equityLtcgGain > 0) {
    const remainingExemption = Math.max(0, subMoney(ltcgExemption, equityLtcgGain));
    advice.push(
      `You have ₹${remainingExemption.toLocaleString("en-IN")} of tax-exempt Equity LTCG room available under Section 112A for AY ${preset.assessmentYear}.`
    );
  }
  if (equityStcgGain > 0) {
    advice.push(
      `You have ₹${equityStcgGain.toLocaleString("en-IN")} in taxable STCG (taxed at ${stcgPct}% under Section 111A). You can harvest available short-term losses to directly neutralize this liability.`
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
  if (reviewRequiredOpportunities.length > 0 || reviewRequiredRealizedTrades.length > 0) {
    advice.push(
      `Review Required: ${reviewRequiredOpportunities.length} unrealized holding(s) and ${reviewRequiredRealizedTrades.length} realized MF trade(s) lack verified AMFI/RTA metadata or purchase dates and were excluded from confirmed tax calculations.`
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
    },
    harvestingOpportunities,
    potentialUnverifiedOpportunities,
    reviewRequiredOpportunities,
    reviewRequiredRealizedTrades,
    totalHarvestableLoss: roundMoney(totalHarvestableLoss),
    totalPotentialTaxSavings: roundMoney(totalPotentialTaxSavings),
    ...(autoRecord
      ? {
          autoUpdateStatus: {
            source: autoRecord.source,
            checkedAt: autoRecord.checkedAt,
            updated: autoRecord.updated,
            citations: autoRecord.citations,
          },
        }
      : {}),
    advice,
  };
}

export const GET = createApiRoute({
  rateLimit: { limit: 60, windowSeconds: 60 },
  handler: async ({ userId, query }) => {
    const rawSlab = query.get("slab");
    return computeTaxAnalysis(userId!, query.get("ay"), rawSlab ? parseFloat(rawSlab) : 0.3);
  },
});

export const POST = createApiRoute({
  rateLimit: { limit: 60, windowSeconds: 60 },
  schema: PostTaxAnalysisSchema,
  handler: async ({ userId, body, query }) => {
    const slab = body.taxSlabRate ?? (query.get("slab") ? parseFloat(query.get("slab")!) : 0.3);
    return computeTaxAnalysis(
      userId!,
      body.assessmentYear || query.get("ay"),
      slab,
      body.customRulesOverride
    );
  },
});
