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
  Download,
} from "lucide-react";
import { useAuth } from "@/context/AuthContext";
import { useToast } from "@/context/ToastContext";
import { formatINRFlex as formatINR } from "@/utils/money";
import { buildCsvContent } from "@/utils/csvExport";
import { fetchWithNetworkRetry, readJsonSafe, extractApiErrorMessage } from "@/utils/apiClient";
import { invalidateAllFinancialCache } from "@/utils/cacheClient";
import { formatDisplayDate } from "@/utils/monthUtils";
import {
  convertForexAmount,
  DEFAULT_FOREX_PAIRS,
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


const CONVERTER_CURRENCIES = ["USD", "INR", "EUR", "GBP", "JPY", "CHF", "AUD", "CAD", "NZD", "SGD", "AED"] as const;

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
  const [writesEnabled, setWritesEnabled] = useState(true);
  const [writesDisabledReason, setWritesDisabledReason] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [activeView, setActiveView] = useState<ForexView>("open");
  const [displayCurrency, setDisplayCurrency] = useState<"USD" | "INR">("USD");

  // Converter state
  const [convAmount, setConvAmount] = useState("1000");
  const [convFrom, setConvFrom] = useState("USD");
  const [convTo, setConvTo] = useState("INR");

  const [submitting, setSubmitting] = useState(false);

  // Square-off modal state
  const [squareOffPos, setSquareOffPos] = useState<EvaluatedForexPosition | null>(null);
  const [exitRateInput, setExitRateInput] = useState("");
  const [exitUnitsInput, setExitUnitsInput] = useState("");
  const [exitFeesInput, setExitFeesInput] = useState("0");
  const [exitFeeCurrency, setExitFeeCurrency] = useState("INR");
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
            writesEnabled?: boolean;
            writesDisabledReason?: string;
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
        setWritesEnabled(json.data.writesEnabled !== false);
        setWritesDisabledReason(json.data.writesDisabledReason || null);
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
  const inrToUsd = useCallback((v: number) => (usdInrRate > 0 ? v / usdInrRate : 0), [usdInrRate]);
  const formatDeskMoney = useCallback(
    (inrVal: number, opts?: { signed?: boolean }) => {
      const converted = displayCurrency === "USD" ? inrToUsd(inrVal) : inrVal;
      const sign = opts?.signed && converted > 0 ? "+" : "";
      return `${sign}${displayCurrency === "USD" ? formatUSD(converted) : formatINR(converted)}`;
    },
    [displayCurrency, inrToUsd]
  );

  const liveTickerQuotes = useMemo(() => {
    return DEFAULT_FOREX_PAIRS.map((pair) => quotes[pair]).filter(
      (q): q is ForexQuote => Boolean(q && Number.isFinite(q.rate) && q.rate > 0)
    );
  }, [quotes]);

  const conversionResult = useMemo(() => {
    const parsed = Number(convAmount);
    if (!Number.isFinite(parsed) || parsed < 0) return null;
    return convertForexAmount(parsed, convFrom, convTo, quotes);
  }, [convAmount, convFrom, convTo, quotes]);

  const exposureDonutSegments = useMemo<DonutSegment[]>(() => {
    return summary.pairBreakdown.map((item, idx) => ({
      label: item.pair,
      value: Math.max(0, displayCurrency === "USD" ? inrToUsd(item.notionalInr) : item.notionalInr),
      color: DISTINCT_CHART_PALETTE[idx % DISTINCT_CHART_PALETTE.length],
    }));
  }, [summary.pairBreakdown, displayCurrency, inrToUsd]);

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
          fee_currency: exitFeeCurrency,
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

  const handleExportForexCsv = useCallback(() => {
    const isTrades = activeView === "trades";
    const csv = isTrades
      ? buildCsvContent(
          ["Date", "Pair", "Side", "Action", "Units", "Rate", "Fees", "Fee Currency", "Realized PnL", "PnL Currency", "Broker", "Notes"],
          trades.map((tr) => [
            tr.trade_date,
            tr.pair,
            tr.side,
            tr.action,
            tr.units,
            tr.rate,
            tr.fees,
            tr.fee_currency,
            tr.pnl,
            tr.pnl_currency,
            tr.broker ?? "",
            tr.notes ?? "",
          ])
        )
      : buildCsvContent(
          ["Pair", "Direction", "Market Type", "Status", "Units", "Entry Rate", "Effective Rate", "Pips Delta", "Unrealized PnL (INR)", "Realized PnL", "Margin Used", "Broker", "Opened At"],
          positions.map((pos) => [
            pos.pair,
            pos.direction,
            pos.market_type,
            pos.status,
            pos.units,
            pos.entry_rate,
            pos.effectiveRate,
            pos.pipsDelta,
            pos.unrealizedPnlInr ?? "",
            pos.realized_pnl ?? "",
            pos.margin_used,
            pos.broker ?? "",
            pos.opened_at,
          ])
        );

    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = isTrades ? "arthax-forex-trades.csv" : "arthax-forex-positions.csv";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    showToast("CSV Exported", isTrades ? "Downloaded Forex trade ledger." : "Downloaded Forex positions report.", "success");
  }, [activeView, positions, trades, showToast]);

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
            <SegmentedControl
              ariaLabel="Forex display currency"
              value={displayCurrency}
              onChange={(v) => setDisplayCurrency(v as "USD" | "INR")}
              options={[
                { value: "USD", label: "USD ($)" },
                { value: "INR", label: "INR (₹)" },
              ]}
            />
            <Button
              size="sm"
              variant="outline"
              icon={<Download size={14} />}
              disabled={loading || (positions.length === 0 && trades.length === 0)}
              onClick={handleExportForexCsv}
            >
              Export CSV
            </Button>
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

      {!writesEnabled && (
        <div className="p-3.5 rounded-xl border border-amber-500/30 bg-amber-500/10 text-xs text-amber-700 dark:text-amber-300 flex items-center gap-2">
          <AlertCircle size={15} className="shrink-0" />
          <span>
            {writesDisabledReason ||
              "Forex write operations are temporarily disabled pending production RPC security verification. Live FX quotes, read-only valuation, and CSV export remain active."}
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
            title={`Open FX Notional (${displayCurrency})`}
            value={<span className="font-mono font-extrabold privacy-mask">{formatDeskMoney(summary.totalNotionalInr)}</span>}
            subtitle={`${summary.openCount} active · ${summary.closedCount} closed`}
            icon={<Globe size={16} />}
            iconColor="sky"
          />
          <StatCard
            title={`Unrealized MTM P&L (${displayCurrency})`}
            value={
              <span
                className={`font-mono font-extrabold privacy-mask ${
                  summary.totalUnrealizedPnlInr >= 0 ? "text-emerald-500" : "text-rose-500"
                }`}
              >
                {formatDeskMoney(summary.totalUnrealizedPnlInr, { signed: true })}
              </span>
            }
            subtitle={
              summary.hasUnconvertedQuotes
                ? `Partial ${displayCurrency} conversion (missing live quote)`
                : "Live mark-to-market across open pairs"
            }
            icon={summary.totalUnrealizedPnlInr >= 0 ? <TrendingUp size={16} /> : <TrendingDown size={16} />}
            iconColor={summary.totalUnrealizedPnlInr >= 0 ? "emerald" : "rose"}
          />
          <StatCard
            title={`Realized P&L (${displayCurrency})`}
            value={
              <span
                className={`font-mono font-extrabold privacy-mask ${
                  summary.totalRealizedPnlInr >= 0 ? "text-emerald-500" : "text-rose-500"
                }`}
              >
                {formatDeskMoney(summary.totalRealizedPnlInr, { signed: true })}
              </span>
            }
            subtitle="Closed & squared-off currency trades"
            icon={<CheckCircle2 size={16} />}
            iconColor={summary.totalRealizedPnlInr >= 0 ? "emerald" : "rose"}
          />
          <StatCard
            title={`Margin Deployed (${displayCurrency})`}
            value={<span className="font-mono font-extrabold privacy-mask">{formatDeskMoney(summary.totalMarginUsedInr)}</span>}
            subtitle={usdInrRate > 0 ? `USD/INR Spot ${usdInrRate.toFixed(4)}` : "Capital allocated to open FX positions"}
            icon={<Wallet size={16} />}
            iconColor="amber"
          />
        </div>
      )}

      {/* Live FX Ticker & Interactive Currency Converter */}
      {!loading && liveTickerQuotes.length > 0 && (
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
          <Card className="xl:col-span-7 p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Globe size={15} className="text-sky-500" />
                <h2 className="text-xs font-mono uppercase tracking-wider font-bold text-[var(--app-fg)]">
                  Live FX Spot Desk
                </h2>
              </div>
              <span className="text-[10px] font-mono text-[var(--app-muted)]">
                {liveTickerQuotes.length} major &amp; INR crosses
              </span>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 gap-2">
              {liveTickerQuotes.map((q) => {
                const up = q.changePercent >= 0;
                return (
                  <button
                    key={q.pair}
                    type="button"
                    onClick={() => {
                      setConvFrom(q.baseCurrency);
                      setConvTo(q.quoteCurrency);
                    }}
                    className="p-2.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)] hover:border-[var(--app-accent-border)] hover:bg-[var(--app-card-hover)] transition-all text-left cursor-pointer fintech-focus"
                    title={`Load ${q.pair} into converter`}
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span className="text-[11px] font-mono font-bold text-[var(--app-fg)]">{q.pair}</span>
                      {q.isStale && <span className="w-1.5 h-1.5 rounded-full bg-amber-400" title="Cached rate" />}
                    </div>
                    <div className="text-xs font-mono font-extrabold text-[var(--app-fg)] mt-1">
                      {formatRate(q.rate, q.quoteCurrency)}
                    </div>
                    <div className={`text-[10px] font-mono font-semibold ${up ? "text-emerald-500" : "text-rose-500"}`}>
                      {up ? "+" : ""}
                      {q.changePercent.toFixed(2)}%
                    </div>
                  </button>
                );
              })}
            </div>
          </Card>

          <Card className="xl:col-span-5 p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <ArrowLeftRight size={15} className="text-emerald-500" />
                <h2 className="text-xs font-mono uppercase tracking-wider font-bold text-[var(--app-fg)]">
                  Instant FX Converter
                </h2>
              </div>
              {conversionResult && (
                <span className="text-[11px] font-mono text-[var(--app-muted)]">
                  1 {convFrom} = {formatRate(conversionResult.effectiveRate, convTo)} {convTo}
                </span>
              )}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-end">
              <div className="sm:col-span-5">
                <Input
                  label="Amount"
                  type="number"
                  min="0"
                  step="any"
                  value={convAmount}
                  onChange={(e) => setConvAmount(e.target.value)}
                />
              </div>
              <div className="sm:col-span-3">
                <label className="block text-[11px] font-semibold text-[var(--app-muted)] mb-1" htmlFor="fx-conv-from">
                  From
                </label>
                <select
                  id="fx-conv-from"
                  value={convFrom}
                  onChange={(e) => setConvFrom(e.target.value)}
                  className="w-full h-10 px-2.5 rounded-xl border border-[var(--app-border)] bg-[var(--app-input-bg)] text-xs font-mono font-bold text-[var(--app-fg)] fintech-focus"
                >
                  {CONVERTER_CURRENCIES.map((c) => (
                    <option key={c} value={c}>{c}</option>
                  ))}
                </select>
              </div>
              <div className="sm:col-span-1 flex justify-center">
                <button
                  type="button"
                  aria-label="Swap currencies"
                  onClick={() => {
                    setConvFrom(convTo);
                    setConvTo(convFrom);
                  }}
                  className="h-10 w-10 rounded-xl border border-[var(--app-border)] bg-[var(--app-card)] hover:bg-[var(--app-card-hover)] flex items-center justify-center cursor-pointer fintech-focus"
                >
                  <ArrowLeftRight size={14} />
                </button>
              </div>
              <div className="sm:col-span-3">
                <label className="block text-[11px] font-semibold text-[var(--app-muted)] mb-1" htmlFor="fx-conv-to">
                  To
                </label>
                <select
                  id="fx-conv-to"
                  value={convTo}
                  onChange={(e) => setConvTo(e.target.value)}
                  className="w-full h-10 px-2.5 rounded-xl border border-[var(--app-border)] bg-[var(--app-input-bg)] text-xs font-mono font-bold text-[var(--app-fg)] fintech-focus"
                >
                  {CONVERTER_CURRENCIES.map((c) => (
                    <option key={c} value={c}>{c}</option>
                  ))}
                </select>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {[100, 500, 1000, 10000, 100000].map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => setConvAmount(String(preset))}
                  className={`px-2 py-0.5 rounded-md border text-[10px] font-mono transition-colors cursor-pointer fintech-focus ${
                    convAmount === String(preset)
                      ? "border-[var(--app-accent-border)] bg-[var(--app-accent-subtle)] text-[var(--app-fg)] font-bold"
                      : "border-[var(--app-border-subtle)] text-[var(--app-muted)] hover:text-[var(--app-fg)]"
                  }`}
                >
                  {preset.toLocaleString("en-IN")}
                </button>
              ))}
            </div>
            <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)] flex items-center justify-between gap-2">
              <span className="text-xs text-[var(--app-muted)] font-mono">
                {Number(convAmount || 0).toLocaleString("en-US", { maximumFractionDigits: 2 })} {convFrom}
              </span>
              <span className="text-sm font-mono font-extrabold text-emerald-500">
                {conversionResult
                  ? `${conversionResult.converted.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${convTo}`
                  : "Quote unavailable"}
              </span>
            </div>
          </Card>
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
                          ? formatDeskMoney(pos.unrealizedPnlInr, { signed: true })
                          : `${pos.unrealizedPnlQuote >= 0 ? "+" : ""}${pos.unrealizedPnlQuote.toFixed(2)} ${pos.quote_currency}`}
                      </div>
                      <div className="text-[11px] font-mono text-[var(--app-muted)] privacy-mask">
                        Notional: {pos.notionalInr !== null ? formatDeskMoney(pos.notionalInr) : `${pos.notionalQuote.toLocaleString("en-IN")} ${pos.quote_currency}`}
                        {pos.pnlPercentOnMargin !== null && (
                          <span className={`ml-2 font-semibold ${pos.pnlPercentOnMargin >= 0 ? "text-emerald-500" : "text-rose-500"}`}>
                            ({pos.pnlPercentOnMargin >= 0 ? "+" : ""}{pos.pnlPercentOnMargin.toFixed(1)}% ROI)
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5">
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={!writesEnabled}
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
                        disabled={!writesEnabled}
                        onClick={() => {
                          setSquareOffPos(pos);
                          setExitRateInput(String(pos.effectiveRate));
                          setExitUnitsInput(String(pos.units));
                          setExitFeesInput("0");
                          setExitFeeCurrency("INR");
                          setExitNotesInput("");
                        }}
                      >
                        Square Off
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={!writesEnabled}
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
                      {pos.realized_pnl_currency === "INR" || !pos.realized_pnl_currency
                        ? formatDeskMoney(real, { signed: true })
                        : `${isGain ? "+" : ""}${real.toFixed(2)} ${pos.realized_pnl_currency}`}
                    </div>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={!writesEnabled}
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
                      <td className="px-4 py-2.5 text-right font-mono">{formatRate(Number(tr.rate), tr.pair.split("/")[1])}</td>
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
              totalLabel={`FX Notional (${displayCurrency})`}
              totalValue={displayCurrency === "USD" ? inrToUsd(summary.totalNotionalInr) : summary.totalNotionalInr}
              formatter={(v) => (displayCurrency === "USD" ? formatUSD(v) : formatINR(v))}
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
                    <div className="font-bold privacy-mask">{formatDeskMoney(item.notionalInr)}</div>
                    <div className={item.unrealizedPnlInr >= 0 ? "text-emerald-500" : "text-rose-500"}>
                      {formatDeskMoney(item.unrealizedPnlInr, { signed: true })}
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
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="sm:col-span-2">
              <Input
                label="Exit Brokerage / Spread Fee"
                type="number"
                min="0"
                step="any"
                value={exitFeesInput}
                onChange={(e) => setExitFeesInput(e.target.value)}
              />
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-[var(--app-muted)] mb-1" htmlFor="fx-exit-fee-ccy">
                Fee Currency
              </label>
              <select
                id="fx-exit-fee-ccy"
                value={exitFeeCurrency}
                onChange={(e) => setExitFeeCurrency(e.target.value)}
                className="w-full h-10 px-2.5 rounded-xl border border-[var(--app-border)] bg-[var(--app-input-bg)] text-xs font-mono font-bold text-[var(--app-fg)] fintech-focus"
              >
                {Array.from(new Set(["INR", "USD", squareOffPos?.quote_currency || "INR"])).map((ccy) => (
                  <option key={ccy} value={ccy}>{ccy}</option>
                ))}
              </select>
            </div>
          </div>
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
