import { supabaseAdmin } from "@/utils/supabase/admin";
import { logger } from "@/utils/logger";

const SETTLED_JOB_STATUSES = new Set(["RECONCILED", "COMPLETED", "IMPORTED", "PARSED"]);

export interface AttachmentJobLike {
  id?: string | null;
  message_id?: string | null;
  filename?: string | null;
  file_name?: string | null;
  file_hash?: string | null;
  bank_name?: string | null;
  detected_bank?: string | null;
  status?: string | null;
  error_code?: string | null;
  error_message?: string | null;
  metadata?: unknown;
  updated_at?: string | null;
}

function isSettledAttachmentRow(row: AttachmentJobLike): boolean {
  const status = String(row.status || "").toUpperCase();
  if (SETTLED_JOB_STATUSES.has(status)) return true;
  const meta = row.metadata && typeof row.metadata === "object" ? (row.metadata as Record<string, unknown>) : {};
  if (meta.dismissed === true) return true;
  const errCode = String(row.error_code || "").toUpperCase();
  return errCode === "DISMISSED";
}

/**
 * Deduplicates attachment job rows newest-first by `(message_id, filename)` and `file_hash`
 * so a newer RECONCILED/IMPORTED/PARSED/DISMISSED run supersedes older FAILED/PASSWORD_REQUIRED
 * rows created by rotating Gmail attachment IDs or duplicate deliveries.
 */
export function deduplicateAttachmentJobRows<T extends AttachmentJobLike>(rows: T[]): T[] {
  if (!Array.isArray(rows) || rows.length === 0) return [];

  const sorted = rows
    .map((row, idx) => ({
      row,
      idx,
      ts: row?.updated_at ? Date.parse(String(row.updated_at)) : NaN,
    }))
    .sort((a, b) => {
      const aOk = Number.isFinite(a.ts);
      const bOk = Number.isFinite(b.ts);
      if (aOk && bOk && a.ts !== b.ts) return b.ts - a.ts;
      return a.idx - b.idx;
    });

  const settledFileHashes = new Set<string>();
  const settledMsgFiles = new Set<string>();
  for (const { row } of sorted) {
    if (!isSettledAttachmentRow(row)) continue;
    const hash = String(row.file_hash || "").trim();
    if (hash) settledFileHashes.add(hash);
    const msgId = String(row.message_id || "").trim();
    const fnLower = String(row.filename || row.file_name || "").trim().toLowerCase();
    if (msgId && fnLower) {
      settledMsgFiles.add(`${msgId}::fn:${fnLower}`);
    }
  }

  const seenMsgFiles = new Set<string>();
  const seenHashes = new Set<string>();
  const deduped: T[] = [];

  for (const { row } of sorted) {
    const msgId = String(row.message_id || "").trim();
    const fnLower = String(row.filename || row.file_name || "").trim().toLowerCase();
    const hash = String(row.file_hash || "").trim();

    if (hash && settledFileHashes.has(hash) && !isSettledAttachmentRow(row)) {
      continue;
    }
    if (msgId && fnLower && settledMsgFiles.has(`${msgId}::fn:${fnLower}`) && !isSettledAttachmentRow(row)) {
      continue;
    }

    if (msgId && fnLower) {
      const msgFnKey = `${msgId}::fn:${fnLower}`;
      if (seenMsgFiles.has(msgFnKey)) continue;
      seenMsgFiles.add(msgFnKey);
    }
    if (hash) {
      if (seenHashes.has(hash)) continue;
      seenHashes.add(hash);
    }

    deduped.push(row);
  }

  return deduped;
}

/**
 * Settles older FAILED/PASSWORD_REQUIRED/RETRY_PENDING rows in `statement_attachment_jobs`
 * that match the same `(message_id, filename)` or `file_hash` when a statement is unlocked,
 * reconciled, or manually uploaded.
 */
export async function settlePriorAttachmentJobs(params: {
  userId: string;
  messageId?: string | null;
  filename?: string | null;
  fileHash?: string | null;
  statementId?: string | null;
  status?: "RECONCILED" | "PARSED" | "IMPORTED";
}): Promise<void> {
  const { userId, messageId, filename, fileHash, statementId, status = "RECONCILED" } = params;
  if (!userId) return;

  const cleanMsgId = String(messageId || "").trim();
  const cleanFilename = String(filename || "").trim();
  const cleanHash = String(fileHash || "").trim();
  if (!cleanHash && !(cleanMsgId && cleanFilename)) return;

  try {
    const table = supabaseAdmin.from("statement_attachment_jobs");
    if (!table || typeof table.update !== "function") return;

    const nowIso = new Date().toISOString();
    const patchPayload: Record<string, unknown> = {
      status,
      error_code: null,
      error_message: null,
      updated_at: nowIso,
    };
    if (statementId) {
      patchPayload.statement_id = statementId;
    }

    const runScopedUpdate = async (applyFilter: (q: Record<string, unknown>) => unknown) => {
      const base = table.update(patchPayload) as unknown as Record<string, unknown> | null;
      if (!base || typeof base.eq !== "function") return;
      const scoped = (base.eq as (c: string, v: string) => Record<string, unknown> | null)("user_id", userId);
      if (!scoped) return;
      const filtered = applyFilter(scoped);
      if (filtered && typeof (filtered as PromiseLike<unknown>).then === "function") {
        await (filtered as PromiseLike<unknown>);
      }
    };

    if (cleanMsgId && cleanFilename) {
      await runScopedUpdate((q) => {
        if (typeof q.eq !== "function") return q;
        const q1 = (q.eq as (c: string, v: string) => Record<string, unknown>)("message_id", cleanMsgId);
        if (!q1 || typeof q1.eq !== "function") return q1;
        const q2 = (q1.eq as (c: string, v: string) => Record<string, unknown>)("filename", cleanFilename);
        if (q2 && typeof q2.in === "function") {
          return (q2.in as (c: string, v: string[]) => unknown)("status", [
            "FAILED",
            "RETRY_PENDING",
            "PASSWORD_REQUIRED",
            "PENDING",
          ]);
        }
        return q2;
      });
    }

    if (cleanHash) {
      await runScopedUpdate((q) => {
        if (typeof q.eq !== "function") return q;
        const q1 = (q.eq as (c: string, v: string) => Record<string, unknown>)("file_hash", cleanHash);
        if (q1 && typeof q1.in === "function") {
          return (q1.in as (c: string, v: string[]) => unknown)("status", [
            "FAILED",
            "RETRY_PENDING",
            "PASSWORD_REQUIRED",
            "PENDING",
          ]);
        }
        return q1;
      });
    }
  } catch (err) {
    logger.warn("Non-fatal error settling prior attachment jobs", "GmailService", {
      userId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
