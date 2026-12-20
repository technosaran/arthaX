"use client";

import { useEffect, useState, useCallback } from "react";
import {
  Activity,
  CalendarClock,
  SlidersHorizontal,
  ShieldAlert,
  Upload,
  CheckCircle2,
  XCircle,
  RefreshCw,
} from "lucide-react";
import { Button } from "@/components/ui/Button";
import { formatINRClean } from "@/utils/money";
import { readJsonSafe } from "@/utils/apiClient";
import StatementUploadModal from "@/components/StatementUploadModal";

interface WealthIntelligencePanelProps {
  liquidCash: number;
  totalAssets: number;
  totalLiabilities: number;
  monthlyIncome: number;
  monthlyExpense: number;
  investmentsTotal: number;
  onRefreshDashboard?: () => void;
}

type PanelTab = "health" | "cashflow" | "simulator" | "reconciliation";

interface HealthData {
  overall_score: number | null;
  grade: string;
  data_completeness_pct: number;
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
  baseline: {
    immediate_net_worth: number;
    monthly_surplus: number;
    emergency_runway_months: number | null;
    projected_horizon_net_worth: number;
  };
  simulated: {
    immediate_net_worth: number;
    monthly_surplus: number;
    emergency_runway_months: number | null;
    projected_horizon_net_worth: number;
    cash_shortfall_requiring_liquidation: number;
  };
  delta: {
    immediate_net_worth_delta: number;
    horizon_net_worth_delta: number;
    monthly_surplus_delta: number;
  };
}

interface ReconciliationIssue {
  id: string;
  issue_type: string;
  severity: string;
  source_module: string;
  title: string;
  description: string;
  suggested_resolution: string;
  status: string;
}

export default function WealthIntelligencePanel({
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

  const [health, setHealth] = useState<HealthData | null>(null);
  const [cashflow, setCashflow] = useState<CashflowData | null>(null);
  const [issues, setIssues] = useState<ReconciliationIssue[]>([]);
  const [loadingPanel, setLoadingPanel] = useState(false);

  // Simulator controls (non-mutating)
  const [salaryDeltaPct, setSalaryDeltaPct] = useState(0);
  const [jobLossMonths, setJobLossMonths] = useState(0);
  const [marketShockPct, setMarketShockPct] = useState(0);
  const [extraMonthlySip, setExtraMonthlySip] = useState(0);
  const [majorExpense, setMajorExpense] = useState(0);
  const [simResult, setSimResult] = useState<ScenarioData | null>(null);
  const [simLoading, setSimLoading] = useState(false);

  const loadReconciliationIssues = useCallback(async () => {
    try {
      const res = await fetch("/api/v1/reconciliation/issues?refresh=true");
      const json = (await readJsonSafe(res)) as { data?: { issues?: ReconciliationIssue[] } } | null;
      if (res.ok && json?.data?.issues) {
        setIssues(json.data.issues);
      }
    } catch {
      // Non-fatal
    }
  }, []);

  useEffect(() => {
    let active = true;
    const run = async () => {
      try {
        const [hRes, cfRes] = await Promise.all([
          fetch("/api/v1/calculations/health-score", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              monthly_income: monthlyIncome > 0 ? monthlyIncome : null,
              monthly_expense: monthlyExpense > 0 ? monthlyExpense : null,
              liquid_cash: liquidCash,
              total_assets: totalAssets > 0 ? totalAssets : null,
              total_liabilities: totalLiabilities,
            }),
          }),
          fetch("/api/v1/calculations/forecast/cashflow", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              liquid_cash: liquidCash,
              expected_monthly_income: monthlyIncome,
              predicted_variable_monthly_spend: monthlyExpense,
            }),
          }),
        ]);
        const hJson = (await readJsonSafe(hRes)) as Record<string, unknown> | null;
        const cfJson = (await readJsonSafe(cfRes)) as Record<string, unknown> | null;
        if (!active) return;
        if (hRes.ok && hJson) {
          setHealth(((hJson.data as HealthData) || (hJson as unknown as HealthData)) ?? null);
        }
        if (cfRes.ok && cfJson) {
          setCashflow(((cfJson.data as CashflowData) || (cfJson as unknown as CashflowData)) ?? null);
        }
      } catch {
        // Non-fatal
      } finally {
        if (active) setLoadingPanel(false);
      }
    };
    void run();
    return () => {
      active = false;
    };
  }, [liquidCash, monthlyExpense, monthlyIncome, totalAssets, totalLiabilities]);

  useEffect(() => {
    if (activeTab !== "reconciliation") return;
    let active = true;
    const run = async () => {
      try {
        const res = await fetch("/api/v1/reconciliation/issues?refresh=true");
        const json = (await readJsonSafe(res)) as { data?: { issues?: ReconciliationIssue[] } } | null;
        if (active && res.ok && json?.data?.issues) {
          setIssues(json.data.issues);
        }
      } catch {
        // Non-fatal
      }
    };
    void run();
    return () => {
      active = false;
    };
  }, [activeTab]);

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
          horizon_years: 10,
        }),
      });
      const json = (await readJsonSafe(res)) as Record<string, unknown> | null;
      if (res.ok && json) {
        setSimResult(((json.data as ScenarioData) || (json as unknown as ScenarioData)) ?? null);
      }
    } finally {
      setSimLoading(false);
    }
  };

  const resolveIssue = async (issueId: string, action: "RESOLVE" | "DISMISS") => {
    const res = await fetch("/api/v1/reconciliation/issues", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ issueId, action }),
    });
    if (res.ok) {
      await loadReconciliationIssues();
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
          Upload Statement
        </Button>
      </div>

      {/* Sub-tabs */}
      <div className="flex flex-wrap gap-2">
        {(
          [
            { id: "health", label: "Health Score", icon: Activity },
            { id: "cashflow", label: "30/60/90 Cash Flow", icon: CalendarClock },
            { id: "simulator", label: "What-If Simulator", icon: SlidersHorizontal },
            { id: "reconciliation", label: "Reconciliation Centre", icon: ShieldAlert },
          ] as const
        ).map((tab) => {
          const Icon = tab.icon;
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-semibold transition-colors cursor-pointer ${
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
                  </div>
                </div>
                {health.action_items.length > 0 && (
                  <div className="text-xs text-[var(--app-muted)] max-w-md">
                    <strong className="text-[var(--app-fg)]">Top Action:</strong> {health.action_items[0]}
                  </div>
                )}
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

      {/* Tab 2: 30/60/90 Cash Flow */}
      {activeTab === "cashflow" && cashflow && (
        <div className="space-y-3">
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
          </div>

          <Button size="xs" variant="primary" loading={simLoading} onClick={runSimulation}>
            Run Scenario Simulation
          </Button>

          {simResult && (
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
                <div className="text-[11px] text-[var(--app-muted)]">10-Year Projected Net Worth</div>
                <div className="text-sm font-bold font-mono">{formatINRClean(simResult.simulated.projected_horizon_net_worth)}</div>
                <div className="text-[11px] font-mono text-[var(--app-muted)]">
                  Delta: {simResult.delta.horizon_net_worth_delta >= 0 ? "+" : ""}
                  {formatINRClean(simResult.delta.horizon_net_worth_delta)}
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
          )}
        </div>
      )}

      {/* Tab 4: Reconciliation Centre */}
      {activeTab === "reconciliation" && (
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-xs text-[var(--app-muted)]">
              Detected discrepancies, missing market prices, and possible duplicate transactions.
            </span>
            <Button size="xs" variant="ghost" icon={<RefreshCw size={12} />} onClick={loadReconciliationIssues}>
              Re-scan
            </Button>
          </div>
          {issues.length === 0 ? (
            <div className="p-4 rounded-xl border border-emerald-500/20 bg-emerald-500/5 text-xs text-emerald-700 dark:text-emerald-300 flex items-center gap-2">
              <CheckCircle2 size={15} />
              <span>All scanned statements, market quotes, and transactions appear reconciled.</span>
            </div>
          ) : (
            <div className="space-y-2">
              {issues.map((iss) => (
                <div
                  key={iss.id}
                  className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)] flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                >
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-2 text-xs font-semibold text-[var(--app-fg)]">
                      <span className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-amber-500/15 text-amber-500">
                        {iss.severity}
                      </span>
                      <span>{iss.title}</span>
                      <span className="text-[10px] font-mono text-[var(--app-muted)]">[{iss.status}]</span>
                    </div>
                    <p className="text-[11px] text-[var(--app-muted)]">{iss.description}</p>
                    <p className="text-[11px] text-[var(--app-accent)]">{iss.suggested_resolution}</p>
                  </div>
                  {iss.status === "OPEN" && (
                    <div className="flex items-center gap-2 shrink-0">
                      <Button
                        size="xs"
                        variant="outline"
                        icon={<CheckCircle2 size={12} />}
                        onClick={() => void resolveIssue(iss.id, "RESOLVE")}
                      >
                        Resolve
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        icon={<XCircle size={12} />}
                        onClick={() => void resolveIssue(iss.id, "DISMISS")}
                      >
                        Dismiss
                      </Button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <StatementUploadModal
        isOpen={uploadOpen}
        onClose={() => setUploadOpen(false)}
        onSuccess={() => {
          onRefreshDashboard?.();
          void loadReconciliationIssues();
        }}
      />
    </div>
  );
}
