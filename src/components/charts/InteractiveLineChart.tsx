"use client";

import { useState, useMemo, useRef, useId, memo } from "react";
import {
  TrendingUp,
  TrendingDown,
  Minus,
  Calendar,
  Award,
} from "lucide-react";
import {
  getNiceScale,
  abbreviateINR,
} from "@/utils/chartMath";

export interface LinePoint {
  key?: string;
  label: string; // e.g. "Jun", "Jul"
  fullLabel?: string; // e.g. "July 2026"
  value: number;
  count?: number; // Optional number of transactions
  [key: string]: unknown;
}

export interface InteractiveLineChartProps {
  data: LinePoint[];
  color?: string; // Modern emerald "#10b981", rose "#f43f5e", cyan, etc.
  gradientId?: string;
  title?: string;
  subtitle?: string;
  formatter?: (val: number) => string;
  emptyMessage?: string;
  className?: string;
  type?: "expense" | "income" | "networth";
  selectedKey?: string | null;
  onPointSelect?: (point: LinePoint, index: number) => void;
  hideValues?: boolean;
}

function InteractiveLineChart({
  data,
  color = "#10b981",
  gradientId,
  title,
  subtitle,
  formatter = (val: number) =>
    new Intl.NumberFormat("en-IN", {
      style: "currency",
      currency: "INR",
      maximumFractionDigits: 0,
    }).format(val),
  emptyMessage = "No historical trajectory data available for this period.",
  className = "",
  type = "income",
  selectedKey = null,
  onPointSelect,
  hideValues = false,
}: InteractiveLineChartProps) {
  const autoGradId = useId();
  const resolvedGradientId = gradientId || `interactiveChartGradient-${autoGradId}`;
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const pointRefs = useRef<Array<SVGGElement | null>>([]);
  const chartTitleId = useId();

  // SVG coordinate boundaries (600 x 210)
  const svgWidth = 600;
  const svgHeight = 210;
  const paddingLeft = 58;
  const paddingRight = 20;
  const paddingTop = 26;
  const paddingBottom = 40;
  const plotWidth = svgWidth - paddingLeft - paddingRight;
  const plotHeight = svgHeight - paddingTop - paddingBottom;
  const baselineY = paddingTop + plotHeight;

  // Maximum value calculation
  const rawMax = useMemo(() => {
    if (!data || data.length === 0) return 0;
    return Math.max(...data.map((d) => d.value), 0);
  }, [data]);

  const isNetWorth = type === "networth";

  const latestVal = useMemo(() => {
    if (!data || data.length === 0) return 0;
    return Number(data[data.length - 1]?.value) || 0;
  }, [data]);

  const netWorthDelta = useMemo(() => {
    if (!isNetWorth || !data || data.length < 2) return null;
    const first = Number(data[0]?.value) || 0;
    const last = Number(data[data.length - 1]?.value) || 0;
    return last - first;
  }, [isNetWorth, data]);

  // Total and Average across all points (monthly cashflow mode)
  const totalVal = useMemo(() => {
    if (!data || data.length === 0) return 0;
    return data.reduce((sum, d) => sum + d.value, 0);
  }, [data]);

  const averageVal = useMemo(() => {
    if (!data || data.length === 0) return 0;
    return totalVal / data.length;
  }, [data, totalVal]);

  // Nice scale calculations: rounded intervals
  const scale = useMemo(() => {
    return getNiceScale(rawMax, 4);
  }, [rawMax]);

  const maxVal = scale.max;

  // Peak point for highlighting
  const peakPoint = useMemo(() => {
    if (!data || data.length === 0) return null;
    const sorted = [...data].sort((a, b) => b.value - a.value);
    return sorted[0]?.value > 0 ? sorted[0] : null;
  }, [data]);

  // Compute (x, y) coordinates for each data point
  const points = useMemo(() => {
    const count = data.length;
    if (count === 0) return [];

    return data.map((item, idx) => {
      // Center each bar inside its own horizontal slot so the first/last bars never overlap Y-axis ticks or clip edges
      const x =
        paddingLeft +
        (count > 0 ? ((idx + 0.5) / count) * plotWidth : plotWidth / 2);
      const ratio = maxVal > 0 ? Math.min(1, Math.max(0, item.value / maxVal)) : 0;
      const y = paddingTop + plotHeight - ratio * plotHeight;
      return {
        ...item,
        x,
        y,
        index: idx,
      };
    });
  }, [data, maxVal, plotWidth, plotHeight, paddingLeft, paddingTop]);

  // Identify index of peak point
  const peakPointIndex = useMemo(() => {
    if (!peakPoint) return -1;
    return points.findIndex((pt) => pt.value === peakPoint.value);
  }, [peakPoint, points]);

  // Y-axis horizontal ticks
  const yTicks = useMemo(() => {
    return scale.ticks.map((val) => {
      const ratio = maxVal > 0 ? val / maxVal : 0;
      const y = paddingTop + plotHeight - ratio * plotHeight;
      return {
        val,
        y,
        label: abbreviateINR(val),
      };
    });
  }, [scale, maxVal, paddingTop, plotHeight]);

  // Bar column geometry for Bar view
  const barColumns = useMemo(() => {
    const count = points.length;
    if (count === 0) return [];
    const slotWidth = plotWidth / count;
    const colWidth = Math.min(38, Math.max(20, slotWidth * 0.46));

    return points.map((pt) => {
      const barHeight = Math.max(0, baselineY - pt.y);
      return {
        ...pt,
        slotX: pt.x - slotWidth / 2,
        slotWidth,
        barX: pt.x - colWidth / 2,
        barY: pt.y,
        barWidth: colWidth,
        barHeight,
      };
    });
  }, [points, plotWidth, baselineY]);

  // Mouse / Touch hover tracking
  const handlePointerMove = (clientX: number) => {
    if (!svgRef.current || points.length === 0) return;
    const rect = svgRef.current.getBoundingClientRect();
    const relativeX = (clientX - rect.left) * (svgWidth / rect.width);

    let closestIdx = 0;
    let minDistance = Infinity;

    points.forEach((pt, i) => {
      const dist = Math.abs(pt.x - relativeX);
      if (dist < minDistance) {
        minDistance = dist;
        closestIdx = i;
      }
    });

    setHoveredIdx(closestIdx);
  };

  const activePoint =
    hoveredIdx !== null && points[hoveredIdx] ? points[hoveredIdx] : null;

  const focusPointAtIndex = (nextIdx: number) => {
    if (points.length === 0) return;
    const clamped = Math.max(0, Math.min(points.length - 1, nextIdx));
    setHoveredIdx(clamped);
    pointRefs.current[clamped]?.focus();
  };

  const handlePointKeyDown = (idx: number, e: React.KeyboardEvent) => {
    if (points.length === 0) return;
    switch (e.key) {
      case "ArrowRight":
        e.preventDefault();
        focusPointAtIndex(idx + 1 < points.length ? idx + 1 : 0);
        break;
      case "ArrowLeft":
        e.preventDefault();
        focusPointAtIndex(idx - 1 >= 0 ? idx - 1 : points.length - 1);
        break;
      case "Home":
        e.preventDefault();
        focusPointAtIndex(0);
        break;
      case "End":
        e.preventDefault();
        focusPointAtIndex(points.length - 1);
        break;
      case "Escape":
        e.preventDefault();
        setHoveredIdx(null);
        break;
      case "Enter":
      case " ":
        if (onPointSelect && points[idx]?.key) {
          e.preventDefault();
          onPointSelect(points[idx], idx);
        }
        break;
    }
  };

  // Month-over-Month Delta
  const momGrowth = useMemo(() => {
    if (!activePoint || activePoint.index === 0) return null;
    const prev = points[activePoint.index - 1].value;
    const curr = activePoint.value;
    if (prev === 0 && curr === 0) return 0;
    if (prev === 0) return 100;
    return ((curr - prev) / prev) * 100;
  }, [activePoint, points]);

  // Percentage of Total
  const activePercentOfTotal = useMemo(() => {
    if (!activePoint || totalVal <= 0) return 0;
    return (activePoint.value / totalVal) * 100;
  }, [activePoint, totalVal]);

  const isAllZero = rawMax === 0;

  return (
    <div className={`w-full flex flex-col justify-between select-none ${className}`}>
      {/* Top Chart Header & Telemetry Badges */}
      <div
        className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 mb-2 border-b"
        style={{ borderColor: "var(--app-border-subtle)" }}
      >
        <div>
          {title && (
            <h2 className="text-sm font-extrabold tracking-tight flex items-center gap-2">
              <span>{title}</span>
              <span
                className="w-2 h-2 rounded-full ring-2 ring-opacity-30"
                style={{
                  backgroundColor: color,
                  boxShadow: `0 0 8px ${color}`,
                }}
              />
            </h2>
          )}
          {subtitle && (
            <p className="text-[11px] opacity-60 font-mono mt-0.5">{subtitle}</p>
          )}
        </div>

        {/* Right Section: Metrics + View Toggle */}
        <div className="flex items-center flex-wrap gap-2">
          {/* Primary Summary Badge */}
          {isNetWorth ? (
            data.length > 0 && (
              <div
                className="px-2.5 py-1 rounded-lg border text-[10px] font-mono font-bold flex items-center gap-1.5 shadow-xs"
                style={{
                  borderColor: "var(--app-border-subtle)",
                  backgroundColor: "var(--app-card)",
                }}
              >
                <span className="opacity-55 uppercase text-[9px] tracking-wider">Latest:</span>
                <span style={{ color }}>{hideValues ? "••••••" : abbreviateINR(latestVal)}</span>
              </div>
            )
          ) : (
            totalVal > 0 && (
              <div
                className="px-2.5 py-1 rounded-lg border text-[10px] font-mono font-bold flex items-center gap-1.5 shadow-xs"
                style={{
                  borderColor: "var(--app-border-subtle)",
                  backgroundColor: "var(--app-card)",
                }}
              >
                <span className="opacity-55 uppercase text-[9px] tracking-wider">6M Total:</span>
                <span style={{ color }}>{hideValues ? "••••••" : abbreviateINR(totalVal)}</span>
              </div>
            )
          )}

          {/* Peak Badge */}
          {peakPoint && (
            <div
              className="px-2.5 py-1 rounded-lg border text-[10px] font-mono font-bold flex items-center gap-1.5 shadow-xs"
              style={{
                borderColor: "var(--app-border-subtle)",
                backgroundColor: "var(--app-card)",
                color: color,
              }}
            >
              <Award size={11} className="opacity-80" />
              <span className="opacity-60 text-[9px] uppercase tracking-wider">Peak:</span>
              <span>{hideValues ? "••••••" : abbreviateINR(peakPoint.value)}</span>
              <span className="text-[9px] opacity-60">({peakPoint.label})</span>
            </div>
          )}

          {/* Secondary Metric Badge: Net Change for Net Worth, Monthly Avg for Cashflow */}
          {isNetWorth ? (
            netWorthDelta !== null && (
              <div
                className="hidden sm:flex px-2.5 py-1 rounded-lg border text-[10px] font-mono font-semibold shadow-xs items-center gap-1"
                style={{
                  borderColor: "var(--app-border-subtle)",
                  backgroundColor: "var(--app-card)",
                }}
              >
                <span className="opacity-55 uppercase text-[9px]">Change:</span>
                <span className={netWorthDelta >= 0 ? "text-emerald-400" : "text-rose-400"}>
                  {hideValues
                    ? "••••••"
                    : `${netWorthDelta >= 0 ? "+" : "-"}${abbreviateINR(Math.abs(netWorthDelta))}`}
                </span>
              </div>
            )
          ) : (
            averageVal > 0 && (
              <div
                className="hidden sm:flex px-2.5 py-1 rounded-lg border text-[10px] font-mono font-medium opacity-80 shadow-xs"
                style={{
                  borderColor: "var(--app-border-subtle)",
                  backgroundColor: "var(--app-card)",
                }}
              >
                <span className="opacity-55 uppercase text-[9px] mr-1">Avg:</span>
                <span>{hideValues ? "••••••" : `${abbreviateINR(averageVal)}/mo`}</span>
              </div>
            )
          )}
        </div>
      </div>

      {/* Interactive Chart Canvas */}
      <div className="relative w-full overflow-visible">
        {data.length === 0 ? (
          <div className="h-48 flex flex-col items-center justify-center text-center p-6 text-xs opacity-60">
            <Calendar size={28} className="opacity-40 mb-2" />
            <p className="font-semibold">{emptyMessage}</p>
          </div>
        ) : (
          <svg
            ref={svgRef}
            role="img"
            aria-label={
              title
                ? `${title}${subtitle ? ` — ${subtitle}` : ""} (${data.length} data points)`
                : `Interactive ${type} chart (${data.length} data points)`
            }
            aria-labelledby={chartTitleId}
            viewBox={`0 0 ${svgWidth} ${svgHeight}`}
            className={`w-full h-48 sm:h-52 overflow-visible ${
              onPointSelect ? "cursor-pointer touch-pan-y" : "cursor-crosshair touch-none"
            }`}
            onMouseMove={(e) => handlePointerMove(e.clientX)}
            onMouseLeave={() => setHoveredIdx(null)}
            onTouchMove={(e) => {
              if (e.touches[0]) handlePointerMove(e.touches[0].clientX);
            }}
            onTouchEnd={() => setHoveredIdx(null)}
          >
            <title id={chartTitleId}>
              {title ? `${title}${subtitle ? ` (${subtitle})` : ""}` : `Interactive ${type} chart`}
            </title>
            <defs>
              {/* Bar gradient with vibrant top cap */}
              <linearGradient id={`barGradient-${resolvedGradientId}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={color} stopOpacity="0.95" />
                <stop offset="50%" stopColor={color} stopOpacity="0.75" />
                <stop offset="100%" stopColor={color} stopOpacity="0.35" />
              </linearGradient>

              {/* Ghost slot track gradient for empty months in Bar view */}
              <linearGradient id={`ghostSlot-${resolvedGradientId}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="currentColor" stopOpacity="0.05" />
                <stop offset="100%" stopColor="currentColor" stopOpacity="0.01" />
              </linearGradient>

              {/* Laser crosshair scanning beam */}
              <linearGradient id={`crosshairBeam-${resolvedGradientId}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={color} stopOpacity="0.1" />
                <stop offset="50%" stopColor={color} stopOpacity="0.8" />
                <stop offset="100%" stopColor={color} stopOpacity="0.15" />
              </linearGradient>
            </defs>

            {/* Horizontal Reference Grid Lines & Nice Ticks */}
            {yTicks.map((tick, idx) => {
              const isBase = tick.val === 0;
              return (
                <g key={idx}>
                  <line
                    x1={paddingLeft}
                    y1={tick.y}
                    x2={svgWidth - paddingRight}
                    y2={tick.y}
                    stroke="var(--app-border-subtle)"
                    strokeDasharray={isBase ? undefined : "3 4"}
                    strokeWidth={isBase ? 1.25 : 0.75}
                    opacity={isBase ? 0.85 : 0.45}
                  />
                  <text
                    x={paddingLeft - 10}
                    y={tick.y + 3.5}
                    textAnchor="end"
                    className="text-[9px] font-mono fill-current opacity-55 select-none font-semibold"
                  >
                    {hideValues ? "•••" : tick.label}
                  </text>
                </g>
              );
            })}

            {/* All-Zero Notification Banner in Chart Void */}
            {isAllZero && (
              <g>
                <rect
                  x={paddingLeft + plotWidth * 0.2}
                  y={paddingTop + plotHeight * 0.35}
                  width={plotWidth * 0.6}
                  height="30"
                  rx="6"
                  fill="var(--app-card)"
                  stroke="var(--app-border-subtle)"
                  strokeWidth="1"
                  opacity="0.85"
                />
                <text
                  x={paddingLeft + plotWidth * 0.5}
                  y={paddingTop + plotHeight * 0.35 + 18}
                  textAnchor="middle"
                  className="text-[10px] font-mono fill-current opacity-60 font-semibold"
                >
                  {isNetWorth
                    ? "No net worth snapshots recorded yet"
                    : `No ${type === "expense" ? "outflows" : "inflows"} recorded across these 6 months`}
                </text>
              </g>
            )}

            {/* MONTHLY COLUMNS / BARS */}
            <g>
                {barColumns.map((col, idx) => {
                  const isHovered = hoveredIdx === idx;
                  const isPeak = idx === peakPointIndex;
                  const isZero = col.value === 0;
                  const isInteractive = Boolean(onPointSelect && col.key);
                  const isSelected = Boolean(selectedKey && col.key && col.key === selectedKey);

                  return (
                    <g
                      key={idx}
                      ref={(el) => {
                        pointRefs.current[idx] = el;
                      }}
                      tabIndex={0}
                      role="button"
                      aria-pressed={isInteractive ? isSelected : undefined}
                      aria-label={`${col.fullLabel || col.label}: ${hideValues ? "hidden" : formatter(col.value)}${isPeak ? " (Peak)" : ""}${isSelected ? " (Selected)" : ""}`}
                      onClick={() => {
                        if (isInteractive && onPointSelect) {
                          onPointSelect(col, idx);
                        }
                      }}
                      onFocus={() => setHoveredIdx(idx)}
                      onBlur={() => setHoveredIdx((prev) => (prev === idx ? null : prev))}
                      onKeyDown={(e) => handlePointKeyDown(idx, e)}
                      className={`transition-all duration-150 outline-none focus-visible:opacity-100 ${
                        isInteractive ? "cursor-pointer" : ""
                      }`}
                    >
                      {/* Full-column hit target so tapping bar, slot, or X-axis label selects the month */}
                      <rect
                        x={col.slotX}
                        y={paddingTop}
                        width={col.slotWidth}
                        height={svgHeight - paddingTop}
                        fill="transparent"
                      />

                      {/* Subtle background slot track */}
                      <rect
                        x={col.barX}
                        y={paddingTop}
                        width={col.barWidth}
                        height={plotHeight}
                        rx="5"
                        fill={`url(#ghostSlot-${resolvedGradientId})`}
                        stroke={isSelected ? color : "var(--app-border-subtle)"}
                        strokeWidth={isSelected ? 1 : 0.5}
                        strokeDasharray={isZero && !isSelected ? "2 2" : undefined}
                        opacity={isHovered || isSelected ? 0.45 : 0.15}
                      />

                      {/* Active colored bar or zero indicator */}
                      {isZero ? (
                        <rect
                          x={col.x - 9}
                          y={baselineY - 2}
                          width="18"
                          height="2"
                          rx="1"
                          fill={isSelected ? color : "currentColor"}
                          opacity={isSelected ? 0.9 : isHovered ? 0.6 : 0.25}
                        />
                      ) : (
                        <>
                          <rect
                            x={col.barX}
                            y={col.barY}
                            width={col.barWidth}
                            height={col.barHeight}
                            rx="4"
                            fill={`url(#barGradient-${resolvedGradientId})`}
                            stroke={isSelected ? color : undefined}
                            strokeWidth={isSelected ? 1.25 : 0}
                            opacity={isHovered || isSelected ? 1 : 0.85}
                            style={{
                              filter:
                                isHovered || isSelected
                                  ? `drop-shadow(0 0 8px ${color})`
                                  : isPeak
                                  ? `drop-shadow(0 0 4px ${color}60)`
                                  : "none",
                            }}
                          />
                          {/* Value tag above bar */}
                          <text
                            x={col.x}
                            y={Math.max(paddingTop + 10, col.barY - 6)}
                            textAnchor="middle"
                            className="text-[8.5px] font-mono font-bold fill-current opacity-85 select-none pointer-events-none"
                            style={{ fill: isSelected || isPeak ? color : undefined }}
                          >
                            {hideValues ? "•••" : abbreviateINR(col.value)}
                          </text>
                        </>
                      )}
                    </g>
                  );
                })}
              </g>

            {/* Static Month Labels along the X-Axis */}
            {points.map((pt, idx) => {
              const isHovered = hoveredIdx === idx;
              const isSelected = Boolean(selectedKey && pt.key && pt.key === selectedKey);
              return (
                <g key={idx} className="pointer-events-none">
                  {(isHovered || isSelected) && (
                    <rect
                      x={pt.x - 18}
                      y={svgHeight - 26}
                      width={36}
                      height={18}
                      rx={5}
                      fill={isSelected ? `${color}18` : "var(--app-card)"}
                      stroke={isSelected ? color : "var(--app-border)"}
                      strokeWidth="1"
                    />
                  )}
                  <text
                    x={pt.x}
                    y={svgHeight - 14}
                    textAnchor="middle"
                    className={`text-[10px] font-mono transition-all duration-150 select-none ${
                      isHovered || isSelected
                        ? "font-bold fill-current opacity-100"
                        : "fill-current opacity-55"
                    }`}
                    style={isHovered || isSelected ? { fill: color } : undefined}
                  >
                    {pt.label}
                  </text>
                </g>
              );
            })}

            {/* Interactive Vertical Crosshair Guide & Hover Scanner */}
            {activePoint && (
              <g className="transition-all duration-100 pointer-events-none">
                {/* Vertical laser guide beam */}
                <line
                  x1={activePoint.x}
                  y1={paddingTop - 4}
                  x2={activePoint.x}
                  y2={baselineY}
                  stroke={`url(#crosshairBeam-${resolvedGradientId})`}
                  strokeWidth="1.5"
                  strokeDasharray="2 3"
                />
              </g>
            )}
          </svg>
        )}

        <div className="sr-only" aria-live="polite">
          {activePoint ? `${activePoint.fullLabel || activePoint.label}: ${hideValues ? "hidden" : formatter(activePoint.value)}` : ""}
        </div>

        {/* Dynamic Glassmorphic Floating HUD Tooltip */}
        {activePoint && (
          <div
            className="absolute pointer-events-none z-20 flex flex-col items-center transition-transform duration-75 ease-out"
            style={{
              left: `${(activePoint.x / svgWidth) * 100}%`,
              top: `${Math.max(8, (activePoint.y / svgHeight) * 100 - 28)}%`,
              transform: `translate(${
                activePoint.x > svgWidth * 0.72
                  ? "-90%"
                  : activePoint.x < svgWidth * 0.28
                  ? "-10%"
                  : "-50%"
              }, -100%)`,
            }}
          >
            <div
              className="px-3.5 py-2.5 rounded-2xl border shadow-2xl backdrop-blur-xl flex flex-col gap-1 min-w-[155px]"
              style={{
                backgroundColor: "var(--app-card)",
                borderColor: "var(--app-border)",
                color: "var(--app-fg)",
                boxShadow: `0 14px 34px -4px rgba(0,0,0,0.5), 0 0 16px ${color}20`,
              }}
            >
              {/* Tooltip Header: Month Label & Optional Peak Tag */}
              <div
                className="flex items-center justify-between gap-2 border-b pb-1.5"
                style={{ borderColor: "var(--app-border-subtle)" }}
              >
                <div className="flex items-center gap-1.5">
                  <Calendar size={11} className="opacity-60 text-[var(--app-accent)]" />
                  <span className="text-[10px] font-bold opacity-80 uppercase tracking-wider font-mono">
                    {activePoint.fullLabel || activePoint.label}
                  </span>
                </div>
                {peakPoint && activePoint.value === peakPoint.value && activePoint.value > 0 && (
                  <span
                    className="text-[8px] font-extrabold px-1.5 py-0.5 rounded uppercase tracking-tight flex items-center gap-1"
                    style={{ backgroundColor: `${color}25`, color }}
                  >
                    <Award size={9} />
                    Peak
                  </span>
                )}
              </div>

              {/* Tooltip Primary Currency Value */}
              <div
                className="text-base font-extrabold font-mono tracking-tight leading-tight mt-0.5"
                style={{ color }}
              >
                {hideValues ? "••••••" : formatter(activePoint.value)}
              </div>

              {/* Meta: % of Total & MoM Delta */}
              <div className="flex flex-col gap-1 pt-0.5 text-[10px] font-mono">
                {!isNetWorth && totalVal > 0 && activePoint.value > 0 && (
                  <div className="text-[9px] opacity-60 flex items-center justify-between">
                    <span>Share of 6M:</span>
                    <span className="font-bold">{activePercentOfTotal.toFixed(1)}%</span>
                  </div>
                )}

                {momGrowth !== null && (
                  <div className="flex items-center gap-1 font-bold pt-0.5">
                    {momGrowth > 0 ? (
                      <span
                        className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[9px]"
                        style={{
                          backgroundColor:
                            type === "expense"
                              ? "rgba(244,63,94,0.12)"
                              : "rgba(16,185,129,0.12)",
                          color: type === "expense" ? "var(--app-loss)" : "var(--app-profit)",
                        }}
                      >
                        <TrendingUp size={10} /> +{momGrowth.toFixed(1)}% vs prev
                      </span>
                    ) : momGrowth < 0 ? (
                      <span
                        className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[9px]"
                        style={{
                          backgroundColor:
                            type === "expense"
                              ? "rgba(16,185,129,0.12)"
                              : "rgba(244,63,94,0.12)",
                          color: type === "expense" ? "var(--app-profit)" : "var(--app-loss)",
                        }}
                      >
                        <TrendingDown size={10} /> {momGrowth.toFixed(1)}% vs prev
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 opacity-55 text-[9px]">
                        <Minus size={10} /> Flat (0.0%)
                      </span>
                    )}
                  </div>
                )}

                {onPointSelect && activePoint.key && (
                  <div
                    className="text-[9px] font-mono pt-1 mt-0.5 border-t flex items-center justify-between"
                    style={{ borderColor: "var(--app-border-subtle)" }}
                  >
                    {selectedKey === activePoint.key ? (
                      <span className="font-semibold" style={{ color }}>
                        Viewing this month
                      </span>
                    ) : (
                      <span className="opacity-60">Tap bar to open month</span>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* Subtle Tooltip Pointer Down Arrow */}
            <div
              className="w-2.5 h-2.5 rotate-45 -mt-1.5 border-r border-b"
              style={{
                backgroundColor: "var(--app-card)",
                borderColor: "var(--app-border)",
              }}
            />
          </div>
        )}
      </div>
    </div>
  );
}

export default memo(InteractiveLineChart);
