import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { logger } from "@/utils/logger";
import {
  apiError,
  apiForbidden,
  apiRateLimited,
  apiSuccess,
  apiUnauthorized,
  safeServerErrorMessage,
} from "@/utils/apiResponse";
import { isValidUuid } from "@/lib/backend/queryParams";
import { getAuthenticatedUser } from "@/utils/auth";
import { constantTimeCompare } from "@/utils/crypto";
import { processOutboxBatch } from "@/utils/outboxWorker";
import { emitDurableWorkerBatchTelemetry } from "@/lib/backend/durableTelemetry";
import { validateMutationContentType, verifyMutationCsrfOrigin } from "@/lib/backend/requestSecurity";
import { getClientIp } from "@/lib/backend/requestIp";
import { rateLimit } from "@/utils/rateLimit";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { isMissingRelationError } from "@/utils/supabaseErrors";
import {
  buildSkippedCronResponse,
  claimCronExecution,
  finishCronExecution,
  pingRenderKeepaliveIfDue,
  verifyCronRequestAuth,
} from "@/utils/cronExecution";

export const maxDuration = 300;
export const dynamic = "force-dynamic";

const RetryOutboxSchema = z.object({
  action: z.enum(["retry"]).optional().default("retry"),
  jobId: z.string().trim().min(1),
});

function isExplicitCronCaller(req: NextRequest): boolean {
  if (req.nextUrl.searchParams.get("scope")?.trim().toLowerCase() === "cron") {
    return true;
  }
  if (req.headers.get("x-cron-secret")?.trim()) {
    return true;
  }
  const authHeader = req.headers.get("authorization")?.trim();
  const bearerMatch = authHeader?.match(/^Bearer\s+(.+)$/i);
  if (bearerMatch?.[1]) {
    const token = bearerMatch[1].trim();
    const cronSecret = process.env.CRON_SECRET?.trim();
    if (cronSecret && constantTimeCompare(token, cronSecret)) {
      return true;
    }
    if (token === "placeholder") {
      return true;
    }
  }
  return false;
}

async function handleOutboxCron(req: NextRequest) {
  const authError = verifyCronRequestAuth(req, "OutboxWorker");
  if (authError) {
    return authError;
  }

  const claim = await claimCronExecution({
    jobName: "outbox-worker",
    req,
    leaseSeconds: 300,
  });
  if (!claim.claimed) {
    return buildSkippedCronResponse(claim);
  }

  let finalized = false;
  try {
    const { searchParams } = req.nextUrl;
    const rawBatch = Number(searchParams.get("batchSize"));
    const rawMaxPerUser = Number(searchParams.get("maxPerUser"));
    const keepaliveParam = searchParams.get("keepalive")?.trim().toLowerCase();
    const keepaliveEnabled = keepaliveParam === "0" || keepaliveParam === "false" ? false : true;
    const forceKeepalive = keepaliveParam === "1" || keepaliveParam === "true";

    const [summary, keepalive] = await Promise.all([
      processOutboxBatch({
        ...(Number.isFinite(rawBatch) && rawBatch > 0 ? { batchSize: Math.min(50, Math.floor(rawBatch)) } : {}),
        ...(Number.isFinite(rawMaxPerUser) && rawMaxPerUser > 0 ? { maxPerUser: Math.min(10, Math.floor(rawMaxPerUser)) } : {}),
      }),
      pingRenderKeepaliveIfDue({
        enabled: keepaliveEnabled,
        activeHoursOnly: !forceKeepalive,
        force: forceKeepalive,
        timeoutMs: 25_000,
      }).catch((err: unknown) => ({
        attempted: true,
        skipped: false,
        healthy: false,
        status: "unreachable" as const,
        error: err instanceof Error ? err.message : String(err),
      })),
    ]);

    if (keepalive.attempted && !keepalive.healthy) {
      logger.warn("Consolidated Render keepalive ping failed during outbox tick", "OutboxWorker", {
        status: keepalive.status,
        error: keepalive.error,
      });
    }

    const batchFailed = summary.status === "failed";
    if (
      summary.claimed > 0 ||
      summary.completed > 0 ||
      summary.failed > 0 ||
      summary.recovered > 0
    ) {
      await emitDurableWorkerBatchTelemetry(summary);
    }
    await finishCronExecution(claim, {
      status: batchFailed ? "FAILED" : "COMPLETED",
      summary: {
        status: summary.status,
        claimed: summary.claimed,
        completed: summary.completed,
        failed: summary.failed,
        keepaliveStatus: keepalive.status,
      },
      ...(batchFailed ? { errorMessage: summary.errors[0] || "Outbox batch failed" } : {}),
    });
    finalized = true;

    const statusCode = batchFailed ? 500 : 200;
    return NextResponse.json(
      {
        ...summary,
        keepalive,
        execution: {
          jobName: claim.jobName,
          slot: claim.slot,
          dedupKey: claim.dedupKey,
          attemptCount: claim.attemptCount ?? 1,
        },
      },
      { status: statusCode }
    );
  } catch (err: unknown) {
    logger.error("Outbox worker unhandled exception", "OutboxWorker", err);
    await finishCronExecution(claim, {
      status: "FAILED",
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    finalized = true;
    return NextResponse.json(
      {
        success: false,
        status: "failed",
        error: safeServerErrorMessage(err, "Outbox worker failed"),
      },
      { status: 500 }
    );
  } finally {
    if (!finalized) {
      await finishCronExecution(claim, {
        status: "FAILED",
        errorMessage: "Outbox worker exited without finalizing execution state",
      });
    }
  }
}

async function handleUserOutboxGet(req: NextRequest, userId: string) {
  const rl = await rateLimit(`outbox_user_get:${userId || getClientIp(req)}`, 60, 60);
  if (!rl.success) {
    return apiRateLimited("Rate limit exceeded.", req);
  }

  const rawLimit = Number(req.nextUrl.searchParams.get("limit") || 25);
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.floor(rawLimit))) : 25;
  const statusFilter = req.nextUrl.searchParams.get("status")?.trim().toUpperCase();

  let outboxQuery = supabaseAdmin
    .from("job_outbox")
    .select("id, job_type, status, attempts, max_attempts, last_error, scheduled_at, completed_at, created_at, updated_at")
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .limit(limit);

  if (statusFilter && ["QUEUED", "PROCESSING", "COMPLETED", "FAILED", "DEAD_LETTER"].includes(statusFilter)) {
    outboxQuery = outboxQuery.eq("status", statusFilter);
  }

  const [outboxRes, automationRes] = await Promise.all([
    outboxQuery,
    supabaseAdmin
      .from("automation_jobs")
      .select("id, job_type, status, retry_count, error_message, started_at, completed_at, created_at")
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(limit),
  ]);

  if (outboxRes.error && !isMissingRelationError(outboxRes.error)) {
    return apiError(
      safeServerErrorMessage(outboxRes.error, "Failed to load outbox jobs."),
      "DATABASE_ERROR",
      500,
      undefined,
      req
    );
  }

  const outboxJobs = outboxRes.data || [];
  const automationJobs =
    automationRes.error && isMissingRelationError(automationRes.error)
      ? []
      : automationRes.data || [];

  const summary = {
    totalOutbox: outboxJobs.length,
    queued: outboxJobs.filter((j) => j.status === "QUEUED").length,
    processing: outboxJobs.filter((j) => j.status === "PROCESSING").length,
    completed: outboxJobs.filter((j) => j.status === "COMPLETED").length,
    failed: outboxJobs.filter((j) => j.status === "FAILED").length,
    deadLetter: outboxJobs.filter((j) => j.status === "DEAD_LETTER").length,
  };

  return apiSuccess({ outboxJobs, automationJobs, summary }, undefined, req);
}

async function handleUserOutboxRetry(req: NextRequest, userId: string) {
  const csrfError = verifyMutationCsrfOrigin(req, userId);
  if (csrfError) return csrfError;

  const { errorResponse: contentTypeError } = validateMutationContentType(req);
  if (contentTypeError) return contentTypeError;

  const rl = await rateLimit(`outbox_user_retry:${userId}`, 20, 60, { failClosed: true });
  if (!rl.success) {
    if (rl.backend === "fail_closed") {
      return apiError("Distributed rate limiting unavailable.", "SERVICE_UNAVAILABLE", 503, undefined, req);
    }
    return apiRateLimited("Too many retry requests.", req);
  }

  let parsedBody: unknown;
  try {
    parsedBody = await req.json();
  } catch {
    return apiError("Invalid JSON request body.", "VALIDATION_ERROR", 400, undefined, req);
  }

  const parsed = RetryOutboxSchema.safeParse(parsedBody);
  if (!parsed.success) {
    return apiError("Invalid retry payload.", "VALIDATION_ERROR", 400, parsed.error.format(), req);
  }

  if (!isValidUuid(parsed.data.jobId)) {
    return apiError("Invalid jobId UUID.", "VALIDATION_ERROR", 400, undefined, req);
  }

  const { data: existing, error: fetchErr } = await supabaseAdmin
    .from("job_outbox")
    .select("id, user_id, status, job_type")
    .eq("id", parsed.data.jobId)
    .maybeSingle();

  if (fetchErr) {
    return apiError(safeServerErrorMessage(fetchErr, "Failed to inspect outbox job."), "DATABASE_ERROR", 500, undefined, req);
  }
  if (!existing) {
    return apiError("Outbox job not found.", "NOT_FOUND", 404, undefined, req);
  }
  if (existing.user_id !== userId) {
    return apiForbidden("Access denied for this outbox job.", req);
  }
  if (!["FAILED", "DEAD_LETTER"].includes(existing.status)) {
    return apiError(
      `Only FAILED or DEAD_LETTER jobs can be retried (current status: ${existing.status}).`,
      "CONFLICT",
      409,
      undefined,
      req
    );
  }

  const nowIso = new Date().toISOString();
  const { data: updated, error: updateErr } = await supabaseAdmin
    .from("job_outbox")
    .update({
      status: "QUEUED",
      attempts: 0,
      last_error: null,
      locked_by: null,
      visibility_timeout: null,
      scheduled_at: nowIso,
      updated_at: nowIso,
    })
    .eq("id", existing.id)
    .eq("user_id", userId)
    .select("id, job_type, status, attempts, scheduled_at, updated_at")
    .single();

  if (updateErr) {
    return apiError(safeServerErrorMessage(updateErr, "Failed to requeue outbox job."), "DATABASE_ERROR", 500, undefined, req);
  }

  return apiSuccess({ retried: true, job: updated }, undefined, req);
}

function isExplicitUserOutboxRequest(req: NextRequest): boolean {
  const scope = req.nextUrl.searchParams.get("scope")?.trim().toLowerCase();
  if (scope === "user" || scope === "me") {
    return true;
  }
  if (req.method === "POST" && !isExplicitCronCaller(req)) {
    const contentType = (req.headers.get("content-type") || "").toLowerCase();
    if (contentType.includes("application/json")) {
      return true;
    }
  }
  return false;
}

export async function GET(req: NextRequest) {
  if (!isExplicitCronCaller(req) && isExplicitUserOutboxRequest(req)) {
    const auth = await getAuthenticatedUser(req);
    if (!auth.userId) {
      return apiUnauthorized(auth.error || "Authentication required.", req);
    }
    return handleUserOutboxGet(req, auth.userId);
  }

  return handleOutboxCron(req);
}

export async function POST(req: NextRequest) {
  if (!isExplicitCronCaller(req) && isExplicitUserOutboxRequest(req)) {
    const auth = await getAuthenticatedUser(req);
    if (!auth.userId) {
      return apiUnauthorized(auth.error || "Authentication required.", req);
    }
    return handleUserOutboxRetry(req, auth.userId);
  }

  return handleOutboxCron(req);
}
