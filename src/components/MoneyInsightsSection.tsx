"use client";

import { useState, useEffect, useCallback, useMemo } from "react";
import {
  BarChart3,
  Filter,
  CalendarRange,
  ChevronDown,
  ChevronRight,
  X,
  Repeat,
  TrendingUp,
  TrendingDown,
  Sparkles,
  RefreshCw,
} from "lucide-react";
import { fetchWithNetworkRetry, readJsonSafe, extractApiErrorMessage } from "@/utils/apiClient";
import { formatINRClean } from "@/utils/money";
import { getCurrentMonthYear, computePrevMonth, formatMonthDisplay } from "@/utils/monthUtils";
import { DISTINCT_CHART_PALETTE } from "@/utils/chartColors";
import InteractiveDonutChart, { type DonutSegment } from "@/components/charts/InteractiveDonutChart";
import InteractiveLineChart, { type LinePoint } from "@/components/charts/InteractiveLineChart";
import { PageHeader } from "@/components/ui/PageHeader";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { Modal } from "@/components/ui/Modal";
import { Select } from "@/components/ui/Select";
import { EmptyState } from "@/components/ui/EmptyState";
import { StatCardSkeleton, CardSkeleton } from "@/components/ui/Skeleton";
import {
  computeMoneyInsights,
  type InsightExpenseEntry,
  type InsightIncomeEntry,
  type InsightInvestmentEntry,
  type InsightsPeriodKey,
  type MoneyInsightsResult,
} from "@/utils/moneyInsightsEngine";

export interface MoneyInsightsDemoProps {
  expenses: InsightExpenseEntry[];
  incomes: InsightIncomeEntry[];
  investments: InsightInvestmentEntry[];
}

export default function MoneyInsightsSection({
  demoProps,
  onNavigate,
  hideTotals = false,
}: {
  demoProps?: MoneyInsightsDemoProps;
  onNavigate?: (tab: string) => void;
  hideTotals?: boolean;
} = {}) {
  const mask = (formatted: string) => (hideTotals ? "••••••" : formatted);
  const maskTextAmounts = (text: string) =>
    hideTotals ? text.replace(/₹[\d,]+(?:\.\d+)?/g, "••••••") : text;
  const [period, setPeriod] = useState<InsightsPeriodKey>("month");
  const [customFrom, setCustomFrom] = useState(() => computePrevMonth(getCurrentMonthYear(), "2000-01"));
  const [customTo, setCustomTo] = useState(() => getCurrentMonthYear());
  const [selectedCategories, setSelectedCategories] = useState<string[]>([]);

  const [loading, setLoading] = useState(!demoProps);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [apiData, setApiData] = useState<MoneyInsightsResult | null>(null);

  const [customModalOpen, setCustomModalOpen] = useState(false);
  const [catModalOpen, setCatModalOpen] = useState(false);
  const [calloutIdx, setCalloutIdx] = useState(0);
  const [calloutDismissed, setCalloutDismissed] = useState(false);
  const [lifetimeOpen, setLifetimeOpen] = useState(false);

  const quickMonths = useMemo(() => {
    const m0 = getCurrentMonthYear();
    const m1 = computePrevMonth(m0, "2000-01");
    const m2 = computePrevMonth(m1, "2000-01");
    const m3 = computePrevMonth(m2, "2000-01");
    return [m0, m1, m2, m3];
  }, []);

  const monthSelectOptions = useMemo(() => {
    const opts: Array<{ value: string; label: string }> = [];
    let cur = getCurrentMonthYear();
    for (let i = 0; i < 36; i++) {
      opts.push({ value: cur, label: formatMonthDisplay(cur) });
      cur = computePrevMonth(cur, "2000-01");
    }
    return opts;
  }, []);

  const fetchInsights = useCallback(async () => {
    if (demoProps) return;
    setLoading(true);
    setErrorMsg(null);
    try {
      const qs = new URLSearchParams({ period });
      if (period === "custom") {
        qs.set("from", customFrom);
        qs.set("to", customTo);
      }
      if (selectedCategories.length > 0) {
        qs.set("categories", selectedCategories.join(","));
      }
      const res = await fetchWithNetworkRetry(`/api/v1/money/insights?${qs.toString()}`);
      const json = await readJsonSafe<{ success?: boolean; data?: MoneyInsightsResult }>(res);
      if (!res.ok || !json?.success || !json.data) {
        throw new Error(extractApiErrorMessage(json, "Failed to load money insights."));
      }
      setApiData(json.data);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to load money insights.");
    } finally {
      setLoading(false);
    }
  }, [demoProps, period, customFrom, customTo, selectedCategories]);

  useEffect(() => {
    if (!demoProps) {
      const timer = setTimeout(() => {
        void fetchInsights();
      }, 0);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [demoProps, fetchInsights]);

  const data: MoneyInsightsResult | null = useMemo(() => {
    if (demoProps) {
      return computeMoneyInsights({
        expenses: demoProps.expenses,
        incomes: demoProps.incomes,
        investments: demoProps.investments,
        period,
        customFrom,
        customTo,
        selectedCategories,
      });
    }
    return apiData;
  }, [demoProps, apiData, period, customFrom, customTo, selectedCategories]);

  const expenseDonutSegments: DonutSegment[] = useMemo(() => {
    if (!data) return [];
    return data.expenseCategories.map((c, idx) => ({
      label: c.category,
      value: c.amount,
      color: DISTINCT_CHART_PALETTE[idx % DISTINCT_CHART_PALETTE.length],
    }));
  }, [data]);

  const incomeDonutSegments: DonutSegment[] = useMemo(() => {
    if (!data) return [];
    return data.incomeCategories.map((c, idx) => ({
      label: c.category,
      value: c.amount,
      color: DISTINCT_CHART_PALETTE[(idx + 2) % DISTINCT_CHART_PALETTE.length],
    }));
  }, [data]);

  const activeCallout =
    data && data.callouts.length > 0 && !calloutDismissed
      ? data.callouts[calloutIdx % data.callouts.length]
      : null;

  const toggleCategory = (cat: string) => {
    setSelectedCategories((prev) =>
      prev.includes(cat) ? prev.filter((c) => c !== cat) : [...prev, cat]
    );
  };

  return (
    <div
      className="app-section-scroll flex-1 h-full p-4 sm:p-6 md:p-8 overflow-y-auto transition-colors select-none"
      style={{ backgroundColor: "var(--app-bg)", color: "var(--app-fg)" }}
    >
      <PageHeader
        title="Money Insights"
        description={
          data
            ? `${data.period.label} · Income, expenses, investments, recurring split & lifetime totals.`
            : "Multi-period cash flow analytics, recurring split, and category averages."
        }
        icon={<BarChart3 size={24} className="text-[var(--app-accent)]" />}
        actions={
          <div className="flex items-center gap-2 flex-wrap">
            <Button
              size="sm"
              variant={selectedCategories.length > 0 ? "subtle" : "outline"}
              icon={<Filter size={13} />}
              onClick={() => setCatModalOpen(true)}
            >
              Categories{selectedCategories.length > 0 ? ` (${selectedCategories.length})` : ""}
            </Button>
            {!demoProps && (
              <Button
                size="icon-sm"
                variant="outline"
                onClick={() => void fetchInsights()}
                aria-label="Refresh money insights"
              >
                <RefreshCw size={14} />
              </Button>
            )}
          </div>
        }
      />

      <div className="max-w-7xl space-y-6">
        {/* Period Selector Pills */}
        <div className="flex flex-wrap items-center gap-2">
          {(
            [
              { key: "month", label: "Month" },
              { key: "last_month", label: "Last Mo" },
              { key: "12m", label: "12M" },
              { key: "ytd", label: "YTD" },
              { key: "custom", label: "Custom" },
            ] as const
          ).map((p) => (
            <button
              key={p.key}
              type="button"
              onClick={() => {
                if (p.key === "custom") {
                  setCustomModalOpen(true);
                } else {
                  setPeriod(p.key);
                }
              }}
              className={`px-3.5 py-1.5 rounded-xl text-xs font-semibold border transition-all cursor-pointer flex items-center gap-1.5 ${
                period === p.key
                  ? "bg-[var(--app-accent)] text-[var(--app-accent-fg)] border-transparent shadow-xs"
                  : "bg-[var(--app-card)] text-[var(--app-fg)] border-[var(--app-border)] hover:bg-[var(--app-card-hover)]"
              }`}
            >
              {p.key === "custom" && <CalendarRange size={13} />}
              <span>{p.label}</span>
            </button>
          ))}

          {selectedCategories.length > 0 && (
            <button
              type="button"
              onClick={() => setSelectedCategories([])}
              className="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-rose-500/10 text-rose-500 border border-rose-500/20 cursor-pointer flex items-center gap-1"
            >
              <X size={12} />
              <span>Clear category filter</span>
            </button>
          )}
        </div>

        {errorMsg && (
          <div className="p-3.5 rounded-2xl border border-rose-500/30 bg-rose-500/10 text-rose-400 text-xs flex items-center justify-between">
            <span>{errorMsg}</span>
            <Button size="xs" variant="ghost" onClick={() => void fetchInsights()}>
              Retry
            </Button>
          </div>
        )}

        {loading || !data ? (
          <div className="space-y-4">
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
              <StatCardSkeleton />
              <StatCardSkeleton />
              <StatCardSkeleton />
              <StatCardSkeleton />
            </div>
            <CardSkeleton rows={5} />
          </div>
        ) : (
          <>
            {/* Insight Callout Carousel */}
            {activeCallout && (
              <div
                className="rounded-2xl p-4 border border-[var(--app-border)] flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                style={{ backgroundColor: "var(--app-card)" }}
              >
                <div className="flex items-start gap-3 min-w-0 flex-1">
                  <div className="p-2 rounded-xl bg-[var(--app-accent-subtle)] text-[var(--app-accent)] shrink-0">
                    <Sparkles size={16} />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-bold text-[var(--app-fg)]">
                      {maskTextAmounts(activeCallout.title)}
                    </div>
                    <div className="text-xs text-[var(--app-muted)] mt-0.5 leading-relaxed">
                      {maskTextAmounts(activeCallout.detail)}
                    </div>
                  </div>
                </div>
                <div className="flex items-center justify-end gap-2 shrink-0">
                  {data.callouts.length > 1 && (
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => setCalloutIdx((i) => i + 1)}
                    >
                      Next insight ({(calloutIdx % data.callouts.length) + 1} of{" "}
                      {data.callouts.length})
                    </Button>
                  )}
                  <button
                    type="button"
                    onClick={() => setCalloutDismissed(true)}
                    className="p-1.5 rounded-lg text-[var(--app-muted)] hover:text-[var(--app-fg)] cursor-pointer"
                    aria-label="Dismiss insight"
                  >
                    <X size={14} />
                  </button>
                </div>
              </div>
            )}

            {/* 4 Period Summary KPIs */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
              <div
                className="rounded-2xl p-4 border border-[var(--app-border)]"
                style={{ backgroundColor: "var(--app-card)" }}
              >
                <div className="text-[11px] font-mono uppercase tracking-wider text-[var(--app-muted)] flex items-center gap-1.5">
                  <TrendingUp size={13} className="text-emerald-500" /> Income
                </div>
                <div className="text-xl sm:text-2xl font-extrabold font-mono text-emerald-500 mt-1">
                  {mask(formatINRClean(data.totals.income))}
                </div>
              </div>
              <div
                className="rounded-2xl p-4 border border-[var(--app-border)]"
                style={{ backgroundColor: "var(--app-card)" }}
              >
                <div className="text-[11px] font-mono uppercase tracking-wider text-[var(--app-muted)] flex items-center gap-1.5">
                  <TrendingDown size={13} className="text-rose-500" /> Expenses
                </div>
                <div className="text-xl sm:text-2xl font-extrabold font-mono text-rose-500 mt-1">
                  {mask(formatINRClean(data.totals.expenses))}
                </div>
              </div>
              <div
                className="rounded-2xl p-4 border border-[var(--app-border)]"
                style={{ backgroundColor: "var(--app-card)" }}
              >
                <div className="text-[11px] font-mono uppercase tracking-wider text-[var(--app-muted)]">
                  Invested
                </div>
                <div className="text-xl sm:text-2xl font-extrabold font-mono text-sky-500 mt-1">
                  {mask(formatINRClean(data.totals.invested))}
                </div>
                <div className="text-[11px] font-mono text-[var(--app-muted)]">
                  {data.totals.investmentRatePct.toFixed(0)}% of income
                </div>
              </div>
              <div
                className="rounded-2xl p-4 border border-[var(--app-border)]"
                style={{ backgroundColor: "var(--app-card)" }}
              >
                <div className="text-[11px] font-mono uppercase tracking-wider text-[var(--app-muted)]">
                  Net Saved
                </div>
                <div
                  className={`text-xl sm:text-2xl font-extrabold font-mono mt-1 ${
                    data.totals.saved >= 0 ? "text-emerald-500" : "text-rose-500"
                  }`}
                >
                  {data.totals.saved >= 0 ? "+" : ""}
                  {mask(formatINRClean(data.totals.saved))}
                </div>
                <div className="text-[11px] font-mono text-[var(--app-muted)]">
                  {data.totals.savingsRatePct.toFixed(0)}% savings rate
                </div>
              </div>
            </div>

            {/* Category Donuts: Expenses & Income */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
              {/* Expenses by Category */}
              <div
                className="rounded-2xl p-5 sm:p-6 border border-[var(--app-border)] space-y-4"
                style={{ backgroundColor: "var(--app-card)" }}
              >
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-bold text-[var(--app-fg)]">Expenses by Category</h2>
                  {onNavigate && (
                    <button
                      type="button"
                      onClick={() => onNavigate("expenses")}
                      className="text-xs font-semibold text-[var(--app-accent)] hover:underline cursor-pointer"
                    >
                      View Expenses →
                    </button>
                  )}
                </div>
                <InteractiveDonutChart
                  title="Expense Split"
                  totalLabel="Total Spend"
                  totalValue={data.totals.expenses}
                  segments={expenseDonutSegments}
                  formatter={formatINRClean}
                  unitLabel="Category"
                  hideValues={hideTotals}
                  emptyMessage="No expenses in this period"
                  emptySubMessage="Select another date range or log expenses."
                />
              </div>

              {/* Income by Category */}
              <div
                className="rounded-2xl p-5 sm:p-6 border border-[var(--app-border)] space-y-4"
                style={{ backgroundColor: "var(--app-card)" }}
              >
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-bold text-[var(--app-fg)]">Income by Category</h2>
                  {onNavigate && (
                    <button
                      type="button"
                      onClick={() => onNavigate("income")}
                      className="text-xs font-semibold text-[var(--app-accent)] hover:underline cursor-pointer"
                    >
                      View Income →
                    </button>
                  )}
                </div>
                <InteractiveDonutChart
                  title="Income Split"
                  totalLabel="Total Inflow"
                  totalValue={data.totals.income}
                  segments={incomeDonutSegments}
                  formatter={formatINRClean}
                  unitLabel="Source"
                  hideValues={hideTotals}
                  emptyMessage="No income in this period"
                  emptySubMessage="Select another date range or record inflows."
                />
              </div>
            </div>

            {/* Multi-month Analytics (visible when > 1 month selected, e.g. 12M / YTD / Custom) */}
            {data.period.monthCount > 1 && data.monthlyTrends.length > 0 && (
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
                <div
                  className="lg:col-span-7 rounded-2xl p-5 sm:p-6 border border-[var(--app-border)] space-y-4"
                  style={{ backgroundColor: "var(--app-card)" }}
                >
                  <InteractiveLineChart
                    data={data.monthlyTrends.map(
                      (m): LinePoint => ({
                        key: m.month,
                        label: m.label,
                        fullLabel: `${m.label}: In ${formatINRClean(m.income)} · Out ${formatINRClean(
                          m.expenses
                        )} · Inv ${formatINRClean(m.invested)}`,
                        value: m.expenses,
                      })
                    )}
                    type="expense"
                    color="#f43f5e"
                    gradientId="insights-multi-month"
                    title="Monthly Trend · Expenses vs Income & Investment"
                    subtitle={`Across ${data.period.monthCount} months`}
                    hideValues={hideTotals}
                    formatter={formatINRClean}
                  />
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs font-mono">
                      <thead>
                        <tr className="border-b border-[var(--app-border)] text-[10px] uppercase text-[var(--app-muted)]">
                          <th className="py-2 text-left">Month</th>
                          <th className="py-2 text-right">Income</th>
                          <th className="py-2 text-right">Expenses</th>
                          <th className="py-2 text-right">Invested</th>
                          <th className="py-2 text-right">Saved</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--app-border-subtle)]">
                        {data.monthlyTrends.map((m) => (
                          <tr key={m.month}>
                            <td className="py-2 font-semibold">{m.label}</td>
                            <td className="py-2 text-right text-emerald-500">
                              {mask(formatINRClean(m.income))}
                            </td>
                            <td className="py-2 text-right text-rose-500">
                              {mask(formatINRClean(m.expenses))}
                            </td>
                            <td className="py-2 text-right text-sky-500">
                              {mask(formatINRClean(m.invested))}
                            </td>
                            <td className="py-2 text-right font-bold">
                              {mask(formatINRClean(m.saved))}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>

                <div
                  className="lg:col-span-5 rounded-2xl p-5 sm:p-6 border border-[var(--app-border)] space-y-3"
                  style={{ backgroundColor: "var(--app-card)" }}
                >
                  <h3 className="text-sm font-bold text-[var(--app-fg)]">
                    Monthly Averages by Category
                  </h3>
                  <p className="text-xs text-[var(--app-muted)]">
                    Average monthly spend across {data.period.monthCount} months.
                  </p>
                  <div className="space-y-2.5 pt-1">
                    {data.expenseCategories.map((cat) => (
                      <div
                        key={cat.category}
                        className="flex items-center justify-between text-xs p-2.5 rounded-xl bg-[var(--app-card-subtle)] border border-[var(--app-border-subtle)]"
                      >
                        <span className="font-medium">{cat.category}</span>
                        <span className="font-mono font-bold">
                          {mask(formatINRClean(cat.monthlyAvg))}/mo
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {/* Recurring vs One-off + Biggest Single Expenses */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
              <div
                className="rounded-2xl p-5 sm:p-6 border border-[var(--app-border)] space-y-4"
                style={{ backgroundColor: "var(--app-card)" }}
              >
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-bold text-[var(--app-fg)] flex items-center gap-2">
                    <Repeat size={15} className="text-[var(--app-accent)]" />
                    <span>Recurring vs. One-off</span>
                  </h3>
                </div>
                <div className="w-full h-3.5 rounded-full overflow-hidden flex bg-[var(--app-track-bg)]">
                  <div
                    style={{ width: `${data.recurringVsOneOff.recurringPct}%` }}
                    className="h-full bg-sky-500"
                  />
                  <div
                    style={{ width: `${data.recurringVsOneOff.oneOffPct}%` }}
                    className="h-full bg-amber-500"
                  />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  <div className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)]">
                    <div className="text-[var(--app-muted)] font-semibold">Recurring</div>
                    <div className="text-base font-extrabold font-mono text-sky-500 mt-0.5 whitespace-nowrap">
                      {mask(formatINRClean(data.recurringVsOneOff.recurringAmount))} (
                      {data.recurringVsOneOff.recurringPct.toFixed(0)}%)
                    </div>
                    <div className="text-[11px] text-[var(--app-muted)] line-clamp-1 mt-0.5" title={data.recurringVsOneOff.recurringTopTitles.join(", ") || undefined}>
                      {data.recurringVsOneOff.recurringTopTitles.join(", ") ||
                        `${data.recurringVsOneOff.recurringCount} items`}
                    </div>
                  </div>
                  <div className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)]">
                    <div className="text-[var(--app-muted)] font-semibold">One-off</div>
                    <div className="text-base font-extrabold font-mono text-amber-500 mt-0.5 whitespace-nowrap">
                      {mask(formatINRClean(data.recurringVsOneOff.oneOffAmount))} (
                      {data.recurringVsOneOff.oneOffPct.toFixed(0)}%)
                    </div>
                    <div className="text-[11px] text-[var(--app-muted)] mt-0.5">
                      {data.recurringVsOneOff.oneOffCount} transactions
                    </div>
                  </div>
                </div>
              </div>

              <div
                className="rounded-2xl p-5 sm:p-6 border border-[var(--app-border)] space-y-3"
                style={{ backgroundColor: "var(--app-card)" }}
              >
                <h3 className="text-sm font-bold text-[var(--app-fg)]">
                  Biggest Single Expenses
                </h3>
                {data.biggestExpenses.length === 0 ? (
                  <EmptyState
                    compact
                    icon={<BarChart3 size={20} />}
                    title="No expenses in range"
                    description="Adjust period or category filters."
                  />
                ) : (
                  <div className="space-y-2">
                    {data.biggestExpenses.map((exp, i) => (
                      <div
                        key={exp.id}
                        className="flex items-center justify-between gap-3 p-2.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] text-xs"
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <Badge size="xs" variant="neutral">
                            #{i + 1}
                          </Badge>
                          <div className="min-w-0">
                            <div className="font-semibold truncate">{exp.title}</div>
                            <div className="text-[11px] text-[var(--app-muted)]">
                              {exp.category} · {exp.date}
                            </div>
                          </div>
                        </div>
                        <span className="font-mono font-bold text-rose-500 shrink-0">
                          {mask(formatINRClean(exp.amount))}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* Collapsible Lifetime Totals */}
            <div
              className="rounded-2xl border border-[var(--app-border)] overflow-hidden"
              style={{ backgroundColor: "var(--app-card)" }}
            >
              <button
                type="button"
                onClick={() => setLifetimeOpen((o) => !o)}
                className="w-full p-5 flex flex-wrap items-center justify-between gap-2 cursor-pointer hover:bg-[var(--app-card-hover)]"
              >
                <div className="flex items-center gap-2 text-sm font-bold text-[var(--app-fg)]">
                  {lifetimeOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                  <span>Lifetime Totals</span>
                </div>
                <div className="text-xs font-mono text-[var(--app-muted)]">
                  Saved {mask(formatINRClean(data.lifetimeTotals.saved))} (
                  {data.lifetimeTotals.savingsRatePct.toFixed(0)}% savings rate)
                </div>
              </button>

              {lifetimeOpen && (
                <div className="px-5 pb-5 pt-2 border-t border-[var(--app-border-subtle)] space-y-4">
                  <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
                    <div className="p-3 rounded-xl bg-[var(--app-card-subtle)] border border-[var(--app-border-subtle)]">
                      <div className="text-[var(--app-muted)]">Lifetime Income</div>
                      <div className="text-base font-extrabold font-mono text-emerald-500 mt-0.5">
                        {mask(formatINRClean(data.lifetimeTotals.income))}
                      </div>
                    </div>
                    <div className="p-3 rounded-xl bg-[var(--app-card-subtle)] border border-[var(--app-border-subtle)]">
                      <div className="text-[var(--app-muted)]">Lifetime Expenses</div>
                      <div className="text-base font-extrabold font-mono text-rose-500 mt-0.5">
                        {mask(formatINRClean(data.lifetimeTotals.expenses))}
                      </div>
                    </div>
                    <div className="p-3 rounded-xl bg-[var(--app-card-subtle)] border border-[var(--app-border-subtle)]">
                      <div className="text-[var(--app-muted)]">Lifetime Invested</div>
                      <div className="text-base font-extrabold font-mono text-sky-500 mt-0.5">
                        {mask(formatINRClean(data.lifetimeTotals.invested))}
                      </div>
                    </div>
                    <div className="p-3 rounded-xl bg-[var(--app-card-subtle)] border border-[var(--app-border-subtle)]">
                      <div className="text-[var(--app-muted)]">Lifetime Saved</div>
                      <div className="text-base font-extrabold font-mono mt-0.5">
                        {mask(formatINRClean(data.lifetimeTotals.saved))}
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </>
        )}
      </div>

      {/* Custom Month Range Modal */}
      <Modal
        isOpen={customModalOpen}
        onClose={() => setCustomModalOpen(false)}
        title="Custom Month Range"
        description="Select a window up to 24 months."
      >
        <div className="space-y-4">
          <div>
            <div className="text-xs font-semibold text-[var(--app-muted)] mb-2">Quick Jump</div>
            <div className="flex flex-wrap gap-2">
              {quickMonths.map((ym) => (
                <button
                  key={ym}
                  type="button"
                  onClick={() => {
                    setCustomFrom(ym);
                    setCustomTo(ym);
                  }}
                  className="px-2.5 py-1 rounded-lg text-xs border border-[var(--app-border)] bg-[var(--app-card-subtle)] hover:bg-[var(--app-card-hover)] cursor-pointer"
                >
                  {formatMonthDisplay(ym)}
                </button>
              ))}
            </div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Select
              label="From"
              value={customFrom}
              options={monthSelectOptions}
              onChange={(e) => setCustomFrom(e.target.value)}
            />
            <Select
              label="To"
              value={customTo}
              options={monthSelectOptions}
              onChange={(e) => setCustomTo(e.target.value)}
            />
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="ghost" onClick={() => setCustomModalOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                if (customFrom > customTo) {
                  setCustomFrom(customTo);
                  setCustomTo(customFrom);
                }
                setPeriod("custom");
                setCustomModalOpen(false);
              }}
            >
              Apply Range
            </Button>
          </div>
        </div>
      </Modal>

      {/* Categories Filter Modal */}
      <Modal
        isOpen={catModalOpen}
        onClose={() => setCatModalOpen(false)}
        title="Filter Categories"
        description="Select categories to include across expenses, income, and investments."
      >
        <div className="space-y-4">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-[var(--app-muted)]">
              {selectedCategories.length === 0
                ? "Showing all categories (check any below to filter)"
                : `${selectedCategories.length} selected`}
            </span>
            {selectedCategories.length > 0 && (
              <button
                type="button"
                onClick={() => setSelectedCategories([])}
                className="text-xs font-semibold text-[var(--app-accent)] hover:underline cursor-pointer"
              >
                Reset filter
              </button>
            )}
          </div>
          <div className="grid grid-cols-2 gap-2 max-h-80 overflow-y-auto pr-1">
            {(data?.availableCategories || []).map((cat) => {
              const checked = selectedCategories.includes(cat);
              return (
                <label
                  key={cat}
                  className={`flex items-center gap-2 p-2.5 rounded-xl border text-xs cursor-pointer ${
                    checked
                      ? "border-[var(--app-accent)] bg-[var(--app-accent-subtle)]"
                      : "border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)]"
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleCategory(cat)}
                    className="accent-[var(--app-accent)]"
                  />
                  <span className="truncate">{cat}</span>
                </label>
              );
            })}
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="primary" onClick={() => setCatModalOpen(false)}>
              Done
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
