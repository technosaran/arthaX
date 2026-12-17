import { NextRequest, NextResponse } from "next/server";
import { logger } from "@/utils/logger";
import { safeServerErrorMessage } from "@/utils/apiResponse";
import {
  buildSkippedCronResponse,
  claimCronExecution,
  finishCronExecution,
  pingRenderKeepaliveIfDue,
  verifyCronRequestAuth,
} from "@/utils/cronExecution";

export const maxDuration = 60;
export const dynamic = "force-dynamic";

const KEEPALIVE_TIMEOUT_MS = 45_000;

async function handleKeepAlive(req: NextRequest) {
  const authError = verifyCronRequestAuth(req, "RenderKeepAlive");
  if (authError) {
    return authError;
  }

  const claim = await claimCronExecution({
    jobName: "render-keepalive",
    req,
    leaseSeconds: 60,
  });
  if (!claim.claimed) {
    return buildSkippedCronResponse(claim);
  }

  let finalized = false;
  try {
    const outcome = await pingRenderKeepaliveIfDue({
      enabled: true,
      activeHoursOnly: false,
      force: true,
      timeoutMs: KEEPALIVE_TIMEOUT_MS,
      enforceDedup: false,
    });

    if (outcome.status === "unconfigured") {
      await finishCronExecution(claim, {
        status: "SKIPPED",
        summary: { status: "unconfigured" },
      });
      finalized = true;
      return NextResponse.json({
        success: true,
        skipped: true,
        reason: outcome.reason,
      });
    }

    await finishCronExecution(claim, {
      status: outcome.healthy ? "COMPLETED" : "FAILED",
      summary: {
        status: outcome.status,
        latencyMs: outcome.latencyMs ?? 0,
      },
      ...(!outcome.healthy ? { errorMessage: outcome.error || "Keepalive ping failed" } : {}),
    });
    finalized = true;

    return NextResponse.json(
      {
        success: outcome.healthy,
        skipped: false,
        status: outcome.status,
        reachable: Boolean(outcome.reachable),
        ready: Boolean(outcome.ready),
        latencyMs: outcome.latencyMs ?? 0,
        runtime: outcome.runtime ?? null,
        ocrAvailable: outcome.ocrAvailable ?? null,
        ...(outcome.error ? { error: outcome.error } : {}),
        execution: {
          jobName: claim.jobName,
          slot: claim.slot,
          dedupKey: claim.dedupKey,
          attemptCount: claim.attemptCount ?? 1,
        },
      },
      { status: outcome.healthy ? 200 : 503 }
    );
  } catch (err: unknown) {
    logger.error("Keepalive check threw unexpected error", "RenderKeepAlive", err);
    await finishCronExecution(claim, {
      status: "FAILED",
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    finalized = true;
    return NextResponse.json(
      {
        success: false,
        skipped: false,
        status: "unreachable",
        error: safeServerErrorMessage(err, "Keepalive ping failed"),
      },
      { status: 503 }
    );
  } finally {
    if (!finalized) {
      await finishCronExecution(claim, {
        status: "FAILED",
        errorMessage: "Keepalive check exited without finalizing execution state",
      });
    }
  }
}

export async function GET(req: NextRequest) {
  return handleKeepAlive(req);
}

export async function POST(req: NextRequest) {
  return handleKeepAlive(req);
}
