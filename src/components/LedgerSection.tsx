"use client";

import React, { useState, useEffect, useMemo, useCallback, useRef, memo } from "react";
import { addMoney, formatINRFlex as formatINR, subMoney, summarizeAccountBalances } from "@/utils/money";
import {
  BookOpen,
  Trash2,
  Wallet,
  TrendingUp,
  TrendingDown,
  ArrowUpDown,
  AlertCircle,
  RotateCcw,
  ChevronLeft,
  ChevronRight,
  ArrowRightLeft,
  Scale,
  ShieldAlert,
  Search,
  X,
} from "lucide-react";
import { createClient } from "@/utils/supabase/client";
import { useToast } from "@/context/ToastContext";
import { useAuth } from "@/context/AuthContext";
import BankLogo from "@/components/BankLogo";
import EntityLogo from "@/components/EntityLogo";
import { formatTransactionDisplay } from "@/utils/transactionDisplay";
import { getSignedNetExpenseAmount, parseExpenseSemantics } from "@/utils/transactionSemantics";
import { CACHE_KEYS, getUserCacheKey } from "@/utils/cacheKeys";
import { saveToCache, invalidateCacheKeys, getFromLocalCache, invalidateAllFinancialCache } from "@/utils/cacheClient";
import {
  getCurrentMonthYear,
  getLocalDateString,
  formatMonthDisplay,
  formatDisplayDate,
  getEarliestDataMonth,
  computeNextMonth,
  computePrevMonth,
} from "@/utils/monthUtils";
import {
  fetchTransactionsPage,
  fetchTransfersPage,
  fetchWithNetworkRetry,
  readJsonSafe,
  extractApiErrorMessage,
} from "@/utils/apiClient";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { Badge } from "@/components/ui/Badge";
import { Modal } from "@/components/ui/Modal";
import { StatCard } from "@/components/ui/StatCard";
import { PageHeader } from "@/components/ui/PageHeader";
import { EmptyState } from "@/components/ui/EmptyState";
import { CardSkeleton, StatCardSkeleton } from "@/components/ui/Skeleton";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { ReconciliationCentreTab } from "@/components/intelligence/ReconciliationCentreTab";

const DEFAULT_CASH_ID = "00000000-0000-0000-0000-000000000001";

interface RawIncomeItem {
  id: string;
  title: string;
  amount: number;
  category: string;
  frequency: string;
  account_id?: string | null;
  received_date: string;
  notes?: string | null;
  created_at?: string;
}

interface RawExpenseItem {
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

interface RawTransferItem {
  id: string;
  from_account_id: string;
  to_account_id: string;
  amount: number;
  transfer_date: string;
  notes?: string | null;
  created_at?: string;
}

interface AccountItem {
  id: string;
  name: string;
  type: string;
  balance: number;
  last_four?: string;
  created_at?: string;
  classification?: "asset" | "liability";
}

export interface LedgerEntry {
  id: string;
  sourceType: "income" | "expense" | "transfer";
  type: "CREDIT" | "DEBIT" | "TRANSFER";
  title: string;
  amount: number;
  category: string;
  account_id?: string | null;
  date: string; // YYYY-MM-DD
  notes?: string | null;
  tags?: string[];
  frequency?: string;
  created_at?: string;
  account?: AccountItem | null;
  toAccount?: AccountItem | null;
  runningBalance?: number;
}

export default function LedgerSection() {
  const { user } = useAuth();
  const { showToast } = useToast();

  const redisLedgerKey = getUserCacheKey(user?.id, CACHE_KEYS.LEDGER);
  const redisIncomeKey = getUserCacheKey(user?.id, CACHE_KEYS.INCOME);
  const redisExpensesKey = getUserCacheKey(user?.id, CACHE_KEYS.EXPENSES);
  const redisAccountsKey = getUserCacheKey(user?.id, CACHE_KEYS.ACCOUNTS);

  // Synchronous Tier 1 & 2 Local Cache load (0ms latency)
  const initialCache = useMemo(() => {
    return getFromLocalCache<{
      incomes: RawIncomeItem[];
      expenses: RawExpenseItem[];
      transfers?: RawTransferItem[];
      accounts: AccountItem[];
    }>(redisLedgerKey);
  }, [redisLedgerKey]);

  // Raw Data State
  const [ledgerView, setLedgerView] = useState<"passbook" | "journals" | "reconciliation">("passbook");
  const [incomes, setIncomes] = useState<RawIncomeItem[]>(initialCache?.incomes || []);
  const [expenses, setExpenses] = useState<RawExpenseItem[]>(initialCache?.expenses || []);
  const [transfers, setTransfers] = useState<RawTransferItem[]>(initialCache?.transfers || []);
  const [accounts, setAccounts] = useState<AccountItem[]>(initialCache?.accounts || []);
  const [loading, setLoading] = useState<boolean>(!initialCache);
  const [loadingMore, setLoadingMore] = useState<boolean>(false);
  const [nextCursors, setNextCursors] = useState<{
    income: string | null;
    expense: string | null;
    transfer: string | null;
  }>({ income: null, expense: null, transfer: null });
  const [searchTerm, setSearchTerm] = useState("");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Double-entry journals state
  const [journalData, setJournalData] = useState<{
    journals: Array<{
      id: string;
      entry_date: string;
      description: string;
      entry_type: string;
      source_table: string | null;
      currency: string;
      postings: Array<{
        id: string;
        direction: "DEBIT" | "CREDIT";
        amountInr: number;
        memo: string | null;
        account: { account_code: string; name: string; account_type: string } | null;
      }>;
    }>;
    trialBalance: Array<{ accountType: string; debitsInr: number; creditsInr: number; netInr: number }>;
    totalDebitsInr: number;
    totalCreditsInr: number;
    isBalanced: boolean;
    migrationPending?: boolean;
  } | null>(null);
  const [loadingJournals, setLoadingJournals] = useState(false);
  const [journalError, setJournalError] = useState<string | null>(null);
  const inFlightRef = useRef<boolean>(false);
  const pendingRefetchRef = useRef<boolean>(false);
  const isMountedRef = useRef<boolean>(true);
  const activeUserIdRef = useRef<string | null>(user?.id ?? null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const [trackedUserId, setTrackedUserId] = useState<string | null>(user?.id ?? null);
  if (trackedUserId !== (user?.id ?? null)) {
    setTrackedUserId(user?.id ?? null);
    if (!user) {
      setIncomes([]);
      setExpenses([]);
      setTransfers([]);
      setAccounts([]);
      setLoading(false);
    }
  }

  useEffect(() => {
    activeUserIdRef.current = user?.id ?? null;
  }, [user]);

  // Active month in YYYY-MM format with strict boundary constraints
  const currentMonthYear = useMemo(() => getCurrentMonthYear(), []);
  const [rawSelectedMonthYear, setSelectedMonthYear] = useState<string>(() => getCurrentMonthYear());
  const [isAllTime, setIsAllTime] = useState<boolean>(false);

  // Compute earliest month that actually has ledger records (including transfers)
  const earliestMonthYear = useMemo(() => {
    const dates = [
      ...incomes.map((i) => i.received_date),
      ...expenses.map((e) => e.expense_date),
      ...transfers.map((t) => t.transfer_date),
    ];
    return getEarliestDataMonth(dates, currentMonthYear);
  }, [incomes, expenses, transfers, currentMonthYear]);

  const selectedMonthYear =
    rawSelectedMonthYear > currentMonthYear
      ? currentMonthYear
      : earliestMonthYear && rawSelectedMonthYear < earliestMonthYear
        ? earliestMonthYear
        : rawSelectedMonthYear;

  const canGoPrev = selectedMonthYear > earliestMonthYear;
  const canGoNext = selectedMonthYear < currentMonthYear;
  const isCurrentMonth = selectedMonthYear === currentMonthYear;

  const monthDisplayTitle = useMemo(() => {
    return formatMonthDisplay(selectedMonthYear);
  }, [selectedMonthYear]);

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

  // Modals
  const [selectedVoucher, setSelectedVoucher] = useState<LedgerEntry | null>(null);
  const [isDeleteModalOpen, setIsDeleteModalOpen] = useState(false);
  const [entryToDelete, setEntryToDelete] = useState<LedgerEntry | null>(null);
  const [deleting, setDeleting] = useState(false);

  // Format currency into Indian Numbering System

  // Format Date cleanly without UTC-offset shift on YYYY-MM-DD strings
  const formatDateDisplay = (dateStr: string) => {
    if (!dateStr) return "—";
    return formatDisplayDate(dateStr);
  };

  const todayStr = getLocalDateString(new Date(), "Asia/Kolkata");
  const [ty, tm, td] = todayStr.split("-").map(Number);
  const yesterdayStr = new Date(Date.UTC(ty, tm - 1, td - 1)).toISOString().slice(0, 10);

  // Get relative date tag
  const getRelativeDateTag = (dateStr: string) => {
    if (dateStr === todayStr) return "Today";
    if (dateStr === yesterdayStr) return "Yesterday";
    return null;
  };

  // Invalidate Redis caches across all related user-scoped keys
  const invalidateAllCaches = async (affectedMonth?: string) => {
    if (user?.id) {
      await invalidateAllFinancialCache(user.id, {
        monthPrefixes: affectedMonth ? [affectedMonth] : undefined,
      });
    }
    await invalidateCacheKeys([
      redisLedgerKey,
      redisIncomeKey,
      redisExpensesKey,
      redisAccountsKey,
    ]);
  };

  const mapRawIncomeRows = useCallback((rows: Record<string, unknown>[]): RawIncomeItem[] => {
    return rows
      .filter((item) => {
        const txType = String(item.transaction_type || "").toLowerCase();
        if (txType === "transfer" || txType === "transfer_in" || txType === "transfer_out") return false;
        if (item.transfer_id) return false;
        return true;
      })
      .map((item) => ({
        id: String(item.id),
        title: String(item.title || ""),
        amount: Number(item.amount) || 0,
        category: String(item.category || "Other"),
        frequency: String(item.frequency || "Monthly"),
        account_id: item.account_id ? String(item.account_id) : null,
        received_date: String(item.received_date || item.date || ""),
        notes: item.notes ? String(item.notes) : null,
        created_at: item.created_at ? String(item.created_at) : undefined,
      }));
  }, []);

  const mapRawExpenseRows = useCallback((rows: Record<string, unknown>[]): RawExpenseItem[] => {
    return rows
      .filter((item) => {
        const txType = String(item.transaction_type || "").toLowerCase();
        if (txType === "transfer" || txType === "transfer_in" || txType === "transfer_out") return false;
        if (item.transfer_id) return false;
        return true;
      })
      .map((item) => ({
        id: String(item.id),
        title: String(item.title || ""),
        amount: Number(item.amount) || 0,
        category: String(item.category || "Other"),
        account_id: item.account_id ? String(item.account_id) : null,
        expense_date: String(item.expense_date || item.date || ""),
        notes: item.notes ? String(item.notes) : null,
        tags: Array.isArray(item.tags) ? (item.tags as string[]) : [],
        created_at: item.created_at ? String(item.created_at) : undefined,
      }));
  }, []);

  const mapRawTransferRows = useCallback((rows: Record<string, unknown>[]): RawTransferItem[] => {
    return rows.map((t) => ({
      id: String(t.id),
      from_account_id: String(t.from_account_id || ""),
      to_account_id: String(t.to_account_id || ""),
      amount: Number(t.amount) || 0,
      transfer_date: String(t.transfer_date || ""),
      notes: t.notes ? String(t.notes) : null,
      created_at: t.created_at ? String(t.created_at) : undefined,
    }));
  }, []);

  // Fetch Paginated Ledger Telemetry (100 rows per source per page + Load more)
  const fetchAllData = useCallback(async (skipCache = false) => {
    if (!user) return;
    const reqUserId = user.id;
    if (inFlightRef.current) {
      pendingRefetchRef.current = true;
      return;
    }
    inFlightRef.current = true;

    const isDefaultMonth = !isAllTime && selectedMonthYear === currentMonthYear;
    let shouldBypassCache = skipCache || !isDefaultMonth;
    try {
      await Promise.resolve();
      if (!isMountedRef.current || activeUserIdRef.current !== reqUserId) return;
      setErrorMsg(null);

      let keepFetching = true;
      while (keepFetching) {
        keepFetching = false;
        if (!shouldBypassCache) {
          const cached = getFromLocalCache<{
            incomes: RawIncomeItem[];
            expenses: RawExpenseItem[];
            transfers?: RawTransferItem[];
            accounts: AccountItem[];
          }>(redisLedgerKey);
          if (cached) {
            if (Array.isArray(cached.incomes)) setIncomes(cached.incomes);
            if (Array.isArray(cached.expenses)) setExpenses(cached.expenses);
            if (Array.isArray(cached.transfers)) setTransfers(cached.transfers);
            if (Array.isArray(cached.accounts)) setAccounts(cached.accounts);
            setLoading(false);
          }
        }

        const monthParam = isAllTime ? undefined : selectedMonthYear;
        const [accHttpRes, incRes, expRes, trRes] = await Promise.all([
          fetchWithNetworkRetry("/api/v1/accounts"),
          fetchTransactionsPage<Record<string, unknown>>({ type: "income", limit: 100, month: monthParam }),
          fetchTransactionsPage<Record<string, unknown>>({ type: "expense", limit: 100, month: monthParam }),
          fetchTransfersPage<Record<string, unknown>>({ limit: 100, month: monthParam }),
        ]);
        const accJson = await readJsonSafe<{ success?: boolean; data?: Array<Record<string, unknown>> }>(accHttpRes);

        if (!isMountedRef.current || activeUserIdRef.current !== reqUserId) return;

        if (!accHttpRes.ok || !accJson?.success || !Array.isArray(accJson.data) || !incRes.ok || !expRes.ok || !trRes.ok) {
          setErrorMsg("Unable to synchronize complete ledger. Check network connectivity.");
        } else {
          const mappedAccounts: AccountItem[] = accJson.data.map((a) => {
            const name = String(a.name || "");
            const type = String(a.type || "Savings Account");
            const rawClass = a.classification as "asset" | "liability" | undefined;
            return {
              id: String(a.id),
              name,
              type,
              balance: Number(a.balance) || 0,
              classification:
                rawClass ||
                (type.toLowerCase().includes("credit") ||
                name.toLowerCase().includes("credit") ||
                type.toLowerCase().includes("loan")
                  ? "liability"
                  : "asset"),
              last_four: a.last_four ? String(a.last_four) : undefined,
              created_at: a.created_at ? String(a.created_at) : undefined,
            };
          });

          mappedAccounts.sort((a, b) => {
            if (a.id === DEFAULT_CASH_ID || a.type === "Liquid Cash") return -1;
            if (b.id === DEFAULT_CASH_ID || b.type === "Liquid Cash") return 1;
            return a.name.localeCompare(b.name);
          });

          const mappedIncome = mapRawIncomeRows(incRes.data);
          const mappedExpenses = mapRawExpenseRows(expRes.data);
          const mappedTransfers = mapRawTransferRows(trRes.data);

          setAccounts(mappedAccounts);
          setIncomes(mappedIncome);
          setExpenses(mappedExpenses);
          setTransfers(mappedTransfers);
          setNextCursors({
            income: incRes.nextCursor,
            expense: expRes.nextCursor,
            transfer: trRes.nextCursor,
          });

          if (isDefaultMonth) {
            saveToCache(
              redisLedgerKey,
              {
                incomes: mappedIncome,
                expenses: mappedExpenses,
                transfers: mappedTransfers,
                accounts: mappedAccounts,
              },
              3600
            );
          }
        }

        if (pendingRefetchRef.current && isMountedRef.current && activeUserIdRef.current === reqUserId) {
          pendingRefetchRef.current = false;
          shouldBypassCache = true;
          keepFetching = true;
        }
      }
    } catch {
      if (isMountedRef.current && activeUserIdRef.current === reqUserId) {
        setErrorMsg("Unable to load ledger entries. Please try again.");
      }
    } finally {
      inFlightRef.current = false;
      pendingRefetchRef.current = false;
      if (isMountedRef.current && activeUserIdRef.current === reqUserId) {
        setLoading(false);
      }
    }
  }, [user, redisLedgerKey, isAllTime, selectedMonthYear, currentMonthYear, mapRawIncomeRows, mapRawExpenseRows, mapRawTransferRows]);

  const loadMoreLedgerEntries = useCallback(async () => {
    if (!user || loadingMore) return;
    if (!nextCursors.income && !nextCursors.expense && !nextCursors.transfer) return;
    setLoadingMore(true);
    try {
      const monthParam = isAllTime ? undefined : selectedMonthYear;
      const [incRes, expRes, trRes] = await Promise.all([
        nextCursors.income
          ? fetchTransactionsPage<Record<string, unknown>>({
              type: "income",
              limit: 100,
              cursor: nextCursors.income,
              month: monthParam,
            })
          : Promise.resolve(null),
        nextCursors.expense
          ? fetchTransactionsPage<Record<string, unknown>>({
              type: "expense",
              limit: 100,
              cursor: nextCursors.expense,
              month: monthParam,
            })
          : Promise.resolve(null),
        nextCursors.transfer
          ? fetchTransfersPage<Record<string, unknown>>({
              limit: 100,
              cursor: nextCursors.transfer,
              month: monthParam,
            })
          : Promise.resolve(null),
      ]);

      if (!isMountedRef.current || activeUserIdRef.current !== user.id) return;

      if (incRes && incRes.ok) {
        const rows = mapRawIncomeRows(incRes.data);
        setIncomes((prev) => {
          const seen = new Set(prev.map((x) => x.id));
          return [...prev, ...rows.filter((x) => !seen.has(x.id))];
        });
        setNextCursors((prev) => ({ ...prev, income: incRes.nextCursor }));
      }
      if (expRes && expRes.ok) {
        const rows = mapRawExpenseRows(expRes.data);
        setExpenses((prev) => {
          const seen = new Set(prev.map((x) => x.id));
          return [...prev, ...rows.filter((x) => !seen.has(x.id))];
        });
        setNextCursors((prev) => ({ ...prev, expense: expRes.nextCursor }));
      }
      if (trRes && trRes.ok) {
        const rows = mapRawTransferRows(trRes.data);
        setTransfers((prev) => {
          const seen = new Set(prev.map((x) => x.id));
          return [...prev, ...rows.filter((x) => !seen.has(x.id))];
        });
        setNextCursors((prev) => ({ ...prev, transfer: trRes.nextCursor }));
      }
    } finally {
      if (isMountedRef.current) setLoadingMore(false);
    }
  }, [user, loadingMore, nextCursors, isAllTime, selectedMonthYear, mapRawIncomeRows, mapRawExpenseRows, mapRawTransferRows]);

  const loadLedgerJournals = useCallback(async () => {
    if (!user) return;
    setLoadingJournals(true);
    setJournalError(null);
    try {
      const res = await fetchWithNetworkRetry("/api/v1/ledger/journals?limit=50");
      const json = await readJsonSafe<{ success?: boolean; data?: typeof journalData }>(res);
      if (!res.ok || !json?.success) {
        setJournalError(extractApiErrorMessage(json, "Double-entry journals are unavailable right now."));
        return;
      }
      setJournalData(json.data ?? null);
    } catch {
      setJournalError("Network error while loading double-entry journals.");
    } finally {
      setLoadingJournals(false);
    }
  }, [user]);

  useEffect(() => {
    if (ledgerView === "journals" && user) {
      const t = setTimeout(() => {
        void loadLedgerJournals();
      }, 0);
      return () => clearTimeout(t);
    }
  }, [ledgerView, user, loadLedgerJournals]);

  useEffect(() => {
    if (!user) return;
    const initTimer = setTimeout(() => {
      void fetchAllData();
    }, 0);

    let realtimeTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleLedgerRefresh = () => {
      if (realtimeTimer) clearTimeout(realtimeTimer);
      realtimeTimer = setTimeout(() => {
        realtimeTimer = null;
        fetchAllData(true);
      }, 350);
    };

    const supabase = createClient();
    const channel = supabase
      .channel(`realtime-ledger-${user.id}`)
      .on("postgres_changes", { event: "*", schema: "public", table: "income", filter: `user_id=eq.${user.id}` }, scheduleLedgerRefresh)
      .on("postgres_changes", { event: "*", schema: "public", table: "expenses", filter: `user_id=eq.${user.id}` }, scheduleLedgerRefresh)
      .on("postgres_changes", { event: "*", schema: "public", table: "accounts", filter: `user_id=eq.${user.id}` }, scheduleLedgerRefresh)
      .on("postgres_changes", { event: "*", schema: "public", table: "transfers", filter: `user_id=eq.${user.id}` }, scheduleLedgerRefresh)
      .subscribe();

    return () => {
      clearTimeout(initTimer);
      if (realtimeTimer) clearTimeout(realtimeTimer);
      supabase.removeChannel(channel);
    };
  }, [user, fetchAllData]);

  // Synchronize ledger whenever another section modifies financial data
  useEffect(() => {
    const handleDataUpdated = () => {
      fetchAllData(true);
    };
    if (typeof window !== "undefined") {
      window.addEventListener("arthax:financial_data_updated", handleDataUpdated);
    }
    return () => {
      if (typeof window !== "undefined") {
        window.removeEventListener("arthax:financial_data_updated", handleDataUpdated);
      }
    };
  }, [fetchAllData]);

  const accountsMap = useMemo(() => {
    const map = new Map<string, AccountItem>();
    accounts.forEach((a) => map.set(a.id, a));
    return map;
  }, [accounts]);

  const totalPortfolioBalance = useMemo(() => {
    return summarizeAccountBalances(accounts).netAccountBalance;
  }, [accounts]);

  // Master Chronological Ledger & Running Balance Calculation
  const fullUnifiedLedger = useMemo(() => {
    const incomeEntries: LedgerEntry[] = incomes.map((inc) => ({
      id: inc.id,
      sourceType: "income",
      type: "CREDIT",
      title: inc.title,
      amount: inc.amount,
      category: inc.category,
      account_id: inc.account_id,
      date: inc.received_date,
      notes: inc.notes,
      frequency: inc.frequency,
      created_at: inc.created_at,
      account: inc.account_id ? accountsMap.get(inc.account_id) || null : null,
    }));

    const expenseEntries: LedgerEntry[] = expenses.map((exp) => ({
      id: exp.id,
      sourceType: "expense",
      type: "DEBIT",
      title: exp.title,
      amount: exp.amount,
      category: exp.category,
      account_id: exp.account_id,
      date: exp.expense_date,
      notes: exp.notes,
      tags: exp.tags,
      created_at: exp.created_at,
      account: exp.account_id ? accountsMap.get(exp.account_id) || null : null,
    }));

    const transferEntries: LedgerEntry[] = transfers.map((tr) => {
      const fromAcc = accountsMap.get(tr.from_account_id) || null;
      const toAcc = accountsMap.get(tr.to_account_id) || null;
      return {
        id: tr.id,
        sourceType: "transfer",
        type: "TRANSFER",
        title: `Transfer: ${fromAcc?.name || "Source"} → ${toAcc?.name || "Destination"}`,
        amount: tr.amount,
        category: "Transfer",
        account_id: tr.from_account_id,
        date: tr.transfer_date,
        notes: tr.notes,
        created_at: tr.created_at,
        account: fromAcc,
        toAccount: toAcc,
      };
    });

    const combined = [...incomeEntries, ...expenseEntries, ...transferEntries];
    combined.sort((a, b) => {
      const dateA = new Date(a.date).getTime();
      const dateB = new Date(b.date).getTime();
      if (dateA !== dateB) return dateA - dateB;
      const createdA = a.created_at ? new Date(a.created_at).getTime() : 0;
      const createdB = b.created_at ? new Date(b.created_at).getTime() : 0;
      return createdA - createdB;
    });

    let totalCredits = 0;
    let totalDebits = 0;
    combined.forEach((e) => {
      if (e.type === "CREDIT" && e.account_id) {
        totalCredits = addMoney(totalCredits, e.amount);
      } else if (e.type === "DEBIT" && e.account_id) {
        totalDebits = addMoney(totalDebits, e.amount);
      }
    });

    const baselinePortfolio = subMoney(totalPortfolioBalance, subMoney(totalCredits, totalDebits));

    let running = baselinePortfolio;
    combined.forEach((entry) => {
      if (entry.type === "CREDIT" && entry.account_id) {
        running = addMoney(running, entry.amount);
      } else if (entry.type === "DEBIT" && entry.account_id) {
        running = subMoney(running, entry.amount);
      }
      entry.runningBalance = running;
    });

    return combined;
  }, [incomes, expenses, transfers, accountsMap, totalPortfolioBalance]);

  // Filtered ledger entries
  const ledgerEntries = useMemo(() => {
    let list = fullUnifiedLedger;
    if (!isAllTime) {
      list = list.filter((e) => Boolean(e.date && e.date.startsWith(selectedMonthYear)));
    }
    if (searchTerm.trim()) {
      const q = searchTerm.trim().toLowerCase();
      list = list.filter(
        (e) =>
          e.title.toLowerCase().includes(q) ||
          e.category.toLowerCase().includes(q) ||
          (e.notes && e.notes.toLowerCase().includes(q)) ||
          (e.account?.name && e.account.name.toLowerCase().includes(q))
      );
    }

    return [...list].sort((a, b) => {
      const diff = new Date(b.date).getTime() - new Date(a.date).getTime();
      if (diff !== 0) return diff;
      const createdA = a.created_at ? new Date(a.created_at).getTime() : 0;
      const createdB = b.created_at ? new Date(b.created_at).getTime() : 0;
      return createdB - createdA;
    });
  }, [fullUnifiedLedger, isAllTime, selectedMonthYear, searchTerm]);

  const handleSelectVoucher = useCallback((entry: LedgerEntry) => {
    setSelectedVoucher(entry);
  }, []);

  const hasMoreLedger = Boolean(nextCursors.income || nextCursors.expense || nextCursors.transfer);

  // Financial KPI Calculations
  const kpiMetrics = useMemo(() => {
    let creditsTotal = 0;
    let creditsCount = 0;
    let debitsTotal = 0;
    let debitsCount = 0;

    const sourceEntries = isAllTime
      ? fullUnifiedLedger
      : fullUnifiedLedger.filter((e) => Boolean(e.date && e.date.startsWith(selectedMonthYear)));

    sourceEntries.forEach((entry) => {
      if (entry.type === "CREDIT") {
        creditsTotal = addMoney(creditsTotal, entry.amount);
        creditsCount += 1;
      } else if (entry.type === "DEBIT") {
        const net = Math.max(
          0,
          getSignedNetExpenseAmount({
            amount: entry.amount,
            category: entry.category,
            title: entry.title,
            notes: entry.notes,
            tags: entry.tags,
          })
        );
        debitsTotal = addMoney(debitsTotal, net);
        if (!parseExpenseSemantics({ amount: entry.amount, tags: entry.tags }).excludeFromCashflow) {
          debitsCount += 1;
        }
      }
    });

    const netFlow = subMoney(creditsTotal, debitsTotal);
    const totalVolume = addMoney(creditsTotal, debitsTotal);

    return {
      creditsTotal,
      creditsCount,
      debitsTotal,
      debitsCount,
      netFlow,
      totalVolume,
    };
  }, [fullUnifiedLedger, isAllTime, selectedMonthYear]);

  // Prompt Delete Entry
  const promptDeleteEntry = useCallback((entry: LedgerEntry, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    setEntryToDelete(entry);
    setIsDeleteModalOpen(true);
  }, []);

  // Atomic Delete & Reverse Transaction via backend API routes
  const confirmDeleteAndReverse = async () => {
    if (!entryToDelete || !user || deleting) return;

    setDeleting(true);
    const affectedMonth = entryToDelete.date?.slice(0, 7);

    try {
      const endpoint =
        entryToDelete.sourceType === "transfer"
          ? `/api/v1/transfers?id=${encodeURIComponent(entryToDelete.id)}`
          : `/api/v1/transactions?id=${encodeURIComponent(entryToDelete.id)}&type=${encodeURIComponent(
              entryToDelete.sourceType
            )}`;

      const res = await fetch(endpoint, { method: "DELETE" });
      const json = await readJsonSafe<{ success?: boolean }>(res);

      if (!res.ok || !json?.success) {
        showToast(
          entryToDelete.sourceType === "transfer" ? "Reversal Failed" : "Deletion Failed",
          extractApiErrorMessage(json, "Could not delete ledger entry."),
          "error"
        );
      } else {
        showToast(
          entryToDelete.sourceType === "transfer" ? "Transfer Reversed" : "Transaction Reversed",
          entryToDelete.sourceType === "transfer"
            ? `"${entryToDelete.title}" reversed and both account balances restored.`
            : `"${entryToDelete.title}" deleted and balance reconciled.`,
          "info"
        );
        setIsDeleteModalOpen(false);
        if (selectedVoucher?.id === entryToDelete.id) {
          setSelectedVoucher(null);
        }
        setEntryToDelete(null);
        await invalidateAllCaches(affectedMonth);
        await fetchAllData(true);
      }
    } catch {
      showToast("Reversal Failed", "Failed to reverse transaction and restore balance.", "error");
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div
      className="app-section-scroll flex-1 h-full p-3.5 sm:p-6 md:p-8 overflow-y-auto transition-colors select-none"
      style={{ backgroundColor: "var(--app-bg)", color: "var(--app-fg)" }}
    >
      {/* SECTION HEADER */}
      <PageHeader
        title="General Ledger"
        description="Double-entry statements, passbooks, and chronologically reconciled running balances."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {/* Month Stepper */}
            <div
              className="flex items-center rounded-xl border p-0.5 text-xs font-mono"
              style={{
                borderColor: "var(--app-border)",
                backgroundColor: "var(--app-card)",
              }}
            >
              <button
                type="button"
                onClick={handlePrevMonth}
                disabled={!canGoPrev}
                aria-label="Previous month"
                title={!canGoPrev ? "No earlier ledger records" : "Previous Month"}
                className={`p-1.5 rounded-lg transition-all ${
                  !canGoPrev
                    ? "opacity-25 cursor-not-allowed"
                    : "opacity-70 hover:opacity-100 cursor-pointer"
                }`}
              >
                <ChevronLeft size={14} />
              </button>
              <span className="px-3 font-semibold min-w-[110px] text-center">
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
                    : "opacity-70 hover:opacity-100 cursor-pointer"
                }`}
              >
                <ChevronRight size={14} />
              </button>
              {!isCurrentMonth && !isAllTime && (
                <button
                  type="button"
                  onClick={handleResetToCurrentMonth}
                  className="ml-1 px-2 py-1 text-[10px] uppercase font-bold rounded-md border cursor-pointer opacity-70 hover:opacity-100"
                  style={{ borderColor: "var(--app-border-subtle)" }}
                >
                  Today
                </button>
              )}
            </div>

            {/* All Time Toggle */}
            <Button
              variant={isAllTime ? "primary" : "secondary"}
              size="sm"
              onClick={() => setIsAllTime(!isAllTime)}
            >
              All Time
            </Button>
          </div>
        }
      />

      {errorMsg && (
        <div
          className="mb-6 p-4 rounded-xl text-xs border flex items-center justify-between gap-3 text-rose-400"
          style={{
            borderColor: "var(--app-border)",
            backgroundColor: "var(--app-card)",
          }}
        >
          <div className="flex items-center gap-3">
            <AlertCircle size={16} className="flex-shrink-0" />
            <span>{errorMsg}</span>
          </div>
          <Button size="xs" variant="ghost" onClick={() => void fetchAllData(true)}>
            Retry
          </Button>
        </div>
      )}

      {/* KPI OVERVIEW SUMMARY METRICS */}
      {loading ? (
        <div aria-busy="true" className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
          <StatCardSkeleton />
          <StatCardSkeleton />
          <StatCardSkeleton />
          <StatCardSkeleton />
        </div>
      ) : (
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
        <StatCard
          title="Credits (Inflow)"
          value={
            <span className="text-emerald-400 font-mono font-extrabold">
              +{formatINR(kpiMetrics.creditsTotal)}
            </span>
          }
          subtitle={`${kpiMetrics.creditsCount} transactions • deposits & salaries`}
          icon={<TrendingUp size={16} />}
          iconColor="emerald"
        />

        <StatCard
          title="Debits (Outflow)"
          value={
            <span className="text-rose-400 font-mono font-extrabold">
              -{formatINR(kpiMetrics.debitsTotal)}
            </span>
          }
          subtitle={`${kpiMetrics.debitsCount} transactions • expenses & bills`}
          icon={<TrendingDown size={16} />}
          iconColor="rose"
        />

        <StatCard
          title="Net Movement"
          value={
            <span
              className={`font-mono font-extrabold ${
                kpiMetrics.netFlow >= 0 ? "text-emerald-400" : "text-rose-400"
              }`}
            >
              {kpiMetrics.netFlow >= 0 ? "+" : ""}
              {formatINR(kpiMetrics.netFlow)}
            </span>
          }
          subtitle={
            kpiMetrics.netFlow >= 0
              ? "Surplus net flow for period"
              : "Deficit net flow for period"
          }
          icon={<ArrowUpDown size={16} />}
          iconColor={kpiMetrics.netFlow >= 0 ? "emerald" : "rose"}
        />

        <StatCard
          title="Total Portfolio Net"
          value={<span className="font-mono font-extrabold">{formatINR(totalPortfolioBalance)}</span>}
          subtitle={<>Turnover Volume: <span className="privacy-mask">{formatINR(kpiMetrics.totalVolume)}</span></>}
          icon={<Wallet size={16} />}
          iconColor="sky"
        />
      </div>
      )}

      {/* LEDGER SUB-VIEWS */}
      <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
        <SegmentedControl
          ariaLabel="Ledger views"
          options={[
            {
              value: "passbook",
              label: (
                <span className="flex items-center gap-1.5">
                  <BookOpen size={13} />
                  <span>Passbook Ledger</span>
                </span>
              ),
            },
            {
              value: "journals",
              label: (
                <span className="flex items-center gap-1.5">
                  <Scale size={13} />
                  <span>Double-Entry Journals</span>
                </span>
              ),
            },
            {
              value: "reconciliation",
              label: (
                <span className="flex items-center gap-1.5">
                  <ShieldAlert size={13} />
                  <span>Reconciliation Audit</span>
                </span>
              ),
            },
          ]}
          value={ledgerView}
          onChange={(val) => setLedgerView(val as "passbook" | "journals" | "reconciliation")}
        />

        {ledgerView === "passbook" && (
          <div className="flex items-center gap-2 flex-wrap">
            <div className="relative">
              <Search size={13} className="absolute left-3 top-2.5 text-[var(--app-muted)]" />
              <input
                type="text"
                aria-label="Search ledger entries"
                placeholder="Filter description, category, account..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="pl-8 pr-7 py-1.5 text-xs rounded-xl border border-[var(--app-border)] bg-[var(--app-card)] text-[var(--app-fg)] focus:outline-none w-56 sm:w-64"
              />
              {searchTerm && (
                <button
                  type="button"
                  aria-label="Clear ledger search"
                  onClick={() => setSearchTerm("")}
                  className="absolute right-2 top-2 text-[var(--app-muted)] hover:text-[var(--app-fg)] cursor-pointer"
                >
                  <X size={13} />
                </button>
              )}
            </div>
            <Badge variant="outline" className="font-mono">
              {ledgerEntries.length} Entries • {isAllTime ? "All Time" : monthDisplayTitle}
            </Badge>
          </div>
        )}
      </div>

      {/* VIEW: DOUBLE-ENTRY JOURNALS */}
      {ledgerView === "journals" && (
        <div className="space-y-4">
          {loadingJournals ? (
            <CardSkeleton rows={5} />
          ) : journalError ? (
            <Card className="p-4 text-xs text-amber-400 border-amber-500/30 bg-amber-500/10 flex items-center justify-between gap-2">
              <span>{journalError}</span>
              <Button size="xs" variant="ghost" onClick={() => void loadLedgerJournals()}>
                Retry
              </Button>
            </Card>
          ) : journalData?.migrationPending ? (
            <EmptyState
              compact
              icon={<Scale size={26} className="text-sky-400" />}
              title="Double-Entry Journal Schema Pending"
              description="Apply the latest database migration to record balanced DEBIT/CREDIT postings in ledger_journals and ledger_postings. Your Passbook Ledger remains active."
            />
          ) : !journalData || journalData.journals.length === 0 ? (
            <EmptyState
              compact
              icon={<Scale size={26} className="text-emerald-400" />}
              title="No Double-Entry Journals Recorded Yet"
              description="New expenses, income inflows, and transfers automatically emit balanced DEBIT and CREDIT postings here."
            />
          ) : (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <Card className="p-4">
                  <div className="text-[11px] font-mono uppercase text-[var(--app-muted)]">Total Debits</div>
                  <div className="text-base font-extrabold font-mono text-rose-400 mt-0.5">
                    {formatINR(journalData.totalDebitsInr)}
                  </div>
                </Card>
                <Card className="p-4">
                  <div className="text-[11px] font-mono uppercase text-[var(--app-muted)]">Total Credits</div>
                  <div className="text-base font-extrabold font-mono text-emerald-400 mt-0.5">
                    {formatINR(journalData.totalCreditsInr)}
                  </div>
                </Card>
                <Card className="p-4">
                  <div className="text-[11px] font-mono uppercase text-[var(--app-muted)]">Trial Balance Parity</div>
                  <div className="mt-1">
                    <Badge variant={journalData.isBalanced ? "emerald" : "rose"}>
                      {journalData.isBalanced ? "BALANCED (DR = CR)" : "IMBALANCE DETECTED"}
                    </Badge>
                  </div>
                </Card>
              </div>

              <div className="space-y-2.5">
                {journalData.journals.map((j) => (
                  <Card key={j.id} className="p-4 space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[var(--app-border-subtle)]">
                      <div>
                        <div className="flex items-center gap-2 text-xs font-bold text-[var(--app-fg)]">
                          <span className="font-mono text-[var(--app-muted)]">{j.entry_date}</span>
                          <span>{j.description}</span>
                          <Badge variant={j.entry_type === "REVERSAL" ? "amber" : "neutral"} size="xs">
                            {j.entry_type}
                          </Badge>
                        </div>
                        {j.source_table && (
                          <div className="text-[10px] font-mono text-[var(--app-muted)]">
                            Source: {j.source_table} · {j.currency}
                          </div>
                        )}
                      </div>
                    </div>
                    <div className="divide-y divide-[var(--app-border-subtle)] text-xs">
                      {j.postings.map((p) => (
                        <div key={p.id} className="py-1.5 flex items-center justify-between gap-3">
                          <div className="flex items-center gap-2 min-w-0">
                            <Badge variant={p.direction === "DEBIT" ? "rose" : "emerald"} size="xs">
                              {p.direction}
                            </Badge>
                            <span className="font-mono text-[11px] text-[var(--app-muted)]">
                              {p.account?.account_code || "ACCOUNT"}
                            </span>
                            <span className="truncate font-medium">{p.account?.name || p.memo || "Posting"}</span>
                          </div>
                          <span className="font-mono font-bold tabular-nums shrink-0">
                            {formatINR(p.amountInr)}
                          </span>
                        </div>
                      ))}
                    </div>
                  </Card>
                ))}
              </div>
            </>
          )}
        </div>
      )}

      {/* VIEW: RECONCILIATION AUDIT */}
      {ledgerView === "reconciliation" && (
        <Card className="p-5">
          <ReconciliationCentreTab onRefreshParent={() => void fetchAllData(true)} />
        </Card>
      )}

      {/* LEDGER DATA VIEW: JOURNAL TABLE */}
      {ledgerView === "passbook" && (loading ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <CardSkeleton key={i} />
          ))}
        </div>
      ) : ledgerEntries.length === 0 ? (
        <EmptyState
          icon={<BookOpen size={28} className="text-muted-foreground" />}
          title="No Ledger Entries Found"
          description={`No entries recorded for ${isAllTime ? "all time" : monthDisplayTitle}. Logged income and expenses will appear here automatically.`}
        />
      ) : (
        /* RESPONSIVE MOBILE CARDS + DESKTOP JOURNAL TABLE */
        <>
          <div className="xl:hidden space-y-2.5">
            {ledgerEntries.map((entry) => (
              <LedgerMobileRow
                key={`mob-${entry.id}`}
                entry={entry}
                onSelect={handleSelectVoucher}
                formatDate={formatDateDisplay}
              />
            ))}
          </div>

          <Card className="hidden xl:block overflow-hidden shadow-sm">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead>
                <tr
                  className="border-b text-[10px] xl:text-[11px] font-bold uppercase tracking-wider select-none font-mono opacity-60"
                  style={{
                    borderColor: "var(--app-border)",
                    backgroundColor: "var(--app-bg)",
                    color: "var(--app-fg)",
                  }}
                >
                  <th className="py-3 px-2.5 xl:px-3.5 font-semibold whitespace-nowrap">Date</th>
                  <th className="py-3 px-2.5 xl:px-3.5 font-semibold">Description</th>
                  <th className="py-3 px-2.5 xl:px-3.5 font-semibold">Account</th>
                  <th className="py-3 px-2.5 xl:px-3.5 font-semibold">Category</th>
                  <th className="py-3 px-2.5 xl:px-3.5 font-semibold text-right whitespace-nowrap">Debit (-)</th>
                  <th className="py-3 px-2.5 xl:px-3.5 font-semibold text-right whitespace-nowrap">Credit (+)</th>
                  <th className="py-3 px-2.5 xl:px-3.5 font-semibold text-right whitespace-nowrap">Balance</th>
                  <th className="py-3 px-2 xl:px-3 font-semibold text-center whitespace-nowrap">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y" style={{ borderColor: "var(--app-border-subtle)" }}>
                {ledgerEntries.map((entry) => (
                  <LedgerDesktopRow
                    key={entry.id}
                    entry={entry}
                    relTag={getRelativeDateTag(entry.date)}
                    onSelect={handleSelectVoucher}
                    onDelete={promptDeleteEntry}
                    formatDate={formatDateDisplay}
                  />
                ))}
              </tbody>
            </table>
          </div>
          </Card>

          {hasMoreLedger && (
            <div className="mt-4 flex items-center justify-between gap-3 px-4 py-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-card)] text-xs">
              <span className="font-mono text-[var(--app-muted)]">
                Loaded {ledgerEntries.length} ledger entries (100/page window)
              </span>
              <Button
                type="button"
                size="xs"
                variant="outline"
                loading={loadingMore}
                onClick={() => void loadMoreLedgerEntries()}
              >
                Load more entries
              </Button>
            </div>
          )}
        </>
      ))}

      {/* MODAL 1: TRANSACTION VOUCHER DETAIL MODAL */}
      <Modal
        isOpen={!!selectedVoucher}
        onClose={() => setSelectedVoucher(null)}
        title="Transaction Details"
        size="sm"
        footer={
          <div className="flex items-center justify-between w-full">
            <Button
              variant="ghost"
              size="xs"
              className="text-rose-600 hover:text-rose-700 dark:text-rose-400 dark:hover:text-rose-300 hover:bg-rose-500/10"
              icon={<Trash2 size={12} />}
              onClick={() => selectedVoucher && promptDeleteEntry(selectedVoucher)}
            >
              Delete & Reverse
            </Button>

            <Button
              variant="outline"
              size="xs"
              onClick={() => setSelectedVoucher(null)}
            >
              Close
            </Button>
          </div>
        }
      >
        {selectedVoucher && (
          <div className="space-y-2.5">
            {/* Voucher Amount Badge */}
            <div
              className="p-2.5 rounded-xl border text-center space-y-0.5"
              style={{
                borderColor: "var(--app-border-subtle)",
                backgroundColor: "var(--app-bg)",
              }}
            >
              <div className="text-[9px] font-bold uppercase tracking-wider opacity-60">
                {selectedVoucher.type === "CREDIT"
                  ? "Credit Inflow"
                  : selectedVoucher.type === "TRANSFER"
                  ? "Internal Transfer"
                  : "Debit Outflow"}
              </div>
              <div
                className={`text-xl sm:text-2xl font-extrabold font-mono tabular-nums ${
                  selectedVoucher.type === "CREDIT"
                    ? "text-emerald-400"
                    : selectedVoucher.type === "TRANSFER"
                    ? "text-sky-400"
                    : "text-rose-400"
                }`}
              >
                {selectedVoucher.type === "CREDIT"
                  ? "+"
                  : selectedVoucher.type === "TRANSFER"
                  ? "⇄ "
                  : "-"}
                {formatINR(selectedVoucher.amount)}
              </div>
              <div className="flex items-center justify-center gap-1.5 pt-0.5">
                <EntityLogo name={selectedVoucher.title} category={selectedVoucher.category} size={18} />
                <span className="text-xs opacity-80 font-semibold">{selectedVoucher.title}</span>
              </div>
            </div>

            {/* Metadata Fields */}
            <div className="space-y-1.5 text-xs">
              <div className="flex items-center justify-between py-0.5 border-b border-[var(--app-border-subtle)]">
                <span className="opacity-60 text-[11px]">Date</span>
                <span className="font-mono font-medium text-[11px]">{formatDateDisplay(selectedVoucher.date)}</span>
              </div>

              <div className="flex items-center justify-between py-0.5 border-b border-[var(--app-border-subtle)]">
                <span className="opacity-60 text-[11px]">Category</span>
                <Badge variant="outline">{selectedVoucher.category}</Badge>
              </div>

              <div className="flex items-center justify-between py-0.5 border-b border-[var(--app-border-subtle)] gap-2">
                <span className="opacity-60 text-[11px] shrink-0">Account</span>
                {selectedVoucher.account ? (
                  <div className="flex items-center gap-1.5 font-medium text-[11px] flex-wrap justify-end">
                    <BankLogo name={selectedVoucher.account.name} size={16} />
                    <span>{selectedVoucher.account.name}</span>
                    {selectedVoucher.account.last_four &&
                      selectedVoucher.account.last_four.toUpperCase() !== "CASH" &&
                      /^\d+$/.test(selectedVoucher.account.last_four.trim()) && (
                        <span className="font-mono opacity-60">•••{selectedVoucher.account.last_four}</span>
                      )}
                    {selectedVoucher.type === "TRANSFER" && selectedVoucher.toAccount && (
                      <>
                        <span className="text-sky-400">→</span>
                        <BankLogo name={selectedVoucher.toAccount.name} size={16} />
                        <span>{selectedVoucher.toAccount.name}</span>
                      </>
                    )}
                  </div>
                ) : (
                  <span className="opacity-50 italic text-[11px]">None / Unallocated</span>
                )}
              </div>

              {selectedVoucher.frequency && (
                <div className="flex items-center justify-between py-0.5 border-b border-[var(--app-border-subtle)]">
                  <span className="opacity-60 text-[11px]">Frequency</span>
                  <span className="font-medium text-[11px]">{selectedVoucher.frequency}</span>
                </div>
              )}

              {selectedVoucher.runningBalance !== undefined && (
                <div className="flex items-center justify-between py-0.5 border-b border-[var(--app-border-subtle)]">
                  <span className="opacity-60 text-[11px]">Running Balance</span>
                  <span className="font-mono font-bold text-[11px]">{formatINR(selectedVoucher.runningBalance)}</span>
                </div>
              )}

              {selectedVoucher.notes && (
                <div className="py-0.5 space-y-0.5">
                  <span className="opacity-60 block text-[10px]">Notes:</span>
                  <div
                    className="p-1.5 rounded-lg border font-mono text-[10px] whitespace-pre-wrap max-h-16 overflow-y-auto leading-relaxed"
                    style={{
                      borderColor: "var(--app-border-subtle)",
                      backgroundColor: "var(--app-bg)",
                    }}
                  >
                    {selectedVoucher.notes}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
      </Modal>

      {/* MODAL 2: DELETE & AUTOMATIC REVERSAL CONFIRMATION MODAL */}
      <Modal
        isOpen={isDeleteModalOpen && !!entryToDelete}
        onClose={() => {
          if (deleting) return;
          setIsDeleteModalOpen(false);
          setEntryToDelete(null);
        }}
        title="Delete & Reverse Entry"
        size="sm"
        footer={
          <div className="flex items-center justify-end gap-2 w-full">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={deleting}
              onClick={() => {
                setIsDeleteModalOpen(false);
                setEntryToDelete(null);
              }}
            >
              Cancel
            </Button>

            <Button
              type="button"
              variant="danger"
              size="sm"
              loading={deleting}
              icon={<Trash2 size={12} />}
              onClick={confirmDeleteAndReverse}
            >
              Delete & Reverse
            </Button>
          </div>
        }
      >
        {entryToDelete && (
          <div className="space-y-2.5">
            <p className="text-xs opacity-75 leading-relaxed">
              Delete <strong>&ldquo;{entryToDelete.title}&rdquo;</strong> (
              <span className="font-mono font-bold">{formatINR(entryToDelete.amount)}</span>) from the ledger?
            </p>

            {/* Reversal Notice */}
            {entryToDelete.account && (
              <div
                className="p-2.5 rounded-xl border space-y-1 text-xs"
                style={{
                  borderColor: "var(--app-border-subtle)",
                  backgroundColor: "var(--app-bg)",
                }}
              >
                <div className="flex items-center gap-1.5 font-bold text-[11px]">
                  <RotateCcw
                    size={12}
                    className={
                      entryToDelete.type === "DEBIT"
                        ? "text-emerald-400"
                        : entryToDelete.type === "TRANSFER"
                        ? "text-sky-400"
                        : "text-amber-400"
                    }
                  />
                  <span>
                    {entryToDelete.type === "TRANSFER"
                      ? "Automatic Transfer Reversal"
                      : "Automatic Balance Reversal"}
                  </span>
                </div>
                {entryToDelete.type === "DEBIT" ? (
                  <p className="opacity-80 text-[10px] leading-relaxed">
                    Will <span className="text-emerald-400 font-semibold">refund +{formatINR(entryToDelete.amount)}</span> back into{" "}
                    <span className="font-bold">{entryToDelete.account.name}</span>.
                  </p>
                ) : entryToDelete.type === "TRANSFER" ? (
                  <p className="opacity-80 text-[10px] leading-relaxed">
                    Will <span className="text-emerald-400 font-semibold">restore +{formatINR(entryToDelete.amount)}</span> back into{" "}
                    <span className="font-bold">{entryToDelete.account.name}</span>
                    {entryToDelete.toAccount && (
                      <>
                        {" "}and <span className="text-rose-400 font-semibold">deduct -{formatINR(entryToDelete.amount)}</span> from{" "}
                        <span className="font-bold">{entryToDelete.toAccount.name}</span>
                      </>
                    )}
                    .
                  </p>
                ) : (
                  <p className="opacity-80 text-[10px] leading-relaxed">
                    Will <span className="text-rose-400 font-semibold">deduct -{formatINR(entryToDelete.amount)}</span> from{" "}
                    <span className="font-bold">{entryToDelete.account.name}</span>.
                  </p>
                )}
              </div>
            )}
          </div>
        )}
      </Modal>
    </div>
  );
}

const LedgerMobileRow = memo(function LedgerMobileRow({
  entry,
  onSelect,
  formatDate,
}: {
  entry: LedgerEntry;
  onSelect: (entry: LedgerEntry) => void;
  formatDate: (d: string) => string;
}) {
  const isCredit = entry.type === "CREDIT";
  const isTransfer = entry.type === "TRANSFER";
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => onSelect(entry)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect(entry);
        }
      }}
      aria-label={`View voucher details for ${entry.title}`}
      className="p-3.5 rounded-2xl border border-[var(--app-border)] bg-[var(--app-card)] flex items-center justify-between gap-3 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-accent)]"
    >
      <div className="flex items-center gap-3 min-w-0">
        {isTransfer ? (
          entry.account ? (
            <div className="flex items-center shrink-0">
              <BankLogo
                name={entry.account.name}
                size={entry.toAccount ? 24 : 32}
                className="ring-2 ring-[var(--app-card)] rounded-md relative z-10"
              />
              {entry.toAccount && (
                <BankLogo
                  name={entry.toAccount.name}
                  size={24}
                  className="-ml-2 ring-2 ring-[var(--app-card)] rounded-md"
                />
              )}
            </div>
          ) : (
            <div className="w-9 h-9 rounded-xl bg-sky-500/15 border border-sky-500/30 text-sky-400 flex items-center justify-center shrink-0">
              <ArrowRightLeft size={15} />
            </div>
          )
        ) : (
          <EntityLogo name={entry.title} category={entry.category} size={36} />
        )}
        <div className="min-w-0">
          <div className="font-semibold text-xs text-[var(--app-fg)] truncate">{entry.title}</div>
          <div className="text-[11px] text-[var(--app-muted)] font-mono flex items-center gap-1.5 min-w-0">
            <span className="truncate">{formatDate(entry.date)} · {entry.category}</span>
            {entry.account && (
              <>
                <span>·</span>
                <span className="inline-flex items-center gap-1 min-w-0 shrink-0">
                  <BankLogo name={entry.account.name} size={12} />
                  <span className="truncate max-w-[90px]">{entry.account.name}</span>
                </span>
              </>
            )}
          </div>
        </div>
      </div>
      <div className="text-right shrink-0">
        <div
          className={`font-mono font-bold text-xs tabular-nums ${
            isCredit ? "text-emerald-400" : isTransfer ? "text-sky-400" : "text-rose-400"
          }`}
        >
          {isCredit ? "+" : isTransfer ? "" : "-"}
          {formatINR(entry.amount)}
        </div>
        <div className="text-[10px] font-mono text-[var(--app-muted)] tabular-nums">
          Bal: {entry.runningBalance !== undefined ? formatINR(entry.runningBalance) : "-"}
        </div>
      </div>
    </div>
  );
});

const LedgerDesktopRow = memo(function LedgerDesktopRow({
  entry,
  relTag,
  onSelect,
  onDelete,
  formatDate,
}: {
  entry: LedgerEntry;
  relTag: string | null;
  onSelect: (entry: LedgerEntry) => void;
  onDelete: (entry: LedgerEntry, e?: React.MouseEvent) => void;
  formatDate: (d: string) => string;
}) {
  const isCredit = entry.type === "CREDIT";
  const isTransfer = entry.type === "TRANSFER";
  const sem = entry.type === "DEBIT"
    ? parseExpenseSemantics({ amount: entry.amount, category: entry.category, title: entry.title, notes: entry.notes, tags: entry.tags })
    : null;
  const display = isTransfer
    ? null
    : formatTransactionDisplay({
        title: entry.title,
        notes: entry.notes,
        category: entry.category,
        tags: entry.tags,
        direction: isCredit ? "CREDIT" : "DEBIT",
      });

  return (
    <tr
      tabIndex={0}
      role="button"
      onClick={() => onSelect(entry)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect(entry);
        }
      }}
      className="group transition-colors cursor-pointer hover:bg-[var(--app-card-hover)] focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
      style={{ borderColor: "var(--app-border-subtle)" }}
    >
      <td className="py-3 px-2.5 xl:px-3.5 whitespace-nowrap">
        <div className="font-mono text-xs">{formatDate(entry.date)}</div>
        {relTag && (
          <span
            className="inline-block mt-0.5 text-[9px] font-bold px-1.5 py-0.2 rounded border"
            style={{
              borderColor: "var(--app-border-subtle)",
              backgroundColor: "var(--app-bg)",
            }}
          >
            {relTag}
          </span>
        )}
      </td>

      <td className="py-3 px-2.5 xl:px-3.5 min-w-[140px] max-w-[180px] xl:max-w-[250px]">
        <div className="flex items-center gap-2.5 min-w-0">
          {isTransfer ? (
            entry.account ? (
              <div className="flex items-center shrink-0">
                <BankLogo
                  name={entry.account.name}
                  size={entry.toAccount ? 22 : 28}
                  className="ring-2 ring-[var(--app-card)] rounded-md relative z-10"
                />
                {entry.toAccount && (
                  <BankLogo
                    name={entry.toAccount.name}
                    size={22}
                    className="-ml-2 ring-2 ring-[var(--app-card)] rounded-md"
                  />
                )}
              </div>
            ) : (
              <div className="w-8 h-8 rounded-xl bg-sky-500/15 border border-sky-500/30 text-sky-400 flex items-center justify-center shrink-0">
                <ArrowRightLeft size={14} />
              </div>
            )
          ) : (
            <EntityLogo
              name={display ? display.displayTitle : entry.title}
              category={entry.category}
              size={30}
            />
          )}
          <div className="min-w-0">
            <div
              className="font-semibold text-xs xl:text-sm tracking-tight truncate"
              title={display ? display.rawTooltip : entry.title}
            >
              {display ? display.displayTitle : entry.title}
            </div>
            {(display ? display.displaySubtitle : entry.notes) && (
              <div
                className="text-[11px] opacity-60 truncate mt-0.5"
                title={display ? display.rawTooltip : entry.notes || undefined}
              >
                {display ? display.displaySubtitle : entry.notes}
              </div>
            )}
          </div>
        </div>
      </td>

      <td className="py-3 px-2.5 xl:px-3.5 max-w-[130px] xl:max-w-[175px]">
        {entry.account ? (
          <div className="flex items-center gap-1.5 min-w-0">
            {isTransfer && entry.toAccount ? (
              <>
                <BankLogo name={entry.account.name} size={16} className="shrink-0" />
                <span className="font-medium text-xs truncate" title={entry.account.name}>
                  {entry.account.name}
                </span>
                <span className="text-sky-400 text-xs shrink-0">→</span>
                <BankLogo name={entry.toAccount.name} size={16} className="shrink-0" />
                <span className="font-medium text-xs truncate" title={entry.toAccount.name}>
                  {entry.toAccount.name}
                </span>
              </>
            ) : (
              <>
                <BankLogo name={entry.account.name} size={20} className="shrink-0" />
                <span className="font-medium text-xs truncate" title={entry.account.name}>
                  {entry.account.name}
                </span>
              </>
            )}
            {entry.account.last_four &&
              entry.account.last_four.toUpperCase() !== "CASH" &&
              /^\d+$/.test(entry.account.last_four.trim()) && (
                <span className="text-[10px] opacity-60 font-mono shrink-0">
                  ••{entry.account.last_four.slice(-4)}
                </span>
              )}
          </div>
        ) : (
          <span className="text-xs opacity-50 italic">Unallocated</span>
        )}
      </td>

      <td className="py-3 px-2.5 xl:px-3.5 max-w-[140px]">
        {isTransfer ? (
          <Badge variant="info" className="max-w-full truncate">Transfer · {formatINR(entry.amount)}</Badge>
        ) : (
          <div className="flex flex-col items-start gap-1 max-w-full">
            <Badge variant="outline" className="max-w-full truncate" title={entry.category}>{entry.category}</Badge>
            {sem && (sem.hasSplits || sem.hasRefund || sem.excludeFromCashflow) && (
              <span className="text-[9px] font-mono text-[var(--app-muted)] truncate max-w-full">
                {[
                  sem.hasSplits ? `Split (${sem.splits.length})` : null,
                  sem.hasRefund ? `Refund -${formatINR(sem.refundAmount)}` : null,
                  sem.excludeFromCashflow ? "Excluded" : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            )}
          </div>
        )}
      </td>

      <td className="py-3 px-2.5 xl:px-3.5 text-right font-mono tabular-nums whitespace-nowrap font-medium text-rose-400">
        {entry.type === "DEBIT" ? `-${formatINR(entry.amount)}` : <span className="opacity-20">-</span>}
      </td>

      <td className="py-3 px-2.5 xl:px-3.5 text-right font-mono tabular-nums whitespace-nowrap font-medium text-emerald-400">
        {isCredit ? `+${formatINR(entry.amount)}` : <span className="opacity-20">-</span>}
      </td>

      <td className="py-3 px-2.5 xl:px-3.5 text-right font-mono tabular-nums whitespace-nowrap font-bold">
        {entry.runningBalance !== undefined ? formatINR(entry.runningBalance) : "-"}
      </td>

      <td className="py-3 px-2 xl:px-3 text-center whitespace-nowrap">
        <div className="flex items-center justify-center gap-1.5 opacity-60 group-hover:opacity-100 transition-opacity">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={`Delete and reverse ${entry.title}`}
            title="Delete and reverse balance"
            className="text-rose-600 hover:text-rose-700 dark:text-rose-400 dark:hover:text-rose-300 hover:bg-rose-500/10"
            icon={<Trash2 size={13} />}
            onClick={(e) => onDelete(entry, e)}
          />
        </div>
      </td>
    </tr>
  );
});
