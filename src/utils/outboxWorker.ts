import crypto from "crypto";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { logger } from "@/utils/logger";
import { syncUserGmailStatements } from "@/utils/gmail";
import { syncAllZerodhaSections } from "@/utils/zerodha";
import { recordWorkerBatchTelemetry } from "@/utils/telemetry";

export interface OutboxJobRecord {
  id: string;
  user_id: string;
  job_type: string;
  payload: Record<string, unknown> | null;
  priority: number;
  attempts: number;
}

export interface OutboxBatchSummary {
  success: boolean;
  status: "completed" | "partial" | "skipped" | "failed";
  workerId: string;
  correlationId: string;
  recovered: number;
  claimed: number;
  completed: number;
  failed: number;
  errors: string[];
}

export interface ProcessOutboxOptions {
  batchSize?: number;
  leaseSeconds?: number;
  maxPerUser?: number;
  staleThresholdSeconds?: number;
  workerId?: string;
  correlationId?: string;
}

async function dispatchOutboxJob(job: OutboxJobRecord): Promise<Record<string, unknown>> {
  const payload = job.payload && typeof job.payload === "object" ? job.payload : {};

  switch (job.job_type) {
    case "GMAIL_SYNC": {
      const lookbackDays =
        typeof payload.lookbackDays === "number" && payload.lookbackDays > 0
          ? payload.lookbackDays
          : undefined;
      const maxMessages =
        typeof payload.maxMessages === "number" && payload.maxMessages > 0
          ? payload.maxMessages
          : undefined;
      const result = await syncUserGmailStatements(job.user_id, {
        lookbackDays,
        maxMessages,
      });
      if (!result.success) {
        const err = new Error(result.error || "Gmail sync failed") as Error & { retryDelaySeconds?: number };
        if (result.rateLimited && result.retryAfterSeconds) {
          err.retryDelaySeconds = Math.max(30, result.retryAfterSeconds + 5);
        } else if (result.passwordRequired) {
          err.retryDelaySeconds = 300;
        }
        throw err;
      }
      return {
        type: "GMAIL_SYNC",
        statementsCount: result.statementsCount,
        transactionsImported: result.transactionsImported,
      };
    }

    case "PORTFOLIO_SYNC": {
      const syncResult = await syncAllZerodhaSections(job.user_id);
      if (!syncResult.success) {
        throw new Error(syncResult.error || "Portfolio sync failed");
      }
      return {
        type: "PORTFOLIO_SYNC",
        stocksSynced: syncResult.stocksSynced ?? 0,
        mfSynced: syncResult.mfSynced ?? 0,
      };
    }

    case "RECONCILIATION": {
      const lookbackDays =
        typeof payload.lookbackDays === "number" && payload.lookbackDays > 0
          ? Math.min(3650, Math.floor(payload.lookbackDays))
          : 60;
      const { data, error } = await supabaseAdmin.rpc("fn_reconcile_internal_transfers", {
        p_user_id: job.user_id,
        p_lookback_days: lookbackDays,
      });
      if (error) {
        throw new Error(error.message || "Transfer reconciliation failed");
      }
      return {
        type: "RECONCILIATION",
        reconciled: data ?? null,
      };
    }

    default:
      throw new Error(`Unsupported or unimplemented outbox job_type: ${job.job_type}`);
  }
}

/**
 * Recovers expired outbox leases and drains up to `batchSize` queued jobs
 * using service_role SQL procedures (`fn_recover_stale_outbox_jobs`,
 * `fn_claim_outbox_jobs`, `fn_complete_outbox_job`, `fn_fail_outbox_job`).
 */
export async function processOutboxBatch(
  options: ProcessOutboxOptions = {}
): Promise<OutboxBatchSummary> {
  const workerId = options.workerId || `outbox-worker-${crypto.randomUUID().slice(0, 8)}`;
  const correlationId = options.correlationId || `req_outbox_${workerId}`;

  if (typeof supabaseAdmin?.rpc !== "function") {
    return {
      success: true,
      status: "skipped",
      workerId,
      correlationId,
      recovered: 0,
      claimed: 0,
      completed: 0,
      failed: 0,
      errors: [],
    };
  }

  const batchSize = Math.max(1, Math.min(50, options.batchSize ?? 25));
  const leaseSeconds = Math.max(250, Math.min(600, options.leaseSeconds ?? 260));
  const maxPerUser = Math.max(1, Math.min(10, options.maxPerUser ?? 2));
  const staleThresholdSeconds = Math.max(60, options.staleThresholdSeconds ?? 300);
  const startTime = Date.now();
  const MAX_BATCH_MS = 240_000;
  const errors: string[] = [];

  let recovered = 0;
  let recoveryFailed = false;
  const { data: recoveredData, error: recoverError } = await supabaseAdmin.rpc(
    "fn_recover_stale_outbox_jobs",
    { p_stale_threshold_seconds: staleThresholdSeconds }
  );
  if (recoverError) {
    recoveryFailed = true;
    const msg = recoverError.message || "Failed to recover stale outbox jobs";
    logger.warn(msg, "OutboxWorker");
    errors.push(msg);
  } else if (typeof recoveredData === "number") {
    recovered = recoveredData;
  }

  const { data: claimedRows, error: claimError } = await supabaseAdmin.rpc(
    "fn_claim_outbox_jobs",
    {
      p_worker_id: workerId,
      p_batch_size: batchSize,
      p_lease_seconds: leaseSeconds,
      p_max_per_user: maxPerUser,
    }
  );

  if (claimError) {
    const msg = claimError.message || "Failed to claim outbox jobs";
    logger.error("[OutboxWorker] Outbox claim failed:", "OutboxWorker", claimError, { workerId, correlationId });
    recordWorkerBatchTelemetry({
      workerId,
      correlationId,
      claimed: 0,
      completed: 0,
      failed: 1,
      recovered,
      durationMs: Date.now() - startTime,
    });
    return {
      success: false,
      status: "failed",
      workerId,
      correlationId,
      recovered,
      claimed: 0,
      completed: 0,
      failed: 0,
      errors: [...errors, msg],
    };
  }

  const jobs: OutboxJobRecord[] = Array.isArray(claimedRows)
    ? (claimedRows as Array<Record<string, unknown>>).map((row) => ({
        id: String(row.job_id ?? row.id ?? ""),
        user_id: String(row.target_user_id ?? row.user_id ?? ""),
        job_type: String(row.target_job_type ?? row.job_type ?? ""),
        payload: ((row.job_payload ?? row.payload) as Record<string, unknown> | null) ?? null,
        priority: Number(row.job_priority ?? row.priority ?? 5),
        attempts: Number(row.current_attempts ?? row.attempts ?? 1),
      }))
    : [];
  let completed = 0;
  let failed = 0;

  // Group jobs by user_id so each user's jobs execute strictly sequentially
  // while distinct users execute concurrently in bounded waves for higher throughput.
  const jobsByUser = new Map<string, OutboxJobRecord[]>();
  for (const job of jobs) {
    const key = job.user_id || "__anon__";
    const arr = jobsByUser.get(key);
    if (arr) arr.push(job);
    else jobsByUser.set(key, [job]);
  }

  const userQueues = Array.from(jobsByUser.values());
  const OUTBOX_CONCURRENCY = 6;

  const processSingleJob = async (job: OutboxJobRecord) => {
    try {
      const result = await dispatchOutboxJob(job);
      const { error: completeErr } = await supabaseAdmin.rpc("fn_complete_outbox_job", {
        p_job_id: job.id,
        p_result: result,
      });
      if (completeErr) {
        throw new Error(completeErr.message || "Failed to mark outbox job complete");
      }
      completed += 1;
    } catch (err: unknown) {
      failed += 1;
      const errMsg = err instanceof Error ? err.message : String(err);
      errors.push(`${job.job_type}(${job.id}): ${errMsg}`);
      const retryDelaySeconds =
        typeof (err as { retryDelaySeconds?: unknown })?.retryDelaySeconds === "number"
          ? ((err as { retryDelaySeconds: number }).retryDelaySeconds)
          : 30;
      const { error: failErr } = await supabaseAdmin.rpc("fn_fail_outbox_job", {
        p_job_id: job.id,
        p_error: errMsg.slice(0, 1000),
        p_retry_delay_seconds: retryDelaySeconds,
      });
      if (failErr) {
        logger.error("[OutboxWorker] fn_fail_outbox_job failed:", "OutboxWorker", failErr);
      }
    }
  };

  for (let i = 0; i < userQueues.length; i += OUTBOX_CONCURRENCY) {
    if (Date.now() - startTime > MAX_BATCH_MS) {
      logger.warn("Reached wave time budget; remaining claimed jobs will recover on next tick", "OutboxWorker");
      break;
    }
    const wave = userQueues.slice(i, i + OUTBOX_CONCURRENCY);
    await Promise.all(
      wave.map(async (userJobs) => {
        for (const job of userJobs) {
          if (Date.now() - startTime > MAX_BATCH_MS) break;
          await processSingleJob(job);
        }
      })
    );
  }

  const hasFailures = recoveryFailed || failed > 0;
  const status: OutboxBatchSummary["status"] =
    hasFailures && completed === 0
      ? "failed"
      : hasFailures
        ? "partial"
        : "completed";

  recordWorkerBatchTelemetry({
    workerId,
    correlationId,
    claimed: jobs.length,
    completed,
    failed,
    recovered,
    durationMs: Date.now() - startTime,
  });

  return {
    success: !recoveryFailed && failed === 0 && claimError === null,
    status,
    workerId,
    correlationId,
    recovered,
    claimed: jobs.length,
    completed,
    failed,
    errors,
  };
}
