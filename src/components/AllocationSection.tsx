"use client";

import React, { useState, useEffect, useCallback, useMemo } from "react";
import {
  PieChart as PieChartIcon,
  Globe2,
  Repeat,
  SlidersHorizontal,
  ChevronDown,
  ChevronRight,
  Plus,
  Trash2,
  RotateCcw,
  Save,
  AlertTriangle,
  CheckCircle2,
  Sparkles,
  RefreshCw,
  Search,
  Download,
  Layers,
} from "lucide-react";
import { buildCsvContent } from "@/utils/csvExport";
import { fetchWithNetworkRetry, readJsonSafe, extractApiErrorMessage } from "@/utils/apiClient";
import { useToast } from "@/context/ToastContext";
import { formatINRClean } from "@/utils/money";
import InteractiveDonutChart, { DonutSegment } from "@/components/charts/InteractiveDonutChart";
import { PageHeader } from "@/components/ui/PageHeader";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { EmptyState } from "@/components/ui/EmptyState";
import { Skeleton, CardSkeleton } from "@/components/ui/Skeleton";
import {
  ALLOCATION_CATEGORIES,
  ALLOCATION_CATEGORY_COLORS,
  DEFAULT_TARGET_ALLOCATION,
  SUB_CATEGORY_OPTIONS,
  computeAllocationAnalysis,
  computeGeographyExposure,
  computeSipPlanSummary,
  formatCompactInr,
  validateTargetAllocationSum,
  type AllocationAnalysisResult,
  type AllocationCategory,
  type NormalizedHolding,
  type SipPlanItem,
  type SubTargetMap,
} from "@/utils/allocationEngine";

type AllocationTab = "asset-allocation" | "geography" | "sip" | "all-assets";

export interface AllocationDemoProps {
  holdings: NormalizedHolding[];
  targetAllocation: Record<AllocationCategory, number>;
  subTargets: SubTargetMap;
  sipBudget: number;
  sipPlan: SipPlanItem[];
  onSavePreferences: (patch: {
    targetAllocation?: Record<AllocationCategory, number>;
    subTargets?: SubTargetMap;
    sipBudget?: number;
    sipPlan?: SipPlanItem[];
  }) => void;
}

interface AllocationApiResponse {
  holdings: NormalizedHolding[];
  targetAllocation: Record<AllocationCategory, number>;
  subTargets: SubTargetMap;
  analysis: AllocationAnalysisResult;
  geography: {
    all: ReturnType<typeof computeGeographyExposure>;
    equity: ReturnType<typeof computeGeographyExposure>;
  };
  sipPlan: ReturnType<typeof computeSipPlanSummary>;
  dataQuality?: {
    incomplete: boolean;
    missingSources: string[];
    valuationStatus?: "VERIFIED_LIVE" | "STALE_OR_FALLBACK" | "PARTIAL_UNAVAILABLE";
    staleOrFallbackCount?: number;
    marketDataWarnings?: string[];
  };
}

export default function AllocationSection({
  demoProps,
  onNavigate,
}: {
  demoProps?: AllocationDemoProps;
  onNavigate?: (tab: string) => void;
} = {}) {
  const { showToast } = useToast();
  const [subTab, setSubTab] = useState<AllocationTab>("asset-allocation");
  const [loading, setLoading] = useState(!demoProps);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [apiData, setApiData] = useState<AllocationApiResponse | null>(null);

  // Target Editor state
  const [editOpen, setEditOpen] = useState(false);
  const [draftTargets, setDraftTargets] = useState<Record<AllocationCategory, number>>({
    ...DEFAULT_TARGET_ALLOCATION,
  });
  const [draftSubTargets, setDraftSubTargets] = useState<SubTargetMap>({});
  const [expandedEditSubs, setExpandedEditSubs] = useState<Record<string, boolean>>({});
  const [expandedTableCats, setExpandedTableCats] = useState<Record<string, boolean>>({});

  // Geography state
  const [geoMode, setGeoMode] = useState<"all" | "equity">("all");
  const [expandedRegions, setExpandedRegions] = useState<Record<string, boolean>>({ India: true });
  const [expandedCurrencies, setExpandedCurrencies] = useState<Record<string, boolean>>({ INR: true });

  // SIP Plan state
  const [budgetEditOpen, setBudgetEditOpen] = useState(false);
  const [draftBudget, setDraftBudget] = useState("50000");
  const [sipMode, setSipMode] = useState<"asset" | "custom">("asset");
  const [sipAssetId, setSipAssetId] = useState("");
  const [sipCustomName, setSipCustomName] = useState("");
  const [sipCategory, setSipCategory] = useState<AllocationCategory>("Equity");
  const [sipAmount, setSipAmount] = useState("");

  // All Assets Directory state
  const [assetSearch, setAssetSearch] = useState("");
  const [assetCategoryFilter, setAssetCategoryFilter] = useState<string>("All");
  const [assetSort, setAssetSort] = useState<
    "val_desc" | "val_asc" | "gain_desc" | "gain_asc" | "inv_desc" | "name_asc"
  >("val_desc");

  const fetchAllocation = useCallback(async () => {
    if (demoProps) return;
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await fetchWithNetworkRetry("/api/v1/allocation");
      const json = await readJsonSafe<{ success?: boolean; data?: AllocationApiResponse }>(res);
      if (!res.ok || !json?.success || !json.data) {
        throw new Error(extractApiErrorMessage(json, "Failed to load allocation data."));
      }
      setApiData(json.data);
      setDraftTargets(json.data.targetAllocation);
      setDraftSubTargets(json.data.subTargets || {});
      setDraftBudget(String(json.data.sipPlan?.monthlyBudget ?? 50000));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to load allocation.");
    } finally {
      setLoading(false);
    }
  }, [demoProps]);

  useEffect(() => {
    if (!demoProps) {
      const timer = setTimeout(() => {
        void fetchAllocation();
      }, 0);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [demoProps, fetchAllocation]);

  const effectiveData: AllocationApiResponse | null = useMemo(() => {
    if (demoProps) {
      const analysis = computeAllocationAnalysis(
        demoProps.holdings,
        demoProps.targetAllocation,
        demoProps.subTargets
      );
      return {
        holdings: demoProps.holdings,
        targetAllocation: demoProps.targetAllocation,
        subTargets: demoProps.subTargets,
        analysis,
        geography: {
          all: computeGeographyExposure(demoProps.holdings, "all"),
          equity: computeGeographyExposure(demoProps.holdings, "equity"),
        },
        sipPlan: computeSipPlanSummary(demoProps.sipPlan, demoProps.sipBudget),
      };
    }
    return apiData;
  }, [demoProps, apiData]);

  const targetSumCheck = useMemo(() => validateTargetAllocationSum(draftTargets), [draftTargets]);

  const persistPreferences = async (patch: {
    targetAllocation?: Record<AllocationCategory, number>;
    subTargets?: SubTargetMap;
    sipBudget?: number;
    sipPlan?: SipPlanItem[];
  }) => {
    if (demoProps) {
      demoProps.onSavePreferences(patch);
      showToast("Updated", "Demo allocation preferences updated.", "success");
      return true;
    }
    setSaving(true);
    try {
      const res = await fetchWithNetworkRetry("/api/v1/allocation", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      const json = await readJsonSafe<{ success?: boolean }>(res);
      if (!res.ok || !json?.success) {
        throw new Error(extractApiErrorMessage(json, "Failed to save allocation preferences."));
      }
      await fetchAllocation();
      showToast("Saved", "Allocation preferences updated.", "success");
      return true;
    } catch (err) {
      showToast("Error", err instanceof Error ? err.message : "Could not save preferences.", "error");
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleSaveTargets = async () => {
    if (!targetSumCheck.valid) {
      showToast(
        "Validation Error",
        `Target percentages must sum to 100% (currently ${targetSumCheck.total}%).`,
        "warning"
      );
      return;
    }
    const ok = await persistPreferences({
      targetAllocation: draftTargets,
      subTargets: draftSubTargets,
    });
    if (ok) setEditOpen(false);
  };

  const handleResetTargets = async () => {
    setDraftTargets({ ...DEFAULT_TARGET_ALLOCATION });
    setDraftSubTargets({});
    await persistPreferences({
      targetAllocation: { ...DEFAULT_TARGET_ALLOCATION },
      subTargets: {},
    });
    setEditOpen(false);
  };

  const handleSaveBudget = async () => {
    const val = Math.max(0, Number(draftBudget) || 0);
    const ok = await persistPreferences({ sipBudget: val });
    if (ok) setBudgetEditOpen(false);
  };

  const handleAddSipItem = async (e: React.FormEvent) => {
    e.preventDefault();
    const amount = Number(sipAmount);
    if (!Number.isFinite(amount) || amount <= 0) {
      showToast("Invalid Amount", "Enter a positive monthly SIP amount.", "warning");
      return;
    }
    const selectedHolding = effectiveData?.holdings.find((h) => h.id === sipAssetId);
    const name = sipMode === "asset" ? selectedHolding?.name || "" : sipCustomName.trim();
    if (!name) {
      showToast("Instrument Required", "Select an existing asset or enter a custom instrument name.", "warning");
      return;
    }

    const newItem: SipPlanItem = {
      id: `sip-${Date.now()}`,
      name,
      holdingId: sipMode === "asset" ? selectedHolding?.id || null : null,
      category: sipMode === "asset" && selectedHolding ? selectedHolding.category : sipCategory,
      monthlyAmount: amount,
      currency: "INR",
    };

    const nextList = [...(effectiveData?.sipPlan.itemsWithShare || []), newItem];
    const ok = await persistPreferences({ sipPlan: nextList });
    if (ok) {
      setSipAmount("");
      setSipCustomName("");
      setSipAssetId("");
    }
  };

  const handleRemoveSipItem = async (id: string) => {
    const nextList = (effectiveData?.sipPlan.itemsWithShare || []).filter((i) => i.id !== id);
    await persistPreferences({ sipPlan: nextList });
  };

  const donutSegments: DonutSegment[] = useMemo(() => {
    if (!effectiveData) return [];
    return effectiveData.analysis.rows
      .filter((r) => r.currentValue > 0)
      .map((r) => ({
        label: r.category,
        value: r.currentValue,
        color: r.color,
      }));
  }, [effectiveData]);

  const geoData = useMemo(() => {
    if (!effectiveData) return null;
    return geoMode === "equity" ? effectiveData.geography.equity : effectiveData.geography.all;
  }, [effectiveData, geoMode]);

  const filteredDirectoryHoldings = useMemo(() => {
    if (!effectiveData) return [];
    const q = assetSearch.trim().toLowerCase();
    const filtered = effectiveData.holdings.filter((h) => {
      if (assetCategoryFilter !== "All" && h.category !== assetCategoryFilter) return false;
      if (q && !`${h.name} ${h.category} ${h.subType} ${h.region}`.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
    return [...filtered].sort((a, b) => {
      const gainA = a.investedValue > 0 ? (a.currentValue - a.investedValue) / a.investedValue : 0;
      const gainB = b.investedValue > 0 ? (b.currentValue - b.investedValue) / b.investedValue : 0;
      switch (assetSort) {
        case "val_asc":
          return a.currentValue - b.currentValue;
        case "gain_desc":
          return gainB - gainA;
        case "gain_asc":
          return gainA - gainB;
        case "inv_desc":
          return b.investedValue - a.investedValue;
        case "name_asc":
          return a.name.localeCompare(b.name);
        case "val_desc":
        default:
          return b.currentValue - a.currentValue;
      }
    });
  }, [effectiveData, assetSearch, assetCategoryFilter, assetSort]);

  const handleExportAssetsCsv = () => {
    if (filteredDirectoryHoldings.length === 0) return;
    const csv = buildCsvContent(
      ["Name", "Category", "Sub-Type", "Region", "Currency", "Invested", "Current Value", "Gain %"],
      filteredDirectoryHoldings.map((h) => [
        h.name,
        h.category,
        h.subType,
        h.region,
        h.currency,
        h.investedValue,
        h.currentValue,
        h.investedValue > 0
          ? (((h.currentValue - h.investedValue) / h.investedValue) * 100).toFixed(2)
          : "0.00",
      ])
    );
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `arthax-assets-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    showToast("Exported", "Assets CSV downloaded.", "success");
  };

  return (
    <div
      className="app-section-scroll flex-1 h-full p-4 sm:p-6 md:p-8 overflow-y-auto transition-colors select-none"
      style={{ backgroundColor: "var(--app-bg)", color: "var(--app-fg)" }}
    >
      <PageHeader
        title="Allocation & Rebalancing"
        description="Target asset allocation, drift rebalancing actions, geographic exposure, and monthly SIP planning."
        icon={<PieChartIcon size={24} className="text-[var(--app-accent)]" />}
        actions={
          <div className="flex items-center gap-2 flex-wrap">
            <SegmentedControl
              value={subTab}
              onChange={setSubTab}
              size="sm"
              options={[
                { value: "asset-allocation", label: "Asset Allocation", icon: <PieChartIcon size={13} /> },
                { value: "geography", label: "Geography", icon: <Globe2 size={13} /> },
                { value: "sip", label: "Monthly SIP Plan", icon: <Repeat size={13} /> },
                { value: "all-assets", label: "All Assets", icon: <Layers size={13} /> },
              ]}
            />
            {!demoProps && (
              <Button
                variant="outline"
                size="sm"
                icon={<RefreshCw size={13} />}
                onClick={() => void fetchAllocation()}
                disabled={loading}
              >
                Refresh
              </Button>
            )}
          </div>
        }
      />

      <div className="max-w-7xl space-y-6">
        {errorMsg && (
          <div className="p-3.5 rounded-2xl border border-rose-500/30 bg-rose-500/10 text-rose-400 text-xs flex items-center justify-between">
            <span>{errorMsg}</span>
            <Button size="xs" variant="ghost" onClick={() => void fetchAllocation()}>
              Retry
            </Button>
          </div>
        )}

        {effectiveData?.dataQuality?.incomplete && (
          <div className="p-3.5 rounded-2xl border border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-300 text-xs flex items-center gap-2">
            <AlertTriangle size={15} className="shrink-0" />
            <span>
              Incomplete portfolio data: optional table(s){" "}
              <strong className="font-mono">
                {effectiveData.dataQuality.missingSources.join(", ")}
              </strong>{" "}
              are unavailable. Allocation percentages reflect available sources only.
            </span>
          </div>
        )}

        {(effectiveData?.dataQuality?.marketDataWarnings?.length ?? 0) > 0 && (
          <div className="p-3.5 rounded-2xl border border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-300 text-xs flex items-center gap-2">
            <AlertTriangle size={15} className="shrink-0" />
            <span>
              Market valuation notice:{" "}
              {effectiveData!.dataQuality!.marketDataWarnings!.join(" ")}
            </span>
          </div>
        )}

        {loading || !effectiveData ? (
          <div className="space-y-4">
            <Skeleton className="h-24 rounded-2xl" />
            <CardSkeleton rows={5} />
          </div>
        ) : subTab === "asset-allocation" ? (
          <>
            {/* 1. Target Allocation Stacked Bar + Inline Editor */}
            <div
              className="rounded-2xl p-5 sm:p-6 border border-[var(--app-border)] space-y-4"
              style={{ backgroundColor: "var(--app-card)" }}
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2">
                    <h2 className="text-sm font-bold text-[var(--app-fg)]">Target Allocation</h2>
                    <Badge variant="neutral" size="xs">
                      {JSON.stringify(effectiveData.targetAllocation) === JSON.stringify(DEFAULT_TARGET_ALLOCATION)
                        ? "Default Preset"
                        : "Custom"}
                    </Badge>
                  </div>
                  <p className="text-xs text-[var(--app-muted)] mt-0.5">
                    Define your ideal portfolio weights across asset classes and sub-products.
                  </p>
                </div>
                <Button
                  size="sm"
                  variant={editOpen ? "subtle" : "secondary"}
                  icon={<SlidersHorizontal size={14} />}
                  onClick={() => {
                    if (!editOpen && effectiveData) {
                      setDraftTargets(effectiveData.targetAllocation);
                      setDraftSubTargets(effectiveData.subTargets || {});
                    }
                    setEditOpen((o) => !o);
                  }}
                >
                  {editOpen ? "Close Editor" : "Edit Targets"}
                </Button>
              </div>

              {/* Stacked Horizontal Target Bar */}
              <div className="w-full h-3.5 rounded-full overflow-hidden flex bg-[var(--app-track-bg)]">
                {ALLOCATION_CATEGORIES.filter((cat) => (effectiveData.targetAllocation[cat] || 0) > 0).map(
                  (cat) => (
                    <div
                      key={cat}
                      style={{
                        width: `${effectiveData.targetAllocation[cat]}%`,
                        backgroundColor: ALLOCATION_CATEGORY_COLORS[cat],
                      }}
                      title={`${cat}: ${effectiveData.targetAllocation[cat]}%`}
                      className="h-full transition-all duration-300"
                    />
                  )
                )}
              </div>

              <div className="flex flex-wrap items-center gap-3 text-xs">
                {ALLOCATION_CATEGORIES.filter((cat) => (effectiveData.targetAllocation[cat] || 0) > 0).map(
                  (cat) => (
                    <div key={cat} className="flex items-center gap-1.5">
                      <span
                        className="w-2.5 h-2.5 rounded-full"
                        style={{ backgroundColor: ALLOCATION_CATEGORY_COLORS[cat] }}
                      />
                      <span className="font-medium text-[var(--app-fg)]">{cat}</span>
                      <span className="font-mono text-[var(--app-muted)]">
                        {effectiveData.targetAllocation[cat]}%
                      </span>
                    </div>
                  )
                )}
              </div>

              {/* Inline Target Allocation Editor */}
              {editOpen && (
                <div className="pt-4 mt-4 border-t border-[var(--app-border-subtle)] space-y-4">
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                    {ALLOCATION_CATEGORIES.map((cat) => {
                      const hasSubs = Boolean(SUB_CATEGORY_OPTIONS[cat]);
                      const subExpanded = Boolean(expandedEditSubs[cat]);
                      return (
                        <div
                          key={cat}
                          className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] space-y-2"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-semibold flex items-center gap-1.5">
                              <span
                                className="w-2 h-2 rounded-full"
                                style={{ backgroundColor: ALLOCATION_CATEGORY_COLORS[cat] }}
                              />
                              {cat}
                            </span>
                            {hasSubs && (
                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedEditSubs((p) => ({ ...p, [cat]: !p[cat] }))
                                }
                                className="text-[11px] text-[var(--app-accent)] hover:underline flex items-center gap-0.5 cursor-pointer"
                              >
                                <span>Sub-targets</span>
                                {subExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                              </button>
                            )}
                          </div>
                          <div className="flex items-center gap-2">
                            <input
                              type="number"
                              min={0}
                              max={100}
                              step={1}
                              value={draftTargets[cat] ?? 0}
                              onChange={(e) =>
                                setDraftTargets((prev) => ({
                                  ...prev,
                                  [cat]: Math.max(0, Math.min(100, Number(e.target.value) || 0)),
                                }))
                              }
                              className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-card)] text-xs font-mono text-[var(--app-fg)]"
                            />
                            <span className="text-xs font-mono text-[var(--app-muted)]">%</span>
                          </div>

                          {hasSubs && subExpanded && (
                            <div className="pt-2 border-t border-[var(--app-border-subtle)] space-y-1.5">
                              {(SUB_CATEGORY_OPTIONS[cat] || []).map((sub) => (
                                <div key={sub} className="flex items-center justify-between gap-2 text-[11px]">
                                  <span className="text-[var(--app-muted)] truncate">{sub}</span>
                                  <input
                                    type="number"
                                    min={0}
                                    max={100}
                                    placeholder="%"
                                    value={draftSubTargets[cat]?.[sub] ?? ""}
                                    onChange={(e) => {
                                      const raw = e.target.value;
                                      setDraftSubTargets((prev) => {
                                        const catMap = { ...(prev[cat] || {}) };
                                        if (raw === "") {
                                          delete catMap[sub];
                                        } else {
                                          catMap[sub] = Math.max(0, Math.min(100, Number(raw) || 0));
                                        }
                                        return { ...prev, [cat]: catMap };
                                      });
                                    }}
                                    className="w-16 px-2 py-1 rounded border border-[var(--app-border)] bg-[var(--app-card)] font-mono text-right"
                                  />
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
                    <div className="text-xs font-mono flex items-center gap-2">
                      <span>Total:</span>
                      <span
                        className={`font-bold ${
                          targetSumCheck.valid ? "text-emerald-500" : "text-rose-500"
                        }`}
                      >
                        {targetSumCheck.total}%
                      </span>
                      {!targetSumCheck.valid && (
                        <span className="text-rose-400">(must equal 100%)</span>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={<RotateCcw size={13} />}
                        onClick={() => void handleResetTargets()}
                        disabled={saving}
                      >
                        Reset to Default
                      </Button>
                      <Button
                        size="sm"
                        variant="primary"
                        icon={<Save size={13} />}
                        onClick={() => void handleSaveTargets()}
                        loading={saving}
                        disabled={!targetSumCheck.valid}
                      >
                        Save Targets
                      </Button>
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* 2. Current Allocation Donut + Status Banner */}
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
              <div
                className="lg:col-span-5 rounded-2xl p-5 sm:p-6 border border-[var(--app-border)] flex flex-col justify-between gap-4"
                style={{ backgroundColor: "var(--app-card)" }}
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-bold text-[var(--app-fg)]">Current Allocation</h2>
                    <p className="text-xs text-[var(--app-muted)] mt-0.5">
                      Total portfolio assets: {formatINRClean(effectiveData.analysis.totalValue)}
                    </p>
                  </div>
                  <Badge
                    variant={effectiveData.analysis.needsRebalancing ? "warning" : "success"}
                    size="xs"
                  >
                    {effectiveData.analysis.needsRebalancing
                      ? `Needs rebalancing (${effectiveData.analysis.offTargetCount} >5% off)`
                      : "Well balanced"}
                  </Badge>
                </div>

                <InteractiveDonutChart
                  title="Portfolio Split"
                  totalLabel="Gross Assets"
                  totalValue={effectiveData.analysis.totalValue}
                  segments={donutSegments}
                  formatter={formatINRClean}
                  unitLabel="Class"
                  emptyMessage="No holdings found"
                  emptySubMessage="Add investments or bank balances to analyze your asset allocation."
                />

                <div
                  className={`p-3 rounded-xl border text-xs flex items-start gap-2 ${
                    effectiveData.analysis.needsRebalancing
                      ? "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                      : "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                  }`}
                >
                  {effectiveData.analysis.needsRebalancing ? (
                    <AlertTriangle size={15} className="shrink-0 mt-0.5" />
                  ) : (
                    <CheckCircle2 size={15} className="shrink-0 mt-0.5" />
                  )}
                  <span>
                    {effectiveData.analysis.needsRebalancing
                      ? `Needs rebalancing. ${effectiveData.analysis.offTargetCount} ${
                          effectiveData.analysis.offTargetCount === 1 ? "category is" : "categories are"
                        } off by over 5%.`
                      : "All asset classes are within 5% of your target allocation."}
                  </span>
                </div>
              </div>

              {/* 3. Target vs Actual Rebalancing Table */}
              <div
                className="lg:col-span-7 rounded-2xl p-5 sm:p-6 border border-[var(--app-border)] space-y-4"
                style={{ backgroundColor: "var(--app-card)" }}
              >
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-bold text-[var(--app-fg)]">
                      Target vs. Actual Rebalancing
                    </h2>
                    <p className="text-xs text-[var(--app-muted)] mt-0.5">
                      Click any category row to inspect sub-types and individual holdings.
                    </p>
                  </div>
                </div>

                {effectiveData.analysis.totalValue <= 0 ? (
                  <EmptyState
                    compact
                    icon={<PieChartIcon size={22} />}
                    title="No assets to rebalance"
                    description="Add accounts or investment holdings to see target vs actual gaps."
                  />
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead>
                        <tr className="border-b border-[var(--app-border)] text-[10px] font-mono uppercase tracking-wider text-[var(--app-muted)]">
                          <th className="py-2.5 text-left">Category</th>
                          <th className="py-2.5 text-right">Actual</th>
                          <th className="py-2.5 text-right">Cur Val</th>
                          <th className="py-2.5 text-right">Target</th>
                          <th className="py-2.5 text-right">Tgt Val</th>
                          <th className="py-2.5 text-right">Gap</th>
                          <th className="py-2.5 text-right">Action</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--app-border-subtle)]">
                        {effectiveData.analysis.rows.map((row) => {
                          const expanded = Boolean(expandedTableCats[row.category]);
                          return (
                            <React.Fragment key={row.category}>
                              <tr
                                onClick={() =>
                                  setExpandedTableCats((p) => ({
                                    ...p,
                                    [row.category]: !p[row.category],
                                  }))
                                }
                                className="hover:bg-[var(--app-card-hover)] cursor-pointer transition-colors"
                              >
                                <td className="py-3 font-semibold text-[var(--app-fg)]">
                                  <div className="flex items-center gap-2">
                                    {row.subTypes.length > 0 ? (
                                      expanded ? (
                                        <ChevronDown size={13} className="text-[var(--app-muted)]" />
                                      ) : (
                                        <ChevronRight size={13} className="text-[var(--app-muted)]" />
                                      )
                                    ) : (
                                      <span className="w-3" />
                                    )}
                                    <span
                                      className="w-2.5 h-2.5 rounded-full shrink-0"
                                      style={{ backgroundColor: row.color }}
                                    />
                                    <span>{row.category}</span>
                                  </div>
                                </td>
                                <td className="py-3 text-right font-mono">{row.actualPct.toFixed(1)}%</td>
                                <td className="py-3 text-right font-mono">
                                  ₹{formatCompactInr(row.currentValue)}
                                </td>
                                <td className="py-3 text-right font-mono text-[var(--app-muted)]">
                                  {row.targetPct.toFixed(0)}%
                                </td>
                                <td className="py-3 text-right font-mono text-[var(--app-muted)]">
                                  ₹{formatCompactInr(row.targetValue)}
                                </td>
                                <td
                                  className={`py-3 text-right font-mono font-semibold ${
                                    row.gapValue > 0
                                      ? "text-sky-500"
                                      : row.gapValue < 0
                                      ? "text-amber-500"
                                      : "text-emerald-500"
                                  }`}
                                >
                                  {row.gapValue >= 0 ? "+" : ""}
                                  ₹{formatCompactInr(row.gapValue)}
                                </td>
                                <td className="py-3 text-right">
                                  <Badge
                                    size="xs"
                                    variant={
                                      row.actionType === "ADD"
                                        ? "info"
                                        : row.actionType === "REDUCE"
                                        ? "warning"
                                        : "success"
                                    }
                                  >
                                    {row.actionLabel}
                                  </Badge>
                                </td>
                              </tr>

                              {expanded && row.subTypes.length > 0 && (
                                <tr className="bg-[var(--app-card-subtle)]/70">
                                  <td colSpan={7} className="px-6 py-3">
                                    <div className="space-y-2">
                                      {row.subTypes.map((st) => (
                                        <div
                                          key={st.subType}
                                          className="flex flex-wrap items-center justify-between gap-2 text-[11px] py-1 border-b border-[var(--app-border-subtle)] last:border-b-0"
                                        >
                                          <div className="flex items-center gap-2">
                                            <span className="font-semibold text-[var(--app-fg)]">
                                              {st.subType}
                                            </span>
                                            <span className="text-[var(--app-muted)]">
                                              ({st.count} {st.count === 1 ? "holding" : "holdings"})
                                            </span>
                                          </div>
                                          <div className="flex items-center gap-3 font-mono">
                                            <span>{st.actualPct.toFixed(1)}%</span>
                                            <span className="font-bold">
                                              ₹{formatCompactInr(st.currentValue)}
                                            </span>
                                            {st.targetPct !== null && (
                                              <span className="text-[var(--app-muted)]">
                                                Target {st.targetPct}%
                                              </span>
                                            )}
                                          </div>
                                        </div>
                                      ))}
                                    </div>
                                  </td>
                                </tr>
                              )}
                            </React.Fragment>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>

            {/* 4. Rebalancing Insights Cards */}
            {effectiveData.analysis.insights.length > 0 && (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                {effectiveData.analysis.insights.map((ins) => (
                  <div
                    key={ins.id}
                    className="rounded-2xl p-4 border border-[var(--app-border)] space-y-1.5"
                    style={{ backgroundColor: "var(--app-card)" }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-bold text-[var(--app-fg)] flex items-center gap-1.5">
                        <Sparkles size={13} className="text-[var(--app-accent)]" />
                        {ins.title}
                      </span>
                      <Badge
                        size="xs"
                        variant={
                          ins.tone === "amber"
                            ? "warning"
                            : ins.tone === "sky"
                            ? "info"
                            : ins.tone === "rose"
                            ? "danger"
                            : "success"
                        }
                      >
                        {ins.category}
                      </Badge>
                    </div>
                    <p className="text-xs text-[var(--app-muted)] leading-relaxed">
                      {ins.description}
                    </p>
                  </div>
                ))}
              </div>
            )}
          </>
        ) : subTab === "geography" ? (
          <div className="space-y-6">
            {/* India vs International Split */}
            <div
              className="rounded-2xl p-5 sm:p-6 border border-[var(--app-border)] space-y-4"
              style={{ backgroundColor: "var(--app-card)" }}
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-sm font-bold text-[var(--app-fg)]">
                    India vs. International Exposure
                  </h2>
                  <p className="text-xs text-[var(--app-muted)] mt-0.5">
                    Detect domestic concentration vs global/US equity diversification.
                  </p>
                </div>
                <SegmentedControl
                  value={geoMode}
                  onChange={setGeoMode}
                  size="sm"
                  options={[
                    { value: "all", label: "All assets" },
                    { value: "equity", label: "Equity only" },
                  ]}
                />
              </div>

              {!geoData || geoData.totalValue <= 0 ? (
                <EmptyState
                  compact
                  icon={<Globe2 size={22} />}
                  title="No holdings in this view"
                  description="Add equity or portfolio holdings to compute geographic exposure."
                />
              ) : (
                <>
                  <div className="w-full h-4 rounded-full overflow-hidden flex bg-[var(--app-track-bg)]">
                    <div
                      style={{ width: `${geoData.indiaPct}%` }}
                      className="h-full bg-emerald-500 transition-all duration-300"
                      title={`India: ${geoData.indiaPct}%`}
                    />
                    <div
                      style={{ width: `${geoData.internationalPct}%` }}
                      className="h-full bg-sky-500 transition-all duration-300"
                      title={`International: ${geoData.internationalPct}%`}
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-4 text-xs">
                    <div className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)]">
                      <div className="text-[var(--app-muted)] font-semibold">India</div>
                      <div className="text-lg font-extrabold font-mono text-emerald-500 mt-0.5">
                        {geoData.indiaPct.toFixed(1)}%
                      </div>
                      <div className="text-[11px] font-mono text-[var(--app-muted)]">
                        {formatINRClean(geoData.indiaValue)}
                      </div>
                    </div>
                    <div className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)]">
                      <div className="text-[var(--app-muted)] font-semibold">International (USA &amp; Global)</div>
                      <div className="text-lg font-extrabold font-mono text-sky-500 mt-0.5">
                        {geoData.internationalPct.toFixed(1)}%
                      </div>
                      <div className="text-[11px] font-mono text-[var(--app-muted)]">
                        {formatINRClean(geoData.internationalValue)}
                      </div>
                    </div>
                  </div>
                </>
              )}
            </div>

            {geoData && geoData.totalValue > 0 && (
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                {/* By Region */}
                <div
                  className="rounded-2xl p-5 sm:p-6 border border-[var(--app-border)] space-y-3"
                  style={{ backgroundColor: "var(--app-card)" }}
                >
                  <h3 className="text-sm font-bold text-[var(--app-fg)]">By Region</h3>
                  <div className="space-y-2.5">
                    {geoData.regions.map((reg) => {
                      const open = Boolean(expandedRegions[reg.region]);
                      return (
                        <div
                          key={reg.region}
                          className="rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] overflow-hidden"
                        >
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedRegions((p) => ({ ...p, [reg.region]: !p[reg.region] }))
                            }
                            className="w-full p-3.5 flex items-center justify-between text-xs cursor-pointer hover:bg-[var(--app-card-hover)]"
                          >
                            <div className="flex items-center gap-2 font-semibold">
                              {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                              <span>{reg.region}</span>
                              <Badge size="xs" variant="neutral">
                                {reg.holdingsCount}
                              </Badge>
                            </div>
                            <div className="flex items-center gap-3 font-mono">
                              <span className="text-[var(--app-muted)]">{reg.pct.toFixed(1)}%</span>
                              <span className="font-bold">{formatINRClean(reg.value)}</span>
                            </div>
                          </button>
                          {open && (
                            <div className="px-4 pb-3 pt-1 border-t border-[var(--app-border-subtle)] space-y-1.5">
                              <div className="text-[10px] font-mono uppercase tracking-wider text-[var(--app-muted)]">
                                Top Holdings
                              </div>
                              {reg.topHoldings.map((h) => (
                                <div
                                  key={h.id}
                                  className="flex items-center justify-between text-xs py-1"
                                >
                                  <span className="truncate pr-3">{h.name}</span>
                                  <span className="font-mono font-semibold shrink-0">
                                    ₹{formatCompactInr(h.currentValue)}
                                  </span>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* Currency Exposure */}
                <div
                  className="rounded-2xl p-5 sm:p-6 border border-[var(--app-border)] space-y-3"
                  style={{ backgroundColor: "var(--app-card)" }}
                >
                  <h3 className="text-sm font-bold text-[var(--app-fg)]">Currency Exposure</h3>
                  <div className="space-y-2.5">
                    {geoData.currencies.map((cur) => {
                      const open = Boolean(expandedCurrencies[cur.currency]);
                      return (
                        <div
                          key={cur.currency}
                          className="rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] overflow-hidden"
                        >
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedCurrencies((p) => ({
                                ...p,
                                [cur.currency]: !p[cur.currency],
                              }))
                            }
                            className="w-full p-3.5 flex items-center justify-between text-xs cursor-pointer hover:bg-[var(--app-card-hover)]"
                          >
                            <div className="flex items-center gap-2 font-semibold">
                              {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                              <span>{cur.currency}</span>
                              <Badge size="xs" variant="neutral">
                                {cur.holdingsCount}
                              </Badge>
                            </div>
                            <div className="flex items-center gap-3 font-mono">
                              <span className="text-[var(--app-muted)]">{cur.pct.toFixed(1)}%</span>
                              <span className="font-bold">{formatINRClean(cur.valueInr)}</span>
                            </div>
                          </button>
                          {open && (
                            <div className="px-4 pb-3 pt-1 border-t border-[var(--app-border-subtle)] space-y-1.5">
                              {cur.topHoldings.map((h) => (
                                <div
                                  key={h.id}
                                  className="flex items-center justify-between text-xs py-1"
                                >
                                  <span className="truncate pr-3">{h.name}</span>
                                  <span className="font-mono font-semibold shrink-0">
                                    ₹{formatCompactInr(h.currentValue)}
                                  </span>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                  {onNavigate && (
                    <div className="pt-2">
                      <button
                        type="button"
                        onClick={() => onNavigate("forex")}
                        className="text-xs font-semibold text-[var(--app-accent)] hover:underline cursor-pointer"
                      >
                        Open Forex &amp; Currency Desk →
                      </button>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        ) : subTab === "all-assets" ? (
          /* 4. Unified All Assets Directory */
          <div
            className="rounded-2xl p-5 sm:p-6 border border-[var(--app-border)] space-y-4"
            style={{ backgroundColor: "var(--app-card)" }}
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-bold text-[var(--app-fg)]">
                  Unified Assets Directory ({filteredDirectoryHoldings.length})
                </h2>
                <p className="text-xs text-[var(--app-muted)] mt-0.5">
                  Search, sort, and export every holding across Stocks, MFs, Bonds, Gold, Real Estate, EPF, and Cash.
                </p>
              </div>
              <Button
                size="sm"
                variant="outline"
                icon={<Download size={13} />}
                onClick={handleExportAssetsCsv}
                disabled={filteredDirectoryHoldings.length === 0}
              >
                Export CSV
              </Button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="relative">
                <Search
                  size={14}
                  className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--app-muted)] pointer-events-none"
                />
                <input
                  type="text"
                  placeholder="Search holdings, sub-type, region..."
                  value={assetSearch}
                  onChange={(e) => setAssetSearch(e.target.value)}
                  className="w-full pl-9 pr-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-card-subtle)] text-xs text-[var(--app-fg)]"
                />
              </div>
              <Select
                value={assetCategoryFilter}
                onChange={(e) => setAssetCategoryFilter(e.target.value)}
                options={[
                  { value: "All", label: "All Asset Classes" },
                  ...ALLOCATION_CATEGORIES.map((c) => ({ value: c, label: c })),
                ]}
              />
              <Select
                value={assetSort}
                onChange={(e) =>
                  setAssetSort(
                    e.target.value as
                      | "val_desc"
                      | "val_asc"
                      | "gain_desc"
                      | "gain_asc"
                      | "inv_desc"
                      | "name_asc"
                  )
                }
                options={[
                  { value: "val_desc", label: "Value: High → Low" },
                  { value: "val_asc", label: "Value: Low → High" },
                  { value: "gain_desc", label: "Gain %: High → Low" },
                  { value: "gain_asc", label: "Gain %: Low → High" },
                  { value: "inv_desc", label: "Invested: High → Low" },
                  { value: "name_asc", label: "Name: A → Z" },
                ]}
              />
            </div>

            {filteredDirectoryHoldings.length === 0 ? (
              <EmptyState
                compact
                icon={<Layers size={22} />}
                title="No matching assets"
                description="Try clearing your search or category filter."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-[var(--app-border)] text-[10px] font-mono uppercase tracking-wider text-[var(--app-muted)]">
                      <th className="py-2.5 text-left">Asset</th>
                      <th className="py-2.5 text-left">Class / Sub-Type</th>
                      <th className="py-2.5 text-left">Region</th>
                      <th className="py-2.5 text-right">Invested</th>
                      <th className="py-2.5 text-right">Current Value</th>
                      <th className="py-2.5 text-right">Gain</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--app-border-subtle)]">
                    {filteredDirectoryHoldings.map((h) => {
                      const gain = h.currentValue - h.investedValue;
                      const gainPct =
                        h.investedValue > 0 ? (gain / h.investedValue) * 100 : 0;
                      return (
                        <tr
                          key={h.id}
                          onClick={() => onNavigate?.(h.sourceTab)}
                          className="hover:bg-[var(--app-card-hover)] cursor-pointer transition-colors"
                        >
                          <td className="py-2.5 font-semibold text-[var(--app-fg)] pr-3">
                            {h.name}
                          </td>
                          <td className="py-2.5 text-[var(--app-muted)] pr-3">
                            {h.category} · {h.subType}
                          </td>
                          <td className="py-2.5 pr-3">
                            <Badge size="xs" variant="neutral">
                              {h.region}
                            </Badge>
                          </td>
                          <td className="py-2.5 text-right font-mono text-[var(--app-muted)]">
                            {formatINRClean(h.investedValue)}
                          </td>
                          <td className="py-2.5 text-right font-mono font-bold">
                            {formatINRClean(h.currentValue)}
                          </td>
                          <td
                            className={`py-2.5 text-right font-mono font-semibold ${
                              gain >= 0 ? "text-emerald-500" : "text-rose-500"
                            }`}
                          >
                            {gain >= 0 ? "+" : ""}
                            {gainPct.toFixed(1)}%
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        ) : (
          /* 3. Monthly SIP Plan Tab */
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <div className="lg:col-span-7 space-y-5">
              {/* Budget Summary Card */}
              <div
                className="rounded-2xl p-5 sm:p-6 border border-[var(--app-border)] space-y-4"
                style={{ backgroundColor: "var(--app-card)" }}
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="text-sm font-bold text-[var(--app-fg)]">Monthly SIP Budget</h2>
                    <p className="text-xs text-[var(--app-muted)] mt-0.5">
                      Allocate your recurring monthly investments across funds and asset classes.
                    </p>
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => {
                      if (!budgetEditOpen && effectiveData) {
                        setDraftBudget(String(effectiveData.sipPlan.monthlyBudget));
                      }
                      setBudgetEditOpen((v) => !v);
                    }}
                  >
                    {budgetEditOpen ? "Cancel" : "Set budget →"}
                  </Button>
                </div>

                {budgetEditOpen && (
                  <div className="flex items-center gap-2 pt-2">
                    <Input
                      type="number"
                      min={0}
                      value={draftBudget}
                      onChange={(e) => setDraftBudget(e.target.value)}
                      placeholder="e.g. 50000"
                    />
                    <Button
                      size="sm"
                      variant="primary"
                      onClick={() => void handleSaveBudget()}
                      loading={saving}
                    >
                      Save
                    </Button>
                  </div>
                )}

                <div className="grid grid-cols-3 gap-3 text-xs">
                  <div className="p-3 rounded-xl bg-[var(--app-card-subtle)] border border-[var(--app-border-subtle)]">
                    <div className="text-[var(--app-muted)]">Target Budget</div>
                    <div className="text-base font-extrabold font-mono mt-0.5">
                      {formatINRClean(effectiveData.sipPlan.monthlyBudget)}
                    </div>
                  </div>
                  <div className="p-3 rounded-xl bg-[var(--app-card-subtle)] border border-[var(--app-border-subtle)]">
                    <div className="text-[var(--app-muted)]">Planned SIPs</div>
                    <div className="text-base font-extrabold font-mono text-emerald-500 mt-0.5">
                      {formatINRClean(effectiveData.sipPlan.totalPlanned)}
                    </div>
                  </div>
                  <div className="p-3 rounded-xl bg-[var(--app-card-subtle)] border border-[var(--app-border-subtle)]">
                    <div className="text-[var(--app-muted)]">
                      {effectiveData.sipPlan.isOverBudget ? "Over Budget" : "Unallocated"}
                    </div>
                    <div
                      className={`text-base font-extrabold font-mono mt-0.5 ${
                        effectiveData.sipPlan.isOverBudget ? "text-rose-500" : "text-sky-500"
                      }`}
                    >
                      {formatINRClean(Math.abs(effectiveData.sipPlan.remainingBudget))}
                    </div>
                  </div>
                </div>

                {effectiveData.sipPlan.monthlyBudget > 0 && (
                  <div className="space-y-1">
                    <div className="flex justify-between text-[11px] font-mono text-[var(--app-muted)]">
                      <span>Budget Utilization</span>
                      <span>{effectiveData.sipPlan.utilizationPct.toFixed(0)}%</span>
                    </div>
                    <div className="w-full h-2 rounded-full bg-[var(--app-track-bg)] overflow-hidden">
                      <div
                        className={`h-full rounded-full transition-all duration-300 ${
                          effectiveData.sipPlan.isOverBudget ? "bg-rose-500" : "bg-emerald-500"
                        }`}
                        style={{
                          width: `${Math.min(100, effectiveData.sipPlan.utilizationPct)}%`,
                        }}
                      />
                    </div>
                  </div>
                )}
              </div>

              {/* SIP Instruments List */}
              <div
                className="rounded-2xl p-5 sm:p-6 border border-[var(--app-border)] space-y-4"
                style={{ backgroundColor: "var(--app-card)" }}
              >
                <h3 className="text-sm font-bold text-[var(--app-fg)]">
                  SIP Instruments ({effectiveData.sipPlan.itemsWithShare.length})
                </h3>

                {effectiveData.sipPlan.itemsWithShare.length === 0 ? (
                  <EmptyState
                    compact
                    icon={<Repeat size={22} />}
                    title="No SIP instruments planned yet"
                    description="Add instruments from your holdings or enter a custom SIP name on the right."
                  />
                ) : (
                  <div className="space-y-2.5">
                    {effectiveData.sipPlan.itemsWithShare.map((item) => (
                      <div
                        key={item.id}
                        className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] space-y-2"
                      >
                        <div className="flex items-center justify-between gap-3">
                          <div className="min-w-0">
                            <div className="text-xs font-bold text-[var(--app-fg)] truncate">
                              {item.name}
                            </div>
                            <div className="text-[11px] text-[var(--app-muted)] flex items-center gap-2 mt-0.5">
                              <span>{item.category}</span>
                              <span>•</span>
                              <span className="font-mono">
                                {item.shareOfPlannedPct.toFixed(1)}% of SIPs
                              </span>
                              {item.shareOfBudgetPct !== null && (
                                <>
                                  <span>•</span>
                                  <span className="font-mono">
                                    {item.shareOfBudgetPct.toFixed(1)}% of budget
                                  </span>
                                </>
                              )}
                            </div>
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            <span className="font-mono font-bold text-xs">
                              {formatINRClean(item.monthlyAmount)}/mo
                            </span>
                            <button
                              type="button"
                              onClick={() => void handleRemoveSipItem(item.id)}
                              className="p-1.5 rounded-lg text-[var(--app-muted)] hover:text-rose-500 hover:bg-rose-500/10 cursor-pointer"
                              aria-label={`Remove ${item.name}`}
                            >
                              <Trash2 size={14} />
                            </button>
                          </div>
                        </div>
                        <div className="w-full h-1.5 rounded-full bg-[var(--app-track-bg)] overflow-hidden">
                          <div
                            className="h-full rounded-full"
                            style={{
                              width: `${Math.min(100, item.shareOfPlannedPct)}%`,
                              backgroundColor: ALLOCATION_CATEGORY_COLORS[item.category],
                            }}
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* Add Instrument Form */}
            <div className="lg:col-span-5">
              <form
                onSubmit={handleAddSipItem}
                className="rounded-2xl p-5 sm:p-6 border border-[var(--app-border)] space-y-4"
                style={{ backgroundColor: "var(--app-card)" }}
              >
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-bold text-[var(--app-fg)]">Add Instrument</h3>
                  <Badge size="xs" variant="neutral">
                    INR
                  </Badge>
                </div>

                <SegmentedControl
                  value={sipMode}
                  onChange={setSipMode}
                  size="sm"
                  options={[
                    { value: "asset", label: "From Assets" },
                    { value: "custom", label: "Custom Name" },
                  ]}
                />

                {sipMode === "asset" ? (
                  <Select
                    label="Select Portfolio Holding"
                    value={sipAssetId}
                    onChange={(e) => setSipAssetId(e.target.value)}
                    options={[
                      { value: "", label: "Pick an asset..." },
                      ...effectiveData.holdings.map((h) => ({
                        value: h.id,
                        label: `${h.name} (${h.category})`,
                      })),
                    ]}
                  />
                ) : (
                  <>
                    <Input
                      label="Custom Instrument Name"
                      placeholder="e.g. Goldbees, Axis Small Cap..."
                      value={sipCustomName}
                      onChange={(e) => setSipCustomName(e.target.value)}
                    />
                    <Select
                      label="Target Asset Class"
                      value={sipCategory}
                      onChange={(e) => setSipCategory(e.target.value as AllocationCategory)}
                      options={ALLOCATION_CATEGORIES.map((c) => ({ value: c, label: c }))}
                    />
                  </>
                )}

                <Input
                  label="Monthly Amount (₹)"
                  type="number"
                  min={100}
                  step={100}
                  placeholder="10000"
                  value={sipAmount}
                  onChange={(e) => setSipAmount(e.target.value)}
                />

                <Button
                  type="submit"
                  variant="primary"
                  className="w-full"
                  icon={<Plus size={14} />}
                  loading={saving}
                >
                  Add to SIP Plan
                </Button>
              </form>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
