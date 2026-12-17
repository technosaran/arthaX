import { supabaseAdmin } from "@/utils/supabase/admin";
import { logger } from "@/utils/logger";
import { getLocalDateString } from "@/utils/monthUtils";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import * as rateLimitMod from "@/utils/rateLimit";
import * as rateLimitModule from "@/utils/rateLimit";

async function safeReleaseIdempotency(key: string): Promise<void> {
  try {
    const mod = rateLimitModule as { releaseIdempotency?: (k: string) => Promise<void> };
    if (typeof mod.releaseIdempotency === "function") {
      await mod.releaseIdempotency(key);
    }
  } catch {
    // Safe no-op under partial mocks
  }
}

export interface RecurringJobsSummary {
  success: boolean;
  processed: number;
  skippedIdempotent?: number;
  catchupPendingRules?: string[];
  errors: string[];
  message?: string;
  timestamp: string;
}

/**
 * Safely computes next run date strictly clamping month-end dates (e.g. Jan 31 -> Feb 28/29).
 * Gracefully falls back to current IST date when input is empty or malformed.
 */
export function computeNextRunDate(currentDateStr: string, frequency: string): string {
  const isoMatch = typeof currentDateStr === "string" ? currentDateStr.trim().match(/^(\d{4})-(\d{2})-(\d{2})/) : null;
  let y: number;
  let m: number;
  let d: number;

  if (isoMatch) {
    y = Number(isoMatch[1]);
    m = Number(isoMatch[2]);
    d = Number(isoMatch[3]);
  } else {
    const parsed = currentDateStr ? new Date(currentDateStr) : new Date(NaN);
    if (!Number.isNaN(parsed.getTime())) {
      y = parsed.getUTCFullYear();
      m = parsed.getUTCMonth() + 1;
      d = parsed.getUTCDate();
    } else {
      const istToday = getLocalDateString(new Date(), "Asia/Kolkata").split("-");
      y = Number(istToday[0]);
      m = Number(istToday[1]);
      d = Number(istToday[2]);
    }
  }

  const normalizedFreq = (frequency || "monthly").trim().toLowerCase();

  if (normalizedFreq === "daily") {
    const dt = new Date(Date.UTC(y, m - 1, d + 1));
    return dt.toISOString().split("T")[0];
  }

  if (normalizedFreq === "weekly") {
    const dt = new Date(Date.UTC(y, m - 1, d + 7));
    return dt.toISOString().split("T")[0];
  }

  if (normalizedFreq === "biweekly" || normalizedFreq === "fortnightly") {
    const dt = new Date(Date.UTC(y, m - 1, d + 14));
    return dt.toISOString().split("T")[0];
  }

  let monthsToAdd = 1;
  if (normalizedFreq === "quarterly") monthsToAdd = 3;
  else if (normalizedFreq === "half-yearly" || normalizedFreq === "semi-annual") monthsToAdd = 6;
  else if (normalizedFreq === "yearly" || normalizedFreq === "annual" || normalizedFreq === "annually") {
    monthsToAdd = 12;
  }

  const totalMonths = y * 12 + (m - 1) + monthsToAdd;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = (totalMonths % 12) + 1;
  const daysInTargetMonth = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate();
  const clampedDay = Math.min(d, daysInTargetMonth);

  return `${String(targetYear).padStart(4, "0")}-${String(targetMonth).padStart(2, "0")}-${String(clampedDay).padStart(2, "0")}`;
}

export interface RecurringJobsOptions {
  maxOccurrencesPerRule?: number;
  maxTotalExecutions?: number;
}

/**
 * Executes all active due recurring rules in Asia/Kolkata (IST) using bounded,
 * resumable chronological catch-up batches with unique per-occurrence idempotency keys
 * and cache invalidation.
 */
export async function runRecurringJobs(options?: RecurringJobsOptions): Promise<RecurringJobsSummary> {
  const maxPerRule = Math.max(1, Math.min(1000, options?.maxOccurrencesPerRule ?? 400));
  const maxTotal = Math.max(maxPerRule, Math.min(5000, options?.maxTotalExecutions ?? 2000));
  const todayStr = getLocalDateString(new Date(), "Asia/Kolkata");
  const timestamp = new Date().toISOString();
  const startTime = Date.now();
  const RECURRING_TIME_BUDGET_MS = 48_000;

  interface DueRecurringRule {
    id: string;
    user_id: string;
    next_run_date?: string | null;
    [key: string]: unknown;
  }

  let rulesQuery = supabaseAdmin
    .from("recurring_rules")
    .select("*")
    .eq("is_active", true)
    .lte("next_run_date", todayStr) as unknown as {
    order?: (col: string, opts?: { ascending?: boolean }) => typeof rulesQuery;
    limit?: (n: number) => typeof rulesQuery;
    then: Promise<{ data: DueRecurringRule[] | null; error: { message: string } | null }>["then"];
  };
  if (typeof rulesQuery?.order === "function") {
    rulesQuery = rulesQuery.order("next_run_date", { ascending: true });
  }
  if (typeof rulesQuery?.limit === "function") {
    rulesQuery = rulesQuery.limit(250);
  }
  const { data: dueRules, error: queryError } = await rulesQuery;

  if (queryError) {
    logger.error("Failed to fetch recurring rules", "RecurringJobs", queryError);
    throw new Error(queryError.message);
  }

  if (!dueRules || dueRules.length === 0) {
    return {
      success: true,
      processed: 0,
      skippedIdempotent: 0,
      catchupPendingRules: [],
      errors: [],
      message: "No due recurring transactions for today.",
      timestamp,
    };
  }

  let processedCount = 0;
  let skippedIdempotent = 0;
  const errors: string[] = [];
  const catchupPendingRules: string[] = [];
  const touchedUsers = new Set<string>();
  const userStats = new Map<string, { processed: number; skipped: number; errors: number }>();
  const bumpUserStat = (uid: string | null | undefined, field: "processed" | "skipped" | "errors") => {
    if (!uid) return;
    const prev = userStats.get(uid) || { processed: 0, skipped: 0, errors: 0 };
    prev[field] += 1;
    userStats.set(uid, prev);
  };

  for (const rule of dueRules) {
    if (Date.now() - startTime > RECURRING_TIME_BUDGET_MS || processedCount >= maxTotal) {
      if (rule.id && !catchupPendingRules.includes(rule.id)) {
        catchupPendingRules.push(rule.id);
      }
      continue;
    }
    let currentScheduled: string = rule.next_run_date || todayStr;
    let ruleExecCount = 0;

    while (ruleExecCount < maxPerRule && processedCount < maxTotal && Date.now() - startTime <= RECURRING_TIME_BUDGET_MS) {
      const idempotencyKey = `recurring_rule_exec:${rule.id}:${currentScheduled}`;
      let lockStatus: "claimed" | "duplicate" | "unavailable";
      let strictClaimFn: typeof rateLimitMod.checkAndSetIdempotencyStrict | undefined;
      try {
        if (Object.keys(rateLimitMod).includes("checkAndSetIdempotencyStrict")) {
          strictClaimFn = rateLimitMod.checkAndSetIdempotencyStrict;
        }
      } catch {
        strictClaimFn = undefined;
      }
      if (typeof strictClaimFn === "function") {
        lockStatus = await strictClaimFn(idempotencyKey, 86400 * 7, { failClosed: true });
      } else {
        const claimed = await rateLimitMod.checkAndSetIdempotency(idempotencyKey, 86400 * 7, { failClosed: true });
        lockStatus = claimed ? "claimed" : "duplicate";
      }
      if (lockStatus === "unavailable") {
        errors.push(`Rule ${rule.id}: distributed idempotency unavailable during recurring execution`);
        bumpUserStat(rule.user_id, "errors");
        logger.error("Distributed idempotency unavailable during recurring execution", "RecurringJobs", undefined, {
          ruleId: rule.id,
          scheduledDate: currentScheduled,
        });
        break;
      }
      if (lockStatus === "duplicate") {
        skippedIdempotent += 1;
        break;
      }

      try {
        // Execute single occurrence claim, authoritative rule validation, ledger write,
        // account balance update, and single-period schedule advance atomically inside PostgreSQL.
        const { data: atomicRes, error: atomicErr } = await supabaseAdmin.rpc("fn_execute_recurring_rule_atomic", {
          p_recurring_rule_id: rule.id,
          p_user_id: rule.user_id,
          p_scheduled_date: currentScheduled,
          p_tags: ["recurring", "automated"],
        });

        if (atomicErr) {
          await safeReleaseIdempotency(idempotencyKey);
          bumpUserStat(rule.user_id, "errors");
          errors.push(`Rule ${rule.id} (${currentScheduled}): ${atomicErr.message || "Atomic execution RPC failed"}`);
          break;
        }

        const resObj =
          atomicRes && typeof atomicRes === "object"
            ? (atomicRes as {
                executed?: boolean;
                already_executed?: boolean;
                reason?: string;
                catchup_remaining?: boolean;
                next_run_date?: string;
              })
            : null;

        if (resObj?.already_executed) {
          skippedIdempotent += 1;
          bumpUserStat(rule.user_id, "skipped");
          if (typeof resObj.next_run_date === "string" && resObj.next_run_date > currentScheduled && resObj.next_run_date <= todayStr) {
            currentScheduled = resObj.next_run_date;
            ruleExecCount += 1;
            continue;
          }
          break;
        }

        if (resObj?.executed === false) {
          await safeReleaseIdempotency(idempotencyKey);
          if (!(resObj.reason === "RULE_NOT_YET_DUE" && ruleExecCount > 0)) {
            bumpUserStat(rule.user_id, "errors");
            errors.push(`Rule ${rule.id}: skipped (${resObj.reason || "NOT_EXECUTED"})`);
          }
          break;
        }

        processedCount += 1;
        bumpUserStat(rule.user_id, "processed");
        ruleExecCount += 1;
        if (rule.user_id) touchedUsers.add(rule.user_id);

        if (typeof resObj?.next_run_date === "string") {
          if (resObj.next_run_date > currentScheduled && resObj.next_run_date <= todayStr) {
            if (ruleExecCount >= maxPerRule || processedCount >= maxTotal) {
              catchupPendingRules.push(rule.id);
              logger.warn(
                `Recurring rule ${rule.id} reached batch catch-up limit (${ruleExecCount}); next_run_date=${resObj.next_run_date} remains due for follow-up run.`,
                "RecurringJobs"
              );
              break;
            }
            currentScheduled = resObj.next_run_date;
            continue;
          }
          break;
        }

        if (resObj?.catchup_remaining) {
          catchupPendingRules.push(rule.id);
          logger.warn(
            `Recurring rule ${rule.id} signaled catchup_remaining without next_run_date; follow-up run required.`,
            "RecurringJobs"
          );
        }
        break;
      } catch (e: unknown) {
        await safeReleaseIdempotency(idempotencyKey);
        bumpUserStat(rule.user_id, "errors");
        const errMsg = e instanceof Error ? e.message : String(e);
        errors.push(`Rule ${rule.id} (${currentScheduled}) exception: ${errMsg}`);
        break;
      }
    }
  }

  // Invalidate affected user caches and write audit telemetry (non-blocking)
  await Promise.allSettled([
    ...Array.from(touchedUsers).map(async (uid) => {
      await invalidateUserCaches(uid, ["ACCOUNTS", "EXPENSES", "INCOME", "PORTFOLIO", "LEDGER", "BUDGETS", "TRANSFERS", "ANALYTICS"]);
      const uStats = userStats.get(uid) || { processed: 0, skipped: 0, errors: 0 };
      try {
        await supabaseAdmin.from("automation_jobs").insert({
          user_id: uid,
          job_type: "RECURRING_RULES",
          status: uStats.errors > 0 ? "PARTIAL" : "COMPLETED",
          started_at: timestamp,
          completed_at: new Date().toISOString(),
          stats: {
            processedCount: uStats.processed,
            skippedIdempotent: uStats.skipped,
            errorsCount: uStats.errors,
            runDateIst: todayStr,
          },
        });
      } catch {
        // Non-fatal telemetry log
      }
    }),
  ]);

  logger.info(
    `Recurring job completed. Processed: ${processedCount}, Skipped: ${skippedIdempotent}, Errors: ${errors.length}`,
    "RecurringJobs"
  );

  return {
    success: errors.length === 0,
    processed: processedCount,
    skippedIdempotent,
    catchupPendingRules,
    errors,
    timestamp: new Date().toISOString(),
  };
}
