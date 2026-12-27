import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { logger } from "@/utils/logger";
import { syncUserGmailStatements } from "@/utils/gmail";
import { safeServerErrorMessage } from "@/utils/apiResponse";
import {
  buildSkippedCronResponse,
  claimCronExecution,
  finishCronExecution,
  verifyCronRequestAuth,
} from "@/utils/cronExecution";

export const maxDuration = 300;
export const dynamic = "force-dynamic";

const MIN_GMAIL_CRON_INTERVAL_MS = 45 * 60 * 1000; // 45 minutes
const CRON_TIME_BUDGET_MS = 45_000;
const GMAIL_BATCH_CONCURRENCY = 1;
const GMAIL_INLINE_MAX_USERS = 6;

async function handleGmailCron(req: NextRequest) {
  const startTime = Date.now();
  const authError = verifyCronRequestAuth(req, "GmailCron");
  if (authError) {
    return authError;
  }

  const claim = await claimCronExecution({
    jobName: "gmail-periodic-sync",
    req,
    leaseSeconds: 180,
    legacyInFlightLockKey: "gmail_periodic_cron_lock",
    legacyInFlightTtlSeconds: 180,
  });
  if (!claim.claimed) {
    return buildSkippedCronResponse(claim);
  }

  let finalized = false;
  try {
    let query = supabaseAdmin
      .from("gmail_integrations")
      .select("user_id, email_address, sync_status, auto_sync_enabled, last_sync_at")
      .neq("sync_status", "DISCONNECTED") as unknown as {
      order?: (col: string, opts?: { ascending?: boolean }) => typeof query;
      limit?: (n: number) => typeof query;
      then: Promise<{
        data: Array<{
          user_id: string;
          email_address: string;
          sync_status: string;
          auto_sync_enabled?: boolean | null;
          last_sync_at?: string | null;
        }> | null;
        error: { message?: string } | null;
      }>["then"];
    };
    if (typeof query?.order === "function") {
      query = query.order("last_sync_at", { ascending: true });
    }
    if (typeof query?.limit === "function") {
      query = query.limit(100);
    }

    const { data: integrations, error: intErr } = await query;
    if (intErr) {
      logger.error("Failed to fetch Gmail integrations during Gmail cron", "GmailCron", intErr);
      await finishCronExecution(claim, {
        status: "FAILED",
        errorMessage: intErr.message || "Failed to load Gmail integrations",
      });
      finalized = true;
      return NextResponse.json(
        { status: "error", error: safeServerErrorMessage(intErr, "Failed to load Gmail integrations") },
        { status: 500 }
      );
    }

    const nowMs = Date.now();
    const eligible = (integrations || []).filter((row) => {
      if (row.auto_sync_enabled !== true) {
        return false;
      }
      const status = String(row.sync_status || "").toUpperCase();
      if (status === "DISCONNECTED" || status === "PENDING_AUTH" || status === "EXPIRED") {
        return false;
      }
      if (!row.last_sync_at) return true;
      const lastMs = Date.parse(row.last_sync_at);
      if (!Number.isFinite(lastMs)) return true;
      return nowMs - lastMs >= MIN_GMAIL_CRON_INTERVAL_MS;
    });

    const skippedFreshCount = (integrations || []).length - eligible.length;
    if (eligible.length === 0) {
      await finishCronExecution(claim, {
        status: "COMPLETED",
        summary: { status: "skipped", processedUsers: 0, skippedFreshCount },
      });
      finalized = true;
      return NextResponse.json({
        status: "skipped",
        reason: "All connected Gmail accounts synced within the last 45 minutes",
        processedUsers: 0,
        skippedFreshCount,
        timestamp: new Date().toISOString(),
        execution: {
          jobName: claim.jobName,
          slot: claim.slot,
          dedupKey: claim.dedupKey,
          attemptCount: claim.attemptCount ?? 1,
        },
      });
    }

    const inlineBatch = eligible.slice(0, GMAIL_INLINE_MAX_USERS);
    const overflow = [...eligible.slice(GMAIL_INLINE_MAX_USERS)];
    const results: Array<Record<string, unknown>> = [];

    for (let i = 0; i < inlineBatch.length; i += GMAIL_BATCH_CONCURRENCY) {
      if (Date.now() - startTime > CRON_TIME_BUDGET_MS) {
        overflow.push(...inlineBatch.slice(i));
        break;
      }
      const chunk = inlineBatch.slice(i, i + GMAIL_BATCH_CONCURRENCY);
      const outcomes = await Promise.allSettled(
        chunk.map(async (item) => {
          const syncRes = await syncUserGmailStatements(item.user_id, {
            maxMessages: 15,
            lookbackDays: 14,
          });
          return {
            userId: item.user_id,
            email: item.email_address,
            success: syncRes.success,
            statementsCount: syncRes.statementsCount,
            casStatementsCount: syncRes.casStatementsCount ?? 0,
            transactionsImported: syncRes.transactionsImported,
            passwordRequired: Boolean(syncRes.passwordRequired),
            error: syncRes.error,
          };
        })
      );

      outcomes.forEach((outcome, idx) => {
        const item = chunk[idx];
        if (outcome.status === "fulfilled") {
          results.push(outcome.value);
        } else {
          const msg = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
          results.push({
            userId: item.user_id,
            email: item.email_address,
            success: false,
            error: safeServerErrorMessage(msg, "Gmail periodic sync failed"),
          });
        }
      });
    }

    if (overflow.length > 0 && typeof supabaseAdmin.rpc === "function") {
      try {
        const bucket = new Date().toISOString().slice(0, 13);
        await supabaseAdmin.rpc("fn_enqueue_outbox_jobs", {
          p_jobs: overflow.map((item) => ({
            user_id: item.user_id,
            job_type: "GMAIL_SYNC",
            priority: 5,
            dedup_key: `gmail_cron:${item.user_id}:${bucket}`,
            payload: { maxMessages: 15, lookbackDays: 14, email: item.email_address },
          })),
        });
      } catch (err) {
        logger.warn("Failed to enqueue overflow Gmail cron jobs", "GmailCron", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const allFailed = results.length > 0 && results.every((r) => !r.success);
    const anyFailed = results.some((r) => !r.success);
    const status = allFailed ? "failed" : anyFailed ? "partial" : "completed";

    await finishCronExecution(claim, {
      status: allFailed ? "FAILED" : "COMPLETED",
      summary: {
        status,
        processedUsers: results.length,
        skippedFreshCount,
        enqueuedOverflowUsers: overflow.length,
      },
      ...(allFailed ? { errorMessage: "All Gmail periodic sync attempts failed" } : {}),
    });
    finalized = true;

    return NextResponse.json(
      {
        status,
        processedUsers: results.length,
        skippedFreshCount,
        enqueuedOverflowUsers: overflow.length,
        results,
        timestamp: new Date().toISOString(),
        execution: {
          jobName: claim.jobName,
          slot: claim.slot,
          dedupKey: claim.dedupKey,
          attemptCount: claim.attemptCount ?? 1,
        },
      },
      { status: allFailed ? 500 : 200 }
    );
  } catch (err) {
    logger.error("Unexpected error in Gmail periodic cron", "GmailCron", err);
    await finishCronExecution(claim, {
      status: "FAILED",
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    finalized = true;
    return NextResponse.json({ status: "error", error: "Gmail cron error" }, { status: 500 });
  } finally {
    if (!finalized) {
      await finishCronExecution(claim, {
        status: "FAILED",
        errorMessage: "Gmail periodic cron exited without finalizing execution state",
      });
    }
  }
}

export async function GET(req: NextRequest) {
  return handleGmailCron(req);
}

export async function POST(req: NextRequest) {
  return handleGmailCron(req);
}
