"use client";

import React, { useCallback, useEffect, useState } from "react";
import { RefreshCw, AlertTriangle, CheckCircle2, Clock } from "lucide-react";
import { Card } from "@/components/ui/Card";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { EmptyState } from "@/components/ui/EmptyState";
import { Skeleton } from "@/components/ui/Skeleton";
import { extractApiErrorMessage, readJsonSafe } from "@/utils/apiClient";

export interface NotificationPreferencesState {
  in_app_enabled: boolean;
  email_enabled: boolean;
  cc_due_days_before: number;
  cc_utilization_threshold_pct: number;
  emi_due_days_before: number;
  insurance_renewal_days_before: number;
  fd_maturity_days_before: number;
  document_expiry_days_before: number;
  missed_payment_alerts: boolean;
  weekly_digest: boolean;
}

export interface AutomationRecentJob {
  id: string;
  job_type: string;
  status: string;
}

export interface OutboxJobItem {
  id: string;
  job_type: string;
  status: string;
  attempts?: number;
  max_attempts?: number;
  last_error?: string | null;
  error_message?: string | null;
  created_at?: string;
  updated_at?: string;
}

interface SettingsIntegrationsHeaderProps {
  gmailConnected: boolean;
  zerodhaConnected: boolean;
  zerodhaConfigured: boolean;
  binanceConnected: boolean;
  binanceAssetsCount: number;
  telegramLinked: boolean;
  recentJobs?: AutomationRecentJob[];
  notifPrefs: NotificationPreferencesState;
  savingNotifPrefs: boolean;
  onChangeNotifPrefs: (updater: (prev: NotificationPreferencesState) => NotificationPreferencesState) => void;
  onSaveNotifPrefs: () => void | Promise<void>;
}

function clampInt(raw: string, min: number, max: number, fallback: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function SettingsIntegrationsHeader({
  gmailConnected,
  zerodhaConnected,
  zerodhaConfigured,
  binanceConnected,
  binanceAssetsCount,
  telegramLinked,
  recentJobs,
  notifPrefs,
  savingNotifPrefs,
  onChangeNotifPrefs,
  onSaveNotifPrefs,
}: SettingsIntegrationsHeaderProps) {
  const anyConnected = gmailConnected || zerodhaConnected || binanceConnected || telegramLinked;
  const [outboxJobs, setOutboxJobs] = useState<OutboxJobItem[]>([]);
  const [outboxSummary, setOutboxSummary] = useState<{
    queued: number;
    processing: number;
    failed: number;
    deadLetter: number;
    completed: number;
  } | null>(null);
  const [loadingOutbox, setLoadingOutbox] = useState(true);
  const [outboxNotice, setOutboxNotice] = useState<string | null>(null);
  const [retryingJobId, setRetryingJobId] = useState<string | null>(null);

  const loadOutboxStatus = useCallback(async () => {
    setLoadingOutbox(true);
    setOutboxNotice(null);
    try {
      const res = await fetch("/api/v1/jobs/outbox?scope=user&limit=25");
      const json = await readJsonSafe<{
        success?: boolean;
        data?: {
          outboxJobs?: OutboxJobItem[];
          jobs?: OutboxJobItem[];
          summary?: {
            queued?: number;
            pending?: number;
            processing?: number;
            failed?: number;
            deadLetter?: number;
            completed?: number;
          };
        };
        jobs?: OutboxJobItem[];
      }>(res);

      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          setOutboxNotice("Sign in to inspect your background job queue.");
        } else {
          setOutboxNotice(extractApiErrorMessage(json, "Could not load background job queue."));
        }
        return;
      }

      const jobs = json?.data?.outboxJobs || json?.data?.jobs || json?.jobs || [];
      setOutboxJobs(Array.isArray(jobs) ? jobs : []);
      if (json?.data?.summary) {
        setOutboxSummary({
          queued: Number(json.data.summary.queued ?? json.data.summary.pending ?? 0),
          processing: Number(json.data.summary.processing ?? 0),
          failed: Number(json.data.summary.failed ?? 0),
          deadLetter: Number(json.data.summary.deadLetter ?? 0),
          completed: Number(json.data.summary.completed ?? 0),
        });
      }
    } catch {
      setOutboxNotice("Network error while checking background job queue.");
    } finally {
      setLoadingOutbox(false);
    }
  }, []);

  useEffect(() => {
    const t = setTimeout(() => {
      void loadOutboxStatus();
    }, 0);
    return () => clearTimeout(t);
  }, [loadOutboxStatus]);

  const handleRetryOutboxJob = async (jobId: string) => {
    if (retryingJobId) return;
    setRetryingJobId(jobId);
    setOutboxNotice(null);
    try {
      const res = await fetch("/api/v1/jobs/outbox", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "retry", jobId }),
      });
      const json = await readJsonSafe<{ success?: boolean }>(res);
      if (!res.ok || json?.success === false) {
        setOutboxNotice(extractApiErrorMessage(json, "Failed to requeue background job."));
        return;
      }
      await loadOutboxStatus();
    } catch {
      setOutboxNotice("Network error while retrying background job.");
    } finally {
      setRetryingJobId(null);
    }
  };

  const dlqCount =
    outboxSummary?.deadLetter ??
    outboxJobs.filter((j) => j.status === "DEAD_LETTER" || j.status === "FAILED").length;

  return (
    <>
      <Card className="p-5 sm:p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-[var(--app-border-subtle)]">
          <div>
            <h2 className="text-sm font-bold text-[var(--app-fg)]">Integration Health Centre</h2>
            <p className="text-xs text-[var(--app-muted)]">
              Read-only permission posture, token health, recent sync jobs, and notification schedules. Never exposes raw tokens.
            </p>
          </div>
          <Badge variant={anyConnected ? "emerald" : "neutral"} size="xs">
            {anyConnected ? "READ-ONLY POLICY ENFORCED" : "NO INTEGRATIONS CONNECTED"}
          </Badge>
        </div>
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
          <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
            <div className="text-[11px] text-[var(--app-muted)]">Gmail OAuth</div>
            <div className="font-bold mt-0.5 text-[var(--app-fg)]">
              {gmailConnected ? "Connected (Read-Only)" : "Not Connected"}
            </div>
          </div>
          <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
            <div className="text-[11px] text-[var(--app-muted)]">Zerodha Kite</div>
            <div className="font-bold mt-0.5 text-[var(--app-fg)]">
              {zerodhaConnected
                ? "Connected (Daily 6 AM IST Expiry)"
                : zerodhaConfigured
                  ? "Credentials Saved"
                  : "Disconnected"}
            </div>
          </div>
          <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
            <div className="text-[11px] text-[var(--app-muted)]">Binance Spot</div>
            <div className="font-bold mt-0.5 text-[var(--app-fg)]">
              {binanceConnected ? `Connected (${binanceAssetsCount} assets)` : "Disconnected"}
            </div>
          </div>
          <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
            <div className="text-[11px] text-[var(--app-muted)]">Telegram Bot</div>
            <div className="font-bold mt-0.5 text-[var(--app-fg)]">
              {telegramLinked ? "Linked" : "Not Linked"}
            </div>
          </div>
        </div>
        {Array.isArray(recentJobs) && recentJobs.length > 0 && (
          <div className="space-y-1.5 pt-1">
            <div className="text-[10px] font-mono uppercase text-[var(--app-muted)]">
              Recent Automation &amp; Sync Runs
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {recentJobs.slice(0, 6).map((j) => (
                <div
                  key={j.id}
                  className="px-3 py-2 rounded-lg border border-[var(--app-border-subtle)] bg-[var(--app-bg)] text-[11px] flex items-center justify-between gap-2"
                >
                  <span className="font-mono truncate">{j.job_type}</span>
                  <Badge variant={j.status === "COMPLETED" || j.status === "SUCCESS" ? "emerald" : "warning"} size="xs">
                    {j.status}
                  </Badge>
                </div>
              ))}
            </div>
          </div>
        )}
      </Card>

      <Card className="p-5 sm:p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[var(--app-border-subtle)]">
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-bold text-[var(--app-fg)]">Background Jobs &amp; Dead-Letter Queue</h2>
              <Badge variant={dlqCount > 0 ? "rose" : "emerald"} size="xs">
                {dlqCount > 0 ? `${dlqCount} Attention Needed` : "Queue Healthy"}
              </Badge>
            </div>
            <p className="text-xs text-[var(--app-muted)]">
              Inspect queued, failed, and dead-letter background jobs and trigger safe retries.
            </p>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            icon={<RefreshCw size={12} />}
            loading={loadingOutbox}
            onClick={() => void loadOutboxStatus()}
          >
            Refresh Queue
          </Button>
        </div>

        {outboxSummary && (
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-xs">
            <div className="p-2.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
              <div className="text-[10px] font-mono text-[var(--app-muted)]">QUEUED / ACTIVE</div>
              <div className="font-bold font-mono mt-0.5">{outboxSummary.queued + outboxSummary.processing}</div>
            </div>
            <div className="p-2.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
              <div className="text-[10px] font-mono text-[var(--app-muted)]">COMPLETED</div>
              <div className="font-bold font-mono text-emerald-500 mt-0.5">{outboxSummary.completed}</div>
            </div>
            <div className="p-2.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
              <div className="text-[10px] font-mono text-[var(--app-muted)]">FAILED</div>
              <div className="font-bold font-mono text-amber-500 mt-0.5">{outboxSummary.failed}</div>
            </div>
            <div className="p-2.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
              <div className="text-[10px] font-mono text-[var(--app-muted)]">DEAD LETTER</div>
              <div className="font-bold font-mono text-rose-500 mt-0.5">{outboxSummary.deadLetter}</div>
            </div>
          </div>
        )}

        {outboxNotice && (
          <div className="p-3 rounded-xl border border-amber-500/25 bg-amber-500/10 text-xs text-amber-700 dark:text-amber-300 flex items-center gap-2">
            <AlertTriangle size={14} className="shrink-0" />
            <span>{outboxNotice}</span>
          </div>
        )}

        {loadingOutbox ? (
          <div className="space-y-2" aria-busy="true">
            <Skeleton className="h-10 w-full rounded-xl" />
            <Skeleton className="h-10 w-full rounded-xl" />
          </div>
        ) : outboxJobs.length === 0 ? (
          <EmptyState
            compact
            headingLevel="h3"
            icon={<CheckCircle2 size={20} className="text-emerald-500" />}
            title="No Failed or Queued Outbox Jobs"
            description="Async statement parsing, cache sync, and notification jobs have all drained cleanly."
          />
        ) : (
          <div className="divide-y divide-[var(--app-border-subtle)] rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)] overflow-hidden">
            {outboxJobs.slice(0, 12).map((job) => {
              const isRetryable = job.status === "FAILED" || job.status === "DEAD_LETTER";
              return (
                <div
                  key={job.id}
                  className="px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      {isRetryable ? (
                        <AlertTriangle size={13} className="text-rose-400 shrink-0" />
                      ) : (
                        <Clock size={13} className="text-emerald-400 shrink-0" />
                      )}
                      <span className="font-mono font-semibold truncate">{job.job_type}</span>
                      <Badge
                        variant={
                          job.status === "COMPLETED"
                            ? "emerald"
                            : isRetryable
                              ? "rose"
                              : "amber"
                        }
                        size="xs"
                      >
                        {job.status}
                      </Badge>
                    </div>
                    {(job.last_error || job.error_message) && (
                      <div className="text-[11px] text-rose-400 mt-0.5 truncate max-w-xl">
                        {job.last_error || job.error_message}
                      </div>
                    )}
                  </div>
                  {isRetryable && (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      loading={retryingJobId === job.id}
                      icon={<RefreshCw size={11} />}
                      onClick={() => void handleRetryOutboxJob(job.id)}
                    >
                      Retry Job
                    </Button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </Card>

      <Card className="p-5 sm:p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[var(--app-border-subtle)]">
          <div>
            <h2 className="text-sm font-bold text-[var(--app-fg)]">Alert &amp; Reminder Preferences</h2>
            <p className="text-xs text-[var(--app-muted)]">
              Configure lead days and thresholds for CC due, EMI, FD maturity, insurance renewal, and vault expiry alerts.
            </p>
          </div>
          <Button type="button" variant="primary" size="xs" loading={savingNotifPrefs} onClick={() => void onSaveNotifPrefs()}>
            Save Alert Rules
          </Button>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3 text-xs">
          <label className="space-y-1">
            <span className="text-[11px] text-[var(--app-muted)] block">CC Due Lead (Days)</span>
            <input
              type="number"
              min={1}
              max={30}
              value={notifPrefs.cc_due_days_before}
              onChange={(e) =>
                onChangeNotifPrefs((p) => ({
                  ...p,
                  cc_due_days_before: clampInt(e.target.value, 1, 30, 5),
                }))
              }
              className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] font-mono"
            />
          </label>
          <label className="space-y-1">
            <span className="text-[11px] text-[var(--app-muted)] block">CC Util Alert (%)</span>
            <input
              type="number"
              min={5}
              max={100}
              value={notifPrefs.cc_utilization_threshold_pct}
              onChange={(e) =>
                onChangeNotifPrefs((p) => ({
                  ...p,
                  cc_utilization_threshold_pct: clampInt(e.target.value, 5, 100, 30),
                }))
              }
              className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] font-mono"
            />
          </label>
          <label className="space-y-1">
            <span className="text-[11px] text-[var(--app-muted)] block">EMI Lead (Days)</span>
            <input
              type="number"
              min={1}
              max={30}
              value={notifPrefs.emi_due_days_before}
              onChange={(e) =>
                onChangeNotifPrefs((p) => ({
                  ...p,
                  emi_due_days_before: clampInt(e.target.value, 1, 30, 3),
                }))
              }
              className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] font-mono"
            />
          </label>
          <label className="space-y-1">
            <span className="text-[11px] text-[var(--app-muted)] block">FD Maturity (Days)</span>
            <input
              type="number"
              min={1}
              max={90}
              value={notifPrefs.fd_maturity_days_before}
              onChange={(e) =>
                onChangeNotifPrefs((p) => ({
                  ...p,
                  fd_maturity_days_before: clampInt(e.target.value, 1, 90, 14),
                }))
              }
              className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] font-mono"
            />
          </label>
          <label className="space-y-1">
            <span className="text-[11px] text-[var(--app-muted)] block">Insurance/Doc (Days)</span>
            <input
              type="number"
              min={1}
              max={90}
              value={notifPrefs.insurance_renewal_days_before}
              onChange={(e) =>
                onChangeNotifPrefs((p) => ({
                  ...p,
                  insurance_renewal_days_before: clampInt(e.target.value, 1, 90, 30),
                }))
              }
              className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] font-mono"
            />
          </label>
        </div>
        <div className="flex flex-wrap gap-4 text-xs pt-1">
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={notifPrefs.in_app_enabled}
              onChange={(e) => onChangeNotifPrefs((p) => ({ ...p, in_app_enabled: e.target.checked }))}
            />
            <span>In-App Bell Alerts</span>
          </label>
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={notifPrefs.missed_payment_alerts}
              onChange={(e) => onChangeNotifPrefs((p) => ({ ...p, missed_payment_alerts: e.target.checked }))}
            />
            <span>Missed Payment &amp; Overdue Alerts</span>
          </label>
        </div>
      </Card>
    </>
  );
}
