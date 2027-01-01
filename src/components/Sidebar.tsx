"use client";

import React, { useState, useEffect } from "react";
import {
  LayoutDashboard,
  Landmark,
  CandlestickChart,
  TrendingUp,
  TrendingDown,
  Target,
  BookOpen,
  Users,
  Settings,
  Zap,
  Coins,
  Gem,
  ShieldCheck,
  Bitcoin,
  ChevronLeft,
  LogOut,
  X,
  Trophy,
  ReceiptIndianRupee,
  Scissors,
  Percent,
  ArrowLeftRight,
  BarChart3,
  PieChart,
  Camera,
  Building2,
  Calculator,
  ShieldAlert,
} from "lucide-react";
import Logo from "@/components/Logo";
import { useAuth } from "@/context/AuthContext";
import { useToast } from "@/context/ToastContext";

interface SidebarProps {
  activeTab: string;
  setActiveTab: (tab: string) => void;
  collapsed: boolean;
  setCollapsed: (collapsed: boolean) => void;
  sidebarReady?: boolean;
}

export interface NavItemDef {
  id: string;
  label: string;
  icon: React.ComponentType<{ size?: number; className?: string }>;
  group: "finance" | "tax" | "system";
  section?: string;
}

export const NAV_ITEMS: NavItemDef[] = [
  // Overview
  { id: "dashboard", label: "Dashboard", icon: LayoutDashboard, group: "finance", section: "Overview" },
  { id: "accounts", label: "Accounts", icon: Landmark, group: "finance", section: "Overview" },

  // Cash Flow
  { id: "income", label: "Income", icon: TrendingUp, group: "finance", section: "Cash Flow" },
  { id: "expenses", label: "Expenses", icon: TrendingDown, group: "finance", section: "Cash Flow" },
  { id: "budgets", label: "Budgets", icon: Target, group: "finance", section: "Cash Flow" },
  { id: "money-insights", label: "Money Insights", icon: BarChart3, group: "finance", section: "Cash Flow" },
  { id: "ledger", label: "Ledger", icon: BookOpen, group: "finance", section: "Cash Flow" },

  // Investments
  { id: "allocation", label: "Allocation", icon: PieChart, group: "finance", section: "Investments" },
  { id: "stocks", label: "Stocks", icon: CandlestickChart, group: "finance", section: "Investments" },
  { id: "mutual-funds", label: "Mutual Funds", icon: Coins, group: "finance", section: "Investments" },
  { id: "bonds", label: "Bonds", icon: ShieldCheck, group: "finance", section: "Investments" },
  { id: "gold-silver", label: "Gold & Silver", icon: Gem, group: "finance", section: "Investments" },
  { id: "wealth-vault", label: "Real Estate & EPF", icon: Building2, group: "finance", section: "Investments" },
  { id: "snapshots", label: "Snapshots", icon: Camera, group: "finance", section: "Investments" },
  { id: "crypto", label: "Crypto", icon: Bitcoin, group: "finance", section: "Investments" },
  { id: "fno", label: "Futures & Options", icon: Zap, group: "finance", section: "Investments" },
  { id: "forex", label: "Forex", icon: ArrowLeftRight, group: "finance", section: "Investments" },

  // Planning
  { id: "goals", label: "Goals", icon: Trophy, group: "finance", section: "Planning" },
  { id: "loans", label: "Loans", icon: Percent, group: "finance", section: "Planning" },
  { id: "essentials", label: "Essentials", icon: ShieldAlert, group: "finance", section: "Planning" },
  { id: "calculators", label: "Calculators", icon: Calculator, group: "finance", section: "Planning" },
  { id: "family", label: "Family", icon: Users, group: "finance", section: "Planning" },

  // Tax & Harvesting
  { id: "tax", label: "Tax Overview", icon: ReceiptIndianRupee, group: "tax", section: "Tax & Harvesting" },
  { id: "tax-harvesting", label: "Tax Harvesting", icon: Scissors, group: "tax", section: "Tax & Harvesting" },

  // Workspace
  { id: "settings", label: "Settings", icon: Settings, group: "system", section: "Workspace" },
];

export default function Sidebar({
  activeTab,
  setActiveTab,
  collapsed,
  setCollapsed,
  sidebarReady = false,
}: SidebarProps) {
  const { signOut } = useAuth();
  const { showToast } = useToast();

  const [hoveredItemId, setHoveredItemId] = useState<string | null>(null);

  useEffect(() => {
    if (collapsed || typeof window === "undefined") return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && window.innerWidth < 768) {
        setCollapsed(true);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [collapsed, setCollapsed]);

  const handleTabSelect = (tabId: string) => {
    setActiveTab(tabId);
    if (typeof window !== "undefined" && window.innerWidth < 768) {
      setCollapsed(true);
    }
  };

  const overviewItems = NAV_ITEMS.filter((item) => ["dashboard", "accounts"].includes(item.id));
  const cashFlowItems = NAV_ITEMS.filter((item) =>
    ["income", "expenses", "budgets", "money-insights", "ledger"].includes(item.id)
  );
  const investmentItems = NAV_ITEMS.filter((item) =>
    [
      "allocation",
      "stocks",
      "mutual-funds",
      "bonds",
      "gold-silver",
      "wealth-vault",
      "snapshots",
      "crypto",
      "fno",
      "forex",
    ].includes(item.id)
  );
  const planningItems = NAV_ITEMS.filter((item) =>
    ["goals", "loans", "essentials", "calculators", "family"].includes(item.id)
  );
  const taxItems = NAV_ITEMS.filter((item) => item.group === "tax");
  const systemItems = NAV_ITEMS.filter((item) => item.group === "system");

  const renderNavButton = (item: NavItemDef) => {
    const Icon = item.icon;
    const isSelected = activeTab === item.id;

    return (
      <div key={item.id} className="relative">
        <button
          type="button"
          onClick={() => handleTabSelect(item.id)}
          onMouseEnter={() => setHoveredItemId(item.id)}
          onMouseLeave={() => setHoveredItemId(null)}
          className={`group relative flex items-center w-full rounded-xl transition-all duration-150 cursor-pointer fintech-focus ${
            collapsed ? "justify-center px-2 py-2" : "px-2.5 py-1.5 gap-2.5"
          } ${
            isSelected
              ? "bg-[var(--app-card-elevated)] text-[var(--app-fg)] font-semibold border border-[var(--app-border)] shadow-xs"
              : "text-[var(--app-muted)] hover:text-[var(--app-fg)] hover:bg-[var(--app-card-hover)] border border-transparent"
          }`}
          aria-current={isSelected ? "page" : undefined}
          aria-label={collapsed ? item.label : undefined}
        >
          {/* Active Accent Bar on Left */}
          {isSelected && !collapsed && (
            <span className="absolute left-0 top-1.5 bottom-1.5 w-1 rounded-r-full bg-[var(--app-accent)]" />
          )}

          <Icon
            size={17}
            className={`flex-shrink-0 transition-transform duration-150 ${
              isSelected
                ? "text-[var(--app-accent)] scale-105"
                : "opacity-75 group-hover:opacity-100 group-hover:scale-105"
            }`}
          />

          {!collapsed && (
            <>
              <span className="truncate tracking-tight text-xs sm:text-[13px] flex-1 text-left">
                {item.label}
              </span>
              {isSelected && (
                <span className="w-1.5 h-1.5 rounded-full bg-[var(--app-accent)] flex-shrink-0" />
              )}
            </>
          )}
        </button>

        {/* Instant Sleek Floating Tooltip when Collapsed */}
        {collapsed && hoveredItemId === item.id && (
          <div className="absolute left-full top-1/2 -translate-y-1/2 ml-2.5 z-50 px-2.5 py-1.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-card-elevated)] text-[var(--app-fg)] text-xs font-semibold shadow-xl whitespace-nowrap animate-in fade-in zoom-in-95 pointer-events-none">
            {item.label}
          </div>
        )}
      </div>
    );
  };

  return (
    <>
      {/* Mobile Backdrop Overlay */}
      {!collapsed && (
        <div
          className="fixed inset-0 bg-black/70 backdrop-blur-xs z-40 md:hidden animate-in fade-in duration-200"
          onClick={() => setCollapsed(true)}
          aria-hidden="true"
        />
      )}

      <aside
        data-sidebar-ready={sidebarReady ? "true" : "false"}
        className={`app-sidebar fixed md:relative inset-y-0 left-0 z-50 flex flex-col h-dvh select-none border-r ${
          sidebarReady ? "transition-[transform,width] duration-300 ease-in-out" : ""
        } ${
          collapsed
            ? "-translate-x-full invisible md:visible md:translate-x-0 md:w-16"
            : "translate-x-0 visible w-56 md:w-48 shadow-2xl md:shadow-none"
        }`}
        style={{
          backgroundColor: "var(--app-bg)",
          borderColor: "var(--app-border)",
          color: "var(--app-fg)",
        }}
      >
        {/* Brand Header */}
        <div
          className="flex items-center h-14 sm:h-16 px-3 border-b flex-shrink-0 border-[var(--app-border)]"
        >
          {collapsed ? (
            <div className="w-full flex items-center justify-center">
              <button
                type="button"
                onClick={() => setCollapsed(false)}
                className="cursor-pointer transition-transform hover:scale-105 active:scale-95 fintech-focus rounded-xl p-1"
                aria-label="Expand sidebar"
                title="Expand sidebar"
              >
                <Logo size={32} showText={false} />
              </button>
            </div>
          ) : (
            <div className="w-full flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => handleTabSelect("dashboard")}
                className="flex items-center rounded-xl cursor-pointer transition-transform hover:scale-[1.02] active:scale-95 fintech-focus"
                aria-label="Go to Dashboard"
                title="Go to Dashboard"
              >
                <Logo size={32} showText={true} />
              </button>
              <button
                type="button"
                onClick={() => setCollapsed(true)}
                className="flex items-center justify-center w-10 h-10 md:w-8 md:h-8 rounded-xl border border-[var(--app-border-subtle)] hover:border-[var(--app-border)] bg-[var(--app-card)] hover:bg-[var(--app-card-hover)] text-[var(--app-fg)] transition-all cursor-pointer opacity-80 hover:opacity-100 active:scale-95 fintech-focus"
                aria-label="Collapse sidebar"
                title="Collapse sidebar"
              >
                <X aria-hidden="true" size={15} className="md:hidden" />
                <ChevronLeft aria-hidden="true" size={15} className="hidden md:block" />
              </button>
            </div>
          )}
        </div>

        {/* Navigation Sections */}
        <nav
          aria-label="Financial Suite Navigation"
          className="flex-1 px-2 py-2.5 space-y-3 overflow-y-auto"
        >
          {/* Section 1: OVERVIEW */}
          <div>
            {!collapsed && (
              <div className="px-2.5 pb-1 pt-0.5 text-[10px] font-mono uppercase tracking-wider text-[var(--app-muted)] font-bold opacity-75">
                Overview
              </div>
            )}
            <div className="space-y-0.5">
              {overviewItems.map(renderNavButton)}
            </div>
          </div>

          {/* Section 2: CASH FLOW */}
          <div>
            {!collapsed ? (
              <div className="px-2.5 pb-1 pt-1 text-[10px] font-mono uppercase tracking-wider text-[var(--app-muted)] font-bold opacity-75">
                Cash Flow
              </div>
            ) : (
              <div className="my-1.5 mx-2 border-t border-[var(--app-border-subtle)] opacity-40" />
            )}
            <div className="space-y-0.5">
              {cashFlowItems.map(renderNavButton)}
            </div>
          </div>

          {/* Section 3: INVESTMENTS */}
          <div>
            {!collapsed ? (
              <div className="px-2.5 pb-1 pt-1 text-[10px] font-mono uppercase tracking-wider text-[var(--app-muted)] font-bold opacity-75">
                Investments
              </div>
            ) : (
              <div className="my-1.5 mx-2 border-t border-[var(--app-border-subtle)] opacity-40" />
            )}
            <div className="space-y-0.5">
              {investmentItems.map(renderNavButton)}
            </div>
          </div>

          {/* Section 4: PLANNING */}
          <div>
            {!collapsed ? (
              <div className="px-2.5 pb-1 pt-1 text-[10px] font-mono uppercase tracking-wider text-[var(--app-muted)] font-bold opacity-75">
                Planning
              </div>
            ) : (
              <div className="my-1.5 mx-2 border-t border-[var(--app-border-subtle)] opacity-40" />
            )}
            <div className="space-y-0.5">
              {planningItems.map(renderNavButton)}
            </div>
          </div>

          {/* Section 5: TAX & HARVESTING */}
          <div>
            {!collapsed ? (
              <div className="px-2.5 pb-1 pt-1 text-[10px] font-mono uppercase tracking-wider text-[var(--app-muted)] font-bold opacity-75">
                Tax & Harvesting
              </div>
            ) : (
              <div className="my-1.5 mx-2 border-t border-[var(--app-border-subtle)] opacity-40" />
            )}
            <div className="space-y-0.5">
              {taxItems.map(renderNavButton)}
            </div>
          </div>

          {/* Section 6: WORKSPACE */}
          <div>
            {!collapsed ? (
              <div className="px-2.5 pb-1 pt-1 text-[10px] font-mono uppercase tracking-wider text-[var(--app-muted)] font-bold opacity-75">
                Workspace
              </div>
            ) : (
              <div className="my-1.5 mx-2 border-t border-[var(--app-border-subtle)] opacity-40" />
            )}
            <div className="space-y-0.5">
              {systemItems.map(renderNavButton)}
            </div>
          </div>
        </nav>

        {/* Footer / Session Control */}
        <div
          className={`p-2 border-t border-[var(--app-border)] flex-shrink-0 space-y-1.5 ${
            collapsed ? "flex flex-col items-center" : ""
          }`}
        >
          {/* Sign Out Button */}
          <div className="relative w-full">
            <button
              type="button"
              onClick={async () => {
                if (typeof window !== "undefined" && window.innerWidth < 768) {
                  setCollapsed(true);
                }
                showToast("Signing Out", "Ending session and securing financial data...", "info");
                await signOut();
              }}
              onMouseEnter={() => setHoveredItemId("signout")}
              onMouseLeave={() => setHoveredItemId(null)}
              className={`group flex items-center w-full rounded-xl px-2.5 py-1.5 text-xs font-semibold transition-all duration-150 cursor-pointer border border-transparent text-rose-400 hover:bg-rose-500/10 hover:border-rose-500/30 fintech-focus ${
                collapsed ? "justify-center px-2 py-2" : "gap-2"
              }`}
              aria-label="Sign out of arthaX"
            >
              <LogOut size={15} className="flex-shrink-0 transition-transform duration-150 group-hover:-translate-x-0.5" />
              {!collapsed && <span className="truncate text-xs">Sign Out</span>}
            </button>

            {collapsed && hoveredItemId === "signout" && (
              <div className="absolute left-full top-1/2 -translate-y-1/2 ml-2.5 z-50 px-2.5 py-1.5 rounded-lg border border-rose-500/30 bg-[var(--app-card-elevated)] text-rose-400 text-xs font-semibold shadow-xl whitespace-nowrap animate-in fade-in zoom-in-95 pointer-events-none">
                Sign Out
              </div>
            )}
          </div>
        </div>
      </aside>
    </>
  );
}
