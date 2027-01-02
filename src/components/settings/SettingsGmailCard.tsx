"use client";

import React from "react";
import {
  AlertTriangle,
  CheckCircle2,
  KeyRound,
  Landmark,
  Loader2,
  Lock,
  Mail,
  RefreshCw,
} from "lucide-react";
import { CompactIntegrationCard } from "@/components/settings/CompactIntegrationCard";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import BankLogo from "@/components/BankLogo";

export interface GmailStatusState {
  connected: boolean;
  email: string | null;
  syncStatus: string;
  lastSyncAt: string | null;
  errorDetails: string | null;
  passwordHintsCount: number;
  latestJob: {
    created_at?: string | null;
    status?: string | null;
    completed_at?: string | null;
    error_message?: string | null;
    stats?: {
      statementsCount?: number;
      casStatementsCount?: number;
      transactionsExtracted?: number;
      transactionsImported?: number;
      duplicatesSkipped?: number;
      accountsCreated?: string[];
      failedCount?: number;
      messagesScanned?: number;
      skippedNonFinancial?: number;
    } | null;
  } | null;
}

export interface GmailSyncBannerResult {
  statementsCount: number;
  casStatementsCount?: number;
  investmentTransactionsImported?: number;
  messagesScanned?: number;
  skippedNonFinancial?: number;
  transactionsExtracted: number;
  transactionsImported?: number;
  duplicatesSkipped?: number;
  accountsCreated: string[];
  failedCount?: number;
  status?: string;
  error?: string;
  message?: string;
}

export interface PendingAttachmentsInfo {
  totalPending: number;
  passwordRequiredCount: number;
  banksRequiringPassword: string[];
  items: Array<{
    id?: string;
    filename?: string;
    file_name?: string;
    bank_name?: string;
    detected_bank?: string;
    status?: string;
    error_code?: string;
    error_message?: string;
    updated_at?: string;
  }>;
  passwordHints?: Record<string, string>;
}

interface SettingsGmailCardProps {
  loadingGmail: boolean;
  gmailStatus: GmailStatusState;
  syncingGmail: boolean;
  gmailLookbackDays: number;
  setGmailLookbackDays: (days: number) => void;
  handleGoogleOAuthConnect: () => void;
  handleSyncGmail: () => void;
  handleDisconnectGmail: () => void;
  lastSyncResult: GmailSyncBannerResult | null;
  pendingAttachments?: PendingAttachmentsInfo | null;
  onOpenPasswordUnlock: (params: {
    banks: string[];
    hints: Record<string, string>;
    detectedFiles: Record<string, string[]>;
  }) => void;
}

export function SettingsGmailCard({
  loadingGmail,
  gmailStatus,
  syncingGmail,
  gmailLookbackDays,
  setGmailLookbackDays,
  handleGoogleOAuthConnect,
  handleSyncGmail,
  handleDisconnectGmail,
  lastSyncResult,
  pendingAttachments,
  onOpenPasswordUnlock,
}: SettingsGmailCardProps) {
  return (
    <CompactIntegrationCard
      icon={<Mail size={15} className="text-rose-500" />}
      iconClassName="bg-rose-500/10 text-rose-500 border-rose-500/25"
      title="Gmail Statements"
      subtitle="Auto-discover monthly bank & investment e-statements."
      badge={
        loadingGmail ? (
          <Badge variant="neutral" size="xs" className="animate-pulse flex items-center gap-1">
            <Loader2 size={10} className="animate-spin text-rose-700 dark:text-rose-500" />
            <span>Checking...</span>
          </Badge>
        ) : gmailStatus.connected ? (
          <div className="flex items-center gap-1.5 flex-wrap">
            {gmailStatus.syncStatus === "EXPIRED" ? (
              <Badge variant="amber" dot size="xs">Expired: {gmailStatus.email}</Badge>
            ) : (
              <Badge variant="emerald" dot size="xs">{gmailStatus.email}</Badge>
            )}
            {pendingAttachments && pendingAttachments.passwordRequiredCount > 0 && (
              <Badge variant="amber" size="xs">
                {pendingAttachments.passwordRequiredCount} Locked
              </Badge>
            )}
          </div>
        ) : (
          <Badge variant="neutral" size="xs">Not Linked</Badge>
        )
      }
      quickActions={
        gmailStatus.connected ? (
          <Button
            variant="outline"
            size="xs"
            disabled={syncingGmail}
            onClick={handleSyncGmail}
            className="gap-1"
          >
            <RefreshCw size={11} className={syncingGmail ? "animate-spin" : ""} />
            <span>{syncingGmail ? "Syncing..." : "Sync"}</span>
          </Button>
        ) : (
          <Button variant="primary" size="xs" onClick={handleGoogleOAuthConnect}>
            Connect
          </Button>
        )
      }
    >

      {gmailStatus.connected ? (
        <div className="space-y-4">
          {gmailStatus.syncStatus === "EXPIRED" && (
            <div className="p-3.5 rounded-xl border border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-300 text-xs flex items-center justify-between flex-wrap gap-2.5 shadow-sm">
              <div className="flex flex-wrap items-center gap-2">
                <AlertTriangle size={15} className="flex-shrink-0 text-amber-700 dark:text-amber-400" />
                <span>Google OAuth session expired. Re-authenticate to renew bank statement scanning authorization.</span>
              </div>
              <Button
                variant="outline"
                size="sm"
                onClick={handleGoogleOAuthConnect}
                className="border-amber-500/40 text-amber-800 dark:text-amber-300 hover:bg-amber-500/20 text-[11px] gap-1.5 font-medium"
              >
                <RefreshCw size={11} />
                <span>Reconnect Google</span>
              </Button>
            </div>
          )}

          <div className="p-4 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg-subtle)] space-y-3">
            <div className="flex items-center justify-between flex-wrap gap-2 text-xs">
              <div>
                <div className="font-semibold text-[var(--app-foreground)] flex items-center gap-2">
                  <CheckCircle2 size={15} className="text-emerald-700 dark:text-emerald-400" />
                  <span>Active Connection: {gmailStatus.email}</span>
                </div>
                <p className="text-[11px] text-[var(--app-fg-muted)] mt-0.5">
                  {(() => {
                    const checkpointMs = gmailStatus.lastSyncAt ? Date.parse(gmailStatus.lastSyncAt) : 0;
                    const latestJobDate =
                      gmailStatus.latestJob?.completed_at || gmailStatus.latestJob?.created_at || null;
                    const latestJobMs = latestJobDate ? Date.parse(latestJobDate) : 0;
                    const validCheckpointMs = Number.isFinite(checkpointMs) && checkpointMs > 0 ? checkpointMs : 0;
                    const validJobMs = Number.isFinite(latestJobMs) && latestJobMs > 0 ? latestJobMs : 0;
                    const effectiveMs = Math.max(validCheckpointMs, validJobMs);
                    if (effectiveMs <= 0) return "Ready for statement discovery sync";

                    const formattedEffective = new Date(effectiveMs).toLocaleString([], {
                      dateStyle: "medium",
                      timeStyle: "short",
                    });
                    if (validCheckpointMs > 0 && validJobMs - validCheckpointMs > 24 * 60 * 60 * 1000) {
                      return `Last checked: ${formattedEffective} (scan checkpoint: ${new Date(
                        validCheckpointMs
                      ).toLocaleDateString([], { dateStyle: "medium" })})`;
                    }
                    return `Last synchronized: ${formattedEffective}`;
                  })()}
                </p>
              </div>

              <div className="flex items-center flex-wrap gap-2">
                <select
                  aria-label="Gmail statement scan window"
                  value={gmailLookbackDays}
                  onChange={(e) => setGmailLookbackDays(Number(e.target.value))}
                  disabled={syncingGmail}
                  className="text-xs bg-[var(--app-card)] border border-[var(--app-border)] text-[var(--app-fg)] rounded-lg px-2 py-1.5 focus:outline-none focus:ring-1 focus:ring-emerald-500/40 cursor-pointer"
                >
                  <option value={7}>Last 7 days</option>
                  <option value={30}>Last 30 days</option>
                  <option value={90}>Last 90 days</option>
                  <option value={365}>Last 1 year</option>
                  <option value={0}>All time (No date limit)</option>
                </select>
                {gmailStatus.syncStatus === "EXPIRED" && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={syncingGmail}
                    onClick={handleGoogleOAuthConnect}
                    className="gap-1.5 border-amber-500/40 text-amber-400 hover:bg-amber-500/10 text-xs shadow-sm"
                  >
                    <RefreshCw size={12} />
                    <span>Reconnect Google</span>
                  </Button>
                )}
                <Button
                  variant="primary"
                  size="sm"
                  disabled={syncingGmail}
                  onClick={handleSyncGmail}
                  className="gap-1.5 shadow-sm font-semibold"
                >
                  <RefreshCw size={12} className={syncingGmail ? "animate-spin" : ""} />
                  <span>{syncingGmail ? "Scanning Statements..." : "Sync Bank Statements Now"}</span>
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={syncingGmail}
                  onClick={handleDisconnectGmail}
                  className="text-rose-400 hover:text-rose-300 hover:border-rose-500/40"
                >
                  Disconnect
                </Button>
              </div>
            </div>

            {gmailStatus.passwordHintsCount > 0 && (
              <div className="text-[11px] text-emerald-400/90 flex items-center gap-1.5 pt-1 border-t border-[var(--app-border-subtle)]">
                <KeyRound size={12} />
                <span>{gmailStatus.passwordHintsCount} encrypted statement decryption hint(s) stored</span>
              </div>
            )}
          </div>

          {(() => {
            const jobStats = gmailStatus?.latestJob?.stats;
            const jobStatus = gmailStatus?.latestJob?.status;
            const displayResult =
              lastSyncResult ||
              ((jobStatus === "COMPLETED" || jobStatus === "PARTIAL") && jobStats
                ? {
                    statementsCount: jobStats.statementsCount ?? 0,
                    transactionsExtracted:
                      jobStats.transactionsExtracted ??
                      jobStats.transactionsImported ??
                      jobStats.duplicatesSkipped ??
                      0,
                    transactionsImported: jobStats.transactionsImported,
                    duplicatesSkipped: jobStats.duplicatesSkipped,
                    accountsCreated: Array.isArray(jobStats.accountsCreated) ? jobStats.accountsCreated : [],
                    failedCount: jobStats.failedCount ?? 0,
                    status: jobStatus,
                    error: gmailStatus?.latestJob?.error_message || undefined,
                  }
                : null);

            if (!displayResult) return null;

            const hasWarnings = displayResult.status === "PARTIAL" || (displayResult.failedCount || 0) > 0;

            return (
              <div
                className={`p-3.5 rounded-xl border text-xs space-y-2 animate-in fade-in duration-200 ${
                  hasWarnings ? "border-amber-500/30 bg-amber-500/5" : "border-emerald-500/20 bg-emerald-500/5"
                }`}
              >
                <div
                  className={`font-semibold flex items-center gap-1.5 ${
                    hasWarnings ? "text-amber-800 dark:text-amber-400" : "text-emerald-700 dark:text-emerald-400"
                  }`}
                >
                  {hasWarnings ? <AlertTriangle size={14} /> : <CheckCircle2 size={14} />}
                  <span>
                    {hasWarnings ? "Discovery & Ingestion Completed with Warnings" : "Discovery & Ingestion Completed"}
                  </span>
                </div>
                <div className="text-[11px] text-[var(--app-fg-muted)] space-y-1">
                  {"messagesScanned" in displayResult && displayResult.messagesScanned !== undefined && (
                    <div>Messages matched in Gmail: <strong>{displayResult.messagesScanned}</strong></div>
                  )}
                  <div>
                    Found and processed: <strong>{displayResult.statementsCount}</strong> bank statement(s)
                    {"casStatementsCount" in displayResult && (displayResult.casStatementsCount || 0) > 0 ? (
                      <> &amp; <strong>{displayResult.casStatementsCount}</strong> CAS / investment statement(s)</>
                    ) : null}
                  </div>
                  {(displayResult.failedCount || 0) > 0 && (
                    <div className="text-amber-800 dark:text-amber-400 font-medium">
                      Failed to parse: <strong>{displayResult.failedCount}</strong> statement(s)
                      {displayResult.error ? ` — ${displayResult.error}` : ""}
                    </div>
                  )}
                  {"skippedNonFinancial" in displayResult && (displayResult.skippedNonFinancial || 0) > 0 && (
                    <div className="text-amber-800 dark:text-amber-400">
                      Skipped <strong>{displayResult.skippedNonFinancial}</strong> non-statement or unreadable attachment(s).
                    </div>
                  )}
                  <div>
                    Extracted: <strong>{displayResult.transactionsExtracted}</strong> transaction(s){" "}
                    {displayResult.transactionsImported !== undefined && (
                      <span className="text-[var(--app-fg-muted)] font-normal">
                        ({displayResult.transactionsImported} new imported
                        {displayResult.duplicatesSkipped ? `, ${displayResult.duplicatesSkipped} verified duplicates` : ""})
                      </span>
                    )}
                  </div>
                  {displayResult.accountsCreated && displayResult.accountsCreated.length > 0 && (
                    <div className="text-emerald-800 dark:text-emerald-300 font-semibold flex items-center flex-wrap gap-1.5 mt-1.5 p-2 rounded-lg bg-emerald-500/10 border border-emerald-500/20">
                      <Landmark size={14} className="text-emerald-700 dark:text-emerald-400 flex-shrink-0" />
                      <span>Auto-created account cards:</span>
                      {displayResult.accountsCreated.map((accName: string) => (
                        <span
                          key={accName}
                          className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-emerald-500/15 border border-emerald-500/30 text-[11px]"
                        >
                          <BankLogo name={accName} size={14} />
                          <span>{accName}</span>
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            );
          })()}

          {pendingAttachments && pendingAttachments.passwordRequiredCount > 0 && (
            <div className="p-3.5 rounded-xl border border-amber-500/30 bg-amber-500/10 text-xs flex items-center justify-between flex-wrap gap-3">
              <div className="space-y-0.5">
                <div className="font-semibold text-amber-800 dark:text-amber-300 flex items-center gap-1.5">
                  <Lock size={13} />
                  <span>
                    {pendingAttachments.passwordRequiredCount} encrypted statement(s) waiting for password
                  </span>
                </div>
                <div className="text-[11px] text-[var(--app-fg-muted)] flex items-center flex-wrap gap-1.5">
                  <span>Detected source(s):</span>
                  {(pendingAttachments.banksRequiringPassword || []).length > 0 ? (
                    (pendingAttachments.banksRequiringPassword || []).map((b) => (
                      <span
                        key={b}
                        className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-500/30 font-medium"
                      >
                        <BankLogo name={b} size={13} />
                        <span>{b.replace(/_/g, " ")}</span>
                      </span>
                    ))
                  ) : (
                    <span>BANK</span>
                  )}
                </div>
              </div>
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  const pendingItems = (pendingAttachments?.items || []) as Array<{
                    filename?: string;
                    file_name?: string;
                    bank_name?: string;
                    detected_bank?: string;
                    error_code?: string;
                  }>;
                  const detectedFilesMap: Record<string, string[]> = {};
                  for (const it of pendingItems) {
                    if (it.error_code === "PASSWORD_REQUIRED" || it.error_code === "PASSWORD_INCORRECT") {
                      const k = it.bank_name || it.detected_bank || "BANK";
                      const fn = it.filename || it.file_name;
                      if (fn) {
                        if (!detectedFilesMap[k]) detectedFilesMap[k] = [];
                        if (!detectedFilesMap[k].includes(fn)) detectedFilesMap[k].push(fn);
                      }
                    }
                  }
                  onOpenPasswordUnlock({
                    banks: pendingAttachments.banksRequiringPassword?.length
                      ? pendingAttachments.banksRequiringPassword
                      : ["BANK"],
                    hints: pendingAttachments.passwordHints || {},
                    detectedFiles: detectedFilesMap,
                  });
                }}
                className="border-amber-500/40 text-amber-800 dark:text-amber-300 hover:bg-amber-500/20 text-xs"
              >
                <KeyRound size={12} className="mr-1.5" />
                <span>Unlock Pending Statements</span>
              </Button>
            </div>
          )}
        </div>
      ) : (
        <div className="flex items-center justify-between flex-wrap gap-2.5 text-xs">
          <div className="text-[11px] text-[var(--app-fg-muted)] flex items-center gap-2 flex-wrap">
            <div className="flex items-center -space-x-1.5">
              {["SBI", "HDFC", "ICICI", "Axis", "Kotak", "Indian Bank"].map((bankName) => (
                <div key={bankName} className="ring-1 ring-[var(--app-card)] rounded-md">
                  <BankLogo name={bankName} size={16} />
                </div>
              ))}
            </div>
            <span>Supports SBI, HDFC, ICICI, Axis, Kotak, PNB &amp; more</span>
          </div>
          <Button
            variant="primary"
            size="xs"
            onClick={handleGoogleOAuthConnect}
            className="gap-1.5 font-semibold"
          >
            <span>Connect with Google</span>
          </Button>
        </div>
      )}
    </CompactIntegrationCard>
  );
}
