"use client";

import React, { useState, useEffect, useRef, useCallback, useMemo, useSyncExternalStore } from "react";
import dynamic from "next/dynamic";
import { useAuth } from "@/context/AuthContext";
import { useToast } from "@/context/ToastContext";
import { getFreshAccessToken } from "@/utils/supabase/client";
import { invalidateAllFinancialCache } from "@/utils/cacheClient";
import { runSilentBackgroundAutoSync } from "@/utils/autoSyncClient";
import { SectionErrorBoundary } from "@/components/SectionErrorBoundary";
import { HubSectionShell } from "@/components/HubSectionShell";
import { Skeleton, StatCardSkeleton, CardSkeleton } from "@/components/ui/Skeleton";
import { siteConfig } from "@/config/seo";
import {
  BookOpen,
  TrendingDown,
  TrendingUp,
  BarChart3,
  PieChart,
  Camera,
  CandlestickChart,
  Zap,
  ArrowLeftRight,
  ShieldCheck,
  Gem,
  Building2,
  ShieldAlert,
} from "lucide-react";

const PublicLandingView = dynamic(() => import("@/components/PublicLandingView"));
const Sidebar = dynamic(() => import("@/components/Sidebar"));
const TopNav = dynamic(() => import("@/components/TopNav"));
const MobileBottomNav = dynamic(() => import("@/components/MobileBottomNav"));
const OfflineBanner = dynamic(() => import("@/components/OfflineBanner"));
const AppLockGuard = dynamic(() => import("@/components/AppLockGuard"));
const DashboardSection = dynamic(() => import("@/components/DashboardSection"), {
  loading: () => <TabLoadingFallback />,
});

const TAB_PAGE_META: Record<string, { title: string; description: string }> = {
  dashboard: {
    title: "Dashboard",
    description: "Unified net worth, portfolio allocation, asset breakdown, and recent cashflow overview.",
  },
  accounts: {
    title: "Accounts & Cards",
    description: "Manage bank accounts, wallets, savings balances, and credit cards in one place.",
  },
  stocks: {
    title: "Indian Equities & Stocks",
    description: "Live stock holdings, Zerodha Kite sync, P&L tracking, and capital allocation.",
  },
  "mutual-funds": {
    title: "Mutual Funds",
    description: "Track AMFI mutual fund holdings, XIRR, SIP allocations, and CAS imports.",
  },
  bonds: {
    title: "Bonds & Fixed Deposits",
    description: "Monitor fixed income securities, maturity schedules, coupon yields, and FDs.",
  },
  "gold-silver": {
    title: "Gold & Silver Bullion",
    description: "Track sovereign gold bonds, digital bullion, and physical precious metal holdings.",
  },
  fno: {
    title: "F&O Derivatives",
    description: "Review futures and options positions, margin usage, and realized derivative P&L.",
  },
  forex: {
    title: "Forex & Currency Desk",
    description: "Track live FX rates, spot and currency derivative positions, pip P&L, and multi-currency exposure.",
  },
  crypto: {
    title: "Crypto Portfolio",
    description: "Monitor digital asset holdings, market prices, and spot balances.",
  },
  income: {
    title: "Income Ledger",
    description: "Record salary, dividends, interest receipts, and recurring income streams.",
  },
  expenses: {
    title: "Expenses",
    description: "Track categorized household spending, payment methods, and monthly trends.",
  },
  budgets: {
    title: "Budgets",
    description: "Set category spending limits and monitor budget utilization in real time.",
  },
  "money-insights": {
    title: "Money Insights",
    description: "Multi-period income, expense, investment, recurring vs one-off, and lifetime cashflow analytics.",
  },
  allocation: {
    title: "Allocation & Rebalancing",
    description: "Target asset allocation, drift rebalancing, geographic exposure, and monthly SIP planning.",
  },
  "wealth-vault": {
    title: "Real Estate, Retirement & Insurance",
    description: "Track real estate properties, EPF/PPF/NPS retirement accounts, and insurance policies.",
  },
  snapshots: {
    title: "Net Worth Snapshots",
    description: "Historical net worth checkpoints, line-item diffs, and automated snapshot schedules.",
  },
  ledger: {
    title: "Ledger",
    description: "Inspect double-entry transaction records across every linked account.",
  },
  goals: {
    title: "Financial Goals",
    description: "Plan target corpora, SIP milestones, and timelines for life financial goals.",
  },
  loans: {
    title: "Loans & Liabilities",
    description: "Track loan principals, EMI schedules, amortization, and debt payoff strategies.",
  },
  essentials: {
    title: "Financial Essentials & Protection",
    description: "Check emergency fund runway, health cover adequacy, and term life protection.",
  },
  calculators: {
    title: "Financial Calculators",
    description: "Interactive SIP, Lumpsum, XIRR, CAGR, EMI, Inflation, Retirement, SWP, and FD calculators.",
  },
  family: {
    title: "Family Vault",
    description: "Coordinate shared family wealth, member portfolios, and emergency contacts.",
  },
  tax: {
    title: "Tax Overview",
    description: "Estimate capital gains, tax slabs, deductions, and advance tax obligations.",
  },
  "tax-harvesting": {
    title: "Tax Loss Harvesting",
    description: "Identify tax-harvesting opportunities across equity and mutual fund holdings.",
  },
  settings: {
    title: "Settings",
    description: "Manage workspace preferences, brokerage connections, statements, and security settings.",
  },
  profile: {
    title: "Account Profile",
    description: "Manage your arthaX account identity, profile details, and privacy controls.",
  },
};

const TabLoadingFallback = () => (
  <div
    className="app-section-scroll flex-1 h-full p-4 sm:p-6 md:p-8 overflow-y-auto select-none space-y-6 sm:space-y-8"
    style={{ backgroundColor: "var(--app-bg)", color: "var(--app-fg)" }}
  >
    {/* Header Skeleton */}
    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-5 sm:pb-6 border-b border-[var(--app-border)]">
      <div className="space-y-2">
        <Skeleton className="h-7 sm:h-9 w-48 sm:w-64 rounded-xl" />
        <Skeleton className="h-4 w-72 sm:w-96 rounded-md" />
      </div>
      <div className="flex items-center gap-2">
        <Skeleton className="h-9 w-28 rounded-xl" />
        <Skeleton className="h-9 w-32 rounded-xl" />
      </div>
    </div>

    {/* Metric Cards Skeleton */}
    <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 sm:gap-5">
      <StatCardSkeleton />
      <StatCardSkeleton />
      <StatCardSkeleton />
    </div>

    {/* Content Cards Skeleton */}
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 sm:gap-8">
      <div className="lg:col-span-7">
        <CardSkeleton rows={5} />
      </div>
      <div className="lg:col-span-5">
        <CardSkeleton rows={4} />
      </div>
    </div>
  </div>
);

const AccountsSection = dynamic(() => import("@/components/AccountsSection"), {
  loading: TabLoadingFallback,
});
const StocksSection = dynamic(() => import("@/components/StocksSection"), {
  loading: TabLoadingFallback,
});
const BondsSection = dynamic(() => import("@/components/BondsSection"), {
  loading: TabLoadingFallback,
});
const MutualFundsSection = dynamic(() => import("@/components/MutualFundsSection"), {
  loading: TabLoadingFallback,
});
const GoldSilverSection = dynamic(() => import("@/components/GoldSilverSection"), {
  loading: TabLoadingFallback,
});
const FnoSection = dynamic(() => import("@/components/FnoSection"), {
  loading: TabLoadingFallback,
});
const ForexSection = dynamic(() => import("@/components/ForexSection"), {
  loading: TabLoadingFallback,
});
const CryptoSection = dynamic(() => import("@/components/CryptoSection"), {
  loading: TabLoadingFallback,
});
const IncomeSection = dynamic(() => import("@/components/IncomeSection"), {
  loading: TabLoadingFallback,
});
const ExpensesSection = dynamic(() => import("@/components/ExpensesSection"), {
  loading: TabLoadingFallback,
});
const BudgetsSection = dynamic(() => import("@/components/BudgetsSection"), {
  loading: TabLoadingFallback,
});
const GoalsSection = dynamic(() => import("@/components/GoalsSection"), {
  loading: TabLoadingFallback,
});
const LoansSection = dynamic(() => import("@/components/LoansSection"), {
  loading: TabLoadingFallback,
});
const FamilySection = dynamic(() => import("@/components/FamilySection"), {
  loading: TabLoadingFallback,
});
const LedgerSection = dynamic(() => import("@/components/LedgerSection"), {
  loading: TabLoadingFallback,
});
const TaxSection = dynamic(() => import("@/components/TaxSection"), {
  loading: TabLoadingFallback,
});
const SettingsSection = dynamic(() => import("@/components/SettingsSection"), {
  loading: TabLoadingFallback,
});
const AllocationSection = dynamic(() => import("@/components/AllocationSection"), {
  loading: TabLoadingFallback,
});
const SnapshotsSection = dynamic(() => import("@/components/SnapshotsSection"), {
  loading: TabLoadingFallback,
});
const WealthVaultSection = dynamic(() => import("@/components/WealthVaultSection"), {
  loading: TabLoadingFallback,
});
const MoneyInsightsSection = dynamic(() => import("@/components/MoneyInsightsSection"), {
  loading: TabLoadingFallback,
});
const CalculatorsSection = dynamic(() => import("@/components/CalculatorsSection"), {
  loading: TabLoadingFallback,
});
const EssentialsSection = dynamic(() => import("@/components/EssentialsSection"), {
  loading: TabLoadingFallback,
});

const VALID_TABS = new Set([
  "dashboard",
  "accounts",
  "stocks",
  "bonds",
  "mutual-funds",
  "gold-silver",
  "fno",
  "forex",
  "crypto",
  "income",
  "expenses",
  "budgets",
  "money-insights",
  "allocation",
  "wealth-vault",
  "snapshots",
  "goals",
  "loans",
  "essentials",
  "calculators",
  "family",
  "ledger",
  "tax",
  "tax-harvesting",
  "settings",
  "profile",
]);

const CASHFLOW_HUB_TABS = new Set(["ledger", "expenses", "income", "money-insights"]);
const PORTFOLIO_HUB_TABS = new Set(["allocation", "snapshots"]);
const STOCKS_HUB_TABS = new Set(["stocks", "fno", "forex"]);
const BONDS_HUB_TABS = new Set(["bonds", "gold-silver"]);
const VAULT_HUB_TABS = new Set(["wealth-vault", "essentials"]);

function normalizeTab(raw: string | null): string {
  return raw && VALID_TABS.has(raw) ? raw : "dashboard";
}

interface HomeClientProps {
  initialHasAuthCookie?: boolean;
  publicLanding?: React.ReactNode;
}

export default function HomeClient({
  initialHasAuthCookie = false,
  publicLanding,
}: HomeClientProps) {
  const { user, loading } = useAuth();
  const { showToast } = useToast();
  const [tabNavigationSeq, setTabNavigationSeq] = useState(0);
  const subscribeNoop = useCallback(() => () => {}, []);
  const sidebarReady = useSyncExternalStore(subscribeNoop, () => true, () => false);
  const initialUrlTab = useSyncExternalStore(
    subscribeNoop,
    () => normalizeTab(new URLSearchParams(window.location.search).get("tab")),
    () => "dashboard"
  );
  const initialMobileCollapsed = useSyncExternalStore(
    subscribeNoop,
    () => window.innerWidth < 768,
    () => false
  );
  const [manualTab, setActiveTab] = useState<string | null>(null);
  const [manualCollapsed, setCollapsed] = useState<boolean | null>(null);
  const activeTab = manualTab ?? initialUrlTab;
  const collapsed = manualCollapsed ?? initialMobileCollapsed;
  const desktopCollapsedRef = useRef(false);
  const lastVisibilityCheckRef = useRef<number>(0);

  const updateCollapsed = useCallback(
    (value: React.SetStateAction<boolean>) => {
      setCollapsed((prev) => {
        const current = prev ?? (typeof window !== "undefined" ? window.innerWidth < 768 : false);
        const next = typeof value === "function" ? value(current) : value;
        if (typeof window !== "undefined" && window.innerWidth >= 768) {
          desktopCollapsedRef.current = next;
        }
        return next;
      });
    },
    []
  );

  // Lazy-mount and keep visited tabs alive for 0ms instant switching without re-renders
  const [visitedTabsState, setVisitedTabs] = useState<Record<string, boolean>>({ dashboard: true });
  const visitedTabs = useMemo(() => {
    const next: Record<string, boolean> = { ...visitedTabsState, dashboard: true, [activeTab]: true };
    if (CASHFLOW_HUB_TABS.has(activeTab)) next.cashflowHub = true;
    if (PORTFOLIO_HUB_TABS.has(activeTab)) next.portfolioHub = true;
    if (STOCKS_HUB_TABS.has(activeTab)) next.stocksHub = true;
    if (BONDS_HUB_TABS.has(activeTab)) next.bondsHub = true;
    if (VAULT_HUB_TABS.has(activeTab)) next.vaultHub = true;
    if (activeTab === "tax" || activeTab === "tax-harvesting") {
      next.tax = true;
      next["tax-harvesting"] = true;
    }
    if (activeTab === "profile") {
      next.settings = true;
    }
    return next;
  }, [visitedTabsState, activeTab]);

  const handleTabChange = (rawTab: string) => {
    const tab = normalizeTab(rawTab);
    setActiveTab(tab);
    setTabNavigationSeq((seq) => seq + 1);
    setVisitedTabs((prev) => {
      const next = { ...prev, [tab]: true };
      if (CASHFLOW_HUB_TABS.has(tab)) next.cashflowHub = true;
      if (PORTFOLIO_HUB_TABS.has(tab)) next.portfolioHub = true;
      if (STOCKS_HUB_TABS.has(tab)) next.stocksHub = true;
      if (BONDS_HUB_TABS.has(tab)) next.bondsHub = true;
      if (VAULT_HUB_TABS.has(tab)) next.vaultHub = true;
      if (tab === "profile") {
        next.settings = true;
      }
      if (tab === "tax" || tab === "tax-harvesting") {
        next.tax = true;
        next["tax-harvesting"] = true;
      }
      return next;
    });

    if (typeof window !== "undefined") {
      const url = new URL(window.location.href);
      const currentUrlTab = normalizeTab(url.searchParams.get("tab"));
      if (currentUrlTab !== tab) {
        if (tab === "dashboard") {
          url.searchParams.delete("tab");
        } else {
          url.searchParams.set("tab", tab);
        }
        if (tab !== "settings" && tab !== "profile") {
          url.searchParams.delete("section");
        }
        window.history.pushState({ tab }, "", url.toString());
      } else if (tab !== "settings" && tab !== "profile" && url.searchParams.has("section")) {
        url.searchParams.delete("section");
        window.history.replaceState({ tab }, "", url.toString());
      }
      if (window.innerWidth < 768) {
        setCollapsed(true);
      }
    }
  };

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handlePopState = () => {
      const params = new URLSearchParams(window.location.search);
      const urlTab = normalizeTab(params.get("tab"));
      setActiveTab(urlTab);
      setVisitedTabs((prev) => {
        const next = prev[urlTab] ? prev : { ...prev, [urlTab]: true };
        if (urlTab === "profile" && !next.settings) return { ...next, settings: true };
        return next;
      });
    };
    const handleResize = () => {
      if (window.innerWidth < 768) {
        setCollapsed(true);
      } else {
        setCollapsed(desktopCollapsedRef.current);
      }
    };
    window.addEventListener("popstate", handlePopState);
    window.addEventListener("resize", handleResize);
    return () => {
      window.removeEventListener("popstate", handlePopState);
      window.removeEventListener("resize", handleResize);
    };
  }, []);

  // Preload authenticated shell chunks in parallel with session resolution when auth cookie exists
  useEffect(() => {
    if (!initialHasAuthCookie) return;
    void import("@/components/Sidebar");
    void import("@/components/TopNav");
    void import("@/components/DashboardSection");
  }, [initialHasAuthCookie]);

  // Silent background auto-sync on app open and tab return (deferred so first-paint dashboard queries get full bandwidth)
  useEffect(() => {
    if (!user?.id || typeof document === "undefined") return;
    let cancelled = false;
    let initialTimer: ReturnType<typeof setTimeout> | null = null;

    const triggerAutoSync = async (forceCheck: boolean) => {
      const now = Date.now();
      if (!forceCheck && now - lastVisibilityCheckRef.current < 2 * 60 * 1000) {
        return;
      }
      lastVisibilityCheckRef.current = now;

      try {
        const accessToken = await getFreshAccessToken();
        if (cancelled) return;

        const outcome = await runSilentBackgroundAutoSync({
          userId: user.id,
          accessToken,
        });
        if (cancelled) return;

        if (outcome.anyDataChanged || outcome.passwordRequiredDetected) {
          if (outcome.anyDataChanged) {
            await invalidateAllFinancialCache(user.id);
          }
          window.dispatchEvent(new CustomEvent("arthax:financial_data_updated"));
        }

        if (outcome.gmailTransactionsImported > 0 || outcome.casStatementsCount > 0) {
          showToast(
            "Email Auto-Synced",
            `Parsed ${outcome.gmailStatementsCount + outcome.casStatementsCount} statement(s) and imported ${outcome.gmailTransactionsImported} transaction(s) in the background.`,
            "success"
          );
        } else if (outcome.passwordRequiredDetected) {
          showToast(
            "Email Statement Detected",
            "A password-protected statement was detected in Gmail. Open Accounts or Investments to unlock and parse it.",
            "warning"
          );
        }
      } catch {
        // Non-blocking background auto-sync
      }
    };

    initialTimer = setTimeout(() => {
      if (!cancelled) {
        void triggerAutoSync(true);
      }
    }, 1800);

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        void triggerAutoSync(false);
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      cancelled = true;
      if (initialTimer) clearTimeout(initialTimer);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [user?.id, showToast]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    if (loading) return;

    const meta = !user
      ? { title: siteConfig.title, description: siteConfig.description }
      : {
          title: `${TAB_PAGE_META[activeTab]?.title || "Dashboard"} | ${siteConfig.name}`,
          description: TAB_PAGE_META[activeTab]?.description || siteConfig.description,
        };

    document.title = meta.title;
    const descTag = document.querySelector('meta[name="description"]');
    if (descTag) {
      descTag.setAttribute("content", meta.description);
    }
  }, [user, loading, activeTab]);

  // Unauthenticated visitors (no auth cookie) immediately see the SSR public landing page with zero blocking spinner
  if (!user && (!loading || !initialHasAuthCookie)) {
    return <>{publicLanding ?? <PublicLandingView />}</>;
  }

  // Returning authenticated visitors (auth cookie present) render the app shell immediately while session hydrates
  if (loading && initialHasAuthCookie && !user) {
    return (
      <div
        className="flex h-dvh w-full overflow-hidden transition-colors"
        style={{ backgroundColor: "var(--app-bg)", color: "var(--app-fg)" }}
      >
        <Sidebar
          activeTab={activeTab}
          setActiveTab={handleTabChange}
          collapsed={collapsed}
          setCollapsed={updateCollapsed}
          sidebarReady={sidebarReady}
        />
        <div className="flex-1 h-dvh flex flex-col overflow-hidden relative w-full min-w-0">
          <TopNav
            activeTab={activeTab}
            setActiveTab={handleTabChange}
            collapsed={collapsed}
            setCollapsed={updateCollapsed}
          />
          <main id="main-content" tabIndex={-1} className="flex-1 h-full overflow-hidden relative w-full min-w-0 outline-hidden">
            <TabLoadingFallback />
          </main>
          <MobileBottomNav activeTab={activeTab} onSelectTab={handleTabChange} />
        </div>
      </div>
    );
  }

  return (
    <div
      className="flex h-dvh w-full overflow-hidden transition-colors"
      style={{ backgroundColor: "var(--app-bg)", color: "var(--app-fg)" }}
    >
      {/* Accessible Skip Link for Keyboard Navigation (WCAG 2.4.1) */}
      <a href="#main-content" className="skip-link">
        Skip to main content
      </a>

      {/* Modern Responsive Sidebar */}
      <Sidebar
        activeTab={activeTab}
        setActiveTab={handleTabChange}
        collapsed={collapsed}
        setCollapsed={updateCollapsed}
        sidebarReady={sidebarReady}
      />

      {/* Main Viewport Container with 0ms Instant Tab Switching */}
      <div className="flex-1 h-dvh flex flex-col overflow-hidden relative w-full min-w-0">
        {/* Universal Top Header Bar with Theme Switcher & Profile Avatar */}
        <TopNav
          activeTab={activeTab}
          setActiveTab={handleTabChange}
          collapsed={collapsed}
          setCollapsed={updateCollapsed}
        />
        <OfflineBanner />

        {/* Content Viewport Landmark */}
        <main
          id="main-content"
          tabIndex={-1}
          className="flex-1 h-full overflow-hidden relative w-full min-w-0 outline-hidden touch-smooth-scroll"
        >
          <div className={`h-full w-full ${activeTab === "dashboard" ? "block tab-content-enter" : "hidden"}`}>
            <SectionErrorBoundary sectionName="Dashboard">
              <DashboardSection onNavigate={handleTabChange} />
            </SectionErrorBoundary>
          </div>
          {visitedTabs.accounts && (
            <div className={`h-full w-full ${activeTab === "accounts" ? "block tab-content-enter" : "hidden"}`}>
              <SectionErrorBoundary sectionName="Accounts">
                <AccountsSection />
              </SectionErrorBoundary>
            </div>
          )}
          {visitedTabs.cashflowHub && (
            <div className={`h-full w-full ${CASHFLOW_HUB_TABS.has(activeTab) ? "block tab-content-enter" : "hidden"}`}>
              <SectionErrorBoundary sectionName="Transactions">
                <HubSectionShell
                  ariaLabel="Transactions and Cash Flow Views"
                  activeSubTab={activeTab}
                  onSelectSubTab={handleTabChange}
                  tabs={[
                    {
                      id: "ledger",
                      label: "All Ledger",
                      icon: <BookOpen size={13} />,
                      render: () => <LedgerSection />,
                    },
                    {
                      id: "expenses",
                      label: "Expenses",
                      icon: <TrendingDown size={13} />,
                      render: () => <ExpensesSection />,
                    },
                    {
                      id: "income",
                      label: "Income",
                      icon: <TrendingUp size={13} />,
                      render: () => <IncomeSection />,
                    },
                    {
                      id: "money-insights",
                      label: "Insights",
                      icon: <BarChart3 size={13} />,
                      render: () => <MoneyInsightsSection onNavigate={handleTabChange} />,
                    },
                  ]}
                />
              </SectionErrorBoundary>
            </div>
          )}
          {visitedTabs.budgets && (
            <div className={`h-full w-full ${activeTab === "budgets" ? "block tab-content-enter" : "hidden"}`}>
              <SectionErrorBoundary sectionName="Budgets">
                <BudgetsSection />
              </SectionErrorBoundary>
            </div>
          )}
          {visitedTabs.portfolioHub && (
            <div className={`h-full w-full ${PORTFOLIO_HUB_TABS.has(activeTab) ? "block tab-content-enter" : "hidden"}`}>
              <SectionErrorBoundary sectionName="Portfolio">
                <HubSectionShell
                  ariaLabel="Portfolio Views"
                  activeSubTab={activeTab}
                  onSelectSubTab={handleTabChange}
                  tabs={[
                    {
                      id: "allocation",
                      label: "Allocation & SIP",
                      icon: <PieChart size={13} />,
                      render: () => <AllocationSection onNavigate={handleTabChange} />,
                    },
                    {
                      id: "snapshots",
                      label: "Snapshots",
                      icon: <Camera size={13} />,
                      render: () => <SnapshotsSection />,
                    },
                  ]}
                />
              </SectionErrorBoundary>
            </div>
          )}
          {visitedTabs.stocksHub && (
            <div className={`h-full w-full ${STOCKS_HUB_TABS.has(activeTab) ? "block tab-content-enter" : "hidden"}`}>
              <SectionErrorBoundary sectionName="Stocks & Trading">
                <HubSectionShell
                  ariaLabel="Stocks and Trading Desks"
                  activeSubTab={activeTab}
                  onSelectSubTab={handleTabChange}
                  tabs={[
                    {
                      id: "stocks",
                      label: "Stocks",
                      icon: <CandlestickChart size={13} />,
                      render: () => <StocksSection />,
                    },
                    {
                      id: "fno",
                      label: "Futures & Options",
                      icon: <Zap size={13} />,
                      render: () => <FnoSection />,
                    },
                    {
                      id: "forex",
                      label: "Forex",
                      icon: <ArrowLeftRight size={13} />,
                      render: () => <ForexSection />,
                    },
                  ]}
                />
              </SectionErrorBoundary>
            </div>
          )}
          {visitedTabs["mutual-funds"] && (
            <div className={`h-full w-full ${activeTab === "mutual-funds" ? "block tab-content-enter" : "hidden"}`}>
              <SectionErrorBoundary sectionName="Mutual Funds">
                <MutualFundsSection />
              </SectionErrorBoundary>
            </div>
          )}
          {visitedTabs.bondsHub && (
            <div className={`h-full w-full ${BONDS_HUB_TABS.has(activeTab) ? "block tab-content-enter" : "hidden"}`}>
              <SectionErrorBoundary sectionName="Bonds & Bullion">
                <HubSectionShell
                  ariaLabel="Fixed Income and Bullion Views"
                  activeSubTab={activeTab}
                  onSelectSubTab={handleTabChange}
                  tabs={[
                    {
                      id: "bonds",
                      label: "Bonds & FDs",
                      icon: <ShieldCheck size={13} />,
                      render: () => <BondsSection />,
                    },
                    {
                      id: "gold-silver",
                      label: "Gold & Silver",
                      icon: <Gem size={13} />,
                      render: () => <GoldSilverSection />,
                    },
                  ]}
                />
              </SectionErrorBoundary>
            </div>
          )}
          {visitedTabs.vaultHub && (
            <div className={`h-full w-full ${VAULT_HUB_TABS.has(activeTab) ? "block tab-content-enter" : "hidden"}`}>
              <SectionErrorBoundary sectionName="Vault & Protection">
                <HubSectionShell
                  ariaLabel="Wealth Vault and Protection Views"
                  activeSubTab={activeTab}
                  onSelectSubTab={handleTabChange}
                  tabs={[
                    {
                      id: "wealth-vault",
                      label: "Real Estate, EPF & Insurance",
                      icon: <Building2 size={13} />,
                      render: () => <WealthVaultSection />,
                    },
                    {
                      id: "essentials",
                      label: "Protection & Runway",
                      icon: <ShieldAlert size={13} />,
                      render: () => <EssentialsSection onNavigate={handleTabChange} />,
                    },
                  ]}
                />
              </SectionErrorBoundary>
            </div>
          )}
          {visitedTabs.crypto && (
            <div className={`h-full w-full ${activeTab === "crypto" ? "block tab-content-enter" : "hidden"}`}>
              <SectionErrorBoundary sectionName="Crypto">
                <CryptoSection onNavigate={handleTabChange} />
              </SectionErrorBoundary>
            </div>
          )}
          {visitedTabs.goals && (
            <div className={`h-full w-full ${activeTab === "goals" ? "block tab-content-enter" : "hidden"}`}>
              <SectionErrorBoundary sectionName="Goals">
                <GoalsSection />
              </SectionErrorBoundary>
            </div>
          )}
          {visitedTabs.loans && (
            <div className={`h-full w-full ${activeTab === "loans" ? "block tab-content-enter" : "hidden"}`}>
              <SectionErrorBoundary sectionName="Loans">
                <LoansSection />
              </SectionErrorBoundary>
            </div>
          )}
          {visitedTabs.calculators && (
            <div className={`h-full w-full ${activeTab === "calculators" ? "block tab-content-enter" : "hidden"}`}>
              <SectionErrorBoundary sectionName="Calculators">
                <CalculatorsSection />
              </SectionErrorBoundary>
            </div>
          )}
          {visitedTabs.family && (
            <div className={`h-full w-full ${activeTab === "family" ? "block tab-content-enter" : "hidden"}`}>
              <SectionErrorBoundary sectionName="Family">
                <FamilySection />
              </SectionErrorBoundary>
            </div>
          )}
          {(visitedTabs.tax || visitedTabs["tax-harvesting"]) && (
            <div className={`h-full w-full ${activeTab === "tax" || activeTab === "tax-harvesting" ? "block tab-content-enter" : "hidden"}`}>
              <SectionErrorBoundary sectionName="Tax">
                <TaxSection
                  initialTab={activeTab === "tax" ? "overview" : "harvesting"}
                  navigationSeq={tabNavigationSeq}
                  onNavigate={handleTabChange}
                />
              </SectionErrorBoundary>
            </div>
          )}
          {(visitedTabs.settings || visitedTabs.profile) && (
            <div className={`h-full w-full ${activeTab === "settings" || activeTab === "profile" ? "block tab-content-enter" : "hidden"}`}>
              <SectionErrorBoundary sectionName="Settings">
                <SettingsSection
                  initialTab={activeTab === "profile" ? "profile" : "statements"}
                  navigationSeq={tabNavigationSeq}
                  isActive={activeTab === "settings" || activeTab === "profile"}
                />
              </SectionErrorBoundary>
            </div>
          )}
        </main>

        {/* Ergonomic Mobile Bottom Navigation Dock */}
        <MobileBottomNav activeTab={activeTab} onSelectTab={handleTabChange} />
        <AppLockGuard />

      </div>
    </div>
  );
}
