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
  try {
    const result = await runRecurringJobs();
    let notificationsRefreshedFor = 0;
    try {
      const { data: notifUsers } = await supabaseAdmin
        .from("user_settings")
        .select("id")
        .limit(50);
      for (const u of notifUsers || []) {
        if (u?.id) {
          await syncInAppNotificationsForUser(String(u.id)).catch(() => null);
          notificationsRefreshedFor += 1;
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
