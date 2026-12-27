import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { PGlite } from "@electric-sql/pglite";
import {
  VERCEL_HOBBY_MONTHLY_EXECUTION_LIMIT,
  computeCronScheduleSlot,
  countCronExecutionsForMonth,
  evaluateVercelScheduleBudget,
  isActiveKeepaliveWindowIst,
} from "@/utils/cronExecution";

describe("Vercel Schedule Budget, Render Keepalive Consolidation & Cron Idempotency", () => {
  const originalEnv = { ...process.env };
  const originalFetch = global.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env = {
      ...originalEnv,
      NODE_ENV: "test",
      VITEST: "true",
      CRON_SECRET: "super-strong-cron-secret-value-2026",
    };
  });

  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("@/utils/supabase/admin");
    vi.doUnmock("@/utils/outboxWorker");
    vi.doUnmock("@/utils/zerodhaCron");
    vi.doUnmock("@/utils/gmail");
    vi.doUnmock("@/utils/recurringJobs");
    vi.doUnmock("@/utils/taxAutoUpdater");
    vi.doUnmock("@/lib/backend/emailAlerts");
    vi.doUnmock("@/utils/redis");
    vi.useRealTimers();
    process.env = { ...originalEnv };
    global.fetch = originalFetch;
  });

  describe("1. Monthly Vercel Schedule Budget Math & Route Integrity", () => {
    it("enforces vercel.json monthly schedule budget <= 4,000 with headroom and exact per-job counts", () => {
      const vercelPath = path.join(process.cwd(), "vercel.json");
      const vercelConfig = JSON.parse(fs.readFileSync(vercelPath, "utf8")) as {
        schedules: Record<string, { schedule: string; timezone?: string; path: string; requestMethod?: string }>;
      };

      const dec2026 = evaluateVercelScheduleBudget(vercelConfig.schedules, { year: 2026, month: 12 });
      const nov2026 = evaluateVercelScheduleBudget(vercelConfig.schedules, { year: 2026, month: 11 });
      const feb2026 = evaluateVercelScheduleBudget(vercelConfig.schedules, { year: 2026, month: 2 });

      // Dec 2026 has 31 days and 23 weekdays (worst-case 31-day month):
      // daily-automation (31) + zerodha-post-market-sync (23) + outbox-worker (2232) + outbox-worker-overnight (186) + gmail-periodic-sync (558) = 3030
      expect(dec2026.totalForMonth).toBe(3030);
      expect(dec2026.totalWorstCase31Day).toBe(3030);
      expect(dec2026.limit).toBe(VERCEL_HOBBY_MONTHLY_EXECUTION_LIMIT);
      expect(dec2026.withinLimit).toBe(true);
      expect(dec2026.headroomWorstCase31Day).toBe(970);

      // Nov 2026 (30 days, 21 weekdays): 30 + 21 + 2160 + 180 + 540 = 2931
      expect(nov2026.totalForMonth).toBe(2931);
      // Feb 2026 (28 days, 20 weekdays): 28 + 20 + 2016 + 168 + 504 = 2736
      expect(feb2026.totalForMonth).toBe(2736);

      // Verify exact pre-remediation baseline math for comparison (5,820 worst-case)
      const legacyTotal = evaluateVercelScheduleBudget(
        {
          "daily-automation": { schedule: "30 9 * * *", path: "/api/v1/automation/cron" },
          "zerodha-post-market-sync": { schedule: "45 15 * * 1-5", path: "/api/v1/integrations/zerodha/cron" },
          "outbox-worker": { schedule: "*/15 * * * *", path: "/api/v1/jobs/outbox" },
          "gmail-periodic-sync": { schedule: "0 6-23 * * *", path: "/api/v1/integrations/gmail/cron" },
          "render-keepalive": { schedule: "*/15 6-23 * * *", path: "/api/v1/jobs/keepalive" },
        },
        { year: 2026, month: 12 }
      );
      expect(legacyTotal.totalWorstCase31Day).toBe(5820);
      expect(legacyTotal.withinLimit).toBe(false);
      expect(legacyTotal.totalWorstCase31Day - dec2026.totalWorstCase31Day).toBe(2790);

      // Verify every scheduled path maps to a real Next.js App Router route file
      for (const [name, cfg] of Object.entries(vercelConfig.schedules)) {
        expect(cfg.timezone, `schedule ${name} timezone`).toBe("Asia/Kolkata");
        expect(cfg.requestMethod, `schedule ${name} requestMethod`).toBe("GET");
        const cleanPath = cfg.path.split("?")[0].replace(/^\/+/, "");
        const routeFile = path.join(process.cwd(), "src", "app", cleanPath, "route.ts");
        expect(fs.existsSync(routeFile), `Missing route file for ${name}: ${routeFile}`).toBe(true);
      }
    });

    it("computes cron field and month execution counts accurately and rejects invalid cron expressions", () => {
      expect(countCronExecutionsForMonth("*/15 * * * *", 2026, 12).monthlyExact).toBe(2976);
      expect(countCronExecutionsForMonth("5,20,35,50 6-23 * * *", 2026, 12).monthlyExact).toBe(2232);
      expect(countCronExecutionsForMonth("30 0-5 * * *", 2026, 12).monthlyExact).toBe(186);
      expect(countCronExecutionsForMonth("0 6-23 * * *", 2026, 12).monthlyExact).toBe(558);
      expect(countCronExecutionsForMonth("45 15 * * 1-5", 2026, 12).monthlyExact).toBe(23);
      expect(countCronExecutionsForMonth("30 9 * * *", 2026, 12).monthlyExact).toBe(31);
      expect(() => countCronExecutionsForMonth("invalid cron", 2026, 12)).toThrow();
      expect(() => countCronExecutionsForMonth("99 9 * * *", 2026, 12)).toThrow();
    });
  });

  describe("2. IST Schedule Slot & Active Window Calculation", () => {
    it("maps IST timestamps into deterministic per-job schedule slots and respects 06:00-23:59 IST active keepalive window", () => {
      // 09:32 IST on 2026-12-17 = 04:02 UTC
      const morningIst = new Date("2026-12-17T04:02:00Z");
      expect(isActiveKeepaliveWindowIst(morningIst)).toBe(true);
      expect(computeCronScheduleSlot("daily-automation", { now: morningIst })).toEqual({
        jobName: "daily-automation",
        slot: "2026-12-17",
        dedupKey: "cron:daily-automation:2026-12-17",
      });
      expect(computeCronScheduleSlot("gmail-periodic-sync", { now: morningIst })).toEqual({
        jobName: "gmail-periodic-sync",
        slot: "2026-12-17T09",
        dedupKey: "cron:gmail-periodic-sync:2026-12-17T09",
      });
      expect(computeCronScheduleSlot("outbox-worker", { now: new Date("2026-12-17T03:38:00Z") })).toEqual({
        // 09:08 IST -> 09:05 slot
        jobName: "outbox-worker",
        slot: "2026-12-17T09:05",
        dedupKey: "cron:outbox-worker:2026-12-17T09:05",
      });
      expect(computeCronScheduleSlot("outbox-worker", { now: new Date("2026-12-17T03:54:00Z") })).toEqual({
        // 09:24 IST -> 09:20 slot
        jobName: "outbox-worker",
        slot: "2026-12-17T09:20",
        dedupKey: "cron:outbox-worker:2026-12-17T09:20",
      });

      // 02:32 IST on 2026-12-17 = 2026-12-16T21:02:00Z (outside active keepalive window)
      const overnightIst = new Date("2026-12-16T21:02:00Z");
      expect(isActiveKeepaliveWindowIst(overnightIst)).toBe(false);
      expect(computeCronScheduleSlot("outbox-worker", { now: overnightIst })).toEqual({
        jobName: "outbox-worker",
        slot: "2026-12-17T02:30",
        dedupKey: "cron:outbox-worker:2026-12-17T02:30",
      });

      // Zerodha distinguishes pre-15:00 IST manual runs vs 15:45 IST post-market slot
      expect(computeCronScheduleSlot("zerodha-post-market-sync", { now: morningIst }).slot).toBe("2026-12-17T09");
      const postMarketIst = new Date("2026-12-17T10:15:00Z"); // 15:45 IST
      expect(computeCronScheduleSlot("zerodha-post-market-sync", { now: postMarketIst }).slot).toBe(
        "2026-12-17:post-market"
      );
    });
  });

  describe("3. Live PGlite Cron Execution Idempotency, Overlap & Lease Recovery", () => {
    it("enforces service_role-only access, slot dedup, cross-slot overlap skip, run_id fencing, failure recovery, and lease expiry", async () => {
      const db = new PGlite();
      try {
        await db.exec(`
          CREATE SCHEMA IF NOT EXISTS auth;
          DO $$ BEGIN CREATE ROLE anon; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
          DO $$ BEGIN CREATE ROLE authenticated; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
          DO $$ BEGIN CREATE ROLE service_role; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
          CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
            SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
          $$;
          CREATE OR REPLACE FUNCTION public.fn_get_caller_role() RETURNS text LANGUAGE sql STABLE AS $$
            SELECT coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), 'authenticated');
          $$;
        `);

        const migrationSql = fs.readFileSync(
          path.join(process.cwd(), "supabase/migrations/20261217000002_cron_execution_idempotency.sql"),
          "utf8"
        );
        await db.exec(migrationSql);

        // 1. Verify RLS enabled & non-service_role blocked from RPCs and direct table access
        await db.query(`SELECT set_config('role', 'authenticated', false)`);
        await db.query(`SELECT set_config('request.jwt.claim.role', 'authenticated', false)`);
        await expect(
          db.query(
            `SELECT public.fn_claim_cron_execution('outbox-worker', '2026-12-17T09:05', 'cron:outbox-worker:2026-12-17T09:05', 'run-unauth', 300, false, false)`
          )
        ).rejects.toThrow(/Unauthorized|permission denied/i);

        await db.query(`RESET ROLE`);
        await db.query(`SELECT set_config('request.jwt.claim.role', 'service_role', false)`);

        // 2. Claim initial slot
        const claim1 = (
          await db.query<{ res: { action: string; claimed: boolean; attempt_count: number } }>(
            `SELECT public.fn_claim_cron_execution('outbox-worker', '2026-12-17T09:05', 'cron:outbox-worker:2026-12-17T09:05', 'run-1', 300, false, false) AS res`
          )
        ).rows[0].res;
        expect(claim1).toMatchObject({ action: "CLAIMED", claimed: true, attempt_count: 1 });

        // 3. Same-slot concurrent trigger -> IN_FLIGHT
        const sameSlotInFlight = (
          await db.query<{ res: { action: string; claimed: boolean } }>(
            `SELECT public.fn_claim_cron_execution('outbox-worker', '2026-12-17T09:05', 'cron:outbox-worker:2026-12-17T09:05', 'run-2', 300, false, false) AS res`
          )
        ).rows[0].res;
        expect(sameSlotInFlight).toMatchObject({ action: "IN_FLIGHT", claimed: false });

        // 4. Different-slot trigger while run-1 active -> SKIPPED_OVERLAP
        const overlap = (
          await db.query<{ res: { action: string; claimed: boolean; active_run_id: string } }>(
            `SELECT public.fn_claim_cron_execution('outbox-worker', '2026-12-17T09:20', 'cron:outbox-worker:2026-12-17T09:20', 'run-3', 300, false, false) AS res`
          )
        ).rows[0].res;
        expect(overlap).toMatchObject({ action: "SKIPPED_OVERLAP", claimed: false, active_run_id: "run-1" });

        // 5. Wrong run_id cannot finalize run-1's lock
        const badFinish = (
          await db.query<{ res: { updated: boolean } }>(
            `SELECT public.fn_finish_cron_execution('cron:outbox-worker:2026-12-17T09:05', 'wrong-run-id', 'FAILED', '{}'::jsonb, 'spoof') AS res`
          )
        ).rows[0].res;
        expect(badFinish.updated).toBe(false);

        // 6. Fail run-1 cleanly -> retry in same slot RECLAIMED with attempt_count=2
        const failFinish = (
          await db.query<{ res: { updated: boolean; status: string } }>(
            `SELECT public.fn_finish_cron_execution('cron:outbox-worker:2026-12-17T09:05', 'run-1', 'FAILED', '{}'::jsonb, 'transient RPC error') AS res`
          )
        ).rows[0].res;
        expect(failFinish).toEqual({ updated: true, status: "FAILED" });

        const reclaim = (
          await db.query<{ res: { action: string; claimed: boolean; attempt_count: number } }>(
            `SELECT public.fn_claim_cron_execution('outbox-worker', '2026-12-17T09:05', 'cron:outbox-worker:2026-12-17T09:05', 'run-1b', 300, false, false) AS res`
          )
        ).rows[0].res;
        expect(reclaim).toMatchObject({ action: "RECLAIMED", claimed: true, attempt_count: 2 });

        // 7. Complete run-1b -> replay in same slot returns ALREADY_COMPLETED with cached summary
        await db.query(
          `SELECT public.fn_finish_cron_execution('cron:outbox-worker:2026-12-17T09:05', 'run-1b', 'COMPLETED', '{"completed":4}'::jsonb, NULL)`
        );
        const replay = (
          await db.query<{ res: { action: string; claimed: boolean; summary: { completed: number } } }>(
            `SELECT public.fn_claim_cron_execution('outbox-worker', '2026-12-17T09:05', 'cron:outbox-worker:2026-12-17T09:05', 'run-1c', 300, false, false) AS res`
          )
        ).rows[0].res;
        expect(replay).toMatchObject({
          action: "ALREADY_COMPLETED",
          claimed: false,
          summary: { completed: 4 },
        });

        // 8. Expired RUNNING lease is automatically recovered
        await db.query(
          `INSERT INTO public.cron_execution_locks (job_name, schedule_slot, dedup_key, run_id, status, lease_expires_at)
           VALUES ('daily-automation', '2026-12-16', 'cron:daily-automation:2026-12-16', 'stale-run', 'RUNNING', timezone('utc'::text, now()) - interval '10 minutes')`
        );
        const recovered = (
          await db.query<{ res: { action: string; claimed: boolean; attempt_count: number } }>(
            `SELECT public.fn_claim_cron_execution('daily-automation', '2026-12-16', 'cron:daily-automation:2026-12-16', 'fresh-run', 300, false, false) AS res`
          )
        ).rows[0].res;
        expect(recovered).toMatchObject({ action: "RECLAIMED", claimed: true, attempt_count: 2 });

        // 9. Prune removes old finished rows while keeping recent/active rows
        await db.query(
          `UPDATE public.cron_execution_locks SET updated_at = timezone('utc'::text, now()) - interval '45 days' WHERE dedup_key = 'cron:outbox-worker:2026-12-17T09:05'`
        );
        const pruned = (
          await db.query<{ pruned: number }>(`SELECT public.fn_prune_cron_execution_locks(30, 100) AS pruned`)
        ).rows[0].pruned;
        expect(pruned).toBe(1);
      } finally {
        await db.close();
      }
    }, 20000);
  });

  describe("4. Consolidated Render Keepalive, Overlap Skip, Idempotent Replay & Failure Recovery in Routes", () => {
    it("outbox-worker piggybacks Render keepalive during active IST hours, dedups rapid retries, skips overnight, and never fails outbox on Render 503", async () => {
      vi.useFakeTimers();
      // 09:05 IST = 03:35 UTC
      vi.setSystemTime(new Date("2026-12-17T03:35:00Z"));

      process.env.CRON_IDEMPOTENCY_ENFORCE_IN_TEST = "1";
      process.env.PYTHON_BACKEND_URL = "https://arthax-python-engine.onrender.com";

      const processOutboxMock = vi.fn().mockResolvedValue({
        success: true,
        status: "completed",
        workerId: "worker-1",
        recovered: 0,
        claimed: 2,
        completed: 2,
        failed: 0,
        errors: [],
      });

      vi.doMock("@/utils/redis", () => ({ isRedisConfigured: false, redis: null }));
      vi.doMock("@/utils/supabase/admin", () => ({ supabaseAdmin: { rpc: undefined, from: vi.fn() } }));
      vi.doMock("@/utils/outboxWorker", () => ({ processOutboxBatch: processOutboxMock }));

      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ status: "healthy", ready: true, runtime: "render-container-python", ocr_available: true }),
      });

      const { GET } = await import("@/app/api/v1/jobs/outbox/route");

      // 1. First daytime run executes outbox + pings Render keepalive
      const res1 = await GET(new NextRequest("https://arthax.vercel.app/api/v1/jobs/outbox"));
      expect(res1.status).toBe(200);
      const body1 = await res1.json();
      expect(body1.completed).toBe(2);
      expect(body1.keepalive).toMatchObject({ attempted: true, healthy: true, status: "healthy" });
      expect(processOutboxMock).toHaveBeenCalledTimes(1);
      expect(global.fetch).toHaveBeenCalledTimes(1);

      // 2. Duplicate retry within same 09:05 slot is idempotently skipped (zero outbox + zero Render ping!)
      const res2 = await GET(new NextRequest("https://arthax.vercel.app/api/v1/jobs/outbox"));
      expect(res2.status).toBe(200);
      const body2 = await res2.json();
      expect(body2).toMatchObject({ status: "skipped", idempotentReplay: true });
      expect(processOutboxMock).toHaveBeenCalledTimes(1);
      expect(global.fetch).toHaveBeenCalledTimes(1);

      // 3. Forced manual run 10s later executes outbox but keepalive ping is deduped within 180s cooldown
      const res3 = await GET(new NextRequest("https://arthax.vercel.app/api/v1/jobs/outbox?force=1"));
      expect(res3.status).toBe(200);
      const body3 = await res3.json();
      expect(body3.completed).toBe(2);
      expect(body3.keepalive).toMatchObject({ attempted: false, skipped: true, deduped: true, status: "deduped" });
      expect(processOutboxMock).toHaveBeenCalledTimes(2);
      expect(global.fetch).toHaveBeenCalledTimes(1);

      // 4. Overnight schedule (?keepalive=0) at 02:30 IST skips keepalive cleanly
      vi.setSystemTime(new Date("2026-12-17T21:00:00Z")); // 2026-12-18T02:30 IST
      const res4 = await GET(new NextRequest("https://arthax.vercel.app/api/v1/jobs/outbox?keepalive=0"));
      expect(res4.status).toBe(200);
      const body4 = await res4.json();
      expect(body4.keepalive).toMatchObject({ attempted: false, skipped: true, status: "disabled" });
      expect(processOutboxMock).toHaveBeenCalledTimes(3);

      // 5. Render unreachable during daytime outbox tick does NOT fail the outbox batch
      vi.setSystemTime(new Date("2026-12-18T04:05:00Z")); // 2026-12-18T09:35 IST
      global.fetch = vi.fn().mockRejectedValueOnce(new Error("connect ETIMEDOUT"));
      const res5 = await GET(new NextRequest("https://arthax.vercel.app/api/v1/jobs/outbox"));
      expect(res5.status).toBe(200);
      const body5 = await res5.json();
      expect(body5.success).toBe(true);
      expect(body5.keepalive).toMatchObject({ attempted: true, healthy: false, status: "unreachable" });
    });

    it("prevents overlapping outbox-worker executions and recovers cleanly after a failed batch", async () => {
      process.env.CRON_IDEMPOTENCY_ENFORCE_IN_TEST = "1";
      vi.doMock("@/utils/redis", () => ({ isRedisConfigured: false, redis: null }));
      vi.doMock("@/utils/supabase/admin", () => ({ supabaseAdmin: { rpc: undefined, from: vi.fn() } }));

      let releaseSlowRun!: () => void;
      const slowGate = new Promise<void>((resolve) => {
        releaseSlowRun = resolve;
      });

      const processOutboxMock = vi
        .fn()
        .mockImplementationOnce(async () => {
          await slowGate;
          return {
            success: false,
            status: "failed",
            workerId: "w-fail",
            recovered: 0,
            claimed: 0,
            completed: 0,
            failed: 0,
            errors: ["Transient DB error"],
          };
        })
        .mockResolvedValueOnce({
          success: true,
          status: "completed",
          workerId: "w-retry",
          recovered: 0,
          claimed: 1,
          completed: 1,
          failed: 0,
          errors: [],
        });

      vi.doMock("@/utils/outboxWorker", () => ({ processOutboxBatch: processOutboxMock }));

      const { GET } = await import("@/app/api/v1/jobs/outbox/route");

      // Launch slow run in slot A
      const pSlow = GET(
        new NextRequest("https://arthax.vercel.app/api/v1/jobs/outbox", {
          headers: { "x-cron-slot": "2026-12-17T10:05" },
        })
      );
      await new Promise((r) => setTimeout(r, 25));

      // Overlapping invocation in slot B must skip cleanly without entering processOutboxBatch
      const overlapRes = await GET(
        new NextRequest("https://arthax.vercel.app/api/v1/jobs/outbox", {
          headers: { "x-cron-slot": "2026-12-17T10:20" },
        })
      );
      expect(overlapRes.status).toBe(200);
      const overlapJson = await overlapRes.json();
      expect(overlapJson).toMatchObject({
        status: "skipped",
        idempotentReplay: false,
      });
      expect(processOutboxMock).toHaveBeenCalledTimes(1);

      // Let slow run fail (500) -> lock released so immediate retry in slot A recovers!
      releaseSlowRun();
      const slowRes = await pSlow;
      expect(slowRes.status).toBe(500);

      const retryRes = await GET(
        new NextRequest("https://arthax.vercel.app/api/v1/jobs/outbox", {
          headers: { "x-cron-slot": "2026-12-17T10:05" },
        })
      );
      expect(retryRes.status).toBe(200);
      const retryJson = await retryRes.json();
      expect(retryJson.completed).toBe(1);
      expect(processOutboxMock).toHaveBeenCalledTimes(2);
    });

    it("enforces idempotent slot deduplication and failure recovery across daily-automation, gmail-periodic-sync, and zerodha-post-market-sync while preserving auth", async () => {
      process.env.CRON_IDEMPOTENCY_ENFORCE_IN_TEST = "1";
      vi.doMock("@/utils/redis", () => ({ isRedisConfigured: false, redis: null }));

      const syncGmailMock = vi
        .fn()
        .mockResolvedValueOnce({
          success: false,
          statementsCount: 0,
          transactionsImported: 0,
          duplicatesSkipped: 0,
          error: "Transient Gmail 503",
        })
        .mockResolvedValue({
          success: true,
          statementsCount: 1,
          casStatementsCount: 0,
          transactionsImported: 3,
          duplicatesSkipped: 0,
        });

      const runRecurringMock = vi.fn().mockResolvedValue({ success: true, processed: 1, errors: [] });
      const runZerodhaMock = vi.fn().mockResolvedValue({
        status: "completed",
        success: true,
        results: [{ userId: "u1", autoLoginSuccess: true, syncSuccess: true }],
        timestamp: new Date().toISOString(),
      });

      vi.doMock("@/utils/gmail", () => ({ syncUserGmailStatements: syncGmailMock }));
      vi.doMock("@/utils/recurringJobs", () => ({ runRecurringJobs: runRecurringMock, computeNextRunDate: vi.fn() }));
      vi.doMock("@/utils/zerodhaCron", () => ({ runZerodhaCronSync: runZerodhaMock }));
      vi.doMock("@/utils/taxAutoUpdater", () => ({ checkAndAutoUpdateTaxRules: vi.fn().mockResolvedValue({ updated: false }) }));
      vi.doMock("@/utils/outboxWorker", () => ({
        processOutboxBatch: vi.fn().mockResolvedValue({
          success: true,
          status: "completed",
          workerId: "w",
          recovered: 0,
          claimed: 0,
          completed: 0,
          failed: 0,
          errors: [],
        }),
      }));
      vi.doMock("@/lib/backend/emailAlerts", () => ({
        runScheduledEmailAlertsBatch: vi.fn().mockResolvedValue({ success: true, checkedUsers: 0, emailsSent: 0, errors: [] }),
      }));
      vi.doMock("@/utils/supabase/admin", () => ({
        supabaseAdmin: {
          rpc: undefined,
          from: vi.fn().mockImplementation((table: string) => {
            if (table === "gmail_integrations") {
              return {
                select: vi.fn().mockReturnValue({
                  neq: vi.fn().mockReturnValue({
                    order: vi.fn().mockReturnValue({
                      limit: vi.fn().mockResolvedValue({
                        data: [
                          {
                            user_id: "u1",
                            email_address: "u1@example.com",
                            sync_status: "ACTIVE",
                            auto_sync_enabled: true,
                            last_sync_at: new Date(Date.now() - 3 * 3600_000).toISOString(),
                          },
                        ],
                        error: null,
                      }),
                    }),
                  }),
                }),
              };
            }
            return {
              select: vi.fn().mockReturnThis(),
              eq: vi.fn().mockReturnThis(),
              lt: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue({ data: [], error: null }),
              }),
            };
          }),
        },
      }));

      const { GET: gmailGet } = await import("@/app/api/v1/integrations/gmail/cron/route");
      const { GET: zerodhaGet } = await import("@/app/api/v1/integrations/zerodha/cron/route");
      const { GET: autoGet } = await import("@/app/api/v1/automation/cron/route");

      // Gmail: 1st attempt fails all users -> slot released -> 2nd attempt succeeds -> 3rd attempt in same slot skipped!
      const g1 = await gmailGet(
        new NextRequest("https://arthax.vercel.app/api/v1/integrations/gmail/cron", {
          headers: { "x-cron-slot": "2026-12-17T10" },
        })
      );
      expect((await g1.json()).status).toBe("failed");

      const g2 = await gmailGet(
        new NextRequest("https://arthax.vercel.app/api/v1/integrations/gmail/cron", {
          headers: { "x-cron-slot": "2026-12-17T10" },
        })
      );
      expect((await g2.json()).status).toBe("completed");

      const g3 = await gmailGet(
        new NextRequest("https://arthax.vercel.app/api/v1/integrations/gmail/cron", {
          headers: { "x-cron-slot": "2026-12-17T10" },
        })
      );
      expect(await g3.json()).toMatchObject({ status: "skipped", idempotentReplay: true });
      expect(syncGmailMock).toHaveBeenCalledTimes(2);

      // Zerodha: 1st completes -> 2nd in same slot skipped!
      const z1 = await zerodhaGet(
        new NextRequest("https://arthax.vercel.app/api/v1/integrations/zerodha/cron", {
          headers: { "x-cron-slot": "2026-12-17:post-market" },
        })
      );
      expect((await z1.json()).status).toBe("completed");

      const z2 = await zerodhaGet(
        new NextRequest("https://arthax.vercel.app/api/v1/integrations/zerodha/cron", {
          headers: { "x-cron-slot": "2026-12-17:post-market" },
        })
      );
      expect(await z2.json()).toMatchObject({ status: "skipped", idempotentReplay: true });
      expect(runZerodhaMock).toHaveBeenCalledTimes(1);

      // Daily Automation: preserves recurring + zerodha + gmail -> 2nd in same daily slot skipped!
      process.env.RUN_SUB_CRONS_IN_TEST = "1";
      const a1 = await autoGet(
        new NextRequest("https://arthax.vercel.app/api/v1/automation/cron", {
          headers: { "x-cron-slot": "2026-12-17" },
        })
      );
      expect((await a1.json()).status).toBe("completed");

      const a2 = await autoGet(
        new NextRequest("https://arthax.vercel.app/api/v1/automation/cron", {
          headers: { "x-cron-slot": "2026-12-17" },
        })
      );
      expect(await a2.json()).toMatchObject({ status: "skipped", idempotentReplay: true });
      expect(runRecurringMock).toHaveBeenCalledTimes(1);

      // Security check: unauthenticated x-vercel-cron header WITHOUT CRON_SECRET is rejected with 401 in production
      (process.env as Record<string, string | undefined>).NODE_ENV = "production";
      delete (process.env as Record<string, unknown>).VITEST;
      for (const fn of [gmailGet, zerodhaGet, autoGet]) {
        const res = await fn(
          new NextRequest("https://arthax.vercel.app/api/v1/cron-check", {
            headers: { "x-vercel-cron": "1" },
          })
        );
        expect(res.status).toBe(401);
      }
    });
  });
});
