"use client";

import { useEffect, useState, useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import dynamic from "next/dynamic";
import {
  PieChart as PieChartIcon,
  Plus,
  ArrowLeftRight,
  Target,
  TrendingUp,
  TrendingDown,
  ChevronRight,
  Landmark,
  ArrowRight,
  PiggyBank,
  Clock,
  AlertCircle,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Camera,
  Upload,
  Building2,
  BarChart3,
  CheckCircle2,
  X,
} from "lucide-react";
import { createClient } from "@/utils/supabase/client";
import { extractApiErrorMessage, fetchWithNetworkRetry, readJsonSafe } from "@/utils/apiClient";
import { useAuth } from "@/context/AuthContext";
import { useToast } from "@/context/ToastContext";
import { getUserCacheKey, CACHE_KEYS } from "@/utils/cacheKeys";
import { getLocalCacheMeta, saveToCache } from "@/utils/cacheClient";
import { getAccountAllocationLabel, isBrokerCashAccount } from "@/utils/accountGuards";
import InteractiveDonutChart, { DonutSegment } from "@/components/charts/InteractiveDonutChart";
import type { LinePoint } from "@/components/charts/InteractiveLineChart";

const InteractiveLineChart = dynamic(() => import("@/components/charts/InteractiveLineChart"));
const WealthIntelligencePanel = dynamic(
  () => import("@/components/WealthIntelligencePanel"),
  {
    loading: () => <CardSkeleton rows={4} />,
  }
);
import {
  analyticsQueryKey,
  fetchAnalyticsSnapshot,
  fetchRunwayForecast,
  runwayQueryKey,
  useQueryClient,
} from "@/hooks/usePortfolioQueries";
import { DISTINCT_CHART_PALETTE, ensureDistinctSegmentColors } from "@/utils/chartColors";
import EntityLogo from "@/components/EntityLogo";
import BankLogo from "@/components/BankLogo";
import { getTimeGreeting } from "@/utils/greeting";
import type { NormalizedHolding } from "@/utils/allocationEngine";
import { formatCompactInr } from "@/utils/allocationEngine";
import { isTransferOrExcludedExpense, isTransferOrExcludedIncome } from "@/utils/expenseFilter";
import { expandExpenseCategoryAllocations, getSignedNetExpenseAmount, parseExpenseSemantics } from "@/utils/transactionSemantics";
import { formatTransactionDisplay } from "@/utils/transactionDisplay";
import {
  addMoney,
  formatINR,
  formatINRClean,
  formatUSD as formatUsdShared,
  mulMoney,
  roundMoney,
  subMoney,
  sumMoney,
  summarizeAccountBalances,
} from "@/utils/money";
import {
  formatDisplayDate,
  formatLastUpdatedStamp,
  getCurrentMonthYear,
} from "@/utils/monthUtils";
import { StatCard } from "@/components/ui/StatCard";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { EmptyState } from "@/components/ui/EmptyState";
import { Skeleton, StatCardSkeleton, CardSkeleton } from "@/components/ui/Skeleton";

const CHART_PALETTE = DISTINCT_CHART_PALETTE;

interface AccountItem {
  id: string;
  name: string;
  type: string;
  balance: number;
  last_four?: string;
  classification?: "asset" | "liability";
}

interface ExpenseItem {
  id: string;
  title: string;
  amount: number;
  category: string;
  account_id?: string | null;
  expense_date: string;
  notes?: string | null;
  tags?: string[];
  created_at?: string;
}

interface IncomeItem {
  id: string;
  title: string;
  amount: number;
  category: string;
  account_id?: string | null;
  received_date: string;
  notes?: string | null;
  tags?: string[];
  created_at?: string;
}

interface TransferItem {
  id: string;
  from_account_id: string;
  to_account_id: string;
  amount: number;
  transfer_date: string;
  notes?: string | null;
  created_at?: string;
}

interface ActivityItem {
  id: string;
  type: "income" | "expense" | "transfer";
  title: string;
  amount: number;
  category?: string;
  date: string;
  accountName?: string;
  toAccountName?: string;
  notes?: string | null;
}

interface GoalSummaryItem {
  id: string;
  title: string;
  current_amount: number;
  target_amount: number;
  target_date?: string | null;
}

interface BudgetSummaryItem {
  category: string;
  budgeted: number;
  spent: number;
  remaining: number;
  percent: number;
  isOverBudget: boolean;
}

interface RunwaySummary {
  runway_months: number;
  average_monthly_burn: number;
  status: string;
  burn_trend: string;
}

interface AnalyticsSnapshotPoint {
  date: string;
  netWorth: number;
  totalAssets: number;
  totalLiabilities: number;
}

function formatDisplayName(raw: string): string {
  if (!raw) return "";
  return raw
    .trim()
    .split(/\s+/)
    .map((part) => {
      if (part === part.toUpperCase() && /[A-Z]/.test(part) && part.length <= 4) return part;
      if (part.length <= 2 && !/[aeiou]/i.test(part)) return part.toUpperCase();
      return part.charAt(0).toUpperCase() + part.slice(1).toLowerCase();
    })
    .join(" ");
}

interface DashboardSectionProps {
  onNavigate?: (tab: string) => void;
}

export default function DashboardSection({ onNavigate }: DashboardSectionProps = {}) {
  const { user, profile } = useAuth();
  const [greeting, setGreeting] = useState(() => getTimeGreeting().text);

  const redisPortfolioKey = getUserCacheKey(user?.id, CACHE_KEYS.PORTFOLIO);

  // Synchronous Tier 1 & 2 Local Cache load (0ms latency for warm sessions < 120s)
  const initialCacheMeta = useMemo(() => {
    return getLocalCacheMeta<{
      name: string;
      netWorth: number;
      accounts: AccountItem[];
      expenses?: ExpenseItem[];
      incomes?: IncomeItem[];
      transfers?: TransferItem[];
      totalCryptoUsd?: number;
      livePortfolioAssets?: number | null;
      investmentsBreakdown?: {
        stocks: number;
        mutualFunds: number;
        bonds: number;
        bullion: number;
        cryptoInr: number;
        total: number;
      };
    }>(redisPortfolioKey);
  }, [redisPortfolioKey]);
  const initialCache = initialCacheMeta?.data ?? null;

  const [name, setName] = useState<string>(profile?.name || initialCache?.name || "");
  const [netWorth, setNetWorth] = useState<number>(initialCache?.netWorth || 0);
  const subscribeNoop = useCallback(() => () => {}, []);
  const initialCurrencyView = useSyncExternalStore(
    subscribeNoop,
    () => {
      try {
        const saved = window.localStorage.getItem("arthax_networth_currency");
        return saved === "USD" || saved === "INR" ? saved : "INR";
      } catch {
        return "INR";
      }
    },
    (): "INR" | "USD" => "INR"
  );
  const [manualCurrencyView, setCurrencyView] = useState<"INR" | "USD" | null>(null);
  const currencyView = manualCurrencyView ?? initialCurrencyView;
  const [totalCryptoUsd, setTotalCryptoUsd] = useState<number>(initialCache?.totalCryptoUsd || 0);
  const [cryptoHoldings, setCryptoHoldings] = useState<{ asset: string; total_value_usd: number }[]>([]);
  const [investmentsBreakdown, setInvestmentsBreakdown] = useState<{
    stocks: number;
    mutualFunds: number;
    bonds: number;
    bullion: number;
    cryptoInr: number;
    total: number;
  }>(
    initialCache?.investmentsBreakdown || {
      stocks: 0,
      mutualFunds: 0,
      bonds: 0,
      bullion: 0,
      cryptoInr: 0,
      total: 0,
    }
  );
  const [accounts, setAccounts] = useState<AccountItem[]>(initialCache?.accounts || []);
  const [expenses, setExpenses] = useState<ExpenseItem[]>(initialCache?.expenses || []);
  const [incomes, setIncomes] = useState<IncomeItem[]>(initialCache?.incomes || []);
  const [transfers, setTransfers] = useState<TransferItem[]>(initialCache?.transfers || []);
  const [netWorthHistory, setNetWorthHistory] = useState<AnalyticsSnapshotPoint[]>([]);
  const [budgetStatus, setBudgetStatus] = useState<BudgetSummaryItem[]>([]);
  const [analyticsCashFlow, setAnalyticsCashFlow] = useState<{
    totalIncome: number;
    totalExpense: number;
    netSavings: number;
    savingsRatePercent: number;
    dailyAverageSpend: number;
    projectedMonthEndExpense: number;
    inflowsCount?: number;
  } | null>(null);
  const [analyticsCategoryBreakdown, setAnalyticsCategoryBreakdown] = useState<
    Array<{ category: string; amount: number; percentage: number; count: number }> | null
  >(null);
  const [livePortfolioAssets, setLivePortfolioAssets] = useState<number | null>(
    initialCache?.livePortfolioAssets ?? null
  );
  const [goalsSummary, setGoalsSummary] = useState<GoalSummaryItem[]>([]);
  const [renderNowMs] = useState<number>(() => Date.now());
  const [topHoldings, setTopHoldings] = useState<NormalizedHolding[]>([]);
  const [holdingsFilter, setHoldingsFilter] = useState<string>("All");
  const [checklistHidden, setChecklistHidden] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    try {
      return window.localStorage.getItem("arthax_hide_getting_started") === "1";
    } catch {
      return false;
    }
  });
  const [runwaySummary, setRunwaySummary] = useState<RunwaySummary | null>(null);
  const [anomalyCount, setAnomalyCount] = useState<number>(0);
  const [loading, setLoading] = useState<boolean>(!initialCache);
  const [analyticsPending, setAnalyticsPending] = useState<boolean>(false);
  const [valuationPartialFallback, setValuationPartialFallback] = useState<boolean>(false);
  const [truthMeta, setTruthMeta] = useState<{
    dataQualityClassification?: string;
    staleWarnings?: string[];
    degradedSources?: string[];
  } | null>(null);
  const [timelineAttr, setTimelineAttr] = useState<{
    periodComparison: {
      startDate: string;
      endDate: string;
      netWorthDelta: number;
      assetsDelta: number;
      liabilitiesDelta: number;
      explanation: string;
    } | null;
    milestones: Array<{ title: string; date: string }>;
  } | null>(null);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number | null>(initialCacheMeta?.timestamp ?? null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const inFlightRef = useRef<boolean>(false);
  const pendingRefetchRef = useRef<boolean>(false);
  const pendingForceRef = useRef<boolean>(false);
  const isMountedRef = useRef<boolean>(true);
  const activeUserIdRef = useRef<string | null>(user?.id ?? null);
  const fetchSeqRef = useRef<number>(0);
  const investmentsBreakdownRef = useRef(investmentsBreakdown);
  const totalCryptoUsdRef = useRef(totalCryptoUsd);

  useEffect(() => {
    investmentsBreakdownRef.current = investmentsBreakdown;
    totalCryptoUsdRef.current = totalCryptoUsd;
  }, [investmentsBreakdown, totalCryptoUsd]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const nextUserId = user?.id ?? null;
    const prevUserId = activeUserIdRef.current;
    activeUserIdRef.current = nextUserId;
    if (!user || prevUserId !== nextUserId) {
      fetchSeqRef.current += 1;
      setAccounts([]);
      setExpenses([]);
      setIncomes([]);
      setTransfers([]);
      setNetWorthHistory([]);
      setBudgetStatus([]);
      setAnalyticsCashFlow(null);
      setRunwaySummary(null);
      setAnomalyCount(0);
      setLivePortfolioAssets(null);
      setInvestmentsBreakdown({ stocks: 0, mutualFunds: 0, bonds: 0, bullion: 0, cryptoInr: 0, total: 0 });
      setTotalCryptoUsd(0);
      setNetWorth(0);
    }
  }, [user]);

  const displayName = profile?.name || name;

  const formattedName = useMemo(() => {
    return formatDisplayName(displayName);
  }, [displayName]);

  // INR & USD Currency Formatters (delegating INR to shared money helper and preserving en-US USD formatting)
  const formatCurrency = useCallback((val: number) => formatINR(val), []);
  const formatUSD = useCallback(
    (val: number) =>
      formatUsdShared(val) ||
      new Intl.NumberFormat("en-US", {
        style: "currency",
        currency: "USD",
        maximumFractionDigits: 2,
      }).format(val),
    []
  );

  const fetchDashboardData = useCallback(async (forceRefresh = false) => {
    if (!user) return;
    const reqUserId = user.id;
    if (inFlightRef.current) {
      pendingRefetchRef.current = true;
      if (forceRefresh) pendingForceRef.current = true;
      return;
    }
    inFlightRef.current = true;
    let keepFetching = true;
    let nextForce = forceRefresh;
    try {
      while (keepFetching) {
        keepFetching = false;
        const forceRefresh = nextForce;
        const reqSeq = ++fetchSeqRef.current;
        setLoadError(null);
        try {
      const istMonth = getCurrentMonthYear();

      // Fire slower live-valuation analytics in parallel with fast BFF dashboard telemetry (deduplicated via TanStack Query)
      setAnalyticsPending(true);
      const analyticsPromise = queryClient
        .fetchQuery({
          queryKey: analyticsQueryKey(reqUserId, istMonth),
          queryFn: () => fetchAnalyticsSnapshot(istMonth, forceRefresh),
          staleTime: forceRefresh ? 0 : 60_000,
        })
        .catch(() => null);

      const dashRes = await fetchWithNetworkRetry(
        `/api/v1/dashboard?month=${encodeURIComponent(istMonth)}`
      );
      const dashJson = await readJsonSafe<{
        success?: boolean;
        data?: {
          accounts?: AccountItem[];
          expenses?: ExpenseItem[];
          income?: IncomeItem[];
          transfers?: TransferItem[];
          crypto_holdings?: Array<{ asset: string; total_value_usd?: number | null }> | null;
          stock_holdings?: Array<{ quantity?: number | string | null; avg_buy_price?: number | string | null }> | null;
          mutual_fund_holdings?: Array<{
            invested_amount?: number | string | null;
            current_nav?: number | string | null;
            avg_nav?: number | string | null;
            units?: number | string | null;
          }> | null;
          bond_holdings?: Array<{
            invested_amount?: number | string | null;
            current_price?: number | string | null;
            avg_buy_price?: number | string | null;
            face_value?: number | string | null;
            quantity?: number | string | null;
          }> | null;
          bullion_holdings?: Array<{ total_buy_price?: number | string | null }> | null;
          family_goals?: Array<{
            id: string;
            title: string;
            current_amount?: number | string | null;
            target_amount?: number | string | null;
            target_date?: string | null;
          }> | null;
        };
      }>(dashRes);

      if (!dashRes.ok || !dashJson?.success || !dashJson.data) {
        throw new Error(extractApiErrorMessage(dashJson, "Unable to sync latest ledger telemetry."));
      }

      const dash = dashJson.data;
      const accountsData = dash.accounts || [];
      const expensesData = dash.expenses || [];
      const incomeData = dash.income || [];
      const transfersData = dash.transfers || [];

      if (!isMountedRef.current || activeUserIdRef.current !== reqUserId) return;

      // 1. Resolve user display name
      const rawProfileName = profile?.name?.trim();
      const validProfileName =
        rawProfileName && rawProfileName.toLowerCase() !== "user" ? rawProfileName : null;
      const resolvedName =
        validProfileName ||
        user.user_metadata?.full_name ||
        user.user_metadata?.name ||
        user.email?.split("@")[0] ||
        "User";
      setName((prev) => (prev === resolvedName ? prev : resolvedName));

      // Resolve Crypto Holdings USD Valuation
      let cryptoUsdTotal = totalCryptoUsdRef.current;
      if (dash.crypto_holdings !== null && dash.crypto_holdings !== undefined) {
        let cryptoList: { asset: string; total_value_usd: number }[] = [];
        cryptoUsdTotal = 0;
        if (dash.crypto_holdings.length > 0) {
          cryptoList = dash.crypto_holdings.map((c) => ({
            asset: c.asset,
            total_value_usd: roundMoney(c.total_value_usd || 0),
          }));
          cryptoUsdTotal = sumMoney(cryptoList.map((curr) => curr.total_value_usd));
        }
        setCryptoHoldings(cryptoList);
        setTotalCryptoUsd(cryptoUsdTotal);
      }

      const prevBreakdown = investmentsBreakdownRef.current;
      // Investment Valuations (preserve prior slice on transient query errors)
      const stocksTotal =
        dash.stock_holdings !== null && dash.stock_holdings !== undefined
          ? sumMoney(
              dash.stock_holdings.map((s) =>
                mulMoney(Number(s.quantity) || 0, Number(s.avg_buy_price) || 0)
              )
            )
          : prevBreakdown.stocks;
      const mfTotal =
        dash.mutual_fund_holdings !== null && dash.mutual_fund_holdings !== undefined
          ? sumMoney(
              dash.mutual_fund_holdings.map((m) => {
                const inv = roundMoney(m.invested_amount || 0);
                if (inv > 0) return inv;
                const nav = Number(m.current_nav) || Number(m.avg_nav) || 0;
                return mulMoney(Number(m.units) || 0, nav);
              })
            )
          : prevBreakdown.mutualFunds;
      const bondsTotal =
        dash.bond_holdings !== null && dash.bond_holdings !== undefined
          ? sumMoney(
              dash.bond_holdings.map((b) => {
                const inv = roundMoney(b.invested_amount || 0);
                if (inv > 0) return inv;
                const p = Number(b.current_price) || Number(b.avg_buy_price) || Number(b.face_value) || 1000;
                return mulMoney(Number(b.quantity) || 0, p);
              })
            )
          : prevBreakdown.bonds;
      const bullionTotal =
        dash.bullion_holdings !== null && dash.bullion_holdings !== undefined
          ? sumMoney(dash.bullion_holdings.map((bul) => roundMoney(bul.total_buy_price || 0)))
          : prevBreakdown.bullion;
      // Strict Currency Separation: INR investments are strictly INR (Stocks, MFs, Bonds, Bullion).
      // Crypto holdings are denominated in USD and kept independent for the USD currency view.
      const totalInvestments = sumMoney([stocksTotal, mfTotal, bondsTotal, bullionTotal]);
      const nextBreakdown = {
        stocks: stocksTotal,
        mutualFunds: mfTotal,
        bonds: bondsTotal,
        bullion: bullionTotal,
        cryptoInr: 0,
        total: totalInvestments,
      };
      setInvestmentsBreakdown(nextBreakdown);

      // 2. Resolve accounts and accurate net worth (Total Assets - Total Liabilities, handling overpaid credit balances cleanly)
      let mapped: AccountItem[] = [];
      let total = 0;
      if (accountsData.length > 0) {
        mapped = accountsData.map((item) => ({
          id: item.id,
          name: item.name,
          type: item.type,
          balance: roundMoney(item.balance || 0),
          last_four: item.last_four,
          classification:
            item.classification ||
            (item.type?.toLowerCase().includes("credit") ||
            item.name?.toLowerCase().includes("credit") ||
            item.type?.toLowerCase().includes("loan")
              ? "liability"
              : "asset"),
        }));

        const { netAccountBalance } = summarizeAccountBalances(mapped);
        total = addMoney(netAccountBalance, totalInvestments);
      } else {
        total = totalInvestments;
      }

      setAccounts(mapped);
      setNetWorth(total);
      setLastUpdatedAt(Date.now());

      const cleanMonthlyExpenses = expensesData.filter((e) => !isTransferOrExcludedExpense(e));
      const cleanMonthlyIncomes = incomeData.filter((inc) => !isTransferOrExcludedIncome(inc));
      setExpenses(cleanMonthlyExpenses);
      setIncomes(cleanMonthlyIncomes);
      setTransfers(transfersData);

      if (Array.isArray(dash.family_goals)) {
        setGoalsSummary(
          dash.family_goals.map((g) => ({
            id: g.id,
            title: g.title,
            current_amount: Number(g.current_amount || 0),
            target_amount: Number(g.target_amount || 0),
            target_date: g.target_date || null,
          }))
        );
      }

      // Immediately save Tier 1/2 local snapshot so first-paint data is cached right away
      saveToCache(
        redisPortfolioKey,
        {
          name: resolvedName,
          netWorth: total,
          accounts: mapped,
          expenses: cleanMonthlyExpenses,
          incomes: cleanMonthlyIncomes,
          transfers: transfersData,
          totalCryptoUsd: cryptoUsdTotal,
          livePortfolioAssets: null,
          investmentsBreakdown: nextBreakdown,
        },
        120
      );

      // Compute Liquidity Runway & Spending Anomalies immediately using fast DB data (non-blocking)
      const liquidBalance = sumMoney(
        mapped
          .filter((a) => a.classification !== "liability" && !isBrokerCashAccount(a))
          .map((a) => Math.max(0, a.balance))
      );
      const monthlyBurnEst = sumMoney(
        cleanMonthlyExpenses.map((e) => Math.max(0, getSignedNetExpenseAmount(e)))
      );
      const monthlyIncomeEst = sumMoney(
        cleanMonthlyIncomes.map((i) => Number(i.amount) || 0)
      );

      if (cleanMonthlyExpenses.length < 4) {
        setAnomalyCount(0);
      }

      const initialRunwayInput = {
        liquid_cash: liquidBalance,
        monthly_expenses: [Math.max(0, monthlyBurnEst)],
        ...(Number.isFinite(monthlyIncomeEst) ? { monthly_income: [Math.max(0, monthlyIncomeEst)] } : {}),
      };

      void Promise.all([
        queryClient
          .fetchQuery({
            queryKey: runwayQueryKey(reqUserId, initialRunwayInput),
            queryFn: () => fetchRunwayForecast(initialRunwayInput),
            staleTime: 60_000,
          })
          .then((rData) => {
            if (!isMountedRef.current || activeUserIdRef.current !== reqUserId) return;
            if (rData) {
              setRunwaySummary({
                runway_months: rData.runway_months,
                average_monthly_burn: rData.average_monthly_burn,
                status: rData.status,
                burn_trend: rData.burn_trend,
              });
            }
          })
          .catch(() => null),
        cleanMonthlyExpenses.length >= 4
          ? fetch("/api/v1/calculations/analytics/anomalies", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                transactions: cleanMonthlyExpenses.slice(0, 120).map((e) => ({
                  id: e.id,
                  title: e.title,
                  amount: Math.max(0, getSignedNetExpenseAmount(e)),
                  date: e.expense_date,
                  category: e.category,
                  is_recurring: Boolean((e as { is_recurring?: boolean }).is_recurring),
                })),
              }),
            })
              .then((r) => (r.ok ? r.json() : null))
              .then((j) => {
                if (!isMountedRef.current || activeUserIdRef.current !== reqUserId) return;
                const count = Number(j?.anomalies_found ?? j?.result?.anomalies_found ?? 0);
                setAnomalyCount(Number.isFinite(count) ? count : 0);
              })
              .catch(() => null)
          : Promise.resolve(null),
      ]);

      // Progressive hydration when live-valuation /api/v1/analytics completes (never blocks initial render)
      void fetch("/api/v1/allocation")
        .then((r) => (r.ok ? r.json() : null))
        .then((aj) => {
          if (!isMountedRef.current || activeUserIdRef.current !== reqUserId) return;
          if (aj?.success && Array.isArray(aj?.data?.holdings)) {
            setTopHoldings(aj.data.holdings as NormalizedHolding[]);
          }
        })
        .catch(() => null);

      void fetch("/api/v1/analytics/timeline")
        .then((r) => (r.ok ? r.json() : null))
        .then((tj) => {
          if (!isMountedRef.current || activeUserIdRef.current !== reqUserId) return;
          if (tj?.success && tj?.data) {
            setTimelineAttr({
              periodComparison: tj.data.periodComparison || null,
              milestones: Array.isArray(tj.data.milestones) ? tj.data.milestones.slice(0, 3) : [],
            });
          }
        })
        .catch(() => null);

      void analyticsPromise.then((analyticsPayload) => {
        if (!isMountedRef.current || activeUserIdRef.current !== reqUserId || fetchSeqRef.current !== reqSeq) {
          return;
        }
        setAnalyticsPending(false);
        let resolvedBreakdown = nextBreakdown;
        let resolvedLiveAssets: number | null = null;
        if (analyticsPayload) {
          setValuationPartialFallback(Boolean(analyticsPayload.valuationMetadata?.isPartialFallback));
          if (analyticsPayload.truthMetadata) {
            setTruthMeta({
              dataQualityClassification: analyticsPayload.truthMetadata.dataQualityClassification,
              staleWarnings: Array.isArray(analyticsPayload.truthMetadata.staleWarnings)
                ? analyticsPayload.truthMetadata.staleWarnings
                : [],
              degradedSources: Array.isArray(analyticsPayload.truthMetadata.degradedSources)
                ? analyticsPayload.truthMetadata.degradedSources
                : [],
            });
          }
          const cashHist = Array.isArray(analyticsPayload.monthlyCashFlowHistory)
            ? (analyticsPayload.monthlyCashFlowHistory as Array<{ month: string; income: number; expenses: number }>)
            : [];
          if (cashHist.length > 0) {
            const histRunwayInput = {
              liquid_cash: liquidBalance,
              monthly_expenses: cashHist.map((h) => Math.max(0, Number(h.expenses || 0))),
              monthly_income: cashHist.map((h) => Math.max(0, Number(h.income || 0))),
            };
            void queryClient
              .fetchQuery({
                queryKey: runwayQueryKey(reqUserId, histRunwayInput),
                queryFn: () => fetchRunwayForecast(histRunwayInput),
                staleTime: 60_000,
              })
              .then((rData) => {
                if (!isMountedRef.current || activeUserIdRef.current !== reqUserId) return;
                if (rData) {
                  setRunwaySummary({
                    runway_months: rData.runway_months,
                    average_monthly_burn: rData.average_monthly_burn,
                    status: rData.status,
                    burn_trend: rData.burn_trend,
                  });
                }
              })
              .catch(() => null);
          }
          if (typeof analyticsPayload.portfolio?.totalAssets === "number") {
            resolvedLiveAssets = analyticsPayload.portfolio.totalAssets;
            setLivePortfolioAssets(resolvedLiveAssets);
            if (typeof analyticsPayload.portfolio.netWorth === "number") {
              setNetWorth(analyticsPayload.portfolio.netWorth);
            }
          } else {
            setLivePortfolioAssets(null);
          }
          if (analyticsPayload.portfolio?.breakdown) {
            const bd = analyticsPayload.portfolio.breakdown;
            resolvedBreakdown = {
              stocks: Number(bd.stocks || 0),
              mutualFunds: Number(bd.mutualFunds || 0),
              bonds: Number(bd.bonds || 0),
              bullion: Number(bd.bullion || 0),
              cryptoInr: 0,
              total: Number(bd.totalInvestments || 0),
            };
            setInvestmentsBreakdown(resolvedBreakdown);
          }
          if (Array.isArray(analyticsPayload.netWorthHistory)) {
            setNetWorthHistory(analyticsPayload.netWorthHistory);
          }
          if (Array.isArray(analyticsPayload.budgetStatus)) {
            setBudgetStatus(analyticsPayload.budgetStatus);
          }
          if (Array.isArray(analyticsPayload.categoryBreakdown)) {
            setAnalyticsCategoryBreakdown(analyticsPayload.categoryBreakdown);
          }
          if (analyticsPayload.monthlyCashFlow && analyticsPayload.velocity) {
            setAnalyticsCashFlow({
              totalIncome: Number(analyticsPayload.monthlyCashFlow.totalIncome || 0),
              totalExpense: Number(analyticsPayload.monthlyCashFlow.totalExpense || 0),
              netSavings: Number(analyticsPayload.monthlyCashFlow.netSavings || 0),
              savingsRatePercent: Number(analyticsPayload.monthlyCashFlow.savingsRatePercent || 0),
              dailyAverageSpend: Number(analyticsPayload.velocity.dailyAverageSpend || 0),
              projectedMonthEndExpense: Number(analyticsPayload.velocity.projectedMonthEndExpense || 0),
            });
          }
          setLastUpdatedAt(Date.now());
          saveToCache(
            redisPortfolioKey,
            {
              name: resolvedName,
              netWorth: analyticsPayload.portfolio?.netWorth ?? total,
              accounts: mapped,
              expenses: cleanMonthlyExpenses,
              incomes: cleanMonthlyIncomes,
              transfers: transfersData,
              totalCryptoUsd: cryptoUsdTotal,
              livePortfolioAssets: resolvedLiveAssets,
              investmentsBreakdown: resolvedBreakdown,
            },
            120
          );
        } else {
          setLivePortfolioAssets(null);
          setValuationPartialFallback(true);
        }
      });
        } catch (err) {
          setAnalyticsPending(false);
          if (!isMountedRef.current || activeUserIdRef.current !== reqUserId) return;
          const msg = err instanceof Error ? err.message : "Failed to load dashboard telemetry.";
          setLoadError(msg);
          showToast("Dashboard Sync Issue", msg, "error");
        }
        if (isMountedRef.current && activeUserIdRef.current === reqUserId && pendingRefetchRef.current) {
          nextForce = pendingForceRef.current;
          pendingRefetchRef.current = false;
          pendingForceRef.current = false;
          keepFetching = true;
        }
      }
    } finally {
      inFlightRef.current = false;
      if (isMountedRef.current && activeUserIdRef.current === reqUserId) {
        setLoading(false);
      } else {
        pendingRefetchRef.current = false;
        pendingForceRef.current = false;
      }
    }
  }, [user, redisPortfolioKey, profile?.name, showToast, queryClient]);

  useEffect(() => {
    const updateTimeGreeting = () => {
      const info = getTimeGreeting();
      setGreeting(info.text);
    };

    const greetingInterval = setInterval(updateTimeGreeting, 60000);

    if (!user) {
      return () => clearInterval(greetingInterval);
    }

    const initTimer = setTimeout(() => {
      void fetchDashboardData();
    }, 0);

    // Debounced Cross-device Realtime synchronization for Dashboard (collapses batch insert storms)
    let realtimeDebounceTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRealtimeRefresh = () => {
      if (realtimeDebounceTimer) clearTimeout(realtimeDebounceTimer);
      realtimeDebounceTimer = setTimeout(() => {
        realtimeDebounceTimer = null;
        void fetchDashboardData(true);
      }, 350);
    };

    const supabase = createClient();
    const channel = supabase
      .channel(`realtime-dashboard-${user.id}`)
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "accounts", filter: `user_id=eq.${user.id}` },
        scheduleRealtimeRefresh
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "expenses", filter: `user_id=eq.${user.id}` },
        scheduleRealtimeRefresh
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "income", filter: `user_id=eq.${user.id}` },
        scheduleRealtimeRefresh
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "transfers", filter: `user_id=eq.${user.id}` },
        scheduleRealtimeRefresh
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "stock_holdings", filter: `user_id=eq.${user.id}` },
        scheduleRealtimeRefresh
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "mutual_fund_holdings", filter: `user_id=eq.${user.id}` },
        scheduleRealtimeRefresh
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "bullion_holdings", filter: `user_id=eq.${user.id}` },
        scheduleRealtimeRefresh
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "bond_holdings", filter: `user_id=eq.${user.id}` },
        scheduleRealtimeRefresh
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "crypto_holdings", filter: `user_id=eq.${user.id}` },
        scheduleRealtimeRefresh
      )
      .on(
        "postgres_changes",
        {
          event: "UPDATE",
          schema: "public",
          table: "user_settings",
          filter: `id=eq.${user.id}`,
        },
        (payload: { new?: { name?: string | null } }) => {
          if (payload.new?.name) {
            setName(payload.new.name);
          }
        }
      )
      .subscribe();

    return () => {
      clearTimeout(initTimer);
      if (realtimeDebounceTimer) clearTimeout(realtimeDebounceTimer);
      clearInterval(greetingInterval);
      supabase.removeChannel(channel);
    };
  }, [user, fetchDashboardData]);

  // Synchronize dashboard whenever financial data is updated in any tab
  useEffect(() => {
    const handleDataUpdated = () => {
      fetchDashboardData(true);
    };
    if (typeof window !== "undefined") {
      window.addEventListener("arthax:financial_data_updated", handleDataUpdated);
    }
    return () => {
      if (typeof window !== "undefined") {
        window.removeEventListener("arthax:financial_data_updated", handleDataUpdated);
      }
    };
  }, [fetchDashboardData]);

  // Current Month Calculations (IST-anchored via getCurrentMonthYear)
  const currentMonthPrefix = useMemo(() => getCurrentMonthYear(), []);

  const currentMonthIncomes = useMemo(() => {
    return incomes.filter((i) => i.received_date?.startsWith(currentMonthPrefix));
  }, [incomes, currentMonthPrefix]);

  const currentMonthExpenses = useMemo(() => {
    return expenses.filter((e) => e.expense_date?.startsWith(currentMonthPrefix));
  }, [expenses, currentMonthPrefix]);

  const totalMonthIncome = useMemo(() => {
    if (analyticsCashFlow) return analyticsCashFlow.totalIncome;
    return sumMoney(currentMonthIncomes.map((curr) => Number(curr.amount) || 0));
  }, [analyticsCashFlow, currentMonthIncomes]);

  const totalMonthExpense = useMemo(() => {
    if (analyticsCashFlow) return analyticsCashFlow.totalExpense;
    return Math.max(0, sumMoney(currentMonthExpenses.map((curr) => getSignedNetExpenseAmount(curr))));
  }, [analyticsCashFlow, currentMonthExpenses]);

  const netSavings = useMemo(() => {
    return subMoney(totalMonthIncome, totalMonthExpense);
  }, [totalMonthIncome, totalMonthExpense]);

  const savingsRate = useMemo(() => {
    if (totalMonthIncome <= 0) return null;
    const rate = (netSavings / totalMonthIncome) * 100;
    return Math.max(0, Math.min(100, Math.round(rate)));
  }, [netSavings, totalMonthIncome]);

  // Days elapsed in current IST month for daily burn rate calculation
  const dayOfMonth = useMemo(() => {
    const istDay = Number(
      new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Kolkata",
        day: "2-digit",
      }).format(new Date())
    );
    return Math.max(1, Number.isFinite(istDay) && istDay > 0 ? istDay : new Date().getDate());
  }, []);

  const dailyBurnRate = useMemo(() => {
    if (analyticsCashFlow && analyticsCashFlow.dailyAverageSpend > 0) {
      return analyticsCashFlow.dailyAverageSpend;
    }
    return totalMonthExpense / dayOfMonth;
  }, [analyticsCashFlow, totalMonthExpense, dayOfMonth]);

  const accountBalanceSummary = useMemo(() => summarizeAccountBalances(accounts), [accounts]);

  // Asset Totals (prefers live analytics valuation when hydrated)
  const totalAssets = useMemo(() => {
    if (livePortfolioAssets !== null) return livePortfolioAssets;
    return addMoney(accountBalanceSummary.liquidAssets, investmentsBreakdown?.total || 0);
  }, [livePortfolioAssets, accountBalanceSummary.liquidAssets, investmentsBreakdown]);

  const totalLiabilities = accountBalanceSummary.totalLiabilities;

  // Derived Net Worth (Guaranteed mathematically consistent with totalAssets - totalLiabilities)
  const calculatedNetWorth = useMemo(() => {
    if (accounts.length > 0 || (investmentsBreakdown?.total || 0) > 0) {
      return subMoney(totalAssets, totalLiabilities);
    }
    return netWorth;
  }, [totalAssets, totalLiabilities, accounts.length, investmentsBreakdown?.total, netWorth]);

  // Currency-Specific Independent Values (No conversion applied)
  const displayedNetWorth = useMemo(() => {
    return currencyView === "USD" ? totalCryptoUsd : calculatedNetWorth;
  }, [currencyView, totalCryptoUsd, calculatedNetWorth]);

  const displayedAssets = useMemo(() => {
    return currencyView === "USD" ? totalCryptoUsd : totalAssets;
  }, [currencyView, totalCryptoUsd, totalAssets]);

  const displayedLiabilities = useMemo(() => {
    return currencyView === "USD" ? 0 : totalLiabilities;
  }, [currencyView, totalLiabilities]);

  // Formatted Net Worth (omitting trailing .00 for whole numbers to ensure crisp elegance & avoid truncation)
  const formattedNetWorth = useMemo(() => {
    return currencyView === "USD"
      ? (() => {
          const f = formatUSD(displayedNetWorth);
          return f.endsWith(".00") ? f.slice(0, -3) : f;
        })()
      : formatINRClean(displayedNetWorth);
  }, [currencyView, formatUSD, displayedNetWorth]);

  // Dynamic Net Worth font sizing based on string length to guarantee zero overflow
  const netWorthFontSize = useMemo(() => {
    const len = formattedNetWorth.length;
    if (len > 16) {
      // 17+ chars (e.g. ₹9,93,56,00,08,832)
      return "text-2xl sm:text-3xl lg:text-3xl xl:text-4xl 2xl:text-5xl";
    }
    if (len > 12) {
      // 13-16 chars (e.g. ₹10,00,00,000)
      return "text-3xl sm:text-4xl lg:text-4xl xl:text-5xl 2xl:text-6xl";
    }
    return "text-3xl sm:text-5xl xl:text-6xl";
  }, [formattedNetWorth]);

  const liquidPct = useMemo(() => {
    if (totalAssets <= 0) return 0;
    const liquid = sumMoney(
      accounts
        .filter(
          (a) =>
            a.classification !== "liability" &&
            !isBrokerCashAccount(a) &&
            (a.type?.toLowerCase().includes("cash") ||
              a.type?.toLowerCase().includes("saving") ||
              a.type?.toLowerCase().includes("bank") ||
              a.name?.toLowerCase().includes("cash"))
        )
        .map((curr) => (curr.balance > 0 ? curr.balance : 0))
    );
    return Math.min(100, Math.round((liquid / totalAssets) * 100));
  }, [accounts, totalAssets]);

  // Group portfolio assets by type for Donut Chart (relabeling Zerodha/broker margin cash cleanly)
  const typeMap = useMemo(() => {
    const map = accounts
      .filter((a) => a.classification !== "liability" || a.balance < 0)
      .reduce((acc, curr) => {
        if (curr.classification === "liability") {
          acc["Card Credit Balance"] = addMoney(acc["Card Credit Balance"] || 0, Math.abs(curr.balance));
          return acc;
        }
        const key = getAccountAllocationLabel(curr);
        acc[key] = addMoney(acc[key] || 0, curr.balance);
        return acc;
      }, {} as Record<string, number>);

    if (investmentsBreakdown?.stocks && investmentsBreakdown.stocks > 0) {
      map["Stocks"] = addMoney(map["Stocks"] || 0, investmentsBreakdown.stocks);
    }
    if (investmentsBreakdown?.mutualFunds && investmentsBreakdown.mutualFunds > 0) {
      map["Mutual Funds"] = addMoney(map["Mutual Funds"] || 0, investmentsBreakdown.mutualFunds);
    }
    if (investmentsBreakdown?.bonds && investmentsBreakdown.bonds > 0) {
      map["Bonds"] = addMoney(map["Bonds"] || 0, investmentsBreakdown.bonds);
    }
    if (investmentsBreakdown?.bullion && investmentsBreakdown.bullion > 0) {
      map["Gold & Silver"] = addMoney(map["Gold & Silver"] || 0, investmentsBreakdown.bullion);
    }

    return map;
  }, [accounts, investmentsBreakdown]);

  const donutSegments: DonutSegment[] = useMemo(() => {
    return ensureDistinctSegmentColors(
      Object.entries(typeMap)
        .filter(([_, bal]) => bal > 0)
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([catType, catBalance], index) => ({
          label: catType,
          value: catBalance,
          color: CHART_PALETTE[index % CHART_PALETTE.length],
        }))
    );
  }, [typeMap]);

  const cryptoDonutSegments: DonutSegment[] = useMemo(() => {
    const sorted = [...cryptoHoldings].sort((a, b) => b.total_value_usd - a.total_value_usd);
    const top5 = sorted.slice(0, 5);
    const others = sorted.slice(5);

    const segments: DonutSegment[] = top5.map((c, i) => ({
      label: c.asset,
      value: c.total_value_usd,
      color: CHART_PALETTE[i % CHART_PALETTE.length],
      subtitle: formatUSD(c.total_value_usd),
    }));

    if (others.length > 0) {
      const othersTotal = sumMoney(others.map((curr) => curr.total_value_usd));
      segments.push({
        label: "Others",
        value: othersTotal,
        color: "#94A3B8",
        subtitle: formatUSD(othersTotal),
      });
    }

    return ensureDistinctSegmentColors(segments);
  }, [cryptoHoldings, formatUSD]);

  // Top Expense Categories this Month (uses full-month server analytics when available, else paginated active month expenses)
  const topExpenseCategories = useMemo(() => {
    if (analyticsCategoryBreakdown && analyticsCategoryBreakdown.length > 0) {
      return analyticsCategoryBreakdown
        .filter((item) => Number(item.amount) > 0)
        .slice(0, 5)
        .map((item, index) => ({
          category: item.category,
          amount: Number(item.amount) || 0,
          percentage:
            totalMonthExpense > 0
              ? Math.min(100, Math.max(0, Math.round((Number(item.amount) / totalMonthExpense) * 100)))
              : Math.min(100, Math.max(0, Math.round(Number(item.percentage) || 0))),
          color: CHART_PALETTE[index % CHART_PALETTE.length],
        }));
    }

    const catMap = currentMonthExpenses.reduce((acc, curr) => {
      for (const alloc of expandExpenseCategoryAllocations(curr)) {
        const cat = alloc.category || "Other";
        acc[cat] = addMoney(acc[cat] || 0, Number(alloc.amount) || 0);
      }
      return acc;
    }, {} as Record<string, number>);

    return Object.entries(catMap)
      .filter(([, amount]) => amount > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([cat, amount], index) => ({
        category: cat,
        amount,
        percentage:
          totalMonthExpense > 0
            ? Math.min(100, Math.max(0, Math.round((amount / totalMonthExpense) * 100)))
            : 0,
        color: CHART_PALETTE[index % CHART_PALETTE.length],
      }));
  }, [analyticsCategoryBreakdown, currentMonthExpenses, totalMonthExpense]);

  // Combined Recent Activity (Latest 5 items)
  const recentActivities: ActivityItem[] = useMemo(() => {
    const accountLookup = new Map(accounts.map((a) => [a.id, a.name]));

    const expList: ActivityItem[] = expenses.slice(0, 10).map((e) => ({
      id: e.id,
      type: "expense",
      title: formatTransactionDisplay({
        title: e.title,
        notes: e.notes,
        category: e.category || "Expense",
        tags: e.tags,
        direction: "DEBIT",
      }).displayTitle,
      amount: Number(parseExpenseSemantics(e).hasRefund ? parseExpenseSemantics(e).netAmount : e.amount) || 0,
      category: e.category,
      date: e.expense_date,
      accountName: e.account_id ? accountLookup.get(e.account_id) : undefined,
    }));

    const incList: ActivityItem[] = incomes.slice(0, 10).map((i) => ({
      id: i.id,
      type: "income",
      title: formatTransactionDisplay({
        title: i.title,
        notes: i.notes,
        category: i.category || "Income",
        tags: i.tags,
        direction: "CREDIT",
      }).displayTitle,
      amount: i.amount,
      category: i.category,
      date: i.received_date,
      accountName: i.account_id ? accountLookup.get(i.account_id) : undefined,
    }));

    const trfList: ActivityItem[] = transfers.slice(0, 5).map((t) => {
      const fromName = accountLookup.get(t.from_account_id) || "Source";
      const toName = accountLookup.get(t.to_account_id) || "Destination";
      return {
        id: t.id,
        type: "transfer",
        title: `Transfer: ${fromName} → ${toName}`,
        amount: t.amount,
        category: "Transfer",
        date: t.transfer_date,
        accountName: fromName,
        toAccountName: toName,
        notes: t.notes,
      };
    });

    return [...expList, ...incList, ...trfList]
      .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())
      .slice(0, 5);
  }, [expenses, incomes, transfers, accounts]);

  return (
    <div
      className="app-section-scroll flex-1 h-full p-4 sm:p-6 md:p-8 overflow-y-auto transition-colors select-none"
      style={{ backgroundColor: "var(--app-bg)", color: "var(--app-fg)" }}
    >
      {/* Header Bar */}
      <div
        className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-5 sm:pb-6 mb-6 sm:mb-8 border-b border-[var(--app-border)]"
      >
        <div className="space-y-1">
          <div className="flex items-center gap-2 sm:gap-2.5 flex-wrap">
            <h1
              suppressHydrationWarning
              className="text-2xl sm:text-3xl md:text-4xl font-extrabold tracking-tight text-[var(--app-fg)] flex items-center gap-2 flex-wrap"
            >
              <span>
                {greeting}
                {formattedName && formattedName.toLowerCase() !== "user" ? `,` : ""}
              </span>
              {formattedName && formattedName.toLowerCase() !== "user" && (
                <span className="text-[var(--app-accent)]">
                  {formattedName.split(" ")[0]}
                </span>
              )}
            </h1>
          </div>
          <p className="text-xs sm:text-sm text-[var(--app-muted)] font-normal">
            Net worth, asset allocation, and monthly cash flow.
          </p>
        </div>
      </div>

      <div className="max-w-7xl space-y-6 sm:space-y-8">
        {loadError && (
          <div className="p-3.5 rounded-2xl border border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300 text-xs flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2 min-w-0">
              <AlertCircle size={16} className="text-rose-400 shrink-0" />
              <span className="truncate">{loadError}</span>
            </div>
            <Button
              variant="ghost"
              size="xs"
              onClick={() => void fetchDashboardData()}
              className="gap-1.5 shrink-0"
            >
              <RefreshCw size={12} />
              <span>Retry</span>
            </Button>
          </div>
        )}

        {/* HERO CARD: Total Net Worth Card + Integrated Portfolio Asset Allocation */}
        <div
          aria-busy={loading}
          className="rounded-2xl sm:rounded-3xl p-6 sm:p-8 border relative transition-all shadow-sm hover:border-[var(--app-border-hover)]"
          style={{
            backgroundColor: "var(--app-card)",
            borderColor: "var(--app-border)",
            color: "var(--app-fg)",
          }}
        >
          <div className="grid grid-cols-1 xl:grid-cols-12 gap-8 xl:gap-12 items-center relative">
            {/* Left Column: Total Net Worth Summary */}
            <div className="xl:col-span-6 space-y-5 min-w-0">
              {/* Top Label & Segmented Currency View Toggle */}
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs sm:text-sm font-medium text-[var(--app-muted)]">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="font-semibold text-[var(--app-fg)]">
                    {currencyView === "USD" ? "Crypto Net Worth (USD)" : "INR Net Worth"}
                  </span>
                  {currencyView === "INR" ? (
                    <>
                      <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                      <span className="text-xs text-[var(--app-muted)]">
                        {livePortfolioAssets !== null
                          ? valuationPartialFallback
                            ? "Live + cost fallback"
                            : "Live valuation"
                          : (investmentsBreakdown?.total || 0) > 0
                          ? analyticsPending
                            ? "Cost basis (updating live prices…)"
                            : "Cost basis"
                          : totalLiabilities > 0
                          ? "Assets − Liabilities"
                          : "Excludes USD crypto"}
                      </span>
                    </>
                  ) : (
                    <>
                      <span className="w-1.5 h-1.5 rounded-full bg-amber-500" />
                      <span className="text-xs text-[var(--app-muted)]">Binance Spot only (not converted from INR)</span>
                    </>
                  )}
                </div>

                {/* Independent Currency View Toggle: [ ₹ INR | $ USD Crypto ] (No conversion) */}
                <div
                  data-privacy="false"
                  className="flex items-center p-0.5 rounded-lg bg-[var(--app-card-subtle)] border border-[var(--app-border)] text-xs font-mono select-none"
                >
                  <button
                    type="button"
                    aria-pressed={currencyView === "INR"}
                    onClick={() => {
                      setCurrencyView("INR");
                      if (typeof window !== "undefined") {
                        localStorage.setItem("arthax_networth_currency", "INR");
                      }
                    }}
                    className={`px-2.5 py-1 rounded-md text-[11px] font-semibold transition-all cursor-pointer ${
                      currencyView === "INR"
                        ? "bg-[var(--app-card-elevated)] text-emerald-700 dark:text-emerald-400 border border-[var(--app-border)] shadow-xs"
                        : "text-[var(--app-muted)] hover:text-[var(--app-fg)]"
                    }`}
                  >
                    ₹ INR
                  </button>
                  <button
                    type="button"
                    aria-pressed={currencyView === "USD"}
                    onClick={() => {
                      setCurrencyView("USD");
                      if (typeof window !== "undefined") {
                        localStorage.setItem("arthax_networth_currency", "USD");
                      }
                    }}
                    className={`px-2.5 py-1 rounded-md text-[11px] font-semibold transition-all cursor-pointer ${
                      currencyView === "USD"
                        ? "bg-[var(--app-card-elevated)] text-amber-700 dark:text-amber-400 border border-[var(--app-border)] shadow-xs"
                        : "text-[var(--app-muted)] hover:text-[var(--app-fg)]"
                    }`}
                  >
                    $ USD Crypto
                  </button>
                </div>
              </div>

              {/* Massive Metric Amount with Dynamic Sizing & Overflow Protection */}
              <div className="space-y-1 min-w-0">
                <div
                  className={`${netWorthFontSize} font-extrabold tracking-tight font-mono text-[var(--app-fg)] tabular-nums truncate`}
                  title={currencyView === "USD" ? formatUSD(displayedNetWorth) : formatCurrency(displayedNetWorth)}
                >
                  {loading ? (
                    <Skeleton className="h-14 w-64 rounded-xl" />
                  ) : (
                    formattedNetWorth
                  )}
                </div>
                {!loading && lastUpdatedAt && (
                  <div className="text-[11px] text-[var(--app-muted)] font-mono flex items-center gap-1.5">
                    <Clock size={11} className="shrink-0" />
                    <span>
                      {analyticsPending && initialCache ? "Cached • " : ""}
                      {formatLastUpdatedStamp(lastUpdatedAt)}
                    </span>
                  </div>
                )}
              </div>

              {/* Asset & Liability Quick Badges */}
              <div className="grid grid-cols-2 gap-3 pt-1">
                {currencyView === "USD" ? (
                  <>
                    <div
                      className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] transition-colors min-w-0"
                      style={{ backgroundColor: "var(--app-card-subtle)" }}
                    >
                      <div className="text-[11px] uppercase font-mono tracking-wider text-[var(--app-muted)] font-semibold truncate">
                        Crypto Assets (USD)
                      </div>
                      <div
                        className="text-sm sm:text-base font-bold font-mono text-amber-600 dark:text-amber-400 mt-0.5 tabular-nums truncate"
                        title={formatUSD(displayedAssets)}
                      >
                        {loading ? <Skeleton className="h-5 w-20 rounded-md" /> : formatUSD(displayedAssets)}
                      </div>
                    </div>

                    <div
                      className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] transition-colors min-w-0"
                      style={{ backgroundColor: "var(--app-card-subtle)" }}
                    >
                      <div className="text-[11px] uppercase font-mono tracking-wider text-[var(--app-muted)] font-semibold truncate">
                        Spot Liabilities
                      </div>
                      <div
                        className="text-sm sm:text-base font-bold font-mono text-[var(--app-fg)] mt-0.5 tabular-nums truncate"
                        title={formatUSD(displayedLiabilities)}
                      >
                        {loading ? <Skeleton className="h-5 w-20 rounded-md" /> : formatUSD(displayedLiabilities)}
                      </div>
                    </div>
                  </>
                ) : totalLiabilities > 0 ? (
                  <>
                    <div
                      className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] transition-colors min-w-0"
                      style={{ backgroundColor: "var(--app-card-subtle)" }}
                    >
                      <div className="text-[10px] uppercase font-mono tracking-wider text-[var(--app-muted)] font-semibold truncate">
                        Total Assets
                      </div>
                      <div
                        className="text-sm sm:text-base font-bold font-mono text-emerald-600 dark:text-emerald-400 mt-0.5 tabular-nums truncate"
                        title={formatCurrency(totalAssets)}
                      >
                        {loading ? <Skeleton className="h-5 w-20 rounded-md" /> : formatCurrency(totalAssets)}
                      </div>
                    </div>

                    <div
                      className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] transition-colors min-w-0"
                      style={{ backgroundColor: "var(--app-card-subtle)" }}
                    >
                      <div className="text-[10px] uppercase font-mono tracking-wider text-[var(--app-muted)] font-semibold truncate">
                        Total Liabilities
                      </div>
                      <div
                        className="text-sm sm:text-base font-bold font-mono text-rose-600 dark:text-rose-400 mt-0.5 tabular-nums truncate"
                        title={formatCurrency(totalLiabilities)}
                      >
                        {loading ? <Skeleton className="h-5 w-20 rounded-md" /> : formatCurrency(totalLiabilities)}
                      </div>
                    </div>
                  </>
                ) : (
                  <>
                    <div
                      className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] transition-colors min-w-0"
                      style={{ backgroundColor: "var(--app-card-subtle)" }}
                    >
                      <div className="text-[10px] uppercase font-mono tracking-wider text-[var(--app-muted)] font-semibold truncate">
                        Total Assets
                      </div>
                      <div
                        className="text-sm sm:text-base font-bold font-mono text-emerald-600 dark:text-emerald-400 mt-0.5 tabular-nums truncate"
                        title={formatCurrency(totalAssets)}
                      >
                        {loading ? <Skeleton className="h-5 w-20 rounded-md" /> : formatCurrency(totalAssets)}
                      </div>
                    </div>

                    <div
                      className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] transition-colors min-w-0"
                      style={{ backgroundColor: "var(--app-card-subtle)" }}
                    >
                      <div className="text-[10px] uppercase font-mono tracking-wider text-[var(--app-muted)] font-semibold truncate">
                        Active Accounts
                      </div>
                      <div className="text-sm sm:text-base font-bold font-mono text-sky-600 dark:text-sky-400 mt-0.5 tabular-nums truncate">
                        {loading ? (
                          <Skeleton className="h-5 w-16 rounded-md" />
                        ) : (
                          `${accounts.length} ${accounts.length === 1 ? "Account" : "Accounts"}`
                        )}
                      </div>
                    </div>
                  </>
                )}
              </div>

              {/* Sub-Badges Pill Row */}
              <div className="flex flex-wrap items-center gap-2.5 pt-1">
                {loading ? (
                  <Skeleton className="h-5 w-32 rounded-full" />
                ) : currencyView === "INR" ? (
                  <>
                    <Badge variant="success" dot={true}>
                      {liquidPct}% Liquid Assets
                    </Badge>
                    {totalLiabilities > 0 && totalAssets > 0 && (
                      <Badge variant="danger">
                        {Math.round((totalLiabilities / totalAssets) * 100)}% Debt-to-Asset Ratio
                      </Badge>
                    )}
                  </>
                ) : (
                  <>
                    <Badge variant="neutral" dot={true}>
                      {cryptoHoldings.length} {cryptoHoldings.length === 1 ? "Asset" : "Assets"} in Spot
                    </Badge>
                    <Badge variant="neutral">
                      Binance Auto-Sync
                    </Badge>
                  </>
                )}
              </div>
            </div>

            {/* Right Column: Asset Allocation Donut Chart & Color Legend */}
            <div className="xl:col-span-6 min-w-0 flex items-center justify-center xl:justify-end">
              {loading ? (
                <div className="flex items-center justify-center h-48 w-full">
                  <Skeleton className="w-40 h-40 rounded-full" />
                </div>
              ) : (
                <InteractiveDonutChart
                  title={currencyView === "USD" ? "Binance Crypto Allocation" : "Portfolio Asset Allocation"}
                  totalLabel={currencyView === "USD" ? "Crypto Assets (USD)" : "Total Assets"}
                  totalValue={currencyView === "USD" ? displayedAssets : (totalAssets > 0 ? totalAssets : calculatedNetWorth)}
                  segments={currencyView === "USD" ? cryptoDonutSegments : donutSegments}
                  formatter={currencyView === "USD" ? formatUSD : formatCurrency}
                  unitLabel={currencyView === "USD" ? "Coin" : "Class"}
                  align="end"
                  emptyMessage={currencyView === "USD" ? "No cryptocurrency holdings found." : "No asset allocation data available."}
                  emptySubMessage={currencyView === "USD" ? "Sync Binance in the Crypto tab to see your coin breakdown." : "Add bank accounts or cash in hand to see your portfolio breakdown."}
                  icon={<PieChartIcon size={24} className="opacity-50 text-[var(--app-accent)]" />}
                />
              )}
            </div>
          </div>

          {/* Quick Asset Desk Strip */}
          {!loading && (
            <div className="mt-6 pt-5 border-t border-[var(--app-border-subtle)] flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] font-mono uppercase tracking-wider text-[var(--app-muted)] font-semibold">
                Quick Desks
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                {[
                  { id: "allocation", label: "Allocation" },
                  { id: "snapshots", label: "Snapshots" },
                  { id: "wealth-vault", label: "Real Estate & EPF" },
                  { id: "money-insights", label: "Money Insights" },
                  { id: "stocks", label: "Stocks" },
                  { id: "mutual-funds", label: "Mutual Funds" },
                  { id: "bonds", label: "Bonds" },
                  { id: "gold-silver", label: "Bullion" },
                  { id: "forex", label: "Forex USD Desk" },
                  { id: "crypto", label: "Crypto" },
                  { id: "fno", label: "F&O" },
                  { id: "tax", label: "Tax" },
                ].map((desk) => (
                  <button
                    key={desk.id}
                    type="button"
                    onClick={() => onNavigate?.(desk.id)}
                    className="px-2.5 py-1 rounded-lg border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] hover:border-[var(--app-accent-border)] hover:bg-[var(--app-card-hover)] text-[11px] font-semibold text-[var(--app-fg)] transition-all cursor-pointer fintech-focus"
                  >
                    {desk.label}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* QUICK ADD STRIP */}
        {!loading && (
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {[
              { id: "expenses", label: "Add Expense", sub: "Log cashflow", icon: TrendingDown, tone: "text-rose-500" },
              { id: "wealth-vault", label: "Add Asset / Vault", sub: "Property, EPF, PPF", icon: Building2, tone: "text-amber-500" },
              { id: "snapshots", label: "Take Snapshot", sub: "Capture net worth", icon: Camera, tone: "text-emerald-500" },
              { id: "settings", label: "Import Statement", sub: "CSV / PDF / Broker", icon: Upload, tone: "text-sky-500" },
            ].map((qa) => {
              const QaIcon = qa.icon;
              return (
                <button
                  key={qa.id}
                  type="button"
                  onClick={() => onNavigate?.(qa.id)}
                  className="p-3.5 rounded-2xl border border-[var(--app-border)] bg-[var(--app-card)] hover:bg-[var(--app-card-hover)] hover:border-[var(--app-border-hover)] transition-all cursor-pointer flex items-center gap-3 text-left fintech-focus"
                >
                  <div className={`p-2 rounded-xl bg-[var(--app-card-subtle)] border border-[var(--app-border-subtle)] ${qa.tone}`}>
                    <QaIcon size={16} />
                  </div>
                  <div className="min-w-0">
                    <div className="text-xs font-bold text-[var(--app-fg)] truncate">{qa.label}</div>
                    <div className="text-[11px] text-[var(--app-muted)] truncate">{qa.sub}</div>
                  </div>
                </button>
              );
            })}
          </div>
        )}

        {/* GETTING STARTED ONBOARDING CHECKLIST (shown until all 4 steps complete or hidden) */}
        {!loading && !checklistHidden && (() => {
          const steps = [
            {
              id: "acc",
              label: "Add your main bank account",
              done: accounts.length > 0,
              tab: "accounts",
            },
            {
              id: "inc",
              label: "Record this month's income",
              done: incomes.length > 0,
              tab: "income",
            },
            {
              id: "exp",
              label: "Log your monthly expenses",
              done: expenses.length > 0,
              tab: "expenses",
            },
            {
              id: "inv",
              label: "Add an investment or vault holding",
              done: topHoldings.length > 0 || (investmentsBreakdown?.total || 0) > 0,
              tab: "wealth-vault",
            },
          ];
          const doneCount = steps.filter((s) => s.done).length;
          if (doneCount === steps.length) return null;
          return (
            <div
              className="rounded-2xl p-5 border border-[var(--app-border)] space-y-3"
              style={{ backgroundColor: "var(--app-card)" }}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-bold text-[var(--app-fg)]">
                    Getting started ({doneCount}/{steps.length})
                  </h2>
                  <p className="text-xs text-[var(--app-muted)]">
                    Complete these steps to unlock full cashflow, allocation, and runway insights.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setChecklistHidden(true);
                    try {
                      window.localStorage.setItem("arthax_hide_getting_started", "1");
                    } catch {
                      // ignore
                    }
                  }}
                  className="text-xs font-semibold text-[var(--app-muted)] hover:text-[var(--app-fg)] flex items-center gap-1 cursor-pointer"
                >
                  <X size={13} /> Hide checklist
                </button>
              </div>
              <div className="w-full h-1.5 rounded-full bg-[var(--app-track-bg)] overflow-hidden">
                <div
                  className="h-full rounded-full bg-emerald-500 transition-all duration-300"
                  style={{ width: `${Math.round((doneCount / steps.length) * 100)}%` }}
                />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
                {steps.map((step) => (
                  <button
                    key={step.id}
                    type="button"
                    onClick={() => onNavigate?.(step.tab)}
                    className={`p-3 rounded-xl border text-left text-xs flex items-center gap-2.5 transition-all cursor-pointer ${
                      step.done
                        ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                        : "border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] hover:bg-[var(--app-card-hover)] text-[var(--app-fg)]"
                    }`}
                  >
                    <CheckCircle2
                      size={15}
                      className={step.done ? "text-emerald-500 shrink-0" : "text-[var(--app-muted)] opacity-50 shrink-0"}
                    />
                    <span className={step.done ? "line-through opacity-80 font-medium" : "font-semibold"}>
                      {step.label}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          );
        })()}

        {/* MONTHLY FINANCIAL PULSE (3 Key High-Impact Metrics) */}
        {loading ? (
          <div aria-busy="true" className="grid grid-cols-1 sm:grid-cols-3 gap-4 sm:gap-5">
            <StatCardSkeleton />
            <StatCardSkeleton />
            <StatCardSkeleton />
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 sm:gap-5">
            {/* 1. Monthly Inflow */}
            <StatCard
              title="This Month's Inflow"
              value={formatCurrency(totalMonthIncome)}
              icon={<TrendingUp size={16} />}
              iconColor="emerald"
              trend={{
                direction: "up",
                value: `${currentMonthIncomes.length} Inflows`,
                label: "recorded this cycle",
              }}
              onClick={() => onNavigate?.("income")}
            />

            {/* 2. Monthly Outflow */}
            <StatCard
              title="This Month's Spend"
              value={formatCurrency(totalMonthExpense)}
              icon={<TrendingDown size={16} />}
              iconColor="rose"
              trend={{
                direction: "down",
                value: `~${formatCurrency(dailyBurnRate)}/day`,
                label: "daily burn rate",
              }}
              onClick={() => onNavigate?.("expenses")}
            />

            {/* 3. Net Savings Rate */}
            <StatCard
              title="Net Savings & Rate"
              value={
                <span className={netSavings >= 0 ? "text-emerald-400" : "text-rose-400"}>
                  {netSavings >= 0 ? "+" : ""}
                  {formatCurrency(netSavings)}
                </span>
              }
              icon={<PiggyBank size={16} />}
              iconColor="sky"
              subtitle={
                <div className="flex items-center justify-between text-xs font-semibold">
                  <span className="text-[var(--app-muted)]">Savings Rate</span>
                  <span className="font-mono text-emerald-400">
                    {savingsRate !== null ? `${savingsRate}%` : "N/A (no income)"}
                  </span>
                </div>
              }
              progress={{
                value: savingsRate ?? 0,
                color: "#10b981",
              }}
              onClick={() => onNavigate?.("budgets")}
            />
          </div>
        )}

        {/* TWO COLUMN ANALYTICS & INSIGHTS GRID */}
        {/* WEALTH TREND & PLANNING PULSE (Net Worth History, Runway, Budgets, Goals & Recurring) */}
        {!loading && (
          <div className="space-y-6 sm:space-y-8">
            {netWorthHistory.length >= 2 && currencyView === "INR" && (
              <div
                className="rounded-2xl p-5 sm:p-7 border border-[var(--app-border)] transition-all shadow-xs"
                style={{ backgroundColor: "var(--app-card)" }}
              >
                <InteractiveLineChart
                  data={netWorthHistory.map(
                    (pt): LinePoint => ({
                      key: pt.date,
                      label: pt.date.slice(5),
                      fullLabel: pt.date,
                      value: pt.netWorth,
                    })
                  )}
                  type="networth"
                  color="#10b981"
                  gradientId="dashboardNetWorthTrend"
                  title="Net Worth Trajectory"
                  subtitle={`Snapshot trend across last ${netWorthHistory.length} recorded days`}
                  formatter={(v) => formatCurrency(v)}
                />
              </div>
            )}

            {truthMeta && (truthMeta.staleWarnings?.length || truthMeta.degradedSources?.length || truthMeta.dataQualityClassification) && (
              <div
                className="rounded-xl px-4 py-2.5 border border-[var(--app-border)] flex flex-wrap items-center justify-between gap-2 text-xs"
                style={{ backgroundColor: "var(--app-card)" }}
              >
                <div className="flex items-center gap-2">
                  <Badge
                    variant={truthMeta.degradedSources && truthMeta.degradedSources.length > 0 ? "warning" : "success"}
                    size="xs"
                  >
                    {truthMeta.dataQualityClassification || "Verified"}
                  </Badge>
                  <span className="text-[var(--app-muted)]">
                    {truthMeta.staleWarnings && truthMeta.staleWarnings.length > 0
                      ? truthMeta.staleWarnings[0]
                      : truthMeta.degradedSources && truthMeta.degradedSources.length > 0
                      ? `Degraded sources: ${truthMeta.degradedSources.join(", ")}`
                      : "All financial truth sources reconciled"}
                  </span>
                </div>
              </div>
            )}

            {timelineAttr && (timelineAttr.periodComparison || timelineAttr.milestones.length > 0) && (
              <div
                className="rounded-2xl p-4 sm:p-5 border border-[var(--app-border)] flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs"
                style={{ backgroundColor: "var(--app-card)" }}
              >
                <div className="space-y-1">
                  <div className="font-bold text-[var(--app-fg)]">Financial Timeline &amp; Net Worth Attribution</div>
                  <div className="text-[var(--app-muted)]">
                    {timelineAttr.periodComparison
                      ? timelineAttr.periodComparison.explanation
                      : "Track multi-period asset vs liability drivers."}
                  </div>
                </div>
                {timelineAttr.periodComparison && (
                  <div className="flex items-center gap-4 shrink-0 font-mono">
                    <div>
                      <span className="text-[10px] text-[var(--app-muted)] block">Assets Δ</span>
                      <span className={timelineAttr.periodComparison.assetsDelta >= 0 ? "text-emerald-400" : "text-rose-400"}>
                        {formatCurrency(timelineAttr.periodComparison.assetsDelta)}
                      </span>
                    </div>
                    <div>
                      <span className="text-[10px] text-[var(--app-muted)] block">Liabilities Δ</span>
                      <span className={timelineAttr.periodComparison.liabilitiesDelta <= 0 ? "text-emerald-400" : "text-rose-400"}>
                        {formatCurrency(timelineAttr.periodComparison.liabilitiesDelta)}
                      </span>
                    </div>
                  </div>
                )}
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 sm:gap-5">
              {/* 1. Liquidity Runway & Spend Anomalies */}
              <div
                className="rounded-2xl p-5 border border-[var(--app-border)] flex flex-col justify-between gap-3"
                style={{ backgroundColor: "var(--app-card)" }}
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="text-xs font-semibold text-[var(--app-muted)] flex items-center gap-1.5">
                      <ShieldCheck size={14} className="text-emerald-400" />
                      <span>Liquidity Runway</span>
                    </div>
                    <div className="text-2xl font-extrabold font-mono text-[var(--app-fg)] mt-1 tabular-nums">
                      {runwaySummary && Number.isFinite(runwaySummary.runway_months)
                        ? runwaySummary.runway_months >= 900
                          ? "99+ mo"
                          : `${runwaySummary.runway_months.toFixed(1)} mo`
                        : "—"}
                    </div>
                  </div>
                  <Badge
                    variant={
                      !runwaySummary
                        ? "neutral"
                        : runwaySummary.status === "critical"
                        ? "danger"
                        : runwaySummary.status === "caution"
                        ? "warning"
                        : "success"
                    }
                    size="xs"
                  >
                    {!runwaySummary
                      ? "UNAVAILABLE"
                      : runwaySummary.status === "infinite"
                      ? "SURPLUS"
                      : runwaySummary.status.toUpperCase()}
                  </Badge>
                </div>
                <div className="flex items-center justify-between text-[11px] text-[var(--app-muted)] pt-2 border-t border-[var(--app-border-subtle)]">
                  <span>
                    {anomalyCount > 0 ? (
                      <span className="text-amber-700 dark:text-amber-400 font-semibold">{anomalyCount} spend spike{anomalyCount > 1 ? "s" : ""} flagged</span>
                    ) : (
                      <span>No unusual burn spikes</span>
                    )}
                  </span>
                  <button
                    type="button"
                    onClick={() => onNavigate?.("expenses")}
                    className="font-semibold text-[var(--app-accent)] hover:underline cursor-pointer"
                  >
                    Inspect →
                  </button>
                </div>
              </div>

              {/* 2. Monthly Budget Pace */}
              <div
                className="rounded-2xl p-5 border border-[var(--app-border)] flex flex-col justify-between gap-3"
                style={{ backgroundColor: "var(--app-card)" }}
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="text-xs font-semibold text-[var(--app-muted)] flex items-center gap-1.5">
                      <Target size={14} className="text-sky-400" />
                      <span>Budget Discipline</span>
                    </div>
                    <div className="text-2xl font-extrabold font-mono text-[var(--app-fg)] mt-1 tabular-nums">
                      {budgetStatus.length > 0
                        ? `${budgetStatus.filter((b) => !b.isOverBudget).length}/${budgetStatus.length} on track`
                        : "No limits set"}
                    </div>
                  </div>
                  {budgetStatus.some((b) => b.isOverBudget) && (
                    <Badge variant="danger" size="xs">
                      {budgetStatus.filter((b) => b.isOverBudget).length} OVER
                    </Badge>
                  )}
                </div>
                <div className="text-[11px] text-[var(--app-muted)] pt-2 border-t border-[var(--app-border-subtle)] flex items-center justify-between gap-2">
                  <span className="truncate">
                    {budgetStatus.length > 0
                      ? `Top usage: ${[...budgetStatus].sort((a, b) => b.percent - a.percent)[0]?.category} (${Math.round([...budgetStatus].sort((a, b) => b.percent - a.percent)[0]?.percent || 0)}%)`
                      : "Set category budgets to track pace"}
                  </span>
                  <button
                    type="button"
                    onClick={() => onNavigate?.("budgets")}
                    className="font-semibold text-[var(--app-accent)] hover:underline cursor-pointer shrink-0"
                  >
                    Budgets →
                  </button>
                </div>
              </div>

              {/* 3. Financial Goals with On-Track / Off-Track Pacing */}
              <div
                className="rounded-2xl p-5 border border-[var(--app-border)] flex flex-col justify-between gap-3"
                style={{ backgroundColor: "var(--app-card)" }}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-semibold text-[var(--app-muted)] flex items-center gap-1.5">
                      <Sparkles size={14} className="text-amber-400" />
                      <span>Financial Goals</span>
                    </div>
                    {goalsSummary.length === 0 ? (
                      <div className="text-base font-bold text-[var(--app-fg)] mt-1 truncate">
                        Track Savings Milestones
                      </div>
                    ) : (
                      <div className="space-y-2 mt-2">
                        {goalsSummary.slice(0, 2).map((g) => {
                          const pct =
                            g.target_amount > 0
                              ? Math.min(100, Math.round((g.current_amount / g.target_amount) * 100))
                              : 0;
                          const remaining = Math.max(0, g.target_amount - g.current_amount);
                          let monthsLeft = 12;
                          if (g.target_date) {
                            const diffMs = new Date(g.target_date).getTime() - renderNowMs;
                            monthsLeft = Math.max(1, Math.round(diffMs / (30.4375 * 86400000)));
                          }
                          const reqSip = remaining > 0 ? Math.round(remaining / monthsLeft) : 0;
                          const onTrack = pct >= 70 || remaining <= 0;
                          return (
                            <div key={g.id} className="space-y-1">
                              <div className="flex items-center justify-between gap-2 text-xs">
                                <span className="font-bold text-[var(--app-fg)] truncate">
                                  {g.title}
                                </span>
                                <Badge size="xs" variant={onTrack ? "success" : "warning"}>
                                  {onTrack ? "On track" : `₹${formatCompactInr(reqSip)}/mo`}
                                </Badge>
                              </div>
                              <div className="w-full h-1.5 rounded-full bg-[var(--app-track-bg)] overflow-hidden">
                                <div
                                  className={`h-full rounded-full ${
                                    onTrack ? "bg-emerald-500" : "bg-amber-500"
                                  }`}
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
                <div className="text-[11px] text-[var(--app-muted)] pt-2 border-t border-[var(--app-border-subtle)] flex items-center justify-between gap-2">
                  <span className="truncate">
                    {`${goalsSummary.length} active milestone${goalsSummary.length === 1 ? "" : "s"}`}
                  </span>
                  <div className="flex items-center gap-3 shrink-0">
                    <button
                      type="button"
                      onClick={() => onNavigate?.("money-insights")}
                      className="font-semibold text-sky-500 hover:underline cursor-pointer flex items-center gap-1"
                    >
                      <BarChart3 size={11} /> Insights
                    </button>
                    <button
                      type="button"
                      onClick={() => onNavigate?.("goals")}
                      className="font-semibold text-[var(--app-accent)] hover:underline cursor-pointer"
                    >
                      Goals →
                    </button>
                  </div>
                </div>
              </div>
            </div>

            {/* TOP HOLDINGS WITH CATEGORY FILTER PILLS */}
            {topHoldings.length > 0 && (
              <div
                className="rounded-2xl p-5 sm:p-6 border border-[var(--app-border)] space-y-4"
                style={{ backgroundColor: "var(--app-card)" }}
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="text-sm font-bold tracking-tight text-[var(--app-fg)]">
                      Top Holdings
                    </h2>
                    <p className="text-xs text-[var(--app-muted)] mt-0.5">
                      Filter across Real Estate, Equity, Debt, and Commodities
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => onNavigate?.("allocation")}
                    className="text-xs font-semibold text-[var(--app-accent)] hover:underline cursor-pointer"
                  >
                    Allocation &amp; Rebalancing →
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {["All", "Real Estate", "Equity", "Debt", "Commodities"].map((cat) => {
                    const count =
                      cat === "All"
                        ? topHoldings.length
                        : topHoldings.filter((h) => h.category === cat).length;
                    if (cat !== "All" && count === 0) return null;
                    const active = holdingsFilter === cat;
                    return (
                      <button
                        key={cat}
                        type="button"
                        onClick={() => setHoldingsFilter(cat)}
                        className={`px-3 py-1 rounded-full text-xs font-semibold border transition-all cursor-pointer ${
                          active
                            ? "bg-[var(--app-accent)] text-[var(--app-accent-fg)] border-transparent"
                            : "bg-[var(--app-card-subtle)] text-[var(--app-fg)] border-[var(--app-border-subtle)] hover:bg-[var(--app-card-hover)]"
                        }`}
                      >
                        {cat} ({count})
                      </button>
                    );
                  })}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
                  {topHoldings
                    .filter((h) => holdingsFilter === "All" || h.category === holdingsFilter)
                    .slice(0, 5)
                    .map((h) => (
                      <button
                        key={h.id}
                        type="button"
                        onClick={() => onNavigate?.(h.sourceTab)}
                        className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] hover:bg-[var(--app-card-hover)] text-left transition-all cursor-pointer space-y-1"
                      >
                        <div className="text-xs font-bold text-[var(--app-fg)] truncate" title={h.name}>
                          {h.name}
                        </div>
                        <div className="text-[11px] text-[var(--app-muted)] truncate">{h.subType}</div>
                        <div className="text-sm font-extrabold font-mono text-emerald-500 pt-1">
                          ₹{formatCompactInr(h.currentValue)}
                        </div>
                      </button>
                    ))}
                </div>
              </div>
            )}
          </div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 sm:gap-8">
          {/* Left Column: Top Spending Categories Breakdown */}
          <div
            className="lg:col-span-6 rounded-2xl p-5 sm:p-7 border border-[var(--app-border)] transition-all shadow-xs"
            style={{ backgroundColor: "var(--app-card)" }}
          >
            <div className="flex items-center justify-between mb-5">
              <div>
                <h2 className="text-sm font-bold tracking-tight text-[var(--app-fg)]">
                  Top Spending Categories
                </h2>
                <p className="text-xs text-[var(--app-muted)] mt-0.5">
                  Monthly distribution of outflows
                </p>
              </div>
              <button
                type="button"
                onClick={() => onNavigate?.("expenses")}
                className="text-xs font-semibold text-[var(--app-accent)] hover:underline flex items-center gap-1 cursor-pointer"
              >
                <span>View All</span>
                <ChevronRight size={13} />
              </button>
            </div>

            {loading ? (
              <div className="space-y-4 pt-2">
                <Skeleton className="h-4 w-full rounded-md" />
                <Skeleton className="h-4 w-5/6 rounded-md" />
                <Skeleton className="h-4 w-4/6 rounded-md" />
              </div>
            ) : topExpenseCategories.length === 0 ? (
              <EmptyState
                compact={true}
                icon={<Target size={24} />}
                title="No expenses recorded this month"
                description="Log your everyday expenses in the Expenses tab to view dynamic category analytics."
                action={
                  <Button
                    size="xs"
                    variant="subtle"
                    icon={<Plus size={13} />}
                    onClick={() => onNavigate?.("expenses")}
                  >
                    Log an Expense
                  </Button>
                }
              />
            ) : (
              <div className="space-y-4">
                {topExpenseCategories.map((item) => (
                  <div key={item.category} className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs">
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className="w-2.5 h-2.5 rounded-full flex-shrink-0"
                          style={{ backgroundColor: item.color }}
                        />
                        <span className="font-medium text-[var(--app-fg)] truncate">
                          {item.category}
                        </span>
                      </div>
                      <div className="flex items-center gap-2.5 font-mono">
                        <span className="text-[var(--app-muted)]">{item.percentage}%</span>
                        <span className="font-bold text-[var(--app-fg)]">
                          {formatCurrency(item.amount)}
                        </span>
                      </div>
                    </div>
                    {/* Visual Progress Bar */}
                    <div className="w-full h-1.5 rounded-full bg-[var(--app-track-bg)] overflow-hidden">
                      <div
                        className="h-full rounded-full transition-all duration-500"
                        style={{
                          width: `${Math.min(100, Math.max(0, item.percentage))}%`,
                          backgroundColor: item.color,
                        }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Right Column: Connected Accounts & Liquidity Strip */}
          <div
            className="lg:col-span-6 rounded-2xl p-5 sm:p-7 border border-[var(--app-border)] transition-all shadow-xs"
            style={{ backgroundColor: "var(--app-card)" }}
          >
            <div className="flex items-center justify-between mb-5">
              <div>
                <h2 className="text-sm font-bold tracking-tight text-[var(--app-fg)]">
                  Connected Accounts
                </h2>
                <p className="text-xs text-[var(--app-muted)] mt-0.5">
                  {accounts.length} active {accounts.length === 1 ? "holding" : "holdings"}
                </p>
              </div>
              <button
                type="button"
                onClick={() => onNavigate?.("accounts")}
                className="text-xs font-semibold text-[var(--app-accent)] hover:underline flex items-center gap-1 cursor-pointer"
              >
                <span>Manage Accounts</span>
                <ChevronRight size={13} />
              </button>
            </div>

            {loading ? (
              <div className="space-y-3 pt-2">
                <Skeleton className="h-12 w-full rounded-xl" />
                <Skeleton className="h-12 w-full rounded-xl" />
                <Skeleton className="h-12 w-full rounded-xl" />
              </div>
            ) : accounts.length === 0 ? (
              <EmptyState
                compact={true}
                icon={<Landmark size={24} />}
                title="No accounts linked yet"
                description="Connect your bank accounts, credit cards, or cash holdings to activate portfolio tracking."
                action={
                  <Button
                    size="xs"
                    variant="subtle"
                    icon={<Plus size={13} />}
                    onClick={() => onNavigate?.("accounts")}
                  >
                    Add First Account
                  </Button>
                }
              />
            ) : (
              <div className="space-y-2.5">
                {accounts.slice(0, 4).map((acc) => (
                  <button
                    key={acc.id}
                    type="button"
                    onClick={() => onNavigate?.("accounts")}
                    className="w-full text-left flex items-center justify-between p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] transition-all cursor-pointer hover:border-[var(--app-border-hover)] hover:bg-[var(--app-card-hover)] fintech-focus"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="w-9 h-9 rounded-xl overflow-hidden flex-shrink-0 shadow-xs ring-1 ring-black/10 dark:ring-white/15">
                        <BankLogo name={acc.name} size={36} className="!rounded-none" />
                      </div>
                      <div className="min-w-0">
                        <div className="font-bold text-xs text-[var(--app-fg)] truncate">
                          {acc.name}
                        </div>
                        <div className="text-[11px] text-[var(--app-muted)] flex items-center gap-1.5">
                          <span>{isBrokerCashAccount(acc) ? getAccountAllocationLabel(acc) : acc.type}</span>
                          {acc.last_four &&
                            acc.last_four.toUpperCase() !== "CASH" &&
                            /^\d+$/.test(acc.last_four.trim()) && (
                              <>
                                <span>•</span>
                                <span className="font-mono">•••• {acc.last_four}</span>
                              </>
                            )}
                        </div>
                      </div>
                    </div>

                    <div className="text-right flex-shrink-0">
                      <div
                        className={`font-mono font-bold text-xs sm:text-sm tabular-nums ${
                          acc.classification === "liability" ? "text-rose-700 dark:text-rose-400" : "text-[var(--app-fg)]"
                        }`}
                      >
                        {formatCurrency(acc.balance)}
                      </div>
                      <span
                        className={`text-[9px] font-mono uppercase tracking-wider px-1.5 py-0.5 rounded-sm ${
                          acc.classification === "liability"
                            ? "bg-rose-500/10 text-rose-700 dark:text-rose-400"
                            : "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                        }`}
                      >
                        {acc.classification === "liability" ? "Liability" : "Asset"}
                      </span>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* WEALTH INTELLIGENCE & RECONCILIATION PANEL */}
        <WealthIntelligencePanel
          liquidCash={accountBalanceSummary.liquidAssets}
          totalAssets={totalAssets}
          totalLiabilities={totalLiabilities}
          monthlyIncome={totalMonthIncome}
          monthlyExpense={totalMonthExpense}
          investmentsTotal={investmentsBreakdown?.total || 0}
          onRefreshDashboard={() => void fetchDashboardData()}
        />

        {/* RECENT FINANCIAL ACTIVITY FEED */}
        <div
          className="rounded-2xl p-5 sm:p-7 border border-[var(--app-border)] transition-all shadow-xs"
          style={{ backgroundColor: "var(--app-card)" }}
        >
          <div className="flex items-center justify-between mb-5">
            <div>
              <h2 className="text-sm font-bold tracking-tight text-[var(--app-fg)]">
                Recent Financial Activity
              </h2>
              <p className="text-xs text-[var(--app-muted)] mt-0.5">
                Latest transactions across your active holdings
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate?.("ledger")}
              className="flex items-center gap-1.5 text-xs font-bold text-[var(--app-accent)] hover:underline cursor-pointer"
            >
              <span>View All Transactions</span>
              <ArrowRight size={13} />
            </button>
          </div>

          {loading ? (
            <div className="space-y-3 pt-2">
              <Skeleton className="h-10 w-full rounded-xl" />
              <Skeleton className="h-10 w-full rounded-xl" />
              <Skeleton className="h-10 w-full rounded-xl" />
            </div>
          ) : recentActivities.length === 0 ? (
            <EmptyState
              compact={true}
              icon={<Clock size={24} />}
              title="No recent transactions recorded"
              description="Transactions you log in Expenses, Income, or Transfers will appear here in real time."
              action={
                <Button
                  size="xs"
                  variant="subtle"
                  icon={<Plus size={13} />}
                  onClick={() => onNavigate?.("expenses")}
                >
                  Record a Transaction
                </Button>
              }
            />
          ) : (
            <div className="divide-y divide-[var(--app-border-subtle)]">
              {recentActivities.map((act) => {
                const isIncome = act.type === "income";
                const isExpense = act.type === "expense";

                return (
                  <div
                    key={`${act.type}-${act.id}`}
                    className="py-3 sm:py-3.5 flex items-center justify-between gap-3 group transition-colors"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="flex-shrink-0">
                        {isExpense ? (
                          <EntityLogo name={act.title} category={act.category} size={36} />
                        ) : isIncome ? (
                          <div className="w-9 h-9 rounded-xl bg-emerald-500/15 border border-emerald-500/30 text-emerald-400 flex items-center justify-center flex-shrink-0">
                            <TrendingUp size={16} />
                          </div>
                        ) : act.accountName ? (
                          <div className="flex items-center shrink-0">
                            <BankLogo
                              name={act.accountName}
                              size={act.toAccountName ? 24 : 34}
                              className="ring-2 ring-[var(--app-card)] rounded-md relative z-10"
                            />
                            {act.toAccountName && (
                              <BankLogo
                                name={act.toAccountName}
                                size={24}
                                className="-ml-2 ring-2 ring-[var(--app-card)] rounded-md"
                              />
                            )}
                          </div>
                        ) : (
                          <div className="w-9 h-9 rounded-xl bg-sky-500/15 border border-sky-500/30 text-sky-400 flex items-center justify-center flex-shrink-0">
                            <ArrowLeftRight size={16} />
                          </div>
                        )}
                      </div>

                      <div className="min-w-0">
                        <div className="font-semibold text-xs text-[var(--app-fg)] truncate">
                          {act.title}
                        </div>
                        <div className="text-[11px] text-[var(--app-muted)] flex flex-wrap items-center gap-x-2 gap-y-1 mt-0.5">
                          {act.category && (
                            <span className="px-2 py-0.5 rounded-md border text-[10px] font-mono border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)]">
                              {act.category}
                            </span>
                          )}
                          <span>
                            {act.date
                              ? formatDisplayDate(act.date, { includeYear: false })
                              : "—"}
                          </span>
                          {act.accountName && (
                            <>
                              <span>•</span>
                              <span className="inline-flex items-center gap-1.5 min-w-0">
                                <BankLogo name={act.accountName} size={14} />
                                <span className="truncate">{act.accountName}</span>
                                {act.toAccountName && (
                                  <>
                                    <span className="text-sky-400">→</span>
                                    <BankLogo name={act.toAccountName} size={14} />
                                    <span className="truncate">{act.toAccountName}</span>
                                  </>
                                )}
                              </span>
                            </>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="text-right flex-shrink-0">
                      <div
                        className={`font-mono font-bold text-xs sm:text-sm tabular-nums whitespace-nowrap ${
                          isIncome
                            ? "text-emerald-400"
                            : isExpense
                            ? "text-rose-400"
                            : "text-sky-400"
                        }`}
                      >
                        {isIncome ? "+" : isExpense ? "−" : ""}
                        {formatCurrency(act.amount)}
                      </div>
                      <span className="text-[9px] font-mono uppercase tracking-wider text-[var(--app-muted)]">
                        {act.type}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
