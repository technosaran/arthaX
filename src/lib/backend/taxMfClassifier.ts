import {
  CanonicalMfCategory,
  isValidCalendarIsoDate,
} from "@/utils/mfMetadataVerifier";
import type { TaxRuleSet } from "@/utils/taxRules";

const MS_PER_DAY = 1000 * 60 * 60 * 24;
const SEC_50AA_EFFECTIVE_DATE = "2023-04-01";
const FINANCE_ACT_2024_EFFECTIVE_DATE = "2024-07-23";
const SEC_50AA_AMENDMENT_EFFECTIVE_DATE = "2025-04-01";

export function parseStrictIsoDateOnly(raw: string | null | undefined): string | null {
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

export function classifyMfOutcome(params: {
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
