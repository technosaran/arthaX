import { NextRequest, NextResponse } from "next/server";
import { logger } from "@/utils/logger";
import { runZerodhaCronSync } from "@/utils/zerodhaCron";
import { safeServerErrorMessage } from "@/utils/apiResponse";
import {
  buildSkippedCronResponse,
  claimCronExecution,
  finishCronExecution,
  verifyCronRequestAuth,
} from "@/utils/cronExecution";

export const maxDuration = 60;
export const dynamic = "force-dynamic";

async function handleZerodhaCron(req: NextRequest) {
  // 1. Authenticate Job Invoker (Strict CRON_SECRET constant-time validation)
  const authError = verifyCronRequestAuth(req, "ZerodhaCron");
  if (authError) {
    return authError;
  }

  // 2. Claim idempotent schedule slot with overlap protection
  const claim = await claimCronExecution({
    jobName: "zerodha-post-market-sync",
    req,
    leaseSeconds: 120,
  });
  if (!claim.claimed) {
    return buildSkippedCronResponse(claim);
  }

  let finalized = false;
  try {
    const summary = await runZerodhaCronSync({ skipLock: claim.enforcedFullIdempotency });
    const execStatus =
      summary.status === "failed"
        ? "FAILED"
        : summary.status === "skipped"
          ? "SKIPPED"
          : "COMPLETED";

    await finishCronExecution(claim, {
      status: execStatus,
      summary: {
        status: summary.status,
        success: summary.success,
        resultsCount: summary.results.length,
      },
      ...(execStatus === "FAILED" ? { errorMessage: summary.message || "Zerodha cron sync failed" } : {}),
    });
    finalized = true;

    return NextResponse.json(
      {
        ...summary,
        execution: {
          jobName: claim.jobName,
          slot: claim.slot,
          dedupKey: claim.dedupKey,
          attemptCount: claim.attemptCount ?? 1,
        },
      },
      { status: execStatus === "FAILED" ? 500 : 200 }
    );
  } catch (err: unknown) {
    logger.error("Zerodha cron sync execution failed", "ZerodhaCron", err);
    await finishCronExecution(claim, {
      status: "FAILED",
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    finalized = true;
    return NextResponse.json(
      { error: safeServerErrorMessage(err, "Zerodha cron sync failed") },
      { status: 500 }
    );
  } finally {
    if (!finalized) {
      await finishCronExecution(claim, {
        status: "FAILED",
        errorMessage: "Zerodha cron exited without finalizing execution state",
      });
    }
  }
}

// GET handler (used by Vercel Cron / Schedules)
export async function GET(req: NextRequest) {
  return handleZerodhaCron(req);
}

// POST handler (used by webhooks, crontab, or external dispatchers)
export async function POST(req: NextRequest) {
  return handleZerodhaCron(req);
}
