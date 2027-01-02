"use client";

import React, { useState, useEffect, useMemo, useCallback, useRef, memo } from "react";
import dynamic from "next/dynamic";
import { addMoney, formatINRFlex as formatINR } from "@/utils/money";
import {
  Trash2,
  X,
  TrendingDown,
  Calendar,
  CreditCard,
  ArrowDownRight,
  Pencil,
  PieChart as PieChartIcon,
  ChevronLeft,
  ChevronRight,
  Flame,
  AlertCircle,
  Sparkles,
  AlertTriangle,
  Store,
  Split,
  Undo2,
  EyeOff,
  ListPlus,
  Copy,
  Plus,
} from "lucide-react";
import { createClient } from "@/utils/supabase/client";
import { EmailStatementStatusBanner, useEmailStatementSync } from "@/components/EmailStatementStatusBanner";
import { useToast } from "@/context/ToastContext";
import { useAuth } from "@/context/AuthContext";
import { getUserCacheKey, CACHE_KEYS } from "@/utils/cacheKeys";
import { formatTransactionDisplay } from "@/utils/transactionDisplay";
import BankLogo from "@/components/BankLogo";
import EntityLogo from "@/components/EntityLogo";
import InteractiveDonutChart, { DonutSegment } from "@/components/charts/InteractiveDonutChart";
import type { LinePoint } from "@/components/charts/InteractiveLineChart";

const InteractiveLineChart = dynamic(() => import("@/components/charts/InteractiveLineChart"));
const ClassificationRulesModal = dynamic(() => import("@/components/ClassificationRulesModal"));
const MerchantsManagerModal = dynamic(() => import("@/components/MerchantsManagerModal"));
import { BUDGET_CATEGORY_COLORS, MASTER_EXPENSE_CATEGORIES, normalizeCategoryName } from "@/utils/budgetUtils";
import { buildDistinctColorMap, getCategoryColor } from "@/utils/chartColors";
import { saveToCache, getFromLocalCache, invalidateAllFinancialCache } from "@/utils/cacheClient";
import {
  ExpenseSplitItem,
  expandExpenseCategoryAllocations,
  getSignedNetExpenseAmount,
  parseExpenseSemantics,
  stripSemanticTags,
} from "@/utils/transactionSemantics";
import {
  getCurrentMonthYear,
  getLocalDateString,
  formatMonthDisplay,
  formatDisplayDate as formatDisplayDateShared,
  formatChartMonthLabels,
  getEarliestDataMonth,
  computeNextMonth,
  computePrevMonth,
} from "@/utils/monthUtils";
import { fetchTransactionsPage, fetchWithNetworkRetry, readJsonSafe, extractApiErrorMessage } from "@/utils/apiClient";
import { useAnalyticsQuery } from "@/hooks/usePortfolioQueries";
import { isFamilyTransfer } from "@/utils/expenseFilter";
import {
  detectRecurringReviewCandidates,
  extractRuleSuggestionFromExpense,
  isNeedsReviewExpense,
  type RecurringReviewCandidate,
} from "@/utils/expenseClassifierHelpers";
import { PageHeader } from "@/components/ui/PageHeader";
import { StatCard } from "@/components/ui/StatCard";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { OptionalFormSection } from "@/components/ui/OptionalFormSection";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { EmptyState } from "@/components/ui/EmptyState";
import { CategoryFilterDropdown } from "@/components/ui/CategoryFilterDropdown";
import { Skeleton, StatCardSkeleton, CardSkeleton } from "@/components/ui/Skeleton";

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

interface AccountItem {
  id: string;
  name: string;
  type: string;
  balance: number;
  last_four?: string;
  classification?: "asset" | "liability";
}

const EXPENSE_CATEGORIES: string[] = [...MASTER_EXPENSE_CATEGORIES];

const CATEGORY_COLORS: Record<string, string> = {
  ...BUDGET_CATEGORY_COLORS,
  // Legacy aliases
  Travel: BUDGET_CATEGORY_COLORS["Travel & Vacations"] || "#6366F1",
  Investments: BUDGET_CATEGORY_COLORS["Investments & Wealth"] || "#22C55E",
  "Personal & Education": BUDGET_CATEGORY_COLORS["Education & Learning"] || "#F97316",
  Other: BUDGET_CATEGORY_COLORS["Other & Contingency"] || "#94A3B8",
};

export default function ExpensesSection() {
  const { user } = useAuth();
  const { showToast } = useToast();

  const redisExpensesKey = getUserCacheKey(user?.id, CACHE_KEYS.EXPENSES);
  const redisAccountsKey = getUserCacheKey(user?.id, CACHE_KEYS.ACCOUNTS);

  // Synchronous Tier 1 & 2 Local Cache load (0ms latency)
  const initialExpenses = useMemo(() => {
    const raw = getFromLocalCache<ExpenseItem[]>(redisExpensesKey) || [];
    return raw.map((item) => ({
      ...item,
      category: normalizeCategoryName(item.category),
    }));
  }, [redisExpensesKey]);

  const initialAccounts = useMemo(() => {
    return getFromLocalCache<AccountItem[]>(redisAccountsKey) || [];
  }, [redisAccountsKey]);

  const [expenses, setExpenses] = useState<ExpenseItem[]>(initialExpenses);
  const [accounts, setAccounts] = useState<AccountItem[]>(initialAccounts);
  const [loading, setLoading] = useState<boolean>(initialExpenses.length === 0);
  const [loadingMore, setLoadingMore] = useState<boolean>(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [totalCount, setTotalCount] = useState<number | null>(null);
  const inFlightRef = useRef<{ accounts: boolean }>({ accounts: false });
  const pendingRefetchRef = useRef<{ accounts: boolean }>({ accounts: false });
  const expensesRequestSeqRef = useRef<number>(0);
  const expensesAbortRef = useRef<AbortController | null>(null);
  const loadedQueryKeyRef = useRef<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Month navigation & Filter states
  const currentMonthYear = useMemo(() => getCurrentMonthYear(), []);
  const [selectedMonthYear, setSelectedMonthYear] = useState<string>(currentMonthYear);
  const [isAllTime, setIsAllTime] = useState<boolean>(false);
  const [searchTerm, setSearchTerm] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [reviewOnly, setReviewOnly] = useState(false);

  const latestQueryRef = useRef({
    isAllTime,
    selectedMonthYear,
    categoryFilter,
    debouncedSearch,
  });
  useEffect(() => {
    latestQueryRef.current = {
      isAllTime,
      selectedMonthYear,
      categoryFilter,
      debouncedSearch,
    };
  }, [isAllTime, selectedMonthYear, categoryFilter, debouncedSearch]);

  const { data: analyticsData } = useAnalyticsQuery(currentMonthYear);

  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedSearch(searchTerm.trim());
    }, 250);
    return () => clearTimeout(t);
  }, [searchTerm]);

  // Add / Edit Modal state
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingExpense, setEditingExpense] = useState<ExpenseItem | null>(null);

  // Form Fields
  const [title, setTitle] = useState("");
  const [amount, setAmount] = useState("");
  const [category, setCategory] = useState("Food & Dining");
  const [expenseDate, setExpenseDate] = useState(() => getLocalDateString(new Date(), "Asia/Kolkata"));
  const [accountId, setAccountId] = useState<string>("");
  const [notes, setNotes] = useState("");
  const [tagsInput, setTagsInput] = useState("");
  const [rememberRule, setRememberRule] = useState(false);
  const [ruleField, setRuleField] = useState<"UPI_VPA" | "NARATION_CONTAINS">("UPI_VPA");
  const [rulePattern, setRulePattern] = useState("");
  const [dismissedCandidateKeys, setDismissedCandidateKeys] = useState<Set<string>>(new Set());
  const [candidateCategoryOverrides, setCandidateCategoryOverrides] = useState<Record<string, string>>({});
  const [applyingCandidateKey, setApplyingCandidateKey] = useState<string | null>(null);
  const [rawAnomalousIds, setRawAnomalousIds] = useState<Set<string>>(new Set());
  const [rawAnomalousReasons, setRawAnomalousReasons] = useState<Record<string, { reason?: string; type?: string }>>({});
  const anomalousIds = useMemo(
    () => (expenses.length < 4 ? new Set<string>() : rawAnomalousIds),
    [expenses.length, rawAnomalousIds]
  );
  const anomalousReasons = useMemo(
    () => (expenses.length < 4 ? {} : rawAnomalousReasons),
    [expenses.length, rawAnomalousReasons]
  );
  const [isRulesOpen, setIsRulesOpen] = useState(false);
  const [isMerchantsOpen, setIsMerchantsOpen] = useState(false);
  const [recentRefundIncomes, setRecentRefundIncomes] = useState<
    Array<{ id: string; title: string; amount: number; category: string; received_date: string }>
  >([]);
  const [isSplitMode, setIsSplitMode] = useState(false);
  const [splitItems, setSplitItems] = useState<Array<{ category: string; amount: string }>>([]);
  const [refundAmountInput, setRefundAmountInput] = useState("");
  const [refundIncomeId, setRefundIncomeId] = useState("");
  const [excludeFromCashflow, setExcludeFromCashflow] = useState(false);
  const [preservedSystemTags, setPreservedSystemTags] = useState<string[]>([]);
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; title: string } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [isBulkOpen, setIsBulkOpen] = useState(false);
  const [bulkAccountId, setBulkAccountId] = useState("");
  const [bulkRows, setBulkRows] = useState<
    Array<{ id: string; title: string; amount: string; category: string; date: string; notes: string }>
  >(() => [
    {
      id: "row-1",
      title: "",
      amount: "",
      category: EXPENSE_CATEGORIES[0],
      date: getLocalDateString(new Date(), "Asia/Kolkata"),
      notes: "",
    },
  ]);
  const [bulkSubmitting, setBulkSubmitting] = useState(false);
  const isMountedRef = useRef<boolean>(true);
  const activeUserIdRef = useRef<string | null>(user?.id ?? null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const [serverEarliestMonth, setServerEarliestMonth] = useState<string | null>(null);
  const [trackedUserId, setTrackedUserId] = useState<string | null>(user?.id ?? null);
  if (trackedUserId !== (user?.id ?? null)) {
    setTrackedUserId(user?.id ?? null);
    setServerEarliestMonth(null);
    if (!user) {
      setExpenses([]);
      setAccounts([]);
      setRawAnomalousIds(new Set());
      setRawAnomalousReasons({});
    }
  }

  useEffect(() => {
    activeUserIdRef.current = user?.id ?? null;
  }, [user]);

  // Earliest data month (includes DB-wide earliest month so paginated month views can step back when older data exists)
  const earliestMonthYear = useMemo(() => {
    const dates = [
      ...(serverEarliestMonth ? [serverEarliestMonth] : []),
      ...expenses.map((e) => e.expense_date),
    ].filter(Boolean);
    return getEarliestDataMonth(dates, currentMonthYear);
  }, [serverEarliestMonth, expenses, currentMonthYear]);

  const canGoPrev = useMemo(() => {
    if (isAllTime) return false;
    return selectedMonthYear > earliestMonthYear;
  }, [selectedMonthYear, earliestMonthYear, isAllTime]);

  const canGoNext = useMemo(() => {
    if (isAllTime) return false;
    return selectedMonthYear < currentMonthYear;
  }, [selectedMonthYear, currentMonthYear, isAllTime]);

  const isCurrentMonth = selectedMonthYear === currentMonthYear;

  const monthDisplayTitle = useMemo(() => {
    if (isAllTime) return "All Time Cumulative";
    return formatMonthDisplay(selectedMonthYear);
  }, [selectedMonthYear, isAllTime]);

  const handlePrevMonth = () => {
    if (!canGoPrev) return;
    setIsAllTime(false);
    setSelectedMonthYear((prev) => computePrevMonth(prev, earliestMonthYear));
  };

  const handleNextMonth = () => {
    if (!canGoNext) return;
    setIsAllTime(false);
    setSelectedMonthYear((prev) => computeNextMonth(prev, currentMonthYear));
  };

  const handleResetToCurrentMonth = () => {
    setIsAllTime(false);
    setSelectedMonthYear(currentMonthYear);
  };


  const formatDisplayDate = (dStr: string) => {
    if (!dStr) return "";
    try {
      const parts = dStr.split("-");
      if (parts.length !== 3) return dStr;
      const y = parseInt(parts[0], 10);
      const m = parseInt(parts[1], 10);
      const d = parseInt(parts[2], 10);
      if (isNaN(y) || isNaN(m) || isNaN(d)) return dStr;

      const isToday = dStr === getLocalDateString(new Date(), "Asia/Kolkata");
      const formatted = formatDisplayDateShared(dStr);

      return isToday ? `Today, ${formatDisplayDateShared(dStr, { includeYear: false })}` : formatted;
    } catch {
      return dStr;
    }
  };

  const getDateDetails = (dStr: string) => {
    if (!dStr) return { dateStr: "", weekday: "", badge: null as "today" | "yesterday" | null };
    try {
      const parts = dStr.split("-");
      if (parts.length !== 3) return { dateStr: dStr, weekday: "", badge: null };
      const y = parseInt(parts[0], 10);
      const m = parseInt(parts[1], 10);
      const d = parseInt(parts[2], 10);
      if (isNaN(y) || isNaN(m) || isNaN(d)) return { dateStr: dStr, weekday: "", badge: null };

      const todayStr = getLocalDateString(new Date(), "Asia/Kolkata");
      const [ty, tm, td] = todayStr.split("-").map(Number);
      const yesterdayStr = new Date(Date.UTC(ty, tm - 1, td - 1)).toISOString().slice(0, 10);
      const currentIstYear = Number(todayStr.slice(0, 4));

      let badge: "today" | "yesterday" | null = null;
      if (dStr === todayStr) badge = "today";
      else if (dStr === yesterdayStr) badge = "yesterday";

      const dateStr = formatDisplayDateShared(dStr, { includeYear: y !== currentIstYear });
      const targetUtc = new Date(Date.UTC(y, m - 1, d));
      const weekday = new Intl.DateTimeFormat("en-IN", { timeZone: "UTC", weekday: "short" }).format(targetUtc);

      return { dateStr, weekday, badge };
    } catch {
      return { dateStr: dStr, weekday: "", badge: null };
    }
  };

  // 1. Fetch Accounts for linking
  const fetchAccounts = useCallback(async (skipCache: boolean = false) => {
    if (!user) return;
    const reqUserId = user.id;
    if (inFlightRef.current.accounts) {
      pendingRefetchRef.current.accounts = true;
      return;
    }
    inFlightRef.current.accounts = true;

    let shouldBypassCache = skipCache;
    try {
      await Promise.resolve();
      if (!isMountedRef.current || activeUserIdRef.current !== reqUserId) return;

      let keepFetching = true;
      while (keepFetching) {
        keepFetching = false;
        if (!shouldBypassCache) {
          const cached = getFromLocalCache<AccountItem[]>(redisAccountsKey);
          if (cached && Array.isArray(cached) && cached.length > 0) {
            setAccounts(cached);
          }
        }

        const res = await fetchWithNetworkRetry("/api/v1/accounts");
        const json = await readJsonSafe<{ success?: boolean; data?: Array<Record<string, unknown>> }>(res);

        if (!isMountedRef.current || activeUserIdRef.current !== reqUserId) return;

        if (!res.ok || !json?.success || !Array.isArray(json.data)) {
          setErrorMsg((prev) => prev || "Unable to load linked accounts.");
        } else {
          const mapped: AccountItem[] = json.data
            .map((a) => {
              const name = String(a.name || "");
              const type = String(a.type || "Savings Account");
              const rawClass = a.classification as "asset" | "liability" | undefined;
              return {
                id: String(a.id),
                name,
                type,
                classification:
                  rawClass ||
                  (type.toLowerCase().includes("credit") ||
                  name.toLowerCase().includes("credit") ||
                  type.toLowerCase().includes("loan")
                    ? "liability"
                    : "asset"),
                balance: Number(a.balance) || 0,
                last_four: a.last_four ? String(a.last_four) : undefined,
              };
            })
            .sort((a, b) => a.name.localeCompare(b.name));
          setAccounts(mapped);
          saveToCache(redisAccountsKey, mapped, 3600);
        }

        if (pendingRefetchRef.current.accounts && isMountedRef.current && activeUserIdRef.current === reqUserId) {
          pendingRefetchRef.current.accounts = false;
          shouldBypassCache = true;
          keepFetching = true;
        }
      }
    } catch {
      if (isMountedRef.current && activeUserIdRef.current === reqUserId) {
        setErrorMsg((prev) => prev || "Unable to load linked accounts.");
      }
    } finally {
      inFlightRef.current.accounts = false;
      pendingRefetchRef.current.accounts = false;
    }
  }, [user, redisAccountsKey]);

  const mapRawExpenses = useCallback((rows: Record<string, unknown>[]): ExpenseItem[] => {
    return rows.map((item) => ({
      id: String(item.id),
      title: String(item.title || ""),
      amount: Number(item.amount) || 0,
      category: normalizeCategoryName(String(item.category || "Other")),
      account_id: item.account_id ? String(item.account_id) : null,
      expense_date: String(item.expense_date || item.date || ""),
      notes: item.notes ? String(item.notes) : null,
      tags: Array.isArray(item.tags) ? (item.tags as string[]) : [],
      created_at: item.created_at ? String(item.created_at) : undefined,
    }));
  }, []);

  // 2. Fetch Expenses (paginated window: 100 rows per page + server filters)
  const fetchExpenses = useCallback(async (skipCache: boolean = false) => {
    if (!user) return;
    const reqUserId = user.id;
    const reqId = ++expensesRequestSeqRef.current;
    expensesAbortRef.current?.abort();
    const controller = new AbortController();
    expensesAbortRef.current = controller;

    const {
      isAllTime: queryAllTime,
      selectedMonthYear: queryMonthYear,
      categoryFilter: queryCategory,
      debouncedSearch: querySearch,
    } = latestQueryRef.current;
    const queryKey = `${reqUserId}|${queryAllTime ? "all" : queryMonthYear}|${queryCategory}|${querySearch}`;
    const isQueryTransition = loadedQueryKeyRef.current !== queryKey;
    const isDefaultQuery =
      !queryAllTime && queryMonthYear === currentMonthYear && queryCategory === "all" && !querySearch;
    const shouldBypassCache = skipCache || !isDefaultQuery;

    try {
      await Promise.resolve();
      if (
        controller.signal.aborted ||
        reqId !== expensesRequestSeqRef.current ||
        !isMountedRef.current ||
        activeUserIdRef.current !== reqUserId
      ) {
        return;
      }
      setErrorMsg(null);

      let servedFromCache = false;
      if (!shouldBypassCache) {
        const cached = getFromLocalCache<ExpenseItem[]>(redisExpensesKey);
        if (cached && Array.isArray(cached) && cached.length > 0) {
          setExpenses(cached);
          setLoading(false);
          servedFromCache = true;
        }
      }
      if (isQueryTransition && !servedFromCache) {
        setLoading(true);
        setNextCursor(null);
        setTotalCount(null);
      }

      const expRes = await fetchTransactionsPage<Record<string, unknown>>({
        type: "expense",
        limit: 100,
        month: queryAllTime ? undefined : queryMonthYear,
        category: queryCategory !== "all" ? queryCategory : undefined,
        search: querySearch || undefined,
        signal: controller.signal,
      });

      if (
        controller.signal.aborted ||
        reqId !== expensesRequestSeqRef.current ||
        !isMountedRef.current ||
        activeUserIdRef.current !== reqUserId
      ) {
        return;
      }

      if (!expRes.ok) {
        setErrorMsg("Unable to retrieve expense records. Please try again.");
      } else {
        const mapped = mapRawExpenses(expRes.data);
        loadedQueryKeyRef.current = queryKey;
        setExpenses(mapped);
        setNextCursor(expRes.nextCursor);
        setTotalCount(typeof expRes.total === "number" ? expRes.total : null);
        if ("earliestMonth" in expRes) {
          setServerEarliestMonth(expRes.earliestMonth ?? null);
        }
        if (isDefaultQuery) {
          saveToCache(redisExpensesKey, mapped, 3600);
        }
      }
    } catch (err) {
      if (
        controller.signal.aborted ||
        (err instanceof DOMException && err.name === "AbortError") ||
        reqId !== expensesRequestSeqRef.current
      ) {
        return;
      }
      if (isMountedRef.current && activeUserIdRef.current === reqUserId) {
        setErrorMsg("Unable to load expenses.");
      }
    } finally {
      if (expensesAbortRef.current === controller) {
        expensesAbortRef.current = null;
      }
      if (
        reqId === expensesRequestSeqRef.current &&
        isMountedRef.current &&
        activeUserIdRef.current === reqUserId
      ) {
        setLoading(false);
      }
    }
  }, [user, redisExpensesKey, currentMonthYear, mapRawExpenses]);

  const loadMoreExpenses = useCallback(async () => {
    if (!user || !nextCursor || loadingMore) return;
    const seqAtStart = expensesRequestSeqRef.current;
    const {
      isAllTime: queryAllTime,
      selectedMonthYear: queryMonthYear,
      categoryFilter: queryCategory,
      debouncedSearch: querySearch,
    } = latestQueryRef.current;
    setLoadingMore(true);
    try {
      const res = await fetchTransactionsPage<Record<string, unknown>>({
        type: "expense",
        limit: 100,
        cursor: nextCursor,
        month: queryAllTime ? undefined : queryMonthYear,
        category: queryCategory !== "all" ? queryCategory : undefined,
        search: querySearch || undefined,
      });
      if (
        seqAtStart !== expensesRequestSeqRef.current ||
        !isMountedRef.current ||
        activeUserIdRef.current !== user.id
      ) {
        return;
      }
      if (!res.ok) {
        showToast("Load More Failed", res.error, "error");
        return;
      }
      const nextRows = mapRawExpenses(res.data);
      setExpenses((prev) => {
        const seen = new Set(prev.map((p) => p.id));
        const merged = [...prev];
        for (const r of nextRows) {
          if (!seen.has(r.id)) {
            seen.add(r.id);
            merged.push(r);
          }
        }
        return merged;
      });
      setNextCursor(res.nextCursor);
    } finally {
      if (isMountedRef.current) setLoadingMore(false);
    }
  }, [user, nextCursor, loadingMore, mapRawExpenses, showToast]);

  useEffect(() => {
    if (!user) return;
    const initTimer = setTimeout(() => {
      void fetchExpenses();
    }, 0);
    return () => {
      clearTimeout(initTimer);
    };
  }, [user, isAllTime, selectedMonthYear, categoryFilter, debouncedSearch, fetchExpenses]);

  useEffect(() => {
    if (!user) return;
    const initTimer = setTimeout(() => {
      void fetchAccounts();
    }, 0);

    let expTimer: ReturnType<typeof setTimeout> | null = null;
    let accTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleExpensesRefresh = () => {
      if (expTimer) clearTimeout(expTimer);
      expTimer = setTimeout(() => {
        expTimer = null;
        fetchExpenses(true);
      }, 350);
    };
    const scheduleAccountsRefresh = () => {
      if (accTimer) clearTimeout(accTimer);
      accTimer = setTimeout(() => {
        accTimer = null;
        fetchAccounts(true);
      }, 350);
    };

    const supabase = createClient();
    const channel = supabase
      .channel(`realtime-expenses-${user.id}`)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "expenses",
          filter: `user_id=eq.${user.id}`,
        },
        scheduleExpensesRefresh
      )
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "accounts",
          filter: `user_id=eq.${user.id}`,
        },
        scheduleAccountsRefresh
      )
      .subscribe();

    return () => {
      clearTimeout(initTimer);
      if (expTimer) clearTimeout(expTimer);
      if (accTimer) clearTimeout(accTimer);
      expensesAbortRef.current?.abort();
      supabase.removeChannel(channel);
    };
  }, [user, fetchExpenses, fetchAccounts]);

  // Synchronize expenses whenever another section modifies financial data
  useEffect(() => {
    const handleDataUpdated = () => {
      fetchExpenses(true);
      fetchAccounts(true);
    };
    if (typeof window !== "undefined") {
      window.addEventListener("arthax:financial_data_updated", handleDataUpdated);
    }
    return () => {
      if (typeof window !== "undefined") {
        window.removeEventListener("arthax:financial_data_updated", handleDataUpdated);
      }
    };
  }, [fetchExpenses, fetchAccounts]);

  const emailSync = useEmailStatementSync({
    scope: "accounts",
    autoSyncIfStale: true,
    onSynced: async () => {
      await fetchExpenses(true);
      await fetchAccounts(true);
    },
  });

  const loadRecentRefundIncomes = useCallback(async () => {
    if (!user) return;
    try {
      const res = await fetchWithNetworkRetry("/api/v1/transactions?type=income&limit=40");
      const json = await readJsonSafe<{ success?: boolean; data?: Array<Record<string, unknown>> }>(res);
      if (res.ok && json?.success && Array.isArray(json.data) && isMountedRef.current) {
        const mapped = json.data.map((r) => ({
          id: String(r.id),
          title: String(r.title || "Inflow"),
          amount: Number(r.amount) || 0,
          category: String(r.category || "Other"),
          received_date: String(r.received_date || r.date || ""),
        }));
        mapped.sort((a, b) => {
          const aRefund = /refund|cashback|reimb/i.test(`${a.title} ${a.category}`) ? 0 : 1;
          const bRefund = /refund|cashback|reimb/i.test(`${b.title} ${b.category}`) ? 0 : 1;
          return aRefund - bRefund;
        });
        setRecentRefundIncomes(mapped);
      }
    } catch {
      // Non-blocking optional picker list
    }
  }, [user]);


  const openEditModal = useCallback((item: ExpenseItem) => {
    const sem = parseExpenseSemantics(item);
    const rawTags = Array.isArray(item.tags) ? item.tags : [];
    const internalKeep = rawTags.filter(
      (t) => t === "statement_import" || t === "gmail_alert" || t === "verified" || t === "family" || t === "family_support" || t.startsWith("family_member:")
    );
    const userEditableTags = stripSemanticTags(rawTags).filter((t) => !internalKeep.includes(t));

    setEditingExpense(item);
    setTitle(item.title);
    setAmount(item.amount.toString());
    setCategory(item.category);
    setExpenseDate(item.expense_date);
    setAccountId(item.account_id || "");
    setNotes(item.notes || "");
    setTagsInput(userEditableTags.join(", "));
    setPreservedSystemTags(internalKeep);
    setIsSplitMode(sem.hasSplits);
    setSplitItems(
      sem.hasSplits
        ? sem.splits.map((s) => ({ category: s.category, amount: String(s.amount) }))
        : []
    );
    setRefundAmountInput(sem.refundAmount > 0 ? String(sem.refundAmount) : "");
    setRefundIncomeId(sem.refundIncomeId || "");
    setExcludeFromCashflow(sem.excludeFromCashflow);
    const suggestion = extractRuleSuggestionFromExpense(item);
    if (suggestion) {
      setRuleField(suggestion.matchField);
      setRulePattern(suggestion.matchPattern);
      setRememberRule(isNeedsReviewExpense(item));
    } else {
      setRuleField("NARATION_CONTAINS");
      setRulePattern("");
      setRememberRule(false);
    }
    void loadRecentRefundIncomes();
    setIsModalOpen(true);
  }, [loadRecentRefundIncomes]);

  const parseTagsInput = (raw: string): string[] =>
    Array.from(
      new Set(
        raw
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean)
      )
    );

  const handleSubmitExpense = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || submitting || !editingExpense) return;
    const parsedAmount = parseFloat(amount);
    if (!title.trim() || !Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      showToast("Invalid Expense Input", "Please enter a valid expense title and an amount greater than ₹0.", "warning");
      return;
    }

    let resolvedSplits: ExpenseSplitItem[] = [];
    if (isSplitMode) {
      resolvedSplits = splitItems
        .map((row) => ({
          category: row.category,
          amount: Math.round((parseFloat(row.amount) || 0) * 100) / 100,
        }))
        .filter((row) => row.category && row.amount > 0);
      if (resolvedSplits.length < 2) {
        showToast("Split Incomplete", "Add at least 2 positive category splits or turn off Split mode.", "warning");
        return;
      }
      const splitTotal = Math.round(resolvedSplits.reduce((sum, s) => sum + s.amount, 0) * 100) / 100;
      if (Math.abs(splitTotal - parsedAmount) > 0.05) {
        showToast(
          "Split Sum Mismatch",
          `Split amounts (${formatINR(splitTotal)}) must equal expense total (${formatINR(parsedAmount)}).`,
          "warning"
        );
        return;
      }
    }

    const trimmedRefund = refundAmountInput.trim();
    const parsedRefund = trimmedRefund ? Number(trimmedRefund) : 0;
    if (trimmedRefund && (!Number.isFinite(parsedRefund) || parsedRefund < 0)) {
      showToast("Invalid Refund Offset", "Refund offset must be ₹0 or greater.", "warning");
      return;
    }
    if (parsedRefund > parsedAmount) {
      showToast("Invalid Refund Offset", "Refund offset cannot exceed the expense amount.", "warning");
      return;
    }

    setSubmitting(true);
    setErrorMsg(null);
    const affectedMonth = expenseDate.slice(0, 7);

    try {
      const parsedTags = Array.from(new Set([...preservedSystemTags, ...parseTagsInput(tagsInput)]));
      const primaryCategory = isSplitMode && resolvedSplits[0] ? resolvedSplits[0].category : category;
      const res = await fetch("/api/v1/transactions", {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": `exp-upd-${editingExpense.id}-${Date.now()}`,
        },
        body: JSON.stringify({
          id: editingExpense.id,
          type: "expense",
          title: title.trim(),
          amount: parsedAmount,
          category: primaryCategory,
          account_id: accountId || null,
          date: expenseDate,
          notes: notes.trim() || null,
          tags: parsedTags,
          exclude_from_cashflow: excludeFromCashflow,
          refund_amount: parsedRefund,
          refund_income_id: refundIncomeId || null,
          splits: isSplitMode ? resolvedSplits : [],
        }),
      });
      const json = await readJsonSafe(res);

      if (!res.ok || !json?.success) {
        showToast("Expense Update Failed", extractApiErrorMessage(json, "Failed to update record."), "error");
      } else {
        let ruleSaved = false;
        let ruleFailed = false;
        if (rememberRule && rulePattern.trim().length >= 2) {
          try {
            const ruleRes = await fetch("/api/v1/transactions/rules", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                match_field: ruleField,
                match_pattern: rulePattern.trim(),
                assigned_category: primaryCategory,
                assigned_type: "EXPENSE",
              }),
            });
            ruleSaved = ruleRes.ok;
            if (!ruleRes.ok) ruleFailed = true;
          } catch {
            ruleFailed = true;
          }
        }
        showToast(
          ruleSaved ? "Expense Updated & Rule Saved" : ruleFailed ? "Expense Updated (Rule Not Saved)" : "Expense Updated",
          ruleSaved
            ? `${title.trim()} updated and future "${rulePattern.trim()}" transactions will auto-categorize as ${primaryCategory}.`
            : ruleFailed
            ? `${title.trim()} was updated, but saving the auto-categorization rule failed.`
            : `${title.trim()} (${formatINR(parsedAmount)}) updated and balances reconciled.`,
          ruleFailed ? "warning" : "success"
        );
        setIsModalOpen(false);
        await invalidateAllFinancialCache(user.id, { monthPrefixes: [affectedMonth] });
        await fetchExpenses(true);
        await fetchAccounts(true);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Failed to update expense.";
      showToast("Expense Operation Failed", msg, "error");
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmDeleteExpense = async () => {
    if (!user || !deleteTarget || deleting) return;
    setDeleting(true);

    try {
      const res = await fetch(
        `/api/v1/transactions?id=${encodeURIComponent(deleteTarget.id)}&type=expense`,
        { method: "DELETE" }
      );
      const json = await readJsonSafe(res);

      if (!res.ok || !json?.success) {
        showToast("Expense Deletion Failed", extractApiErrorMessage(json, "Could not delete expense."), "error");
      } else {
        const matched = expenses.find((e) => e.id === deleteTarget.id);
        const affectedMonth = matched?.expense_date?.slice(0, 7);
        showToast("Expense Deleted", `"${deleteTarget.title}" removed and account balance restored.`, "info");
        setDeleteTarget(null);
        await invalidateAllFinancialCache(user.id, {
          monthPrefixes: affectedMonth ? [affectedMonth] : undefined,
        });
        await fetchExpenses(true);
        await fetchAccounts(true);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Failed to remove expense.";
      showToast("Expense Deletion Failed", msg, "error");
    } finally {
      setDeleting(false);
    }
  };

  const handleApplyRecurringCandidate = async (candidate: RecurringReviewCandidate) => {
    if (!user) return;
    const chosenCategory = candidateCategoryOverrides[candidate.key] || candidate.suggestedCategory;
    setApplyingCandidateKey(candidate.key);
    try {
      const ruleRes = await fetch("/api/v1/transactions/rules", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          match_field: candidate.matchField,
          match_pattern: candidate.matchPattern,
          assigned_category: chosenCategory,
          assigned_type: "EXPENSE",
          ...(candidate.expenseIds.length > 0 ? { expense_ids: candidate.expenseIds.slice(0, 200) } : {}),
        }),
      });
      if (!ruleRes.ok) {
        const ruleJson = await readJsonSafe(ruleRes);
        showToast("Rule Save Failed", extractApiErrorMessage(ruleJson, "Could not apply recurring category rule."), "error");
        return;
      }

      showToast(
        "Recurring Payee Categorized",
        `${candidate.count} transactions for "${candidate.displayName}" & all future imports set to ${chosenCategory}.`,
        "success"
      );
      await invalidateAllFinancialCache(user.id);
      await fetchExpenses(true);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Could not apply recurring category rule.";
      showToast("Operation Failed", msg, "error");
    } finally {
      setApplyingCandidateKey(null);
    }
  };

  // Count of items in active time window that still need categorization review
  const needsReviewCount = useMemo(() => {
    return expenses.filter((item) => {
      if (!isAllTime && (!item.expense_date || !item.expense_date.startsWith(selectedMonthYear))) {
        return false;
      }
      return isNeedsReviewExpense(item);
    }).length;
  }, [expenses, isAllTime, selectedMonthYear]);

  // Recurring uncategorized / P2P payees detected across months (e.g., rent to a person, regular local shop)
  const recurringCandidates = useMemo(() => {
    return detectRecurringReviewCandidates(expenses).filter(
      (c) => !dismissedCandidateKeys.has(c.key)
    );
  }, [expenses, dismissedCandidateKeys]);

  // Filter displayed expenses by month and search/category filters
  const displayedExpenses = useMemo(() => {
    return expenses.filter((item) => {
      // 1. Month filter
      if (!isAllTime) {
        if (!item.expense_date || !item.expense_date.startsWith(selectedMonthYear)) {
          return false;
        }
      }

      // 2. Needs Review quick filter
      if (reviewOnly && !isNeedsReviewExpense(item)) {
        return false;
      }

      // 3. Category filter
      if (categoryFilter !== "all" && item.category !== categoryFilter) {
        return false;
      }

      // 4. Search query
      if (searchTerm.trim()) {
        const q = searchTerm.toLowerCase();
        const matchesTitle = item.title.toLowerCase().includes(q);
        const matchesNote = item.notes?.toLowerCase().includes(q);
        const matchesCategory = item.category.toLowerCase().includes(q);
        const matchesTags = Array.isArray(item.tags) && item.tags.some((t) => t.toLowerCase().includes(q));
        if (!matchesTitle && !matchesNote && !matchesCategory && !matchesTags) return false;
      }

      return true;
    });
  }, [expenses, isAllTime, selectedMonthYear, reviewOnly, categoryFilter, searchTerm]);

  // Aggregate Metrics for Displayed Month (Split, Refund & Exclusion Aware)
  const totalExpenses = useMemo(() => {
    return displayedExpenses.reduce((acc, curr) => acc + Math.max(0, getSignedNetExpenseAmount(curr)), 0);
  }, [displayedExpenses]);

  const categoryTotals = useMemo(() => {
    const acc: Record<string, number> = {};
    displayedExpenses.forEach((item) => {
      for (const alloc of expandExpenseCategoryAllocations(item)) {
        acc[alloc.category] = (acc[alloc.category] || 0) + alloc.amount;
      }
    });
    return acc;
  }, [displayedExpenses]);

  const topCategoryEntry = useMemo(() => {
    const entries = Object.entries(categoryTotals);
    if (entries.length === 0) return null;
    return entries.sort((a, b) => b[1] - a[1])[0];
  }, [categoryTotals]);

  const averageExpense = useMemo(() => {
    const active = displayedExpenses.filter((e) => !parseExpenseSemantics(e).excludeFromCashflow);
    if (active.length === 0) return 0;
    return totalExpenses / active.length;
  }, [displayedExpenses, totalExpenses]);

  const maxExpense = useMemo(() => {
    if (displayedExpenses.length === 0) return 0;
    return Math.max(...displayedExpenses.map((e) => Math.max(0, getSignedNetExpenseAmount(e))));
  }, [displayedExpenses]);

  const dailyBurnRate = useMemo(() => {
    if (displayedExpenses.length === 0) return 0;
    let elapsedDays = 30;
    if (isAllTime) {
      const uniqueDays = new Set(displayedExpenses.map((e) => e.expense_date)).size;
      elapsedDays = Math.max(1, uniqueDays);
    } else if (isCurrentMonth) {
      const istTodayDay = Number(getLocalDateString(new Date(), "Asia/Kolkata").split("-")[2]);
      elapsedDays = Math.max(1, Number.isFinite(istTodayDay) ? istTodayDay : new Date().getDate());
    } else {
      const parts = selectedMonthYear.split("-");
      const y = parseInt(parts[0], 10);
      const m = parseInt(parts[1], 10);
      elapsedDays = new Date(y, m, 0).getDate();
    }
    return totalExpenses / elapsedDays;
  }, [displayedExpenses, totalExpenses, isAllTime, selectedMonthYear, isCurrentMonth]);

  const resolvedCategoryColors = useMemo(() => {
    const customCats = expenses.map((e) => e.category).filter((c) => Boolean(c) && !CATEGORY_COLORS[c]);
    if (customCats.length === 0) return CATEGORY_COLORS;
    return {
      ...CATEGORY_COLORS,
      ...buildDistinctColorMap([...EXPENSE_CATEGORIES, ...customCats], CATEGORY_COLORS, 18),
    };
  }, [expenses]);

  // Donut/Pie Chart Segments
  const donutSegments: DonutSegment[] = useMemo(() => {
    return Object.entries(categoryTotals)
      .sort((a, b) => b[1] - a[1])
      .map(([cat, val]) => ({
        label: cat,
        value: val,
        color: getCategoryColor(cat, resolvedCategoryColors),
      }));
  }, [categoryTotals, resolvedCategoryColors]);

  // Line Chart: 6-Month Expense Timeline Trend
  const lineChartData: LinePoint[] = useMemo(() => {
    const months: LinePoint[] = [];
    const now = new Date();
    for (let i = 5; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
      const { short: label, long: fullLabel } = formatChartMonthLabels(d);
      months.push({ key, label, fullLabel, value: 0, count: 0 });
    }

    expenses.forEach((item) => {
      if (item.expense_date) {
        const net = getSignedNetExpenseAmount(item);
        const sem = parseExpenseSemantics(item);
        if (sem.excludeFromCashflow) return;
        const itemKey = item.expense_date.substring(0, 7);
        const target = months.find((m) => m.key === itemKey);
        if (target) {
          target.value = addMoney(target.value, net);
          target.count = (target.count || 0) + 1;
        }
      }
    });

    if (Array.isArray(analyticsData?.monthlyCashFlowHistory)) {
      for (const h of analyticsData.monthlyCashFlowHistory) {
        const target = months.find((m) => m.key === h.month);
        if (target && target.value === 0 && Number(h.expenses || 0) > 0) {
          target.value = Number(h.expenses || 0);
        }
      }
    }

    return months;
  }, [expenses, analyticsData]);

  const accountsById = useMemo(() => {
    const map = new Map<string, AccountItem>();
    accounts.forEach((a) => map.set(a.id, a));
    return map;
  }, [accounts]);

  const handleRequestDeleteExpense = useCallback((target: { id: string; title: string }) => {
    setDeleteTarget(target);
  }, []);

  // Flag statistical spending anomalies in visible expenses (Z-score & MAD)
  useEffect(() => {
    if (expenses.length < 4) {
      return;
    }
    const controller = new AbortController();
    fetch("/api/v1/calculations/analytics/anomalies", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        transactions: expenses
          .filter((e) => !parseExpenseSemantics(e).excludeFromCashflow)
          .slice(0, 150)
          .map((e) => ({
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
        const items = j?.items || j?.result?.items || [];
        const ids = new Set<string>();
        const reasons: Record<string, { reason?: string; type?: string }> = {};
        if (Array.isArray(items)) {
          for (const x of items as Array<{ id?: string; anomaly_reason?: string; anomaly_type?: string }>) {
            const id = String(x.id || "");
            if (!id) continue;
            ids.add(id);
            reasons[id] = { reason: x.anomaly_reason, type: x.anomaly_type };
          }
        }
        setRawAnomalousIds(ids);
        setRawAnomalousReasons(reasons);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [expenses]);

  return (
    <div
      className="app-section-scroll flex-1 h-full p-4 sm:p-6 md:p-8 overflow-y-auto transition-colors select-none"
      style={{ backgroundColor: "var(--app-bg)", color: "var(--app-fg)" }}
    >
      {/* Universal Page Header */}
      <PageHeader
        title="Expenses & Outflows"
        description="Daily expenditures, category burn rates, and historical spending trajectory."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {/* Month Stepper */}
            <div
              className="flex items-center rounded-xl border border-[var(--app-border)] bg-[var(--app-card)] p-0.5 text-xs font-mono shadow-xs"
            >
              <button
                type="button"
                onClick={handlePrevMonth}
                disabled={!canGoPrev}
                aria-label="Previous month"
                title={!canGoPrev ? "No earlier expense records" : "Previous Month"}
                className={`p-1.5 rounded-lg transition-all ${
                  !canGoPrev
                    ? "opacity-25 cursor-not-allowed"
                    : "opacity-70 hover:opacity-100 hover:bg-[var(--app-card-hover)] cursor-pointer"
                }`}
              >
                <ChevronLeft size={14} />
              </button>
              <span className="px-3 font-semibold min-w-[110px] text-center text-[var(--app-fg)]">
                {monthDisplayTitle}
              </span>
              <button
                type="button"
                onClick={handleNextMonth}
                disabled={!canGoNext}
                aria-label="Next month"
                title={!canGoNext ? "Future months are not yet available" : "Next Month"}
                className={`p-1.5 rounded-lg transition-all ${
                  !canGoNext
                    ? "opacity-25 cursor-not-allowed"
                    : "opacity-70 hover:opacity-100 hover:bg-[var(--app-card-hover)] cursor-pointer"
                }`}
              >
                <ChevronRight size={14} />
              </button>
              {!isCurrentMonth && !isAllTime && (
                <button
                  type="button"
                  onClick={handleResetToCurrentMonth}
                  className="ml-1 px-2 py-0.5 text-[10px] uppercase font-bold rounded-md border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] text-[var(--app-accent)] hover:bg-[var(--app-card-hover)] cursor-pointer"
                >
                  Today
                </button>
              )}
            </div>

            <Button
              size="sm"
              variant={isAllTime ? "primary" : "secondary"}
              onClick={() => setIsAllTime(!isAllTime)}
            >
              All Time
            </Button>

            <Button
              size="sm"
              variant="outline"
              icon={<ListPlus size={13} />}
              title="Add several expenses at once"
              onClick={() => setIsBulkOpen(true)}
            >
              Bulk Add
            </Button>

            <Button
              size="sm"
              variant="outline"
              icon={<Store size={13} />}
              title="Browse merchant directory and merge duplicate payee names"
              onClick={() => setIsMerchantsOpen(true)}
            >
              Merchants
            </Button>

            <Button
              size="sm"
              variant="outline"
              icon={<Sparkles size={13} />}
              title="Auto-categorize imported bank statement and Gmail transactions by UPI ID or payee"
              onClick={() => setIsRulesOpen(true)}
            >
              Rules
            </Button>

          </div>
        }
      />

      <div className="mb-4">
        <EmailStatementStatusBanner automation={emailSync} scope="accounts" />
      </div>

      {errorMsg && (
        <div className="mb-6 p-4 rounded-xl text-xs border border-rose-500/30 bg-rose-500/10 text-rose-400 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <AlertCircle size={15} />
            <span>{errorMsg}</span>
          </div>
          <Button variant="ghost" size="sm" onClick={() => void fetchExpenses(true)}>
            Retry
          </Button>
        </div>
      )}

      {/* ROW 1: 4 SEPARATE KPI METRIC CARDS */}
      {loading ? (
        <div aria-busy="true" className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 sm:gap-5 mb-6">
          <StatCardSkeleton />
          <StatCardSkeleton />
          <StatCardSkeleton />
          <StatCardSkeleton />
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 sm:gap-5 mb-6">
          {/* Card 1: Total Logged Outflow */}
          <StatCard
            title="Total Logged Outflow"
            value={<span className="text-rose-400">{formatINR(totalExpenses)}</span>}
            icon={<ArrowDownRight size={16} />}
            iconColor="rose"
            subtitle={`Aggregated across ${displayedExpenses.length} entries`}
          />

          {/* Card 2: Largest Outflow Category */}
          <StatCard
            title="Largest Category"
            value={
              <span className="truncate block text-lg sm:text-2xl font-bold">
                {topCategoryEntry ? topCategoryEntry[0] : "None"}
              </span>
            }
            icon={<TrendingDown size={16} />}
            iconColor="amber"
            subtitle={
              topCategoryEntry
                ? `${formatINR(topCategoryEntry[1])} • ${
                    totalExpenses > 0
                      ? ((topCategoryEntry[1] / totalExpenses) * 100).toFixed(1)
                      : 0
                  }% of total`
                : "No categorized spend"
            }
          />

          {/* Card 3: Expense Volume & Averages */}
          <StatCard
            title="Expense Volume"
            value={`${displayedExpenses.length} Items`}
            icon={<CreditCard size={16} />}
            iconColor="neutral"
            subtitle={<>Avg: <span className="privacy-mask">{formatINR(averageExpense)}</span> • Peak: <span className="privacy-mask">{formatINR(maxExpense)}</span></>}
          />

          {/* Card 4: Daily Burn Rate */}
          <StatCard
            title="Daily Burn Rate"
            value={
              <span className="text-amber-400 inline-flex items-baseline gap-0.5 flex-wrap">
                <span>{formatINR(dailyBurnRate)}</span>
                <span className="text-xs sm:text-sm font-semibold opacity-80">/day</span>
              </span>
            }
            icon={<Flame size={16} />}
            iconColor="amber"
            subtitle={
              isAllTime
                ? "All-time average burn pace"
                : `Paced across active days in ${monthDisplayTitle}`
            }
          />
        </div>
      )}

      {/* ROW 2: VISUAL CHARTS (LINE CHART + PIE CHART SIDE BY SIDE) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 mb-8">
        {/* Left Card: 6-Month Spending Line Chart */}
        <div
          className="lg:col-span-7 rounded-2xl p-6 border border-[var(--app-border)] bg-[var(--app-card)] shadow-xs flex flex-col justify-between"
        >
          <InteractiveLineChart
            title="Spending Trajectory"
            subtitle="6-Month Monthly Outflow Trend"
            data={lineChartData}
            color="#f43f5e"
            gradientId="expenseTrendGradient"
            formatter={formatINR}
            type="expense"
            emptyMessage="No expense records found in the last 6 months."
            selectedKey={isAllTime ? null : selectedMonthYear}
            onPointSelect={(point) => {
              if (!point.key) return;
              setIsAllTime(false);
              setSelectedMonthYear(point.key);
            }}
          />
        </div>

        {/* Right Card: Category Allocation Donut / Pie Chart */}
        <div
          className="lg:col-span-5 rounded-2xl p-6 border border-[var(--app-border)] bg-[var(--app-card)] shadow-xs flex flex-col justify-between"
        >
          <div className="flex items-center justify-between pb-3 border-b border-[var(--app-border-subtle)]">
            <div className="flex items-center gap-1.5">
              <PieChartIcon size={14} className="text-rose-400" />
              <h2 className="text-sm font-bold tracking-tight text-[var(--app-fg)]">Category Breakdown</h2>
            </div>
            <span className="text-[10px] font-mono text-[var(--app-muted)]">
              {donutSegments.length} Categories
            </span>
          </div>

          <div className="pt-4 flex items-center justify-center">
            {loading ? (
              <div className="flex items-center justify-center h-44 w-full">
                <Skeleton className="w-36 h-36 rounded-full" />
              </div>
            ) : (
              <InteractiveDonutChart
                totalLabel="Total Burn"
                totalValue={totalExpenses}
                segments={donutSegments}
                formatter={formatINR}
                centerColor="#f43f5e"
                emptyMessage="No expense data available."
                emptySubMessage="Log your first expense to view category allocation."
                icon={<PieChartIcon size={24} className="opacity-50 text-rose-400" />}
              />
            )}
          </div>
        </div>
      </div>

      {/* SMART RECURRING PAYEE CLASSIFICATION SUGGESTIONS */}
      {!loading && recurringCandidates.length > 0 && (
        <div className="mb-4 p-3.5 sm:p-4 rounded-2xl border border-amber-500/25 bg-amber-500/5 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-bold text-amber-400">
              <Sparkles size={14} />
              <span>Recurring Uncategorized Payees Detected (Rent, Maids, Regular Shops)</span>
            </div>
            <span className="text-[10px] font-mono text-[var(--app-muted)]">
              1-click applies to past &amp; future imports
            </span>
          </div>
          <div className="space-y-2">
            {recurringCandidates.slice(0, 3).map((cand) => {
              const selectedCat = candidateCategoryOverrides[cand.key] || cand.suggestedCategory;
              return (
                <div
                  key={cand.key}
                  className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 p-2.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-card)]"
                >
                  <div className="min-w-0">
                    <div className="text-xs font-bold text-[var(--app-fg)] truncate">
                      {cand.displayName}
                    </div>
                    <div className="text-[11px] text-[var(--app-muted)] font-mono">
                      {cand.count} payments across {cand.monthsCount} months • ~{formatINR(cand.typicalAmount)}/txn • Match:{" "}
                      <span className="text-[var(--app-fg)]">{cand.matchPattern}</span>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0 flex-wrap">
                    <select
                      aria-label={`Category for ${cand.displayName}`}
                      value={selectedCat}
                      onChange={(e) =>
                        setCandidateCategoryOverrides((prev) => ({
                          ...prev,
                          [cand.key]: e.target.value,
                        }))
                      }
                      className="px-2.5 py-1.5 text-xs rounded-xl border border-[var(--app-border)] bg-[var(--app-input-bg)] text-[var(--app-fg)] focus:outline-none cursor-pointer"
                    >
                      {EXPENSE_CATEGORIES.map((cat) => (
                        <option key={cat} value={cat}>
                          {cat}
                        </option>
                      ))}
                    </select>
                    <Button
                      type="button"
                      size="sm"
                      variant="primary"
                      loading={applyingCandidateKey === cand.key}
                      onClick={() => handleApplyRecurringCandidate(cand)}
                    >
                      Apply &amp; Remember
                    </Button>
                    <button
                      type="button"
                      aria-label={`Dismiss suggestion for ${cand.displayName}`}
                      onClick={() =>
                        setDismissedCandidateKeys((prev) => new Set(prev).add(cand.key))
                      }
                      className="p-1.5 rounded-lg text-[var(--app-muted)] hover:text-[var(--app-fg)] hover:bg-[var(--app-card-subtle)] cursor-pointer"
                    >
                      <X size={13} />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* SEARCH & CATEGORY FILTER TOOLBAR */}
      <div
        className="p-3 sm:p-4 rounded-2xl border border-[var(--app-border)] bg-[var(--app-card)] mb-4 flex flex-col sm:flex-row items-center justify-between gap-3 shadow-xs"
      >
        <div className="flex items-center gap-2 w-full sm:w-auto flex-1 max-w-md">
        </div>

        <div className="flex items-center gap-2 w-full sm:w-auto flex-wrap justify-end">
          {(needsReviewCount > 0 || reviewOnly) && (
            <button
              type="button"
              onClick={() => setReviewOnly((prev) => !prev)}
              className={`px-3 py-2 text-xs rounded-xl border font-semibold flex items-center gap-1.5 transition-colors cursor-pointer ${
                reviewOnly
                  ? "border-amber-500/50 bg-amber-500/15 text-amber-300"
                  : "border-[var(--app-border)] bg-[var(--app-input-bg)] text-[var(--app-muted)] hover:text-[var(--app-fg)]"
              }`}
              title="Show only uncategorized, Other Expense, or Person-to-Person transactions"
            >
              <AlertTriangle size={12} className="text-amber-400" />
              <span>Needs Review ({needsReviewCount})</span>
            </button>
          )}
          <CategoryFilterDropdown
            value={categoryFilter}
            onChange={setCategoryFilter}
            categories={Array.from(
              new Set([
                ...EXPENSE_CATEGORIES,
                ...expenses.map((e) => e.category).filter(Boolean),
              ])
            )}
            categoryColors={resolvedCategoryColors}
            allLabel="All Categories"
            align="right"
          />
        </div>
      </div>

      {/* FINANCIAL EXPENSES TRANSACTION LIST */}
      {loading ? (
        <CardSkeleton rows={8} />
      ) : displayedExpenses.length === 0 ? (
        <EmptyState
          icon={<CreditCard size={32} className="text-rose-400" />}
          title="No Expenses Logged"
          description={
            searchTerm || categoryFilter !== "all" || reviewOnly
              ? "No expenses match your active search or filters."
              : isAllTime
              ? "Start tracking your burn rate by recording your first expense."
              : `No expenses logged for ${monthDisplayTitle}.`
          }
          action={
            searchTerm || categoryFilter !== "all" || reviewOnly ? (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  setSearchTerm("");
                  setCategoryFilter("all");
                  setReviewOnly(false);
                }}
              >
                Clear Filters
              </Button>
            ) : null
          }
        />
      ) : (
        <div
          className="rounded-2xl border border-[var(--app-border)] bg-[var(--app-card)] overflow-hidden shadow-xs transition-colors"
        >
          {/* Desktop Column Header */}
          <div
            className="hidden md:grid grid-cols-12 gap-4 px-5 py-3 text-[11px] font-mono uppercase tracking-wider text-[var(--app-muted)] border-b border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] select-none font-semibold"
          >
            <div className="col-span-3">Merchant / Payee</div>
            <div className="col-span-2">Category</div>
            <div className="col-span-2">Payment Account</div>
            <div className="col-span-2">Date Spent</div>
            <div className="col-span-3 text-right">Outflow Amount</div>
          </div>

          {/* Transaction Rows */}
          <div className="divide-y divide-[var(--app-border-subtle)]">
            {displayedExpenses.map((item) => {
              const catColor = getCategoryColor(item.category, resolvedCategoryColors);
              const account = item.account_id ? accountsById.get(item.account_id) : undefined;
              const dateInfo = getDateDetails(item.expense_date);
              return (
                <ExpenseRowItem
                  key={item.id}
                  item={item}
                  catColor={catColor}
                  account={account}
                  dateInfo={dateInfo}
                  anomalyInfo={anomalousIds.has(item.id) ? anomalousReasons[item.id] : undefined}
                  onEdit={openEditModal}
                  onDelete={handleRequestDeleteExpense}
                  formatDate={formatDisplayDate}
                />
              );
            })}
          </div>
          {(nextCursor || totalCount !== null) && (
            <div className="px-5 py-3 border-t border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-mono text-[var(--app-muted)]">
                Showing {displayedExpenses.length}
                {totalCount !== null ? ` of ${totalCount}` : ""} expense{displayedExpenses.length === 1 ? "" : "s"}
              </span>
              {nextCursor && (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  loading={loadingMore}
                  onClick={() => void loadMoreExpenses()}
                >
                  Load more expenses
                </Button>
              )}
            </div>
          )}
        </div>
      )}

      {/* POPUP MODAL: Edit Expense */}
      <Modal
        isOpen={isModalOpen}
        onClose={() => !submitting && setIsModalOpen(false)}
        title="Edit Expense"
        size="lg"
        footer={
          <div className="flex items-center justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setIsModalOpen(false)}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              form="expense-edit-form"
              variant="danger"
              size="sm"
              loading={submitting}
            >
              Update Expense
            </Button>
          </div>
        }
      >
        <form id="expense-edit-form" onSubmit={handleSubmitExpense} className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <Input
              label="Expense Title / Merchant *"
              placeholder="e.g. Swiggy, Rent, DMart"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              required
              leftIcon={<CreditCard size={13} />}
            />

            <Input
              label="Amount (₹ INR) *"
              type="number"
              step="0.01"
              min="0"
              placeholder="0.00"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              required
              leftIcon={<span className="font-mono text-xs font-bold">₹</span>}
            />

            <Input
              label="Expense Date *"
              type="date"
              value={expenseDate}
              onChange={(e) => setExpenseDate(e.target.value)}
              required
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <Select
              label="Category"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              options={(
                category && !EXPENSE_CATEGORIES.includes(category)
                  ? [...EXPENSE_CATEGORIES, category]
                  : EXPENSE_CATEGORIES
              ).map((cat) => ({ value: cat, label: cat }))}
            />

            <Select
              label="Paid From"
              value={accountId}
              onChange={(e) => setAccountId(e.target.value)}
            >
              <option value="">None / Physical Cash</option>
              {accounts.map((acc) => (
                <option key={acc.id} value={acc.id}>
                  {acc.name} ({formatINR(acc.balance)})
                </option>
              ))}
            </Select>

            <Input
              label="Notes"
              placeholder="Optional receipt ref or context"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
            />
          </div>

          <OptionalFormSection
            key={editingExpense?.id ?? "closed-expense"}
            title="Splits, Refunds, Tags & Auto-Rule (Optional)"
            summary="Split categories, refund offset, exclude, tags"
            defaultOpen={Boolean(
              isSplitMode ||
                excludeFromCashflow ||
                refundIncomeId ||
                (Number(refundAmountInput) || 0) > 0 ||
                rememberRule
            )}
          >
            <Input
              label="Tags (comma-separated)"
              placeholder="e.g. reimbursable, office, travel"
              value={tagsInput}
              onChange={(e) => setTagsInput(e.target.value)}
            />

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <label className="flex items-center gap-2 text-xs font-semibold text-[var(--app-fg)] cursor-pointer">
                <input
                  type="checkbox"
                  checked={isSplitMode}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setIsSplitMode(checked);
                    if (checked && splitItems.length === 0) {
                      const total = parseFloat(amount) || 0;
                      const half = total > 0 ? Math.round((total / 2) * 100) / 100 : 0;
                      const rem = total > 0 ? Math.round((total - half) * 100) / 100 : 0;
                      setSplitItems([
                        { category: category || EXPENSE_CATEGORIES[0], amount: half > 0 ? String(half) : "" },
                        { category: EXPENSE_CATEGORIES.find((c) => c !== category) || "Other & Contingency", amount: rem > 0 ? String(rem) : "" },
                      ]);
                    }
                  }}
                  className="rounded accent-sky-500 cursor-pointer"
                />
                <Split size={13} className="text-sky-400" />
                <span>Split across multiple categories</span>
              </label>

              <label className="flex items-center gap-2 text-xs font-medium text-[var(--app-muted)] cursor-pointer">
                <input
                  type="checkbox"
                  checked={excludeFromCashflow}
                  onChange={(e) => setExcludeFromCashflow(e.target.checked)}
                  className="rounded accent-amber-500 cursor-pointer"
                />
                <EyeOff size={12} className="text-amber-400" />
                <span>Exclude from budgets &amp; burn</span>
              </label>
            </div>

            {isSplitMode && (
              <div className="space-y-2 pt-1 border-t border-[var(--app-border-subtle)]">
                {splitItems.map((row, idx) => {
                  const grossNum = parseFloat(amount) || 0;
                  const sumOthers = splitItems.reduce(
                    (s, r, j) => (j === idx ? s : s + (parseFloat(r.amount) || 0)),
                    0
                  );
                  const remainingForRow = Math.max(0, Math.round((grossNum - sumOthers) * 100) / 100);
                  return (
                    <div key={idx} className="grid grid-cols-12 gap-1.5 items-center">
                      <div className="col-span-6">
                        <Select
                          value={row.category}
                          onChange={(e) =>
                            setSplitItems((prev) =>
                              prev.map((it, j) => (j === idx ? { ...it, category: e.target.value } : it))
                            )
                          }
                          options={EXPENSE_CATEGORIES.map((c) => ({ value: c, label: c }))}
                        />
                      </div>
                      <div className="col-span-4">
                        <Input
                          type="number"
                          step="0.01"
                          min="0"
                          placeholder="Amount"
                          value={row.amount}
                          onChange={(e) =>
                            setSplitItems((prev) =>
                              prev.map((it, j) => (j === idx ? { ...it, amount: e.target.value } : it))
                            )
                          }
                        />
                      </div>
                      <div className="col-span-2 flex items-center justify-end gap-1">
                        {grossNum > 0 && idx === splitItems.length - 1 && (
                          <button
                            type="button"
                            title={`Fill remaining ${formatINR(remainingForRow)}`}
                            onClick={() =>
                              setSplitItems((prev) =>
                                prev.map((it, j) => (j === idx ? { ...it, amount: String(remainingForRow) } : it))
                              )
                            }
                            className="px-1.5 py-1 rounded text-[10px] font-mono bg-sky-500/15 text-sky-400 hover:bg-sky-500/25 cursor-pointer"
                          >
                            Fill
                          </button>
                        )}
                        {splitItems.length > 2 && (
                          <button
                            type="button"
                            aria-label="Remove split row"
                            onClick={() =>
                              setSplitItems((prev) => prev.filter((_, j) => j !== idx))
                            }
                            className="p-1 text-[var(--app-muted)] hover:text-rose-400 cursor-pointer"
                          >
                            <X size={13} />
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
                <div className="flex items-center justify-between text-[11px]">
                  <button
                    type="button"
                    onClick={() =>
                      setSplitItems((prev) => [
                        ...prev,
                        { category: EXPENSE_CATEGORIES[0], amount: "" },
                      ])
                    }
                    className="text-sky-400 hover:underline font-medium cursor-pointer"
                  >
                    + Add category split
                  </button>
                  {(() => {
                    const grossNum = parseFloat(amount) || 0;
                    const splitSum = Math.round(
                      splitItems.reduce((s, r) => s + (parseFloat(r.amount) || 0), 0) * 100
                    ) / 100;
                    const diff = Math.round((grossNum - splitSum) * 100) / 100;
                    return (
                      <span
                        className={`font-mono ${
                          Math.abs(diff) <= 0.05 ? "text-emerald-400" : "text-amber-400"
                        }`}
                      >
                        {Math.abs(diff) <= 0.05
                          ? "Split balanced"
                          : diff > 0
                          ? `Remaining: ${formatINR(diff)}`
                          : `Over by: ${formatINR(Math.abs(diff))}`}
                      </span>
                    );
                  })()}
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1 border-t border-[var(--app-border-subtle)]">
              <Input
                label="Refund / Reimbursement Offset (₹)"
                type="number"
                step="0.01"
                min="0"
                placeholder="0.00"
                value={refundAmountInput}
                onChange={(e) => setRefundAmountInput(e.target.value)}
                leftIcon={<Undo2 size={12} />}
              />
              <Select
                label="Link Logged Refund / Income (Optional)"
                value={refundIncomeId}
                onChange={(e) => {
                  const chosenId = e.target.value;
                  setRefundIncomeId(chosenId);
                  if (chosenId) {
                    const inc = recentRefundIncomes.find((x) => x.id === chosenId);
                    if (inc) {
                      const cap = parseFloat(amount) || inc.amount;
                      setRefundAmountInput(String(Math.min(cap, inc.amount)));
                    }
                  }
                }}
              >
                <option value="">Manual offset only</option>
                {recentRefundIncomes.map((inc) => (
                  <option key={inc.id} value={inc.id}>
                    {inc.title} ({formatINR(inc.amount)} • {inc.received_date})
                  </option>
                ))}
              </Select>
            </div>

            {editingExpense && (
              <div className="pt-1 border-t border-[var(--app-border-subtle)] space-y-2">
                <label className="flex items-center gap-2 text-xs font-medium text-[var(--app-fg)] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={rememberRule}
                    onChange={(e) => setRememberRule(e.target.checked)}
                    className="rounded accent-emerald-500 cursor-pointer"
                  />
                  <span>
                    Always categorize matching past &amp; future transactions as{" "}
                    <strong className="text-emerald-400">{category}</strong>
                  </span>
                </label>

                {rememberRule && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
                    <Select
                      label="Match By"
                      value={ruleField}
                      onChange={(e) => setRuleField(e.target.value as "UPI_VPA" | "NARATION_CONTAINS")}
                      options={[
                        { value: "UPI_VPA", label: "UPI VPA (@handle)" },
                        { value: "NARATION_CONTAINS", label: "Narration / Payee Contains" },
                      ]}
                    />
                    <Input
                      label="Match Pattern"
                      placeholder="e.g. landlord@okicici or KIRANA"
                      value={rulePattern}
                      onChange={(e) => setRulePattern(e.target.value)}
                    />
                  </div>
                )}
              </div>
            )}
          </OptionalFormSection>
        </form>
      </Modal>

      <ClassificationRulesModal
        isOpen={isRulesOpen}
        onClose={() => setIsRulesOpen(false)}
        onRulesChanged={async () => {
          await invalidateAllFinancialCache(user?.id);
          await fetchExpenses(true);
        }}
      />

      <MerchantsManagerModal
        isOpen={isMerchantsOpen}
        onClose={() => setIsMerchantsOpen(false)}
        onMerchantsUpdated={async () => {
          await invalidateAllFinancialCache(user?.id);
          await fetchExpenses(true);
        }}
      />

      <Modal
        isOpen={Boolean(deleteTarget)}
        onClose={() => !deleting && setDeleteTarget(null)}
        title="Delete Expense Record"
        size="sm"
      >
        <div className="space-y-4">
          <p className="text-xs text-[var(--app-muted)] leading-relaxed">
            Delete <span className="font-semibold text-[var(--app-fg)]">&ldquo;{deleteTarget?.title}&rdquo;</span>? If paid from an account, its balance will be atomically restored.
          </p>
          <div className="flex items-center justify-end gap-2 pt-2 border-t border-[var(--app-border-subtle)]">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={deleting}
              onClick={() => setDeleteTarget(null)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="danger"
              size="sm"
              loading={deleting}
              onClick={() => void handleConfirmDeleteExpense()}
            >
              Delete Record
            </Button>
          </div>
        </div>
      </Modal>

      {/* POPUP MODAL: Bulk Multi-Row Entry */}
      <Modal
        isOpen={isBulkOpen}
        onClose={() => !bulkSubmitting && setIsBulkOpen(false)}
        title="Bulk Add Expenses"
        description="Log several expenses at once against a shared account."
        size="xl"
      >
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            const validRows = bulkRows.filter(
              (r) => r.title.trim() && Number(r.amount) > 0
            );
            if (validRows.length === 0) {
              showToast("Empty Entries", "Fill in title and positive amount for at least one row.", "warning");
              return;
            }
            setBulkSubmitting(true);
            try {
              for (const row of validRows) {
                const res = await fetchWithNetworkRetry("/api/v1/transactions", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    transaction_type: "expense",
                    title: row.title.trim(),
                    amount: Number(row.amount),
                    category: row.category,
                    expense_date: row.date,
                    account_id: bulkAccountId || null,
                    notes: row.notes.trim() || null,
                  }),
                });
                if (!res.ok) {
                  const errJson = await readJsonSafe(res);
                  throw new Error(extractApiErrorMessage(errJson, "Bulk entry failed."));
                }
              }
              await invalidateAllFinancialCache(user?.id);
              await fetchExpenses(true);
              setIsBulkOpen(false);
              setBulkRows([
                {
                  id: `row-${Date.now()}`,
                  title: "",
                  amount: "",
                  category: EXPENSE_CATEGORIES[0],
                  date: getLocalDateString(new Date(), "Asia/Kolkata"),
                  notes: "",
                },
              ]);
              showToast("Bulk Saved", `Logged ${validRows.length} expense(s).`, "success");
            } catch (err) {
              showToast("Error", err instanceof Error ? err.message : "Bulk save failed.", "error");
            } finally {
              setBulkSubmitting(false);
            }
          }}
          className="space-y-4"
        >
          <Select
            label="Shared Account (Optional)"
            value={bulkAccountId}
            onChange={(e) => setBulkAccountId(e.target.value)}
          >
            <option value="">None / Physical Cash</option>
            {accounts.map((acc) => (
              <option key={acc.id} value={acc.id}>
                {acc.name} ({formatINR(acc.balance)})
              </option>
            ))}
          </Select>

          <div className="space-y-2.5 max-h-80 overflow-y-auto pr-1">
            {bulkRows.map((row, idx) => (
              <div
                key={row.id}
                className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] space-y-2"
              >
                <div className="flex items-center justify-between text-[11px] font-mono text-[var(--app-muted)]">
                  <span>Entry #{idx + 1}</span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() =>
                        setBulkRows((prev) => [
                          ...prev,
                          { ...row, id: `row-${Date.now()}-${idx}` },
                        ])
                      }
                      className="px-2 py-0.5 rounded border border-[var(--app-border)] hover:bg-[var(--app-card-hover)] flex items-center gap-1 cursor-pointer"
                    >
                      <Copy size={11} /> Duplicate
                    </button>
                    {bulkRows.length > 1 && (
                      <button
                        type="button"
                        onClick={() =>
                          setBulkRows((prev) => prev.filter((r) => r.id !== row.id))
                        }
                        className="px-2 py-0.5 rounded border border-rose-500/30 text-rose-400 hover:bg-rose-500/10 cursor-pointer"
                      >
                        Remove
                      </button>
                    )}
                  </div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-12 gap-2">
                  <div className="sm:col-span-4">
                    <Input
                      placeholder="Title / Merchant"
                      value={row.title}
                      onChange={(e) =>
                        setBulkRows((prev) =>
                          prev.map((r) => (r.id === row.id ? { ...r, title: e.target.value } : r))
                        )
                      }
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <Input
                      type="number"
                      step="0.01"
                      min="0"
                      placeholder="₹ Amount"
                      value={row.amount}
                      onChange={(e) =>
                        setBulkRows((prev) =>
                          prev.map((r) => (r.id === row.id ? { ...r, amount: e.target.value } : r))
                        )
                      }
                    />
                  </div>
                  <div className="sm:col-span-3">
                    <Select
                      value={row.category}
                      onChange={(e) =>
                        setBulkRows((prev) =>
                          prev.map((r) => (r.id === row.id ? { ...r, category: e.target.value } : r))
                        )
                      }
                      options={EXPENSE_CATEGORIES.map((c) => ({ value: c, label: c }))}
                    />
                  </div>
                  <div className="sm:col-span-3">
                    <Input
                      type="date"
                      value={row.date}
                      onChange={(e) =>
                        setBulkRows((prev) =>
                          prev.map((r) => (r.id === row.id ? { ...r, date: e.target.value } : r))
                        )
                      }
                    />
                  </div>
                </div>
              </div>
            ))}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[var(--app-border-subtle)]">
            <Button
              type="button"
              size="xs"
              variant="outline"
              icon={<Plus size={12} />}
              onClick={() =>
                setBulkRows((prev) => [
                  ...prev,
                  {
                    id: `row-${Date.now()}`,
                    title: "",
                    amount: "",
                    category: EXPENSE_CATEGORIES[0],
                    date: getLocalDateString(new Date(), "Asia/Kolkata"),
                    notes: "",
                  },
                ])
              }
            >
              Add Row
            </Button>

            <div className="flex items-center gap-3">
              <span className="text-xs font-mono text-[var(--app-muted)]">
                Total:{" "}
                <strong className="text-[var(--app-fg)]">
                  {formatINR(
                    bulkRows.reduce((s, r) => s + (Number(r.amount) || 0), 0)
                  )}
                </strong>
              </span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setIsBulkOpen(false)}
              >
                Cancel
              </Button>
              <Button type="submit" variant="primary" size="sm" loading={bulkSubmitting}>
                Save All
              </Button>
            </div>
          </div>
        </form>
      </Modal>
    </div>
  );
}

interface ExpenseRowItemProps {
  item: ExpenseItem;
  catColor: string;
  account?: AccountItem;
  dateInfo: { dateStr: string; weekday: string; badge: "today" | "yesterday" | null };
  anomalyInfo?: { reason?: string; type?: string };
  onEdit: (item: ExpenseItem) => void;
  onDelete: (target: { id: string; title: string }) => void;
  formatDate: (dateStr: string) => string;
}

const ExpenseRowItem = memo(function ExpenseRowItem({
  item,
  catColor,
  account,
  dateInfo,
  anomalyInfo,
  onEdit,
  onDelete,
  formatDate,
}: ExpenseRowItemProps) {
  const sem = parseExpenseSemantics(item);
  const display = formatTransactionDisplay({
    title: item.title,
    notes: item.notes,
    category: item.category,
    tags: item.tags,
    direction: "DEBIT",
  });

  return (
    <div
      className={`transition-colors hover:bg-[var(--app-card-hover)] group ${
        sem.excludeFromCashflow ? "opacity-65" : ""
      }`}
    >
      {/* Desktop Grid Row (md and up) */}
      <div className="hidden md:grid grid-cols-12 items-center gap-4 py-3.5 px-5">
        <div className="col-span-3 flex items-center gap-3.5 min-w-0 pr-2">
          <EntityLogo name={display.displayTitle} category={item.category} size={40} />
          <div className="min-w-0">
            <button
              type="button"
              onClick={() => onEdit(item)}
              className="w-full text-left font-bold text-sm tracking-tight truncate hover:text-rose-400 transition-colors cursor-pointer block text-[var(--app-fg)] focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 rounded"
              title={display.rawTooltip}
            >
              {display.displayTitle}
            </button>
            <p className="text-[11px] text-[var(--app-muted)] truncate mt-0.5" title={display.rawTooltip}>
              {display.displaySubtitle}
            </p>
            {(anomalyInfo || isFamilyTransfer(item) || sem.hasSplits || sem.hasRefund || sem.excludeFromCashflow || display.visibleTags.length > 0) && (
              <div className="flex flex-wrap items-center gap-1 mt-1">
                {sem.hasSplits && (
                  <span
                    title={sem.splits.map((s) => `${s.category}: ${formatINR(s.amount)}`).join(" | ")}
                    className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-400 border border-sky-500/30 text-[9px] font-bold uppercase"
                  >
                    <Split size={9} />
                    Split · {sem.splits.length}
                  </span>
                )}
                {sem.hasRefund && (
                  <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 text-[9px] font-bold uppercase">
                    <Undo2 size={9} />
                    Refund -{formatINR(sem.refundAmount)}
                  </span>
                )}
                {sem.excludeFromCashflow && (
                  <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-zinc-500/15 text-zinc-400 border border-zinc-500/30 text-[9px] font-bold uppercase">
                    <EyeOff size={9} />
                    Excluded
                  </span>
                )}
                {isFamilyTransfer(item) && (
                  <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 text-[9px] font-bold uppercase">
                    Family
                  </span>
                )}
                {anomalyInfo && (
                  <span
                    title={anomalyInfo.reason || "Unusual spending spike detected"}
                    className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-400 border border-amber-500/30 text-[9px] font-bold uppercase"
                  >
                    <AlertTriangle size={9} />
                    {anomalyInfo.type === "duplicate_charge"
                      ? "Duplicate"
                      : anomalyInfo.type === "velocity_burst"
                        ? "Burst"
                        : anomalyInfo.type === "price_creep"
                          ? "Price Jump"
                          : "Spike"}
                  </span>
                )}
                {display.visibleTags.slice(0, 3).map((t) => (
                  <span
                    key={t}
                    className="px-1.5 py-0.5 rounded text-[9px] font-mono bg-[var(--app-card-subtle)] text-[var(--app-muted)] border border-[var(--app-border-subtle)]"
                  >
                    #{t}
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className="col-span-2 flex items-center gap-2 flex-wrap">
          <span
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11px] font-semibold border transition-colors shrink-0"
            style={{
              backgroundColor: `${catColor}15`,
              borderColor: `${catColor}35`,
              color: catColor,
            }}
          >
            <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: catColor }} />
            {item.category}
          </span>
        </div>

        <div className="col-span-2 flex flex-col justify-center gap-1 min-w-0">
          <div className="flex items-center gap-1.5 min-w-0">
            {account ? (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md border text-[11px] font-medium border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] text-[var(--app-fg)] max-w-full">
                <BankLogo name={account.name} size={15} />
                <span className="truncate max-w-[130px]">{account.name}</span>
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md border text-[11px] font-medium text-[var(--app-muted)] border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)]">
                <BankLogo name="Cash in Hand" size={15} />
                <span className="text-[var(--app-fg)]">Cash in Hand</span>
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5 text-[10px] text-[var(--app-muted)] font-mono pl-1">
            <span className="uppercase text-[9px] px-1.5 py-0.2 rounded border border-[var(--app-border-subtle)] bg-[var(--app-card)] font-medium tracking-wider">
              {account?.type || "Cash"}
            </span>
            {account?.last_four && <span className="opacity-75">•••• {account.last_four}</span>}
          </div>
        </div>

        <div className="col-span-2 flex flex-col justify-center gap-1 min-w-0">
          <div className="flex items-center gap-1.5 text-[11px] font-mono text-[var(--app-fg)] font-medium">
            <Calendar size={12} className="text-[var(--app-muted)] opacity-70 shrink-0" />
            <span className="truncate">{dateInfo.dateStr}</span>
          </div>
          <div className="flex items-center gap-1.5 pl-4">
            {dateInfo.badge === "today" ? (
              <span className="inline-flex items-center px-1.5 py-0.2 rounded text-[9px] font-bold uppercase tracking-wider bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">
                Today
              </span>
            ) : dateInfo.badge === "yesterday" ? (
              <span className="inline-flex items-center px-1.5 py-0.2 rounded text-[9px] font-bold uppercase tracking-wider bg-sky-500/15 text-sky-400 border border-sky-500/30">
                Yesterday
              </span>
            ) : (
              <span className="text-[10px] font-mono text-[var(--app-muted)] opacity-75">{dateInfo.weekday}</span>
            )}
          </div>
        </div>

        <div className="col-span-3 flex items-center justify-end gap-3 min-w-0">
          <div className="text-right shrink-0">
            <div className="text-base font-bold font-mono tracking-tight text-rose-400 tabular-nums whitespace-nowrap">
              {sem.excludeFromCashflow
                ? formatINR(item.amount)
                : `-${formatINR(sem.hasRefund ? sem.netAmount : item.amount)}`}
            </div>
            {sem.hasRefund ? (
              <span className="text-[10px] font-mono text-emerald-400">Net of {formatINR(item.amount)}</span>
            ) : sem.excludeFromCashflow ? (
              <span className="text-[10px] uppercase font-mono tracking-wider text-[var(--app-muted)] opacity-75">
                Excluded
              </span>
            ) : (
              <span className="text-[10px] uppercase font-mono tracking-wider text-[var(--app-muted)] opacity-60">
                Debited
              </span>
            )}
          </div>

          <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity shrink-0">
            <button
              type="button"
              onClick={() => onEdit(item)}
              title="Edit Expense"
              className="w-7 h-7 rounded-lg flex items-center justify-center border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] hover:border-amber-500/40 hover:bg-amber-500/10 hover:text-amber-400 transition-all cursor-pointer"
            >
              <Pencil size={13} />
            </button>
            <button
              type="button"
              onClick={() => onDelete({ id: item.id, title: item.title })}
              aria-label={`Delete ${item.title}`}
              title="Delete Record"
              className="w-7 h-7 rounded-lg flex items-center justify-center border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] hover:border-rose-500/40 hover:bg-rose-500/10 hover:text-rose-400 transition-all cursor-pointer"
            >
              <Trash2 size={13} />
            </button>
          </div>
        </div>
      </div>

      {/* Mobile Row Layout (< md) */}
      <div className="md:hidden p-4 space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3 min-w-0 pr-2">
            <EntityLogo name={display.displayTitle} category={item.category} size={38} />
            <div className="min-w-0">
              <button
                type="button"
                onClick={() => onEdit(item)}
                className="w-full text-left font-bold text-sm tracking-tight truncate cursor-pointer text-[var(--app-fg)] focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 rounded"
                title={display.rawTooltip}
              >
                {display.displayTitle}
              </button>
              <p className="text-[10px] text-[var(--app-muted)] truncate mt-0.5" title={display.rawTooltip}>
                {display.displaySubtitle}
              </p>
            </div>
          </div>
          <div className="text-right flex-shrink-0">
            <div className="text-sm font-bold font-mono text-rose-400 tabular-nums whitespace-nowrap">
              {sem.excludeFromCashflow
                ? formatINR(item.amount)
                : `-${formatINR(sem.hasRefund ? sem.netAmount : item.amount)}`}
            </div>
            <span className="text-[9px] uppercase font-mono text-[var(--app-muted)]">
              {sem.excludeFromCashflow ? "Excluded" : sem.hasRefund ? `Net of ${formatINR(item.amount)}` : "Debited"}
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[var(--app-border-subtle)] text-xs">
          <div className="flex items-center gap-2 flex-wrap">
            <span
              className="px-2 py-0.5 rounded-md text-[10px] font-semibold border"
              style={{
                backgroundColor: `${catColor}15`,
                borderColor: `${catColor}35`,
                color: catColor,
              }}
            >
              {item.category}
            </span>
            {isFamilyTransfer(item) && (
              <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 text-[9px] font-bold uppercase">
                Family
              </span>
            )}
            <span className="text-[10px] font-mono text-[var(--app-muted)] flex items-center gap-1 px-1.5 py-0.5 rounded bg-[var(--app-card-subtle)] border border-[var(--app-border-subtle)]">
              <BankLogo name={account?.name || "Cash"} size={11} />
              <span>{account?.name || "Cash in Hand"}</span>
              {account?.last_four && <span className="opacity-70">••{account.last_four}</span>}
            </span>
            <span className="text-[10px] font-mono text-[var(--app-muted)] flex items-center gap-1">
              <Calendar size={10} />
              {formatDate(item.expense_date)}
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              aria-label={`Edit ${item.title}`}
              onClick={() => onEdit(item)}
              className="p-1 rounded-lg border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] text-[var(--app-muted)] hover:text-[var(--app-fg)]"
            >
              <Pencil size={12} />
            </button>
            <button
              type="button"
              aria-label={`Delete ${item.title}`}
              onClick={() => onDelete({ id: item.id, title: item.title })}
              className="p-1 rounded-lg border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] text-rose-400"
            >
              <Trash2 size={12} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
});
