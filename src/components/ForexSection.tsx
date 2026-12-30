"use client";

import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import {
  ArrowLeftRight,
  RefreshCw,
  TrendingUp,
  TrendingDown,
  Globe,
  History,
  PieChart as PieChartIcon,
  Pencil,
  Trash2,
  CheckCircle2,
  AlertCircle,
  Wallet,
} from "lucide-react";
import { useAuth } from "@/context/AuthContext";
import { useToast } from "@/context/ToastContext";
import { formatINRFlex as formatINR } from "@/utils/money";
import { fetchWithNetworkRetry, readJsonSafe, extractApiErrorMessage } from "@/utils/apiClient";
import { invalidateAllFinancialCache } from "@/utils/cacheClient";
import { formatDisplayDate } from "@/utils/monthUtils";
import {
  type EvaluatedForexPosition,
  type ForexMarketType,
  type ForexPortfolioSummary,
  type ForexQuote,
} from "@/utils/forexCalculations";
import { DISTINCT_CHART_PALETTE } from "@/utils/chartColors";
import InteractiveDonutChart, { type DonutSegment } from "@/components/charts/InteractiveDonutChart";
import { PageHeader } from "@/components/ui/PageHeader";
import { StatCard } from "@/components/ui/StatCard";
import { Card } from "@/components/ui/Card";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Modal } from "@/components/ui/Modal";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { EmptyState } from "@/components/ui/EmptyState";
import { CardSkeleton, StatCardSkeleton } from "@/components/ui/Skeleton";

interface ForexTradeRow {
  id: string;
  position_id: string | null;
  pair: string;
  side: "BUY" | "SELL";
  action: string;
  units: number;
  rate: number;
  fees: number;
  fee_currency: string;
  pnl: number;
  pnl_currency: string;
  trade_date: string;
  broker: string | null;
  notes: string | null;
}

type ForexView = "open" | "closed" | "trades" | "exposure";

const MARKET_TYPE_LABELS: Record<ForexMarketType, string> = {
  SPOT: "Spot FX",
  CURRENCY_FUTURES: "Currency Futures",
  CURRENCY_OPTIONS: "Currency Options",
  FORWARD: "Forward Contract",
};


function formatUSD(val: number): string {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(val);
}

function formatRate(val: number | null | undefined, quoteCurrency?: string): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return "—";
  const q = (quoteCurrency || "").toUpperCase();
  const decimals = q === "INR" || q === "JPY" ? 4 : 5;
  return val.toFixed(decimals);
}

export default function ForexSection() {
  const { user } = useAuth();
  const { showToast } = useToast();

  const [positions, setPositions] = useState<EvaluatedForexPosition[]>([]);
  const [trades, setTrades] = useState<ForexTradeRow[]>([]);
  const [quotes, setQuotes] = useState<Record<string, ForexQuote>>({});
  const [summary, setSummary] = useState<ForexPortfolioSummary>({
    openCount: 0,
    closedCount: 0,
    totalMarginUsedInr: 0,
    totalNotionalInr: 0,
    totalUnrealizedPnlInr: 0,
    totalRealizedPnlInr: 0,
    totalNetPnlInr: 0,
    hasUnconvertedQuotes: false,
    pairBreakdown: [],
  });
  const [migrationPending, setMigrationPending] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [activeView, setActiveView] = useState<ForexView>("open");

  // Converter state

  const [submitting, setSubmitting] = useState(false);

  // Square-off modal state
  const [squareOffPos, setSquareOffPos] = useState<EvaluatedForexPosition | null>(null);
  const [exitRateInput, setExitRateInput] = useState("");
  const [exitUnitsInput, setExitUnitsInput] = useState("");
  const [exitFeesInput, setExitFeesInput] = useState("0");
  const [exitNotesInput, setExitNotesInput] = useState("");

  // Edit / Rate update modal state
  const [editPos, setEditPos] = useState<EvaluatedForexPosition | null>(null);
  const [editRateInput, setEditRateInput] = useState("");
  const [editMarginInput, setEditMarginInput] = useState("");
  const [editBrokerInput, setEditBrokerInput] = useState("");
  const [editNotesInput, setEditNotesInput] = useState("");

  // Delete confirmation modal
  const [deletePos, setDeletePos] = useState<EvaluatedForexPosition | null>(null);

  const isMountedRef = useRef(true);
  const activeUserIdRef = useRef<string | null>(user?.id ?? null);

  useEffect(() => {
    isMountedRef.current = true;
    activeUserIdRef.current = user?.id ?? null;
    return () => {
      isMountedRef.current = false;
    };
  }, [user]);

  const loadForexData = useCallback(
    async (forceRates = false) => {
      if (!user) return;
      const reqUid = user.id;
      if (forceRates) setRefreshing(true);
      else setLoading(true);
      setErrorMsg(null);
      try {
        const res = await fetchWithNetworkRetry(
          `/api/v1/forex/positions${forceRates ? "?refresh=true" : ""}`
        );
        const json = await readJsonSafe<{
          success?: boolean;
          data?: {
            positions?: EvaluatedForexPosition[];
            trades?: ForexTradeRow[];
            quotes?: Record<string, ForexQuote>;
            summary?: ForexPortfolioSummary;
            migrationPending?: boolean;
          };
        }>(res);

        if (!isMountedRef.current || activeUserIdRef.current !== reqUid) return;

        if (!res.ok || !json?.success || !json.data) {
          setErrorMsg(extractApiErrorMessage(json, "Unable to load Forex positions and rates."));
          return;
        }

        setPositions(json.data.positions || []);
        setTrades(json.data.trades || []);
        setQuotes(json.data.quotes || {});
        if (json.data.summary) setSummary(json.data.summary);
        setMigrationPending(Boolean(json.data.migrationPending));
      } catch {
        if (isMountedRef.current) {
          setErrorMsg("Network error while synchronizing Forex market data.");
        }
      } finally {
        if (isMountedRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [user]
  );

  useEffect(() => {
    const t = setTimeout(() => {
      void loadForexData(false);
    }, 0);
    return () => clearTimeout(t);
  }, [loadForexData]);

  const openPositions = useMemo(
    () => positions.filter((p) => p.status === "OPEN"),
    [positions]
  );
  const closedPositions = useMemo(
    () => positions.filter((p) => p.status === "CLOSED"),
    [positions]
  );

  const usdInrRate = quotes["USD/INR"]?.rate || 0;
  const inrToUsd = (v: number) => (usdInrRate > 0 ? v / usdInrRate : 0);


  const exposureDonutSegments = useMemo<DonutSegment[]>(() => {
    return summary.pairBreakdown.map((item, idx) => ({
      label: item.pair,
      value: Math.max(0, item.notionalInr),
      color: DISTINCT_CHART_PALETTE[idx % DISTINCT_CHART_PALETTE.length],
    }));
  }, [summary.pairBreakdown]);

  const handleSquareOff = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!squareOffPos) return;
    const exitRate = Number(exitRateInput);
    const exitUnits = Number(exitUnitsInput || squareOffPos.units);
    const fees = Number(exitFeesInput || 0);
    if (!Number.isFinite(exitRate) || exitRate <= 0 || !Number.isFinite(exitUnits) || exitUnits <= 0) {
      showToast("Invalid Square-Off", "Exit rate and units must be positive numbers.", "error");
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetchWithNetworkRetry("/api/v1/forex/positions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "SQUARE_OFF",
          id: squareOffPos.id,
          exit_rate: exitRate,
          units: exitUnits,
          fees: Number.isFinite(fees) && fees >= 0 ? fees : 0,
          notes: exitNotesInput.trim() || null,
        }),
      });
      const json = await readJsonSafe<{ success?: boolean }>(res);
      if (!res.ok || !json?.success) {
        showToast("Square-Off Failed", extractApiErrorMessage(json, "Unable to close position."), "error");
        return;
      }
      setSquareOffPos(null);
      if (user?.id) await invalidateAllFinancialCache(user.id);
      showToast("Position Squared Off", `${squareOffPos.pair} execution recorded.`, "success");
      await loadForexData(false);
    } finally {
      setSubmitting(false);
    }
  };

  const handleUpdatePosition = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editPos) return;
    const nextRate = editRateInput.trim() ? Number(editRateInput) : undefined;
    const nextMargin = editMarginInput.trim() ? Number(editMarginInput) : undefined;
    if (nextRate !== undefined && (!Number.isFinite(nextRate) || nextRate <= 0)) {
      showToast("Invalid Rate", "Current rate must be greater than zero.", "error");
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetchWithNetworkRetry("/api/v1/forex/positions", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: editPos.id,
          ...(nextRate !== undefined ? { current_rate: nextRate } : {}),
          ...(nextMargin !== undefined && Number.isFinite(nextMargin) ? { margin_used: nextMargin } : {}),
          broker: editBrokerInput.trim() || null,
          notes: editNotesInput.trim() || null,
        }),
      });
      const json = await readJsonSafe<{ success?: boolean }>(res);
      if (!res.ok || !json?.success) {
        showToast("Update Failed", extractApiErrorMessage(json, "Could not update position."), "error");
        return;
      }
      setEditPos(null);
      if (user?.id) await invalidateAllFinancialCache(user.id);
      showToast("Position Updated", `${editPos.pair} details saved.`, "success");
      await loadForexData(false);
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeletePosition = async () => {
    if (!deletePos) return;
    setSubmitting(true);
    try {
      const res = await fetchWithNetworkRetry(
        `/api/v1/forex/positions?id=${encodeURIComponent(deletePos.id)}`,
        { method: "DELETE" }
      );
      const json = await readJsonSafe<{ success?: boolean }>(res);
      if (!res.ok || !json?.success) {
        showToast("Delete Failed", extractApiErrorMessage(json, "Could not delete position."), "error");
        return;
      }
      setDeletePos(null);
      if (user?.id) await invalidateAllFinancialCache(user.id);
      showToast("Position Deleted", `${deletePos.pair} removed from Forex ledger.`, "info");
      await loadForexData(false);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="app-section-scroll flex-1 h-full p-4 sm:p-6 md:p-8 overflow-y-auto select-none space-y-6"
      style={{ backgroundColor: "var(--app-bg)", color: "var(--app-fg)" }}
    >
      <PageHeader
        title="Forex & Currency Desk"
        description="Live FX spot & cross rates, currency derivatives/positions, pip P&L tracking, and multi-currency exposure."
        actions={
          <div className="flex items-center gap-2 flex-wrap">
            <Button
              size="sm"
              variant="outline"
              loading={refreshing}
              icon={<RefreshCw size={14} />}
              onClick={() => void loadForexData(true)}
            >
              Refresh Rates
            </Button>
          </div>
        }
      />

      {migrationPending && (
        <div className="p-3.5 rounded-xl border border-amber-500/30 bg-amber-500/10 text-xs text-amber-700 dark:text-amber-300 flex items-center gap-2">
          <AlertCircle size={15} className="shrink-0" />
          <span>
            Forex database tables are awaiting migration deployment (`20261230000001_forex_section.sql`). Live FX quotes and the currency converter remain active.
          </span>
        </div>
      )}

      {errorMsg && (
        <div className="p-3.5 rounded-xl border border-rose-500/30 bg-rose-500/10 text-xs text-rose-400 flex items-center justify-between gap-2">
          <span>{errorMsg}</span>
          <Button size="xs" variant="ghost" onClick={() => void loadForexData(false)}>
            Retry
          </Button>
        </div>
      )}

      {/* KPI Metrics */}
      {loading ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <StatCardSkeleton />
          <StatCardSkeleton />
          <StatCardSkeleton />
          <StatCardSkeleton />
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <StatCard
            title="Open FX Notional"
            value={<span className="font-mono font-extrabold privacy-mask">{formatUSD(inrToUsd(summary.totalNotionalInr))}</span>}
            subtitle={`${summary.openCount} active · ${summary.closedCount} closed`}
            icon={<Globe size={16} />}
            iconColor="sky"
          />
          <StatCard
            title="Unrealized MTM P&L"
            value={
              <span
                className={`font-mono font-extrabold privacy-mask ${
                  summary.totalUnrealizedPnlInr >= 0 ? "text-emerald-500" : "text-rose-500"
                }`}
              >
                {summary.totalUnrealizedPnlInr >= 0 ? "+" : ""}
                {formatUSD(inrToUsd(summary.totalUnrealizedPnlInr))}
              </span>
            }
            subtitle={
              summary.hasUnconvertedQuotes
                ? "Partial USD conversion (missing live quote)"
                : "Live mark-to-market across open pairs"
            }
            icon={summary.totalUnrealizedPnlInr >= 0 ? <TrendingUp size={16} /> : <TrendingDown size={16} />}
            iconColor={summary.totalUnrealizedPnlInr >= 0 ? "emerald" : "rose"}
          />
          <StatCard
            title="Realized P&L"
            value={
              <span
                className={`font-mono font-extrabold privacy-mask ${
                  summary.totalRealizedPnlInr >= 0 ? "text-emerald-500" : "text-rose-500"
                }`}
              >
                {summary.totalRealizedPnlInr >= 0 ? "+" : ""}
                {formatUSD(inrToUsd(summary.totalRealizedPnlInr))}
              </span>
            }
            subtitle="Closed & squared-off currency trades"
            icon={<CheckCircle2 size={16} />}
            iconColor={summary.totalRealizedPnlInr >= 0 ? "emerald" : "rose"}
          />
          <StatCard
            title="Margin Deployed"
            value={<span className="font-mono font-extrabold privacy-mask">{formatUSD(inrToUsd(summary.totalMarginUsedInr))}</span>}
            subtitle="Capital allocated to open FX positions"
            icon={<Wallet size={16} />}
            iconColor="amber"
          />
        </div>
      )}

      {/* Sub-Views */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <SegmentedControl
          ariaLabel="Forex desk views"
          value={activeView}
          onChange={(v) => setActiveView(v as ForexView)}
          options={[
            { value: "open", label: `Open Positions (${openPositions.length})` },
            { value: "closed", label: `Closed (${closedPositions.length})` },
            {
              value: "trades",
              label: (
                <span className="inline-flex items-center gap-1">
                  <History size={13} />
                  <span>Trade Ledger ({trades.length})</span>
                </span>
              ),
            },
            {
              value: "exposure",
              label: (
                <span className="inline-flex items-center gap-1">
                  <PieChartIcon size={13} />
                  <span>Pair Exposure</span>
                </span>
              ),
            },
          ]}
        />
      </div>

      {loading ? (
        <CardSkeleton rows={5} />
      ) : activeView === "open" ? (
        openPositions.length === 0 ? (
          <EmptyState
            icon={<ArrowLeftRight size={24} />}
            title="No Open Forex Positions"
            description="Track spot FX holdings, NSE/CDS currency futures, options, or forward hedges with live pip & MTM P&L."
          />
        ) : (
          <div className="space-y-3">
            {openPositions.map((pos) => {
              const pnlPositive = (pos.unrealizedPnlInr ?? pos.unrealizedPnlQuote) >= 0;
              return (
                <Card key={pos.id} className="p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                  <div className="space-y-1.5 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-extrabold font-mono">{pos.pair}</span>
                      <Badge variant={pos.direction === "LONG" ? "emerald" : "rose"} size="xs">
                        {pos.direction}
                      </Badge>
                      <Badge variant="neutral" size="xs">
                        {MARKET_TYPE_LABELS[pos.market_type] || pos.market_type}
                      </Badge>
                      {pos.broker && (
                        <span className="text-[11px] font-mono text-[var(--app-muted)]">{pos.broker}</span>
                      )}
                      <Badge variant={pos.rateSource === "live" ? "sky" : "amber"} size="xs">
                        {pos.rateSource === "live" ? "Live Rate" : pos.rateSource === "manual" ? "Manual Rate" : "Entry Rate"}
                      </Badge>
                    </div>
                    <div className="flex flex-wrap items-center gap-4 text-xs font-mono text-[var(--app-muted)]">
                      <span>
                        Units: <strong className="text-[var(--app-fg)]">{pos.units.toLocaleString("en-IN")} {pos.base_currency}</strong>
                      </span>
                      <span>
                        Entry: <strong className="text-[var(--app-fg)]">{formatRate(pos.entry_rate, pos.quote_currency)}</strong>
                      </span>
                      <span>
                        Current: <strong className="text-[var(--app-fg)]">{formatRate(pos.effectiveRate, pos.quote_currency)}</strong>
                      </span>
                      <span>
                        Pips: <strong className={pnlPositive ? "text-emerald-500" : "text-rose-500"}>{pos.pipsDelta >= 0 ? "+" : ""}{pos.pipsDelta}</strong>
                      </span>
                    </div>
                    {pos.notes && <p className="text-[11px] text-[var(--app-muted)]">{pos.notes}</p>}
                  </div>

                  <div className="flex flex-wrap items-center justify-between lg:justify-end gap-3">
                    <div className="text-left lg:text-right">
                      <div className={`text-sm font-mono font-extrabold privacy-mask ${pnlPositive ? "text-emerald-500" : "text-rose-500"}`}>
                        {pos.unrealizedPnlInr !== null
                          ? `${pos.unrealizedPnlInr >= 0 ? "+" : ""}${formatINR(pos.unrealizedPnlInr)}`
                          : `${pos.unrealizedPnlQuote >= 0 ? "+" : ""}${pos.unrealizedPnlQuote.toFixed(2)} ${pos.quote_currency}`}
                      </div>
                      <div className="text-[11px] font-mono text-[var(--app-muted)] privacy-mask">
                        Notional: {pos.notionalInr !== null ? formatINR(pos.notionalInr) : `${pos.notionalQuote.toLocaleString("en-IN")} ${pos.quote_currency}`}
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5">
                      <Button
                        size="xs"
                        variant="outline"
                        icon={<Pencil size={12} />}
                        onClick={() => {
                          setEditPos(pos);
                          setEditRateInput(String(pos.current_rate ?? pos.effectiveRate));
                          setEditMarginInput(String(pos.margin_used ?? 0));
                          setEditBrokerInput(pos.broker || "");
                          setEditNotesInput(pos.notes || "");
                        }}
                      >
                        Edit
                      </Button>
                      <Button
                        size="xs"
                        variant="primary"
                        onClick={() => {
                          setSquareOffPos(pos);
                          setExitRateInput(String(pos.effectiveRate));
                          setExitUnitsInput(String(pos.units));
                          setExitFeesInput("0");
                          setExitNotesInput("");
                        }}
                      >
                        Square Off
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        aria-label={`Delete ${pos.pair}`}
                        icon={<Trash2 size={12} />}
                        onClick={() => setDeletePos(pos)}
                      />
                    </div>
                  </div>
                </Card>
              );
            })}
          </div>
        )
      ) : activeView === "closed" ? (
        closedPositions.length === 0 ? (
          <EmptyState
            icon={<CheckCircle2 size={24} />}
            title="No Closed Forex Positions"
            description="Squared-off currency positions and realized P&L appear here."
          />
        ) : (
          <div className="space-y-3">
            {closedPositions.map((pos) => {
              const real = Number(pos.realized_pnl || 0);
              const isGain = real >= 0;
              return (
                <Card key={pos.id} className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="space-y-1">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-bold font-mono">{pos.pair}</span>
                      <Badge variant={pos.direction === "LONG" ? "emerald" : "rose"} size="xs">
                        {pos.direction}
                      </Badge>
                      <Badge variant="neutral" size="xs">CLOSED</Badge>
                    </div>
                    <div className="text-xs font-mono text-[var(--app-muted)]">
                      {pos.units.toLocaleString("en-IN")} {pos.base_currency} · Entry {formatRate(pos.entry_rate, pos.quote_currency)} → Exit {formatRate(pos.exit_rate, pos.quote_currency)} · {pos.exit_date ? formatDisplayDate(pos.exit_date) : "—"}
                    </div>
                  </div>
                  <div className="flex items-center gap-3">
                    <div className={`text-sm font-mono font-extrabold privacy-mask ${isGain ? "text-emerald-500" : "text-rose-500"}`}>
                      {isGain ? "+" : ""}
                      {pos.realized_pnl_currency === "INR" || !pos.realized_pnl_currency
                        ? formatINR(real)
                        : `${real.toFixed(2)} ${pos.realized_pnl_currency}`}
                    </div>
                    <Button
                      size="xs"
                      variant="ghost"
                      aria-label={`Delete closed ${pos.pair}`}
                      icon={<Trash2 size={12} />}
                      onClick={() => setDeletePos(pos)}
                    />
                  </div>
                </Card>
              );
            })}
          </div>
        )
      ) : activeView === "trades" ? (
        trades.length === 0 ? (
          <EmptyState
            icon={<History size={24} />}
            title="No Forex Trades Recorded"
            description="Every entry, partial exit, and square-off execution is logged here."
          />
        ) : (
          <Card className="p-0 overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="border-b border-[var(--app-border-subtle)] text-[var(--app-muted)] font-mono uppercase text-[10px]">
                  <tr>
                    <th className="text-left px-4 py-3">Date</th>
                    <th className="text-left px-4 py-3">Pair</th>
                    <th className="text-left px-4 py-3">Action</th>
                    <th className="text-right px-4 py-3">Units</th>
                    <th className="text-right px-4 py-3">Rate</th>
                    <th className="text-right px-4 py-3">Fees</th>
                    <th className="text-right px-4 py-3">Realized P&L</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--app-border-subtle)]">
                  {trades.map((tr) => (
                    <tr key={tr.id}>
                      <td className="px-4 py-2.5 font-mono">{formatDisplayDate(tr.trade_date)}</td>
                      <td className="px-4 py-2.5 font-mono font-bold">{tr.pair}</td>
                      <td className="px-4 py-2.5">
                        <Badge variant={tr.side === "BUY" ? "emerald" : "rose"} size="xs">
                          {tr.side} · {tr.action}
                        </Badge>
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono">{Number(tr.units).toLocaleString("en-IN")}</td>
                      <td className="px-4 py-2.5 text-right font-mono">{Number(tr.rate).toFixed(4)}</td>
                      <td className="px-4 py-2.5 text-right font-mono">{Number(tr.fees || 0).toFixed(2)} {tr.fee_currency}</td>
                      <td className={`px-4 py-2.5 text-right font-mono font-bold ${Number(tr.pnl) >= 0 ? "text-emerald-500" : "text-rose-500"}`}>
                        {Number(tr.pnl) === 0 ? "—" : `${Number(tr.pnl) >= 0 ? "+" : ""}${Number(tr.pnl).toFixed(2)} ${tr.pnl_currency}`}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        )
      ) : exposureDonutSegments.length === 0 ? (
        <EmptyState
          icon={<PieChartIcon size={24} />}
          title="No Open Currency Exposure"
          description="Open a Forex position to inspect pair-wise notional exposure and MTM concentration."
        />
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <Card className="lg:col-span-5 p-5 flex items-center justify-center">
            <InteractiveDonutChart
              segments={exposureDonutSegments}
              totalLabel="FX Notional"
              totalValue={summary.totalNotionalInr}
              formatter={(v) => formatINR(v)}
              unitLabel="Pair"
            />
          </Card>
          <Card className="lg:col-span-7 p-5 space-y-3">
            <h3 className="text-sm font-bold">Pair Exposure Breakdown</h3>
            <div className="space-y-2">
              {summary.pairBreakdown.map((item) => (
                <div
                  key={item.pair}
                  className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)] flex items-center justify-between text-xs font-mono"
                >
                  <div>
                    <span className="font-bold text-[var(--app-fg)]">{item.pair}</span>
                    <span className="ml-2 text-[var(--app-muted)]">({item.positionsCount} pos)</span>
                  </div>
                  <div className="text-right">
                    <div className="font-bold privacy-mask">{formatINR(item.notionalInr)}</div>
                    <div className={item.unrealizedPnlInr >= 0 ? "text-emerald-500" : "text-rose-500"}>
                      {item.unrealizedPnlInr >= 0 ? "+" : ""}
                      {formatINR(item.unrealizedPnlInr)}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </Card>
        </div>
      )}

      {/* Square-Off Modal */}
      <Modal
        isOpen={Boolean(squareOffPos)}
        onClose={() => setSquareOffPos(null)}
        title={`Square Off ${squareOffPos?.pair || ""}`}
        description="Close full or partial Forex position and realize P&L."
      >
        <form onSubmit={handleSquareOff} className="space-y-3.5">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Input
              label="Exit Rate"
              type="number"
              min="0.00001"
              step="any"
              value={exitRateInput}
              onChange={(e) => setExitRateInput(e.target.value)}
              required
            />
            <Input
              label={`Units to Close (Max ${squareOffPos?.units || 0})`}
              type="number"
              min="0.01"
              max={squareOffPos?.units}
              step="any"
              value={exitUnitsInput}
              onChange={(e) => setExitUnitsInput(e.target.value)}
              required
            />
          </div>
          <Input
            label="Exit Brokerage / Spread Fee (INR)"
            type="number"
            min="0"
            step="any"
            value={exitFeesInput}
            onChange={(e) => setExitFeesInput(e.target.value)}
          />
          <Input
            label="Exit Notes (Optional)"
            type="text"
            value={exitNotesInput}
            onChange={(e) => setExitNotesInput(e.target.value)}
          />
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="ghost" onClick={() => setSquareOffPos(null)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={submitting}>
              Confirm Square Off
            </Button>
          </div>
        </form>
      </Modal>

      {/* Edit Position Modal */}
      <Modal
        isOpen={Boolean(editPos)}
        onClose={() => setEditPos(null)}
        title={`Edit ${editPos?.pair || ""}`}
        description="Update manual mark rate, margin deployed, or broker notes."
      >
        <form onSubmit={handleUpdatePosition} className="space-y-3.5">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Input
              label="Mark Rate"
              type="number"
              min="0.00001"
              step="any"
              value={editRateInput}
              onChange={(e) => setEditRateInput(e.target.value)}
            />
            <Input
              label="Margin Used (INR)"
              type="number"
              min="0"
              step="any"
              value={editMarginInput}
              onChange={(e) => setEditMarginInput(e.target.value)}
            />
          </div>
          <Input
            label="Broker / Desk"
            type="text"
            value={editBrokerInput}
            onChange={(e) => setEditBrokerInput(e.target.value)}
          />
          <Input
            label="Notes"
            type="text"
            value={editNotesInput}
            onChange={(e) => setEditNotesInput(e.target.value)}
          />
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="ghost" onClick={() => setEditPos(null)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={submitting}>
              Save Changes
            </Button>
          </div>
        </form>
      </Modal>

      {/* Delete Confirmation Modal */}
      <Modal
        isOpen={Boolean(deletePos)}
        onClose={() => setDeletePos(null)}
        title="Delete Forex Position"
        description={`Remove ${deletePos?.pair || ""} from your Forex desk?`}
      >
        <div className="space-y-4">
          <p className="text-xs text-[var(--app-muted)]">
            This permanently removes the position record. Historical executed trade entries remain in the trade ledger.
          </p>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => setDeletePos(null)}>
              Cancel
            </Button>
            <Button type="button" variant="danger" loading={submitting} onClick={() => void handleDeletePosition()}>
              Delete Position
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
