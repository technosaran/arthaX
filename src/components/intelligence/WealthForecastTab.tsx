"use client";

import React, { memo, useId, useMemo, useState } from "react";
import { Info, TrendingUp, AlertCircle } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { Skeleton } from "@/components/ui/Skeleton";
import { formatINRClean } from "@/utils/money";
import { abbreviateINR } from "@/utils/chartMath";
import {
  useWealthForecastQuery,
  type CalculationProvenancePayload,
  type MonteCarloBandPoint,
} from "@/hooks/usePortfolioQueries";

interface WealthForecastTabProps {
  currentNetWorth: number;
  monthlyInvestment: number;
  onInspectProvenance: (title: string, provenance: CalculationProvenancePayload | null | undefined) => void;
}

export const WealthForecastTab = memo(function WealthForecastTab({
  currentNetWorth,
  monthlyInvestment,
  onInspectProvenance,
}: WealthForecastTabProps) {
  const [expectedReturnPct, setExpectedReturnPct] = useState(12);
  const [volatilityPct, setVolatilityPct] = useState(15);
  const [inflationPct, setInflationPct] = useState(6);
  const [activeBandIdx, setActiveBandIdx] = useState<number | null>(null);
  const chartTitleId = useId();

  const { data: forecast, isLoading } = useWealthForecastQuery(
    {
      current_net_worth: currentNetWorth,
      monthly_investment: Math.max(0, monthlyInvestment),
      annual_return_pct: expectedReturnPct,
      annual_volatility_pct: volatilityPct,
      inflation_pct: inflationPct,
      horizon_years: 10,
      num_simulations: 500,
    },
    true
  );

  const milestones = useMemo(() => {
    const map = forecast?.milestone_horizons;
    if (!map) return [];
    return (["1y", "3y", "5y", "10y"] as const)
      .map((k) => ({ key: k, item: map[k] }))
      .filter((entry) => Boolean(entry.item));
  }, [forecast]);

  const bands: MonteCarloBandPoint[] = useMemo(() => {
    return Array.isArray(forecast?.monte_carlo_bands) ? forecast.monte_carlo_bands : [];
  }, [forecast]);

  // SVG fan chart geometry
  const svgWidth = 640;
  const svgHeight = 230;
  const padL = 62;
  const padR = 24;
  const padT = 22;
  const padB = 34;
  const plotW = svgWidth - padL - padR;
  const plotH = svgHeight - padT - padB;

  const chartGeometry = useMemo(() => {
    if (bands.length === 0) return null;
    const maxVal = Math.max(...bands.map((b) => b.p90_nominal), currentNetWorth, 1);
    const minVal = Math.min(...bands.map((b) => b.p10_nominal), currentNetWorth, 0);
    const span = Math.max(1, maxVal - minVal);
    const yFor = (val: number) => padT + plotH - ((val - minVal) / span) * plotH;
    const xFor = (idx: number) =>
      padL + (bands.length === 1 ? plotW / 2 : (idx / (bands.length - 1)) * plotW);

    const pts = bands.map((b, idx) => ({
      ...b,
      idx,
      x: xFor(idx),
      yP10: yFor(b.p10_nominal),
      yP25: yFor(b.p25_nominal),
      yP50: yFor(b.p50_median_nominal),
      yP75: yFor(b.p75_nominal),
      yP90: yFor(b.p90_nominal),
    }));

    const outerPolygon =
      pts.map((p) => `${p.x},${p.yP90}`).join(" ") +
      " " +
      [...pts].reverse().map((p) => `${p.x},${p.yP10}`).join(" ");
    const innerPolygon =
      pts.map((p) => `${p.x},${p.yP75}`).join(" ") +
      " " +
      [...pts].reverse().map((p) => `${p.x},${p.yP25}`).join(" ");
    const medianPath = pts.map((p, i) => `${i === 0 ? "M" : "L"} ${p.x} ${p.yP50}`).join(" ");
    const yTicks = [0, 0.5, 1].map((r) => {
      const val = minVal + span * r;
      return { val, y: yFor(val), label: abbreviateINR(val) };
    });

    return { pts, outerPolygon, innerPolygon, medianPath, yTicks };
  }, [bands, currentNetWorth, padL, padT, plotH, plotW]);

  const handlePointKeyDown = (idx: number, e: React.KeyboardEvent) => {
    if (bands.length === 0) return;
    if (e.key === "ArrowRight") {
      e.preventDefault();
      setActiveBandIdx((idx + 1) % bands.length);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      setActiveBandIdx((idx - 1 + bands.length) % bands.length);
    } else if (e.key === "Home") {
      e.preventDefault();
      setActiveBandIdx(0);
    } else if (e.key === "End") {
      e.preventDefault();
      setActiveBandIdx(bands.length - 1);
    }
  };

  const activePoint =
    activeBandIdx !== null && chartGeometry?.pts[activeBandIdx]
      ? chartGeometry.pts[activeBandIdx]
      : chartGeometry?.pts[chartGeometry.pts.length - 1] ?? null;

  return (
    <div className="space-y-4">
      {/* Header & Assumptions vs Historical Distinction */}
      <div className="flex flex-wrap items-center justify-between gap-2 p-3 rounded-xl border border-amber-500/25 bg-amber-500/5 text-xs">
        <div className="flex items-center gap-2 text-amber-700 dark:text-amber-300">
          <AlertCircle size={14} className="shrink-0" />
          <span>
            <strong>Assumptions vs Historical Data:</strong> Parametric lognormal Monte Carlo simulation (
            {forecast?.assumptions_vs_historical?.simulations ?? 500} paths,{" "}
            {forecast?.assumptions_vs_historical?.expected_annual_return_pct ?? expectedReturnPct}% return,{" "}
            {forecast?.assumptions_vs_historical?.assumed_annual_volatility_pct ?? volatilityPct}% volatility,{" "}
            {forecast?.assumptions_vs_historical?.assumed_inflation_pct ?? inflationPct}% inflation).{" "}
            <em>Not a historical backtest or guaranteed return.</em>
          </span>
        </div>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          icon={<Info size={12} />}
          onClick={() => onInspectProvenance("1–10Y Net Worth & Monte Carlo Forecast", forecast?.provenance)}
        >
          Explain Calculation
        </Button>
      </div>

      {/* Adjustable Assumption Controls */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <label className="text-xs space-y-1">
          <span className="text-[var(--app-muted)]">Expected Return (% p.a.)</span>
          <input
            type="number"
            min={1}
            max={25}
            step="0.5"
            value={expectedReturnPct}
            onChange={(e) => setExpectedReturnPct(Math.max(1, Math.min(25, Number(e.target.value) || 12)))}
            className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] font-mono text-xs"
          />
        </label>
        <label className="text-xs space-y-1">
          <span className="text-[var(--app-muted)]">Assumed Volatility (% p.a.)</span>
          <input
            type="number"
            min={0}
            max={50}
            step="1"
            value={volatilityPct}
            onChange={(e) => setVolatilityPct(Math.max(0, Math.min(50, Number(e.target.value) || 15)))}
            className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] font-mono text-xs"
          />
        </label>
        <label className="text-xs space-y-1">
          <span className="text-[var(--app-muted)]">Assumed Inflation (% p.a.)</span>
          <input
            type="number"
            min={0}
            max={15}
            step="0.5"
            value={inflationPct}
            onChange={(e) => setInflationPct(Math.max(0, Math.min(15, Number(e.target.value) || 6)))}
            className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] font-mono text-xs"
          />
        </label>
      </div>

      {isLoading && !forecast ? (
        <div className="space-y-3" aria-busy="true">
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <Skeleton className="h-24 rounded-xl" />
            <Skeleton className="h-24 rounded-xl" />
            <Skeleton className="h-24 rounded-xl" />
            <Skeleton className="h-24 rounded-xl" />
          </div>
          <Skeleton className="h-56 rounded-xl" />
        </div>
      ) : (
        <>
          {/* 1/3/5/10-Year Projection Milestones */}
          {milestones.length > 0 && (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              {milestones.map(({ key, item }) => (
                <div
                  key={key}
                  className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)] space-y-1"
                >
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-mono uppercase text-[var(--app-muted)]">
                      {item.year}-Year Milestone
                    </span>
                    <Badge variant="sky" size="xs">
                      ASSUMED
                    </Badge>
                  </div>
                  <div className="text-base font-extrabold font-mono text-[var(--app-fg)]">
                    {formatINRClean(item.base_nominal)}
                  </div>
                  <div className="text-[11px] font-mono text-emerald-500">
                    Real (Today&apos;s ₹): {formatINRClean(item.base_real_inflation_adjusted)}
                  </div>
                  <div className="text-[10px] font-mono text-[var(--app-muted)] flex justify-between pt-1 border-t border-[var(--app-border-subtle)]">
                    <span>Adv: {abbreviateINR(item.adverse_nominal)}</span>
                    <span>Opt: {abbreviateINR(item.best_nominal)}</span>
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Monte Carlo Fan Chart */}
          {chartGeometry && (
            <div className="p-4 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)] space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-bold text-[var(--app-fg)]">
                  <TrendingUp size={14} className="text-emerald-500" />
                  <span>Monte Carlo Net Worth Fan Chart (P10 – P90 Confidence Bands)</span>
                </div>
                {activePoint && (
                  <div className="text-[11px] font-mono text-[var(--app-muted)]">
                    Year {activePoint.year}: P10 {abbreviateINR(activePoint.p10_nominal)} · Median{" "}
                    <strong className="text-emerald-500">{formatINRClean(activePoint.p50_median_nominal)}</strong> · P90{" "}
                    {abbreviateINR(activePoint.p90_nominal)}
                  </div>
                )}
              </div>

              <svg
                role="img"
                aria-label="Monte Carlo Net Worth Projection Fan Chart across 1, 3, 5, and 10 year horizons"
                aria-labelledby={chartTitleId}
                viewBox={`0 0 ${svgWidth} ${svgHeight}`}
                className="w-full h-52 overflow-visible"
              >
                <title id={chartTitleId}>
                  Monte Carlo Net Worth Projection Fan Chart (P10, P25, P50 Median, P75, P90)
                </title>
                {chartGeometry.yTicks.map((t, i) => (
                  <g key={i}>
                    <line
                      x1={padL}
                      y1={t.y}
                      x2={svgWidth - padR}
                      y2={t.y}
                      stroke="var(--app-border-subtle)"
                      strokeDasharray="3 3"
                    />
                    <text
                      x={padL - 8}
                      y={t.y + 3}
                      textAnchor="end"
                      className="text-[9px] font-mono fill-current opacity-60"
                    >
                      {t.label}
                    </text>
                  </g>
                ))}
                {/* Outer P10-P90 Band */}
                <polygon points={chartGeometry.outerPolygon} fill="#10b981" fillOpacity="0.12" />
                {/* Inner P25-P75 Band */}
                <polygon points={chartGeometry.innerPolygon} fill="#10b981" fillOpacity="0.24" />
                {/* P50 Median Path */}
                <path
                  d={chartGeometry.medianPath}
                  fill="none"
                  stroke="#10b981"
                  strokeWidth="2.5"
                />
                {/* Interactive Year Nodes */}
                {chartGeometry.pts.map((pt, idx) => (
                  <g
                    key={pt.year}
                    tabIndex={0}
                    role="button"
                    aria-label={`Year ${pt.year}: Median ${formatINRClean(pt.p50_median_nominal)}, P10 ${formatINRClean(pt.p10_nominal)}, P90 ${formatINRClean(pt.p90_nominal)}`}
                    onMouseEnter={() => setActiveBandIdx(idx)}
                    onFocus={() => setActiveBandIdx(idx)}
                    onKeyDown={(e) => handlePointKeyDown(idx, e)}
                    className="cursor-pointer outline-none"
                  >
                    <circle cx={pt.x} cy={pt.yP50} r={5} fill="#10b981" stroke="var(--app-card)" strokeWidth={2} />
                    <text
                      x={pt.x}
                      y={svgHeight - 10}
                      textAnchor="middle"
                      className="text-[10px] font-mono fill-current opacity-75"
                    >
                      {pt.year}Y
                    </text>
                  </g>
                ))}
              </svg>
            </div>
          )}
        </>
      )}
    </div>
  );
});
