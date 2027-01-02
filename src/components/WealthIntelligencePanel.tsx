"use client";

import { useEffect, useState, useCallback, useMemo, memo } from "react";
import {
  Activity,
  CalendarClock,
  SlidersHorizontal,
  ShieldAlert,
  Upload,
  TrendingUp,
  PieChart,
  CalendarDays,
  Repeat,
  Sparkles,
  Info,
} from "lucide-react";
import { Button } from "@/components/ui/Button";
import { formatINRClean } from "@/utils/money";
import { readJsonSafe } from "@/utils/apiClient";
import { getCurrentMonthYear } from "@/utils/monthUtils";
import {
  useAnalyticsQuery,
  usePassiveIncomeQuery,
  type CalculationProvenancePayload,
} from "@/hooks/usePortfolioQueries";
import StatementUploadModal from "@/components/StatementUploadModal";
import { WealthForecastTab } from "@/components/intelligence/WealthForecastTab";
import { PortfolioRiskTab } from "@/components/intelligence/PortfolioRiskTab";
import { ReconciliationCentreTab } from "@/components/intelligence/ReconciliationCentreTab";
import { CalculationExplainabilityDrawer } from "@/components/intelligence/CalculationExplainabilityDrawer";

interface WealthIntelligencePanelProps {
  liquidCash: number;
  totalAssets: number;
  totalLiabilities: number;
  monthlyIncome: number;
  monthlyExpense: number;
  investmentsTotal: number;
  onRefreshDashboard?: () => void;
}

type PanelTab = "health" | "forecast" | "risk" | "cashflow" | "simulator" | "calendar" | "recurring" | "reconciliation" | "ai";

interface CalendarEventItem {
  id: string;
  date: string;
  category: string;
  title: string;
  amount: number | null;
  classification: string;
  source: string;
  frequency?: string;
}

interface RecurringPredictItem {
  merchant_key: string;
  title: string;
  category: string;
  cadence: string;
  typical_amount: number;
  monthly_equivalent_burn: number;
  next_expected_date: string;
  due_within_horizon: boolean;
  is_already_tracked: boolean;
  confidence: number;
}

interface RecurringPredictData {
  subscriptions_detected: number;
  untracked_count: number;
  estimated_monthly_recurring_burn: number;
  upcoming_horizon_total: number;
  items: RecurringPredictItem[];
}

interface HealthData {
  overall_score: number | null;
  grade: string;
  data_completeness_pct: number;
  passive_income_ratio_pct?: number | null;
  methodology?: string;
  components: Array<{
    key: string;
    label: string;
    weight: number;
    score: number | null;
    metric_value: number | null;
    metric_unit: string;
    status: string;
    explanation: string;
  }>;
  positive_drivers: string[];
  negative_drivers: string[];
  action_items: string[];
}

interface CashflowData {
  horizons: Array<{
    horizon_days: number;
    expected_income: number;
    total_projected_outflows: number;
    projected_net_cashflow: number;
    projected_cash_balance: number;
    status: string;
  }>;
  shortfall_warnings: string[];
}

interface ScenarioData {
  scenario_classification?: string;
  baseline: {
    immediate_net_worth: number;
    monthly_surplus: number;
    emergency_runway_months: number | null;
    projected_horizon_net_worth: number;
    real_horizon_net_worth?: number;
  };
  simulated: {
    immediate_net_worth: number;
    monthly_surplus: number;
    emergency_runway_months: number | null;
    projected_horizon_net_worth: number;
    real_horizon_net_worth?: number;
    stressed_inflation_pct?: number;
    cash_shortfall_requiring_liquidation: number;
  };
  delta: {
    immediate_net_worth_delta: number;
    horizon_net_worth_delta: number;
    real_horizon_net_worth_delta?: number;
    monthly_surplus_delta: number;
  };
  stress_impacts?: {
    real_estate_delta: number;
    fx_delta: number;
    bond_rate_delta: number;
    monthly_emi_delta: number;
  };
  scenario_bands?: {
    optimistic: { annual_return_pct: number; inflation_pct: number; projected_horizon_net_worth: number; real_horizon_net_worth: number };
    base: { annual_return_pct: number; inflation_pct: number; projected_horizon_net_worth: number; real_horizon_net_worth: number };
    pessimistic: { annual_return_pct: number; inflation_pct: number; projected_horizon_net_worth: number; real_horizon_net_worth: number };
  };
}

export default memo(function WealthIntelligencePanel({
  liquidCash,
  totalAssets,
  totalLiabilities,
  monthlyIncome,
  monthlyExpense,
  investmentsTotal,
  onRefreshDashboard,
}: WealthIntelligencePanelProps) {
  const [activeTab, setActiveTab] = useState<PanelTab>("health");
  const [uploadOpen, setUploadOpen] = useState(false);
  const [provenanceDrawer, setProvenanceDrawer] = useState<{
    open: boolean;
    title: string;
    provenance: CalculationProvenancePayload | null | undefined;
  }>({ open: false, title: "", provenance: null });
  const currentMonthYear = useMemo(() => getCurrentMonthYear(), []);
  const { data: analyticsData } = useAnalyticsQuery(currentMonthYear);
  const { data: passiveIncomeData } = usePassiveIncomeQuery();
  const [aiQuestion, setAiQuestion] = useState("");
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [aiThreadId, setAiThreadId] = useState<string | null>(null);
  const [aiThreads, setAiThreads] = useState<Array<{ id: string; title: string; updated_at: string }>>([]);
  const [aiThreadMessages, setAiThreadMessages] = useState<Array<{ id: string; role: string; content: string; created_at: string }>>([]);
  const [aiResult, setAiResult] = useState<{
    answer: string;
    threadId?: string | null;
    sources?: Array<{ id: string; title: string; source: string }>;
    simulation?: {
      scenarioLabel?: string;
      classification?: string;
      assumptions?: string[];
      missingInformation?: string[];
      baseline?: { immediate_net_worth?: number };
      simulated?: { immediate_net_worth?: number; monthly_surplus?: number };
      delta?: { immediate_net_worth_delta?: number; horizon_net_worth_delta?: number };
    } | null;
  } | null>(null);

  const loadAiThreads = useCallback(async () => {
    try {
      const res = await fetch("/api/v1/ai/history");
      const json = (await readJsonSafe(res)) as { data?: { threads?: Array<{ id: string; title: string; updated_at: string }> } } | null;
      if (res.ok && json?.data?.threads) {
        setAiThreads(json.data.threads);
      }
    } catch {
      // Non-fatal
    }
  }, []);

  const selectAiThread = useCallback(async (id: string) => {
    setAiThreadId(id);
    try {
      const res = await fetch(`/api/v1/ai/history?threadId=${encodeURIComponent(id)}`);
      const json = (await readJsonSafe(res)) as { data?: { messages?: Array<{ id: string; role: string; content: string; created_at: string }> } } | null;
      if (res.ok && json?.data?.messages) {
        setAiThreadMessages(json.data.messages);
      }
    } catch {
      // Non-fatal
    }
  }, []);

  const deleteAiThread = useCallback(async (id: string) => {
    try {
      await fetch(`/api/v1/ai/history?threadId=${encodeURIComponent(id)}`, { method: "DELETE" });
      if (aiThreadId === id) {
        setAiThreadId(null);
        setAiThreadMessages([]);
      }
      await loadAiThreads();
    } catch {
      // Non-fatal
    }
  }, [aiThreadId, loadAiThreads]);

  const askFinancialAssistant = async (questionOverride?: string) => {
    const trimmed = (questionOverride ?? aiQuestion).trim();
    if (!trimmed) return;
    if (questionOverride) setAiQuestion(questionOverride);
    setAiLoading(true);
    setAiError(null);
    try {
      const res = await fetch("/api/v1/ai/ask", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          question: trimmed,
          includeLiveContext: true,
          ...(aiThreadId ? { threadId: aiThreadId } : {}),
        }),
      });
      const json = await readJsonSafe<{
        success?: boolean;
        data?: NonNullable<typeof aiResult>;
        error?: string;
      }>(res);
      if (res.ok && json?.success && json.data) {
        setAiResult(json.data);
        if (json.data.threadId) {
          setAiThreadId(json.data.threadId);
          void selectAiThread(json.data.threadId);
          void loadAiThreads();
        }
      } else {
        setAiError(json?.error || "Unable to complete AI analysis right now.");
      }
    } catch {
      setAiError("Network error while contacting AI Assistant.");
    } finally {
      setAiLoading(false);
    }
  };

  const [health, setHealth] = useState<HealthData | null>(null);
  const [healthProvenance, setHealthProvenance] = useState<CalculationProvenancePayload | null>(null);
  const [cashflow, setCashflow] = useState<CashflowData | null>(null);
  const [cashflowProvenance, setCashflowProvenance] = useState<CalculationProvenancePayload | null>(null);
  const [simProvenance, setSimProvenance] = useState<CalculationProvenancePayload | null>(null);
  const [loadingPanel, setLoadingPanel] = useState(false);

  const openProvenanceDrawer = useCallback(
    (title: string, provenance: CalculationProvenancePayload | null | undefined) => {
      setProvenanceDrawer({ open: true, title, provenance: provenance ?? null });
    },
    []
  );

  // Simulator controls (non-mutating hypothetical stress tests)
  const [salaryDeltaPct, setSalaryDeltaPct] = useState(0);
  const [jobLossMonths, setJobLossMonths] = useState(0);
  const [marketShockPct, setMarketShockPct] = useState(0);
  const [extraMonthlySip, setExtraMonthlySip] = useState(0);
  const [majorExpense, setMajorExpense] = useState(0);
  const [interestRateDeltaPct, setInterestRateDeltaPct] = useState(0);
  const [inflationDeltaPct, setInflationDeltaPct] = useState(0);
  const [fxUsdInrShockPct, setFxUsdInrShockPct] = useState(0);
  const [realEstateShockPct, setRealEstateShockPct] = useState(0);
  const [realEstateExposure, setRealEstateExposure] = useState(0);
  const [simResult, setSimResult] = useState<ScenarioData | null>(null);
  const [simLoading, setSimLoading] = useState(false);

  // Calendar & Recurring Intelligence state
  const [calendarDays, setCalendarDays] = useState<30 | 90 | 180>(90);
  const [calendarEvents, setCalendarEvents] = useState<CalendarEventItem[]>([]);
  const [calendarOutflowTotal, setCalendarOutflowTotal] = useState(0);
  const [calendarLoading, setCalendarLoading] = useState(false);
  const [recurringData, setRecurringData] = useState<RecurringPredictData | null>(null);
  const [recurringLoading, setRecurringLoading] = useState(false);

  // 1. 30/60/90 Cashflow forecast does not depend on analyticsData or passive-income; run independently
  useEffect(() => {
    let active = true;
    const runCashflow = async () => {
      try {
        const cfRes = await fetch("/api/v1/calculations/forecast/cashflow", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            liquid_cash: liquidCash,
            expected_monthly_income: monthlyIncome,
            predicted_variable_monthly_spend: monthlyExpense,
          }),
        });
        const cfJson = (await readJsonSafe(cfRes)) as Record<string, unknown> | null;
        if (!active) return;
        if (cfRes.ok && cfJson) {
          setCashflow(((cfJson.data as CashflowData) || (cfJson as unknown as CashflowData)) ?? null);
          setCashflowProvenance((cfJson.provenance as CalculationProvenancePayload) || null);
        }
      } catch {
        // Non-fatal
      }
    };
    void runCashflow();
    return () => {
      active = false;
    };
  }, [liquidCash, monthlyExpense, monthlyIncome]);

  // 2. Health score uses cached TanStack Query analytics + passive-income without sequential waterfall
  useEffect(() => {
    let active = true;
    const runHealth = async () => {
      try {
        const debtSummary = analyticsData?.debtAndCreditSummary;
        const expenseHistory = Array.isArray(analyticsData?.monthlyCashFlowHistory)
          ? analyticsData.monthlyCashFlowHistory.map((m) => Number(m.expenses || 0)).filter((v) => v > 0)
          : [];
        const passiveMonthly = Number(
          passiveIncomeData?.monthlyEquivalent ??
            passiveIncomeData?.expectedAnnualRunRate?.estimatedMonthlyAverage ??
            0
        );

        const hRes = await fetch("/api/v1/calculations/health-score", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            monthly_income: monthlyIncome > 0 ? monthlyIncome : null,
            monthly_expense: monthlyExpense > 0 ? monthlyExpense : null,
            liquid_cash: liquidCash,
            total_assets: totalAssets > 0 ? totalAssets : null,
            total_liabilities: totalLiabilities,
            ...(debtSummary ? {
              monthly_emi_obligations: Number(debtSummary.monthlyEmiObligations || 0),
              credit_limit: Number(debtSummary.creditLimit || 0),
              credit_used: Number(debtSummary.creditUsed || 0),
            } : {}),
            ...(expenseHistory.length >= 2 ? { monthly_expense_history: expenseHistory } : {}),
            ...(passiveMonthly > 0 ? { passive_income_monthly: passiveMonthly } : {}),
          }),
        });
        const hJson = (await readJsonSafe(hRes)) as Record<string, unknown> | null;
        if (!active) return;
        if (hRes.ok && hJson) {
          setHealth(((hJson.data as HealthData) || (hJson as unknown as HealthData)) ?? null);
          setHealthProvenance((hJson.provenance as CalculationProvenancePayload) || null);
        }
      } catch {
        // Non-fatal
      } finally {
        if (active) setLoadingPanel(false);
      }
    };
    void runHealth();
    return () => {
      active = false;
    };
  }, [analyticsData, passiveIncomeData, liquidCash, monthlyExpense, monthlyIncome, totalAssets, totalLiabilities]);

  useEffect(() => {
    if (activeTab === "simulator") {
      let active = true;
      const loadExposure = async () => {
        try {
          const res = await fetch("/api/v1/wealth");
          const json = (await readJsonSafe(res)) as { data?: { summary?: { totalPropertyValuation?: number } } } | null;
          if (active && res.ok && json?.data?.summary) {
            setRealEstateExposure(Number(json.data.summary.totalPropertyValuation) || 0);
          }
        } catch {
          // Non-fatal
        }
      };
      void loadExposure();
      return () => {
        active = false;
      };
    }

    if (activeTab === "calendar") {
      let active = true;
      const loadCal = async () => {
        await Promise.resolve();
        if (!active) return;
        setCalendarLoading(true);
        try {
          const res = await fetch(`/api/v1/calendar?days=${calendarDays}`);
          const json = (await readJsonSafe(res)) as {
            data?: { events?: CalendarEventItem[]; upcomingOutflowTotal?: number };
          } | null;
          if (active && res.ok && json?.data) {
            setCalendarEvents(json.data.events || []);
            setCalendarOutflowTotal(Number(json.data.upcomingOutflowTotal) || 0);
          }
        } catch {
          // Non-fatal
        } finally {
          if (active) setCalendarLoading(false);
        }
      };
      void loadCal();
      return () => {
        active = false;
      };
    }

    if (activeTab === "recurring") {
      let active = true;
      const loadRecurring = async () => {
        await Promise.resolve();
        if (!active) return;
        setRecurringLoading(true);
        try {
          const txRes = await fetch("/api/v1/transactions?type=expense&limit=150");
          const txJson = (await readJsonSafe(txRes)) as { data?: Array<Record<string, unknown>> } | null;
          if (!active || !txRes.ok || !Array.isArray(txJson?.data)) return;
          const predRes = await fetch("/api/v1/calculations/analytics/recurring-predict", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ transactions: txJson.data.slice(0, 500), horizon_days: 30 }),
          });
          const predJson = (await readJsonSafe(predRes)) as { data?: RecurringPredictData } | null;
          if (active && predRes.ok && predJson) {
            setRecurringData((predJson.data || (predJson as unknown as RecurringPredictData)) ?? null);
          }
        } catch {
          // Non-fatal
        } finally {
          if (active) setRecurringLoading(false);
        }
      };
      void loadRecurring();
      return () => {
        active = false;
      };
    }
    if (activeTab === "ai") {
      const t = setTimeout(() => {
        void loadAiThreads();
      }, 0);
      return () => clearTimeout(t);
    }
  }, [activeTab, calendarDays, loadAiThreads]);

  const runSimulation = async () => {
    setSimLoading(true);
    try {
      const res = await fetch("/api/v1/calculations/scenario-simulate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          liquid_cash: liquidCash,
          invested_market_assets: investmentsTotal,
          other_assets: Math.max(0, totalAssets - liquidCash - investmentsTotal),
          total_liabilities: totalLiabilities,
          monthly_income: monthlyIncome,
          monthly_expense: monthlyExpense,
          monthly_investment: Math.max(0, monthlyIncome - monthlyExpense),
          salary_change_pct: salaryDeltaPct,
          job_loss_months: jobLossMonths,
          market_shock_pct: marketShockPct,
          additional_monthly_investment: extraMonthlySip,
          major_expense: majorExpense,
          interest_rate_delta_pct: interestRateDeltaPct,
          inflation_delta_pct: inflationDeltaPct,
          fx_usd_inr_shock_pct: fxUsdInrShockPct,
          real_estate_shock_pct: realEstateShockPct,
          real_estate_assets: realEstateExposure,
          horizon_years: 10,
        }),
      });
      const json = (await readJsonSafe(res)) as Record<string, unknown> | null;
      if (res.ok && json) {
        setSimResult(((json.data as ScenarioData) || (json as unknown as ScenarioData)) ?? null);
        setSimProvenance((json.provenance as CalculationProvenancePayload) || null);
      }
    } finally {
      setSimLoading(false);
    }
  };

  return (
    <div
      className="rounded-2xl p-5 sm:p-7 border border-[var(--app-border)] shadow-xs space-y-5"
      style={{ backgroundColor: "var(--app-card)" }}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-bold tracking-tight text-[var(--app-fg)]">
            Wealth Intelligence & Data Quality
          </h2>
          <p className="text-xs text-[var(--app-muted)] mt-0.5">
            Deterministic health scoring, 30/60/90 cash forecast, non-mutating scenarios, and statement reconciliation.
          </p>
        </div>
        <Button
          size="xs"
          variant="outline"
          icon={<Upload size={13} />}
          onClick={() => setUploadOpen(true)}
        >
          Upload CAS / Broker
        </Button>
      </div>

      {/* Sub-tabs */}
      <div role="tablist" aria-label="Wealth intelligence modules" className="flex flex-wrap gap-2">
        {(
          [
            { id: "health", label: "Health Score", icon: Activity },
            { id: "forecast", label: "1–10Y Forecast", icon: TrendingUp },
            { id: "risk", label: "Portfolio Risk", icon: PieChart },
            { id: "cashflow", label: "30/60/90 Cash Flow", icon: CalendarClock },
            { id: "simulator", label: "Stress Test & What-If", icon: SlidersHorizontal },
            { id: "calendar", label: "Financial Calendar", icon: CalendarDays },
            { id: "recurring", label: "Recurring Intelligence", icon: Repeat },
            { id: "reconciliation", label: "Reconciliation Centre", icon: ShieldAlert },
            { id: "ai", label: "Ask AI & What-If", icon: Sparkles },
          ] as const
        ).map((tab) => {
          const Icon = tab.icon;
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setActiveTab(tab.id)}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-semibold transition-colors cursor-pointer fintech-focus ${
                active
                  ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                  : "border-[var(--app-border)] text-[var(--app-muted)] hover:text-[var(--app-fg)]"
              }`}
            >
              <Icon size={13} />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      {/* Tab 1: Health Score */}
      {activeTab === "health" && (
        <div className="space-y-4">
          {loadingPanel && !health ? (
            <div className="text-xs text-[var(--app-muted)]">Computing financial health score...</div>
          ) : health ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-4 p-4 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
                <div>
                  <div className="text-[11px] font-mono uppercase text-[var(--app-muted)]">
                    Deterministic Health Score ({health.data_completeness_pct}% data observed)
                  </div>
                  <div className="text-2xl font-extrabold font-mono text-[var(--app-fg)] mt-0.5">
                    {health.overall_score !== null ? `${health.overall_score} / 100` : "Insufficient Data"}{" "}
                    <span className="text-xs font-semibold px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-600 dark:text-emerald-400">
                      {health.grade}
                    </span>
                    {health.passive_income_ratio_pct !== undefined && health.passive_income_ratio_pct !== null && (
                      <span className="ml-2 text-xs font-normal text-sky-400">
                        Passive Income Coverage: {health.passive_income_ratio_pct.toFixed(1)}%
                      </span>
                    )}
                  </div>
                  {health.methodology && (
                    <p className="text-[11px] text-[var(--app-muted)] mt-1 max-w-2xl">{health.methodology}</p>
                  )}
                </div>
                <div className="flex flex-col items-end gap-2">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    icon={<Info size={12} />}
                    onClick={() => openProvenanceDrawer("Financial Health Score", healthProvenance)}
                  >
                    Explain Calculation
                  </Button>
                  {health.action_items.length > 0 && (
                    <div className="text-xs text-[var(--app-muted)] max-w-md text-right">
                      <strong className="text-[var(--app-fg)]">Top Action:</strong> {health.action_items[0]}
                    </div>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
                {health.components.map((c) => (
                  <div
                    key={c.key}
                    className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)] space-y-1.5"
                  >
                    <div className="flex items-center justify-between text-xs font-semibold">
                      <span className="text-[var(--app-fg)]">{c.label}</span>
                      <span className="font-mono text-[var(--app-muted)]">
                        {c.score !== null ? `${c.score}/100` : "MISSING"} ({c.weight}%)
                      </span>
                    </div>
                    <div className="w-full h-1.5 rounded-full bg-[var(--app-border-subtle)] overflow-hidden">
                      <div
                        className="h-full bg-emerald-500 transition-all"
                        style={{ width: `${c.score ?? 0}%` }}
                      />
                    </div>
                    <p className="text-[11px] text-[var(--app-muted)] leading-snug">{c.explanation}</p>
                  </div>
                ))}
              </div>
            </>
          ) : null}
        </div>
      )}

      {/* Tab: 1-10Y Net Worth Forecast & Monte Carlo */}
      {activeTab === "forecast" && (
        <WealthForecastTab
          currentNetWorth={Math.max(0, totalAssets - totalLiabilities)}
          monthlyInvestment={Math.max(0, monthlyIncome - monthlyExpense)}
          onInspectProvenance={openProvenanceDrawer}
        />
      )}

      {/* Tab: Portfolio Risk Analytics */}
      {activeTab === "risk" && (
        <PortfolioRiskTab
          analyticsData={analyticsData}
          monthlySurplus={Math.max(0, monthlyIncome - monthlyExpense)}
          onInspectProvenance={openProvenanceDrawer}
        />
      )}

      {/* Tab 2: 30/60/90 Cash Flow */}
      {activeTab === "cashflow" && cashflow && (
        <div className="space-y-3">
          <div className="flex justify-end">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              icon={<Info size={12} />}
              onClick={() => openProvenanceDrawer("30/60/90 Cash Flow Forecast", cashflowProvenance)}
            >
              Explain Calculation
            </Button>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            {cashflow.horizons.map((h) => (
              <div
                key={h.horizon_days}
                className="p-4 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)] space-y-2"
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-[var(--app-fg)]">{h.horizon_days}-Day Outlook</span>
                  <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-sky-500/10 text-sky-400">
                    PREDICTED · {h.status}
                  </span>
                </div>
                <div className="text-lg font-extrabold font-mono text-[var(--app-fg)]">
                  {formatINRClean(h.projected_cash_balance)}
                </div>
                <div className="text-[11px] text-[var(--app-muted)] space-y-0.5 font-mono">
                  <div>Est. Income: +{formatINRClean(h.expected_income)}</div>
                  <div>Pred. Outflows: -{formatINRClean(h.total_projected_outflows)}</div>
                </div>
              </div>
            ))}
          </div>
          {cashflow.shortfall_warnings.map((w, idx) => (
            <div
              key={idx}
              className="p-3 rounded-xl border border-amber-500/30 bg-amber-500/10 text-xs text-amber-700 dark:text-amber-300"
            >
              {w}
            </div>
          ))}
        </div>
      )}

      {/* Tab 3: Non-Mutating Scenario Simulator */}
      {activeTab === "simulator" && (
        <div className="space-y-4">
          <div className="text-[11px] text-[var(--app-muted)]">
            Simulation only — never modifies your stored accounts, transactions, or portfolio records.
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
            <label className="text-xs space-y-1">
              <span className="text-[var(--app-muted)]">Salary Change (%)</span>
              <input
                type="number"
                value={salaryDeltaPct}
                onChange={(e) => setSalaryDeltaPct(Number(e.target.value) || 0)}
                className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] font-mono text-xs"
              />
            </label>
            <label className="text-xs space-y-1">
              <span className="text-[var(--app-muted)]">Job Loss (Months)</span>
              <input
                type="number"
                min={0}
                max={36}
                value={jobLossMonths}
                onChange={(e) => setJobLossMonths(Number(e.target.value) || 0)}
                className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] font-mono text-xs"
              />
            </label>
            <label className="text-xs space-y-1">
              <span className="text-[var(--app-muted)]">Market Shock (%)</span>
              <input
                type="number"
                min={-95}
                max={200}
                value={marketShockPct}
                onChange={(e) => setMarketShockPct(Number(e.target.value) || 0)}
                className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] font-mono text-xs"
              />
            </label>
            <label className="text-xs space-y-1">
              <span className="text-[var(--app-muted)]">Extra SIP (₹/mo)</span>
              <input
                type="number"
                min={0}
                value={extraMonthlySip}
                onChange={(e) => setExtraMonthlySip(Number(e.target.value) || 0)}
                className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] font-mono text-xs"
              />
            </label>
            <label className="text-xs space-y-1">
              <span className="text-[var(--app-muted)]">Major Expense (₹)</span>
              <input
                type="number"
                min={0}
                value={majorExpense}
                onChange={(e) => setMajorExpense(Number(e.target.value) || 0)}
                className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] font-mono text-xs"
              />
            </label>
            <label className="text-xs space-y-1">
              <span className="text-[var(--app-muted)]">Interest Rate Δ (%)</span>
              <input
                type="number"
                step="0.5"
                min={-5}
                max={10}
                value={interestRateDeltaPct}
                onChange={(e) => setInterestRateDeltaPct(Number(e.target.value) || 0)}
                className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] font-mono text-xs"
              />
            </label>
            <label className="text-xs space-y-1">
              <span className="text-[var(--app-muted)]">Inflation Δ (%)</span>
              <input
                type="number"
                step="0.5"
                min={-5}
                max={15}
                value={inflationDeltaPct}
                onChange={(e) => setInflationDeltaPct(Number(e.target.value) || 0)}
                className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] font-mono text-xs"
              />
            </label>
            <label className="text-xs space-y-1">
              <span className="text-[var(--app-muted)]">USD/INR FX Shock (%)</span>
              <input
                type="number"
                min={-50}
                max={100}
                value={fxUsdInrShockPct}
                onChange={(e) => setFxUsdInrShockPct(Number(e.target.value) || 0)}
                className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] font-mono text-xs"
              />
            </label>
            <label className="text-xs space-y-1">
              <span className="text-[var(--app-muted)]">Real Estate Shock (%)</span>
              <input
                type="number"
                min={-70}
                max={100}
                value={realEstateShockPct}
                onChange={(e) => setRealEstateShockPct(Number(e.target.value) || 0)}
                className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] font-mono text-xs"
              />
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button size="xs" variant="primary" loading={simLoading} onClick={runSimulation}>
              Run Hypothetical Stress Test
            </Button>
            {simResult && (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                icon={<Info size={12} />}
                onClick={() => openProvenanceDrawer("Stress Test & What-If Simulation", simProvenance)}
              >
                Explain Calculation
              </Button>
            )}
          </div>

          {simResult && (
            <div className="space-y-3">
              <div className="px-3 py-1.5 rounded-lg bg-amber-500/10 border border-amber-500/20 text-[11px] font-mono text-amber-700 dark:text-amber-300">
                HYPOTHETICAL STRESS TEST · NOT A FORECAST · Inflation Stressed Rate: {simResult.simulated.stressed_inflation_pct ?? 6}% p.a.
              </div>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
                  <div className="text-[11px] text-[var(--app-muted)]">Immediate Net Worth</div>
                  <div className="text-sm font-bold font-mono">{formatINRClean(simResult.simulated.immediate_net_worth)}</div>
                  <div className="text-[11px] font-mono text-[var(--app-muted)]">
                    Delta: {simResult.delta.immediate_net_worth_delta >= 0 ? "+" : ""}
                    {formatINRClean(simResult.delta.immediate_net_worth_delta)}
                  </div>
                </div>
                <div className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
                  <div className="text-[11px] text-[var(--app-muted)]">10-Yr Real Net Worth (Inflation-Adjusted)</div>
                  <div className="text-sm font-bold font-mono">
                    {formatINRClean(simResult.simulated.real_horizon_net_worth ?? simResult.simulated.projected_horizon_net_worth)}
                  </div>
                  <div className="text-[11px] font-mono text-[var(--app-muted)]">
                    Nominal: {formatINRClean(simResult.simulated.projected_horizon_net_worth)}
                  </div>
                </div>
                <div className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
                  <div className="text-[11px] text-[var(--app-muted)]">Simulated Runway</div>
                  <div className="text-sm font-bold font-mono">
                    {simResult.simulated.emergency_runway_months !== null
                      ? `${simResult.simulated.emergency_runway_months} months`
                      : "N/A"}
                  </div>
                  <div className="text-[11px] font-mono text-[var(--app-muted)]">
                    Monthly Surplus: {formatINRClean(simResult.simulated.monthly_surplus)}
                  </div>
                </div>
              </div>
              {simResult.scenario_bands && (
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3 pt-1">
                  {(["optimistic", "base", "pessimistic"] as const).map((bandKey) => {
                    const b = simResult.scenario_bands?.[bandKey];
                    if (!b) return null;
                    return (
                      <div key={bandKey} className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)] text-xs">
                        <div className="font-bold uppercase text-[10px] tracking-wider text-[var(--app-muted)]">
                          {bandKey} Case ({b.annual_return_pct}% ret / {b.inflation_pct}% infl)
                        </div>
                        <div className="font-mono font-bold text-[var(--app-fg)] mt-1">
                          Real: {formatINRClean(b.real_horizon_net_worth)}
                        </div>
                        <div className="font-mono text-[11px] text-[var(--app-muted)]">
                          Nominal: {formatINRClean(b.projected_horizon_net_worth)}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Tab 4: Financial Calendar */}
      {activeTab === "calendar" && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-[var(--app-muted)]">
              Scheduled EMIs, card dues, recurring SIPs/bills, maturities, renewals, and Sec 234C tax dates.
              {calendarOutflowTotal > 0 ? ` Scheduled Outflows: ${formatINRClean(calendarOutflowTotal)}` : ""}
            </span>
            <div className="flex items-center gap-1.5">
              {([30, 90, 180] as const).map((d) => (
                <button
                  key={d}
                  type="button"
                  onClick={() => setCalendarDays(d)}
                  className={`px-2 py-1 rounded text-[11px] font-mono border cursor-pointer ${
                    calendarDays === d
                      ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                      : "border-[var(--app-border)] text-[var(--app-muted)]"
                  }`}
                >
                  {d}d
                </button>
              ))}
            </div>
          </div>

          {calendarLoading ? (
            <div className="text-xs text-[var(--app-muted)]">Loading upcoming obligations...</div>
          ) : calendarEvents.length === 0 ? (
            <div className="p-4 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)] text-xs text-[var(--app-muted)]">
              No scheduled obligations found in this lookahead window.
            </div>
          ) : (
            <div className="space-y-2 max-h-80 overflow-y-auto pr-1">
              {calendarEvents.map((ev) => (
                <div
                  key={ev.id}
                  className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)] flex items-center justify-between gap-3"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 text-xs font-semibold text-[var(--app-fg)]">
                      <span className="font-mono text-emerald-600 dark:text-emerald-400">{ev.date}</span>
                      <span className="truncate">{ev.title}</span>
                    </div>
                    <div className="text-[11px] text-[var(--app-muted)] flex items-center gap-2">
                      <span>{ev.source}</span>
                      <span>·</span>
                      <span className="font-mono">{ev.classification}</span>
                    </div>
                  </div>
                  <div className="text-xs font-mono font-bold text-[var(--app-fg)] shrink-0">
                    {ev.amount !== null ? formatINRClean(ev.amount) : "Statutory"}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Tab 5: Recurring Payment Intelligence */}
      {activeTab === "recurring" && (
        <div className="space-y-3">
          {recurringLoading ? (
            <div className="text-xs text-[var(--app-muted)]">Scanning expense ledger for recurring cadences...</div>
          ) : !recurringData || recurringData.items.length === 0 ? (
            <div className="p-4 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)] text-xs text-[var(--app-muted)]">
              Not enough repeated merchant cycles detected yet to establish recurring commitments.
            </div>
          ) : (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
                  <div className="text-[11px] text-[var(--app-muted)]">Detected Commitments</div>
                  <div className="text-base font-bold font-mono">{recurringData.subscriptions_detected}</div>
                </div>
                <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
                  <div className="text-[11px] text-[var(--app-muted)]">Est. Monthly Burn</div>
                  <div className="text-base font-bold font-mono">
                    {formatINRClean(recurringData.estimated_monthly_recurring_burn)}
                  </div>
                </div>
                <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
                  <div className="text-[11px] text-[var(--app-muted)]">Untracked by Rules</div>
                  <div className="text-base font-bold font-mono text-amber-600 dark:text-amber-400">
                    {recurringData.untracked_count}
                  </div>
                </div>
              </div>
              <div className="space-y-2 max-h-72 overflow-y-auto pr-1">
                {recurringData.items.map((item) => (
                  <div
                    key={item.merchant_key}
                    className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)] flex items-center justify-between gap-3"
                  >
                    <div>
                      <div className="text-xs font-semibold text-[var(--app-fg)]">
                        {item.title}{" "}
                        <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-sky-500/10 text-sky-500">
                          {item.cadence}
                        </span>
                      </div>
                      <div className="text-[11px] text-[var(--app-muted)] font-mono">
                        Next Est: {item.next_expected_date} · Confidence: {Math.round(item.confidence * 100)}%
                        {!item.is_already_tracked ? " · Untracked" : ""}
                      </div>
                    </div>
                    <div className="text-xs font-mono font-bold">{formatINRClean(item.typical_amount)}</div>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      )}

      {/* Tab 4: Reconciliation Centre */}
      {activeTab === "reconciliation" && (
        <ReconciliationCentreTab onRefreshParent={onRefreshDashboard} />
      )}

      {/* Tab 7: Grounded AI Assistant & NL What-If */}
      {activeTab === "ai" && (
        <div className="space-y-4">
          {aiThreads.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 pb-1">
              <button
                type="button"
                onClick={() => {
                  setAiThreadId(null);
                  setAiThreadMessages([]);
                  setAiResult(null);
                }}
                className={`px-2.5 py-1 rounded-lg text-[11px] border transition-colors ${
                  !aiThreadId ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-400 font-semibold" : "border-[var(--app-border)] text-[var(--app-muted)]"
                }`}
              >
                + New Thread
              </button>
              {aiThreads.slice(0, 6).map((t) => (
                <div key={t.id} className="inline-flex items-center rounded-lg border border-[var(--app-border)] overflow-hidden text-[11px]">
                  <button
                    type="button"
                    onClick={() => void selectAiThread(t.id)}
                    className={`px-2.5 py-1 truncate max-w-[160px] ${
                      aiThreadId === t.id ? "bg-sky-500/15 text-sky-300 font-semibold" : "text-[var(--app-muted)] hover:text-[var(--app-fg)]"
                    }`}
                  >
                    {t.title}
                  </button>
                  <button
                    type="button"
                    aria-label="Delete thread"
                    onClick={() => void deleteAiThread(t.id)}
                    className="px-1.5 py-1 text-[var(--app-muted)] hover:text-rose-400 border-l border-[var(--app-border)]"
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[10px] font-mono uppercase tracking-wider text-[var(--app-muted)] mr-1">
              Quick Prompts:
            </span>
            {[
              "Analyze my savings rate and top spending categories",
              "What happens if I invest ₹25,000 monthly for 10 years?",
              "How many months is my emergency liquidity runway?",
              "Summarize my tax-loss harvesting opportunities",
            ].map((preset) => (
              <button
                key={preset}
                type="button"
                disabled={aiLoading}
                onClick={() => void askFinancialAssistant(preset)}
                className="px-2.5 py-1 rounded-lg border border-[var(--app-border)] bg-[var(--app-card-subtle)] hover:border-[var(--app-accent-border)] hover:text-[var(--app-fg)] text-[11px] text-[var(--app-muted)] transition-colors cursor-pointer fintech-focus disabled:opacity-50"
              >
                {preset}
              </button>
            ))}
          </div>
          <div className="flex flex-col sm:flex-row gap-2">
            <input
              type="text"
              aria-label="Ask AI financial assistant question"
              value={aiQuestion}
              onChange={(e) => setAiQuestion(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !aiLoading) {
                  void askFinancialAssistant();
                }
              }}
              placeholder="e.g. What happens if I buy a car worth ₹10 lakh with ₹3 lakh down payment?"
              className="flex-1 px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs text-[var(--app-fg)] focus:outline-none focus:ring-2 focus:ring-emerald-500/40"
            />
            <Button
              size="sm"
              variant="primary"
              icon={<Sparkles size={13} />}
              loading={aiLoading}
              disabled={aiLoading || !aiQuestion.trim()}
              onClick={() => void askFinancialAssistant()}
            >
              {aiLoading ? "Analyzing..." : "Ask AI"}
            </Button>
          </div>
          {aiError && (
            <div className="p-3 rounded-xl border border-rose-500/30 bg-rose-500/10 text-xs text-rose-500">
              {aiError}
            </div>
          )}
          {aiResult && (
            <div className="space-y-3 p-4 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
              <p className="text-xs leading-relaxed text-[var(--app-fg)] whitespace-pre-wrap">
                {aiResult.answer}
              </p>
              {aiResult.simulation?.baseline && aiResult.simulation?.simulated && (
                <div className="p-3 rounded-xl border border-emerald-500/30 bg-emerald-500/5 text-xs space-y-1.5">
                  <div className="font-semibold text-emerald-600 dark:text-emerald-400">
                    Deterministic What-If: {aiResult.simulation.scenarioLabel}
                  </div>
                  <div className="text-[11px] text-[var(--app-muted)]">
                    Baseline NW: {formatINRClean(aiResult.simulation.baseline.immediate_net_worth || 0)} | Simulated NW:{" "}
                    {formatINRClean(aiResult.simulation.simulated.immediate_net_worth || 0)} | Surplus:{" "}
                    {formatINRClean(aiResult.simulation.simulated.monthly_surplus || 0)}/mo
                  </div>
                  {Array.isArray(aiResult.simulation.assumptions) && aiResult.simulation.assumptions.length > 0 && (
                    <div className="text-[10px] text-[var(--app-muted)]">
                      Assumptions: {aiResult.simulation.assumptions.join(" • ")}
                    </div>
                  )}
                  {Array.isArray(aiResult.simulation.missingInformation) && aiResult.simulation.missingInformation.length > 0 && (
                    <div className="text-[10px] text-amber-400">
                      Missing Info: {aiResult.simulation.missingInformation.join(" • ")}
                    </div>
                  )}
                </div>
              )}
              {aiThreadMessages.length > 1 && (
                <div className="pt-2 border-t border-[var(--app-border-subtle)] space-y-1.5 max-h-48 overflow-y-auto">
                  <div className="text-[10px] font-mono uppercase text-[var(--app-muted)]">Thread History</div>
                  {aiThreadMessages.map((m) => (
                    <div key={m.id} className="text-[11px] text-[var(--app-muted)]">
                      <span className="font-bold uppercase text-[10px] mr-1.5 text-[var(--app-fg)]">{m.role}:</span>
                      <span>{m.content.slice(0, 220)}{m.content.length > 220 ? "..." : ""}</span>
                    </div>
                  ))}
                </div>
              )}
              {aiResult.sources && aiResult.sources.length > 0 && (
                <div className="pt-2 border-t border-[var(--app-border-subtle)]">
                  <div className="text-[10px] font-mono uppercase text-[var(--app-muted)] mb-1">
                    Grounded Sources ({aiResult.sources.length})
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {aiResult.sources.map((src, i) => (
                      <span
                        key={src.id || String(i)}
                        className="px-2 py-0.5 rounded-md border border-[var(--app-border)] text-[10px] text-[var(--app-muted)]"
                      >
                        {src.title} [{src.source}]
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      <StatementUploadModal
        isOpen={uploadOpen}
        onClose={() => setUploadOpen(false)}
        onSuccess={() => {
          onRefreshDashboard?.();
        }}
      />

      <CalculationExplainabilityDrawer
        isOpen={provenanceDrawer.open}
        onClose={() => setProvenanceDrawer((prev) => ({ ...prev, open: false }))}
        title={provenanceDrawer.title}
        provenance={provenanceDrawer.provenance}
      />
    </div>
  );
});
