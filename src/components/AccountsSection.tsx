"use client";

import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { formatINRFlex as formatINR } from "@/utils/money";
import {
  Plus,
  Loader2,
  X,
  PieChart as PieChartIcon,
  ArrowRightLeft,
  AlertCircle,
  AlertTriangle,
  Landmark,
  RefreshCw,
  FileUp,
  FileSpreadsheet,
  Trash2,
  Download,
} from "lucide-react";
import { createClient } from "@/utils/supabase/client";
import { useToast } from "@/context/ToastContext";
import { useAuth } from "@/context/AuthContext";
import { getUserCacheKey, CACHE_KEYS } from "@/utils/cacheKeys";
import {
  DEFAULT_CASH_ID,
  isCashAccount,
  isDematAccount,
  isZerodhaAccount,
  getProtectedAccountReason,
} from "@/utils/accountGuards";
import AppleWalletCard from "@/components/AppleWalletCard";
import AccountAdjustModal from "@/components/AccountAdjustModal";
import InteractiveDonutChart, { DonutSegment } from "@/components/charts/InteractiveDonutChart";
import { DISTINCT_CHART_PALETTE, ensureDistinctSegmentColors } from "@/utils/chartColors";
import { saveToCache, getFromLocalCache, invalidateAllFinancialCache } from "@/utils/cacheClient";
import { downloadCsvFile } from "@/utils/csvExport";
import { exportAccountsPDF } from "@/utils/pdfExport";
import { Badge } from "@/components/ui/Badge";
import { PageHeader } from "@/components/ui/PageHeader";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { EmptyState } from "@/components/ui/EmptyState";
import { Skeleton } from "@/components/ui/Skeleton";

interface Account {
  id: string;
  name: string;
  type: string;
  balance: number;
  last_four?: string;
  classification?: "asset" | "liability";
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

export default function AccountsSection() {
  const { user } = useAuth();
  const { showToast } = useToast();

  const redisKey = getUserCacheKey(user?.id, CACHE_KEYS.ACCOUNTS);
  const redisTransfersKey = getUserCacheKey(user?.id, CACHE_KEYS.TRANSFERS);

  // Synchronous Tier 1 & 2 Local Cache load (0ms latency)
  const initialAccounts = React.useMemo(() => {
    return getFromLocalCache<Account[]>(redisKey) || [];
  }, [redisKey]);

  const initialHistory = React.useMemo(() => {
    return getFromLocalCache<AccountActivity[]>(redisTransfersKey) || [];
  }, [redisTransfersKey]);

  const [accounts, setAccounts] = useState<Account[]>(initialAccounts);
  const [loading, setLoading] = useState<boolean>(initialAccounts.length === 0);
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

  // Cash in hand editing state
  const [isEditingCash, setIsEditingCash] = useState(false);
  const [cashBalanceInput, setCashBalanceInput] = useState("");
  const [savingCash, setSavingCash] = useState(false);
  const [syncingZerodha, setSyncingZerodha] = useState(false);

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

  // Internal Transfer State
  const [isTransferModalOpen, setIsTransferModalOpen] = useState(false);
  const [transferFromId, setTransferFromId] = useState("");
  const [transferToId, setTransferToId] = useState("");
  const [transferAmount, setTransferAmount] = useState("");
  const [transferDate, setTransferDate] = useState(() => new Date().toISOString().split("T")[0]);
  const [transferNotes, setTransferNotes] = useState("");
  const [transferSubmitting, setTransferSubmitting] = useState(false);

  // Edit Account Modal state (PATCH /api/v1/accounts/[id])
  const [editingAccount, setEditingAccount] = useState<Account | null>(null);
  const [editName, setEditName] = useState("");
  const [editType, setEditType] = useState("Savings Account");
  const [editClassification, setEditClassification] = useState<"asset" | "liability">("asset");
  const [editBalance, setEditBalance] = useState("");
  const [editLastFour, setEditLastFour] = useState("");
  const [editSubmitting, setEditSubmitting] = useState(false);

  // Bank Statements drawer/modal state
  interface BankStatementRow {
    id: string;
    file_name: string;
    bank_name: string;
    statement_source: string;
    period_start: string;
    period_end: string;
    opening_balance: number;
    closing_balance: number;
    transaction_count: number;
    reconciliation_status: string;
    account?: { name: string; type: string; last_four?: string | null } | null;
  }
  const [statementsModalOpen, setStatementsModalOpen] = useState(false);
  const [statements, setStatements] = useState<BankStatementRow[]>([]);
  const [statementsLoading, setStatementsLoading] = useState(false);
  const [uploadingStmt, setUploadingStmt] = useState(false);
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploadAccountId, setUploadAccountId] = useState("");
  const [uploadPassword, setUploadPassword] = useState("");
  const [purgeOnStmtDelete, setPurgeOnStmtDelete] = useState(false);
  const [deletingStmtId, setDeletingStmtId] = useState<string | null>(null);
  const [deletingTransferId, setDeletingTransferId] = useState<string | null>(null);

  // Removed redundant per-render Intl.NumberFormat closure (shared via @/utils/money)

  const fetchAccounts = useCallback(async (skipCache: boolean = false) => {
    if (!user) return;
    if (inFlightRef.current) {
      pendingRefetchRef.current = true;
      return;
    }
    inFlightRef.current = true;
    setErrorMsg(null);

    // 1. Instant Synchronous Check from Tier 1 & 2 Local Cache
    if (!skipCache) {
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

    try {
      const supabase = createClient();

      // Parallel burst: Fetch accounts and internal transfers (Account Section data only)
      const [accountsRes, transfersRes] = await Promise.all([
        supabase
          .from("accounts")
          .select("id, name, type, balance, last_four, classification, created_at")
          .eq("user_id", user.id)
          .order("created_at", { ascending: true }),
        supabase
          .from("transfers")
          .select("id, from_account_id, to_account_id, amount, transfer_date, notes, created_at")
          .eq("user_id", user.id)
          .order("transfer_date", { ascending: false })
          .limit(100),
      ]);

      if (accountsRes.error) {
        setErrorMsg("Failed to load accounts.");
        return;
      }

      const fetchedAccounts: Account[] = (accountsRes.data || []).map((acc) => ({
        id: acc.id,
        name: acc.name,
        type: acc.type,
        balance: Number(acc.balance) || 0,
        last_four: acc.last_four,
        classification:
          acc.classification ||
          (acc.type?.toLowerCase().includes("credit") ||
          acc.name?.toLowerCase().includes("credit") ||
          acc.type?.toLowerCase().includes("loan")
            ? "liability"
            : "asset"),
        created_at: acc.created_at,
      }));

      // Auto-provision permanent Cash in Hand account if missing
      const hasCash = fetchedAccounts.some(isCashAccount);
      if (!hasCash) {
        const { data: newCash, error: cashErr } = await supabase
          .from("accounts")
          .insert([
            {
              id: DEFAULT_CASH_ID,
              user_id: user.id,
              name: "Cash in Hand",
              type: "Liquid Cash",
              classification: "asset",
              balance: 0,
            },
          ])
          .select()
          .single();

        if (!cashErr && newCash) {
          fetchedAccounts.unshift({
            id: newCash.id,
            name: newCash.name,
            type: newCash.type,
            balance: Number(newCash.balance) || 0,
            classification: "asset",
            created_at: newCash.created_at,
          });
        }
      }

      setAccounts(fetchedAccounts);
      saveToCache(redisKey, fetchedAccounts);

      // Build Account Transfers History (Account Section data only)
      const accountMap = new Map<string, string>();
      fetchedAccounts.forEach((a) => accountMap.set(a.id, a.name));

      const unifiedActivity: AccountActivity[] = [];

      // Transfers
      if (transfersRes.data) {
        transfersRes.data.forEach((t) => {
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
      }

      // Chronological sort: newest first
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
    } catch (err) {
      console.warn("Accounts fetch warning:", err);
      setErrorMsg("Failed to synchronize accounts.");
    } finally {
      setLoading(false);
      inFlightRef.current = false;
      if (pendingRefetchRef.current) {
        pendingRefetchRef.current = false;
        fetchAccounts(true);
      }
    }
  }, [user, redisKey, redisTransfersKey]);

  useEffect(() => {
    fetchAccounts();

    if (!user) return;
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
    if (!user) return;

    if (!name.trim()) {
      showToast("Account Name Required", "Please enter a descriptive name for your bank or account.", "warning");
      return;
    }

    const parsedInitialBalance = parseFloat(balance);
    if (!balance || isNaN(parsedInitialBalance)) {
      showToast("Initial Balance Required", "Please enter a valid starting balance.", "warning");
      return;
    }

    setSubmitting(true);
    setErrorMsg(null);

    const supabase = createClient();
    const { error } = await supabase.from("accounts").insert([
      {
        user_id: user.id,
        name: name.trim(),
        type,
        classification,
        balance: parsedInitialBalance || 0,
        last_four: lastFour.trim() || null,
      },
    ]);

    if (error) {
      setErrorMsg("Failed to add account. Please try again.");
      showToast("Account Link Failed", error.message || "Please check your inputs.", "error");
    } else {
      const addedName = name.trim();
      setName("");
      setBalance("");
      setLastFour("");
      setClassification("asset");
      setIsModalOpen(false);
      showToast("Account Linked", `"${addedName}" has been successfully added to your portfolio.`, "success");

      if (user?.id) {
        await invalidateAllFinancialCache(user.id);
      }
      await fetchAccounts(true);
    }
    setSubmitting(false);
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

  const handleOpenEditAccount = (acc: {
    id: string;
    name: string;
    type: string;
    balance: number;
    last_four?: string;
    classification?: "asset" | "liability";
  }) => {
    const full = accounts.find((a) => a.id === acc.id);
    const target: Account = full || {
      id: acc.id,
      name: acc.name,
      type: acc.type,
      balance: acc.balance,
      last_four: acc.last_four,
      classification: acc.classification || "asset",
    };
    setEditingAccount(target);
    setEditName(target.name);
    setEditType(target.type);
    setEditClassification(target.classification === "liability" ? "liability" : "asset");
    setEditBalance(String(target.balance));
    setEditLastFour(target.last_four || "");
  };

  const handleSaveEditAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || !editingAccount) return;
    const balNum = parseFloat(editBalance);
    if (!editName.trim() || !Number.isFinite(balNum)) {
      showToast("Invalid Inputs", "Please provide a valid account name and balance.", "warning");
      return;
    }

    setEditSubmitting(true);
    try {
      const headers = await getAuthHeaders();
      const res = await fetch(`/api/v1/accounts/${encodeURIComponent(editingAccount.id)}`, {
        method: "PATCH",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          name: editName.trim(),
          type: editType.trim(),
          classification: editClassification,
          balance: balNum,
          last_four: editLastFour.trim() ? editLastFour.trim().slice(-4) : null,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) {
        showToast("Update Failed", json?.error?.message || "Could not update account.", "error");
        return;
      }

      setEditingAccount(null);
      showToast("Account Updated", `"${editName.trim()}" changes saved.`, "success");
      await invalidateAllFinancialCache(user.id);
      await fetchAccounts(true);
    } finally {
      setEditSubmitting(false);
    }
  };

  const fetchStatementsList = useCallback(async () => {
    if (!user) return;
    setStatementsLoading(true);
    try {
      const res = await fetch("/api/v1/statements?limit=40");
      const json = await res.json().catch(() => ({}));
      if (res.ok && json.success) {
        setStatements(json.data?.statements || []);
      }
    } finally {
      setStatementsLoading(false);
    }
  }, [user]);

  const handleUploadStatement = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || !uploadFile) {
      showToast("Select File", "Choose a bank statement PDF, CSV, or Excel file first.", "warning");
      return;
    }
    setUploadingStmt(true);
    try {
      const formData = new FormData();
      formData.append("file", uploadFile);
      if (uploadAccountId) formData.append("account_id", uploadAccountId);
      if (uploadPassword.trim()) formData.append("password", uploadPassword.trim());

      const res = await fetch("/api/v1/statements/upload", {
        method: "POST",
        body: formData,
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) {
        showToast(
          "Upload Issue",
          json?.error?.message || json?.message || "Could not ingest statement.",
          "error"
        );
        return;
      }

      showToast("Statement Ingested", `${uploadFile.name} processed cleanly.`, "success");
      setUploadFile(null);
      setUploadPassword("");
      await invalidateAllFinancialCache(user.id);
      await Promise.all([fetchStatementsList(), fetchAccounts(true)]);
    } finally {
      setUploadingStmt(false);
    }
  };

  const handleDeleteStatement = async (stmt: BankStatementRow) => {
    setDeletingStmtId(stmt.id);
    try {
      const res = await fetch(
        `/api/v1/statements?id=${encodeURIComponent(stmt.id)}&purge_transactions=${purgeOnStmtDelete ? "true" : "false"}`,
        { method: "DELETE" }
      );
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) {
        showToast("Delete Failed", json?.error?.message || "Could not remove statement.", "error");
        return;
      }
      setStatements((prev) => prev.filter((s) => s.id !== stmt.id));
      showToast(
        "Statement Removed",
        purgeOnStmtDelete
          ? `${stmt.file_name} and linked ledger transactions reverted.`
          : `${stmt.file_name} removed from history.`,
        "info"
      );
      if (purgeOnStmtDelete && user?.id) {
        await invalidateAllFinancialCache(user.id);
        await fetchAccounts(true);
      }
    } finally {
      setDeletingStmtId(null);
    }
  };

  const handleReverseTransfer = async (trId: string) => {
    if (!user) return;
    setDeletingTransferId(trId);
    try {
      const headers = await getAuthHeaders();
      const res = await fetch(`/api/v1/transfers?id=${encodeURIComponent(trId)}`, {
        method: "DELETE",
        headers,
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) {
        showToast("Reversal Failed", json?.error?.message || "Could not reverse transfer.", "error");
        return;
      }
      showToast("Transfer Reversed", "Account balances have been atomically restored.", "info");
      await invalidateAllFinancialCache(user.id);
      await fetchAccounts(true);
    } finally {
      setDeletingTransferId(null);
    }
  };

  const handleExportAccountsCsv = () => {
    downloadCsvFile(
      `arthax_accounts_${new Date().toISOString().slice(0, 10)}.csv`,
      ["Account Name", "Type", "Classification", "Last 4", "Balance (INR)"],
      accounts.map((a) => [a.name, a.type, a.classification || "asset", a.last_four || "", a.balance])
    );
  };

  const getAuthHeaders = async (): Promise<Record<string, string>> => {
    const supabase = createClient();
    const {
      data: { session },
    } = await supabase.auth.getSession();
    const headers: Record<string, string> = {};
    if (session?.access_token) {
      headers["Authorization"] = `Bearer ${session.access_token}`;
    }
    return headers;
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

  const handleAdjustSuccess = async () => {
    await invalidateAllFinancialCache(user?.id);
    await fetchAccounts(true);
  };

  const handleOpenEditCash = (cashAcc: Account) => {
    handleOpenAdjust(cashAcc, "adjust");
  };

  const handleSaveCashBalance = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) return;
    const parsed = parseFloat(cashBalanceInput);
    if (isNaN(parsed) || parsed < 0) {
      showToast("Invalid Amount", "Please enter a valid positive number for cash in hand.", "warning");
      return;
    }

    const targetCash = accounts.find((a) => isCashAccount(a));
    if (!targetCash) {
      showToast("Account Not Found", "Cash in Hand account could not be found.", "error");
      return;
    }

    setSavingCash(true);
    const supabase = createClient();
    const { error } = await supabase
      .from("accounts")
      .update({ balance: parsed })
      .eq("id", targetCash.id)
      .eq("user_id", user.id);

    if (error) {
      showToast("Cash Update Failed", error.message || "Could not update cash balance.", "error");
    } else {
      showToast("Cash Balance Updated", `Cash in Hand updated to ${formatINR(parsed)}.`, "success");
      setIsEditingCash(false);
      if (user?.id) {
        await invalidateAllFinancialCache(user.id);
      }
      await fetchAccounts(true);
    }
    setSavingCash(false);
  };

  const handleSyncZerodha = async () => {
    setSyncingZerodha(true);
    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (session?.access_token) {
        headers["Authorization"] = `Bearer ${session.access_token}`;
      }

      const res = await fetch("/api/v1/integrations/zerodha/sync", {
        method: "POST",
        headers,
      });

      const json = await res.json();
      if (!res.ok || !json.success) {
        const errorMsg =
          json.error?.message ||
          (typeof json.error === "string" ? json.error : null) ||
          "Sync failed";
        throw new Error(errorMsg);
      }

      const d = json.data;
      showToast(
        "Zerodha Wallet & Portfolio Synced!",
        `Trading cash margin: ${formatINR(d.walletBalance ?? 0)}. Synced ${d.stocksSynced ?? 0} Stocks, ${d.fnoSynced ?? 0} F&O Positions.`,
        "success"
      );
      if (user?.id) {
        await invalidateAllFinancialCache(user.id);
      }
      await fetchAccounts(true);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Failed to sync Zerodha wallet";
      showToast("Sync Error", msg, "error");
    } finally {
      setSyncingZerodha(false);
    }
  };

  const totalAssets = accounts
    .filter((a) => a.classification !== "liability")
    .reduce((acc, curr) => acc + (Number(curr.balance) || 0), 0);

  const totalLiabilities = accounts
    .filter((a) => a.classification === "liability")
    .reduce((acc, curr) => acc + Math.abs(Number(curr.balance) || 0), 0);

  const netWorth = totalAssets - totalLiabilities;
  const totalBalance = totalAssets;

  // Formatted Net Worth (omitting trailing .00 for whole numbers to ensure clean elegance & prevent truncation)
  const formattedNetWorth = useMemo(() => {
    const formatted = formatINR(netWorth);
    return formatted.endsWith(".00") ? formatted.slice(0, -3) : formatted;
  }, [netWorth]);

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

  const typeMap = accounts.reduce((acc, curr) => {
    acc[curr.type] = (acc[curr.type] || 0) + curr.balance;
    return acc;
  }, {} as Record<string, number>);

  const donutSegments: DonutSegment[] = ensureDistinctSegmentColors(
    Object.entries(typeMap).map(([catType, catBalance], index) => ({
      label: catType,
      value: catBalance,
      color: DISTINCT_CHART_PALETTE[index % DISTINCT_CHART_PALETTE.length],
    }))
  );

  return (
    <div
      className="flex-1 h-full p-4 sm:p-6 md:p-8 overflow-y-auto transition-colors select-none"
      style={{ backgroundColor: "var(--app-bg)", color: "var(--app-fg)" }}
    >
      {/* Universal Page Header */}
      <PageHeader
        title="Accounts & Holdings"
        description="Bank accounts, credit cards, brokerage balances, and physical cash reserves."
        actions={
          <>
            <Button
              variant="outline"
              size="sm"
              icon={<RefreshCw size={13} className={syncingZerodha ? "animate-spin" : ""} />}
              disabled={syncingZerodha}
              onClick={handleSyncZerodha}
              title="Sync Zerodha wallet margin and holdings"
            >
              {syncingZerodha ? "Syncing Zerodha..." : "Sync Zerodha"}
            </Button>

            <Button
              variant="outline"
              size="sm"
              icon={<FileUp size={13} />}
              onClick={() => {
                setStatementsModalOpen(true);
                void fetchStatementsList();
              }}
            >
              Statements
            </Button>

            <Button
              variant="ghost"
              size="sm"
              icon={<Download size={13} />}
              onClick={handleExportAccountsCsv}
              title="Export Accounts CSV"
            >
              CSV
            </Button>

            <Button
              variant="ghost"
              size="sm"
              icon={<FileSpreadsheet size={13} />}
              onClick={() => void exportAccountsPDF(accounts)}
              title="Export Accounts PDF"
            >
              PDF
            </Button>

            <Button
              variant="secondary"
              size="sm"
              icon={<ArrowRightLeft size={14} className="text-sky-400" />}
              onClick={() => {
                if (accounts.length < 2) {
                  showToast("Need 2 Accounts", "Please create at least 2 accounts to transfer funds.", "info");
                  return;
                }
                setTransferFromId(accounts[0]?.id || "");
                setTransferToId(accounts[1]?.id || "");
                setIsTransferModalOpen(true);
              }}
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

      {errorMsg && (
        <div className="mb-6 p-4 rounded-xl text-xs border border-rose-500/30 bg-rose-500/10 text-rose-400 flex items-center gap-2">
          <AlertCircle size={15} />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* COMBINED HERO CARD: Total Portfolio Value + Asset Allocation Chart */}
      <div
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

      {/* HOLDINGS & ACCOUNTS GRID VIEW */}
      <div className="space-y-4 animate-in fade-in duration-200">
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
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 sm:gap-6">
              {accounts.map((acc) => (
                <AppleWalletCard
                  key={acc.id}
                  account={acc}
                  isCash={isCashAccount(acc)}
                  isDemat={isDematAccount(acc)}
                  isZerodha={isZerodhaAccount(acc)}
                  onEditCash={handleOpenEditCash}
                  onEdit={handleOpenEditAccount}
                  onAdjust={handleOpenAdjust}
                  onSyncZerodha={handleSyncZerodha}
                  isSyncing={syncingZerodha}
                  onDelete={handleRequestDeleteAccount}
                  isDeleting={confirmDeleting && deleteConfirmState?.account.id === acc.id}
                  formatCurrency={formatINR}
                />
              ))}
            </div>
          )}

          {/* RECENT INTERNAL TRANSFERS HISTORY */}
          {activityHistory.length > 0 && (
            <div
              className="rounded-2xl p-5 border border-[var(--app-border)] mt-6"
              style={{ backgroundColor: "var(--app-card)" }}
            >
              <div className="flex items-center justify-between mb-3">
                <div>
                  <h3 className="text-sm font-bold text-[var(--app-fg)]">Recent Internal Transfers</h3>
                  <p className="text-xs text-[var(--app-muted)]">
                    Account-to-account movements (atomic dual-balance updates)
                  </p>
                </div>
              </div>
              <div className="divide-y divide-[var(--app-border-subtle)]">
                {activityHistory.slice(0, 10).map((tr) => (
                  <div key={tr.id} className="py-2.5 flex items-center justify-between gap-3 text-xs">
                    <div className="min-w-0">
                      <div className="font-semibold text-[var(--app-fg)] truncate">{tr.title}</div>
                      <div className="text-[11px] text-[var(--app-muted)] font-mono">
                        {tr.date}
                        {tr.notes ? ` · ${tr.notes}` : ""}
                      </div>
                    </div>
                    <div className="flex items-center gap-2.5 shrink-0">
                      <span className="font-mono font-bold text-sky-400 tabular-nums">
                        {formatINR(tr.amount)}
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleReverseTransfer(tr.id)}
                        disabled={deletingTransferId === tr.id}
                        title="Reverse transfer and restore balances"
                        className="w-7 h-7 rounded-lg border border-[var(--app-border-subtle)] flex items-center justify-center text-[var(--app-muted)] hover:text-rose-400 hover:bg-rose-500/10 cursor-pointer"
                      >
                        {deletingTransferId === tr.id ? (
                          <Loader2 size={12} className="animate-spin" />
                        ) : (
                          <Trash2 size={12} />
                        )}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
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
              leftIcon={<Landmark size={13} />}
            />

            <Select
              label="Account Type"
              value={type}
              onChange={(e) => setType(e.target.value)}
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

      {/* POPUP MODAL: Edit Cash in Hand Balance */}
      <Modal
        isOpen={isEditingCash}
        onClose={() => setIsEditingCash(false)}
        title="Update Cash in Hand"
        size="sm"
      >
        <form onSubmit={handleSaveCashBalance} className="space-y-2.5">
          <Input
            label="Cash Balance (₹ INR) *"
            type="number"
            step="0.01"
            min="0"
            placeholder="0.00"
            value={cashBalanceInput}
            onChange={(e) => setCashBalanceInput(e.target.value)}
            required
            autoFocus
            leftIcon={<span className="font-mono text-xs font-bold">₹</span>}
          />

          <div className="flex items-center justify-end gap-2 pt-2.5 border-t border-[var(--app-border-subtle)]">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setIsEditingCash(false)}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              size="sm"
              loading={savingCash}
            >
              Save Cash
            </Button>
          </div>
        </form>
      </Modal>

      {/* POPUP MODAL: Account-to-Account Internal Transfer */}
      <Modal
        isOpen={isTransferModalOpen}
        onClose={() => setIsTransferModalOpen(false)}
        title="Internal Account Transfer"
        size="md"
      >
        <form onSubmit={handleExecuteTransfer} className="space-y-2.5">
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

          <div className="flex items-center justify-end gap-2 pt-2.5 border-t border-[var(--app-border-subtle)]">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setIsTransferModalOpen(false)}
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
        title={deleteConfirmState ? `Delete ${deleteConfirmState.account.name}?` : "Delete Card"}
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

      {/* POPUP MODAL: Edit Account Details (PATCH /api/v1/accounts/[id]) */}
      <Modal
        isOpen={Boolean(editingAccount)}
        onClose={() => !editSubmitting && setEditingAccount(null)}
        title={editingAccount ? `Edit ${editingAccount.name}` : "Edit Account"}
        size="md"
      >
        <form onSubmit={handleSaveEditAccount} className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <Input
              label="Account Name *"
              value={editName}
              onChange={(e) => setEditName(e.target.value)}
              required
            />
            <Input
              label="Account Type *"
              value={editType}
              onChange={(e) => setEditType(e.target.value)}
              required
            />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <Select
              label="Classification"
              value={editClassification}
              onChange={(e) => setEditClassification(e.target.value as "asset" | "liability")}
              options={[
                { value: "asset", label: "Asset" },
                { value: "liability", label: "Liability" },
              ]}
            />
            <Input
              label="Current Balance (INR)"
              type="number"
              step="0.01"
              value={editBalance}
              onChange={(e) => setEditBalance(e.target.value)}
              required
            />
            <Input
              label="Last 4 Digits"
              maxLength={4}
              placeholder="e.g. 4242"
              value={editLastFour}
              onChange={(e) => setEditLastFour(e.target.value.replace(/\D/g, "").slice(0, 4))}
            />
          </div>
          <div className="flex justify-end gap-2 pt-2 border-t border-[var(--app-border-subtle)]">
            <Button type="button" variant="ghost" size="sm" onClick={() => setEditingAccount(null)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" size="sm" loading={editSubmitting}>
              Save Changes
            </Button>
          </div>
        </form>
      </Modal>

      {/* POPUP MODAL: Statements Upload & History */}
      <Modal
        isOpen={statementsModalOpen}
        onClose={() => setStatementsModalOpen(false)}
        title="Bank Statements & Ingestion History"
        description="Upload PDF/CSV/Excel bank statements for deterministic parsing & reconciliation, or clean up past imports."
        size="xl"
      >
        <div className="space-y-4">
          <form
            onSubmit={handleUploadStatement}
            className="p-3.5 rounded-2xl border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] space-y-2.5"
          >
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <div>
                <label className="block text-[11px] font-semibold text-[var(--app-muted)] mb-1">
                  Statement File (PDF/CSV/XLS)
                </label>
                <input
                  type="file"
                  accept=".pdf,.csv,.xlsx,.xls"
                  onChange={(e) => setUploadFile(e.target.files?.[0] || null)}
                  className="w-full text-xs text-[var(--app-fg)] file:mr-2 file:py-1.5 file:px-3 file:rounded-lg file:border-0 file:text-xs file:font-semibold file:bg-[var(--app-accent)] file:text-white cursor-pointer"
                />
              </div>
              <Select
                label="Target Account (Optional)"
                value={uploadAccountId}
                onChange={(e) => setUploadAccountId(e.target.value)}
              >
                <option value="">Auto-detect / Create</option>
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </Select>
              <Input
                label="PDF Password (If Encrypted)"
                type="password"
                placeholder="Optional statement password"
                value={uploadPassword}
                onChange={(e) => setUploadPassword(e.target.value)}
              />
            </div>
            <div className="flex justify-end">
              <Button type="submit" size="sm" variant="primary" loading={uploadingStmt} icon={<FileUp size={13} />}>
                Upload &amp; Reconcile
              </Button>
            </div>
          </form>

          <label className="flex items-center gap-2 text-xs text-[var(--app-muted)] cursor-pointer">
            <input
              type="checkbox"
              checked={purgeOnStmtDelete}
              onChange={(e) => setPurgeOnStmtDelete(e.target.checked)}
              className="rounded accent-rose-500 cursor-pointer"
            />
            <span>When deleting a statement, also atomically revert its imported ledger transactions</span>
          </label>

          <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
            {statementsLoading ? (
              <div className="py-6 flex items-center justify-center gap-2 text-xs text-[var(--app-muted)]">
                <Loader2 size={15} className="animate-spin" />
                <span>Loading statement history...</span>
              </div>
            ) : statements.length === 0 ? (
              <div className="py-6 text-center text-xs text-[var(--app-muted)]">
                No bank statements imported yet.
              </div>
            ) : (
              statements.map((stmt) => (
                <div
                  key={stmt.id}
                  className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-card)] flex items-center justify-between gap-3"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-xs font-bold text-[var(--app-fg)] truncate">{stmt.file_name}</span>
                      <Badge
                        variant={
                          stmt.reconciliation_status === "RECONCILED"
                            ? "success"
                            : stmt.reconciliation_status === "DISCREPANCY" || stmt.reconciliation_status === "FAILED"
                            ? "danger"
                            : "warning"
                        }
                        size="xs"
                      >
                        {stmt.reconciliation_status}
                      </Badge>
                    </div>
                    <div className="text-[11px] text-[var(--app-muted)] font-mono mt-0.5">
                      {stmt.bank_name} · {stmt.period_start} → {stmt.period_end} · {stmt.transaction_count} txns · Closing {formatINR(stmt.closing_balance)}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleDeleteStatement(stmt)}
                    disabled={deletingStmtId === stmt.id}
                    className="w-7 h-7 rounded-lg border border-[var(--app-border-subtle)] flex items-center justify-center hover:bg-rose-500/10 hover:text-rose-400 cursor-pointer shrink-0"
                    title="Delete statement"
                  >
                    {deletingStmtId === stmt.id ? (
                      <Loader2 size={13} className="animate-spin" />
                    ) : (
                      <Trash2 size={13} />
                    )}
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      </Modal>
    </div>
  );
}
