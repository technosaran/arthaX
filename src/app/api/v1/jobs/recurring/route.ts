import { NextRequest, NextResponse } from "next/server";
import { logger } from "@/utils/logger";
import { safeServerErrorMessage } from "@/utils/apiResponse";
import { runRecurringJobs } from "@/utils/recurringJobs";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { syncInAppNotificationsForUser } from "@/lib/backend/inAppNotifications";
import {
  buildSkippedCronResponse,
  claimCronExecution,
  finishCronExecution,
  verifyCronRequestAuth,
} from "@/utils/cronExecution";

export const maxDuration = 60;
export const dynamic = "force-dynamic";

async function handleRecurringCron(req: NextRequest): Promise<NextResponse> {
  const authError = verifyCronRequestAuth(req, "RecurringJob");
  if (authError) {
    return authError;
  }

  const claim = await claimCronExecution({
    jobName: "recurring-rules-job",
    req,
    leaseSeconds: 60,
    legacyInFlightLockKey: "recurring_jobs_cron_lock",
    legacyInFlightTtlSeconds: 60,
  });
  if (!claim.claimed) {
    return buildSkippedCronResponse(claim);
  }

  let finalized = false;
  const startedAt = Date.now();
  try {
    const result = await runRecurringJobs();
    let notificationsRefreshedFor = 0;
    try {
      const { data: notifUsers } = await supabaseAdmin
        .from("user_settings")
        .select("id")
        .limit(50);
      const userIds = (notifUsers || [])
        .map((u) => (u?.id ? String(u.id) : ""))
        .filter(Boolean);
      const NOTIF_SYNC_CONCURRENCY = 5;
      const CRON_NOTIF_BUDGET_MS = 45_000;
      for (let i = 0; i < userIds.length; i += NOTIF_SYNC_CONCURRENCY) {
        if (Date.now() - startedAt > CRON_NOTIF_BUDGET_MS) break;
        const batch = userIds.slice(i, i + NOTIF_SYNC_CONCURRENCY);
        const settled = await Promise.allSettled(
          batch.map((uid) => syncInAppNotificationsForUser(uid))
        );
        for (const item of settled) {
          if (item.status === "fulfilled") notificationsRefreshedFor += 1;
        }
      }
    } catch {
      // Non-blocking notification pass inside recurring cron
    }
    await finishCronExecution(claim, {
      status: result.success ? "COMPLETED" : "FAILED",
      summary: { ...(result as unknown as Record<string, unknown>), notificationsRefreshedFor },
      ...(result.success ? {} : { errorMessage: (result.errors || [])[0] || "Recurring runner completed with errors" }),
    });
    finalized = true;
    return NextResponse.json({ ...result, notificationsRefreshedFor });
  } catch (err: unknown) {
    const errorMsg = safeServerErrorMessage(err, "Job runner failure");
    logger.error("Recurring runner unhandled exception", "RecurringJob", err);
    await finishCronExecution(claim, {
      status: "FAILED",
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    finalized = true;
    return NextResponse.json({ error: errorMsg }, { status: 500 });
  } finally {
    if (!finalized) {
      await finishCronExecution(claim, {
        status: "FAILED",
        errorMessage: "Recurring runner terminated before finalizing cron state",
      });
    }
  }
}

export async function GET(req: NextRequest) {
  return handleRecurringCron(req);
}

export async function POST(req: NextRequest) {
  return handleRecurringCron(req);
}
