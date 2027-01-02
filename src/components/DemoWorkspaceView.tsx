"use client";

import React, { useState, useMemo } from "react";
import Link from "next/link";
import {
  LayoutDashboard,
  BarChart3,
  Plus,
  RotateCcw,
  Sun,
  Moon,
  Eye,
  EyeOff,
  ArrowRight,
  Download,
  TrendingUp,
  ChevronDown,
  ChevronRight,
  Sparkles,
} from "lucide-react";
import Logo from "@/components/Logo";
import { useTheme } from "@/context/ThemeContext";
import { useToast } from "@/context/ToastContext";
import { formatINRClean, sumMoney, subMoney, addMoney } from "@/utils/money";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import InteractiveLineChart, { type LinePoint } from "@/components/charts/InteractiveLineChart";
import MoneyInsightsSection from "@/components/MoneyInsightsSection";
import {
  formatCompactInr,
  type NormalizedHolding,
} from "@/utils/allocationEngine";
import {
  DEMO_LIQUID_CASH,
  INITIAL_DEMO_GOALS,
  INITIAL_DEMO_HOLDINGS,
  INITIAL_DEMO_LIABILITIES,
  INITIAL_DEMO_SNAPSHOTS,
  ZERODHA_IMPORT_HOLDINGS,
  buildDemoCashflowData,
  mapTypeToAllocationCategory,
} from "@/utils/demoData";

type DemoTab = "dashboard" | "insights";
type AddAssetType = "Mutual Fund" | "Stock" | "Gold" | "Fixed Deposit" | "Real Estate";

export default function DemoWorkspaceView() {
  const { theme, setTheme } = useTheme();
  const { showToast } = useToast();

  const [activeTab, setActiveTab] = useState<DemoTab>("dashboard");
  const [hideTotals, setHideTotals] = useState(false);
  const [renderNowMs] = useState<number>(() => Date.now());

  // Interactive demo state
  const [holdings, setHoldings] = useState<NormalizedHolding[]>(INITIAL_DEMO_HOLDINGS);
  const [zerodhaImported, setZerodhaImported] = useState(false);

  // Add Asset bar
  const [addOpen, setAddOpen] = useState(false);
  const [newAssetName, setNewAssetName] = useState("");
  const [newAssetValue, setNewAssetValue] = useState("");
  const [newAssetType, setNewAssetType] = useState<AddAssetType>("Mutual Fund");

  // Dashboard interactive filters & collapsible cards
  const [holdingsFilter, setHoldingsFilter] = useState<string>("All");
  const [showAllHoldings, setShowAllHoldings] = useState(false);
  const [wealthOpen, setWealthOpen] = useState(true);
  const [invOpen, setInvOpen] = useState(true);
  const [goalsOpen, setGoalsOpen] = useState(true);

  const cashflow = useMemo(() => buildDemoCashflowData(), []);

  const totals = useMemo(() => {
    const investmentsTotal = sumMoney(holdings.map((h) => h.currentValue));
    const investedCostTotal = sumMoney(holdings.map((h) => h.investedValue));
    const totalAssets = addMoney(investmentsTotal, DEMO_LIQUID_CASH);
    const totalLiabilities = sumMoney(INITIAL_DEMO_LIABILITIES.map((l) => l.amount));
    const netWorth = subMoney(totalAssets, totalLiabilities);
    const gain = subMoney(investmentsTotal, investedCostTotal);
    const gainPct = investedCostTotal > 0 ? (gain / investedCostTotal) * 100 : 0;

    const byClass: Record<string, number> = {
      "Real Estate": 0,
      Equity: 0,
      Debt: 0,
      Commodities: 0,
      "Cash & Savings": DEMO_LIQUID_CASH,
    };
    for (const h of holdings) {
      byClass[h.category] = addMoney(byClass[h.category] || 0, h.currentValue);
    }

    return {
      investmentsTotal,
      investedCostTotal,
      totalAssets,
      totalLiabilities,
      netWorth,
      gain,
      gainPct,
      byClass,
    };
  }, [holdings]);

  const mask = (formatted: string) => (hideTotals ? "••••••" : formatted);

  const handleImportZerodha = () => {
    if (zerodhaImported) {
      showToast("Already Imported", "6 Zerodha equity holdings are already in the demo portfolio.", "info");
      return;
    }
    setHoldings((prev) => [...prev, ...ZERODHA_IMPORT_HOLDINGS]);
    setZerodhaImported(true);
    showToast("Zerodha Synced", "Imported 6 equity holdings into live demo state.", "success");
  };

  const handleAddAsset = (e: React.FormEvent) => {
    e.preventDefault();
    const val = Number(newAssetValue);
    const name = newAssetName.trim();
    if (!name || !Number.isFinite(val) || val <= 0) {
      showToast("Invalid Asset", "Enter a name and positive INR value.", "warning");
      return;
    }
    const mapped = mapTypeToAllocationCategory(newAssetType);
    const item: NormalizedHolding = {
      id: `demo-custom-${Date.now()}`,
      name,
      category: mapped.category,
      subType: mapped.subType,
      currentValue: val,
      investedValue: val,
      region: "India",
      currency: "INR",
      isEquityLike: mapped.isEquityLike,
      sourceTab:
        newAssetType === "Stock"
          ? "stocks"
          : newAssetType === "Mutual Fund"
          ? "mutual-funds"
          : newAssetType === "Gold"
          ? "gold-silver"
          : newAssetType === "Fixed Deposit"
          ? "bonds"
          : "wealth-vault",
    };
    setHoldings((prev) => [item, ...prev]);
    setNewAssetName("");
    setNewAssetValue("");
    setAddOpen(false);
    showToast("Asset Added", `Added ${name} (₹${formatCompactInr(val)}) to demo portfolio.`, "success");
  };

  const handleReset = () => {
    setHoldings(INITIAL_DEMO_HOLDINGS);
    setZerodhaImported(false);
    setAddOpen(false);
    showToast("Demo Reset", "Restored initial 10 holdings and sample data.", "info");
  };

  const prevSnapNetWorth = INITIAL_DEMO_SNAPSHOTS.length >= 2 ? INITIAL_DEMO_SNAPSHOTS[INITIAL_DEMO_SNAPSHOTS.length - 2].net_worth : totals.netWorth;
  const deltaVsLastSnap = subMoney(totals.netWorth, prevSnapNetWorth);
  const deltaPct = prevSnapNetWorth > 0 ? (deltaVsLastSnap / prevSnapNetWorth) * 100 : 0;

  const filteredHoldings = useMemo(
    () => holdings.filter((h) => holdingsFilter === "All" || h.category === holdingsFilter),
    [holdings, holdingsFilter]
  );
  const visibleHoldings = showAllHoldings ? filteredHoldings : filteredHoldings.slice(0, 6);

  const liveSnapshots = useMemo(
    () =>
      INITIAL_DEMO_SNAPSHOTS.map((s, idx, arr) =>
        idx === arr.length - 1 ? { ...s, net_worth: totals.netWorth } : s
      ),
    [totals.netWorth]
  );

  return (
    <div
      className="min-h-dvh flex flex-col"
      style={{ backgroundColor: "var(--app-bg)", color: "var(--app-fg)" }}
    >
      {/* Top Demo Chrome */}
      <header className="sticky top-0 z-40 border-b border-[var(--app-border)] bg-[var(--app-bg)]/95 backdrop-blur-md px-4 sm:px-6 py-3">
        <div className="max-w-7xl mx-auto flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <Link href="/" className="flex items-center gap-2">
              <Logo size={30} showText={true} />
            </Link>
            <Badge size="xs" variant="success" dot>
              Live demo
            </Badge>
          </div>

          <nav className="flex items-center gap-1.5 flex-wrap">
            {(
              [
                { id: "dashboard", label: "Dashboard", icon: LayoutDashboard },
                { id: "insights", label: "Insights", icon: BarChart3 },
              ] as const
            ).map((item) => {
              const Icon = item.icon;
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  className={`px-3 py-1.5 rounded-xl text-xs font-semibold flex items-center gap-1.5 transition-all cursor-pointer ${
                    active
                      ? "bg-[var(--app-accent)] text-[var(--app-accent-fg)]"
                      : "text-[var(--app-muted)] hover:text-[var(--app-fg)] hover:bg-[var(--app-card-hover)]"
                  }`}
                >
                  <Icon size={13} />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>

          <div className="flex items-center gap-2">
            <Button
              size="xs"
              variant="outline"
              icon={hideTotals ? <Eye size={13} /> : <EyeOff size={13} />}
              onClick={() => setHideTotals((v) => !v)}
            >
              {hideTotals ? "Show totals" : "Hide totals"}
            </Button>
            <button
              type="button"
              onClick={() => void setTheme(theme === "dark" ? "light" : "dark")}
              aria-label="Toggle dark mode"
              className="p-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-card)] hover:bg-[var(--app-card-hover)] cursor-pointer"
            >
              {theme === "dark" ? <Sun size={14} /> : <Moon size={14} />}
            </button>
            <Link
              href="/login"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-emerald-500 hover:bg-emerald-600 text-slate-950 font-bold text-xs transition-colors"
            >
              <span>Start free</span>
              <ArrowRight size={13} />
            </Link>
          </div>
        </div>
      </header>

      {/* Live Demo Action Bar */}
      <div className="border-b border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] px-4 sm:px-6 py-2.5">
        <div className="max-w-7xl mx-auto flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="xs"
              variant={zerodhaImported ? "subtle" : "secondary"}
              icon={<Download size={13} />}
              onClick={handleImportZerodha}
            >
              {zerodhaImported ? "Zerodha Imported (+6)" : "Import from Zerodha"}
            </Button>
            <Button
              size="xs"
              variant="primary"
              icon={<Plus size={13} />}
              onClick={() => setAddOpen((o) => !o)}
            >
              Add asset
            </Button>
            <Button size="xs" variant="ghost" icon={<RotateCcw size={13} />} onClick={handleReset}>
              Reset
            </Button>
          </div>

          <div className="text-xs font-mono text-[var(--app-muted)]">
            {holdings.length} holdings · sample data
          </div>
        </div>

        {addOpen && (
          <form
            onSubmit={handleAddAsset}
            className="max-w-7xl mx-auto mt-3 pt-3 border-t border-[var(--app-border-subtle)] flex flex-col sm:flex-row sm:flex-wrap items-stretch sm:items-center gap-2.5"
          >
            <input
              type="text"
              placeholder="Asset name (e.g. Nifty 50 Index)"
              value={newAssetName}
              onChange={(e) => setNewAssetName(e.target.value)}
              className="h-9 px-3 py-1.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-card)] text-xs flex-1 min-w-[220px]"
            />
            <div className="flex flex-wrap items-center gap-2.5">
              <input
                type="number"
                min={1}
                placeholder="Value (₹)"
                value={newAssetValue}
                onChange={(e) => setNewAssetValue(e.target.value)}
                className="h-9 px-3 py-1.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-card)] text-xs font-mono w-36"
              />
              <select
                value={newAssetType}
                onChange={(e) => setNewAssetType(e.target.value as AddAssetType)}
                className="h-9 px-3 py-1.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-card)] text-xs"
              >
                <option value="Mutual Fund">Mutual Fund</option>
                <option value="Stock">Stock</option>
                <option value="Gold">Gold</option>
                <option value="Fixed Deposit">Fixed Deposit</option>
                <option value="Real Estate">Real Estate</option>
              </select>
              <Button type="submit" size="sm" variant="primary" className="h-9">
                Add
              </Button>
            </div>
          </form>
        )}
      </div>

      {/* Active Demo View */}
      <main className="flex-1">
        {activeTab === "insights" ? (
          <MoneyInsightsSection
            hideTotals={hideTotals}
            demoProps={{
              expenses: cashflow.expenses,
              incomes: cashflow.incomes,
              investments: cashflow.investments,
            }}
          />
        ) : (
          /* Demo Dashboard */
          <div className="max-w-7xl mx-auto p-4 sm:p-6 md:p-8 space-y-6">
            {/* Net Worth Hero + Sparkline */}
            <div
              className="rounded-3xl p-6 border border-[var(--app-border)] grid grid-cols-1 lg:grid-cols-12 gap-6 items-center"
              style={{ backgroundColor: "var(--app-card)" }}
            >
              <div className="lg:col-span-5 space-y-2">
                <div className="text-xs font-mono uppercase tracking-wider text-[var(--app-muted)]">
                  NET WORTH · ₹ INR
                </div>
                <div className="text-4xl sm:text-5xl font-extrabold font-mono tabular-nums">
                  {mask(`₹${formatCompactInr(totals.netWorth)}`)}
                </div>
                <div className="text-xs font-mono text-emerald-500 font-semibold">
                  {deltaVsLastSnap >= 0 ? "+" : ""}
                  {mask(`₹${formatCompactInr(deltaVsLastSnap)}`)} ({deltaPct.toFixed(1)}%) vs last checkpoint
                </div>
              </div>
              <div className="lg:col-span-7">
                <InteractiveLineChart
                  data={liveSnapshots.map(
                    (s): LinePoint => ({
                      key: s.id,
                      label: s.snapshot_date.slice(5),
                      fullLabel: s.snapshot_date,
                      value: s.net_worth,
                    })
                  )}
                  type="networth"
                  color="#10b981"
                  gradientId="demo-nw-spark"
                  title="Net Worth Over Time"
                  subtitle="Sample timeline"
                  hideValues={hideTotals}
                  formatter={(v) => mask(formatINRClean(v))}
                />
              </div>
            </div>

            {/* This Month + Recent Activity */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              <div
                className="rounded-2xl p-5 border border-[var(--app-border)] space-y-4"
                style={{ backgroundColor: "var(--app-card)" }}
              >
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-bold">This Month Summary</h2>
                  <button
                    type="button"
                    onClick={() => setActiveTab("insights")}
                    className="text-xs font-semibold text-[var(--app-accent)] hover:underline cursor-pointer"
                  >
                    Money Insights →
                  </button>
                </div>
                <div className="grid grid-cols-3 gap-3 text-xs">
                  <div className="p-3 rounded-xl bg-[var(--app-card-subtle)]">
                    <div className="text-[var(--app-muted)]">In</div>
                    <div className="text-base font-extrabold font-mono text-emerald-500 mt-0.5">
                      {mask("₹1.71L")}
                    </div>
                  </div>
                  <div className="p-3 rounded-xl bg-[var(--app-card-subtle)]">
                    <div className="text-[var(--app-muted)]">Out (+{mask("₹45K")} inv)</div>
                    <div className="text-base font-extrabold font-mono text-rose-500 mt-0.5">
                      {mask("₹43.8K")}
                    </div>
                  </div>
                  <div className="p-3 rounded-xl bg-[var(--app-card-subtle)]">
                    <div className="text-[var(--app-muted)]">Saved</div>
                    <div className="text-base font-extrabold font-mono text-sky-500 mt-0.5">
                      {mask("₹1.27L")}
                    </div>
                  </div>
                </div>
              </div>

              <div
                className="rounded-2xl p-5 border border-[var(--app-border)] space-y-3"
                style={{ backgroundColor: "var(--app-card)" }}
              >
                <h2 className="text-sm font-bold">Recent Activity</h2>
                <div className="divide-y divide-[var(--app-border-subtle)] text-xs">
                  {cashflow.expenses.slice(0, 3).map((e) => (
                    <div key={e.id} className="py-2.5 flex items-center justify-between">
                      <div>
                        <div className="font-semibold">{e.title}</div>
                        <div className="text-[11px] text-[var(--app-muted)]">
                          {e.category} · {e.date}
                        </div>
                      </div>
                      <span className="font-mono font-bold text-rose-500">
                        -{mask(formatINRClean(e.amount))}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            {/* Collapsible Wealth Card */}
            <div
              className="rounded-2xl border border-[var(--app-border)] overflow-hidden"
              style={{ backgroundColor: "var(--app-card)" }}
            >
              <button
                type="button"
                onClick={() => setWealthOpen((o) => !o)}
                className="w-full p-5 flex flex-wrap items-center justify-between gap-2 text-left cursor-pointer hover:bg-[var(--app-card-hover)]"
              >
                <div className="flex items-center gap-2 text-sm font-bold shrink-0">
                  {wealthOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                  <span>Wealth Breakdown</span>
                </div>
                <span className="text-xs font-mono text-[var(--app-muted)] whitespace-nowrap">
                  Assets {mask(`₹${formatCompactInr(totals.totalAssets)}`)} · Liabilities{" "}
                  {mask(`₹${formatCompactInr(totals.totalLiabilities)}`)}
                </span>
              </button>
              {wealthOpen && (
                <div className="px-5 pb-5 pt-2 border-t border-[var(--app-border-subtle)] grid grid-cols-1 md:grid-cols-2 gap-6 text-xs">
                  <div className="space-y-2">
                    <div className="font-bold text-emerald-500">
                      Assets ({mask(`₹${formatCompactInr(totals.totalAssets)}`)})
                    </div>
                    {Object.entries(totals.byClass)
                      .filter(([, v]) => v > 0)
                      .map(([k, v]) => (
                        <div key={k} className="flex justify-between py-1 border-b border-[var(--app-border-subtle)]">
                          <span>{k}</span>
                          <span className="font-mono font-semibold">{mask(`₹${formatCompactInr(v)}`)}</span>
                        </div>
                      ))}
                  </div>
                  <div className="space-y-2">
                    <div className="font-bold text-rose-500">
                      Liabilities ({mask(`₹${formatCompactInr(totals.totalLiabilities)}`)})
                    </div>
                    {INITIAL_DEMO_LIABILITIES.map((l) => (
                      <div key={l.id} className="flex justify-between py-1 border-b border-[var(--app-border-subtle)]">
                        <span>{l.name}</span>
                        <span className="font-mono font-semibold text-rose-500">
                          {mask(`₹${formatCompactInr(l.amount)}`)}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Collapsible Investments + Filter Pills */}
            <div
              className="rounded-2xl border border-[var(--app-border)] overflow-hidden"
              style={{ backgroundColor: "var(--app-card)" }}
            >
              <button
                type="button"
                onClick={() => setInvOpen((o) => !o)}
                className="w-full p-5 flex items-center justify-between cursor-pointer hover:bg-[var(--app-card-hover)]"
              >
                <div className="flex items-center gap-2 text-sm font-bold">
                  {invOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                  <TrendingUp size={15} className="text-emerald-500" />
                  <span>Investments &amp; Top Holdings</span>
                </div>
                <Badge size="xs" variant="success">
                  +{mask(`₹${formatCompactInr(totals.gain)}`)} ({totals.gainPct.toFixed(1)}%)
                </Badge>
              </button>
              {invOpen && (
                <div className="px-5 pb-5 pt-2 border-t border-[var(--app-border-subtle)] space-y-4">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {["All", "Real Estate", "Equity", "Debt", "Commodities"].map((cat) => {
                      const count =
                        cat === "All"
                          ? holdings.length
                          : holdings.filter((h) => h.category === cat).length;
                      if (cat !== "All" && count === 0) return null;
                      return (
                        <button
                          key={cat}
                          type="button"
                          onClick={() => {
                            setHoldingsFilter(cat);
                            setShowAllHoldings(false);
                          }}
                          className={`px-3 py-1 rounded-full text-xs font-semibold border cursor-pointer ${
                            holdingsFilter === cat
                              ? "bg-[var(--app-accent)] text-[var(--app-accent-fg)] border-transparent"
                              : "bg-[var(--app-card-subtle)] border-[var(--app-border-subtle)]"
                          }`}
                        >
                          {cat} ({count})
                        </button>
                      );
                    })}
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                    {visibleHoldings.map((h) => (
                      <div
                        key={h.id}
                        className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] flex items-center justify-between gap-2 text-xs"
                      >
                        <div className="min-w-0">
                          <div className="font-bold truncate">{h.name}</div>
                          <div className="text-[11px] text-[var(--app-muted)]">{h.subType}</div>
                        </div>
                        <span className="font-mono font-bold text-emerald-500 shrink-0">
                          {mask(`₹${formatCompactInr(h.currentValue)}`)}
                        </span>
                      </div>
                    ))}
                  </div>
                  {filteredHoldings.length > 6 && (
                    <div className="flex justify-center pt-1">
                      <button
                        type="button"
                        onClick={() => setShowAllHoldings((v) => !v)}
                        className="text-xs font-semibold text-[var(--app-accent)] hover:underline cursor-pointer px-3 py-1"
                      >
                        {showAllHoldings
                          ? "Show top 6"
                          : `View all ${filteredHoldings.length} holdings`}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Collapsible Goals */}
            <div
              className="rounded-2xl border border-[var(--app-border)] overflow-hidden"
              style={{ backgroundColor: "var(--app-card)" }}
            >
              <button
                type="button"
                onClick={() => setGoalsOpen((o) => !o)}
                className="w-full p-5 flex items-center justify-between cursor-pointer hover:bg-[var(--app-card-hover)]"
              >
                <div className="flex items-center gap-2 text-sm font-bold">
                  {goalsOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                  <Sparkles size={15} className="text-amber-400" />
                  <span>Goals ({INITIAL_DEMO_GOALS.length})</span>
                </div>
                <Badge size="xs" variant="warning">
                  {INITIAL_DEMO_GOALS.length} OFF-TRACK
                </Badge>
              </button>
              {goalsOpen && (
                <div className="px-5 pb-5 pt-2 border-t border-[var(--app-border-subtle)] space-y-3">
                  {INITIAL_DEMO_GOALS.map((g) => {
                    const equityTotal = totals.byClass.Equity || 0;
                    const effectiveCurrent =
                      g.id === "goal-retire" ? equityTotal : g.currentAmount;
                    const pct = Math.min(100, Math.round((effectiveCurrent / g.targetAmount) * 100));
                    const months = Math.max(
                      1,
                      Math.round((new Date(g.targetDate).getTime() - renderNowMs) / (30.4375 * 86400000))
                    );
                    const reqSip = Math.round(Math.max(0, g.targetAmount - effectiveCurrent) / months);
                    return (
                      <div key={g.id} className="space-y-1 text-xs">
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1 sm:gap-2">
                          <span className="font-bold">
                            {g.title}{" "}
                            <span className="text-[var(--app-muted)] font-normal">
                              ({mask(`₹${formatCompactInr(g.targetAmount)}`)} by {g.targetDate.slice(0, 4)})
                            </span>
                          </span>
                          <span className="font-mono text-amber-500">
                            {pct}% · invest {mask(`₹${formatCompactInr(reqSip)}`)}/mo
                          </span>
                        </div>
                        <div className="w-full h-1.5 rounded-full bg-[var(--app-track-bg)] overflow-hidden">
                          <div
                            className="h-full rounded-full bg-amber-500"
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
