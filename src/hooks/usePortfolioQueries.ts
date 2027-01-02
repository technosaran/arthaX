"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/context/AuthContext";
import { readJsonSafe } from "@/utils/apiClient";
import { getCurrentMonthYear } from "@/utils/monthUtils";
import {
  TaxRuleOverride,
  TaxRuleOverridesMap,
  TaxRuleSet,
  TaxYearPreset,
  getCurrentIndianAssessmentYear,
} from "@/utils/taxRules";

export interface TaxAnalysisData {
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
    fnoIncome: number;
    fnoTax: number;
    totalRealizedGains: number;
    totalEstimatedTax: number;
  };
  harvestingOpportunities: Array<{
    id: string;
    symbol: string;
    assetClass: "equity" | "mutual_fund" | "debt_fund" | "bullion";
    buyDate: string;
    investedAmount: number;
    currentValue: number;
    unrealizedLoss: number;
    holdingPeriodMonths: number;
    gainType: "LTCG" | "STCG";
    potentialTaxSavings: number;
    effectiveTaxRate: number;
    recommendation: string;
  }>;
  totalHarvestableLoss: number;
  totalPotentialTaxSavings: number;
  autoUpdateStatus?: {
    source: "feed" | "gemini_search" | "builtin";
    checkedAt: string;
    updated: boolean;
    approvalStatus?: "BUILTIN" | "PENDING_APPROVAL";
    requiresApproval?: boolean;
    autoActivated?: boolean;
    rulesVersion?: string;
    statuteReference?: string;
    citations?: string[];
    authoritativeCitations?: string[];
    proposedOverride?: TaxRuleOverride | null;
  };
  dividendAndInterestSummary?: {
    dividendIncomeFy: number;
    interestAndCouponIncomeFy: number;
    fdEstimatedAnnualInterest: number | null;
    fdInterestStatus?: "CALCULATED" | "NO_ACTIVE_FDS" | "UNAVAILABLE";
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
  advice: string[];
}

export interface TaxRulesConfigResponse {
  currentAssessmentYear: string;
  currentPreset?: TaxYearPreset & { isCustomized: boolean };
  overrides: TaxRuleOverridesMap;
  autoUpdateStatus?: {
    assessmentYear: string;
    financialYear: string;
    source: "feed" | "gemini_search" | "builtin";
    checkedAt: string;
    updated: boolean;
    approvalStatus?: "BUILTIN" | "PENDING_APPROVAL";
    requiresApproval?: boolean;
    autoActivated?: boolean;
    rulesVersion: string;
    statuteReference: string;
    citations?: string[];
    authoritativeCitations?: string[];
    proposedOverride?: TaxRuleOverride | null;
  } | null;
  dbPersistenceAvailable: boolean;
}

export interface TaxRegimeComparisonData {
  assessmentYear: string;
  financialYear: string;
  rulesVersion?: string;
  taxRulesVersion?: string;
  statuteReference?: string;
  recommendedRegime: "NEW_REGIME" | "OLD_REGIME" | "EQUAL";
  savingsAmount: number;
  advice?: string;
  newRegime: {
    grossIncome: number;
    standardDeduction: number;
    corporateNpsDeduction: number;
    taxableIncome: number;
    baseIncomeTax: number;
    section87aRebate: number;
    section87aMarginalRelief: number;
    surchargeMarginalRelief?: number;
    effectiveRatePercent?: number;
    taxAfterRebate: number;
    surcharge: number;
    cess: number;
    totalTax: number;
  };
  oldRegime: {
    grossIncome: number;
    standardDeduction: number;
    corporateNpsDeduction: number;
    totalDeductions: number;
    taxableIncome: number;
    baseIncomeTax: number;
    section87aRebate: number;
    surchargeMarginalRelief?: number;
    effectiveRatePercent?: number;
    taxAfterRebate: number;
    surcharge: number;
    cess: number;
    totalTax: number;
  };
}

/**
 * Modern TanStack Query hooks replacing manual useEffect / useState boilerplate.
 */
export function useTaxAnalysisQuery(
  assessmentYear: string = getCurrentIndianAssessmentYear(),
  taxSlabRate: number = 0.30,
  customRulesOverride?: TaxRuleOverride | null
) {
  const { user } = useAuth();
  const hasOverride = Boolean(customRulesOverride && Object.keys(customRulesOverride).length > 0);

  return useQuery<TaxAnalysisData>({
    queryKey: ["tax_analysis", user?.id, assessmentYear, taxSlabRate, customRulesOverride ?? null],
    queryFn: async () => {
      const res = hasOverride
        ? await fetch("/api/v1/analytics/tax", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              assessmentYear,
              taxSlabRate,
              customRulesOverride,
            }),
          })
        : await fetch(
            `/api/v1/analytics/tax?ay=${encodeURIComponent(assessmentYear)}&slab=${taxSlabRate}`,
            {
              headers: { "Content-Type": "application/json" },
            }
          );
      if (!res.ok) {
        throw new Error("Failed to fetch tax simulation analysis");
      }
      const json = await res.json();
      return json.data as TaxAnalysisData;
    },
    enabled: !!user,
    staleTime: 60 * 1000,
  });
}

export function useTaxRulesConfigQuery() {
  const { user } = useAuth();

  return useQuery<TaxRulesConfigResponse>({
    queryKey: ["tax_rules_config", user?.id],
    queryFn: async () => {
      const res = await fetch("/api/v1/analytics/tax/rules", {
        headers: { "Content-Type": "application/json" },
      });
      if (!res.ok) {
        throw new Error("Failed to fetch user tax rule overrides");
      }
      const json = await res.json();
      return json.data as TaxRulesConfigResponse;
    },
    enabled: !!user,
    staleTime: 5 * 60 * 1000,
  });
}

export interface AnalyticsSnapshotData {
  portfolio?: {
    totalAssets?: number;
    netWorth?: number;
    breakdown?: {
      stocks?: number;
      mutualFunds?: number;
      bonds?: number;
      bullion?: number;
      totalInvestments?: number;
    };
  };
  netWorthHistory?: Array<{
    date: string;
    netWorth: number;
    totalAssets: number;
    totalLiabilities: number;
    month?: string;
    label?: string;
    fullLabel?: string;
    value?: number;
  }>;
  budgetStatus?: Array<{
    category: string;
    budgeted: number;
    spent: number;
    remaining: number;
    percent: number;
    isOverBudget: boolean;
  }>;
  categoryBreakdown?: Array<{
    category: string;
    amount: number;
    percentage: number;
    count: number;
  }>;
  monthlyCashFlow?: {
    totalIncome?: number;
    totalExpense?: number;
    netSavings?: number;
    savingsRatePercent?: number;
  };
  velocity?: {
    dailyAverageSpend?: number;
    projectedMonthEndExpense?: number;
  };
  monthlyCashFlowHistory?: Array<{ month: string; income: number; expenses: number }>;
  debtAndCreditSummary?: {
    monthlyEmiObligations?: number;
    creditLimit?: number;
    creditUsed?: number;
  };
  valuationMetadata?: {
    isPartialFallback?: boolean;
  };
  truthMetadata?: {
    dataQualityClassification?: string;
    staleWarnings?: string[];
    degradedSources?: string[];
  };
  [key: string]: unknown;
}

export function analyticsQueryKey(userId: string | undefined, month?: string) {
  return ["portfolio_analytics", userId, month || getCurrentMonthYear()] as const;
}

export async function fetchAnalyticsSnapshot(
  month?: string,
  forceRefresh = false
): Promise<AnalyticsSnapshotData | null> {
  const targetMonth = month || getCurrentMonthYear();
  const res = await fetch(
    `/api/v1/analytics?month=${encodeURIComponent(targetMonth)}${forceRefresh ? "&refresh=true" : ""}`
  );
  if (!res.ok) return null;
  const json = await readJsonSafe<{ data?: AnalyticsSnapshotData }>(res);
  return json?.data ?? null;
}

/**
 * Shared TanStack Query hook for `/api/v1/analytics` so multiple sections
 * deduplicate concurrent analytics requests.
 */
export function useAnalyticsQuery(month?: string, enabled = true) {
  const { user } = useAuth();
  const targetMonth = month || getCurrentMonthYear();

  return useQuery<AnalyticsSnapshotData | null>({
    queryKey: analyticsQueryKey(user?.id, targetMonth),
    queryFn: () => fetchAnalyticsSnapshot(targetMonth, false),
    enabled: !!user && enabled,
    staleTime: 60 * 1000,
  });
}

export interface RunwayForecastInput {
  liquid_cash: number;
  monthly_expenses: number[];
  monthly_income?: number[];
  recurring_monthly_commitments?: number;
}

export interface RunwayForecastResponse {
  runway_months: number;
  average_monthly_burn: number;
  status: string;
  burn_trend: string;
  provenance?: CalculationProvenancePayload;
  [key: string]: unknown;
}

export interface CalculationProvenancePayload {
  calculation_id?: string;
  formula_version?: string;
  authoritative_engine?: string;
  currency?: string;
  rounding_policy?: string;
  calculated_at?: string;
  source_timestamp?: string;
  inputs?: Record<string, unknown>;
  explanation?: Record<string, unknown> | string;
}

export function runwayQueryKey(userId: string | undefined, input: RunwayForecastInput | null) {
  return [
    "forecast_runway",
    userId,
    input ? Math.round(input.liquid_cash * 100) : null,
    input?.monthly_expenses?.map((v) => Math.round(v * 100)).join(",") ?? "",
    input?.monthly_income?.map((v) => Math.round(v * 100)).join(",") ?? "",
    input?.recurring_monthly_commitments ?? 0,
  ] as const;
}

export async function fetchRunwayForecast(
  input: RunwayForecastInput
): Promise<RunwayForecastResponse | null> {
  const res = await fetch("/api/v1/calculations/forecast/runway", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) return null;
  const json = await readJsonSafe<Record<string, unknown>>(res);
  if (!json) return null;
  const rData = (json.result as Record<string, unknown>) || json;
  if (rData.runway_months === undefined) return null;
  return {
    ...rData,
    runway_months: Number(rData.runway_months || 0),
    average_monthly_burn: Number(rData.average_monthly_burn || 0),
    status: String(rData.status || "healthy"),
    burn_trend: String(rData.burn_trend || "stable"),
    provenance: (json.provenance as CalculationProvenancePayload) || undefined,
  };
}

export { useQueryClient };
