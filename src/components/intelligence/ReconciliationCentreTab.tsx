"use client";

import React, { memo, useCallback, useEffect, useState } from "react";
import { CheckCircle2, XCircle, RefreshCw, History, FileText } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { Skeleton } from "@/components/ui/Skeleton";
import { formatINRClean } from "@/utils/money";
import { extractApiErrorMessage, readJsonSafe } from "@/utils/apiClient";

export interface ReconciliationIssueItem {
  id: string;
  issue_type: string;
  severity: string;
  source_module: string;
  title: string;
  description: string;
  suggested_resolution: string;
  status: string;
  confidence_score?: number | null;
  difference_amount?: number | null;
  source_document?: string | null;
  suggested_correction?: Record<string, unknown> | null;
  resolution_note?: string | null;
  created_at?: string;
}

export interface ReconciliationEventItem {
  id: string;
  issue_id: string;
  event_type: string;
  previous_status?: string | null;
  new_status?: string | null;
  actor_role?: string | null;
  note?: string | null;
  created_at: string;
}

interface ReconciliationCentreTabProps {
  initialIssues?: ReconciliationIssueItem[];
  onRefreshParent?: () => void;
}

export const ReconciliationCentreTab = memo(function ReconciliationCentreTab({
  initialIssues,
  onRefreshParent,
}: ReconciliationCentreTabProps) {
  const [issues, setIssues] = useState<ReconciliationIssueItem[]>(initialIssues || []);
  const [events, setEvents] = useState<ReconciliationEventItem[]>([]);
  const [loading, setLoading] = useState(!initialIssues);
  const [refreshing, setRefreshing] = useState(false);
  const [actingId, setActingId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadIssues = useCallback(async (triggerRefresh = false) => {
    if (triggerRefresh) setRefreshing(true);
    else setLoading(true);
    setErrorMsg(null);
    try {
      const res = triggerRefresh
        ? await fetch("/api/v1/reconciliation/issues", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "REFRESH" }),
          })
        : await fetch("/api/v1/reconciliation/issues");

      const json = await readJsonSafe<{
        success?: boolean;
        data?: { issues?: ReconciliationIssueItem[]; events?: ReconciliationEventItem[] };
      }>(res);
      if (!res.ok || !json?.success) {
        setErrorMsg(extractApiErrorMessage(json, "Could not load reconciliation issues."));
        return;
      }
      setIssues(json.data?.issues || []);
      setEvents(json.data?.events || []);
    } catch {
      setErrorMsg("Network error loading reconciliation issues.");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    if (initialIssues) return;
    const t = setTimeout(() => {
      void loadIssues(false);
    }, 0);
    return () => clearTimeout(t);
  }, [initialIssues, loadIssues]);

  const handleAction = async (issueId: string, action: "APPROVE" | "RESOLVE" | "DISMISS") => {
    if (actingId) return;
    setActingId(issueId);
    setErrorMsg(null);
    try {
      const res = await fetch("/api/v1/reconciliation/issues", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ issueId, action }),
      });
      const json = await readJsonSafe<{ success?: boolean }>(res);
      if (!res.ok || !json?.success) {
        setErrorMsg(extractApiErrorMessage(json, `Failed to ${action.toLowerCase()} issue.`));
        return;
      }
      await loadIssues(false);
      onRefreshParent?.();
    } catch {
      setErrorMsg("Network error updating reconciliation issue.");
    } finally {
      setActingId(null);
    }
  };

  const resolveDiffAmount = (iss: ReconciliationIssueItem): number | null => {
    if (typeof iss.difference_amount === "number" && Number.isFinite(iss.difference_amount)) {
      return iss.difference_amount;
    }
    const corr = iss.suggested_correction;
    if (corr && typeof corr === "object") {
      const raw = corr.difference ?? corr.delta;
      if (typeof raw === "number" && Number.isFinite(raw)) return raw;
    }
    return null;
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-[var(--app-muted)]">
          Detected ledger/statement/holding discrepancies, match confidence, suggested corrections, and audit resolution history.
        </span>
        <Button
          size="xs"
          variant="ghost"
          loading={refreshing}
          icon={<RefreshCw size={12} />}
          onClick={() => void loadIssues(true)}
        >
          Re-scan
        </Button>
      </div>

      {errorMsg && (
        <div className="p-3 rounded-xl border border-rose-500/30 bg-rose-500/10 text-xs text-rose-400">
          {errorMsg}
        </div>
      )}

      {loading ? (
        <div className="space-y-2" aria-busy="true">
          <Skeleton className="h-20 rounded-xl" />
          <Skeleton className="h-20 rounded-xl" />
        </div>
      ) : issues.length === 0 ? (
        <div className="p-4 rounded-xl border border-emerald-500/20 bg-emerald-500/5 text-xs text-emerald-700 dark:text-emerald-300 flex items-center gap-2">
          <CheckCircle2 size={15} />
          <span>All scanned statements, market quotes, and transactions appear reconciled.</span>
        </div>
      ) : (
        <div className="space-y-2.5">
          {issues.map((iss) => {
            const diffAmt = resolveDiffAmount(iss);
            const confidencePct =
              typeof iss.confidence_score === "number" && Number.isFinite(iss.confidence_score)
                ? Math.round(iss.confidence_score * 100)
                : null;
            return (
              <div
                key={iss.id}
                className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)] flex flex-col sm:flex-row sm:items-start justify-between gap-3"
              >
                <div className="space-y-1 min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-[var(--app-fg)]">
                    <Badge
                      variant={iss.severity === "HIGH" || iss.severity === "CRITICAL" ? "rose" : "amber"}
                      size="xs"
                    >
                      {iss.severity}
                    </Badge>
                    <span>{iss.title}</span>
                    <span className="text-[10px] font-mono text-[var(--app-muted)]">[{iss.status}]</span>
                    {confidencePct !== null && (
                      <Badge variant="sky" size="xs">
                        {confidencePct}% confidence
                      </Badge>
                    )}
                    {diffAmt !== null && (
                      <Badge variant="neutral" size="xs">
                        Diff: {formatINRClean(diffAmt)}
                      </Badge>
                    )}
                  </div>
                  <p className="text-[11px] text-[var(--app-muted)]">{iss.description}</p>
                  <p className="text-[11px] text-[var(--app-accent)]">{iss.suggested_resolution}</p>
                  {(iss.source_document || iss.suggested_correction) && (
                    <div className="flex flex-wrap items-center gap-2 pt-1 text-[10px] font-mono text-[var(--app-muted)]">
                      {iss.source_document && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-[var(--app-border-subtle)] bg-[var(--app-card)]">
                          <FileText size={10} />
                          Source: {iss.source_document}
                        </span>
                      )}
                      {iss.suggested_correction && (
                        <span className="px-2 py-0.5 rounded border border-[var(--app-border-subtle)] bg-[var(--app-card)] truncate max-w-md">
                          Suggested: {JSON.stringify(iss.suggested_correction)}
                        </span>
                      )}
                    </div>
                  )}
                </div>

                {iss.status === "OPEN" && (
                  <div className="flex items-center gap-1.5 shrink-0">
                    <Button
                      size="xs"
                      variant="outline"
                      loading={actingId === iss.id}
                      icon={<CheckCircle2 size={12} />}
                      onClick={() => void handleAction(iss.id, "APPROVE")}
                    >
                      Approve
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      loading={actingId === iss.id}
                      icon={<XCircle size={12} />}
                      onClick={() => void handleAction(iss.id, "DISMISS")}
                    >
                      Dismiss
                    </Button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Reconciliation Issue Resolution History */}
      {events.length > 0 && (
        <div className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)] space-y-2">
          <div className="flex items-center gap-1.5 text-xs font-bold text-[var(--app-fg)]">
            <History size={13} className="text-emerald-500" />
            <span>Resolution Audit History ({events.length})</span>
          </div>
          <div className="divide-y divide-[var(--app-border-subtle)] max-h-48 overflow-y-auto pr-1">
            {events.slice(0, 20).map((ev) => (
              <div key={ev.id} className="py-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px]">
                <div className="font-mono text-[var(--app-fg)]">
                  <span className="font-bold">{ev.event_type}</span>{" "}
                  {ev.previous_status && ev.new_status ? `(${ev.previous_status} → ${ev.new_status})` : ""}
                  {ev.note ? ` · ${ev.note}` : ""}
                </div>
                <span className="text-[10px] font-mono text-[var(--app-muted)]">
                  {new Date(ev.created_at).toLocaleString()}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
});
