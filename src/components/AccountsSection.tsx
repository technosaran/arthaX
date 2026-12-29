"use client";

import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import dynamic from "next/dynamic";
import {
  addMoney,
  formatINRClean,
  formatINRFlex as formatINR,
  summarizeAccountBalances,
} from "@/utils/money";
import {
  Clock,
  Plus,
  Loader2,
  PieChart as PieChartIcon,
  ArrowRightLeft,
  ArrowRight,
  AlertCircle,
  AlertTriangle,
  Landmark,
  Trash2,
} from "lucide-react";
import { EmailStatementStatusBanner, useEmailStatementSync } from "@/components/EmailStatementStatusBanner";
import { createClient, getFreshAccessToken } from "@/utils/supabase/client";
import { useToast } from "@/context/ToastContext";
import { useAuth } from "@/context/AuthContext";
import { getUserCacheKey, CACHE_KEYS } from "@/utils/cacheKeys";
import {
  getAccountAllocationLabel,
  isCashAccount,
  isDematAccount,
  isZerodhaAccount,
  getProtectedAccountReason,
} from "@/utils/accountGuards";
import { formatLastUpdatedStamp, getLocalDateString } from "@/utils/monthUtils";
import { readJsonSafe, extractApiErrorMessage } from "@/utils/apiClient";
import AppleWalletCard from "@/components/AppleWalletCard";
import BankLogo from "@/components/BankLogo";
import InteractiveDonutChart, { DonutSegment } from "@/components/charts/InteractiveDonutChart";

const AccountAdjustModal = dynamic(() => import("@/components/AccountAdjustModal"));
import { DISTINCT_CHART_PALETTE, ensureDistinctSegmentColors } from "@/utils/chartColors";
import { saveToCache, getFromLocalCache, getLocalCacheMeta, invalidateAllFinancialCache } from "@/utils/cacheClient";
import { PageHeader } from "@/components/ui/PageHeader";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { EmptyState } from "@/components/ui/EmptyState";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { Skeleton } from "@/components/ui/Skeleton";

interface Account {
  id: string;
  name: string;
  type: string;
  balance: number;
  last_four?: string;
  classification?: "asset" | "liability";
  credit_limit?: number | null;
  billing_cycle_day?: number | null;
  payment_due_day?: number | null;
  reward_points?: number | null;
  apr_pct?: number | null;
  min_due_pct?: number | null;
  min_due_floor?: number | null;
  annual_fee?: number | null;
  late_fee?: number | null;
  fee_waiver_spend?: number | null;
  reward_point_value_inr?: number | null;
  utilization_alert_pct?: number | null;
  nominee_name?: string | null;
  created_at?: string;
}

export interface AccountActivity {
  id: string;
  sourceType: "transfer";
  type: "TRANSFER";
  title: string;
  amount: number;
  date: string;
  notes?: string | null;
  category?: string | null;
  fromAccountId: string;
  fromAccountName: string;
  toAccountId: string;
  toAccountName: string;
  created_at?: string;
}

function parseTransferNote(notes?: string | null): string | null {
  if (!notes) return null;
  const trimmed = notes.trim();
  if (!trimmed) return null;
  const match = trimmed.match(/^Reconciled transfer \([^,]+,\s*confidence\s+[^)]+\):\s*(.+)$/i);
  return match ? match[1].trim() : trimmed;
}

export default function AccountsSection() {
  const { user } = useAuth();
  const { showToast } = useToast();

  const redisKey = getUserCacheKey(user?.id, CACHE_KEYS.ACCOUNTS);
  const redisTransfersKey = getUserCacheKey(user?.id, CACHE_KEYS.TRANSFERS);

  // Synchronous Tier 1 & 2 Local Cache load (0ms latency)
  const initialAccountsMeta = React.useMemo(() => {
    return getLocalCacheMeta<Account[]>(redisKey);
  }, [redisKey]);
  const initialAccounts = initialAccountsMeta?.data || [];

  const initialHistory = React.useMemo(() => {
    return getFromLocalCache<AccountActivity[]>(redisTransfersKey) || [];
  }, [redisTransfersKey]);

  const [accounts, setAccounts] = useState<Account[]>(initialAccounts);
  const [loading, setLoading] = useState<boolean>(initialAccounts.length === 0);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number | null>(initialAccountsMeta?.timestamp ?? null);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [isModalOpen, setIsModalOpen] = useState(false);

  // Linked transfer state (used for account deletion impact check)
  const [activityHistory, setActivityHistory] = useState<AccountActivity[]>(initialHistory);
  const inFlightRef = useRef<boolean>(false);
  const pendingRefetchRef = useRef<boolean>(false);
  const [deleteConfirmState, setDeleteConfirmState] = useState<{
    account: Account;
    linkedTransfersCount: number;
    linkedStatementsCount: number;
    checkingLinks: boolean;
    linksVerified: boolean;
  } | null>(null);
  const [confirmDeleting, setConfirmDeleting] = useState(false);
  const [reverseConfirmTransfer, setReverseConfirmTransfer] = useState<AccountActivity | null>(null);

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
      setAccounts([]);
      setActivityHistory([]);
    }
  }

  useEffect(() => {
    activeUserIdRef.current = user?.id ?? null;
  }, [user]);

  // Account Adjustment & Deposit Modal state
  const [adjustModalOpen, setAdjustModalOpen] = useState(false);
  const [adjustAccount, setAdjustAccount] = useState<Account | null>(null);
  const [adjustInitialMode, setAdjustInitialMode] = useState<"deposit" | "withdraw" | "adjust">("deposit");

  // Form states for new accounts
  const [name, setName] = useState("");
  const [type, setType] = useState("Savings Account");
  const [classification, setClassification] = useState<"asset" | "liability">("asset");
  const [balance, setBalance] = useState("");
  const [lastFour, setLastFour] = useState("");
  const [creditLimitInput, setCreditLimitInput] = useState("");
  const [billingCycleDayInput, setBillingCycleDayInput] = useState("");
  const [paymentDueDayInput, setPaymentDueDayInput] = useState("");
  const [rewardPointsInput, setRewardPointsInput] = useState("");
  const [aprPctInput, setAprPctInput] = useState("42");
  const [annualFeeInput, setAnnualFeeInput] = useState("");
  const [rewardPointValueInput, setRewardPointValueInput] = useState("0.25");
  const [utilAlertInput, setUtilAlertInput] = useState("30");
  const [nomineeNameInput, setNomineeNameInput] = useState("");

  // Edit Card / Credit Cycle Details Modal
  const [editingCardAccount, setEditingCardAccount] = useState<Account | null>(null);
  const [editCardName, setEditCardName] = useState("");
  const [editCardLastFour, setEditCardLastFour] = useState("");
  const [editCardLimit, setEditCardLimit] = useState("");
  const [editCardCycleDay, setEditCardCycleDay] = useState("");
  const [editCardDueDay, setEditCardDueDay] = useState("");
  const [editCardPoints, setEditCardPoints] = useState("");
  const [editCardAprPct, setEditCardAprPct] = useState("");
  const [editCardMinDuePct, setEditCardMinDuePct] = useState("");
  const [editCardMinDueFloor, setEditCardMinDueFloor] = useState("");
  const [editCardAnnualFee, setEditCardAnnualFee] = useState("");
  const [editCardLateFee, setEditCardLateFee] = useState("");
  const [editCardFeeWaiverSpend, setEditCardFeeWaiverSpend] = useState("");
  const [editCardRewardValue, setEditCardRewardValue] = useState("");
  const [editCardUtilAlertPct, setEditCardUtilAlertPct] = useState("");
  const [editCardNomineeName, setEditCardNomineeName] = useState("");
  const [savingCardEdit, setSavingCardEdit] = useState(false);

  // Credit Card Payoff Simulator state
  const [ccSimLoading, setCcSimLoading] = useState(false);
  const [ccSimResult, setCcSimResult] = useState<{
    aggregate_utilization_pct: number;
    total_paydown_for_30_pct: string;
    total_revolving_finance_cost: string;
    cards: Array<{
      id: string;
      name: string;
      outstanding: string;
      utilization_pct: number;
      min_due_payoff_months: number;
      min_due_total_finance_cost: string;
      min_due_total_paid: string;
      effective_apr_with_gst_pct: number;
    }>;
  } | null>(null);

  // Internal Transfer State
  const [isTransferModalOpen, setIsTransferModalOpen] = useState(false);
  const [transferFromId, setTransferFromId] = useState("");
  const [transferToId, setTransferToId] = useState("");
  const [transferAmount, setTransferAmount] = useState("");
  const [transferDate, setTransferDate] = useState(() => getLocalDateString(new Date(), "Asia/Kolkata"));
  const [transferNotes, setTransferNotes] = useState("");
  const [transferSubmitting, setTransferSubmitting] = useState(false);

  const [deletingTransferId, setDeletingTransferId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<"accounts" | "transfers">("accounts");
  const [showAllTransfers, setShowAllTransfers] = useState(false);

  const handleOpenTransferModal = useCallback(() => {
    if (accounts.length < 2) {
      showToast("Need 2 Accounts", "Please create at least 2 accounts to transfer funds.", "info");
      return;
    }
    setTransferFromId(accounts[0]?.id || "");
    setTransferToId(accounts[1]?.id || "");
    setIsTransferModalOpen(true);
  }, [accounts, showToast]);

  // Removed redundant per-render Intl.NumberFormat closure (shared via @/utils/money)

  const getAuthHeaders = useCallback(async (): Promise<Record<string, string>> => {
    const token = await getFreshAccessToken();
    const headers: Record<string, string> = {};
    if (token) {
      headers["Authorization"] = `Bearer ${token}`;
    }
    return headers;
  }, []);

  const fetchAccounts = useCallback(async (skipCache: boolean = false) => {
    if (!user) return;
    const reqUserId = user.id;
    if (inFlightRef.current) {
      pendingRefetchRef.current = true;
      return;
    }
    inFlightRef.current = true;

    let shouldBypassCache = skipCache;
    try {
      await Promise.resolve();
      if (!isMountedRef.current || activeUserIdRef.current !== reqUserId) return;
      setErrorMsg(null);

      let keepFetching = true;
      while (keepFetching) {
        keepFetching = false;

        if (!shouldBypassCache) {
          const cached = getFromLocalCache<Account[]>(redisKey);
          if (cached && Array.isArray(cached) && cached.length > 0) {
            setAccounts(cached);
            setLoading(false);
          }
          const cachedHistory = getFromLocalCache<AccountActivity[]>(redisTransfersKey);
          if (cachedHistory && Array.isArray(cachedHistory)) {
            setActivityHistory(cachedHistory);
          }
        }

        const headers = await getAuthHeaders();

        // Parallel burst: Fetch accounts (including merged credit-card metadata) & internal transfers via BFF APIs
        const [accountsApiRes, transfersApiRes] = await Promise.all([
          fetch("/api/v1/accounts", { headers }),
          fetch("/api/v1/transfers?limit=100", { headers }),
        ]);

        const accountsApiJson = await readJsonSafe(accountsApiRes);
        const transfersApiJson = await readJsonSafe<{
          success?: boolean;
          data?: {
            transfers?: Array<{
              id: string;
              from_account_id: string;
              to_account_id: string;
              amount: number;
              transfer_date: string;
              notes: string | null;
              created_at?: string;
            }>;
          };
        }>(transfersApiRes);
        if (!accountsApiRes.ok || !accountsApiJson?.success) {
          if (isMountedRef.current && activeUserIdRef.current === reqUserId) {
            setErrorMsg("Failed to load accounts.");
          }
          return;
        }
        if (!isMountedRef.current || activeUserIdRef.current !== reqUserId) return;

        const rawAccs = (Array.isArray(accountsApiJson.data) ? accountsApiJson.data : []) as Array<Record<string, unknown>>;
        const fetchedAccounts: Account[] = rawAccs.map((acc) => ({
          id: String(acc.id),
          name: String(acc.name || ""),
          type: String(acc.type || "Savings Account"),
          balance: Number(acc.balance) || 0,
          last_four: acc.last_four ? String(acc.last_four) : undefined,
          classification:
            (acc.classification as "asset" | "liability" | undefined) ||
            (String(acc.type || "").toLowerCase().includes("credit") ||
            String(acc.name || "").toLowerCase().includes("credit") ||
            String(acc.type || "").toLowerCase().includes("loan")
              ? "liability"
              : "asset"),
          credit_limit: acc.credit_limit !== undefined && acc.credit_limit !== null ? Number(acc.credit_limit) : null,
          billing_cycle_day:
            acc.billing_cycle_day !== undefined && acc.billing_cycle_day !== null ? Number(acc.billing_cycle_day) : null,
          payment_due_day:
            acc.payment_due_day !== undefined && acc.payment_due_day !== null ? Number(acc.payment_due_day) : null,
          reward_points:
            acc.reward_points !== undefined && acc.reward_points !== null ? Number(acc.reward_points) : null,
          apr_pct: acc.apr_pct !== undefined && acc.apr_pct !== null ? Number(acc.apr_pct) : null,
          min_due_pct: acc.min_due_pct !== undefined && acc.min_due_pct !== null ? Number(acc.min_due_pct) : null,
          min_due_floor: acc.min_due_floor !== undefined && acc.min_due_floor !== null ? Number(acc.min_due_floor) : null,
          annual_fee: acc.annual_fee !== undefined && acc.annual_fee !== null ? Number(acc.annual_fee) : null,
          late_fee: acc.late_fee !== undefined && acc.late_fee !== null ? Number(acc.late_fee) : null,
          fee_waiver_spend: acc.fee_waiver_spend !== undefined && acc.fee_waiver_spend !== null ? Number(acc.fee_waiver_spend) : null,
          reward_point_value_inr: acc.reward_point_value_inr !== undefined && acc.reward_point_value_inr !== null ? Number(acc.reward_point_value_inr) : null,
          utilization_alert_pct: acc.utilization_alert_pct !== undefined && acc.utilization_alert_pct !== null ? Number(acc.utilization_alert_pct) : null,
          nominee_name: acc.nominee_name ? String(acc.nominee_name) : null,
          created_at: acc.created_at ? String(acc.created_at) : undefined,
        }));

        // Auto-provision permanent Cash in Hand account if missing via BFF API
        const hasCash = fetchedAccounts.some(isCashAccount);
        if (!hasCash) {
          const cashRes = await fetch("/api/v1/accounts", {
            method: "POST",
            headers: {
              ...headers,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              name: "Cash in Hand",
              type: "Liquid Cash",
              classification: "asset",
              balance: 0,
              last_four: "CASH",
            }),
          });
          const cashJson = await readJsonSafe<{ success?: boolean; data?: Record<string, unknown> }>(cashRes);

          if (!isMountedRef.current || activeUserIdRef.current !== reqUserId) return;

          if (cashRes.ok && cashJson?.success && cashJson.data) {
            const newCash = cashJson.data;
            fetchedAccounts.unshift({
              id: String(newCash.id),
              name: String(newCash.name || "Cash in Hand"),
              type: String(newCash.type || "Liquid Cash"),
              balance: Number(newCash.balance) || 0,
              last_four: newCash.last_four ? String(newCash.last_four) : "CASH",
              classification: "asset",
              created_at: newCash.created_at ? String(newCash.created_at) : undefined,
            });
          }
        }

        setAccounts(fetchedAccounts);
        setLastUpdatedAt(Date.now());
        saveToCache(redisKey, fetchedAccounts);

        const transferRows =
          transfersApiRes.ok && transfersApiJson?.success && Array.isArray(transfersApiJson.data?.transfers)
            ? transfersApiJson.data.transfers
            : null;
        if (!transferRows) {
          setErrorMsg("Accounts loaded, but internal transfer history failed to synchronize.");
        } else {
          // Build Account Transfers History (Account Section data only)
          const accountMap = new Map<string, string>();
          fetchedAccounts.forEach((a) => accountMap.set(a.id, a.name));

          const unifiedActivity: AccountActivity[] = [];

          transferRows.forEach((t) => {
              const fromName = accountMap.get(t.from_account_id) || "Source Account";
              const toName = accountMap.get(t.to_account_id) || "Destination Account";
              unifiedActivity.push({
                id: t.id,
                sourceType: "transfer",
                type: "TRANSFER",
                title: `Transfer: ${fromName} → ${toName}`,
                amount: Number(t.amount) || 0,
                date: t.transfer_date,
                notes: t.notes,
                category: "Internal Transfer",
                fromAccountId: t.from_account_id,
                fromAccountName: fromName,
                toAccountId: t.to_account_id,
                toAccountName: toName,
                created_at: t.created_at,
              });
          });

          unifiedActivity.sort((a, b) => {
            const dateDiff = new Date(b.date).getTime() - new Date(a.date).getTime();
            if (dateDiff !== 0) return dateDiff;
            return (
              new Date(b.created_at || b.date).getTime() -
              new Date(a.created_at || a.date).getTime()
            );
          });

          setActivityHistory(unifiedActivity);
          saveToCache(redisTransfersKey, unifiedActivity);
        }

        if (pendingRefetchRef.current && isMountedRef.current && activeUserIdRef.current === reqUserId) {
          pendingRefetchRef.current = false;
          shouldBypassCache = true;
          keepFetching = true;
        }
      }
    } catch (err) {
      if (!isMountedRef.current || activeUserIdRef.current !== reqUserId) return;
      console.warn("Accounts fetch warning:", err);
      setErrorMsg("Failed to synchronize accounts.");
    } finally {
      inFlightRef.current = false;
      pendingRefetchRef.current = false;
      if (isMountedRef.current && activeUserIdRef.current === reqUserId) {
        setLoading(false);
      }
    }
  }, [user, redisKey, redisTransfersKey, getAuthHeaders]);

  useEffect(() => {
    const initTimer = setTimeout(() => {
      void fetchAccounts();
    }, 0);

    if (!user) return () => clearTimeout(initTimer);
    const supabase = createClient();

    // Cross-device Realtime synchronization
    const channel = supabase
      .channel(`realtime-accounts-${user.id}`)
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "accounts", filter: `user_id=eq.${user.id}` },
        () => fetchAccounts(true)
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "transfers", filter: `user_id=eq.${user.id}` },
        () => fetchAccounts(true)
      )
      .subscribe();

    return () => {
      clearTimeout(initTimer);
      supabase.removeChannel(channel);
    };
  }, [user, fetchAccounts]);

  // Synchronize accounts whenever another section modifies financial data
  useEffect(() => {
    const handleDataUpdated = () => {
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
  }, [fetchAccounts]);

  const handleAddAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || submitting) return;

    if (!name.trim()) {
      showToast("Account Name Required", "Please enter a descriptive name for your bank or account.", "warning");
      return;
    }

    const parsedInitialBalance = parseFloat(balance);
    if (!balance || !Number.isFinite(parsedInitialBalance) || parsedInitialBalance < 0) {
      showToast("Initial Balance Required", "Please enter a valid non-negative starting balance.", "warning");
      return;
    }

    const parseOptionalInt = (raw: string, min: number, max: number): number | null => {
      const clean = raw.trim();
      if (!clean) return null;
      const n = parseInt(clean, 10);
      if (!Number.isFinite(n) || n < min || n > max) return null;
      return n;
    };

    const parsedLimit = creditLimitInput.trim() ? parseFloat(creditLimitInput) : null;
    if (creditLimitInput.trim() && (parsedLimit === null || !Number.isFinite(parsedLimit) || parsedLimit < 0)) {
      showToast("Invalid Credit Limit", "Please enter a non-negative credit limit.", "warning");
      return;
    }

    const parsedCycleDay = parseOptionalInt(billingCycleDayInput, 1, 31);
    if (billingCycleDayInput.trim() && parsedCycleDay === null) {
      showToast("Invalid Statement Day", "Billing cycle day must be between 1 and 31.", "warning");
      return;
    }

    const parsedDueDay = parseOptionalInt(paymentDueDayInput, 1, 31);
    if (paymentDueDayInput.trim() && parsedDueDay === null) {
      showToast("Invalid Due Day", "Payment due day must be between 1 and 31.", "warning");
      return;
    }

    const parsedPoints = parseOptionalInt(rewardPointsInput, 0, 100_000_000);
    if (rewardPointsInput.trim() && parsedPoints === null) {
      showToast("Invalid Reward Points", "Reward points must be a whole number of 0 or more.", "warning");
      return;
    }

    setSubmitting(true);
    setErrorMsg(null);

    try {
      const headers = await getAuthHeaders();
      const res = await fetch("/api/v1/accounts", {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name: name.trim(),
          type,
          classification,
          balance: parsedInitialBalance,
          last_four: lastFour.trim() ? lastFour.trim().slice(-4) : null,
          credit_limit: parsedLimit,
          billing_cycle_day: parsedCycleDay,
          payment_due_day: parsedDueDay,
          reward_points: parsedPoints,
          apr_pct: aprPctInput.trim() ? Number(aprPctInput) : null,
          annual_fee: annualFeeInput.trim() ? Number(annualFeeInput) : null,
          reward_point_value_inr: rewardPointValueInput.trim() ? Number(rewardPointValueInput) : null,
          utilization_alert_pct: utilAlertInput.trim() ? Number(utilAlertInput) : null,
          nominee_name: nomineeNameInput.trim() || null,
        }),
      });
      const json = await readJsonSafe(res);

      if (!res.ok || !json?.success) {
        const errMsg = extractApiErrorMessage(json, "Please check your inputs.");
        setErrorMsg("Failed to add account. Please try again.");
        showToast("Account Link Failed", errMsg, "error");
      } else {
        const addedName = name.trim();
        setName("");
        setBalance("");
        setLastFour("");
        setClassification("asset");
        setCreditLimitInput("");
        setBillingCycleDayInput("");
        setPaymentDueDayInput("");
        setRewardPointsInput("");
        setAprPctInput("42");
        setAnnualFeeInput("");
        setRewardPointValueInput("0.25");
        setUtilAlertInput("30");
        setNomineeNameInput("");
        setIsModalOpen(false);
        showToast("Account Linked", `"${addedName}" has been successfully added to your portfolio.`, "success");

        await invalidateAllFinancialCache(user.id);
        await fetchAccounts(true);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Failed to add account.";
      setErrorMsg(msg);
      showToast("Account Link Failed", msg, "error");
    } finally {
      setSubmitting(false);
    }
  };

  const handleOpenEditCard = (acc: { id: string }) => {
    const full = accounts.find((a) => a.id === acc.id);
    if (!full) return;
    setEditingCardAccount(full);
    setEditCardName(full.name);
    setEditCardLastFour(full.last_four || "");
    setEditCardLimit(full.credit_limit !== undefined && full.credit_limit !== null ? String(full.credit_limit) : "");
    setEditCardCycleDay(full.billing_cycle_day !== undefined && full.billing_cycle_day !== null ? String(full.billing_cycle_day) : "");
    setEditCardDueDay(full.payment_due_day !== undefined && full.payment_due_day !== null ? String(full.payment_due_day) : "");
    setEditCardPoints(full.reward_points !== undefined && full.reward_points !== null ? String(full.reward_points) : "");
    setEditCardAprPct(full.apr_pct !== undefined && full.apr_pct !== null ? String(full.apr_pct) : "42");
    setEditCardMinDuePct(full.min_due_pct !== undefined && full.min_due_pct !== null ? String(full.min_due_pct) : "5");
    setEditCardMinDueFloor(full.min_due_floor !== undefined && full.min_due_floor !== null ? String(full.min_due_floor) : "200");
    setEditCardAnnualFee(full.annual_fee !== undefined && full.annual_fee !== null ? String(full.annual_fee) : "");
    setEditCardLateFee(full.late_fee !== undefined && full.late_fee !== null ? String(full.late_fee) : "");
    setEditCardFeeWaiverSpend(full.fee_waiver_spend !== undefined && full.fee_waiver_spend !== null ? String(full.fee_waiver_spend) : "");
    setEditCardRewardValue(full.reward_point_value_inr !== undefined && full.reward_point_value_inr !== null ? String(full.reward_point_value_inr) : "0.25");
    setEditCardUtilAlertPct(full.utilization_alert_pct !== undefined && full.utilization_alert_pct !== null ? String(full.utilization_alert_pct) : "30");
    setEditCardNomineeName(full.nominee_name || "");
  };

  const handleSaveCardEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || !editingCardAccount || savingCardEdit) return;
    if (!editCardName.trim()) {
      showToast("Name Required", "Account name cannot be empty.", "warning");
      return;
    }

    const parsedLimit = editCardLimit.trim() ? parseFloat(editCardLimit) : null;
    if (editCardLimit.trim() && (parsedLimit === null || !Number.isFinite(parsedLimit) || parsedLimit < 0)) {
      showToast("Invalid Limit", "Credit limit must be 0 or higher.", "warning");
      return;
    }

    const parseDay = (raw: string): number | null | "invalid" => {
      if (!raw.trim()) return null;
      const n = parseInt(raw.trim(), 10);
      return Number.isInteger(n) && n >= 1 && n <= 31 ? n : "invalid";
    };
    const cycleDay = parseDay(editCardCycleDay);
    const dueDay = parseDay(editCardDueDay);
    if (cycleDay === "invalid" || dueDay === "invalid") {
      showToast("Invalid Day", "Statement and Due days must be between 1 and 31.", "warning");
      return;
    }

    const trimmedEditPoints = editCardPoints.trim();
    const rawPts = trimmedEditPoints ? Number(trimmedEditPoints) : null;
    if (trimmedEditPoints && (rawPts === null || !Number.isFinite(rawPts) || rawPts < 0 || rawPts > 100_000_000)) {
      showToast("Invalid Reward Points", "Reward points must be a valid non-negative number.", "warning");
      return;
    }
    const pts = rawPts !== null ? Math.round(rawPts) : null;

    setSavingCardEdit(true);
    try {
      const headers = await getAuthHeaders();
      const res = await fetch(`/api/v1/accounts/${editingCardAccount.id}`, {
        method: "PATCH",
        headers: {
          ...headers,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name: editCardName.trim(),
          last_four: editCardLastFour.trim() ? editCardLastFour.trim().slice(-4) : null,
          credit_limit: parsedLimit,
          billing_cycle_day: cycleDay,
          payment_due_day: dueDay,
          reward_points: pts !== null && Number.isFinite(pts) ? pts : null,
          apr_pct: editCardAprPct.trim() ? Number(editCardAprPct) : null,
          min_due_pct: editCardMinDuePct.trim() ? Number(editCardMinDuePct) : null,
          min_due_floor: editCardMinDueFloor.trim() ? Number(editCardMinDueFloor) : null,
          annual_fee: editCardAnnualFee.trim() ? Number(editCardAnnualFee) : null,
          late_fee: editCardLateFee.trim() ? Number(editCardLateFee) : null,
          fee_waiver_spend: editCardFeeWaiverSpend.trim() ? Number(editCardFeeWaiverSpend) : null,
          reward_point_value_inr: editCardRewardValue.trim() ? Number(editCardRewardValue) : null,
          utilization_alert_pct: editCardUtilAlertPct.trim() ? Number(editCardUtilAlertPct) : null,
          nominee_name: editCardNomineeName.trim() || null,
        }),
      });
      const json = await readJsonSafe(res);
      if (!res.ok || !json?.success) {
        showToast("Update Failed", extractApiErrorMessage(json, "Could not update card settings."), "error");
        return;
      }
      showToast("Card Updated", `${editCardName.trim()} settings saved.`, "success");
      setEditingCardAccount(null);
      await invalidateAllFinancialCache(user.id);
      await fetchAccounts(true);
    } catch (err: unknown) {
      showToast("Update Failed", err instanceof Error ? err.message : "Could not save card details.", "error");
    } finally {
      setSavingCardEdit(false);
    }
  };

  const handleExecuteTransfer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) return;
    const parsedAmount = parseFloat(transferAmount);
    if (!transferFromId || !transferToId || isNaN(parsedAmount) || parsedAmount <= 0) {
      showToast("Invalid Transfer", "Please select source and destination accounts and enter an amount greater than ₹0.", "warning");
      return;
    }
    if (transferFromId === transferToId) {
      showToast("Invalid Transfer", "Source and destination accounts must be distinct.", "warning");
      return;
    }

    setTransferSubmitting(true);
    try {
      const headers = await getAuthHeaders();
      const res = await fetch("/api/v1/transfers", {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "application/json",
          "Idempotency-Key": `tr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        },
        body: JSON.stringify({
          from_account_id: transferFromId,
          to_account_id: transferToId,
          amount: parsedAmount,
          transfer_date: transferDate,
          notes: transferNotes.trim() || null,
        }),
      });
      const json = await res.json().catch(() => ({}));

      if (!res.ok || !json.success) {
        showToast("Transfer Failed", json?.error?.message || "Failed to execute transfer.", "error");
      } else {
        const d = json.data || {};
        showToast(
          "Transfer Complete",
          `Transferred ${formatINR(parsedAmount)} from ${d.from_account || "source"} to ${d.to_account || "destination"}.`,
          "success"
        );
        setIsTransferModalOpen(false);
        setTransferAmount("");
        setTransferNotes("");
        if (user?.id) {
          await invalidateAllFinancialCache(user.id);
        }
        await fetchAccounts(true);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "An unexpected transfer error occurred.";
      showToast("Transfer Failed", msg, "error");
    } finally {
      setTransferSubmitting(false);
    }
  };

  const handleReverseTransfer = async (trId: string) => {
    if (!user || deletingTransferId) return;
    setDeletingTransferId(trId);
    try {
      const headers = await getAuthHeaders();
      const res = await fetch(`/api/v1/transfers?id=${encodeURIComponent(trId)}`, {
        method: "DELETE",
        headers,
      });
      const json = await readJsonSafe(res);
      if (!res.ok || !json?.success) {
        showToast("Reversal Failed", extractApiErrorMessage(json, "Could not reverse transfer."), "error");
        return;
      }
      setReverseConfirmTransfer(null);
      showToast("Transfer Reversed", "Account balances have been atomically restored.", "info");
      await invalidateAllFinancialCache(user.id);
      await fetchAccounts(true);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Could not reverse transfer.";
      showToast("Reversal Failed", msg, "error");
    } finally {
      setDeletingTransferId(null);
    }
  };

  const handleRequestDeleteAccount = async (id: string) => {
    if (!user || confirmDeleting) return;

    const target = accounts.find((a) => a.id === id);
    if (target) {
      const protectedReason = getProtectedAccountReason(target);
      if (protectedReason) {
        showToast("Protected Account", protectedReason, "warning");
        return;
      }
    }

    const cachedTransfersCount = activityHistory.filter(
      (t) => t.fromAccountId === id || t.toAccountId === id
    ).length;

    setErrorMsg(null);
    setDeleteConfirmState({
      account: target || {
        id,
        name: "this card",
        type: "Account",
        balance: 0,
      },
      linkedTransfersCount: cachedTransfersCount,
      linkedStatementsCount: 0,
      checkingLinks: true,
      linksVerified: false,
    });

    try {
      const headers = await getAuthHeaders();
      const res = await fetch(`/api/v1/accounts/${encodeURIComponent(id)}`, {
        method: "GET",
        headers,
      });
      const json = await res.json().catch(() => ({}));

      if (!res.ok || !json?.success) {
        setDeleteConfirmState((prev) =>
          prev && prev.account.id === id
            ? { ...prev, checkingLinks: false, linksVerified: false }
            : prev
        );
        return;
      }

      const d = json.data || json;
      setDeleteConfirmState((prev) =>
        prev && prev.account.id === id
          ? {
              ...prev,
              linkedTransfersCount: Number(d.linkedTransfersCount ?? cachedTransfersCount),
              linkedStatementsCount: Number(d.linkedStatementsCount ?? 0),
              checkingLinks: false,
              linksVerified: true,
            }
          : prev
      );
    } catch {
      setDeleteConfirmState((prev) =>
        prev && prev.account.id === id
          ? { ...prev, checkingLinks: false, linksVerified: false }
          : prev
      );
    }
  };

  const handleConfirmDeleteAccount = async () => {
    if (!user || !deleteConfirmState || confirmDeleting) return;

    const { account: target, linksVerified } = deleteConfirmState;
    const id = target.id;

    setConfirmDeleting(true);
    setErrorMsg(null);

    try {
      const headers = await getAuthHeaders();
      const url = linksVerified
        ? `/api/v1/accounts/${encodeURIComponent(id)}?force=true`
        : `/api/v1/accounts/${encodeURIComponent(id)}`;

      const res = await fetch(url, {
        method: "DELETE",
        headers,
      });

      const json = await res.json().catch(() => ({}));

      if (res.status === 409 && json?.error?.code === "LINKED_RECORDS_EXIST") {
        const details = json.error.details || {};
        setDeleteConfirmState((prev) =>
          prev && prev.account.id === id
            ? {
                ...prev,
                linkedTransfersCount: Number(details.linkedTransfersCount || 0),
                linkedStatementsCount: Number(details.linkedStatementsCount || 0),
                checkingLinks: false,
                linksVerified: true,
              }
            : prev
        );
        return;
      }

      if (!res.ok || !json?.success) {
        const msg =
          json?.error?.message ||
          (typeof json?.error === "string" ? json.error : null) ||
          "Could not remove the card.";
        setErrorMsg(msg);
        showToast("Delete Failed", msg, "error");
        return;
      }

      const clearedTransfers = Number(json?.data?.clearedTransfers ?? json?.clearedTransfers ?? 0);
      const removedName = target.name || json?.data?.accountName || "Account";
      const infoMessage =
        clearedTransfers > 0
          ? `${removedName} has been unlinked (${clearedTransfers} linked transfer ${
              clearedTransfers === 1 ? "record" : "records"
            } cleared).`
          : `${removedName} has been unlinked.`;

      setDeleteConfirmState(null);
      showToast("Card Removed", infoMessage, "info");
      if (user?.id) {
        await invalidateAllFinancialCache(user.id);
      }
      await fetchAccounts(true);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Could not remove the card.";
      setErrorMsg(msg);
      showToast("Delete Failed", msg, "error");
    } finally {
      setConfirmDeleting(false);
    }
  };

  const handleOpenAdjust = (acc: Account, mode: "deposit" | "withdraw" | "adjust" = "deposit") => {
    setAdjustAccount(acc);
    setAdjustInitialMode(mode);
    setAdjustModalOpen(true);
  };

  const handleAdjustSuccess = async (updatedAccount?: { id?: string; balance?: number; classification?: "asset" | "liability"; name?: string; type?: string; last_four?: string }) => {
    if (updatedAccount?.id) {
      setAccounts((prev) => {
        const next = prev.map((acc) =>
          acc.id === updatedAccount.id
            ? {
                ...acc,
                ...updatedAccount,
                balance: Number(updatedAccount.balance ?? acc.balance),
              }
            : acc
        );
        setLastUpdatedAt(Date.now());
        if (redisKey) {
          saveToCache(redisKey, next);
        }
        return next;
      });
    }
    await invalidateAllFinancialCache(user?.id);
    void fetchAccounts(true);
  };

  const handleOpenEditCash = (cashAcc: Account) => {
    handleOpenAdjust(cashAcc, "adjust");
  };

  const emailSync = useEmailStatementSync({
    scope: "accounts",
    onSynced: () => fetchAccounts(true),
  });

  const { liquidAssets: totalAssets, totalLiabilities, netAccountBalance: netWorth } = useMemo(
    () => summarizeAccountBalances(accounts),
    [accounts]
  );
  const totalBalance = totalAssets;

  // Formatted Net Worth (omitting trailing .00 for whole numbers to ensure clean elegance & prevent truncation)
  const formattedNetWorth = useMemo(() => formatINRClean(netWorth), [netWorth]);

  // Dynamic Net Worth font sizing based on string length to guarantee zero overflow
  const netWorthFontSize = useMemo(() => {
    const len = formattedNetWorth.length;
    if (len > 16) {
      return "text-2xl sm:text-3xl lg:text-3xl xl:text-4xl 2xl:text-5xl";
    }
    if (len > 12) {
      return "text-3xl sm:text-4xl lg:text-4xl xl:text-5xl 2xl:text-6xl";
    }
    return "text-3xl sm:text-5xl xl:text-6xl";
  }, [formattedNetWorth]);

  const typeMap = accounts
    .filter((a) => (a.classification !== "liability" && Number(a.balance) > 0) || (a.classification === "liability" && Number(a.balance) < 0))
    .reduce((acc, curr) => {
      const label =
        curr.classification === "liability"
          ? "Card Credit Balance"
          : getAccountAllocationLabel(curr);
      acc[label] = addMoney(acc[label] || 0, Math.abs(Number(curr.balance) || 0));
      return acc;
    }, {} as Record<string, number>);

  const donutSegments: DonutSegment[] = ensureDistinctSegmentColors(
    Object.entries(typeMap)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([catType, catBalance], index) => ({
        label: catType,
        value: catBalance,
        color: DISTINCT_CHART_PALETTE[index % DISTINCT_CHART_PALETTE.length],
      }))
  );

  return (
    <div
      className="app-section-scroll flex-1 h-full p-4 sm:p-6 md:p-8 overflow-y-auto transition-colors select-none"
      style={{ backgroundColor: "var(--app-bg)", color: "var(--app-fg)" }}
    >
      {/* Universal Page Header */}
      <PageHeader
        title="Accounts & Holdings"
        description="Bank accounts, credit cards, brokerage balances, and physical cash reserves."
        actions={
          <>
            <Button
              variant="secondary"
              size="sm"
              icon={<ArrowRightLeft size={14} className="text-sky-400" />}
              onClick={handleOpenTransferModal}
            >
              Transfer Funds
            </Button>

            <Button
              variant="primary"
              size="sm"
              icon={<Plus size={15} />}
              onClick={() => setIsModalOpen(true)}
            >
              Add Account
            </Button>
          </>
        }
      />

      <div className="mb-6">
        <EmailStatementStatusBanner automation={emailSync} scope="accounts" />
      </div>

      {errorMsg && (
        <div className="mb-6 p-4 rounded-xl text-xs border border-rose-500/30 bg-rose-500/10 text-rose-400 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <AlertCircle size={15} />
            <span>{errorMsg}</span>
          </div>
          <Button variant="ghost" size="sm" onClick={() => void fetchAccounts(true)}>
            Retry
          </Button>
        </div>
      )}

      {/* COMBINED HERO CARD: Total Portfolio Value + Asset Allocation Chart */}
      <div
        aria-busy={loading}
        className="rounded-2xl sm:rounded-3xl p-6 sm:p-8 border border-[var(--app-border)] transition-colors shadow-sm mb-6 sm:mb-8"
        style={{ backgroundColor: "var(--app-card)" }}
      >
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-8 xl:gap-12 items-center">
          {/* Left Column: Total Portfolio Summary */}
          <div className="xl:col-span-6 space-y-4 min-w-0">
            <div>
              <span className="text-xs font-semibold uppercase tracking-wider text-[var(--app-muted)]">
                {totalLiabilities > 0 ? "Net Portfolio Value" : "Total Portfolio Value"}
              </span>
              <div
                className={`${netWorthFontSize} font-extrabold font-mono tracking-tight mt-1.5 tabular-nums truncate`}
                title={formatINR(netWorth)}
              >
                {loading ? <Skeleton className="h-12 w-56 rounded-xl" /> : formattedNetWorth}
              </div>
              {!loading && lastUpdatedAt && (
                <div className="text-[11px] text-[var(--app-muted)] font-mono flex items-center gap-1.5 mt-1">
                  <Clock size={11} className="shrink-0" />
                  <span>{formatLastUpdatedStamp(lastUpdatedAt)}</span>
                </div>
              )}
            </div>

            <div className="grid grid-cols-2 gap-3 pt-1">
              {totalLiabilities > 0 ? (
                <>
                  <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] min-w-0">
                    <div className="text-[10px] uppercase font-mono tracking-wider text-[var(--app-muted)] font-semibold truncate">
                      Total Assets
                    </div>
                    <div
                      className="text-sm font-bold font-mono text-emerald-400 mt-0.5 tabular-nums truncate"
                      title={formatINR(totalAssets)}
                    >
                      {loading ? <Skeleton className="h-5 w-20 rounded-md" /> : formatINR(totalAssets)}
                    </div>
                  </div>

                  <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] min-w-0">
                    <div className="text-[10px] uppercase font-mono tracking-wider text-[var(--app-muted)] font-semibold truncate">
                      Total Liabilities
                    </div>
                    <div
                      className="text-sm font-bold font-mono text-rose-400 mt-0.5 tabular-nums truncate"
                      title={formatINR(totalLiabilities)}
                    >
                      {loading ? <Skeleton className="h-5 w-20 rounded-md" /> : formatINR(totalLiabilities)}
                    </div>
                  </div>
                </>
              ) : (
                <>
                  <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] min-w-0">
                    <div className="text-[10px] uppercase font-mono tracking-wider text-[var(--app-muted)] font-semibold truncate">
                      Active Accounts
                    </div>
                    <div className="text-sm font-bold font-mono text-emerald-400 mt-0.5 tabular-nums truncate">
                      {loading ? (
                        <Skeleton className="h-5 w-16 rounded-md" />
                      ) : (
                        `${accounts.length} ${accounts.length === 1 ? "Account" : "Accounts"}`
                      )}
                    </div>
                  </div>

                  <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] min-w-0">
                    <div className="text-[10px] uppercase font-mono tracking-wider text-[var(--app-muted)] font-semibold truncate">
                      Cash in Hand
                    </div>
                    <div
                      className="text-sm font-bold font-mono text-sky-400 mt-0.5 tabular-nums truncate"
                      title={formatINR(accounts.find(isCashAccount)?.balance || 0)}
                    >
                      {loading ? (
                        <Skeleton className="h-5 w-20 rounded-md" />
                      ) : (
                        formatINR(accounts.find(isCashAccount)?.balance || 0)
                      )}
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>

          {/* Right Column: Asset Allocation Donut Chart & Color Legend */}
          <div className="xl:col-span-6 min-w-0 flex items-center justify-center xl:justify-end">
            {loading ? (
              <div className="flex items-center justify-center h-44 w-full">
                <Skeleton className="w-36 h-36 rounded-full" />
              </div>
            ) : (
              <InteractiveDonutChart
                title="Asset Allocation"
                totalLabel="Total Assets"
                totalValue={totalBalance}
                segments={donutSegments}
                formatter={formatINR}
                align="end"
                emptyMessage="No allocation data available."
                emptySubMessage="Update Cash in Hand or link an account to view your breakdown."
                icon={<PieChartIcon size={24} className="opacity-50 text-[var(--app-accent)]" />}
              />
            )}
          </div>
        </div>
      </div>

      {/* ACCOUNT CARDS & INTERNAL TRANSFERS TABS */}
      <div className="space-y-5 animate-in fade-in duration-200">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-[var(--app-border)]">
          <SegmentedControl
            value={activeTab}
            onChange={(val) => setActiveTab(val)}
            options={[
              {
                value: "accounts",
                label: (
                  <span className="flex items-center gap-1.5">
                    <Landmark size={14} />
                    <span>Account Cards</span>
                    <Badge variant="neutral" size="xs" className="ml-0.5">
                      {accounts.length}
                    </Badge>
                  </span>
                ),
              },
              {
                value: "transfers",
                label: (
                  <span className="flex items-center gap-1.5">
                    <ArrowRightLeft size={14} />
                    <span>Internal Transfers</span>
                    {activityHistory.length > 0 && (
                      <Badge variant="sky" size="xs" className="ml-0.5">
                        {activityHistory.length}
                      </Badge>
                    )}
                  </span>
                ),
              },
            ]}
          />

          <div className="text-xs font-mono text-[var(--app-muted)] flex items-center gap-2">
            {activeTab === "accounts" ? (
              <span>
                {accounts.length} {accounts.length === 1 ? "linked account" : "linked accounts"}
              </span>
            ) : (
              <span>
                {activityHistory.length} {activityHistory.length === 1 ? "movement" : "movements"} recorded
              </span>
            )}
          </div>
        </div>

        {activeTab === "accounts" ? (
          <section aria-label="Account Cards" aria-busy={loading}>
            {loading ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 sm:gap-6">
                <Skeleton className="h-48 rounded-2xl" />
                <Skeleton className="h-48 rounded-2xl" />
                <Skeleton className="h-48 rounded-2xl" />
              </div>
            ) : accounts.length === 0 ? (
              <EmptyState
                icon={<Landmark size={28} />}
                title="No accounts linked"
                description="Add bank accounts, debit/credit cards, or your cash holding to start tracking your financial assets."
                action={
                  <Button
                    variant="primary"
                    size="sm"
                    icon={<Plus size={14} />}
                    onClick={() => setIsModalOpen(true)}
                  >
                    Add First Account
                  </Button>
                }
              />
            ) : (
              /* Apple Wallet Grid View */
              <div className="space-y-6">
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 sm:gap-6">
                  {accounts.map((acc) => (
                    <AppleWalletCard
                      key={acc.id}
                      account={acc}
                      isCash={isCashAccount(acc)}
                      isDemat={isDematAccount(acc)}
                      isZerodha={isZerodhaAccount(acc)}
                      onEditCash={handleOpenEditCash}
                      onEditCard={handleOpenEditCard}
                      onAdjust={handleOpenAdjust}
                      onDelete={handleRequestDeleteAccount}
                      isDeleting={confirmDeleting && deleteConfirmState?.account.id === acc.id}
                      formatCurrency={formatINR}
                    />
                  ))}
                </div>

                {(() => {
                  const creditCards = accounts.filter(
                    (a) =>
                      a.type.toLowerCase().includes("credit") ||
                      a.name.toLowerCase().includes("credit") ||
                      (a.credit_limit ?? 0) > 0
                  );
                  if (creditCards.length === 0) return null;
                  const runCcPayoffSim = async () => {
                    setCcSimLoading(true);
                    try {
                      const payload = {
                        credit_cards: creditCards.map((c) => ({
                          id: c.id,
                          name: c.name,
                          credit_limit: Number(c.credit_limit || 0),
                          outstanding: Math.max(0, Math.abs(Number(c.balance || 0))),
                          apr_pct: Number(c.apr_pct ?? 42),
                          min_due_pct: Number(c.min_due_pct ?? 5),
                          min_due_floor: Number(c.min_due_floor ?? 200),
                        })),
                      };
                      const res = await fetch("/api/v1/calculations/debt", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify(payload),
                      });
                      const json = await readJsonSafe(res);
                      const container = (json?.result || json?.data || json) as {
                        credit_card_analysis?: typeof ccSimResult;
                      } | null;
                      const data = container?.credit_card_analysis ?? null;
                      if (res.ok && data) {
                        setCcSimResult(data);
                      } else {
                        showToast("Simulation Unavailable", "Could not simulate credit card payoff.", "warning");
                      }
                    } catch {
                      showToast("Simulation Error", "Failed to run payoff simulator.", "error");
                    } finally {
                      setCcSimLoading(false);
                    }
                  };
                  return (
                    <div
                      className="rounded-2xl border border-[var(--app-border)] p-4 sm:p-5 space-y-4"
                      style={{ backgroundColor: "var(--app-card)" }}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div>
                          <h3 className="text-sm font-bold text-[var(--app-fg)]">
                            Credit Card Intelligence &amp; Minimum vs Full Payoff
                          </h3>
                          <p className="text-xs text-[var(--app-muted)] mt-0.5">
                            Utilization alerts, reward INR estimate, fees, and revolving interest trap cost (with 18% GST). Available credit is excluded from net worth.
                          </p>
                        </div>
                        <Button
                          type="button"
                          variant="secondary"
                          size="xs"
                          loading={ccSimLoading}
                          onClick={() => void runCcPayoffSim()}
                        >
                          Run Min vs Full Payoff
                        </Button>
                      </div>
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                        {creditCards.map((c) => {
                          const outstanding = Math.max(0, Math.abs(Number(c.balance || 0)));
                          const limit = Number(c.credit_limit || 0);
                          const utilPct = limit > 0 ? Math.min(100, (outstanding / limit) * 100) : 0;
                          const alertThresh = Number(c.utilization_alert_pct ?? 30);
                          const rewardVal = Number(c.reward_points || 0) * Number(c.reward_point_value_inr ?? 0.25);
                          return (
                            <div
                              key={c.id}
                              className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] space-y-2"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-xs font-bold text-[var(--app-fg)] truncate">{c.name}</span>
                                <Badge
                                  variant={utilPct >= alertThresh ? "danger" : "success"}
                                  size="xs"
                                >
                                  {utilPct.toFixed(1)}% util
                                </Badge>
                              </div>
                              <div className="grid grid-cols-3 gap-2 text-[11px]">
                                <div>
                                  <span className="text-[var(--app-muted)] block">Outstanding</span>
                                  <span className="font-mono font-semibold">{formatINR(outstanding)}</span>
                                </div>
                                <div>
                                  <span className="text-[var(--app-muted)] block">APR / Fee</span>
                                  <span className="font-mono">{c.apr_pct ?? 42}% / ₹{Number(c.annual_fee || 0).toLocaleString("en-IN")}</span>
                                </div>
                                <div>
                                  <span className="text-[var(--app-muted)] block">Reward Value</span>
                                  <span className="font-mono text-emerald-400">{formatINR(rewardVal)}</span>
                                </div>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                      {ccSimResult && (
                        <div className="p-3.5 rounded-xl border border-amber-500/30 bg-amber-500/5 space-y-2 text-xs">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-semibold text-amber-300">
                              Revolving Minimum-Due Cost: ₹{Number(ccSimResult.total_revolving_finance_cost || 0).toLocaleString("en-IN")}
                            </span>
                            <span className="text-[var(--app-muted)]">
                              Paydown to 30% util: ₹{Number(ccSimResult.total_paydown_for_30_pct || 0).toLocaleString("en-IN")} • Full payment avoids 100% interest
                            </span>
                          </div>
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                            {ccSimResult.cards.map((sc) => (
                              <div key={sc.id} className="text-[11px] text-[var(--app-muted)] flex justify-between border-t border-[var(--app-border-subtle)] pt-1.5">
                                <span className="font-semibold text-[var(--app-fg)]">{sc.name}</span>
                                <span className="font-mono">
                                  Min-due: {sc.min_due_payoff_months} mo (₹{Number(sc.min_due_total_finance_cost).toLocaleString("en-IN")} interest)
                                </span>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })()}
              </div>
            )}
          </section>
        ) : (
          <section aria-label="Recent Internal Transfers">
            {loading && activityHistory.length === 0 ? (
              <div className="space-y-3">
                <Skeleton className="h-14 w-full rounded-2xl" />
                <Skeleton className="h-14 w-full rounded-2xl" />
                <Skeleton className="h-14 w-full rounded-2xl" />
              </div>
            ) : activityHistory.length === 0 ? (
              <EmptyState
                icon={<ArrowRightLeft size={28} />}
                title="No internal transfers yet"
                description="Account-to-account movements (atomic dual-balance updates) will appear here when you transfer funds or reconcile statements."
                action={
                  accounts.length >= 2 ? (
                    <Button
                      variant="primary"
                      size="sm"
                      icon={<ArrowRightLeft size={14} />}
                      onClick={handleOpenTransferModal}
                    >
                      Transfer Funds
                    </Button>
                  ) : undefined
                }
              />
            ) : (
              <div
                className="rounded-2xl border border-[var(--app-border)] shadow-xs overflow-hidden transition-colors"
                style={{ backgroundColor: "var(--app-card)" }}
              >
                <div className="px-4 sm:px-5 py-3.5 sm:py-4 flex flex-wrap items-center justify-between gap-3 border-b border-[var(--app-border-subtle)]">
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-9 h-9 rounded-xl bg-sky-500/10 border border-sky-500/20 text-sky-400 flex items-center justify-center shrink-0">
                      <ArrowRightLeft size={16} />
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <h3 className="text-sm font-bold tracking-tight text-[var(--app-fg)]">
                          Recent Internal Transfers
                        </h3>
                        <Badge variant="sky" size="xs">
                          {activityHistory.length}
                        </Badge>
                      </div>
                      <p className="text-xs text-[var(--app-muted)] mt-0.5">
                        Account-to-account movements (atomic dual-balance updates)
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    {accounts.length >= 2 && (
                      <Button
                        variant="subtle"
                        size="xs"
                        icon={<Plus size={12} />}
                        onClick={handleOpenTransferModal}
                      >
                        New Transfer
                      </Button>
                    )}
                    {activityHistory.length > 10 && (
                      <Button
                        variant="ghost"
                        size="xs"
                        onClick={() => setShowAllTransfers((prev) => !prev)}
                      >
                        {showAllTransfers
                          ? "Show recent (10)"
                          : `Show all (${activityHistory.length})`}
                      </Button>
                    )}
                  </div>
                </div>

                <div className="divide-y divide-[var(--app-border-subtle)]">
                  {(showAllTransfers ? activityHistory : activityHistory.slice(0, 10)).map((tr) => {
                    const detail = parseTransferNote(tr.notes);
                    return (
                      <div
                        key={tr.id}
                        className="px-4 sm:px-5 py-3 flex items-center justify-between gap-3 text-xs hover:bg-[var(--app-card-hover)]/40 transition-colors"
                      >
                        <div className="flex items-center gap-3 min-w-0 flex-1">
                          <div className="flex items-center shrink-0" title={`${tr.fromAccountName} → ${tr.toAccountName}`}>
                            <BankLogo
                              name={tr.fromAccountName}
                              size={24}
                              className="ring-2 ring-[var(--app-card)] rounded-md relative z-10 shadow-xs"
                            />
                            <BankLogo
                              name={tr.toAccountName}
                              size={24}
                              className="-ml-2 ring-2 ring-[var(--app-card)] rounded-md shadow-xs"
                            />
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--app-fg)] min-w-0 max-w-[200px] sm:max-w-none">
                                <BankLogo name={tr.fromAccountName} size={14} className="shrink-0" />
                                <span className="truncate">{tr.fromAccountName}</span>
                              </span>
                              <ArrowRight size={12} className="text-sky-400 shrink-0" />
                              <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--app-fg)] min-w-0 max-w-[200px] sm:max-w-none">
                                <BankLogo name={tr.toAccountName} size={14} className="shrink-0" />
                                <span className="truncate">{tr.toAccountName}</span>
                              </span>
                            </div>
                            <div className="text-[11px] text-[var(--app-muted)] font-mono flex items-center gap-1.5 min-w-0 mt-0.5">
                              <span className="shrink-0">{tr.date}</span>
                              {detail && (
                                <>
                                  <span className="text-[var(--app-border)] shrink-0">·</span>
                                  <span className="truncate" title={tr.notes || undefined}>
                                    {detail}
                                  </span>
                                </>
                              )}
                            </div>
                          </div>
                        </div>

                        <div className="flex items-center gap-2.5 shrink-0">
                          <span className="font-mono text-xs sm:text-sm font-bold text-sky-400 tabular-nums">
                            {formatINR(tr.amount)}
                          </span>
                          <button
                            type="button"
                            onClick={() => setReverseConfirmTransfer(tr)}
                            disabled={Boolean(deletingTransferId)}
                            aria-label={`Reverse transfer ${tr.title}`}
                            title="Reverse transfer and restore balances"
                            className="w-7 h-7 rounded-lg border border-[var(--app-border-subtle)] flex items-center justify-center text-[var(--app-muted)] hover:text-rose-400 hover:border-rose-500/30 hover:bg-rose-500/10 transition-colors cursor-pointer disabled:opacity-50"
                          >
                            {deletingTransferId === tr.id ? (
                              <Loader2 size={12} className="animate-spin" />
                            ) : (
                              <Trash2 size={12} />
                            )}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </section>
        )}
      </div>

      {/* POPUP MODAL: Add New Account */}
      <Modal
        isOpen={isModalOpen}
        onClose={() => setIsModalOpen(false)}
        title="Add Account"
        size="md"
      >
        <form onSubmit={handleAddAccount} className="space-y-2.5">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <Input
              label="Bank / Institution Name *"
              placeholder="e.g. HDFC Bank, SBI, Zerodha"
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
              leftIcon={name.trim() ? <BankLogo name={name} size={16} /> : <Landmark size={13} />}
            />

            <Select
              label="Account Type"
              value={type}
              onChange={(e) => {
                const nextType = e.target.value;
                setType(nextType);
                if (nextType === "Credit Card") {
                  setClassification("liability");
                }
              }}
              options={[
                { value: "Savings Account", label: "Savings Account" },
                { value: "Checking / Current", label: "Checking / Current" },
                { value: "Salary Account", label: "Salary Account" },
                { value: "Trading / Demat", label: "Trading / Demat" },
                { value: "Fixed Deposit", label: "Fixed Deposit" },
                { value: "Mutual Funds", label: "Mutual Funds" },
                { value: "Credit Card", label: "Credit Card" },
              ]}
            />
          </div>

          {/* Quick-Pick Popular Bank Chips */}
          <div className="space-y-1.5">
            <span className="block text-[10px] font-mono uppercase tracking-wider text-[var(--app-muted)]">
              Quick Select Bank / Broker
            </span>
            <div className="flex flex-wrap gap-1.5">
              {[
                { label: "HDFC Bank", accType: "Savings Account" },
                { label: "SBI", accType: "Savings Account" },
                { label: "ICICI Bank", accType: "Savings Account" },
                { label: "Axis Bank", accType: "Savings Account" },
                { label: "Kotak Mahindra Bank", accType: "Savings Account" },
                { label: "Indian Bank", accType: "Savings Account" },
                { label: "Bank of Baroda", accType: "Savings Account" },
                { label: "PNB", accType: "Savings Account" },
                { label: "IDFC FIRST Bank", accType: "Savings Account" },
                { label: "Zerodha", accType: "Trading / Demat" },
              ].map((preset) => {
                const isActive = name.trim().toLowerCase() === preset.label.toLowerCase();
                return (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() => {
                      setName(preset.label);
                      setType(preset.accType);
                      setClassification("asset");
                    }}
                    className={`inline-flex items-center gap-1.5 px-2 py-1 rounded-lg border text-[11px] font-medium transition-all cursor-pointer ${
                      isActive
                        ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-300"
                        : "border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] text-[var(--app-fg)] hover:border-[var(--app-border)] hover:bg-[var(--app-card-hover)]"
                    }`}
                  >
                    <BankLogo name={preset.label} size={15} />
                    <span>{preset.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 items-end">
            <Input
              label="Initial Balance (₹ INR) *"
              type="number"
              step="0.01"
              min="0"
              placeholder="0.00"
              value={balance}
              onChange={(e) => setBalance(e.target.value)}
              required
              leftIcon={<span className="font-mono text-xs font-bold">₹</span>}
            />

            <Input
              label="Last 4 Digits (Optional)"
              placeholder="e.g. 4242"
              maxLength={4}
              value={lastFour}
              onChange={(e) => setLastFour(e.target.value.replace(/\D/g, "").slice(0, 4))}
            />
          </div>

          <div>
              <label className="block text-[11px] sm:text-xs font-semibold tracking-tight text-[var(--app-fg)] mb-1">
                Classification
              </label>
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={() => setClassification("asset")}
                  className={`py-1.5 px-2 text-xs font-semibold rounded-xl border transition-all cursor-pointer ${
                    classification === "asset"
                      ? "border-emerald-500 bg-emerald-500/10 text-emerald-400 font-bold shadow-xs"
                      : "border-[var(--app-border)] text-[var(--app-muted)] hover:bg-[var(--app-card-hover)]"
                  }`}
                >
                  Asset
                </button>
                <button
                  type="button"
                  onClick={() => setClassification("liability")}
                  className={`py-1.5 px-2 text-xs font-semibold rounded-xl border transition-all cursor-pointer ${
                    classification === "liability"
                      ? "border-rose-500 bg-rose-500/10 text-rose-400 font-bold shadow-xs"
                      : "border-[var(--app-border)] text-[var(--app-muted)] hover:bg-[var(--app-card-hover)]"
                  }`}
                >
                  Liability
                </button>
              </div>
            </div>

          {(type === "Credit Card" || classification === "liability") && (
            <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] space-y-2.5">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-[var(--app-muted)]">
                Credit Card Billing Cycle &amp; Utilization (Optional)
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <Input
                  label="Credit Limit (₹ INR)"
                  type="number"
                  min="0"
                  step="100"
                  placeholder="e.g. 250000"
                  value={creditLimitInput}
                  onChange={(e) => setCreditLimitInput(e.target.value)}
                />
                <Input
                  label="Reward Points"
                  type="number"
                  min="0"
                  placeholder="e.g. 4250"
                  value={rewardPointsInput}
                  onChange={(e) => setRewardPointsInput(e.target.value)}
                />
              </div>
              <div className="grid grid-cols-2 gap-2.5">
                <Input
                  label="Statement Day (1-31)"
                  type="number"
                  min="1"
                  max="31"
                  placeholder="e.g. 15"
                  value={billingCycleDayInput}
                  onChange={(e) => setBillingCycleDayInput(e.target.value)}
                />
                <Input
                  label="Due Day (1-31)"
                  type="number"
                  min="1"
                  max="31"
                  placeholder="e.g. 5"
                  value={paymentDueDayInput}
                  onChange={(e) => setPaymentDueDayInput(e.target.value)}
                />
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                <Input
                  label="APR (% p.a.)"
                  type="number"
                  min="0"
                  step="0.1"
                  placeholder="42"
                  value={aprPctInput}
                  onChange={(e) => setAprPctInput(e.target.value)}
                />
                <Input
                  label="Annual Fee (₹)"
                  type="number"
                  min="0"
                  placeholder="0"
                  value={annualFeeInput}
                  onChange={(e) => setAnnualFeeInput(e.target.value)}
                />
                <Input
                  label="Alert Util (%)"
                  type="number"
                  min="1"
                  max="100"
                  placeholder="30"
                  value={utilAlertInput}
                  onChange={(e) => setUtilAlertInput(e.target.value)}
                />
              </div>
            </div>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <Input
              label="Reward Point Value (₹)"
              type="number"
              min="0"
              step="0.01"
              placeholder="0.25"
              value={rewardPointValueInput}
              onChange={(e) => setRewardPointValueInput(e.target.value)}
            />
            <Input
              label="Account Nominee"
              placeholder="Optional nominee name"
              value={nomineeNameInput}
              onChange={(e) => setNomineeNameInput(e.target.value)}
            />
          </div>

          <div className="flex items-center justify-end gap-2 pt-2.5 border-t border-[var(--app-border-subtle)]">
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
              variant="primary"
              size="sm"
              loading={submitting}
            >
              Save Account
            </Button>
          </div>
        </form>
      </Modal>

      {/* POPUP MODAL: Edit Card & Billing Cycle Details */}
      <Modal
        isOpen={Boolean(editingCardAccount)}
        onClose={() => !savingCardEdit && setEditingCardAccount(null)}
        title={
          editingCardAccount ? (
            <div className="flex items-center gap-2">
              <BankLogo name={editCardName || editingCardAccount.name} size={20} />
              <span className="truncate">Card Settings • {editingCardAccount.name}</span>
            </div>
          ) : (
            "Card Settings"
          )
        }
        size="md"
      >
        <form onSubmit={handleSaveCardEdit} className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <Input
              label="Account / Card Name *"
              value={editCardName}
              onChange={(e) => setEditCardName(e.target.value)}
              required
            />
            <Input
              label="Last 4 Digits"
              maxLength={4}
              placeholder="e.g. 4242"
              value={editCardLastFour}
              onChange={(e) => setEditCardLastFour(e.target.value.replace(/\D/g, "").slice(0, 4))}
            />
          </div>

          {(editingCardAccount?.classification === "liability" ||
            editingCardAccount?.type?.toLowerCase().includes("credit") ||
            editingCardAccount?.name?.toLowerCase().includes("credit")) && (
            <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] space-y-2.5">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-[var(--app-muted)]">
                Credit Utilization, Cycle &amp; Rewards
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <Input
                  label="Credit Limit (₹ INR)"
                  type="number"
                  min="0"
                  step="100"
                  placeholder="e.g. 300000"
                  value={editCardLimit}
                  onChange={(e) => setEditCardLimit(e.target.value)}
                />
                <Input
                  label="Reward Points"
                  type="number"
                  min="0"
                  placeholder="e.g. 12500"
                  value={editCardPoints}
                  onChange={(e) => setEditCardPoints(e.target.value)}
                />
              </div>
              <div className="grid grid-cols-2 gap-2.5">
                <Input
                  label="Statement Day (1-31)"
                  type="number"
                  min="1"
                  max="31"
                  placeholder="e.g. 20"
                  value={editCardCycleDay}
                  onChange={(e) => setEditCardCycleDay(e.target.value)}
                />
                <Input
                  label="Payment Due Day (1-31)"
                  type="number"
                  min="1"
                  max="31"
                  placeholder="e.g. 8"
                  value={editCardDueDay}
                  onChange={(e) => setEditCardDueDay(e.target.value)}
                />
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                <Input
                  label="APR (% p.a.)"
                  type="number"
                  min="0"
                  step="0.1"
                  value={editCardAprPct}
                  onChange={(e) => setEditCardAprPct(e.target.value)}
                />
                <Input
                  label="Min Due (%)"
                  type="number"
                  min="0"
                  step="0.1"
                  value={editCardMinDuePct}
                  onChange={(e) => setEditCardMinDuePct(e.target.value)}
                />
                <Input
                  label="Min Due Floor (₹)"
                  type="number"
                  min="0"
                  value={editCardMinDueFloor}
                  onChange={(e) => setEditCardMinDueFloor(e.target.value)}
                />
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                <Input
                  label="Annual Fee (₹)"
                  type="number"
                  min="0"
                  value={editCardAnnualFee}
                  onChange={(e) => setEditCardAnnualFee(e.target.value)}
                />
                <Input
                  label="Late Fee (₹)"
                  type="number"
                  min="0"
                  value={editCardLateFee}
                  onChange={(e) => setEditCardLateFee(e.target.value)}
                />
                <Input
                  label="Waiver Spend (₹)"
                  type="number"
                  min="0"
                  value={editCardFeeWaiverSpend}
                  onChange={(e) => setEditCardFeeWaiverSpend(e.target.value)}
                />
                <Input
                  label="Point Value (₹)"
                  type="number"
                  min="0"
                  step="0.01"
                  value={editCardRewardValue}
                  onChange={(e) => setEditCardRewardValue(e.target.value)}
                />
              </div>
              <Input
                label="Utilization Alert Threshold (%)"
                type="number"
                min="1"
                max="100"
                value={editCardUtilAlertPct}
                onChange={(e) => setEditCardUtilAlertPct(e.target.value)}
              />
            </div>
          )}
          <Input
            label="Account Nominee"
            placeholder="Optional nominee name"
            value={editCardNomineeName}
            onChange={(e) => setEditCardNomineeName(e.target.value)}
          />

          <div className="flex items-center justify-end gap-2 pt-2.5 border-t border-[var(--app-border-subtle)]">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={savingCardEdit}
              onClick={() => setEditingCardAccount(null)}
            >
              Cancel
            </Button>
            <Button type="submit" variant="primary" size="sm" loading={savingCardEdit}>
              Save Settings
            </Button>
          </div>
        </form>
      </Modal>

      {/* POPUP MODAL: Account Adjust & Quick Deposit / Withdraw (+ / - / Calibrate) */}
      <AccountAdjustModal
        isOpen={adjustModalOpen}
        onClose={() => setAdjustModalOpen(false)}
        account={adjustAccount}
        initialMode={adjustInitialMode}
        accounts={accounts}
        onSuccess={handleAdjustSuccess}
        formatINR={formatINR}
      />

      {/* POPUP MODAL: Confirm Transfer Reversal */}
      <Modal
        isOpen={Boolean(reverseConfirmTransfer)}
        onClose={() => !deletingTransferId && setReverseConfirmTransfer(null)}
        title="Reverse Internal Transfer"
        size="sm"
      >
        <div className="space-y-4">
          <p className="text-xs text-[var(--app-muted)] leading-relaxed">
            Reverse <span className="font-semibold text-[var(--app-fg)]">{reverseConfirmTransfer?.title}</span> (
            <span className="font-mono font-bold text-sky-400">
              {reverseConfirmTransfer ? formatINR(reverseConfirmTransfer.amount) : ""}
            </span>
            )? Both account balances will be atomically restored.
          </p>
          <div className="flex items-center justify-end gap-2 pt-2 border-t border-[var(--app-border-subtle)]">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={Boolean(deletingTransferId)}
              onClick={() => setReverseConfirmTransfer(null)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="danger"
              size="sm"
              loading={Boolean(deletingTransferId)}
              onClick={() => reverseConfirmTransfer && void handleReverseTransfer(reverseConfirmTransfer.id)}
            >
              Reverse Transfer
            </Button>
          </div>
        </div>
      </Modal>

      {/* POPUP MODAL: Account-to-Account Internal Transfer */}
      <Modal
        isOpen={isTransferModalOpen}
        onClose={() => {
          if (!transferSubmitting) {
            setIsTransferModalOpen(false);
            setTransferAmount("");
            setTransferNotes("");
          }
        }}
        title="Internal Account Transfer"
        size="md"
      >
        <form onSubmit={handleExecuteTransfer} className="space-y-2.5">
          {(() => {
            const fromAcc = accounts.find((a) => a.id === transferFromId);
            const toAcc = accounts.find((a) => a.id === transferToId);
            if (!fromAcc && !toAcc) return null;
            return (
              <div className="flex items-center justify-between gap-2 p-2.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] text-xs">
                <div className="flex items-center gap-2 min-w-0 flex-1">
                  <BankLogo name={fromAcc?.name || ""} size={18} />
                  <span className="font-semibold truncate">{fromAcc?.name || "Source"}</span>
                </div>
                <ArrowRight size={14} className="text-sky-400 shrink-0" />
                <div className="flex items-center justify-end gap-2 min-w-0 flex-1">
                  <BankLogo name={toAcc?.name || ""} size={18} />
                  <span className="font-semibold truncate">{toAcc?.name || "Destination"}</span>
                </div>
              </div>
            );
          })()}

          <div className="grid grid-cols-1 sm:grid-cols-[1fr_auto_1fr] gap-2.5 items-end">
            <Select
              label="From Account"
              value={transferFromId}
              onChange={(e) => {
                const nextFrom = e.target.value;
                if (nextFrom === transferToId) {
                  setTransferToId(transferFromId);
                }
                setTransferFromId(nextFrom);
              }}
              required
            >
              <option value="" disabled>Select source account</option>
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} ({formatINR(a.balance)})
                </option>
              ))}
            </Select>

            <Button
              type="button"
              variant="outline"
              size="icon-sm"
              className="mb-0.5 self-center sm:self-end"
              title="Swap From & To accounts"
              aria-label="Swap From and To accounts"
              onClick={() => {
                setTransferFromId(transferToId);
                setTransferToId(transferFromId);
              }}
            >
              <ArrowRightLeft size={14} />
            </Button>

            <Select
              label="To Account"
              value={transferToId}
              onChange={(e) => {
                const nextTo = e.target.value;
                if (nextTo === transferFromId) {
                  setTransferFromId(transferToId);
                }
                setTransferToId(nextTo);
              }}
              required
            >
              <option value="" disabled>Select destination account</option>
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} ({formatINR(a.balance)})
                </option>
              ))}
            </Select>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <Input
              label="Transfer Amount (₹ INR) *"
              type="number"
              step="0.01"
              min="0.01"
              placeholder="0.00"
              value={transferAmount}
              onChange={(e) => setTransferAmount(e.target.value)}
              required
              leftIcon={<span className="font-mono text-xs font-bold">₹</span>}
            />

            <Input
              label="Transfer Date"
              type="date"
              value={transferDate}
              onChange={(e) => setTransferDate(e.target.value)}
              required
            />
          </div>

          <Input
            label="Transfer Notes (Optional)"
            placeholder="e.g. Monthly rent transfer, Credit card bill..."
            value={transferNotes}
            onChange={(e) => setTransferNotes(e.target.value)}
          />

          <div className="flex items-center justify-end gap-2 pt-2.5 border-t border-[var(--app-border-subtle)]">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setIsTransferModalOpen(false);
                setTransferAmount("");
                setTransferNotes("");
              }}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              size="sm"
              loading={transferSubmitting}
            >
              Execute Transfer
            </Button>
          </div>
        </form>
      </Modal>

      {/* POPUP MODAL: Confirm Card Deletion */}
      <Modal
        isOpen={Boolean(deleteConfirmState)}
        onClose={() => {
          if (!confirmDeleting) setDeleteConfirmState(null);
        }}
        title={
          deleteConfirmState ? (
            <div className="flex items-center gap-2">
              <BankLogo name={deleteConfirmState.account.name} size={20} />
              <span className="truncate">Delete {deleteConfirmState.account.name}?</span>
            </div>
          ) : (
            "Delete Card"
          )
        }
        size="sm"
      >
        {deleteConfirmState && (
          <div className="space-y-3">
            {deleteConfirmState.checkingLinks ? (
              <div className="flex items-center gap-2 p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] text-xs text-[var(--app-muted)]">
                <Loader2 size={14} className="animate-spin text-[var(--app-accent)] flex-shrink-0" />
                <span>Checking linked transfers and statements...</span>
              </div>
            ) : deleteConfirmState.linkedTransfersCount > 0 ||
              deleteConfirmState.linkedStatementsCount > 0 ? (
              <div className="flex items-start gap-2.5 p-3 rounded-xl border border-amber-500/30 bg-amber-500/10 text-[var(--app-fg)] text-xs leading-relaxed">
                <AlertTriangle size={16} className="text-amber-500 flex-shrink-0 mt-0.5" />
                <div className="space-y-1.5">
                  {deleteConfirmState.linkedTransfersCount > 0 && (
                    <p>
                      This card is referenced by{" "}
                      <span className="font-bold">
                        {deleteConfirmState.linkedTransfersCount} internal transfer{" "}
                        {deleteConfirmState.linkedTransfersCount === 1 ? "record" : "records"}
                      </span>
                      . Deleting it will clear those transfer entries while keeping balances on your
                      remaining cards intact.
                    </p>
                  )}
                  {deleteConfirmState.linkedStatementsCount > 0 && (
                    <p>
                      It also has{" "}
                      <span className="font-bold">
                        {deleteConfirmState.linkedStatementsCount} imported bank{" "}
                        {deleteConfirmState.linkedStatementsCount === 1 ? "statement" : "statements"}
                      </span>{" "}
                      whose parsed statement records will be removed.
                    </p>
                  )}
                  <p className="text-[11px] opacity-80">
                    Existing manual expenses and income entries will stay in your ledger as unlinked
                    transactions.
                  </p>
                </div>
              </div>
            ) : (
              <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] text-xs text-[var(--app-fg)] leading-relaxed space-y-1.5">
                <p>
                  Are you sure you want to delete{" "}
                  <span className="font-bold">{deleteConfirmState.account.name}</span>
                  {deleteConfirmState.account.last_four
                    ? ` (•••• ${deleteConfirmState.account.last_four})`
                    : ""}
                  ?
                </p>
                <p className="text-[11px] text-[var(--app-muted)]">
                  Existing manual expenses and income entries will remain in your ledger as unlinked
                  transactions.
                </p>
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-[var(--app-border-subtle)]">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={confirmDeleting}
                onClick={() => setDeleteConfirmState(null)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                variant="danger"
                size="sm"
                loading={confirmDeleting}
                disabled={confirmDeleting || deleteConfirmState.checkingLinks}
                onClick={handleConfirmDeleteAccount}
              >
                {deleteConfirmState.linkedTransfersCount > 0
                  ? "Delete & Clear Transfers"
                  : "Delete"}
              </Button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
