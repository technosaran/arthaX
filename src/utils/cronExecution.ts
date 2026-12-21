import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { logger } from "@/utils/logger";
import { constantTimeCompare, isPlaceholderSecret, isProductionOrPreviewEnv } from "@/utils/crypto";
import { checkPythonServiceReadiness } from "@/utils/pythonService";
import { getLocalDateString } from "@/utils/monthUtils";
import * as rateLimitModule from "@/utils/rateLimit";

export const VERCEL_HOBBY_MONTHLY_EXECUTION_LIMIT = 4000;
export const RENDER_ACTIVE_KEEPALIVE_START_HOUR_IST = 6;
export const RENDER_ACTIVE_KEEPALIVE_END_HOUR_IST = 23;
export const RENDER_KEEPALIVE_COOLDOWN_SECONDS = 180;

export type CronJobName =
  | "daily-automation"
  | "zerodha-post-market-sync"
  | "outbox-worker"
  | "gmail-periodic-sync"
  | "render-keepalive"
  | "recurring-rules-job";

export interface VercelScheduleEntry {
  schedule: string;
  timezone?: string;
  path: string;
  requestMethod?: string;
}

export interface ScheduleBudgetBreakdownItem {
  name: string;
  schedule: string;
  timezone: string;
  path: string;
  dailyMin: number;
  dailyMax: number;
  monthlyExact: number;
  worstCase31Day: number;
}

export interface VercelScheduleBudgetReport {
  year: number;
  month: number;
  daysInMonth: number;
  limit: number;
  totalForMonth: number;
  totalWorstCase31Day: number;
  headroomInMonth: number;
  headroomWorstCase31Day: number;
  withinLimit: boolean;
  breakdown: ScheduleBudgetBreakdownItem[];
}

export interface IstDateTimeParts {
  dateStr: string;
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

export interface CronSlotInfo {
  jobName: CronJobName;
  slot: string;
  dedupKey: string;
}

export interface CronClaimResult {
  claimed: boolean;
  action:
    | "CLAIMED"
    | "RECLAIMED"
    | "ALREADY_COMPLETED"
    | "IN_FLIGHT"
    | "SKIPPED_OVERLAP"
    | "UNAVAILABLE"
    | "LEGACY_LOCKED"
    | "LEGACY_DUPLICATE";
  backend: "db" | "redis_or_memory" | "legacy_ratelimit" | "test_bypass";
  jobName: CronJobName;
  slot: string;
  dedupKey: string;
  runId: string;
  attemptCount?: number;
  reason?: string;
  previousSummary?: unknown;
  legacyLockKey?: string;
  inFlightRedisKey?: string;
  slotDoneRedisKey?: string;
  enforcedFullIdempotency: boolean;
}

export interface RenderKeepaliveOutcome {
  attempted: boolean;
  skipped: boolean;
  healthy: boolean;
  status: "healthy" | "degraded" | "unreachable" | "unconfigured" | "outside_active_hours" | "deduped" | "disabled";
  reason?: string;
  reachable?: boolean;
  ready?: boolean;
  latencyMs?: number;
  runtime?: string | null;
  ocrAvailable?: boolean | null;
  error?: string;
  deduped?: boolean;
}

const SLOT_TTL_SECONDS: Record<CronJobName, number> = {
  "daily-automation": 86_400,
  "zerodha-post-market-sync": 86_400,
  "gmail-periodic-sync": 3_600,
  "outbox-worker": 1_800,
  "render-keepalive": 600,
  "recurring-rules-job": 86_400,
};

const SAFE_SLOT_PATTERN = /^[a-zA-Z0-9:_-]{4,64}$/;

/**
 * Validates strict CRON_SECRET Bearer authentication using constant-time comparison.
 * Returns null if authorized; otherwise returns a 500/401 NextResponse.
 */
export function verifyCronRequestAuth(req: NextRequest, logContext: string): NextResponse | null {
  const isVitest =
    Boolean(process.env.VITEST) &&
    process.env.NODE_ENV === "test" &&
    !process.env.VERCEL_ENV &&
    process.env.ARTHAX_ENV !== "production" &&
    process.env.ARTHAX_ENV !== "staging";
  if (isVitest) {
    return null;
  }

  const cronSecret = (process.env.CRON_SECRET || "").trim();
  const authHeader = req.headers.get("authorization") || "";

  if (!cronSecret || (isProductionOrPreviewEnv() && isPlaceholderSecret(cronSecret))) {
    logger.error("CRON_SECRET missing or placeholder in environment", logContext);
    return NextResponse.json({ error: "Server configuration error" }, { status: 500 });
  }

  const expected = `Bearer ${cronSecret}`;
  if (!constantTimeCompare(authHeader.trim(), expected.trim())) {
    logger.warn(`Unauthorized cron trigger attempt (${logContext})`, logContext);
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  return null;
}

/**
 * Parses a single 5-field cron component into a sorted set of matching integer values.
 */
export function parseCronField(
  rawField: string,
  min: number,
  max: number,
  options?: { normalizeSundaySevenToZero?: boolean }
): Set<number> {
  const field = rawField.trim();
  if (!field) {
    throw new Error(`Empty cron field for range ${min}-${max}`);
  }

  const out = new Set<number>();
  const addVal = (v: number) => {
    if (!Number.isInteger(v) || v < min || v > max) {
      throw new Error(`Cron value ${v} out of range [${min}, ${max}] in field "${rawField}"`);
    }
    const normalized = options?.normalizeSundaySevenToZero && v === 7 ? 0 : v;
    out.add(normalized);
  };

  for (const part of field.split(",")) {
    const token = part.trim();
    if (!token) {
      throw new Error(`Invalid empty list token in cron field "${rawField}"`);
    }

    const [rangeExpr, stepStr, extra] = token.split("/");
    if (extra !== undefined) {
      throw new Error(`Invalid step syntax in cron field "${rawField}"`);
    }

    const step = stepStr === undefined ? 1 : Number(stepStr);
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error(`Invalid step "${stepStr}" in cron field "${rawField}"`);
    }

    if (rangeExpr === "*") {
      for (let v = min; v <= max; v += step) {
        addVal(v);
      }
    } else if (rangeExpr.includes("-")) {
      const [startStr, endStr, extraDash] = rangeExpr.split("-");
      if (extraDash !== undefined) {
        throw new Error(`Invalid range syntax in cron field "${rawField}"`);
      }
      const start = Number(startStr);
      const end = Number(endStr);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start > end) {
        throw new Error(`Invalid range "${rangeExpr}" in cron field "${rawField}"`);
      }
      for (let v = start; v <= end; v += step) {
        addVal(v);
      }
    } else {
      const single = Number(rangeExpr);
      if (stepStr !== undefined) {
        for (let v = single; v <= max; v += step) {
          addVal(v);
        }
      } else {
        addVal(single);
      }
    }
  }

  return out;
}

/**
 * Counts exact executions for a 5-field cron expression in a calendar month.
 */
export function countCronExecutionsForMonth(
  schedule: string,
  year: number,
  month1to12: number
): {
  monthlyExact: number;
  dailyMin: number;
  dailyMax: number;
} {
  const parts = schedule.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(`Expected 5-field cron expression, got "${schedule}"`);
  }

  const [minField, hourField, domField, monthField, dowField] = parts;
  const minutes = parseCronField(minField, 0, 59);
  const hours = parseCronField(hourField, 0, 23);
  const doms = parseCronField(domField, 1, 31);
  const months = parseCronField(monthField, 1, 12);
  const dows = parseCronField(dowField, 0, 7, { normalizeSundaySevenToZero: true });

  const perActiveDay = minutes.size * hours.size;
  if (!months.has(month1to12)) {
    return { monthlyExact: 0, dailyMin: 0, dailyMax: 0 };
  }

  const daysInMonth = new Date(Date.UTC(year, month1to12, 0)).getUTCDate();
  const domWildcard = domField.trim() === "*";
  const dowWildcard = dowField.trim() === "*";

  let activeDays = 0;
  for (let day = 1; day <= daysInMonth; day++) {
    const dow = new Date(Date.UTC(year, month1to12 - 1, day)).getUTCDay();
    const domMatch = doms.has(day);
    const dowMatch = dows.has(dow);
    const dayMatches =
      domWildcard && dowWildcard
        ? true
        : domWildcard
          ? dowMatch
          : dowWildcard
            ? domMatch
            : domMatch || dowMatch;

    if (dayMatches) {
      activeDays += 1;
    }
  }

  return {
    monthlyExact: activeDays * perActiveDay,
    dailyMin: activeDays === daysInMonth ? perActiveDay : 0,
    dailyMax: activeDays > 0 ? perActiveDay : 0,
  };
}

/**
 * Evaluates a vercel.json `schedules` map against the monthly execution limit,
 * including worst-case 31-day month calculation across all 7 starting weekdays.
 */
export function evaluateVercelScheduleBudget(
  schedules: Record<string, VercelScheduleEntry> | undefined,
  options?: { year?: number; month?: number; limit?: number }
): VercelScheduleBudgetReport {
  const year = options?.year ?? 2026;
  const month = options?.month ?? 12; // Dec 2026: 31 days, 23 weekdays
  const limit = options?.limit ?? VERCEL_HOBBY_MONTHLY_EXECUTION_LIMIT;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();

  // All 7 starting-weekday shapes for a 31-day month in 2026 (Jan=Thu, May=Fri, Jul=Wed, Aug=Sat, Oct=Thu, Dec=Tue; plus 2025-03=Sat, 2025-06=Sun, 2025-12=Mon, 2024-07=Mon, 2026-03=Sun)
  const sample31DayMonths: Array<[number, number]> = [
    [2025, 12], // 1st = Mon
    [2026, 12], // 1st = Tue (23 weekdays)
    [2026, 7], // 1st = Wed (23 weekdays)
    [2026, 1], // 1st = Thu (22 weekdays)
    [2026, 5], // 1st = Fri (21 weekdays)
    [2026, 8], // 1st = Sat (21 weekdays)
    [2026, 3], // 1st = Sun (22 weekdays)
  ];

  const entries = Object.entries(schedules || {});
  const breakdown: ScheduleBudgetBreakdownItem[] = entries.map(([name, cfg]) => {
    const exact = countCronExecutionsForMonth(cfg.schedule, year, month);
    const worst31 = Math.max(
      ...sample31DayMonths.map(([y, m]) => countCronExecutionsForMonth(cfg.schedule, y, m).monthlyExact)
    );
    return {
      name,
      schedule: cfg.schedule,
      timezone: cfg.timezone || "UTC",
      path: cfg.path,
      dailyMin: exact.dailyMin,
      dailyMax: exact.dailyMax,
      monthlyExact: exact.monthlyExact,
      worstCase31Day: worst31,
    };
  });

  const totalForMonth = breakdown.reduce((sum, item) => sum + item.monthlyExact, 0);
  const totalWorstCase31Day = Math.max(
    ...sample31DayMonths.map(([y, m]) =>
      entries.reduce((sum, [, cfg]) => sum + countCronExecutionsForMonth(cfg.schedule, y, m).monthlyExact, 0)
    ),
    0
  );

  return {
    year,
    month,
    daysInMonth,
    limit,
    totalForMonth,
    totalWorstCase31Day,
    headroomInMonth: limit - totalForMonth,
    headroomWorstCase31Day: limit - totalWorstCase31Day,
    withinLimit: totalWorstCase31Day <= limit && totalForMonth <= limit,
    breakdown,
  };
}

export function getIstDateTimeParts(date: Date = new Date()): IstDateTimeParts {
  const dateStr = getLocalDateString(date, "Asia/Kolkata");
  const [yStr, mStr, dStr] = dateStr.split("-");
  let hour = 0;
  let minute = 0;

  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "Asia/Kolkata",
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
    }).formatToParts(date);
    const hPart = parts.find((p) => p.type === "hour")?.value;
    const mPart = parts.find((p) => p.type === "minute")?.value;
    hour = Number(hPart ?? 0) % 24;
    minute = Number(mPart ?? 0) % 60;
  } catch {
    const istMs = date.getTime() + 5.5 * 60 * 60 * 1000;
    const istDate = new Date(istMs);
    hour = istDate.getUTCHours();
    minute = istDate.getUTCMinutes();
  }

  return {
    dateStr,
    year: Number(yStr),
    month: Number(mStr),
    day: Number(dStr),
    hour,
    minute,
  };
}

export function isActiveKeepaliveWindowIst(date: Date = new Date()): boolean {
  const { hour } = getIstDateTimeParts(date);
  return hour >= RENDER_ACTIVE_KEEPALIVE_START_HOUR_IST && hour <= RENDER_ACTIVE_KEEPALIVE_END_HOUR_IST;
}

/**
 * Computes deterministic IST schedule slot & dedup key for a cron job.
 */
export function computeCronScheduleSlot(
  jobName: CronJobName,
  options?: { req?: NextRequest; now?: Date }
): CronSlotInfo {
  const reqSlotRaw =
    options?.req?.headers.get("x-cron-slot")?.trim() ||
    options?.req?.nextUrl?.searchParams.get("slot")?.trim() ||
    "";

  if (reqSlotRaw && SAFE_SLOT_PATTERN.test(reqSlotRaw)) {
    return {
      jobName,
      slot: reqSlotRaw,
      dedupKey: `cron:${jobName}:${reqSlotRaw}`,
    };
  }

  const now = options?.now ?? new Date();
  const { dateStr, hour, minute } = getIstDateTimeParts(now);
  const hh = String(hour).padStart(2, "0");

  let slot: string;
  switch (jobName) {
    case "daily-automation": {
      slot = dateStr;
      break;
    }
    case "zerodha-post-market-sync": {
      slot = hour >= 15 ? `${dateStr}:post-market` : `${dateStr}T${hh}`;
      break;
    }
    case "gmail-periodic-sync": {
      slot = `${dateStr}T${hh}`;
      break;
    }
    case "outbox-worker": {
      if (hour >= RENDER_ACTIVE_KEEPALIVE_START_HOUR_IST) {
        if (minute >= 5) {
          const bucketMin = 5 + Math.floor((minute - 5) / 15) * 15;
          slot = `${dateStr}T${hh}:${String(bucketMin).padStart(2, "0")}`;
        } else if (hour === RENDER_ACTIVE_KEEPALIVE_START_HOUR_IST) {
          slot = `${dateStr}T06:00`;
        } else {
          const prevHh = String(hour - 1).padStart(2, "0");
          slot = `${dateStr}T${prevHh}:50`;
        }
      } else {
        const bucketMin = minute >= 30 ? "30" : "00";
        slot = `${dateStr}T${hh}:${bucketMin}`;
      }
      break;
    }
    case "render-keepalive": {
      const bucketMin = Math.floor(minute / 5) * 5;
      slot = `${dateStr}T${hh}:${String(bucketMin).padStart(2, "0")}`;
      break;
    }
    case "recurring-rules-job": {
      slot = dateStr;
      break;
    }
  }

  return {
    jobName,
    slot,
    dedupKey: `cron:${jobName}:${slot}`,
  };
}

function isMissingRpcError(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false;
  const code = String(err.code || "");
  const msg = String(err.message || "").toLowerCase();
  return (
    code === "PGRST202" ||
    code === "42883" ||
    msg.includes("does not exist") ||
    msg.includes("could not find the function")
  );
}

async function safeCheckIdempotencyStrict(
  key: string,
  ttlSeconds: number,
  options: { failClosed: boolean; enforceInTest?: boolean }
): Promise<"claimed" | "duplicate" | "unavailable"> {
  const mod = rateLimitModule as {
    checkAndSetIdempotencyStrict?: typeof rateLimitModule.checkAndSetIdempotencyStrict;
    checkAndSetIdempotency?: typeof rateLimitModule.checkAndSetIdempotency;
  };
  try {
    if (typeof mod.checkAndSetIdempotencyStrict === "function") {
      return await mod.checkAndSetIdempotencyStrict(key, ttlSeconds, options);
    }
  } catch {
    // Partial Vitest proxy mock may throw on unmocked export access
  }
  if (typeof mod.checkAndSetIdempotency === "function") {
    const ok = await mod.checkAndSetIdempotency(key, ttlSeconds, options);
    return ok ? "claimed" : "duplicate";
  }
  return options.failClosed ? "unavailable" : "claimed";
}

async function safeReleaseIdempotencyKey(key: string): Promise<void> {
  if (!key) return;
  try {
    const mod = rateLimitModule as { releaseIdempotency?: (k: string) => Promise<void> };
    if (typeof mod.releaseIdempotency === "function") {
      await mod.releaseIdempotency(key);
    }
  } catch {
    // Safe no-op when test suites mock rateLimit partially
  }
}

export interface ClaimCronExecutionOptions {
  jobName: CronJobName;
  req?: NextRequest;
  now?: Date;
  leaseSeconds?: number;
  allowOverlap?: boolean;
  force?: boolean;
  legacyInFlightLockKey?: string;
  legacyInFlightTtlSeconds?: number;
  enforceInTest?: boolean;
}

/**
 * Claims an idempotent cron execution slot with overlap protection.
 * Uses DB `fn_claim_cron_execution` as authoritative store when available,
 * falling back to Redis/memory coordination when the migration RPC is absent.
 */
export async function claimCronExecution(
  options: ClaimCronExecutionOptions
): Promise<CronClaimResult> {
  const isTest = process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
  const forceParam = options.req?.nextUrl?.searchParams.get("force")?.trim();
  const force = Boolean(options.force || forceParam === "1" || forceParam === "true");
  const slotInfo = computeCronScheduleSlot(options.jobName, { req: options.req, now: options.now });
  const runId = crypto.randomUUID();
  const leaseSeconds = Math.max(10, Math.min(900, options.leaseSeconds ?? 300));
  const hasExplicitSlot = Boolean(
    options.req?.headers.get("x-cron-slot")?.trim() ||
      options.req?.nextUrl?.searchParams.get("slot")?.trim()
  );

  const enforcedFullIdempotency =
    !isTest ||
    Boolean(options.enforceInTest) ||
    process.env.CRON_IDEMPOTENCY_ENFORCE_IN_TEST === "1" ||
    hasExplicitSlot;

  // Legacy test-mode compatibility: honor existing rateLimit mocks without touching unmocked DB
  if (!enforcedFullIdempotency) {
    if (options.legacyInFlightLockKey) {
      const ok = await safeCheckIdempotencyStrict(
        options.legacyInFlightLockKey,
        options.legacyInFlightTtlSeconds ?? leaseSeconds,
        { failClosed: true }
      );
      if (ok !== "claimed") {
        return {
          claimed: false,
          action: "LEGACY_DUPLICATE",
          backend: "legacy_ratelimit",
          jobName: options.jobName,
          slot: slotInfo.slot,
          dedupKey: slotInfo.dedupKey,
          runId,
          reason: `${options.jobName} already active in distributed lock window`,
          legacyLockKey: options.legacyInFlightLockKey,
          enforcedFullIdempotency: false,
        };
      }
      return {
        claimed: true,
        action: "LEGACY_LOCKED",
        backend: "legacy_ratelimit",
        jobName: options.jobName,
        slot: slotInfo.slot,
        dedupKey: slotInfo.dedupKey,
        runId,
        legacyLockKey: options.legacyInFlightLockKey,
        enforcedFullIdempotency: false,
      };
    }

    return {
      claimed: true,
      action: "CLAIMED",
      backend: "test_bypass",
      jobName: options.jobName,
      slot: slotInfo.slot,
      dedupKey: slotInfo.dedupKey,
      runId,
      enforcedFullIdempotency: false,
    };
  }

  // Layer 1: Authoritative PostgreSQL RPC claim
  if (typeof supabaseAdmin?.rpc === "function") {
    try {
      const { data, error } = await supabaseAdmin.rpc("fn_claim_cron_execution", {
        p_job_name: options.jobName,
        p_schedule_slot: slotInfo.slot,
        p_dedup_key: slotInfo.dedupKey,
        p_run_id: runId,
        p_lease_seconds: leaseSeconds,
        p_allow_overlap: Boolean(options.allowOverlap),
        p_force: force,
      });

      if (!error && data && typeof data === "object" && "action" in data) {
        const res = data as {
          action: string;
          claimed?: boolean;
          reason?: string;
          attempt_count?: number;
          summary?: unknown;
        };
        if (res.action === "ALREADY_COMPLETED") {
          return {
            claimed: false,
            action: "ALREADY_COMPLETED",
            backend: "db",
            jobName: options.jobName,
            slot: slotInfo.slot,
            dedupKey: slotInfo.dedupKey,
            runId,
            reason: res.reason || `Cron job ${options.jobName} already completed for slot ${slotInfo.slot}`,
            previousSummary: res.summary,
            enforcedFullIdempotency: true,
          };
        }
        if (res.action === "IN_FLIGHT" || res.action === "SKIPPED_OVERLAP") {
          return {
            claimed: false,
            action: res.action,
            backend: "db",
            jobName: options.jobName,
            slot: slotInfo.slot,
            dedupKey: slotInfo.dedupKey,
            runId,
            reason: res.reason || `Overlapping ${options.jobName} execution active`,
            enforcedFullIdempotency: true,
          };
        }
        return {
          claimed: Boolean(res.claimed),
          action: res.action === "RECLAIMED" ? "RECLAIMED" : "CLAIMED",
          backend: "db",
          jobName: options.jobName,
          slot: slotInfo.slot,
          dedupKey: slotInfo.dedupKey,
          runId,
          attemptCount: typeof res.attempt_count === "number" ? res.attempt_count : 1,
          enforcedFullIdempotency: true,
        };
      }

      if (error && !isMissingRpcError(error)) {
        logger.warn(
          `DB cron claim RPC failed (${error.message}); falling back to strict distributed lock`,
          "CronExecution",
          { jobName: options.jobName, slot: slotInfo.slot }
        );
      }
    } catch (err) {
      logger.warn("DB cron claim threw exception; falling back to strict distributed lock", "CronExecution", {
        jobName: options.jobName,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Layer 2: Redis / In-Memory strict lock + slot dedup
  const inFlightRedisKey = `cron:inflight:${options.jobName}`;
  const slotDoneRedisKey = `cron:slot_done:${slotInfo.dedupKey}`;

  if (!options.allowOverlap) {
    const inFlightStatus = await safeCheckIdempotencyStrict(inFlightRedisKey, leaseSeconds, {
      failClosed: true,
      enforceInTest: options.enforceInTest,
    });
    if (inFlightStatus === "unavailable") {
      return {
        claimed: false,
        action: "UNAVAILABLE",
        backend: "redis_or_memory",
        jobName: options.jobName,
        slot: slotInfo.slot,
        dedupKey: slotInfo.dedupKey,
        runId,
        reason: "Distributed coordination lock unavailable; failing closed",
        enforcedFullIdempotency: true,
      };
    }
    if (inFlightStatus === "duplicate") {
      return {
        claimed: false,
        action: "SKIPPED_OVERLAP",
        backend: "redis_or_memory",
        jobName: options.jobName,
        slot: slotInfo.slot,
        dedupKey: slotInfo.dedupKey,
        runId,
        reason: `Overlapping ${options.jobName} execution is already active`,
        enforcedFullIdempotency: true,
      };
    }
  }

  if (!force) {
    const slotStatus = await safeCheckIdempotencyStrict(slotDoneRedisKey, SLOT_TTL_SECONDS[options.jobName], {
      failClosed: false,
      enforceInTest: options.enforceInTest,
    });
    if (slotStatus === "duplicate") {
      if (!options.allowOverlap) {
        await safeReleaseIdempotencyKey(inFlightRedisKey);
      }
      return {
        claimed: false,
        action: "ALREADY_COMPLETED",
        backend: "redis_or_memory",
        jobName: options.jobName,
        slot: slotInfo.slot,
        dedupKey: slotInfo.dedupKey,
        runId,
        reason: `${options.jobName} already completed for slot ${slotInfo.slot}`,
        enforcedFullIdempotency: true,
      };
    }
  } else {
    // Re-claim slotDone key cleanly on forced runs
    await safeReleaseIdempotencyKey(slotDoneRedisKey);
    await safeCheckIdempotencyStrict(slotDoneRedisKey, SLOT_TTL_SECONDS[options.jobName], {
      failClosed: false,
      enforceInTest: options.enforceInTest,
    });
  }

  return {
    claimed: true,
    action: "CLAIMED",
    backend: "redis_or_memory",
    jobName: options.jobName,
    slot: slotInfo.slot,
    dedupKey: slotInfo.dedupKey,
    runId,
    attemptCount: 1,
    inFlightRedisKey: options.allowOverlap ? undefined : inFlightRedisKey,
    slotDoneRedisKey,
    enforcedFullIdempotency: true,
  };
}

/**
 * Completes, fails, or skips a claimed cron execution slot.
 * - COMPLETED retains the slot dedup key so retries in the same window are skipped.
 * - FAILED / SKIPPED clears the slot lock so immediate retries can recover cleanly.
 */
export async function finishCronExecution(
  claim: CronClaimResult,
  outcome: {
    status: "COMPLETED" | "FAILED" | "SKIPPED";
    summary?: Record<string, unknown>;
    errorMessage?: string;
  }
): Promise<void> {
  if (!claim.claimed) return;

  if (claim.backend === "legacy_ratelimit" && claim.legacyLockKey) {
    await safeReleaseIdempotencyKey(claim.legacyLockKey);
    return;
  }

  if (claim.backend === "test_bypass") {
    return;
  }

  if (claim.backend === "db" && typeof supabaseAdmin?.rpc === "function") {
    try {
      await supabaseAdmin.rpc("fn_finish_cron_execution", {
        p_dedup_key: claim.dedupKey,
        p_run_id: claim.runId,
        p_status: outcome.status,
        p_summary: outcome.summary ?? {},
        p_error_message: outcome.errorMessage ?? null,
      });
    } catch (err) {
      logger.warn("Failed to record cron execution finish in DB", "CronExecution", {
        jobName: claim.jobName,
        slot: claim.slot,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  if (claim.inFlightRedisKey) {
    await safeReleaseIdempotencyKey(claim.inFlightRedisKey);
  }
  if (outcome.status !== "COMPLETED" && claim.slotDoneRedisKey) {
    await safeReleaseIdempotencyKey(claim.slotDoneRedisKey);
  }
}

export function buildSkippedCronResponse(claim: CronClaimResult): NextResponse {
  if (claim.action === "UNAVAILABLE") {
    return NextResponse.json(
      {
        status: "failed",
        success: false,
        error: claim.reason || "Distributed cron lock unavailable",
        execution: {
          jobName: claim.jobName,
          slot: claim.slot,
          dedupKey: claim.dedupKey,
          action: claim.action,
        },
        timestamp: new Date().toISOString(),
      },
      { status: 503 }
    );
  }

  return NextResponse.json(
    {
      status: "skipped",
      success: true,
      idempotentReplay: claim.action === "ALREADY_COMPLETED",
      reason: claim.reason || "Cron execution skipped",
      ...(claim.previousSummary !== undefined ? { previousSummary: claim.previousSummary } : {}),
      execution: {
        jobName: claim.jobName,
        slot: claim.slot,
        dedupKey: claim.dedupKey,
        action: claim.action,
      },
      timestamp: new Date().toISOString(),
    },
    { status: 200 }
  );
}

/**
 * Consolidated Render Python keep-alive helper.
 * Piggybacked onto active daytime outbox-worker ticks (`06:00-23:59 IST`) and
 * also usable directly by `/api/v1/jobs/keepalive` with dedup cooldown protection.
 */
export async function pingRenderKeepaliveIfDue(options?: {
  enabled?: boolean;
  activeHoursOnly?: boolean;
  force?: boolean;
  timeoutMs?: number;
  enforceDedup?: boolean;
  enforceInTest?: boolean;
  now?: Date;
}): Promise<RenderKeepaliveOutcome> {
  if (options?.enabled === false) {
    return {
      attempted: false,
      skipped: true,
      healthy: true,
      status: "disabled",
      reason: "Render keepalive disabled for this invocation",
    };
  }

  const externalUrl = (process.env.PYTHON_BACKEND_URL || process.env.PYTHON_SERVICE_URL || "")
    .trim()
    .replace(/\/+$/, "");

  if (!externalUrl) {
    return {
      attempted: false,
      skipped: true,
      healthy: true,
      status: "unconfigured",
      reason: "External Python backend (PYTHON_BACKEND_URL or PYTHON_SERVICE_URL) is not configured",
    };
  }

  if (options?.activeHoursOnly !== false && !options?.force && !isActiveKeepaliveWindowIst(options?.now)) {
    return {
      attempted: false,
      skipped: true,
      healthy: true,
      status: "outside_active_hours",
      reason: "Outside 06:00-23:59 IST active keepalive window",
    };
  }

  const isTest = process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
  const enforceInTest = Boolean(options?.enforceInTest || process.env.CRON_IDEMPOTENCY_ENFORCE_IN_TEST === "1");
  const useDedup = Boolean(options?.enforceDedup !== false && !options?.force && (!isTest || enforceInTest));
  const dedupKey = "render_keepalive_ping_dedup";

  if (useDedup) {
    const status = await safeCheckIdempotencyStrict(dedupKey, RENDER_KEEPALIVE_COOLDOWN_SECONDS, {
      failClosed: false,
      enforceInTest,
    });
    if (status === "duplicate") {
      return {
        attempted: false,
        skipped: true,
        healthy: true,
        deduped: true,
        status: "deduped",
        reason: `Render keepalive already pinged within ${RENDER_KEEPALIVE_COOLDOWN_SECONDS}s cooldown window`,
      };
    }
  }

  try {
    const readiness = await checkPythonServiceReadiness(externalUrl, {
      timeoutMs: options?.timeoutMs ?? 45_000,
      healthPath: "/api/py/health",
    });

    if (!readiness.healthy && useDedup) {
      await safeReleaseIdempotencyKey(dedupKey);
    }

    return {
      attempted: true,
      skipped: false,
      healthy: readiness.healthy,
      status: readiness.status,
      reachable: readiness.reachable,
      ready: readiness.ready,
      latencyMs: readiness.latencyMs,
      runtime: typeof readiness.payload?.runtime === "string" ? readiness.payload.runtime : null,
      ocrAvailable: typeof readiness.payload?.ocr_available === "boolean" ? readiness.payload.ocr_available : null,
      ...(readiness.error ? { error: readiness.error } : {}),
    };
  } catch (err: unknown) {
    if (useDedup) {
      await safeReleaseIdempotencyKey(dedupKey);
    }
    return {
      attempted: true,
      skipped: false,
      healthy: false,
      status: "unreachable",
      reachable: false,
      ready: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
