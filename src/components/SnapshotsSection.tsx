"use client";

import React, { useState, useEffect, useCallback, useMemo } from "react";
import {
  Camera,
  Plus,
  Clock,
  Pencil,
  Trash2,
  ChevronDown,
  ChevronRight,
  Calendar,
  TrendingUp,
  Sparkles,
  RefreshCw,
} from "lucide-react";
import { fetchWithNetworkRetry, readJsonSafe, extractApiErrorMessage } from "@/utils/apiClient";
import { useToast } from "@/context/ToastContext";
import { formatINRClean, subMoney } from "@/utils/money";
import { formatDisplayDate, getLocalDateString } from "@/utils/monthUtils";
import InteractiveLineChart, { type LinePoint } from "@/components/charts/InteractiveLineChart";
import { PageHeader } from "@/components/ui/PageHeader";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { Modal } from "@/components/ui/Modal";
import { Input } from "@/components/ui/Input";
import { EmptyState } from "@/components/ui/EmptyState";
import { StatCardSkeleton, CardSkeleton } from "@/components/ui/Skeleton";
import type { AutoSnapshotSchedule } from "@/utils/allocationEngine";

export interface SnapshotItem {
  id: string;
  snapshot_date: string;
  total_assets: number;
  total_liabilities: number;
  net_worth: number;
  currency: string;
  label: string | null;
  bank_balances: number;
  line_items: Array<{ label: string; amount: number; kind: "asset" | "liability" }>;
  delta_net_worth: number | null;
  delta_assets: number | null;
  delta_liabilities: number | null;
}

interface SnapshotsApiResponse {
  snapshots: SnapshotItem[];
  autoSnapshotSchedule: AutoSnapshotSchedule;
  summary: {
    count: number;
    latestNetWorth: number;
    latestAssets: number;
    latestLiabilities: number;
    netWorthGrowth: number;
    netWorthGrowthPct: number;
    bestMonth: { date: string; delta: number } | null;
    avgPerSnapshot: number;
  };
}

export interface SnapshotsDemoProps {
  snapshots: SnapshotItem[];
  schedule: AutoSnapshotSchedule;
  onCaptureLive: (label?: string | null) => void;
  onAddPastEntry: (entry: {
    snapshot_date: string;
    total_assets: number;
    total_liabilities: number;
    label?: string | null;
  }) => void;
  onUpdateSnapshot: (entry: {
    id: string;
    snapshot_date: string;
    total_assets: number;
    total_liabilities: number;
    label?: string | null;
  }) => void;
  onDeleteSnapshot: (id: string) => void;
  onChangeSchedule: (schedule: AutoSnapshotSchedule) => void;
}

type SnapshotMetricTab = "networth" | "assets" | "liabilities";

export default function SnapshotsSection({ demoProps }: { demoProps?: SnapshotsDemoProps } = {}) {
  const { showToast } = useToast();
  const [loading, setLoading] = useState(!demoProps);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [apiData, setApiData] = useState<SnapshotsApiResponse | null>(null);

  const [metricTab, setMetricTab] = useState<SnapshotMetricTab>("networth");
  const [includeBankBalances, setIncludeBankBalances] = useState(true);
  const [expandedSnapIds, setExpandedSnapIds] = useState<Record<string, boolean>>({});
  const [snapDetailTab, setSnapDetailTab] = useState<Record<string, "items" | "changed">>({});

  // Modals
  const [pastModalOpen, setPastModalOpen] = useState(false);
  const [takeModalOpen, setTakeModalOpen] = useState(false);
  const [scheduleModalOpen, setScheduleModalOpen] = useState(false);
  const [editItem, setEditItem] = useState<SnapshotItem | null>(null);

  // Forms
  const [liveLabel, setLiveLabel] = useState("");
  const [pastDate, setPastDate] = useState(() => getLocalDateString(new Date(), "Asia/Kolkata"));
  const [pastAssets, setPastAssets] = useState("");
  const [pastLiabilities, setPastLiabilities] = useState("0");
  const [pastLabel, setPastLabel] = useState("");
  const [scheduleDraft, setScheduleDraft] = useState<AutoSnapshotSchedule>("off");

  const fetchSnapshots = useCallback(async () => {
    if (demoProps) return;
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await fetchWithNetworkRetry("/api/v1/snapshots");
      const json = await readJsonSafe<{ success?: boolean; data?: SnapshotsApiResponse }>(res);
      if (!res.ok || !json?.success || !json.data) {
        throw new Error(extractApiErrorMessage(json, "Failed to load net worth snapshots."));
      }
      setApiData(json.data);
      setScheduleDraft(json.data.autoSnapshotSchedule);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to load snapshots.");
    } finally {
      setLoading(false);
    }
  }, [demoProps]);

  useEffect(() => {
    if (!demoProps) {
      const timer = setTimeout(() => {
        void fetchSnapshots();
      }, 0);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [demoProps, fetchSnapshots]);

  const effectiveSnapshots: SnapshotItem[] = useMemo(() => {
    const raw = demoProps ? demoProps.snapshots : apiData?.snapshots || [];
    return [...raw].sort((a, b) => a.snapshot_date.localeCompare(b.snapshot_date));
  }, [demoProps, apiData]);

  const currentSchedule: AutoSnapshotSchedule = demoProps
    ? demoProps.schedule
    : apiData?.autoSnapshotSchedule || "off";

  const adjustedSnapshots = useMemo(() => {
    return effectiveSnapshots.map((s) => {
      const bankOffset = !includeBankBalances ? s.bank_balances || 0 : 0;
      const assets = Math.max(0, subMoney(s.total_assets, bankOffset));
      const net = subMoney(assets, s.total_liabilities);
      return {
        ...s,
        displayAssets: assets,
        displayNetWorth: net,
      };
    });
  }, [effectiveSnapshots, includeBankBalances]);

  const chartStats = useMemo(() => {
    if (adjustedSnapshots.length === 0) {
      return {
        currentVal: 0,
        growth: 0,
        growthPct: 0,
        bestMonth: null as { date: string; delta: number } | null,
        avgDelta: 0,
        points: [] as LinePoint[],
      };
    }

    const pickVal = (s: (typeof adjustedSnapshots)[number]) =>
      metricTab === "assets"
        ? s.displayAssets
        : metricTab === "liabilities"
        ? s.total_liabilities
        : s.displayNetWorth;

    const first = pickVal(adjustedSnapshots[0]);
    const latest = pickVal(adjustedSnapshots[adjustedSnapshots.length - 1]);
    const growth = subMoney(latest, first);
    const growthPct = first > 0 ? (growth / first) * 100 : 0;

    let best: { date: string; delta: number } | null = null;
    const deltas: number[] = [];
    for (let i = 1; i < adjustedSnapshots.length; i++) {
      const d = subMoney(pickVal(adjustedSnapshots[i]), pickVal(adjustedSnapshots[i - 1]));
      deltas.push(d);
      if (!best || d > best.delta) {
        best = { date: adjustedSnapshots[i].snapshot_date, delta: d };
      }
    }
    const avgDelta = deltas.length > 0 ? deltas.reduce((a, b) => a + b, 0) / deltas.length : 0;

    const points: LinePoint[] = adjustedSnapshots.map((s) => ({
      key: s.id,
      label: formatDisplayDate(s.snapshot_date, { includeYear: false }),
      fullLabel: s.label ? `${s.snapshot_date} · ${s.label}` : s.snapshot_date,
      value: pickVal(s),
    }));

    return {
      currentVal: latest,
      growth,
      growthPct,
      bestMonth: best,
      avgDelta,
      points,
    };
  }, [adjustedSnapshots, metricTab]);

  const handleTakeLiveSnapshot = async (e: React.FormEvent) => {
    e.preventDefault();
    if (demoProps) {
      demoProps.onCaptureLive(liveLabel.trim() || null);
      setLiveLabel("");
      setTakeModalOpen(false);
      showToast("Snapshot Captured", "Live snapshot added to demo history.", "success");
      return;
    }
    setSaving(true);
    try {
      const res = await fetchWithNetworkRetry("/api/v1/snapshots", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "live", label: liveLabel.trim() || null }),
      });
      const json = await readJsonSafe<{ success?: boolean }>(res);
      if (!res.ok || !json?.success) {
        throw new Error(extractApiErrorMessage(json, "Failed to take snapshot."));
      }
      setLiveLabel("");
      setTakeModalOpen(false);
      await fetchSnapshots();
      showToast("Snapshot Taken", "Live net worth snapshot recorded.", "success");
    } catch (err) {
      showToast("Error", err instanceof Error ? err.message : "Failed to take snapshot.", "error");
    } finally {
      setSaving(false);
    }
  };

  const handleSavePastOrEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    const assets = Number(pastAssets);
    const liabilities = Number(pastLiabilities) || 0;
    if (!Number.isFinite(assets) || assets < 0 || !Number.isFinite(liabilities) || liabilities < 0) {
      showToast("Invalid Amounts", "Assets and liabilities must be non-negative numbers.", "warning");
      return;
    }

    if (editItem) {
      if (demoProps) {
        demoProps.onUpdateSnapshot({
          id: editItem.id,
          snapshot_date: pastDate,
          total_assets: assets,
          total_liabilities: liabilities,
          label: pastLabel.trim() || null,
        });
        setEditItem(null);
        setPastModalOpen(false);
        return;
      }
      setSaving(true);
      try {
        const res = await fetchWithNetworkRetry("/api/v1/snapshots", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: editItem.id,
            snapshot_date: pastDate,
            total_assets: assets,
            total_liabilities: liabilities,
            label: pastLabel.trim() || null,
          }),
        });
        const json = await readJsonSafe<{ success?: boolean }>(res);
        if (!res.ok || !json?.success) {
          throw new Error(extractApiErrorMessage(json, "Failed to update snapshot."));
        }
        setEditItem(null);
        setPastModalOpen(false);
        await fetchSnapshots();
        showToast("Updated", "Snapshot entry updated.", "success");
      } catch (err) {
        showToast("Error", err instanceof Error ? err.message : "Update failed.", "error");
      } finally {
        setSaving(false);
      }
      return;
    }

    if (demoProps) {
      demoProps.onAddPastEntry({
        snapshot_date: pastDate,
        total_assets: assets,
        total_liabilities: liabilities,
        label: pastLabel.trim() || null,
      });
      setPastModalOpen(false);
      return;
    }

    setSaving(true);
    try {
      const res = await fetchWithNetworkRetry("/api/v1/snapshots", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "manual",
          snapshot_date: pastDate,
          total_assets: assets,
          total_liabilities: liabilities,
          label: pastLabel.trim() || null,
        }),
      });
      const json = await readJsonSafe<{ success?: boolean }>(res);
      if (!res.ok || !json?.success) {
        throw new Error(extractApiErrorMessage(json, "Failed to add past entry."));
      }
      setPastModalOpen(false);
      await fetchSnapshots();
      showToast("Saved", "Past snapshot entry added.", "success");
    } catch (err) {
      showToast("Error", err instanceof Error ? err.message : "Failed to save entry.", "error");
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteSnapshot = async (id: string) => {
    if (demoProps) {
      demoProps.onDeleteSnapshot(id);
      return;
    }
    try {
      const res = await fetchWithNetworkRetry(`/api/v1/snapshots?id=${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      const json = await readJsonSafe<{ success?: boolean }>(res);
      if (!res.ok || !json?.success) {
        throw new Error(extractApiErrorMessage(json, "Failed to delete snapshot."));
      }
      await fetchSnapshots();
      showToast("Deleted", "Snapshot removed from history.", "info");
    } catch (err) {
      showToast("Error", err instanceof Error ? err.message : "Delete failed.", "error");
    }
  };

  const handleSaveSchedule = async () => {
    if (demoProps) {
      demoProps.onChangeSchedule(scheduleDraft);
      setScheduleModalOpen(false);
      showToast("Schedule Saved", `Auto-snapshot set to ${scheduleDraft}.`, "success");
      return;
    }
    setSaving(true);
    try {
      const res = await fetchWithNetworkRetry("/api/v1/snapshots", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "schedule", autoSnapshotSchedule: scheduleDraft }),
      });
      const json = await readJsonSafe<{ success?: boolean }>(res);
      if (!res.ok || !json?.success) {
        throw new Error(extractApiErrorMessage(json, "Failed to update schedule."));
      }
      setScheduleModalOpen(false);
      await fetchSnapshots();
      showToast("Schedule Updated", `Auto-snapshot set to ${scheduleDraft}.`, "success");
    } catch (err) {
      showToast("Error", err instanceof Error ? err.message : "Schedule update failed.", "error");
    } finally {
      setSaving(false);
    }
  };

  const openAddPastModal = () => {
    setEditItem(null);
    setPastDate(getLocalDateString(new Date(), "Asia/Kolkata"));
    setPastAssets("");
    setPastLiabilities("0");
    setPastLabel("");
    setPastModalOpen(true);
  };

  const openEditModal = (snap: SnapshotItem) => {
    setEditItem(snap);
    setPastDate(snap.snapshot_date);
    setPastAssets(String(snap.total_assets));
    setPastLiabilities(String(snap.total_liabilities));
    setPastLabel(snap.label || "");
    setPastModalOpen(true);
  };

  const liveModalNetWorth = Math.max(0, (Number(pastAssets) || 0) - (Number(pastLiabilities) || 0));

  return (
    <div
      className="app-section-scroll flex-1 h-full p-4 sm:p-6 md:p-8 overflow-y-auto transition-colors select-none"
      style={{ backgroundColor: "var(--app-bg)", color: "var(--app-fg)" }}
    >
      <PageHeader
        title="Net Worth Snapshots"
        description="Track historical wealth milestones, compare line-item changes across dates, and schedule auto-snapshots."
        icon={<Camera size={24} className="text-[var(--app-accent)]" />}
        actions={
          <div className="flex items-center gap-2 flex-wrap">
            <Button size="sm" variant="secondary" icon={<Plus size={14} />} onClick={openAddPastModal}>
              Add Past Entry
            </Button>
            <Button
              size="sm"
              variant="primary"
              icon={<Camera size={14} />}
              onClick={() => setTakeModalOpen(true)}
            >
              Take New Snapshot
            </Button>
            <Button
              size="sm"
              variant="outline"
              icon={<Clock size={14} />}
              onClick={() => {
                setScheduleDraft(currentSchedule);
                setScheduleModalOpen(true);
              }}
              title="Auto snapshot schedule"
            >
              Auto: {currentSchedule === "off" ? "Off" : currentSchedule}
            </Button>
            {!demoProps && (
              <Button
                size="icon-sm"
                variant="ghost"
                onClick={() => void fetchSnapshots()}
                aria-label="Refresh snapshots"
              >
                <RefreshCw size={14} />
              </Button>
            )}
          </div>
        }
      />

      <div className="max-w-7xl space-y-6">
        {errorMsg && (
          <div className="p-3.5 rounded-2xl border border-rose-500/30 bg-rose-500/10 text-rose-400 text-xs flex items-center justify-between">
            <span>{errorMsg}</span>
            <Button size="xs" variant="ghost" onClick={() => void fetchSnapshots()}>
              Retry
            </Button>
          </div>
        )}

        {loading ? (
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
            {/* Metric Tabs + Bank Balance Toggle */}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <SegmentedControl
                value={metricTab}
                onChange={setMetricTab}
                size="sm"
                options={[
                  { value: "networth", label: "Net Worth" },
                  { value: "assets", label: "Assets" },
                  { value: "liabilities", label: "Liabilities" },
                ]}
              />

              {metricTab !== "liabilities" && (
                <label className="inline-flex items-center gap-2 text-xs text-[var(--app-fg)] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={includeBankBalances}
                    onChange={(e) => setIncludeBankBalances(e.target.checked)}
                    className="rounded border-[var(--app-border)] accent-[var(--app-accent)]"
                  />
                  <span>Include bank balances</span>
                </label>
              )}
            </div>

            {/* Summary KPI Cards */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
              <div
                className="rounded-2xl p-4 border border-[var(--app-border)]"
                style={{ backgroundColor: "var(--app-card)" }}
              >
                <div className="text-[11px] font-mono uppercase tracking-wider text-[var(--app-muted)]">
                  Latest {metricTab === "assets" ? "Assets" : metricTab === "liabilities" ? "Liabilities" : "Net Worth"}
                </div>
                <div className="text-xl sm:text-2xl font-extrabold font-mono mt-1 tabular-nums">
                  {formatINRClean(chartStats.currentVal)}
                </div>
              </div>

              <div
                className="rounded-2xl p-4 border border-[var(--app-border)]"
                style={{ backgroundColor: "var(--app-card)" }}
              >
                <div className="text-[11px] font-mono uppercase tracking-wider text-[var(--app-muted)]">
                  Total Growth
                </div>
                <div
                  className={`text-xl sm:text-2xl font-extrabold font-mono mt-1 tabular-nums ${
                    metricTab === "liabilities"
                      ? chartStats.growth <= 0
                        ? "text-emerald-500"
                        : "text-rose-500"
                      : chartStats.growth >= 0
                      ? "text-emerald-500"
                      : "text-rose-500"
                  }`}
                >
                  {chartStats.growth >= 0 ? "+" : ""}
                  {formatINRClean(chartStats.growth)}
                </div>
                <div className="text-[11px] font-mono text-[var(--app-muted)]">
                  {chartStats.growthPct >= 0 ? "+" : ""}
                  {chartStats.growthPct.toFixed(1)}%
                </div>
              </div>

              <div
                className="rounded-2xl p-4 border border-[var(--app-border)]"
                style={{ backgroundColor: "var(--app-card)" }}
              >
                <div className="text-[11px] font-mono uppercase tracking-wider text-[var(--app-muted)]">
                  Best Period
                </div>
                <div className="text-xl sm:text-2xl font-extrabold font-mono mt-1 tabular-nums text-sky-500">
                  {chartStats.bestMonth
                    ? `${chartStats.bestMonth.delta >= 0 ? "+" : ""}${formatINRClean(chartStats.bestMonth.delta)}`
                    : "—"}
                </div>
                <div className="text-[11px] font-mono text-[var(--app-muted)]">
                  {chartStats.bestMonth
                    ? formatDisplayDate(chartStats.bestMonth.date, { includeYear: true })
                    : "Need 2+ snapshots"}
                </div>
              </div>

              <div
                className="rounded-2xl p-4 border border-[var(--app-border)]"
                style={{ backgroundColor: "var(--app-card)" }}
              >
                <div className="text-[11px] font-mono uppercase tracking-wider text-[var(--app-muted)]">
                  Avg / Snapshot
                </div>
                <div className="text-xl sm:text-2xl font-extrabold font-mono mt-1 tabular-nums">
                  {chartStats.avgDelta >= 0 ? "+" : ""}
                  {formatINRClean(chartStats.avgDelta)}
                </div>
                <div className="text-[11px] font-mono text-[var(--app-muted)]">
                  {adjustedSnapshots.length} snapshots total
                </div>
              </div>
            </div>

            {/* Chart */}
            <div
              className="rounded-2xl p-5 sm:p-6 border border-[var(--app-border)]"
              style={{ backgroundColor: "var(--app-card)" }}
            >
              {chartStats.points.length < 2 ? (
                <EmptyState
                  compact
                  icon={<TrendingUp size={22} />}
                  title="Capture at least 2 snapshots to plot trajectory"
                  description="Use 'Take New Snapshot' for today's live balances or 'Add Past Entry' to backfill earlier months."
                />
              ) : (
                <InteractiveLineChart
                  data={chartStats.points}
                  type={metricTab === "liabilities" ? "expense" : "networth"}
                  color={
                    metricTab === "liabilities"
                      ? "#f43f5e"
                      : metricTab === "assets"
                      ? "#0ea5e9"
                      : "#10b981"
                  }
                  gradientId={`snapshots-${metricTab}`}
                  title={
                    metricTab === "assets"
                      ? "Total Assets History"
                      : metricTab === "liabilities"
                      ? "Total Liabilities History"
                      : "Net Worth History"
                  }
                  subtitle={`${adjustedSnapshots.length} recorded snapshots`}
                  formatter={formatINRClean}
                />
              )}
            </div>

            {/* Snapshot History List (Newest First) */}
            <div
              className="rounded-2xl p-5 sm:p-6 border border-[var(--app-border)] space-y-4"
              style={{ backgroundColor: "var(--app-card)" }}
            >
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-bold text-[var(--app-fg)]">
                  Snapshot History ({adjustedSnapshots.length})
                </h2>
              </div>

              {adjustedSnapshots.length === 0 ? (
                <EmptyState
                  compact
                  icon={<Camera size={22} />}
                  title="No net worth snapshots yet"
                  description="Record your first snapshot to begin tracking monthly net worth changes."
                  action={
                    <Button size="sm" variant="primary" onClick={() => setTakeModalOpen(true)}>
                      Take First Snapshot
                    </Button>
                  }
                />
              ) : (
                <div className="space-y-3">
                  {[...adjustedSnapshots].reverse().map((snap, revIdx, arr) => {
                    const isLatest = revIdx === 0;
                    const isOldest = revIdx === arr.length - 1;
                    const prevSnap = revIdx < arr.length - 1 ? arr[revIdx + 1] : null;
                    const expanded = Boolean(expandedSnapIds[snap.id]);
                    const activeTab = snapDetailTab[snap.id] || "items";
                    const deltaNet = prevSnap
                      ? subMoney(snap.displayNetWorth, prevSnap.displayNetWorth)
                      : null;

                    return (
                      <div
                        key={snap.id}
                        className="rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] overflow-hidden"
                      >
                        <div className="p-4 flex flex-wrap items-center justify-between gap-3">
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedSnapIds((p) => ({ ...p, [snap.id]: !p[snap.id] }))
                            }
                            className="flex items-center gap-3 text-left cursor-pointer min-w-0 flex-1"
                          >
                            {expanded ? (
                              <ChevronDown size={15} className="text-[var(--app-muted)] shrink-0" />
                            ) : (
                              <ChevronRight size={15} className="text-[var(--app-muted)] shrink-0" />
                            )}
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="text-xs font-bold font-mono text-[var(--app-fg)]">
                                  {formatDisplayDate(snap.snapshot_date, { includeYear: true })}
                                </span>
                                {isLatest && (
                                  <Badge size="xs" variant="success">
                                    Latest
                                  </Badge>
                                )}
                                {isOldest && arr.length > 1 && (
                                  <Badge size="xs" variant="neutral">
                                    Year start
                                  </Badge>
                                )}
                                {snap.label && snap.label !== "Latest" && snap.label !== "Year start" && (
                                  <Badge size="xs" variant="info">
                                    <Sparkles size={10} className="mr-1" />
                                    {snap.label}
                                  </Badge>
                                )}
                              </div>
                              <div className="text-[11px] text-[var(--app-muted)] mt-0.5 font-mono">
                                Assets {formatINRClean(snap.displayAssets)} · Liabilities{" "}
                                {formatINRClean(snap.total_liabilities)}
                              </div>
                            </div>
                          </button>

                          <div className="flex items-center gap-3 shrink-0">
                            <div className="text-right font-mono">
                              <div className="text-sm font-extrabold text-[var(--app-fg)]">
                                {formatINRClean(snap.displayNetWorth)}
                              </div>
                              {deltaNet !== null && (
                                <div
                                  className={`text-[11px] font-semibold ${
                                    deltaNet >= 0 ? "text-emerald-500" : "text-rose-500"
                                  }`}
                                >
                                  {deltaNet >= 0 ? "+" : ""}
                                  {formatINRClean(deltaNet)} vs prev
                                </div>
                              )}
                            </div>

                            <div className="flex items-center gap-1">
                              <button
                                type="button"
                                onClick={() => openEditModal(snap)}
                                className="p-1.5 rounded-lg text-[var(--app-muted)] hover:text-[var(--app-fg)] hover:bg-[var(--app-card-hover)] cursor-pointer"
                                aria-label="Edit snapshot"
                              >
                                <Pencil size={14} />
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleDeleteSnapshot(snap.id)}
                                className="p-1.5 rounded-lg text-[var(--app-muted)] hover:text-rose-500 hover:bg-rose-500/10 cursor-pointer"
                                aria-label="Delete snapshot"
                              >
                                <Trash2 size={14} />
                              </button>
                            </div>
                          </div>
                        </div>

                        {expanded && (
                          <div className="px-4 pb-4 pt-2 border-t border-[var(--app-border-subtle)] space-y-3">
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() =>
                                  setSnapDetailTab((p) => ({ ...p, [snap.id]: "items" }))
                                }
                                className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold cursor-pointer ${
                                  activeTab === "items"
                                    ? "bg-[var(--app-card)] text-[var(--app-fg)] border border-[var(--app-border)]"
                                    : "text-[var(--app-muted)]"
                                }`}
                              >
                                Line Items
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  setSnapDetailTab((p) => ({ ...p, [snap.id]: "changed" }))
                                }
                                className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold cursor-pointer ${
                                  activeTab === "changed"
                                    ? "bg-[var(--app-card)] text-[var(--app-fg)] border border-[var(--app-border)]"
                                    : "text-[var(--app-muted)]"
                                }`}
                              >
                                What Changed
                              </button>
                            </div>

                            {activeTab === "items" ? (
                              snap.line_items.length === 0 ? (
                                <div className="text-xs text-[var(--app-muted)]">
                                  No item breakdown stored for this manual entry.
                                </div>
                              ) : (
                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                  {snap.line_items.map((li, i) => (
                                    <div
                                      key={`${li.label}-${i}`}
                                      className="flex items-center justify-between text-xs p-2.5 rounded-lg bg-[var(--app-card)] border border-[var(--app-border-subtle)]"
                                    >
                                      <span className="text-[var(--app-fg)]">{li.label}</span>
                                      <span
                                        className={`font-mono font-semibold ${
                                          li.kind === "liability" ? "text-rose-500" : "text-emerald-500"
                                        }`}
                                      >
                                        {li.kind === "liability" ? "-" : ""}
                                        {formatINRClean(li.amount)}
                                      </span>
                                    </div>
                                  ))}
                                </div>
                              )
                            ) : !prevSnap ? (
                              <div className="text-xs text-[var(--app-muted)]">
                                Earliest recorded snapshot — no prior snapshot to compare against.
                              </div>
                            ) : (
                              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs">
                                <div className="p-2.5 rounded-lg bg-[var(--app-card)] border border-[var(--app-border-subtle)]">
                                  <div className="text-[var(--app-muted)]">Assets Change</div>
                                  <div className="font-mono font-bold mt-0.5">
                                    {subMoney(snap.displayAssets, prevSnap.displayAssets) >= 0 ? "+" : ""}
                                    {formatINRClean(subMoney(snap.displayAssets, prevSnap.displayAssets))}
                                  </div>
                                </div>
                                <div className="p-2.5 rounded-lg bg-[var(--app-card)] border border-[var(--app-border-subtle)]">
                                  <div className="text-[var(--app-muted)]">Liabilities Change</div>
                                  <div className="font-mono font-bold mt-0.5">
                                    {subMoney(snap.total_liabilities, prevSnap.total_liabilities) >= 0
                                      ? "+"
                                      : ""}
                                    {formatINRClean(
                                      subMoney(snap.total_liabilities, prevSnap.total_liabilities)
                                    )}
                                  </div>
                                </div>
                                <div className="p-2.5 rounded-lg bg-[var(--app-card)] border border-[var(--app-border-subtle)]">
                                  <div className="text-[var(--app-muted)]">Net Worth Change</div>
                                  <div
                                    className={`font-mono font-bold mt-0.5 ${
                                      (deltaNet ?? 0) >= 0 ? "text-emerald-500" : "text-rose-500"
                                    }`}
                                  >
                                    {(deltaNet ?? 0) >= 0 ? "+" : ""}
                                    {formatINRClean(deltaNet ?? 0)}
                                  </div>
                                </div>
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </>
        )}
      </div>

      {/* Take New Live Snapshot Modal */}
      <Modal
        isOpen={takeModalOpen}
        onClose={() => setTakeModalOpen(false)}
        title="Take New Snapshot"
        description="Capture your current live assets, liabilities, and category breakdown as of today."
      >
        <form onSubmit={handleTakeLiveSnapshot} className="space-y-4">
          <Input
            label="Label (optional)"
            placeholder="e.g. Q1 Review, Bonus credited, Tax year end..."
            value={liveLabel}
            onChange={(e) => setLiveLabel(e.target.value)}
          />
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="ghost" onClick={() => setTakeModalOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={saving} icon={<Camera size={14} />}>
              Take Snapshot
            </Button>
          </div>
        </form>
      </Modal>

      {/* Add Past Entry / Edit Snapshot Modal */}
      <Modal
        isOpen={pastModalOpen}
        onClose={() => {
          setPastModalOpen(false);
          setEditItem(null);
        }}
        title={editItem ? "Edit Snapshot" : "Add Past Entry"}
        description="Record or update a historical net worth checkpoint."
      >
        <form onSubmit={handleSavePastOrEdit} className="space-y-4">
          <Input
            label="Snapshot Date"
            type="date"
            required
            value={pastDate}
            onChange={(e) => setPastDate(e.target.value)}
          />
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Input
              label="Total Assets (₹)"
              type="number"
              required
              min={0}
              value={pastAssets}
              onChange={(e) => setPastAssets(e.target.value)}
              placeholder="10500000"
            />
            <Input
              label="Total Liabilities (₹, optional)"
              type="number"
              min={0}
              value={pastLiabilities}
              onChange={(e) => setPastLiabilities(e.target.value)}
              placeholder="4200000"
            />
          </div>
          <Input
            label="Label (optional)"
            placeholder="e.g. Year start, Bonus received..."
            value={pastLabel}
            onChange={(e) => setPastLabel(e.target.value)}
          />
          <div className="p-3 rounded-xl bg-[var(--app-card-subtle)] border border-[var(--app-border-subtle)] flex items-center justify-between text-xs">
            <span className="text-[var(--app-muted)]">Calculated Net Worth</span>
            <span className="font-mono font-bold text-emerald-500">
              {formatINRClean(liveModalNetWorth)}
            </span>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                setPastModalOpen(false);
                setEditItem(null);
              }}
            >
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={saving}>
              {editItem ? "Save Changes" : "Add Entry"}
            </Button>
          </div>
        </form>
      </Modal>

      {/* Auto Snapshot Schedule Modal */}
      <Modal
        isOpen={scheduleModalOpen}
        onClose={() => setScheduleModalOpen(false)}
        title="Auto Snapshot Schedule"
        description="Configure automated net worth snapshot cadence."
      >
        <div className="space-y-4">
          <div className="grid grid-cols-1 gap-2">
            {(
              [
                { value: "off", title: "Off", desc: "Capture snapshots manually only." },
                { value: "weekly", title: "Weekly", desc: "Every Monday morning." },
                { value: "biweekly", title: "Biweekly", desc: "Every alternate Monday." },
                { value: "monthly", title: "Monthly", desc: "1st of every month." },
              ] as const
            ).map((opt) => (
              <button
                key={opt.value}
                type="button"
                onClick={() => setScheduleDraft(opt.value)}
                className={`p-3.5 rounded-xl border text-left transition-all cursor-pointer flex items-center justify-between ${
                  scheduleDraft === opt.value
                    ? "border-[var(--app-accent)] bg-[var(--app-accent-subtle)]"
                    : "border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] hover:bg-[var(--app-card-hover)]"
                }`}
              >
                <div>
                  <div className="text-xs font-bold text-[var(--app-fg)] flex items-center gap-2">
                    <Calendar size={13} />
                    {opt.title}
                  </div>
                  <div className="text-[11px] text-[var(--app-muted)] mt-0.5">{opt.desc}</div>
                </div>
                {scheduleDraft === opt.value && (
                  <Badge size="xs" variant="success">
                    Selected
                  </Badge>
                )}
              </button>
            ))}
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="ghost" onClick={() => setScheduleModalOpen(false)}>
              Cancel
            </Button>
            <Button variant="primary" loading={saving} onClick={() => void handleSaveSchedule()}>
              Save Schedule
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
