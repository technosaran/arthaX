"use client";

import React, { useState, useEffect, useMemo, useCallback, useRef, memo } from "react";
import dynamic from "next/dynamic";
import { addMoney, formatINRFlex as formatINR } from "@/utils/money";
import {
  Plus,
  Trash2,
  TrendingUp,
  Calendar,
  Wallet,
  ArrowUpRight,
  Pencil,
  PieChart as PieChartIcon,
  ChevronLeft,
  ChevronRight,
  AlertCircle,
} from "lucide-react";
import { createClient } from "@/utils/supabase/client";
import { useToast } from "@/context/ToastContext";
import { useAuth } from "@/context/AuthContext";
import { getUserCacheKey, CACHE_KEYS } from "@/utils/cacheKeys";
import { formatTransactionDisplay } from "@/utils/transactionDisplay";
import BankLogo from "@/components/BankLogo";
import EntityLogo from "@/components/EntityLogo";
import InteractiveDonutChart, { DonutSegment } from "@/components/charts/InteractiveDonutChart";
import type { LinePoint } from "@/components/charts/InteractiveLineChart";

const InteractiveLineChart = dynamic(() => import("@/components/charts/InteractiveLineChart"));
import { buildDistinctColorMap, getCategoryColor } from "@/utils/chartColors";
import { saveToCache, getFromLocalCache, invalidateAllFinancialCache } from "@/utils/cacheClient";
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
import {
  extractRuleSuggestionFromTransaction,
  isNeedsReviewTransaction,
} from "@/utils/expenseClassifierHelpers";
import { PageHeader } from "@/components/ui/PageHeader";
import { StatCard } from "@/components/ui/StatCard";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { EmptyState } from "@/components/ui/EmptyState";
import { CategoryFilterDropdown } from "@/components/ui/CategoryFilterDropdown";
import { Skeleton, StatCardSkeleton, CardSkeleton } from "@/components/ui/Skeleton";

interface IncomeItem {
  id: string;
  title: string;
  amount: number;
  category: string;
  frequency: string;
  account_id?: string | null;
  received_date: string;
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

const INCOME_CATEGORIES = [
  "Salary",
  "Freelance",
  "Business",
  "Dividends",
  "Interest",
  "Rental",
  "Capital Gains",
  "Bonus",
  "Crypto & Web3",
  "Other",
];

const CATEGORY_COLORS: Record<string, string> = {
  Salary: "#10B981", // Emerald Green
  Freelance: "#A855F7", // Amethyst Purple
  Business: "#F59E0B", // Amber Gold
  Dividends: "#06B6D4", // Cyan Aqua
  Interest: "#3B82F6", // Royal Blue
  Rental: "#EF4444", // Crimson Red
  "Capital Gains": "#EC4899", // Hot Pink
  Bonus: "#84CC16", // Chartreuse Lime
  "Crypto & Web3": "#F97316", // Deep Orange
  Other: "#94A3B8", // Cool Slate
};

const FREQUENCIES = ["Monthly", "One-time", "Weekly", "Yearly", "Quarterly"];

export default function IncomeSection() {
  const { user } = useAuth();
  const { showToast } = useToast();

  const redisIncomeKey = getUserCacheKey(user?.id, CACHE_KEYS.INCOME);
  const redisAccountsKey = getUserCacheKey(user?.id, CACHE_KEYS.ACCOUNTS);

  // Synchronous Tier 1 & 2 Local Cache load (0ms latency)
  const initialIncomes = useMemo(() => {
    return getFromLocalCache<IncomeItem[]>(redisIncomeKey) || [];
  }, [redisIncomeKey]);

  const initialAccounts = useMemo(() => {
    return getFromLocalCache<AccountItem[]>(redisAccountsKey) || [];
  }, [redisAccountsKey]);

  const [incomes, setIncomes] = useState<IncomeItem[]>(initialIncomes);
  const [accounts, setAccounts] = useState<AccountItem[]>(initialAccounts);
  const [loading, setLoading] = useState<boolean>(initialIncomes.length === 0);
  const [loadingMore, setLoadingMore] = useState<boolean>(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [totalCount, setTotalCount] = useState<number | null>(null);
  const inFlightRef = useRef<{ accounts: boolean }>({ accounts: false });
  const pendingRefetchRef = useRef<{ accounts: boolean }>({ accounts: false });
  const incomeRequestSeqRef = useRef<number>(0);
  const incomeAbortRef = useRef<AbortController | null>(null);
  const loadedQueryKeyRef = useRef<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Month navigation states
  const currentMonthYear = useMemo(() => getCurrentMonthYear(), []);
  const [selectedMonthYear, setSelectedMonthYear] = useState<string>(currentMonthYear);
  const [isAllTime, setIsAllTime] = useState<boolean>(false);
  const [searchTerm, setSearchTerm] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("all");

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
  const [editingIncome, setEditingIncome] = useState<IncomeItem | null>(null);

  // Form Fields
  const [title, setTitle] = useState("");
  const [amount, setAmount] = useState("");
  const [category, setCategory] = useState("Salary");
  const [frequency, setFrequency] = useState("Monthly");
  const [receivedDate, setReceivedDate] = useState(() => getLocalDateString(new Date(), "Asia/Kolkata"));
  const [accountId, setAccountId] = useState<string>("");
  const [creditToAccount, setCreditToAccount] = useState<boolean>(true);
  const [notes, setNotes] = useState("");
  const [tagsInput, setTagsInput] = useState("");
  const [rememberRule, setRememberRule] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; title: string } | null>(null);
  const [deleting, setDeleting] = useState(false);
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
      setIncomes([]);
      setAccounts([]);
    }
  }

  useEffect(() => {
    activeUserIdRef.current = user?.id ?? null;
  }, [user]);

  // Earliest data month (includes DB-wide earliest month so paginated month views can step back when older data exists)
  const earliestMonthYear = useMemo(() => {
    const dates = [
      ...(serverEarliestMonth ? [serverEarliestMonth] : []),
      ...incomes.map((i) => i.received_date),
    ].filter(Boolean);
    return getEarliestDataMonth(dates, currentMonthYear);
  }, [serverEarliestMonth, incomes, currentMonthYear]);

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

      const todayStr = getLocalDateString(new Date(), "Asia/Kolkata");
      const isToday = dStr === todayStr;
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

  const mapRawIncomes = useCallback((rows: Record<string, unknown>[]): IncomeItem[] => {
    return rows.map((item) => ({
      id: String(item.id),
      title: String(item.title || ""),
      amount: Number(item.amount) || 0,
      category: String(item.category || "Other"),
      frequency: String(item.frequency || "Monthly"),
      account_id: item.account_id ? String(item.account_id) : null,
      received_date: String(item.received_date || item.date || ""),
      notes: item.notes ? String(item.notes) : null,
      tags: Array.isArray(item.tags) ? (item.tags as string[]) : [],
      created_at: item.created_at ? String(item.created_at) : undefined,
    }));
  }, []);

  // 2. Fetch Income records (paginated 100 rows per page + server filters)
  const fetchIncome = useCallback(async (skipCache: boolean = false) => {
    if (!user) return;
    const reqUserId = user.id;
    const reqId = ++incomeRequestSeqRef.current;
    incomeAbortRef.current?.abort();
    const controller = new AbortController();
    incomeAbortRef.current = controller;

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
        reqId !== incomeRequestSeqRef.current ||
        !isMountedRef.current ||
        activeUserIdRef.current !== reqUserId
      ) {
        return;
      }
      setErrorMsg(null);

      let servedFromCache = false;
      if (!shouldBypassCache) {
        const cached = getFromLocalCache<IncomeItem[]>(redisIncomeKey);
        if (cached && Array.isArray(cached) && cached.length > 0) {
          setIncomes(cached);
          setLoading(false);
          servedFromCache = true;
        }
      }
      if (isQueryTransition && !servedFromCache) {
        setLoading(true);
        setNextCursor(null);
        setTotalCount(null);
      }

      const incRes = await fetchTransactionsPage<Record<string, unknown>>({
        type: "income",
        limit: 100,
        month: queryAllTime ? undefined : queryMonthYear,
        category: queryCategory !== "all" ? queryCategory : undefined,
        search: querySearch || undefined,
        signal: controller.signal,
      });

      if (
        controller.signal.aborted ||
        reqId !== incomeRequestSeqRef.current ||
        !isMountedRef.current ||
        activeUserIdRef.current !== reqUserId
      ) {
        return;
      }

      if (!incRes.ok) {
        setErrorMsg("Unable to retrieve income records. Please try again.");
      } else {
        const mapped = mapRawIncomes(incRes.data);
        loadedQueryKeyRef.current = queryKey;
        setIncomes(mapped);
        setNextCursor(incRes.nextCursor);
        setTotalCount(typeof incRes.total === "number" ? incRes.total : null);
        if ("earliestMonth" in incRes) {
          setServerEarliestMonth(incRes.earliestMonth ?? null);
        }
        if (isDefaultQuery) {
          saveToCache(redisIncomeKey, mapped, 3600);
        }
      }
    } catch (err) {
      if (
        controller.signal.aborted ||
        (err instanceof DOMException && err.name === "AbortError") ||
        reqId !== incomeRequestSeqRef.current
      ) {
        return;
      }
      if (isMountedRef.current && activeUserIdRef.current === reqUserId) {
        setErrorMsg("Unable to load income records.");
      }
    } finally {
      if (incomeAbortRef.current === controller) {
        incomeAbortRef.current = null;
      }
      if (
        reqId === incomeRequestSeqRef.current &&
        isMountedRef.current &&
        activeUserIdRef.current === reqUserId
      ) {
        setLoading(false);
      }
    }
  }, [user, redisIncomeKey, currentMonthYear, mapRawIncomes]);

  const loadMoreIncome = useCallback(async () => {
    if (!user || !nextCursor || loadingMore) return;
    const seqAtStart = incomeRequestSeqRef.current;
    const {
      isAllTime: queryAllTime,
      selectedMonthYear: queryMonthYear,
      categoryFilter: queryCategory,
      debouncedSearch: querySearch,
    } = latestQueryRef.current;
    setLoadingMore(true);
    try {
      const res = await fetchTransactionsPage<Record<string, unknown>>({
        type: "income",
        limit: 100,
        cursor: nextCursor,
        month: queryAllTime ? undefined : queryMonthYear,
        category: queryCategory !== "all" ? queryCategory : undefined,
        search: querySearch || undefined,
      });
      if (
        seqAtStart !== incomeRequestSeqRef.current ||
        !isMountedRef.current ||
        activeUserIdRef.current !== user.id
      ) {
        return;
      }
      if (!res.ok) {
        showToast("Load More Failed", res.error, "error");
        return;
      }
      const nextRows = mapRawIncomes(res.data);
      setIncomes((prev) => {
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
  }, [user, nextCursor, loadingMore, mapRawIncomes, showToast]);

  useEffect(() => {
    if (!user) return;
    const initTimer = setTimeout(() => {
      void fetchIncome();
    }, 0);
    return () => {
      clearTimeout(initTimer);
    };
  }, [user, isAllTime, selectedMonthYear, categoryFilter, debouncedSearch, fetchIncome]);

  useEffect(() => {
    if (!user) return;
    const initTimer = setTimeout(() => {
      void fetchAccounts();
    }, 0);

    let incTimer: ReturnType<typeof setTimeout> | null = null;
    let accTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleIncomeRefresh = () => {
      if (incTimer) clearTimeout(incTimer);
      incTimer = setTimeout(() => {
        incTimer = null;
        fetchIncome(true);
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
      .channel(`realtime-income-${user.id}`)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "income",
          filter: `user_id=eq.${user.id}`,
        },
        scheduleIncomeRefresh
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
      if (incTimer) clearTimeout(incTimer);
      if (accTimer) clearTimeout(accTimer);
      incomeAbortRef.current?.abort();
      supabase.removeChannel(channel);
    };
  }, [user, fetchIncome, fetchAccounts]);

  // Synchronize income whenever another section modifies financial data
  useEffect(() => {
    const handleDataUpdated = () => {
      fetchIncome(true);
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
  }, [fetchIncome, fetchAccounts]);


  const openAddModal = () => {
    setEditingIncome(null);
    setTitle("");
    setAmount("");
    setCategory("Salary");
    setFrequency("Monthly");
    setReceivedDate(getLocalDateString(new Date(), "Asia/Kolkata"));
    setAccountId("");
    setCreditToAccount(true);
    setNotes("");
    setTagsInput("");
    setRememberRule(false);
    setIsModalOpen(true);
  };

  const openEditModal = useCallback((item: IncomeItem) => {
    setEditingIncome(item);
    setTitle(item.title);
    setAmount(item.amount.toString());
    setCategory(item.category);
    setFrequency(item.frequency);
    setReceivedDate(item.received_date);
    setAccountId(item.account_id || "");
    setCreditToAccount(false);
    setNotes(item.notes || "");
    setTagsInput(Array.isArray(item.tags) ? item.tags.join(", ") : "");
    const suggestion = extractRuleSuggestionFromTransaction({
      title: item.title,
      notes: item.notes,
    });
    const isStatementImport = (item.notes || "").toLowerCase().includes("statement import");
    setRememberRule(Boolean(suggestion && (isNeedsReviewTransaction(item) || isStatementImport)));
    setIsModalOpen(true);
  }, []);

  const editingRuleSuggestion = useMemo(() => {
    if (!editingIncome) return null;
    return extractRuleSuggestionFromTransaction({
      title: editingIncome.title,
      notes: editingIncome.notes,
    });
  }, [editingIncome]);

  const parseTagsInput = (raw: string): string[] =>
    Array.from(
      new Set(
        raw
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean)
      )
    );

  const handleSubmitIncome = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || submitting) return;
    const parsedAmount = parseFloat(amount);
    if (!title.trim() || !Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      showToast("Invalid Income Input", "Please enter a valid title and an income amount greater than ₹0.", "warning");
      return;
    }

    setSubmitting(true);
    setErrorMsg(null);
    const parsedTags = parseTagsInput(tagsInput);
    const affectedMonth = receivedDate.slice(0, 7);

    try {
      if (editingIncome) {
        const res = await fetch("/api/v1/transactions", {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": `inc-upd-${editingIncome.id}-${Date.now()}`,
          },
          body: JSON.stringify({
            id: editingIncome.id,
            type: "income",
            title: title.trim(),
            amount: parsedAmount,
            category,
            frequency,
            account_id: accountId || null,
            date: receivedDate,
            notes: notes.trim() || null,
            tags: parsedTags,
          }),
        });
        const json = await readJsonSafe(res);

        if (!res.ok || !json?.success) {
          showToast(
            "Income Update Failed",
            extractApiErrorMessage(json, "Failed to update record."),
            "error"
          );
        } else {
          let ruleLearned = false;
          if (rememberRule && editingRuleSuggestion) {
            try {
              const ruleRes = await fetch("/api/v1/transactions/rules", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  match_field: editingRuleSuggestion.matchField,
                  match_pattern: editingRuleSuggestion.matchPattern,
                  assigned_category: category,
                  assigned_type: "INCOME",
                }),
              });
              ruleLearned = ruleRes.ok;
            } catch {
              // Non-fatal: transaction update already succeeded
            }
          }
          showToast(
            ruleLearned ? "Income Updated & Rule Learned" : "Income Updated",
            ruleLearned && editingRuleSuggestion
              ? `${title.trim()} updated and future "${editingRuleSuggestion.displayLabel}" inflows will auto-classify as ${category}.`
              : `${title.trim()} (${formatINR(parsedAmount)}) atomically updated and balances reconciled.`,
            "success"
          );
          setIsModalOpen(false);
          await invalidateAllFinancialCache(user.id, { monthPrefixes: [affectedMonth] });
          await fetchIncome(true);
          await fetchAccounts(true);
        }
      } else {
        const targetAccountId = accountId && creditToAccount ? accountId : null;
        const res = await fetch("/api/v1/transactions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": `inc-new-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          },
          body: JSON.stringify({
            type: "income",
            title: title.trim(),
            amount: parsedAmount,
            category,
            frequency,
            account_id: targetAccountId,
            date: receivedDate,
            notes: notes.trim() || null,
            tags: parsedTags,
          }),
        });
        const json = await readJsonSafe(res);

        if (!res.ok || !json?.success) {
          showToast("Income Record Failed", extractApiErrorMessage(json, "Please check inputs."), "error");
        } else {
          showToast("Income Recorded", `${title.trim()} (${formatINR(parsedAmount)}) credited to your portfolio.`, "success");
          setIsModalOpen(false);
          await invalidateAllFinancialCache(user.id, { monthPrefixes: [affectedMonth] });
          await fetchIncome(true);
          await fetchAccounts(true);
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "An unexpected error occurred.";
      showToast("Income Operation Failed", msg, "error");
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmDeleteIncome = async () => {
    if (!user || !deleteTarget || deleting) return;
    setDeleting(true);
    try {
      const res = await fetch(
        `/api/v1/transactions?id=${encodeURIComponent(deleteTarget.id)}&type=income`,
        { method: "DELETE" }
      );
      const json = await readJsonSafe(res);

      if (!res.ok || !json?.success) {
        showToast(
          "Income Deletion Failed",
          extractApiErrorMessage(json, "Could not remove income record."),
          "error"
        );
      } else {
        const matched = incomes.find((i) => i.id === deleteTarget.id);
        const affectedMonth = matched?.received_date?.slice(0, 7);
        showToast("Income Removed", `"${deleteTarget.title}" deleted and credited balance reversed.`, "info");
        setDeleteTarget(null);
        await invalidateAllFinancialCache(user.id, {
          monthPrefixes: affectedMonth ? [affectedMonth] : undefined,
        });
        await fetchIncome(true);
        await fetchAccounts(true);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Could not remove income record.";
      showToast("Income Deletion Failed", msg, "error");
    } finally {
      setDeleting(false);
    }
  };

  // Dynamic category list covering both presets and ingested categories like "Other Income"
  const availableIncomeCategories = useMemo(() => {
    const extras = incomes.map((i) => i.category).filter(Boolean);
    return Array.from(new Set([...INCOME_CATEGORIES, ...extras]));
  }, [incomes]);

  // Filtered income based on active month
  const displayedIncomes = useMemo(() => {
    return incomes.filter((i) => {
      if (!isAllTime) {
        if (!i.received_date || !i.received_date.startsWith(selectedMonthYear)) {
          return false;
        }
      }

      if (categoryFilter !== "all" && i.category !== categoryFilter) {
        return false;
      }

      if (searchTerm.trim()) {
        const q = searchTerm.toLowerCase();
        const matchesTitle = i.title.toLowerCase().includes(q);
        const matchesNotes = i.notes?.toLowerCase().includes(q);
        const matchesCat = i.category.toLowerCase().includes(q);
        const matchesTags = Array.isArray(i.tags) && i.tags.some((t) => t.toLowerCase().includes(q));
        if (!matchesTitle && !matchesNotes && !matchesCat && !matchesTags) return false;
      }

      return true;
    });
  }, [incomes, isAllTime, selectedMonthYear, categoryFilter, searchTerm]);

  // Telemetry Calculations
  const totalRawIncome = useMemo(() => {
    return displayedIncomes.reduce((acc, curr) => acc + curr.amount, 0);
  }, [displayedIncomes]);

  const categoryTotals = useMemo(() => {
    return displayedIncomes.reduce((acc, curr) => {
      acc[curr.category] = (acc[curr.category] || 0) + curr.amount;
      return acc;
    }, {} as Record<string, number>);
  }, [displayedIncomes]);

  const topCategoryEntry = useMemo(() => {
    return Object.entries(categoryTotals).sort((a, b) => b[1] - a[1])[0];
  }, [categoryTotals]);

  const averageIncome = useMemo(() => {
    if (displayedIncomes.length === 0) return 0;
    return totalRawIncome / displayedIncomes.length;
  }, [displayedIncomes, totalRawIncome]);

  const maxIncome = useMemo(() => {
    if (displayedIncomes.length === 0) return 0;
    return Math.max(...displayedIncomes.map((i) => i.amount));
  }, [displayedIncomes]);

  const resolvedCategoryColors = useMemo(() => {
    const allCats = [...INCOME_CATEGORIES, ...incomes.map((i) => i.category).filter(Boolean)];
    return buildDistinctColorMap(allCats, CATEGORY_COLORS, 24);
  }, [incomes]);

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

  // Line Chart: 6-Month Inflow Timeline Trend
  const lineChartData: LinePoint[] = useMemo(() => {
    const months: LinePoint[] = [];
    const now = new Date();
    for (let i = 5; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
      const { short: label, long: fullLabel } = formatChartMonthLabels(d);
      months.push({ key, label, fullLabel, value: 0, count: 0 });
    }

    incomes.forEach((item) => {
      if (item.received_date) {
        const itemKey = item.received_date.substring(0, 7);
        const target = months.find((m) => m.key === itemKey);
        if (target) {
          target.value = addMoney(target.value, item.amount);
          target.count = (target.count || 0) + 1;
        }
      }
    });

    if (Array.isArray(analyticsData?.monthlyCashFlowHistory)) {
      for (const h of analyticsData.monthlyCashFlowHistory) {
        const target = months.find((m) => m.key === h.month);
        if (target && target.value === 0 && Number(h.income || 0) > 0) {
          target.value = Number(h.income || 0);
        }
      }
    }

    return months;
  }, [incomes, analyticsData]);

  const accountsById = useMemo(() => {
    const map = new Map<string, AccountItem>();
    accounts.forEach((a) => map.set(a.id, a));
    return map;
  }, [accounts]);

  const handleRequestDeleteIncome = useCallback((target: { id: string; title: string }) => {
    setDeleteTarget(target);
  }, []);

  return (
    <div
      className="app-section-scroll flex-1 h-full p-4 sm:p-6 md:p-8 overflow-y-auto transition-colors select-none"
      style={{ backgroundColor: "var(--app-bg)", color: "var(--app-fg)" }}
    >
      {/* Universal Page Header */}
      <PageHeader
        title="Income & Inflows"
        description="Salaries, freelance payouts, dividends, business revenue, and recurring streams."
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
                title={!canGoPrev ? "No earlier income records" : "Previous Month"}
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
              variant="primary"
              icon={<Plus size={15} />}
              onClick={openAddModal}
            >
              Add Income
            </Button>

          </div>
        }
      />

      {errorMsg && (
        <div className="mb-6 p-4 rounded-xl text-xs border border-rose-500/30 bg-rose-500/10 text-rose-400 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <AlertCircle size={15} />
            <span>{errorMsg}</span>
          </div>
          <Button variant="ghost" size="sm" onClick={() => void fetchIncome(true)}>
            Retry
          </Button>
        </div>
      )}

      {/* ROW 1: 4 KPI METRIC CARDS */}
      {loading ? (
        <div aria-busy="true" className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 sm:gap-5 mb-6">
          <StatCardSkeleton />
          <StatCardSkeleton />
          <StatCardSkeleton />
          <StatCardSkeleton />
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 sm:gap-5 mb-6">
          {/* Card 1: Total Logged Inflow */}
          <StatCard
            title="Total Inflow Logged"
            value={<span className="text-emerald-400">{formatINR(totalRawIncome)}</span>}
            icon={<ArrowUpRight size={16} />}
            iconColor="emerald"
            subtitle={`Aggregated across ${displayedIncomes.length} inflow streams`}
          />

          {/* Card 2: Primary Income Stream */}
          <StatCard
            title="Primary Stream"
            value={
              <span className="truncate block text-lg sm:text-2xl font-bold">
                {topCategoryEntry ? topCategoryEntry[0] : "None"}
              </span>
            }
            icon={<TrendingUp size={16} />}
            iconColor="sky"
            subtitle={
              topCategoryEntry
                ? `${formatINR(topCategoryEntry[1])} • ${
                    totalRawIncome > 0
                      ? ((topCategoryEntry[1] / totalRawIncome) * 100).toFixed(1)
                      : 0
                  }% of total`
                : "No categorized income"
            }
          />

          {/* Card 3: Income Streams Volume & Averages */}
          <StatCard
            title="Inflow Frequency"
            value={`${displayedIncomes.length} Deposits`}
            icon={<Wallet size={16} />}
            iconColor="neutral"
            subtitle={<>Avg: <span className="privacy-mask">{formatINR(averageIncome)}</span> • Peak: <span className="privacy-mask">{formatINR(maxIncome)}</span></>}
          />

          {/* Card 4: Run-Rate */}
          <StatCard
            title="Annualized Inflow Pace"
            value={formatINR(totalRawIncome * (isAllTime ? 1 : 12))}
            icon={<TrendingUp size={16} />}
            iconColor="emerald"
            subtitle={
              isAllTime
                ? "Cumulative gross receipts recorded"
                : `Annualized based on ${monthDisplayTitle}`
            }
          />
        </div>
      )}

      {/* ROW 2: VISUAL CHARTS (LINE CHART + PIE CHART SIDE BY SIDE) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 mb-8">
        {/* Left Card: 6-Month Inflow Line Chart */}
        <div
          className="lg:col-span-7 rounded-2xl p-6 border border-[var(--app-border)] bg-[var(--app-card)] shadow-xs flex flex-col justify-between"
        >
          <InteractiveLineChart
            title="Inflow Trajectory"
            subtitle="6-Month Inflow Trajectory Trend"
            data={lineChartData}
            color="#10b981"
            gradientId="incomeTrendGradient"
            formatter={formatINR}
            type="income"
            emptyMessage="No income records found in the last 6 months."
            selectedKey={isAllTime ? null : selectedMonthYear}
            onPointSelect={(point) => {
              if (!point.key) return;
              setIsAllTime(false);
              setSelectedMonthYear(point.key);
            }}
          />
        </div>

        {/* Right Card: Inflow Source Allocation Donut Chart */}
        <div
          className="lg:col-span-5 rounded-2xl p-6 border border-[var(--app-border)] bg-[var(--app-card)] shadow-xs flex flex-col justify-between"
        >
          <div className="flex items-center justify-between pb-3 border-b border-[var(--app-border-subtle)]">
            <div className="flex items-center gap-1.5">
              <PieChartIcon size={14} className="text-emerald-400" />
              <h2 className="text-sm font-bold tracking-tight text-[var(--app-fg)]">Source Allocation</h2>
            </div>
            <span className="text-[10px] font-mono text-[var(--app-muted)]">
              {donutSegments.length} Sources
            </span>
          </div>

          <div className="pt-4 flex items-center justify-center">
            {loading ? (
              <div className="flex items-center justify-center h-44 w-full">
                <Skeleton className="w-36 h-36 rounded-full" />
              </div>
            ) : (
              <InteractiveDonutChart
                totalLabel="Total Inflows"
                totalValue={totalRawIncome}
                segments={donutSegments}
                formatter={formatINR}
                centerColor="#10b981"
                emptyMessage="No income data available."
                emptySubMessage="Log your first income source to view stream allocation."
                icon={<PieChartIcon size={24} className="opacity-50 text-emerald-400" />}
              />
            )}
          </div>
        </div>
      </div>

      {/* SEARCH & CATEGORY FILTER TOOLBAR */}
      <div
        className="p-3 sm:p-4 rounded-2xl border border-[var(--app-border)] bg-[var(--app-card)] mb-4 flex flex-col sm:flex-row items-center justify-between gap-3 shadow-xs"
      >
        <div className="flex items-center gap-2 w-full sm:w-auto flex-1 max-w-md">
        </div>

        <div className="flex items-center gap-2 w-full sm:w-auto">
          <CategoryFilterDropdown
            value={categoryFilter}
            onChange={setCategoryFilter}
            categories={availableIncomeCategories}
            categoryColors={resolvedCategoryColors}
            allLabel="All Sources"
            align="right"
          />
        </div>
      </div>

      {/* INCOME TRANSACTION LIST */}
      {loading ? (
        <CardSkeleton rows={8} />
      ) : displayedIncomes.length === 0 ? (
        <EmptyState
          icon={<TrendingUp size={32} className="text-emerald-400" />}
          title="No Income Records Logged"
          description={
            searchTerm || categoryFilter !== "all"
              ? "No income entries match your active search or category filter."
              : isAllTime
              ? "Start tracking your inflows by recording your salary or deposit."
              : `No deposits or revenue recorded for ${monthDisplayTitle}.`
          }
          action={
            searchTerm || categoryFilter !== "all" ? (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  setSearchTerm("");
                  setCategoryFilter("all");
                }}
              >
                Clear Filters
              </Button>
            ) : (
              <Button
                variant="primary"
                size="sm"
                icon={<Plus size={14} />}
                onClick={openAddModal}
              >
                Add Income
              </Button>
            )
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
            <div className="col-span-3">Source / Payer</div>
            <div className="col-span-2">Category & Cadence</div>
            <div className="col-span-2">Destination Account</div>
            <div className="col-span-2">Date Received</div>
            <div className="col-span-3 text-right">Inflow Amount</div>
          </div>

          {/* Transaction Rows */}
          <div className="divide-y divide-[var(--app-border-subtle)]">
            {displayedIncomes.map((item) => {
              const catColor = getCategoryColor(item.category, resolvedCategoryColors);
              const account = item.account_id ? accountsById.get(item.account_id) : undefined;
              const dateInfo = getDateDetails(item.received_date);
              return (
                <IncomeRowItem
                  key={item.id}
                  item={item}
                  catColor={catColor}
                  account={account}
                  dateInfo={dateInfo}
                  onEdit={openEditModal}
                  onDelete={handleRequestDeleteIncome}
                  formatDate={formatDisplayDate}
                />
              );
            })}
          </div>
          {(nextCursor || totalCount !== null) && (
            <div className="px-5 py-3 border-t border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-mono text-[var(--app-muted)]">
                Showing {displayedIncomes.length}
                {totalCount !== null ? ` of ${totalCount}` : ""} income record{displayedIncomes.length === 1 ? "" : "s"}
              </span>
              {nextCursor && (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  loading={loadingMore}
                  onClick={() => void loadMoreIncome()}
                >
                  Load more income
                </Button>
              )}
            </div>
          )}
        </div>
      )}

      {/* POPUP MODAL: Add / Edit Income */}
      <Modal
        isOpen={isModalOpen}
        onClose={() => !submitting && setIsModalOpen(false)}
        title={editingIncome ? "Edit Income" : "Record Income"}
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
              form="income-edit-form"
              variant="primary"
              size="sm"
              loading={submitting}
            >
              {editingIncome ? "Update Inflow" : "Record Income"}
            </Button>
          </div>
        }
      >
        <form id="income-edit-form" onSubmit={handleSubmitIncome} className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <Input
              label="Income Title / Source *"
              placeholder="e.g. Salary, Dividend, Freelance"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              required
              leftIcon={<TrendingUp size={13} />}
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
              label="Received Date *"
              type="date"
              value={receivedDate}
              onChange={(e) => setReceivedDate(e.target.value)}
              required
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <Select
              label="Source Category"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              options={availableIncomeCategories.map((cat) => ({ value: cat, label: cat }))}
            />

            <Select
              label="Deposit Into"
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

            <Select
              label="Frequency"
              value={frequency}
              onChange={(e) => setFrequency(e.target.value)}
              options={FREQUENCIES.map((freq) => ({ value: freq, label: freq }))}
            />
          </div>

          {!editingIncome && accountId && (
            <label className="flex items-center gap-2 py-1.5 px-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] text-[11px] text-[var(--app-muted)] cursor-pointer hover:border-[var(--app-border)] min-w-0">
              <input
                type="checkbox"
                checked={creditToAccount}
                onChange={(e) => setCreditToAccount(e.target.checked)}
                className="rounded accent-emerald-500 cursor-pointer shrink-0"
              />
              <BankLogo name={accounts.find((a) => a.id === accountId)?.name || ""} size={15} />
              <span className="truncate">Deposit into {accounts.find((a) => a.id === accountId)?.name} balance</span>
            </label>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <Input
              label="Notes"
              placeholder="Optional reference or payout ID"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
            />
            <Input
              label="Tags (comma-separated)"
              placeholder="e.g. bonus, freelance, dividend"
              value={tagsInput}
              onChange={(e) => setTagsInput(e.target.value)}
            />
          </div>

          {editingIncome && editingRuleSuggestion && (
            <label className="flex items-start gap-2.5 p-2.5 rounded-xl border border-indigo-500/20 bg-indigo-500/[0.06] text-[11px] cursor-pointer hover:border-indigo-500/35 transition-colors">
              <input
                type="checkbox"
                checked={rememberRule}
                onChange={(e) => setRememberRule(e.target.checked)}
                className="mt-0.5 rounded accent-indigo-500 cursor-pointer"
              />
              <div className="min-w-0">
                <p className="font-semibold text-[var(--app-fg)]">
                  Auto-learn rule for &ldquo;{editingRuleSuggestion.displayLabel}&rdquo;
                </p>
                <p className="text-[10px] text-[var(--app-muted)] mt-0.5 leading-relaxed">
                  Automatically classify future synced inflows &amp; matching uncategorized entries as <span className="text-indigo-400 font-semibold">{category}</span>.
                </p>
              </div>
            </label>
          )}
        </form>
      </Modal>

      <Modal
        isOpen={Boolean(deleteTarget)}
        onClose={() => !deleting && setDeleteTarget(null)}
        title="Delete Income Record"
        size="sm"
      >
        <div className="space-y-4">
          <p className="text-xs text-[var(--app-muted)] leading-relaxed">
            Delete <span className="font-semibold text-[var(--app-fg)]">&ldquo;{deleteTarget?.title}&rdquo;</span>? If deposited into an account, its balance will be atomically reversed.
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
              onClick={() => void handleConfirmDeleteIncome()}
            >
              Delete Record
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}

interface IncomeRowItemProps {
  item: IncomeItem;
  catColor: string;
  account?: AccountItem;
  dateInfo: { dateStr: string; weekday: string; badge: "today" | "yesterday" | null };
  onEdit: (item: IncomeItem) => void;
  onDelete: (target: { id: string; title: string }) => void;
  formatDate: (dateStr: string) => string;
}

const IncomeRowItem = memo(function IncomeRowItem({
  item,
  catColor,
  account,
  dateInfo,
  onEdit,
  onDelete,
  formatDate,
}: IncomeRowItemProps) {
  const display = formatTransactionDisplay({
    title: item.title,
    notes: item.notes,
    category: item.category,
    frequency: item.frequency,
    tags: item.tags,
    direction: "CREDIT",
  });

  return (
    <div className="transition-colors hover:bg-[var(--app-card-hover)] group">
      <div className="hidden md:grid grid-cols-12 items-center gap-4 py-3.5 px-5">
        <div className="col-span-3 flex items-center gap-3.5 min-w-0 pr-2">
          <EntityLogo name={display.displayTitle} category={item.category} size={40} />
          <div className="min-w-0">
            <button
              type="button"
              onClick={() => onEdit(item)}
              className="w-full text-left font-bold text-sm tracking-tight truncate hover:text-emerald-400 transition-colors cursor-pointer block text-[var(--app-fg)] focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 rounded"
              title={display.rawTooltip}
            >
              {display.displayTitle}
            </button>
            <p className="text-[11px] text-[var(--app-muted)] truncate mt-0.5" title={display.rawTooltip}>
              {display.displaySubtitle}
            </p>
            {display.visibleTags.length > 0 && (
              <div className="flex flex-wrap items-center gap-1 mt-1">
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

        <div className="col-span-2 flex items-center gap-1.5 flex-wrap">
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
          {display.displayFrequency && (
            <span className="text-[10px] font-mono text-[var(--app-muted)] px-2 py-0.5 rounded-md border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] shrink-0">
              {display.displayFrequency}
            </span>
          )}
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
            <div className="text-base font-bold font-mono tracking-tight text-emerald-400 tabular-nums whitespace-nowrap">
              +{formatINR(item.amount)}
            </div>
            <span className="text-[10px] uppercase font-mono tracking-wider text-[var(--app-muted)] opacity-60">
              Credited
            </span>
          </div>

          <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity shrink-0">
            <button
              type="button"
              onClick={() => onEdit(item)}
              title="Edit Income"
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
            <div className="text-sm font-bold font-mono text-emerald-400 tabular-nums whitespace-nowrap">
              +{formatINR(item.amount)}
            </div>
            <span className="text-[9px] uppercase font-mono text-[var(--app-muted)]">Credited</span>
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
            <span className="text-[10px] font-mono text-[var(--app-muted)] flex items-center gap-1 px-1.5 py-0.5 rounded bg-[var(--app-card-subtle)] border border-[var(--app-border-subtle)]">
              <BankLogo name={account?.name || "Cash"} size={11} />
              <span>{account?.name || "Cash in Hand"}</span>
              {account?.last_four && <span className="opacity-70">••{account.last_four}</span>}
            </span>
            <span className="text-[10px] font-mono text-[var(--app-muted)] flex items-center gap-1">
              <Calendar size={10} />
              {formatDate(item.received_date)}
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
