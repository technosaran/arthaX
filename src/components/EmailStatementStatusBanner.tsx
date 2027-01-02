"use client";

import React, { useState, useEffect, useCallback, useRef, useMemo } from "react";
import dynamic from "next/dynamic";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Mail,
  Lock,
  KeyRound,
  AlertTriangle,
  CheckCircle2,
  RefreshCw,
  FileText,
  ShieldCheck,
  X,
  Clock,
} from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";

const StatementPasswordModal = dynamic(() =>
  import("@/components/StatementPasswordModal").then((mod) => mod.StatementPasswordModal)
);
import { getFreshAccessToken } from "@/utils/supabase/client";
import { useAuth } from "@/context/AuthContext";
import { useToast } from "@/context/ToastContext";
import { invalidateAllFinancialCache } from "@/utils/cacheClient";
import { getBankPasswordFormatDescription } from "@/utils/bankPasswords";

export interface PendingEmailAttachmentItem {
  id: string;
  filename: string;
  bank_name: string | null;
  status: string;
  error_code: string | null;
  error_message: string | null;
  is_cas?: boolean;
  updated_at?: string;
}

export interface QuarantinedInvestmentItem {
  id: string;
  source_type: string;
  file_name: string;
  pan_masked: string | null;
  import_status: string;
  reconciliation_status: string;
  conflict_details?: unknown;
  holdings_count?: number;
  transactions_count?: number;
  warnings?: string[];
  created_at?: string;
}

interface AutomationEmailState {
  gmailConnected: boolean;
  gmailEmail: string | null;
  gmailSyncStatus: string;
  lastSyncAt: string | null;
  passwordRequiredJobs: PendingEmailAttachmentItem[];
  otherPendingJobs: PendingEmailAttachmentItem[];
  quarantinedInvestments: QuarantinedInvestmentItem[];
  passwordHints: Record<string, string>;
}

const INITIAL_STATE: AutomationEmailState = {
  gmailConnected: false,
  gmailEmail: null,
  gmailSyncStatus: "DISCONNECTED",
  lastSyncAt: null,
  passwordRequiredJobs: [],
  otherPendingJobs: [],
  quarantinedInvestments: [],
  passwordHints: {},
};

function isPasswordErrorCode(item: PendingEmailAttachmentItem): boolean {
  const code = String(item.error_code || "").toUpperCase();
  const status = String(item.status || "").toUpperCase();
  const msg = String(item.error_message || "").toLowerCase();
  return (
    code === "PASSWORD_REQUIRED" ||
    code === "PASSWORD_INCORRECT" ||
    status === "PASSWORD_REQUIRED" ||
    msg.includes("password")
  );
}

function getSourceKey(item: PendingEmailAttachmentItem): string {
  const raw = String(item.bank_name || "").trim();
  if (raw) return raw;
  const fn = String(item.filename || "").toUpperCase();
  if (fn.includes("NSDL")) return "NSDL e-CAS";
  if (fn.includes("CDSL")) return "CDSL e-CAS";
  if (fn.includes("CAMS")) return "CAMS CAS";
  if (fn.includes("KFIN")) return "KFintech CAS";
  return item.is_cas ? "CAS Statement" : "BANK";
}

const SNOOZE_DURATION_MS = 7 * 24 * 60 * 60 * 1000;

export type BannerCategory = "password" | "quarantined" | "pending_error" | "expired";

export function getBannerSnoozeKey(
  userId: string | undefined,
  scope: "investments" | "accounts",
  category: BannerCategory
): string {
  return `arthax_banner_snooze_${userId || "anon"}_${scope}_${category}`;
}

export function isBannerSnoozed(
  userId: string | undefined,
  scope: "investments" | "accounts",
  category: BannerCategory,
  nowMs: number = Date.now()
): boolean {
  if (typeof window === "undefined") return false;
  try {
    const raw = window.localStorage.getItem(getBannerSnoozeKey(userId, scope, category));
    if (!raw) return false;
    const until = Number(raw);
    if (!Number.isFinite(until) || until <= nowMs) {
      window.localStorage.removeItem(getBannerSnoozeKey(userId, scope, category));
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function persistBannerSnooze(
  userId: string | undefined,
  scope: "investments" | "accounts",
  category: BannerCategory,
  nowMs: number = Date.now()
): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      getBannerSnoozeKey(userId, scope, category),
      String(nowMs + SNOOZE_DURATION_MS)
    );
  } catch {
    // Ignore storage quota / private mode restrictions
  }
}

/**
 * Translates raw parser/backend error codes and messages into a single calm, plain-language sentence.
 */
export function formatPlainLanguageBannerReason(item: PendingEmailAttachmentItem): string {
  const code = String(item.error_code || "").toLowerCase();
  const msg = String(item.error_message || "").toLowerCase();
  const combined = `${code} ${msg}`;

  if (/discrepancy|mismatch|reconcil|balance|total|validation/.test(combined)) {
    return "Statement totals did not match the PDF summary, so nothing was imported yet.";
  }
  if (/timeout|timed out|unavailable|502|503|504|network|econn/.test(combined)) {
    return "The statement engine timed out while reading this file. Try again shortly.";
  }
  if (/ocr|parse|format|unsupported|corrupt|empty|unreadable/.test(combined)) {
    return "We could not read transactions from this PDF format automatically.";
  }
  return "We could not import this statement automatically.";
}

export interface UseEmailStatementSyncOptions {
  scope: "investments" | "accounts";
  onSynced?: () => void | Promise<void>;
  autoSyncIfStale?: boolean;
}

export function useEmailStatementSync({ scope, onSynced, autoSyncIfStale = false }: UseEmailStatementSyncOptions) {
  const { user } = useAuth();
  const { showToast } = useToast();
  const userId = user?.id;

  const [syncing, setSyncing] = useState(false);
  const [approvingId, setApprovingId] = useState<string | null>(null);
  const [dismissingId, setDismissingId] = useState<string | null>(null);
  const [rawShowConnectPrompt, setShowConnectPrompt] = useState(false);
  const [decryptingModal, setDecryptingModal] = useState(false);
  const [passwordModalState, setPasswordModalState] = useState<{
    isOpen: boolean;
    banks: string[];
    hints: Record<string, string>;
    detectedFiles: Record<string, string[]>;
    noticeMessage?: string;
  }>({
    isOpen: false,
    banks: [],
    hints: {},
    detectedFiles: {},
  });

  const queryClient = useQueryClient();
  const isMountedRef = useRef(true);
  const forceRefreshNextRef = useRef(false);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const getAuthHeaders = useCallback(async (withJson = false): Promise<Record<string, string>> => {
    const token = await getFreshAccessToken();
    const headers: Record<string, string> = {};
    if (withJson) headers["Content-Type"] = "application/json";
    if (token) headers["Authorization"] = `Bearer ${token}`;
    return headers;
  }, []);

  // Deduplicated via TanStack Query across all mounted tabs (Accounts, Stocks, MF, Bonds, Gold/Silver)
  interface AutomationQueryPayload {
    gmail?: { connected?: boolean; email?: string | null; syncStatus?: string; lastSyncAt?: string | null };
    pendingAttachments?: {
      items?: PendingEmailAttachmentItem[];
      quarantinedInvestments?: QuarantinedInvestmentItem[];
      passwordHints?: Record<string, string>;
    };
  }
  const {
    data: automationData,
    isLoading: loadingStatus,
    refetch: refetchAutomationStatus,
  } = useQuery<AutomationQueryPayload | null>({
    queryKey: ["automation_status", userId],
    queryFn: async () => {
      const forceRefresh = forceRefreshNextRef.current;
      forceRefreshNextRef.current = false;
      const headers = await getAuthHeaders(false);
      const url = forceRefresh ? "/api/v1/automation/status?refresh=true" : "/api/v1/automation/status";
      const res = await fetch(url, { headers, cache: "no-store" });
      if (!res.ok) return null;
      const json = (await res.json().catch(() => null)) as {
        data?: { automation?: AutomationQueryPayload };
        automation?: AutomationQueryPayload;
      } | null;
      return json?.data?.automation || json?.automation || null;
    },
    enabled: Boolean(userId),
    staleTime: 30_000,
    gcTime: 5 * 60_000,
    refetchOnWindowFocus: false,
  });

  const pendingPasswordCount = Array.isArray(automationData?.pendingAttachments?.items)
    ? automationData.pendingAttachments.items.filter(isPasswordErrorCode).length
    : 0;

  const { data: savedPasswordBanksData } = useQuery<string[]>({
    queryKey: ["saved_bank_passwords_list", userId],
    queryFn: async () => {
      const headers = await getAuthHeaders(false);
      const res = await fetch("/api/v1/user/bank-passwords", { headers, cache: "no-store" });
      if (!res.ok) return [];
      const json = (await res.json().catch(() => null)) as {
        data?: { bankPasswords?: Array<{ bank?: string }> };
      } | null;
      const list = json?.data?.bankPasswords || [];
      return list.map((b) => String(b.bank || "").trim()).filter(Boolean);
    },
    enabled: Boolean(userId) && pendingPasswordCount > 0,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  const savedPasswordBanks = useMemo(() => savedPasswordBanksData || [], [savedPasswordBanksData]);

  const [dismissedJobIds, setDismissedJobIds] = useState<string[]>([]);

  const state: AutomationEmailState = useMemo(() => {
    if (!automationData) return INITIAL_STATE;

    const allItems: PendingEmailAttachmentItem[] = Array.isArray(automationData.pendingAttachments?.items)
      ? automationData.pendingAttachments.items
      : [];
    const scopedItems = allItems.filter((item) =>
      scope === "investments" ? Boolean(item.is_cas) : !item.is_cas
    );

    const passwordRequiredJobs = scopedItems.filter(isPasswordErrorCode);
    const otherPendingJobs = scopedItems.filter(
      (item) => !isPasswordErrorCode(item) && (!item.id || !dismissedJobIds.includes(item.id))
    );
    const quarantinedInvestments: QuarantinedInvestmentItem[] =
      scope === "investments" && Array.isArray(automationData.pendingAttachments?.quarantinedInvestments)
        ? automationData.pendingAttachments.quarantinedInvestments
        : [];

    const hintsMap: Record<string, string> =
      automationData.pendingAttachments?.passwordHints &&
      typeof automationData.pendingAttachments.passwordHints === "object"
        ? automationData.pendingAttachments.passwordHints
        : {};

    return {
      gmailConnected: Boolean(automationData.gmail?.connected),
      gmailEmail: automationData.gmail?.email || null,
      gmailSyncStatus: String(automationData.gmail?.syncStatus || "DISCONNECTED"),
      lastSyncAt: automationData.gmail?.lastSyncAt || null,
      passwordRequiredJobs,
      otherPendingJobs,
      quarantinedInvestments,
      passwordHints: hintsMap,
    };
  }, [automationData, dismissedJobIds, scope]);

  const showConnectPrompt = rawShowConnectPrompt && !state.gmailConnected;

  const fetchStatus = useCallback(async (forceRefresh = true) => {
    if (!userId) return;
    if (forceRefresh) {
      forceRefreshNextRef.current = true;
    }
    await refetchAutomationStatus();
  }, [userId, refetchAutomationStatus]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleUpdate = () => {
      forceRefreshNextRef.current = true;
      void queryClient.invalidateQueries({ queryKey: ["automation_status"] });
    };
    window.addEventListener("arthax:financial_data_updated", handleUpdate);
    return () => window.removeEventListener("arthax:financial_data_updated", handleUpdate);
  }, [queryClient]);

  const handleConnectGoogle = useCallback(() => {
    const oauthUrl = new URL("/api/v1/integrations/gmail/oauth", window.location.origin).toString();
    showToast("Connecting to Google", "Redirecting to Google OAuth for automated email statement parsing...", "info");
    window.location.assign(oauthUrl);
  }, [showToast]);

  const openPasswordPrompt = useCallback(() => {
    const banksSet = new Set<string>();
    const detectedFiles: Record<string, string[]> = {};
    const hints: Record<string, string> = { ...state.passwordHints };

    for (const job of state.passwordRequiredJobs) {
      const key = getSourceKey(job);
      banksSet.add(key);
      if (!detectedFiles[key]) detectedFiles[key] = [];
      if (job.filename && !detectedFiles[key].includes(job.filename)) {
        detectedFiles[key].push(job.filename);
      }
      if (!hints[key]) {
        hints[key] = getBankPasswordFormatDescription(key);
      }
    }

    const banks = Array.from(banksSet);
    if (banks.length === 0) {
      banks.push(scope === "investments" ? "CAS Statement" : "BANK");
    }

    setPasswordModalState({
      isOpen: true,
      banks,
      hints,
      detectedFiles,
      noticeMessage:
        scope === "investments"
          ? "Encrypted CAS statement(s) were detected in your email. Enter the decryption password below to unlock and parse your holdings."
          : "Encrypted statement(s) were detected in your email. Enter the decryption password below to unlock and import.",
    });
  }, [state.passwordRequiredJobs, state.passwordHints, scope]);

  const syncEmail = useCallback(
    async (overrideOptions?: {
      bankPasswords?: Record<string, string>;
      storePasswords?: boolean;
      retrySavedPasswords?: boolean;
      retryFailedAttachments?: boolean;
      silent?: boolean;
    }) => {
      const isSilent = Boolean(overrideOptions?.silent);
      if (!state.gmailConnected && !loadingStatus) {
        if (!isSilent) {
          setShowConnectPrompt(true);
          showToast(
            "Connect Gmail First",
            "Connect Gmail to sync transaction alert emails and auto-discover CAS & broker investment statements.",
            "info"
          );
        }
        return;
      }

      setSyncing(true);
      try {
        const headers = await getAuthHeaders(true);
        const hasRetryScope = Boolean(
          (overrideOptions?.bankPasswords && Object.keys(overrideOptions.bankPasswords).length > 0) ||
            overrideOptions?.retrySavedPasswords ||
            overrideOptions?.retryFailedAttachments
        );
        const bodyPayload: Record<string, unknown> = {
          lookbackDays: hasRetryScope ? 365 : 90,
          ...(hasRetryScope ? { maxMessages: 50 } : {}),
          ...(overrideOptions?.retrySavedPasswords ? { retrySavedPasswords: true } : {}),
          ...(overrideOptions?.retryFailedAttachments ? { retryFailedAttachments: true } : {}),
        };
        if (overrideOptions?.bankPasswords) {
          bodyPayload.bankPasswords = overrideOptions.bankPasswords;
        }
        if (overrideOptions?.storePasswords !== undefined) {
          bodyPayload.storePasswords = overrideOptions.storePasswords;
        }

        const res = await fetch("/api/v1/integrations/gmail/sync", {
          method: "POST",
          headers,
          body: JSON.stringify(bodyPayload),
        });
        const json = await res.json().catch(() => ({}));
        const syncData = json.data || json;
        const rawErrMsg =
          json.error?.message || (typeof json.error === "string" ? json.error : "") || syncData?.error || "";

        if (res.status === 400 && rawErrMsg.toLowerCase().includes("not connected")) {
          setShowConnectPrompt(true);
          showToast("Gmail Not Connected", "Connect Google below to enable automatic email statement parsing.", "info");
          return;
        }

        const isPasswordRequired = Boolean(
          syncData?.passwordRequired ||
            json.error?.details?.passwordRequired ||
            json.error?.code === "PASSWORD_REQUIRED" ||
            rawErrMsg.toLowerCase().includes("password required")
        );

        const casImportedCount = Number(syncData?.casStatementsCount || 0);
        const bankImportedCount = Number(syncData?.statementsCount || 0);
        const bankTxCount = Number(syncData?.transactionsImported || 0);
        const alertTxCount = Number(syncData?.alertTransactionsImported || 0);
        const reclassifiedCount = Number(syncData?.reclassifiedCount || 0);
        if (
          casImportedCount > 0 ||
          bankImportedCount > 0 ||
          bankTxCount > 0 ||
          alertTxCount > 0 ||
          reclassifiedCount > 0
        ) {
          await invalidateAllFinancialCache(userId);
          if (typeof window !== "undefined") {
            window.dispatchEvent(new CustomEvent("arthax:financial_data_updated"));
          }
          await onSynced?.();
        }

        if (isPasswordRequired) {
          if (isSilent) {
            await fetchStatus();
            return;
          }
          const detectedBanksRaw: string[] =
            syncData?.passwordBanks ||
            json.error?.details?.passwordBanks ||
            [];
          const reqStatements: Array<{ fileName?: string; bankName?: string; formatHint?: string }> =
            syncData?.passwordRequiredStatements ||
            json.error?.details?.passwordRequiredStatements ||
            [];
          const detectedFiles: Record<string, string[]> = {};
          for (const rs of reqStatements) {
            const key = rs.bankName || "Statement";
            if (!detectedFiles[key]) detectedFiles[key] = [];
            if (rs.fileName && !detectedFiles[key].includes(rs.fileName)) {
              detectedFiles[key].push(rs.fileName);
            }
          }
          const detectedBanks =
            detectedBanksRaw.length > 0
              ? detectedBanksRaw
              : [scope === "investments" ? "CAS Statement" : "BANK"];
          const hintsMap: Record<string, string> =
            syncData?.passwordHints ||
            json.error?.details?.passwordHints ||
            {};

          setPasswordModalState({
            isOpen: true,
            banks: detectedBanks,
            hints: hintsMap,
            detectedFiles,
            noticeMessage: rawErrMsg || undefined,
          });
          await fetchStatus();
          return;
        }

        if (!res.ok || !json.success) {
          if (!isSilent) {
            showToast("Email Sync Notice", rawErrMsg || "Failed to parse statements from email.", "error");
          }
          await fetchStatus();
          return;
        }

        setPasswordModalState((prev) => ({ ...prev, isOpen: false }));
        await fetchStatus();

        const invTxCount = Number(syncData?.investmentTransactionsImported || 0);
        const skippedMismatch = Number(syncData?.skippedPanMismatchCount || 0);

        if (scope === "investments") {
          if (casImportedCount > 0) {
            showToast(
              "Email Statements Parsed",
              `Auto-parsed ${casImportedCount} investment statement(s) (${invTxCount} transaction(s)).`,
              "success"
            );
          } else if (skippedMismatch > 0 && !isSilent) {
            showToast(
              "CAS Skipped (PAN Mismatch)",
              `Skipped ${skippedMismatch} CAS statement(s) whose PAN did not match your profile PAN.`,
              "warning"
            );
          } else if (!isSilent) {
            showToast(
              "Email Scan Complete",
              "Scanned your connected Gmail for CAMS, KFintech, NSDL, CDSL, and broker statements.",
              "info"
            );
          }
        } else {
          if (bankImportedCount > 0 || bankTxCount > 0 || alertTxCount > 0 || reclassifiedCount > 0) {
            const detailParts: string[] = [];
            if (alertTxCount > 0) detailParts.push(`${alertTxCount} card/UPI alert(s)`);
            if (bankImportedCount > 0) detailParts.push(`${bankImportedCount} statement(s)`);
            if (bankTxCount > 0 && alertTxCount === 0) detailParts.push(`${bankTxCount} transaction(s)`);
            if (reclassifiedCount > 0) detailParts.push(`${reclassifiedCount} updated category fix(es)`);
            showToast(
              "Email Sync Complete",
              `Synced ${detailParts.join(", ")} from your Gmail.`,
              "success"
            );
          } else if (!isSilent) {
            showToast("Email Scan Complete", "No new CAS statements or transaction alerts found in your Gmail.", "info");
          }
        }
      } catch (err) {
        if (!isSilent) {
          showToast("Sync Error", err instanceof Error ? err.message : "Failed to sync Gmail statements.", "error");
        }
      } finally {
        if (isMountedRef.current) setSyncing(false);
      }
    },
    [state.gmailConnected, loadingStatus, getAuthHeaders, userId, onSynced, scope, showToast, fetchStatus]
  );

  // Silently sync latest bank transaction alerts when opening Expenses/Accounts after >15m idle
  useEffect(() => {
    if (!autoSyncIfStale || !userId || !state.gmailConnected || loadingStatus || syncing) return;
    if (state.gmailSyncStatus === "EXPIRED" || state.passwordRequiredJobs.length > 0) return;
    const lastMs = state.lastSyncAt ? Date.parse(state.lastSyncAt) : 0;
    const isStale = !Number.isFinite(lastMs) || Date.now() - lastMs >= 15 * 60 * 1000;
    if (!isStale) return;

    const sessionKey = `arthax_gmail_autosync_${scope}_${userId}`;
    try {
      if (typeof window !== "undefined" && window.sessionStorage.getItem(sessionKey)) {
        return;
      }
      if (typeof window !== "undefined") {
        window.sessionStorage.setItem(sessionKey, String(Date.now()));
      }
    } catch {
      // Ignore storage access restrictions
    }

    const t = setTimeout(() => {
      void syncEmail({ silent: true });
    }, 0);
    return () => clearTimeout(t);
  }, [
    autoSyncIfStale,
    userId,
    scope,
    state.gmailConnected,
    state.gmailSyncStatus,
    state.lastSyncAt,
    state.passwordRequiredJobs.length,
    loadingStatus,
    syncing,
    syncEmail,
  ]);

  const handleDecryptSubmit = useCallback(
    async (passwords: Record<string, string>, storeForFuture: boolean) => {
      setDecryptingModal(true);
      try {
        await syncEmail({
          bankPasswords: passwords,
          storePasswords: storeForFuture,
        });
      } finally {
        if (isMountedRef.current) setDecryptingModal(false);
      }
    },
    [syncEmail]
  );

  const approveQuarantined = useCallback(
    async (statementId: string) => {
      setApprovingId(statementId);
      try {
        const headers = await getAuthHeaders(true);
        const res = await fetch(`/api/v1/investments/statements/${encodeURIComponent(statementId)}/approve`, {
          method: "POST",
          headers,
          body: JSON.stringify({ approvalNote: "Approved from email detection banner" }),
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok || !json?.success) {
          showToast(
            "Approval Failed",
            json?.error?.message || json?.error || "Could not approve statement.",
            "error"
          );
          return;
        }
        const ap = json.data || json;
        await invalidateAllFinancialCache(userId);
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("arthax:financial_data_updated"));
        }
        await onSynced?.();
        await fetchStatus();
        showToast(
          "Email Statement Parsed",
          `Imported ${(ap.holdingsAdded || 0) + (ap.holdingsUpdated || 0)} holding(s) and ${ap.transactionsImported || 0} transaction(s).`,
          "success"
        );
      } catch (err) {
        showToast("Approval Error", err instanceof Error ? err.message : "Failed to approve statement.", "error");
      } finally {
        if (isMountedRef.current) setApprovingId(null);
      }
    },
    [getAuthHeaders, userId, onSynced, fetchStatus, showToast]
  );

  const dismissPendingJob = useCallback(
    async (jobId: string) => {
      if (!userId || !jobId) return;
      setDismissingId(jobId);
      try {
        const headers = await getAuthHeaders(true);
        const res = await fetch("/api/v1/automation/status", {
          method: "POST",
          headers,
          body: JSON.stringify({ action: "dismiss_attachment", jobId }),
        });
        if (!res.ok) {
          const json = await res.json().catch(() => null);
          showToast(
            "Dismiss Failed",
            json?.error?.message || "Could not dismiss email statement notice.",
            "error"
          );
          return;
        }
        if (isMountedRef.current) {
          setDismissedJobIds((prev) => (prev.includes(jobId) ? prev : [...prev, jobId]));
        }
        await fetchStatus();
      } catch {
        showToast("Dismiss Failed", "Could not dismiss email statement notice.", "error");
      } finally {
        if (isMountedRef.current) setDismissingId(null);
      }
    },
    [getAuthHeaders, userId, fetchStatus, showToast]
  );

  return {
    ...state,
    savedPasswordBanks,
    userId,
    loadingStatus,
    syncing,
    approvingId,
    dismissingId,
    showConnectPrompt,
    setShowConnectPrompt,
    syncEmail,
    openPasswordPrompt,
    approveQuarantined,
    dismissPendingJob,
    handleConnectGoogle,
    passwordModalProps: {
      isOpen: passwordModalState.isOpen,
      onClose: () => {
        if (!decryptingModal) {
          setPasswordModalState((prev) => ({ ...prev, isOpen: false }));
        }
      },
      banks: passwordModalState.banks,
      hints: passwordModalState.hints,
      detectedFiles: passwordModalState.detectedFiles,
      noticeMessage: passwordModalState.noticeMessage,
      isSubmitting: decryptingModal,
      onDecrypt: handleDecryptSubmit,
    },
  };
}

export interface EmailStatementStatusBannerProps {
  automation: ReturnType<typeof useEmailStatementSync>;
  scope: "investments" | "accounts";
}

export const EmailStatementStatusBanner: React.FC<EmailStatementStatusBannerProps> = ({
  automation,
  scope,
}) => {
  const {
    userId,
    gmailConnected,
    gmailSyncStatus,
    gmailEmail,
    passwordRequiredJobs,
    savedPasswordBanks,
    otherPendingJobs,
    quarantinedInvestments,
    showConnectPrompt,
    setShowConnectPrompt,
    syncing,
    approvingId,
    dismissingId,
    syncEmail,
    openPasswordPrompt,
    approveQuarantined,
    dismissPendingJob,
    handleConnectGoogle,
    passwordModalProps,
  } = automation;

  const [snoozeScopeKey, setSnoozeScopeKey] = useState<string>(`${userId || ""}:${scope}`);
  const [snoozed, setSnoozed] = useState<Record<BannerCategory, boolean>>({
    password: false,
    quarantined: false,
    pending_error: false,
    expired: false,
  });

  if (snoozeScopeKey !== `${userId || ""}:${scope}`) {
    setSnoozeScopeKey(`${userId || ""}:${scope}`);
    setSnoozed({
      password: isBannerSnoozed(userId, scope, "password"),
      quarantined: isBannerSnoozed(userId, scope, "quarantined"),
      pending_error: isBannerSnoozed(userId, scope, "pending_error"),
      expired: isBannerSnoozed(userId, scope, "expired"),
    });
  }

  const handleSnooze = useCallback(
    (category: BannerCategory) => {
      persistBannerSnooze(userId, scope, category);
      setSnoozed((prev) => ({ ...prev, [category]: true }));
    },
    [userId, scope]
  );

  const hasPasswordBanner = passwordRequiredJobs.length > 0 && !snoozed.password;
  const hasQuarantinedBanner =
    scope === "investments" && quarantinedInvestments.length > 0 && !snoozed.quarantined;
  const hasOtherPending = otherPendingJobs.length > 0 && !snoozed.pending_error;
  const isExpired = scope === "investments" && gmailConnected && gmailSyncStatus === "EXPIRED" && !snoozed.expired;

  if (scope !== "investments") {
    return null;
  }

  if (!hasPasswordBanner && !hasQuarantinedBanner && !hasOtherPending && !isExpired && !showConnectPrompt) {
    return <StatementPasswordModal {...passwordModalProps} />;
  }

  // Show at most one actionable banner at a time to reduce alarm fatigue (priority: password -> review -> error -> expired)
  const activeMode: BannerCategory | "connect" | null = hasPasswordBanner
    ? "password"
    : hasQuarantinedBanner
    ? "quarantined"
    : hasOtherPending
    ? "pending_error"
    : isExpired
    ? "expired"
    : showConnectPrompt && !gmailConnected
    ? "connect"
    : null;

  const extraNoticeCount =
    (hasPasswordBanner ? passwordRequiredJobs.length : 0) +
    (hasQuarantinedBanner ? quarantinedInvestments.length : 0) +
    (hasOtherPending ? otherPendingJobs.length : 0) -
    1;

  return (
    <div className="space-y-3">
      {/* 1. Password Required for Detected Email Statement(s) */}
      {activeMode === "password" && (
        <div className="p-4 rounded-2xl border border-amber-500/35 bg-amber-500/10 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="space-y-1.5 min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <Badge variant="amber" size="xs">
                <Lock size={11} className="mr-1" />
                Password Needed
              </Badge>
              {passwordRequiredJobs.length > 1 && (
                <Badge variant="neutral" size="xs">
                  {passwordRequiredJobs.length} files waiting
                </Badge>
              )}
            </div>
            <p className="text-xs sm:text-sm font-semibold text-amber-900 dark:text-amber-200">
              {passwordRequiredJobs.length === 1
                ? `${getSourceKey(passwordRequiredJobs[0])} statement is password-protected`
                : `${passwordRequiredJobs.length} ${scope === "investments" ? "investment" : "bank"} statements are password-protected`}
            </p>
            <p className="text-xs text-[var(--app-muted)] truncate">
              {savedPasswordBanks.length > 0
                ? `Saved password(s) found (${savedPasswordBanks.join(", ")}). Click Retry with Saved Passwords to unlock ${passwordRequiredJobs[0].filename} and remaining files.`
                : `Found in ${gmailEmail || "your email"} (${passwordRequiredJobs[0].filename}). Unlock once to import automatically.`}
            </p>
          </div>

          <div className="flex items-center gap-2 flex-shrink-0 flex-wrap">
            <Button
              variant="ghost"
              size="sm"
              icon={<Clock size={12} />}
              onClick={() => handleSnooze("password")}
              title="Hide this reminder for 7 days"
              className="min-h-[36px]"
            >
              Snooze 7d
            </Button>
            {savedPasswordBanks.length > 0 ? (
              <>
                <Button
                  variant="primary"
                  size="sm"
                  icon={<RefreshCw size={13} className={syncing ? "animate-spin" : ""} />}
                  loading={syncing}
                  disabled={syncing}
                  onClick={() => void syncEmail({ retrySavedPasswords: true })}
                  className="whitespace-nowrap font-semibold min-h-[36px]"
                >
                  Retry with Saved Passwords
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  icon={<KeyRound size={13} />}
                  disabled={syncing}
                  onClick={openPasswordPrompt}
                  className="whitespace-nowrap font-medium min-h-[36px]"
                >
                  Enter Password
                </Button>
              </>
            ) : (
              <Button
                variant="primary"
                size="sm"
                icon={<KeyRound size={13} />}
                onClick={openPasswordPrompt}
                className="whitespace-nowrap font-semibold min-h-[36px]"
              >
                Unlock Statement
              </Button>
            )}
          </div>
        </div>
      )}

      {/* 2. Quarantined / Review-Required Email Investment Statements */}
      {activeMode === "quarantined" &&
        (() => {
          const stmt = quarantinedInvestments[0];
          const hasConflict =
            String(stmt.reconciliation_status || "").toUpperCase() === "CONFLICT" ||
            (Array.isArray(stmt.conflict_details) && stmt.conflict_details.length > 0);
          return (
            <div
              key={stmt.id}
              className={`p-4 rounded-2xl border flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                hasConflict
                  ? "border-rose-500/35 bg-rose-500/10"
                  : "border-sky-500/35 bg-sky-500/10"
              }`}
            >
              <div className="space-y-1 min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <Badge variant={hasConflict ? "rose" : "sky"} size="xs">
                    <FileText size={11} className="mr-1" />
                    {hasConflict ? "Needs Review" : "Ready to Import"}
                  </Badge>
                  {quarantinedInvestments.length > 1 && (
                    <Badge variant="neutral" size="xs">
                      +{quarantinedInvestments.length - 1} more
                    </Badge>
                  )}
                </div>
                <p className="text-xs sm:text-sm font-semibold text-[var(--app-fg)] truncate">
                  {stmt.file_name} ({stmt.source_type})
                </p>
                <p className="text-xs text-[var(--app-muted)]">
                  {hasConflict
                    ? "Duplicate demat holdings were detected for one or more ISINs. Resolve conflicts before importing."
                    : `Found ${stmt.holdings_count ?? 0} holding(s) and ${stmt.transactions_count ?? 0} transaction(s) ready to import.`}
                </p>
              </div>

              <div className="flex items-center gap-2 flex-shrink-0">
                <Button
                  variant="ghost"
                  size="sm"
                  icon={<Clock size={12} />}
                  onClick={() => handleSnooze("quarantined")}
                  title="Hide this reminder for 7 days"
                  className="min-h-[36px]"
                >
                  Snooze 7d
                </Button>
                {!hasConflict && (
                  <Button
                    variant="primary"
                    size="sm"
                    icon={<CheckCircle2 size={13} />}
                    loading={approvingId === stmt.id}
                    disabled={approvingId !== null}
                    onClick={() => void approveQuarantined(stmt.id)}
                    className="whitespace-nowrap min-h-[36px]"
                  >
                    Approve &amp; Import
                  </Button>
                )}
              </div>
            </div>
          );
        })()}

      {/* 3. Other Pending / Failed Email Attachments */}
      {activeMode === "pending_error" && (
        <div className="p-3.5 rounded-2xl border border-amber-500/30 bg-amber-500/10 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
          <div className="space-y-1 min-w-0">
            <div className="font-semibold text-amber-900 dark:text-amber-200 flex items-center gap-1.5 flex-wrap">
              <AlertTriangle size={14} className="text-amber-600 dark:text-amber-400 shrink-0" />
              <span>Email statement skipped ({getSourceKey(otherPendingJobs[0])})</span>
              {extraNoticeCount > 0 && (
                <Badge variant="neutral" size="xs">
                  +{extraNoticeCount} more
                </Badge>
              )}
            </div>
            <p className="text-xs text-[var(--app-muted)] truncate">
              {otherPendingJobs[0].filename} — {formatPlainLanguageBannerReason(otherPendingJobs[0])}
            </p>
          </div>
          <div className="flex items-center gap-1.5 flex-shrink-0 flex-wrap">
            <Button
              variant="ghost"
              size="sm"
              icon={<Clock size={12} />}
              disabled={syncing || dismissingId !== null}
              onClick={() => handleSnooze("pending_error")}
              title="Snooze statement alerts for 7 days"
              className="min-h-[36px]"
            >
              Snooze 7d
            </Button>
            <Button
              variant="ghost"
              size="sm"
              icon={<X size={12} />}
              loading={dismissingId === otherPendingJobs[0].id}
              disabled={syncing || dismissingId !== null}
              onClick={() => void dismissPendingJob(otherPendingJobs[0].id)}
              title="Dismiss this notice permanently"
              className="min-h-[36px]"
            >
              Dismiss
            </Button>
            <Button
              variant="outline"
              size="sm"
              icon={<RefreshCw size={12} className={syncing ? "animate-spin" : ""} />}
              disabled={syncing || dismissingId !== null}
              onClick={() => void syncEmail({ retryFailedAttachments: true })}
              className="min-h-[36px]"
            >
              Retry Sync
            </Button>
          </div>
        </div>
      )}

      {/* 4. Gmail Expired Warning */}
      {activeMode === "expired" && (
        <div className="p-3.5 rounded-2xl border border-amber-500/30 bg-amber-500/10 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
          <div className="flex items-center gap-2 text-amber-900 dark:text-amber-200 min-w-0">
            <AlertTriangle size={14} className="text-amber-600 dark:text-amber-400 flex-shrink-0" />
            <span>
              Gmail connection expired for <strong>{gmailEmail || "your account"}</strong>. Reconnect Google to resume automatic statement sync.
            </span>
          </div>
          <div className="flex items-center gap-2 flex-shrink-0">
            <Button
              variant="ghost"
              size="sm"
              icon={<Clock size={12} />}
              onClick={() => handleSnooze("expired")}
              title="Snooze for 7 days"
              className="min-h-[36px]"
            >
              Snooze 7d
            </Button>
            <Button
              variant="outline"
              size="sm"
              icon={<RefreshCw size={12} />}
              onClick={handleConnectGoogle}
              className="border-amber-600/40 text-amber-900 dark:border-amber-500/40 dark:text-amber-300 hover:bg-amber-500/20 flex-shrink-0 min-h-[36px]"
            >
              Reconnect Google
            </Button>
          </div>
        </div>
      )}

      {/* 5. Connect Gmail Prompt when user triggers Email Sync without Gmail connected */}
      {activeMode === "connect" && (
        <div className="p-4 rounded-2xl border border-emerald-500/30 bg-emerald-500/10 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
          <div className="space-y-1">
            <div className="font-semibold text-emerald-800 dark:text-emerald-300 flex items-center gap-1.5">
              <ShieldCheck size={14} />
              <span>Connect Gmail for Automatic CAS &amp; Broker Sync</span>
            </div>
            <p className="text-xs text-[var(--app-muted)]">
              Investment statements (NSDL/CDSL e-CAS, CAMS/KFintech CAS, Zerodha/Groww CSV) and transaction alerts sync from your email automatically.
            </p>
          </div>
          <div className="flex items-center gap-2 flex-shrink-0">
            <Button variant="ghost" size="sm" onClick={() => setShowConnectPrompt(false)} className="min-h-[36px]">
              Dismiss
            </Button>
            <Button variant="primary" size="sm" icon={<Mail size={13} />} onClick={handleConnectGoogle} className="min-h-[36px]">
              Connect Gmail
            </Button>
          </div>
        </div>
      )}

      <StatementPasswordModal {...passwordModalProps} />
    </div>
  );
};

export default EmailStatementStatusBanner;
