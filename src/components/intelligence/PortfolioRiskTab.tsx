"use client";

import React, { memo, useMemo } from "react";
import { Info, ShieldAlert, AlertTriangle, PieChart } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { Skeleton } from "@/components/ui/Skeleton";
import { EmptyState } from "@/components/ui/EmptyState";
import {
  usePortfolioRiskQuery,
  type AnalyticsSnapshotData,
  type CalculationProvenancePayload,
} from "@/hooks/usePortfolioQueries";

interface PortfolioRiskTabProps {
  analyticsData: AnalyticsSnapshotData | null | undefined;
  monthlySurplus: number;
  onInspectProvenance: (title: string, provenance: CalculationProvenancePayload | null | undefined) => void;
}

export const PortfolioRiskTab = memo(function PortfolioRiskTab({
  analyticsData,
  monthlySurplus,
  onInspectProvenance,
}: PortfolioRiskTabProps) {
  const payload = useMemo(() => {
    const bd = analyticsData?.portfolio?.breakdown;
    const holdings: Array<Record<string, unknown>> = [];
    if (bd) {
      if (Number(bd.stocks || 0) > 0) holdings.push({ symbol: "EQUITY_HOLDINGS", asset_class: "equity", current_value: Number(bd.stocks) });
      if (Number(bd.mutualFunds || 0) > 0) holdings.push({ symbol: "MUTUAL_FUNDS", asset_class: "mutual_fund", current_value: Number(bd.mutualFunds) });
      if (Number(bd.bonds || 0) > 0) holdings.push({ symbol: "FIXED_INCOME", asset_class: "debt_bonds", current_value: Number(bd.bonds) });
      if (Number(bd.bullion || 0) > 0) holdings.push({ symbol: "BULLION", asset_class: "bullion", current_value: Number(bd.bullion) });
    }
    const rawHoldings = (analyticsData as { holdings?: Array<Record<string, unknown>> } | null)?.holdings;
    const effectiveHoldings = Array.isArray(rawHoldings) && rawHoldings.length > 0 ? rawHoldings : holdings;

    const nwHistory = Array.isArray(analyticsData?.netWorthHistory)
      ? analyticsData.netWorthHistory
          .map((pt) => ({
            date: pt.month || pt.label || "",
            value: Number(pt.netWorth ?? pt.value ?? 0),
          }))
          .filter((pt) => pt.value > 0)
      : [];

    return {
      holdings: effectiveHoldings,
      monthly_investment_surplus: Math.max(0, monthlySurplus),
      ...(nwHistory.length >= 2 ? { valuation_series: nwHistory, frequency: "monthly" } : {}),
    };
  }, [analyticsData, monthlySurplus]);

  const { data: risk, isLoading } = usePortfolioRiskQuery(payload, Boolean(analyticsData));

  if (isLoading && !risk) {
    return (
      <div className="space-y-3" aria-busy="true">
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <Skeleton className="h-20 rounded-xl" />
          <Skeleton className="h-20 rounded-xl" />
          <Skeleton className="h-20 rounded-xl" />
          <Skeleton className="h-20 rounded-xl" />
        </div>
        <Skeleton className="h-44 rounded-xl" />
      </div>
    );
  }

  if (!risk) {
    return (
      <EmptyState
        compact
        headingLevel="h3"
        icon={<PieChart size={22} />}
        title="Portfolio Risk Analytics Unavailable"
        description="Add equity, mutual fund, bond, or bullion holdings to compute concentration, volatility, Sharpe, VaR, and drawdown analytics."
      />
    );
  }

  const metrics = risk.risk_adjusted_metrics;
  const conc = risk.concentration_risk;
  const sectors = conc?.sector_concentration?.sectors || [];
  const topHoldings = conc?.holding_weights?.slice(0, 6) || [];

  const limitations: string[] = [];
  if (metrics && !metrics.metrics_available && metrics.reason) {
    limitations.push(metrics.reason);
  }
  if (conc?.sector_concentration && !conc.sector_concentration.metadata_complete) {
    limitations.push(
      `Sector metadata incomplete (${conc.sector_concentration.unspecified_weight_pct}% UNSPECIFIED).`
    );
  }
  if (risk.mutual_fund_overlap?.requires_constituent_holdings_for_exact_overlap) {
    limitations.push("Mutual fund overlap uses scheme metadata heuristics until underlying constituent portfolios are imported.");
  }
  if (risk.benchmark_comparison?.source_disclosure) {
    limitations.push(`Benchmarks: ${risk.benchmark_comparison.source_disclosure}`);
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Badge variant={conc?.diversification_grade === "CONCENTRATED" ? "rose" : "emerald"} size="xs">
            {conc?.diversification_grade || "N/A"} (HHI {conc?.hhi ?? 0})
          </Badge>
          {metrics?.observation_count !== undefined && (
            <span className="text-[11px] font-mono text-[var(--app-muted)]">
              {metrics.observation_count} historical return obs
            </span>
          )}
        </div>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          icon={<Info size={12} />}
          onClick={() => onInspectProvenance("Portfolio Risk Analytics", risk.provenance)}
        >
          Explain Calculation
        </Button>
      </div>

      {/* Risk-Adjusted Metrics Grid */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
          <div className="text-[11px] text-[var(--app-muted)]">Annualized Volatility</div>
          <div className="text-base font-bold font-mono mt-0.5">
            {metrics?.annualized_volatility_pct !== null && metrics?.annualized_volatility_pct !== undefined
              ? `${metrics.annualized_volatility_pct.toFixed(2)}%`
              : "Insufficient History"}
          </div>
        </div>
        <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
          <div className="text-[11px] text-[var(--app-muted)]">Sharpe Ratio</div>
          <div className="text-base font-bold font-mono mt-0.5">
            {metrics?.sharpe_ratio !== null && metrics?.sharpe_ratio !== undefined
              ? metrics.sharpe_ratio.toFixed(2)
              : "N/A"}
          </div>
        </div>
        <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
          <div className="text-[11px] text-[var(--app-muted)]">Historical VaR (95%)</div>
          <div className="text-base font-bold font-mono text-amber-500 mt-0.5">
            {metrics?.historical_var_95_pct !== null && metrics?.historical_var_95_pct !== undefined
              ? `${metrics.historical_var_95_pct.toFixed(2)}%`
              : "N/A"}
          </div>
        </div>
        <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
          <div className="text-[11px] text-[var(--app-muted)]">Max Drawdown</div>
          <div className="text-base font-bold font-mono text-rose-400 mt-0.5">
            {metrics?.max_drawdown_pct !== null && metrics?.max_drawdown_pct !== undefined
              ? `${metrics.max_drawdown_pct.toFixed(2)}%`
              : "N/A"}
          </div>
          {metrics?.max_drawdown_peak_date && metrics?.max_drawdown_trough_date && (
            <div className="text-[10px] font-mono text-[var(--app-muted)]">
              {metrics.max_drawdown_peak_date} → {metrics.max_drawdown_trough_date}
            </div>
          )}
        </div>
      </div>

      {/* Concentration Breakdowns */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <div className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)] space-y-2">
          <div className="flex items-center justify-between text-xs font-bold">
            <span>Holding / Asset Concentration</span>
            <span className="font-mono text-[var(--app-muted)]">
              Top 1: {conc?.top_1_concentration_pct ?? 0}% · Top 3: {conc?.top_3_concentration_pct ?? 0}%
            </span>
          </div>
          {topHoldings.length === 0 ? (
            <div className="text-xs text-[var(--app-muted)]">No active holdings detected.</div>
          ) : (
            <div className="space-y-1.5">
              {topHoldings.map((h) => (
                <div key={h.symbol} className="flex items-center justify-between text-xs font-mono">
                  <span className="truncate">{h.symbol}</span>
                  <span>{h.weight_pct.toFixed(1)}%</span>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)] space-y-2">
          <div className="flex items-center justify-between text-xs font-bold">
            <span>Sector Concentration</span>
            <span className="font-mono text-[var(--app-muted)]">
              Sector HHI: {conc?.sector_concentration?.sector_hhi ?? 0}
            </span>
          </div>
          {sectors.length === 0 ? (
            <div className="text-xs text-[var(--app-muted)]">No sector classifications available.</div>
          ) : (
            <div className="space-y-1.5">
              {sectors.slice(0, 6).map((s) => (
                <div key={s.sector} className="flex items-center justify-between text-xs font-mono">
                  <span className="truncate">{s.sector}</span>
                  <span>{s.weight_pct.toFixed(1)}%</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Concentration Warnings */}
      {Array.isArray(conc?.warning_messages) && conc.warning_messages.length > 0 && (
        <div className="p-3 rounded-xl border border-amber-500/30 bg-amber-500/10 text-xs text-amber-700 dark:text-amber-300 space-y-1">
          {conc.warning_messages.map((w, i) => (
            <div key={i} className="flex items-center gap-1.5">
              <ShieldAlert size={13} className="shrink-0" />
              <span>{w}</span>
            </div>
          ))}
        </div>
      )}

      {/* Mandatory Data-Limitation Disclosure */}
      {limitations.length > 0 && (
        <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)] text-[11px] text-[var(--app-muted)] space-y-1">
          <div className="font-semibold text-[var(--app-fg)] flex items-center gap-1.5">
            <AlertTriangle size={12} className="text-amber-500" />
            <span>Data-Limitation Disclosure</span>
          </div>
          {limitations.map((lim, i) => (
            <div key={i}>• {lim}</div>
          ))}
        </div>
      )}
    </div>
  );
});
