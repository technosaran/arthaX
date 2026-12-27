import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { logger } from "@/utils/logger";
import { syncUserGmailStatements } from "@/utils/gmail";
import { extractRequestId, safeServerErrorMessage } from "@/utils/apiResponse";
import { getLocalDateString } from "@/utils/monthUtils";
import { checkAndAutoUpdateTaxRules } from "@/utils/taxAutoUpdater";
import { runRecurringJobs } from "@/utils/recurringJobs";
import { runZerodhaCronSync } from "@/utils/zerodhaCron";
import { processOutboxBatch } from "@/utils/outboxWorker";
import { emitDurableWorkerBatchTelemetry } from "@/lib/backend/durableTelemetry";
import { runScheduledEmailAlertsBatch } from "@/lib/backend/emailAlerts";
import { syncUserReconciliationIssues } from "@/lib/backend/reconciliationScanner";
import { syncInAppNotificationsForUser } from "@/lib/backend/inAppNotifications";
import {
  buildSkippedCronResponse,
  claimCronExecution,
  finishCronExecution,
  verifyCronRequestAuth,
} from "@/utils/cronExecution";

export const maxDuration = 300;
export const dynamic = "force-dynamic";

const GMAIL_BATCH_CONCURRENCY = 3;
const GMAIL_INLINE_MAX_USERS = 9;
const CRON_TIME_BUDGET_MS = 240_000;

async function handleAutomationCron(req: NextRequest) {
  const cronStartTime = Date.now();
  const cronCorrelationId = extractRequestId(req);
  const authError = verifyCronRequestAuth(req, "AutomationCron");
  if (authError) {
    return authError;
  }

  const isTest = process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
  const claim = await claimCronExecution({
    jobName: "daily-automation",
    req,
    leaseSeconds: 300,
    legacyInFlightLockKey: "universal_automation_cron_lock",
    legacyInFlightTtlSeconds: 300,
  });
  if (!claim.claimed) {
    return buildSkippedCronResponse(claim);
  }

  let finalized = false;
  try {
    logger.info(
      `[Automation Cron] Initiating universal automation cycle at ${new Date().toISOString()}`,
      "AutomationCron"
    );

    // 1. Recover timed-out stuck RUNNING jobs (>15 minutes old) by marking them FAILED cleanly (bounded batch)
    const fifteenMinsAgo = new Date(Date.now() - 15 * 60 * 1000).toISOString();
    let staleQuery = supabaseAdmin
      .from("automation_jobs")
      .select("id")
      .eq("status", "RUNNING")
      .lt("started_at", fifteenMinsAgo) as unknown as {
      limit?: (n: number) => Promise<{ data: Array<{ id: string }> | null }>;
      then: Promise<{ data: Array<{ id: string }> | null }>["then"];
    };
    if (typeof staleQuery?.limit === "function") {
      staleQuery = staleQuery.limit(500) as unknown as typeof staleQuery;
    }
    const { data: staleJobs } = await staleQuery;

    if (staleJobs && staleJobs.length > 0) {
      const staleIds = staleJobs.map((j) => j.id);
      await supabaseAdmin
        .from("automation_jobs")
        .update({
          status: "FAILED",
          completed_at: new Date().toISOString(),
          error_message: "Execution timed out (>15m); marked failed by automation supervisor",
        })
        .in("id", staleIds);
      logger.info(`[Automation Cron] Closed ${staleJobs.length} timed-out automation job(s)`, "AutomationCron");
    }

    // 1b. Bounded maintenance pruning of expired idempotency keys, cron locks & archived operational rows
    if (!isTest && typeof supabaseAdmin.rpc === "function") {
      try {
        await supabaseAdmin.rpc("fn_prune_operational_tables", {
          p_outbox_days: 30,
          p_jobs_days: 60,
          p_batch_limit: 1000,
        });
      } catch (pruneErr) {
        logger.warn("Non-blocking operational table pruning skipped", "AutomationCron", {
          error: pruneErr instanceof Error ? pruneErr.message : String(pruneErr),
        });
      }
      try {
        await supabaseAdmin.rpc("fn_prune_cron_execution_locks", {
          p_retention_days: 30,
          p_batch_limit: 1000,
        });
      } catch (cronPruneErr) {
        logger.warn("Non-blocking cron execution lock pruning skipped", "AutomationCron", {
          error: cronPruneErr instanceof Error ? cronPruneErr.message : String(cronPruneErr),
        });
      }
    }

    // 2. Run independent sub-crons (Recurring rules, Zerodha holdings, Statutory Indian Tax check) concurrently
    const shouldRunSubCrons = !isTest || process.env.RUN_SUB_CRONS_IN_TEST === "1";

    let recurringJobs: { success?: boolean; errors?: string[]; [key: string]: unknown } | null = null;
    let zerodhaSync: { success?: boolean; status?: string; [key: string]: unknown } | null = null;
    let taxRules: { success?: boolean; error?: string; [key: string]: unknown } | null = null;
    let outboxSummary: Awaited<ReturnType<typeof processOutboxBatch>> | null = null;
    let emailAlertsSummary: Awaited<ReturnType<typeof runScheduledEmailAlertsBatch>> | null = null;
    let reconciliationUsersScanned = 0;
    let notificationsSyncedUsers = 0;
    const notificationErrors: string[] = [];

    if (shouldRunSubCrons) {
      const [recOutcome, zOutcome, taxOutcome, outboxOutcome, emailOutcome] = await Promise.allSettled([
        runRecurringJobs(),
        runZerodhaCronSync({ skipLock: true }),
        checkAndAutoUpdateTaxRules(),
        processOutboxBatch({ correlationId: cronCorrelationId }),
        runScheduledEmailAlertsBatch(),
      ]);

      if (emailOutcome.status === "fulfilled") {
        emailAlertsSummary = emailOutcome.value;
      } else {
        emailAlertsSummary = {
          success: false,
          checkedUsers: 0,
          emailsSent: 0,
          errors: [emailOutcome.reason instanceof Error ? emailOutcome.reason.message : String(emailOutcome.reason)],
        };
      }

      // Bounded daily reconciliation & durable in-app notification scan across active users
      try {
        const safeUserIds = async (table: string, col: string) => {
          try {
            const r = await supabaseAdmin.from(table).select(col).limit(100);
            if (r.error || !Array.isArray(r.data)) return [] as string[];
            return r.data
              .map((row) => String((row as unknown as Record<string, unknown>)[col] || "").trim())
              .filter(Boolean);
          } catch {
            return [] as string[];
          }
        };
        const [uSettings, uNotifPrefs, uLoans, uFds] = await Promise.all([
          safeUserIds("user_settings", "id"),
          safeUserIds("notification_preferences", "user_id"),
          safeUserIds("loans", "user_id"),
          safeUserIds("fixed_deposits", "user_id"),
        ]);
        const uniqueUsers = Array.from(new Set([...uSettings, ...uNotifPrefs, ...uLoans, ...uFds])).slice(0, 100);
        for (const uid of uniqueUsers) {
          if (Date.now() - cronStartTime > CRON_TIME_BUDGET_MS) break;
          const [reconRes, notifRes] = await Promise.allSettled([
            syncUserReconciliationIssues(uid),
            syncInAppNotificationsForUser(uid),
          ]);
          reconciliationUsersScanned += 1;
          if (notifRes.status === "fulfilled") {
            notificationsSyncedUsers += 1;
          } else {
            notificationErrors.push(
              notifRes.reason instanceof Error ? notifRes.reason.message : String(notifRes.reason)
            );
          }
          if (reconRes.status === "rejected") {
            logger.warn("User reconciliation scan rejected", "AutomationCron", { userId: uid });
          }
        }
      } catch (recScanErr) {
        logger.warn("Non-blocking scheduled reconciliation/notification scan skipped", "AutomationCron", {
          error: recScanErr instanceof Error ? recScanErr.message : String(recScanErr),
        });
      }

      if (outboxOutcome.status === "fulfilled") {
        outboxSummary = outboxOutcome.value;
        if (
          outboxSummary.claimed > 0 ||
          outboxSummary.completed > 0 ||
          outboxSummary.failed > 0 ||
          outboxSummary.recovered > 0
        ) {
          await emitDurableWorkerBatchTelemetry(outboxSummary);
        }
      } else {
        const msg = outboxOutcome.reason instanceof Error ? outboxOutcome.reason.message : String(outboxOutcome.reason);
        logger.error("Outbox batch processing failed inside unified cron", "AutomationCron", outboxOutcome.reason);
        outboxSummary = {
          success: false,
          status: "failed",
          workerId: "automation-cron",
          correlationId: cronCorrelationId,
          recovered: 0,
          claimed: 0,
          completed: 0,
          failed: 0,
          errors: [msg],
        };
      }

      if (recOutcome.status === "fulfilled") {
        recurringJobs = recOutcome.value as unknown as { success?: boolean; errors?: string[]; [key: string]: unknown };
      } else {
        const msg = recOutcome.reason instanceof Error ? recOutcome.reason.message : String(recOutcome.reason);
        logger.error("Recurring job execution failed inside unified cron", "AutomationCron", recOutcome.reason);
        recurringJobs = { success: false, error: msg };
      }

      if (zOutcome.status === "fulfilled") {
        zerodhaSync = zOutcome.value as unknown as { success?: boolean; status?: string; [key: string]: unknown };
      } else {
        const msg = zOutcome.reason instanceof Error ? zOutcome.reason.message : String(zOutcome.reason);
        logger.error("Zerodha sync failed inside unified cron", "AutomationCron", zOutcome.reason);
        zerodhaSync = { success: false, status: "failed", error: msg };
      }

      if (taxOutcome.status === "fulfilled") {
        const val = taxOutcome.value as unknown as Record<string, unknown> | null | undefined;
        taxRules = val ? { success: true, ...val } : { success: true };
      } else {
        const msg = taxOutcome.reason instanceof Error ? taxOutcome.reason.message : String(taxOutcome.reason);
        logger.error("Tax rule auto-update failed inside unified cron", "AutomationCron", taxOutcome.reason);
        taxRules = { success: false, error: msg };
      }
    }

    // 3. Discover explicitly opted-in active Gmail integrations ordered oldest-synced first
    let gmailQuery = supabaseAdmin
      .from("gmail_integrations")
      .select("user_id, email_address, sync_status, auto_sync_enabled")
      .neq("sync_status", "DISCONNECTED") as unknown as {
      order?: (col: string, opts?: { ascending?: boolean }) => typeof gmailQuery;
      limit?: (n: number) => typeof gmailQuery;
      then: Promise<{ data: Array<{ user_id: string; email_address: string; sync_status: string; auto_sync_enabled?: boolean | null }> | null; error: { message?: string } | null }>["then"];
    };
    if (typeof gmailQuery?.order === "function") {
      gmailQuery = gmailQuery.order("last_sync_at", { ascending: true });
    }
    if (typeof gmailQuery?.limit === "function") {
      gmailQuery = gmailQuery.limit(200);
    }
    const { data: integrations, error: intErr } = await gmailQuery;

    if (intErr) {
      logger.error("Failed to fetch Gmail integrations during automation cron", "AutomationCron", intErr);
      await finishCronExecution(claim, {
        status: "FAILED",
        errorMessage: intErr.message || "Failed to load Gmail integrations",
      });
      finalized = true;
      return NextResponse.json(
        {
          status: "error",
          error: safeServerErrorMessage(intErr, "Failed to load Gmail integrations"),
          timestamp: new Date().toISOString(),
        },
        { status: 500 }
      );
    }

    const activeIntegrations = (integrations || []).filter(
      (row) => row.auto_sync_enabled === true && String(row.sync_status || "").toUpperCase() === "ACTIVE"
    );
    const results: Array<Record<string, unknown>> = [];
    const inlineIntegrations = activeIntegrations.slice(0, GMAIL_INLINE_MAX_USERS);
    const overflowIntegrations = [...activeIntegrations.slice(GMAIL_INLINE_MAX_USERS)];
    let enqueuedTailCount = 0;

    for (let i = 0; i < inlineIntegrations.length; i += GMAIL_BATCH_CONCURRENCY) {
      if (Date.now() - cronStartTime > CRON_TIME_BUDGET_MS) {
        overflowIntegrations.push(...inlineIntegrations.slice(i));
        break;
      }
      const batch = inlineIntegrations.slice(i, i + GMAIL_BATCH_CONCURRENCY);
      const batchOutcomes = await Promise.allSettled(
        batch.map(async (integration) => {
          const syncRes = await syncUserGmailStatements(integration.user_id, {
            maxMessages: 15,
            lookbackDays: 14,
          });
          return {
            userId: integration.user_id,
            email: integration.email_address,
            success: syncRes.success,
            statementsCount: syncRes.statementsCount,
            transactionsImported: syncRes.transactionsImported,
            duplicatesSkipped: syncRes.duplicatesSkipped,
            error: syncRes.error,
          };
        })
      );

      batchOutcomes.forEach((outcome, idx) => {
        const integration = batch[idx];
        if (outcome.status === "fulfilled") {
          results.push(outcome.value);
        } else {
          const msg = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
          logger.error(`Cron failed for user ${integration.user_id}`, "AutomationCron", outcome.reason);
          results.push({
            userId: integration.user_id,
            email: integration.email_address,
            success: false,
            error: safeServerErrorMessage(msg, "Gmail sync failed for integration"),
          });
        }
      });
    }

    if (overflowIntegrations.length > 0 && typeof supabaseAdmin.rpc === "function") {
      try {
        const todayBucket = getLocalDateString(new Date(), "Asia/Kolkata");
        const jobsPayload = overflowIntegrations.map((integration) => ({
          user_id: integration.user_id,
          job_type: "GMAIL_SYNC",
          priority: 5,
          dedup_key: `cron:gmail_sync:${integration.user_id}:${todayBucket}`,
          payload: { maxMessages: 15, lookbackDays: 14, email: integration.email_address },
        }));
        const { data: enqueueRes } = await supabaseAdmin.rpc("fn_enqueue_outbox_jobs", {
          p_jobs: jobsPayload,
        });
        enqueuedTailCount = Number((enqueueRes as { enqueued?: number } | null)?.enqueued ?? overflowIntegrations.length);
      } catch (enqErr) {
        logger.warn("Failed to enqueue overflow Gmail sync jobs to outbox", "AutomationCron", {
          error: enqErr instanceof Error ? enqErr.message : String(enqErr),
        });
      }
    }

    const subJobOutcomes: boolean[] = results.map((r) => Boolean(r.success));
    if (recurringJobs !== null) {
      const recOk = recurringJobs.success !== false && !(Array.isArray(recurringJobs.errors) && recurringJobs.errors.length > 0);
      subJobOutcomes.push(recOk);
    }
    if (zerodhaSync !== null) {
      const zOk = zerodhaSync.success !== false && zerodhaSync.status !== "failed";
      subJobOutcomes.push(zOk);
    }
    if (taxRules !== null) {
      subJobOutcomes.push(taxRules.success !== false);
    }
    if (outboxSummary !== null) {
      subJobOutcomes.push(outboxSummary.success !== false);
    }
    if (notificationErrors.length > 0 && notificationsSyncedUsers === 0) {
      subJobOutcomes.push(false);
    }

    const hasFailure = subJobOutcomes.some((ok) => !ok);
    const overallStatus =
      subJobOutcomes.length > 0 && subJobOutcomes.every((ok) => !ok)
        ? "failed"
        : hasFailure
        ? "partial"
        : "completed";

    logger.info(
      `[Automation Cron] Completed cycle: status=${overallStatus}, processed=${results.length} Gmail integration(s).`,
      "AutomationCron"
    );

    await finishCronExecution(claim, {
      status: overallStatus === "failed" ? "FAILED" : "COMPLETED",
      summary: {
        status: overallStatus,
        processedUsers: results.length,
        enqueuedOutboxUsers: enqueuedTailCount,
      },
      ...(overallStatus === "failed" ? { errorMessage: "All automation sub-jobs failed" } : {}),
    });
    finalized = true;

    return NextResponse.json({
      status: overallStatus,
      timestamp: new Date().toISOString(),
      processedUsers: results.length,
      ...(enqueuedTailCount > 0 ? { enqueuedOutboxUsers: enqueuedTailCount } : {}),
      results,
      ...(recurringJobs !== null ? { recurringJobs } : {}),
      ...(zerodhaSync !== null ? { zerodhaSync } : {}),
      ...(taxRules !== null ? { taxRules } : {}),
      ...(outboxSummary !== null ? { outbox: outboxSummary } : {}),
      ...(emailAlertsSummary !== null ? { emailAlerts: emailAlertsSummary } : {}),
      reconciliationUsersScanned,
      notificationsSyncedUsers,
      notificationErrorsCount: notificationErrors.length,
      execution: {
        jobName: claim.jobName,
        slot: claim.slot,
        dedupKey: claim.dedupKey,
        attemptCount: claim.attemptCount ?? 1,
      },
    });
  } catch (err: unknown) {
    logger.error("Unexpected error in automation cron runner", "AutomationCron", err);
    await finishCronExecution(claim, {
      status: "FAILED",
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    finalized = true;
    return NextResponse.json(
      { status: "error", error: "Automation cron error" },
      { status: 500 }
    );
  } finally {
    if (!finalized) {
      await finishCronExecution(claim, {
        status: "FAILED",
        errorMessage: "Automation cron exited without finalizing execution state",
      });
    }
  }
}

export async function GET(req: NextRequest) {
  return handleAutomationCron(req);
}

export async function POST(req: NextRequest) {
  return handleAutomationCron(req);
}
