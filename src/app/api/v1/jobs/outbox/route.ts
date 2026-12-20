import { NextRequest, NextResponse } from "next/server";
import { logger } from "@/utils/logger";
import { safeServerErrorMessage } from "@/utils/apiResponse";
import { processOutboxBatch } from "@/utils/outboxWorker";
import { emitDurableWorkerBatchTelemetry } from "@/lib/backend/durableTelemetry";
import {
  buildSkippedCronResponse,
  claimCronExecution,
  finishCronExecution,
  pingRenderKeepaliveIfDue,
  verifyCronRequestAuth,
} from "@/utils/cronExecution";

export const maxDuration = 300;
export const dynamic = "force-dynamic";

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

export async function GET(req: NextRequest) {
  return handleOutboxCron(req);
}

export async function POST(req: NextRequest) {
  return handleOutboxCron(req);
}
