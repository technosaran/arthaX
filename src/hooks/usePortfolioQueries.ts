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
    cryptoGain: number;
    cryptoLosses: number;
    cryptoTax: number;
    fnoIncome: number;
    fnoTax: number;
    totalRealizedGains: number;
    totalEstimatedTax: number;
  };
  harvestingOpportunities: Array<{
    id: string;
    symbol: string;
    assetClass: "equity" | "mutual_fund" | "debt_fund" | "bullion" | "crypto";
    buyDate: string;
    investedAmount: number;
    currentValue: number;
    unrealizedLoss: number;
    holdingPeriodMonths: number;
    gainType: "LTCG" | "STCG" | "VDA_LOSS_UNOFFSETTABLE";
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
 * Shared TanStack Query hook for `/api/v1/analytics` so DashboardSection and
 * WealthIntelligencePanel deduplicate concurrent analytics requests.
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

export interface PassiveIncomeSummaryData {
  monthlyEquivalent?: number;
  expectedAnnualRunRate?: {
    estimatedMonthlyAverage?: number;
  };
  [key: string]: unknown;
}

export function usePassiveIncomeQuery(enabled = true) {
  const { user } = useAuth();
  return useQuery<PassiveIncomeSummaryData | null>({
    queryKey: ["passive_income", user?.id],
    queryFn: async () => {
      const res = await fetch("/api/v1/wealth/passive-income");
      if (!res.ok) return null;
      const json = await readJsonSafe<{ data?: PassiveIncomeSummaryData }>(res);
      return json?.data ?? null;
    },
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

export function useRunwayForecastQuery(input: RunwayForecastInput | null, enabled = true) {
  const { user } = useAuth();
  return useQuery<RunwayForecastResponse | null>({
    queryKey: runwayQueryKey(user?.id, input),
    queryFn: () => (input ? fetchRunwayForecast(input) : Promise.resolve(null)),
    enabled: !!user && !!input && enabled,
    staleTime: 60 * 1000,
  });
}

export interface WealthForecastMilestoneHorizon {
  year: number;
  base_nominal: number;
  base_real_inflation_adjusted: number;
  best_nominal: number;
  adverse_nominal: number;
}

export interface MonteCarloBandPoint {
  year: number;
  p10_nominal: number;
  p25_nominal: number;
  p50_median_nominal: number;
  p75_nominal: number;
  p90_nominal: number;
  p50_median_real: number;
}

export interface WealthForecastResponse {
  currency?: string;
  summary?: {
    current_net_worth?: number;
    base_case_end_nominal?: number;
    base_case_end_real?: number;
    best_case_end_nominal?: number;
    adverse_case_end_nominal?: number;
  };
  milestone_horizons?: Record<string, WealthForecastMilestoneHorizon>;
  monte_carlo_bands?: MonteCarloBandPoint[];
  assumptions?: Record<string, unknown>;
  assumptions_vs_historical?: {
    return_model?: string;
    expected_annual_return_pct?: number;
    assumed_annual_volatility_pct?: number;
    assumed_inflation_pct?: number;
    simulations?: number;
    is_assumption_driven?: boolean;
    historical_backtest_used?: boolean;
  };
  data_classification?: string;
  provenance?: CalculationProvenancePayload;
  [key: string]: unknown;
}

export function useWealthForecastQuery(
  input: {
    current_net_worth: number;
    monthly_investment: number;
    annual_return_pct?: number;
    annual_volatility_pct?: number;
    inflation_pct?: number;
    horizon_years?: number;
    num_simulations?: number;
  } | null,
  enabled = true
) {
  const { user } = useAuth();
  return useQuery<WealthForecastResponse | null>({
    queryKey: [
      "wealth_forecast",
      user?.id,
      input ? Math.round(input.current_net_worth) : 0,
      input ? Math.round(input.monthly_investment) : 0,
      input?.annual_return_pct ?? 12,
      input?.annual_volatility_pct ?? 15,
      input?.inflation_pct ?? 6,
      input?.horizon_years ?? 10,
    ],
    queryFn: async () => {
      if (!input) return null;
      const res = await fetch("/api/v1/calculations/wealth-forecast", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          current_net_worth: input.current_net_worth,
          monthly_investment: Math.max(0, input.monthly_investment),
          base_return_pct: input.annual_return_pct ?? 12,
          annual_volatility_pct: input.annual_volatility_pct ?? 15,
          inflation_pct: input.inflation_pct ?? 6,
          horizon_years: input.horizon_years ?? 10,
          num_simulations: input.num_simulations ?? 500,
        }),
      });
      if (!res.ok) return null;
      const json = await readJsonSafe<Record<string, unknown>>(res);
      if (!json) return null;
      const inner = (json.data as Record<string, unknown>) || (json.result as Record<string, unknown>) || json;
      return {
        ...inner,
        provenance: (json.provenance as CalculationProvenancePayload) || (inner.provenance as CalculationProvenancePayload),
      } as WealthForecastResponse;
    },
    enabled: !!user && !!input && enabled,
    staleTime: 60 * 1000,
  });
}

export interface PortfolioRiskResponse {
  currency?: string;
  portfolio_value?: string;
  holdings_count?: number;
  active_holdings_count?: number;
  concentration_risk?: {
    holding_weights?: Array<{ symbol: string; asset_class?: string; current_value?: string; weight_pct: number }>;
    hhi?: number;
    effective_n?: number;
    top_1_concentration_pct?: number;
    top_3_concentration_pct?: number;
    diversification_grade?: string;
    warning_messages?: string[];
    sector_concentration?: {
      sectors?: Array<{ sector: string; current_value?: string; weight_pct: number }>;
      sector_hhi?: number;
      unspecified_weight_pct?: number;
      metadata_complete?: boolean;
    };
  };
  risk_adjusted_metrics?: {
    metrics_available?: boolean;
    reason?: string | null;
    observation_count?: number;
    periods_per_year?: number;
    risk_free_rate?: number;
    annualized_return_pct?: number | null;
    annualized_volatility_pct?: number | null;
    sharpe_ratio?: number | null;
    sortino_ratio?: number | null;
    max_drawdown_pct?: number | null;
    max_drawdown_peak_date?: string | null;
    max_drawdown_trough_date?: string | null;
    calmar_ratio?: number | null;
    historical_var_95_pct?: number | null;
    cvar_95_pct?: number | null;
  };
  mutual_fund_overlap?: {
    fund_count?: number;
    redundant_pair_count?: number;
    pairs?: Array<{ scheme_a: string; scheme_b: string; overlap_score_pct: number; same_category: boolean; same_amc: boolean }>;
    methodology?: string;
    requires_constituent_holdings_for_exact_overlap?: boolean;
  };
  benchmark_comparison?: {
    available?: boolean;
    portfolio_annualized_return_pct?: number | null;
    reference_benchmarks?: Array<{ id: string; name: string; annual_cagr_pct: number; excess_return_pct: number | null }>;
    source_disclosure?: string;
  };
  provenance?: CalculationProvenancePayload;
  [key: string]: unknown;
}

export function usePortfolioRiskQuery(
  payload: Record<string, unknown> | null,
  enabled = true
) {
  const { user } = useAuth();
  return useQuery<PortfolioRiskResponse | null>({
    queryKey: ["portfolio_risk", user?.id, payload ? JSON.stringify(payload) : null],
    queryFn: async () => {
      if (!payload) return null;
      const res = await fetch("/api/v1/calculations/portfolio-risk", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) return null;
      const json = await readJsonSafe<Record<string, unknown>>(res);
      if (!json) return null;
      const inner = (json.data as Record<string, unknown>) || (json.result as Record<string, unknown>) || json;
      return {
        ...inner,
        provenance: (json.provenance as CalculationProvenancePayload) || (inner.provenance as CalculationProvenancePayload),
      } as PortfolioRiskResponse;
    },
    enabled: !!user && !!payload && enabled,
    staleTime: 60 * 1000,
  });
}

export { useQueryClient };
