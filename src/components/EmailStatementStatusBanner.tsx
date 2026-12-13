"use client";

import React, { useState, useEffect, useCallback, useRef } from "react";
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
} from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { StatementPasswordModal } from "@/components/StatementPasswordModal";
import BankLogo from "@/components/BankLogo";
import { createClient } from "@/utils/supabase/client";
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

export interface UseEmailStatementSyncOptions {
  scope: "investments" | "accounts";
  onSynced?: () => void | Promise<void>;
  autoSyncIfStale?: boolean;
}

export function useEmailStatementSync({ scope, onSynced, autoSyncIfStale = false }: UseEmailStatementSyncOptions) {
  const { user } = useAuth();
  const { showToast } = useToast();
  const userId = user?.id;

  const [state, setState] = useState<AutomationEmailState>(INITIAL_STATE);
  const [loadingStatus, setLoadingStatus] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [approvingId, setApprovingId] = useState<string | null>(null);
  const [dismissingId, setDismissingId] = useState<string | null>(null);
  const [showConnectPrompt, setShowConnectPrompt] = useState(false);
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

  const isMountedRef = useRef(true);
  const inFlightStatusRef = useRef(false);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const getAuthHeaders = useCallback(async (withJson = false): Promise<Record<string, string>> => {
    const supabase = createClient();
    const {
      data: { session },
    } = await supabase.auth.getSession();
    const headers: Record<string, string> = {};
    if (withJson) headers["Content-Type"] = "application/json";
    if (session?.access_token) headers["Authorization"] = `Bearer ${session.access_token}`;
    return headers;
  }, []);

  const fetchStatus = useCallback(async () => {
    if (!userId || inFlightStatusRef.current) {
      setLoadingStatus(false);
      return;
    }
    inFlightStatusRef.current = true;
    try {
      const headers = await getAuthHeaders(false);
      const res = await fetch("/api/v1/automation/status", { headers, cache: "no-store" });
      if (!res.ok) return;
      const json = await res.json().catch(() => null);
      const auto = json?.data?.automation || json?.automation;
      if (!auto || !isMountedRef.current) return;

      const allItems: PendingEmailAttachmentItem[] = Array.isArray(auto.pendingAttachments?.items)
        ? auto.pendingAttachments.items
        : [];
      const scopedItems = allItems.filter((item) =>
        scope === "investments" ? Boolean(item.is_cas) : !item.is_cas
      );

      const passwordRequiredJobs = scopedItems.filter(isPasswordErrorCode);
      const otherPendingJobs = scopedItems.filter((item) => !isPasswordErrorCode(item));
      const quarantinedInvestments: QuarantinedInvestmentItem[] =
        scope === "investments" && Array.isArray(auto.pendingAttachments?.quarantinedInvestments)
          ? auto.pendingAttachments.quarantinedInvestments
          : [];

      const hintsMap: Record<string, string> =
        auto.pendingAttachments?.passwordHints && typeof auto.pendingAttachments.passwordHints === "object"
          ? auto.pendingAttachments.passwordHints
          : {};

      setState({
        gmailConnected: Boolean(auto.gmail?.connected),
        gmailEmail: auto.gmail?.email || null,
        gmailSyncStatus: String(auto.gmail?.syncStatus || "DISCONNECTED"),
        lastSyncAt: auto.gmail?.lastSyncAt || null,
        passwordRequiredJobs,
        otherPendingJobs,
        quarantinedInvestments,
        passwordHints: hintsMap,
      });

      if (auto.gmail?.connected) {
        setShowConnectPrompt(false);
      }
    } catch {
      // Non-blocking status check
    } finally {
      inFlightStatusRef.current = false;
      if (isMountedRef.current) setLoadingStatus(false);
    }
  }, [userId, scope, getAuthHeaders]);

  useEffect(() => {
    void fetchStatus();
  }, [fetchStatus]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleUpdate = () => {
      void fetchStatus();
    };
    window.addEventListener("arthax:financial_data_updated", handleUpdate);
    return () => window.removeEventListener("arthax:financial_data_updated", handleUpdate);
  }, [fetchStatus]);

  const handleConnectGoogle = useCallback(() => {
    const origin = typeof window !== "undefined" ? window.location.origin : "";
    showToast("Connecting to Google", "Redirecting to Google OAuth for automated email statement parsing...", "info");
    window.location.href = `${origin}/api/v1/integrations/gmail/oauth`;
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
          : "Encrypted bank statement(s) were detected in your email. Enter the decryption password below to unlock and import transactions.",
    });
  }, [state.passwordRequiredJobs, state.passwordHints, scope]);

  const syncEmail = useCallback(
    async (overrideOptions?: { bankPasswords?: Record<string, string>; storePasswords?: boolean; silent?: boolean }) => {
      const isSilent = Boolean(overrideOptions?.silent);
      if (!state.gmailConnected && !loadingStatus) {
        if (!isSilent) {
          setShowConnectPrompt(true);
          showToast(
            "Connect Gmail First",
            "Connect your Gmail account to auto-discover and parse CAS, broker CSV, and bank statements.",
            "info"
          );
        }
        return;
      }

      setSyncing(true);
      try {
        const headers = await getAuthHeaders(true);
        const bodyPayload: Record<string, unknown> = { lookbackDays: 90 };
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
            showToast("Email Scan Complete", "No new bank statements or transaction alerts found in your Gmail.", "info");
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

    void syncEmail({ silent: true });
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
          setState((prev) => ({
            ...prev,
            otherPendingJobs: prev.otherPendingJobs.filter((j) => j.id !== jobId),
          }));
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
    gmailConnected,
    gmailSyncStatus,
    gmailEmail,
    passwordRequiredJobs,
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

  const hasPasswordBanner = passwordRequiredJobs.length > 0;
  const hasQuarantinedBanner = scope === "investments" && quarantinedInvestments.length > 0;
  const hasOtherPending = otherPendingJobs.length > 0;
  const isExpired = gmailConnected && gmailSyncStatus === "EXPIRED";

  if (!hasPasswordBanner && !hasQuarantinedBanner && !hasOtherPending && !isExpired && !showConnectPrompt) {
    return <StatementPasswordModal {...passwordModalProps} />;
  }

  return (
    <div className="space-y-3">
      {/* 1. Password Required for Detected Email Statement(s) */}
      {hasPasswordBanner && (
        <div className="p-4 rounded-2xl border border-amber-500/35 bg-amber-500/10 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="space-y-1.5 min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <Badge variant="amber" size="xs">
                <Mail size={10} className="mr-1" />
                Detected in Email
              </Badge>
              <Badge variant="amber" size="xs">
                <Lock size={10} className="mr-1" />
                Password Required
              </Badge>
            </div>
            <p className="text-xs sm:text-sm font-semibold text-amber-200">
              {passwordRequiredJobs.length}{" "}
              {scope === "investments" ? "CAS / investment" : "bank"} statement(s) detected in{" "}
              {gmailEmail || "your email"} — needs password to parse
            </p>
            <div className="space-y-0.5 text-[11px] text-[var(--app-fg)]/85">
              {passwordRequiredJobs.slice(0, 3).map((job) => {
                const sourceKey = getSourceKey(job);
                const isCas = Boolean(job.is_cas) || /cas|nsdl|cdsl|cams|kfin/i.test(sourceKey);
                return (
                  <div key={job.id} className="flex items-center gap-1.5 truncate">
                    {isCas ? (
                      <FileText size={11} className="text-amber-400 flex-shrink-0" />
                    ) : (
                      <BankLogo name={sourceKey} size={15} />
                    )}
                    <span className="font-mono truncate">{job.filename}</span>
                    <span className="opacity-70">({sourceKey})</span>
                  </div>
                );
              })}
              {passwordRequiredJobs.length > 3 && (
                <div className="text-[10px] opacity-70">
                  +{passwordRequiredJobs.length - 3} more detected statement(s)
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2 flex-shrink-0">
            <Button
              variant="primary"
              size="sm"
              icon={<KeyRound size={13} />}
              onClick={openPasswordPrompt}
              className="whitespace-nowrap font-semibold"
            >
              Enter Password &amp; Parse
            </Button>
          </div>
        </div>
      )}

      {/* 2. Quarantined / Review-Required Email Investment Statements */}
      {hasQuarantinedBanner &&
        quarantinedInvestments.map((stmt) => {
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
                    <Mail size={10} className="mr-1" />
                    Detected in Email
                  </Badge>
                  <Badge variant={hasConflict ? "rose" : "amber"} size="xs">
                    {hasConflict ? "Reconciliation Conflict" : "Needs Approval to Parse"}
                  </Badge>
                </div>
                <p className="text-xs sm:text-sm font-semibold text-[var(--app-fg)] truncate">
                  {stmt.file_name} ({stmt.source_type})
                </p>
                <p className="text-[11px] text-[var(--app-muted)]">
                  {hasConflict
                    ? "Multiple matching demat holdings exist for one or more ISINs. Resolve duplicate holdings before importing."
                    : `Parsed ${stmt.holdings_count ?? 0} holding(s) and ${stmt.transactions_count ?? 0} transaction(s). Confirm to import into your portfolio.`}
                </p>
              </div>

              {!hasConflict && (
                <Button
                  variant="primary"
                  size="sm"
                  icon={<CheckCircle2 size={13} />}
                  loading={approvingId === stmt.id}
                  disabled={approvingId !== null}
                  onClick={() => void approveQuarantined(stmt.id)}
                  className="whitespace-nowrap flex-shrink-0"
                >
                  Approve &amp; Parse
                </Button>
              )}
            </div>
          );
        })}

      {/* 3. Other Pending / Failed Email Attachments */}
      {hasOtherPending && !hasPasswordBanner && (
        <div className="p-3.5 rounded-2xl border border-amber-500/30 bg-amber-500/10 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
          <div className="space-y-1 min-w-0">
            <div className="font-semibold text-amber-300 flex items-center gap-1.5">
              <AlertTriangle size={13} />
              <span>Detected Email Statement Needs Attention</span>
            </div>
            <p className="text-[11px] text-[var(--app-muted)] truncate">
              {otherPendingJobs[0].filename}:{" "}
              {otherPendingJobs[0].error_message || otherPendingJobs[0].error_code || "Could not parse automatically"}
            </p>
          </div>
          <div className="flex items-center gap-2 flex-shrink-0">
            <Button
              variant="ghost"
              size="sm"
              icon={<X size={12} />}
              loading={dismissingId === otherPendingJobs[0].id}
              disabled={syncing || dismissingId !== null}
              onClick={() => void dismissPendingJob(otherPendingJobs[0].id)}
              title="Dismiss this notice"
            >
              Dismiss
            </Button>
            <Button
              variant="outline"
              size="sm"
              icon={<RefreshCw size={12} className={syncing ? "animate-spin" : ""} />}
              disabled={syncing || dismissingId !== null}
              onClick={() => void syncEmail()}
            >
              Retry Email Sync
            </Button>
          </div>
        </div>
      )}

      {/* 4. Gmail Expired Warning */}
      {isExpired && (
        <div className="p-3.5 rounded-2xl border border-amber-500/30 bg-amber-500/10 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
          <div className="flex items-center gap-2 text-amber-200">
            <AlertTriangle size={14} className="text-amber-400 flex-shrink-0" />
            <span>
              Gmail authorization expired for <strong>{gmailEmail}</strong>. Reconnect Google to keep auto-parsing email statements.
            </span>
          </div>
          <Button
            variant="outline"
            size="sm"
            icon={<RefreshCw size={12} />}
            onClick={handleConnectGoogle}
            className="border-amber-500/40 text-amber-300 hover:bg-amber-500/20 flex-shrink-0"
          >
            Reconnect Google
          </Button>
        </div>
      )}

      {/* 5. Connect Gmail Prompt when user triggers Email Sync without Gmail connected */}
      {showConnectPrompt && !gmailConnected && (
        <div className="p-4 rounded-2xl border border-emerald-500/30 bg-emerald-500/10 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
          <div className="space-y-1">
            <div className="font-semibold text-emerald-300 flex items-center gap-1.5">
              <ShieldCheck size={14} />
              <span>Connect Gmail for Automatic Statement Parsing</span>
            </div>
            <p className="text-[11px] text-[var(--app-muted)]">
              Statements (NSDL/CDSL e-CAS, CAMS/KFintech CAS, Zerodha/Groww CSV, and bank e-statements) are discovered and parsed automatically from your email — no manual upload required.
            </p>
          </div>
          <div className="flex items-center gap-2 flex-shrink-0">
            <Button variant="ghost" size="sm" onClick={() => setShowConnectPrompt(false)}>
              Dismiss
            </Button>
            <Button variant="primary" size="sm" icon={<Mail size={13} />} onClick={handleConnectGoogle}>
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
