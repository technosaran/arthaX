"use client";

import React, { useState, useEffect, useCallback, useMemo } from "react";
import { ShieldAlert, HeartPulse, ShieldCheck, Umbrella, RefreshCw } from "lucide-react";
import { fetchWithNetworkRetry, readJsonSafe } from "@/utils/apiClient";
import { formatINRClean, sumMoney } from "@/utils/money";
import { getCurrentMonthYear } from "@/utils/monthUtils";
import { PageHeader } from "@/components/ui/PageHeader";
import { Input } from "@/components/ui/Input";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CardSkeleton } from "@/components/ui/Skeleton";

export default function EssentialsSection({
  onNavigate,
}: {
  onNavigate?: (tab: string) => void;
} = {}) {
  const [loading, setLoading] = useState(true);
  const [liquidCash, setLiquidCash] = useState(0);
  const [monthlyExpense, setMonthlyExpense] = useState(0);
  const [monthlyIncome, setMonthlyIncome] = useState(0);
  const [healthCoverVault, setHealthCoverVault] = useState(0);
  const [lifeCoverVault, setLifeCoverVault] = useState(0);

  // Interactive overrides
  const [dependents, setDependents] = useState("2");
  const [customExpense, setCustomExpense] = useState("");
  const [customHealthCover, setCustomHealthCover] = useState("");
  const [customLifeCover, setCustomLifeCover] = useState("");

  const loadEssentials = useCallback(async () => {
    setLoading(true);
    try {
      const month = getCurrentMonthYear();
      const [analyticsRes, wealthRes] = await Promise.all([
        fetchWithNetworkRetry(`/api/v1/analytics?month=${encodeURIComponent(month)}`),
        fetchWithNetworkRetry("/api/v1/wealth"),
      ]);
      const aJson = await readJsonSafe<{
        success?: boolean;
        data?: {
          portfolio?: { breakdown?: { liquidCash?: number } };
          monthlyCashFlow?: { totalIncome?: number; totalExpense?: number };
        };
      }>(analyticsRes);
      const wJson = await readJsonSafe<{
        success?: boolean;
        data?: { summary?: { lifeCover?: number; healthCover?: number } };
      }>(wealthRes);

      if (aJson?.success && aJson.data) {
        setLiquidCash(Number(aJson.data.portfolio?.breakdown?.liquidCash || 0));
        setMonthlyExpense(Number(aJson.data.monthlyCashFlow?.totalExpense || 0));
        setMonthlyIncome(Number(aJson.data.monthlyCashFlow?.totalIncome || 0));
      }
      if (wJson?.success && wJson.data?.summary) {
        setHealthCoverVault(Number(wJson.data.summary.healthCover || 0));
        setLifeCoverVault(Number(wJson.data.summary.lifeCover || 0));
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const t = setTimeout(() => {
      void loadEssentials();
    }, 0);
    return () => clearTimeout(t);
  }, [loadEssentials]);

  const effectiveMonthlyExpense = useMemo(() => {
    const c = Number(customExpense);
    return Number.isFinite(c) && c > 0 ? c : monthlyExpense;
  }, [customExpense, monthlyExpense]);

  const effectiveHealthCover = useMemo(() => {
    const c = Number(customHealthCover);
    return customHealthCover !== "" && Number.isFinite(c) ? c : healthCoverVault;
  }, [customHealthCover, healthCoverVault]);

  const effectiveLifeCover = useMemo(() => {
    const c = Number(customLifeCover);
    return customLifeCover !== "" && Number.isFinite(c) ? c : lifeCoverVault;
  }, [customLifeCover, lifeCoverVault]);

  const depsCount = Math.max(0, Math.min(10, Number(dependents) || 0));
  const minHealthRec = depsCount >= 3 ? 1000000 : 500000;
  const goodHealthRec = depsCount >= 3 ? 2000000 : 1000000;

  const emergencyTarget = effectiveMonthlyExpense * 6;
  const runwayMonths =
    effectiveMonthlyExpense > 0 ? liquidCash / effectiveMonthlyExpense : null;
  const emergencyGap = Math.max(0, emergencyTarget - liquidCash);

  const recommendedTermCover = Math.max(
    5000000,
    sumMoney([effectiveMonthlyExpense * 12 * 12, monthlyIncome * 12 * 10]) / 2
  );

  const healthStatus =
    effectiveHealthCover >= goodHealthRec
      ? { label: "Strong", variant: "success" as const }
      : effectiveHealthCover >= minHealthRec
      ? { label: "Minimum Met", variant: "warning" as const }
      : { label: "Risky", variant: "danger" as const };

  const lifeStatus =
    effectiveLifeCover >= recommendedTermCover
      ? { label: "Adequate", variant: "success" as const }
      : effectiveLifeCover > 0
      ? { label: "Underinsured", variant: "warning" as const }
      : { label: "Missing", variant: "danger" as const };

  return (
    <div
      className="app-section-scroll flex-1 h-full p-4 sm:p-6 md:p-8 overflow-y-auto transition-colors select-none"
      style={{ backgroundColor: "var(--app-bg)", color: "var(--app-fg)" }}
    >
      <PageHeader
        title="Financial Essentials & Protection"
        description="Audit your emergency fund runway, health insurance cover adequacy, and term life protection."
        icon={<ShieldAlert size={24} className="text-[var(--app-accent)]" />}
        actions={
          <Button
            size="sm"
            variant="outline"
            icon={<RefreshCw size={13} />}
            onClick={() => void loadEssentials()}
          >
            Refresh
          </Button>
        }
      />

      <div className="max-w-7xl space-y-6">
        {loading ? (
          <CardSkeleton rows={5} />
        ) : (
          <>
            {/* Profile Baseline Strip */}
            <div
              className="rounded-2xl p-5 border border-[var(--app-border)] grid grid-cols-1 sm:grid-cols-4 gap-4"
              style={{ backgroundColor: "var(--app-card)" }}
            >
              <Input
                label="Monthly Expense Baseline (₹)"
                type="number"
                placeholder={String(Math.round(monthlyExpense))}
                value={customExpense}
                onChange={(e) => setCustomExpense(e.target.value)}
              />
              <Input
                label="Dependents Covered"
                type="number"
                min={0}
                max={10}
                value={dependents}
                onChange={(e) => setDependents(e.target.value)}
              />
              <Input
                label="Health Cover Override (₹)"
                type="number"
                placeholder={String(Math.round(healthCoverVault))}
                value={customHealthCover}
                onChange={(e) => setCustomHealthCover(e.target.value)}
              />
              <Input
                label="Term Life Cover Override (₹)"
                type="number"
                placeholder={String(Math.round(lifeCoverVault))}
                value={customLifeCover}
                onChange={(e) => setCustomLifeCover(e.target.value)}
              />
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
              {/* 1. Emergency Fund */}
              <div
                className="rounded-2xl p-5 sm:p-6 border border-[var(--app-border)] space-y-4 flex flex-col justify-between"
                style={{ backgroundColor: "var(--app-card)" }}
              >
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-bold flex items-center gap-2">
                      <ShieldCheck size={16} className="text-emerald-500" />
                      Emergency Fund
                    </span>
                    <Badge
                      size="xs"
                      variant={
                        runwayMonths === null || runwayMonths >= 6
                          ? "success"
                          : runwayMonths >= 3
                          ? "warning"
                          : "danger"
                      }
                    >
                      {runwayMonths === null
                        ? "No Burn"
                        : runwayMonths >= 6
                        ? "Healthy (6m+)"
                        : runwayMonths >= 3
                        ? "Building"
                        : "Critical (<3m)"}
                    </Badge>
                  </div>
                  <div className="text-2xl font-extrabold font-mono">
                    {runwayMonths !== null ? `${runwayMonths.toFixed(1)} months` : "99+ months"}
                  </div>
                  <div className="text-xs text-[var(--app-muted)] space-y-1 font-mono">
                    <div>Liquid Cash: {formatINRClean(liquidCash)}</div>
                    <div>6-Month Target: {formatINRClean(emergencyTarget)}</div>
                    {emergencyGap > 0 && (
                      <div className="text-amber-500 font-semibold">
                        Shortfall: {formatINRClean(emergencyGap)}
                      </div>
                    )}
                  </div>
                </div>
                {onNavigate && (
                  <button
                    type="button"
                    onClick={() => onNavigate("goals")}
                    className="text-xs font-semibold text-[var(--app-accent)] hover:underline text-left cursor-pointer"
                  >
                    Create Emergency Fund Goal →
                  </button>
                )}
              </div>

              {/* 2. Health Insurance */}
              <div
                className="rounded-2xl p-5 sm:p-6 border border-[var(--app-border)] space-y-4 flex flex-col justify-between"
                style={{ backgroundColor: "var(--app-card)" }}
              >
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-bold flex items-center gap-2">
                      <HeartPulse size={16} className="text-rose-500" />
                      Health Insurance
                    </span>
                    <Badge size="xs" variant={healthStatus.variant}>
                      {healthStatus.label}
                    </Badge>
                  </div>
                  <div className="text-2xl font-extrabold font-mono">
                    {formatINRClean(effectiveHealthCover)}
                  </div>
                  <div className="w-full h-2 rounded-full bg-[var(--app-track-bg)] overflow-hidden">
                    <div
                      className={`h-full rounded-full ${
                        effectiveHealthCover >= goodHealthRec
                          ? "bg-emerald-500"
                          : effectiveHealthCover >= minHealthRec
                          ? "bg-amber-500"
                          : "bg-rose-500"
                      }`}
                      style={{
                        width: `${Math.min(100, Math.round((effectiveHealthCover / goodHealthRec) * 100))}%`,
                      }}
                    />
                  </div>
                  <div className="text-xs text-[var(--app-muted)] font-mono">
                    Recommended Min {formatINRClean(minHealthRec)} · Good {formatINRClean(goodHealthRec)} ({depsCount} dependents)
                  </div>
                </div>
                {onNavigate && (
                  <button
                    type="button"
                    onClick={() => onNavigate("wealth-vault")}
                    className="text-xs font-semibold text-[var(--app-accent)] hover:underline text-left cursor-pointer"
                  >
                    Manage Health Policies →
                  </button>
                )}
              </div>

              {/* 3. Term Life Protection */}
              <div
                className="rounded-2xl p-5 sm:p-6 border border-[var(--app-border)] space-y-4 flex flex-col justify-between"
                style={{ backgroundColor: "var(--app-card)" }}
              >
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-bold flex items-center gap-2">
                      <Umbrella size={16} className="text-sky-500" />
                      Term Life Cover
                    </span>
                    <Badge size="xs" variant={lifeStatus.variant}>
                      {lifeStatus.label}
                    </Badge>
                  </div>
                  <div className="text-2xl font-extrabold font-mono">
                    {formatINRClean(effectiveLifeCover)}
                  </div>
                  <div className="text-xs text-[var(--app-muted)] space-y-1 font-mono">
                    <div>Recommended Cover: {formatINRClean(recommendedTermCover)}</div>
                    {effectiveLifeCover < recommendedTermCover && (
                      <div className="text-amber-500 font-semibold">
                        Gap: {formatINRClean(recommendedTermCover - effectiveLifeCover)}
                      </div>
                    )}
                  </div>
                </div>
                {onNavigate && (
                  <button
                    type="button"
                    onClick={() => onNavigate("wealth-vault")}
                    className="text-xs font-semibold text-[var(--app-accent)] hover:underline text-left cursor-pointer"
                  >
                    Add Term Policy →
                  </button>
                )}
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
