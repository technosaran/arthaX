import { describe, it, expect, vi, beforeEach } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import fs from "fs";
import path from "path";

function loadMigration(name: string): string {
  return fs.readFileSync(path.join(process.cwd(), "supabase/migrations", name), "utf8");
}

async function setupRealisticPostgresDb() {
  const db = new PGlite();

  // Supabase auth & role helpers matching linked Postgres environment
  await db.exec(`
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF;
    END $$;

    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
      SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid;
    $$;
    CREATE OR REPLACE FUNCTION public.fn_get_caller_role() RETURNS text LANGUAGE sql STABLE AS $$
      SELECT COALESCE(
        NULLIF(current_setting('request.jwt.claim.role', true), ''),
        current_user::text
      );
    $$;

    -- Prerequisite base tables matching production schemas from 20261111..20261129 migrations
    CREATE TABLE public.accounts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id text NOT NULL,
      name text NOT NULL,
      type text NOT NULL DEFAULT 'Savings',
      classification text NOT NULL DEFAULT 'asset',
      balance numeric(14,2) NOT NULL DEFAULT 0,
      is_active boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE public.recurring_rules (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id text NOT NULL,
      title text NOT NULL,
      transaction_type text NOT NULL DEFAULT 'expense',
      amount numeric(14,2) NOT NULL,
      category text NOT NULL DEFAULT 'Other',
      frequency text NOT NULL DEFAULT 'monthly',
      from_account_id uuid NULL REFERENCES public.accounts(id),
      to_account_id uuid NULL REFERENCES public.accounts(id),
      notes text NULL,
      next_run_date date NOT NULL,
      last_run_date date NULL,
      last_run_at timestamptz NULL,
      is_active boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE public.expenses (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id text NOT NULL,
      title text NOT NULL,
      amount numeric(14,2) NOT NULL,
      category text NOT NULL,
      account_id uuid NULL REFERENCES public.accounts(id),
      expense_date date NOT NULL,
      notes text NULL,
      tags text[] NULL,
      transaction_type text NOT NULL DEFAULT 'expense',
      recurring_rule_id uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE public.income (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id text NOT NULL,
      title text NOT NULL,
      amount numeric(14,2) NOT NULL,
      category text NOT NULL,
      frequency text NOT NULL DEFAULT 'monthly',
      account_id uuid NULL REFERENCES public.accounts(id),
      received_date date NOT NULL,
      notes text NULL,
      tags text[] NULL,
      transaction_type text NOT NULL DEFAULT 'income',
      recurring_rule_id uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE public.transfers (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id text NOT NULL,
      from_account_id uuid NOT NULL REFERENCES public.accounts(id),
      to_account_id uuid NOT NULL REFERENCES public.accounts(id),
      amount numeric(14,2) NOT NULL,
      currency text NOT NULL DEFAULT 'INR',
      transfer_date date NOT NULL,
      notes text NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE public.financial_audit_logs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id text NOT NULL,
      entity_type text NOT NULL,
      entity_id uuid NOT NULL,
      action text NOT NULL,
      delta_amount numeric(14,2) NULL,
      new_state jsonb NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE public.mutual_fund_holdings (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id text NOT NULL DEFAULT coalesce(auth.uid()::text, 'default_user'),
      scheme_code text NOT NULL,
      scheme_name text NOT NULL,
      fund_house text NOT NULL DEFAULT 'Other',
      category text NOT NULL DEFAULT 'Equity',
      sub_category text NULL,
      plan_type text NOT NULL DEFAULT 'Direct',
      dividend_option text NOT NULL DEFAULT 'Growth',
      folio_number text NOT NULL DEFAULT 'COIN_DEMAT',
      units numeric(16,4) NOT NULL DEFAULT 0,
      avg_nav numeric(15,4) NOT NULL DEFAULT 0,
      invested_amount numeric(15,2) NOT NULL DEFAULT 0,
      current_nav numeric(15,4) NOT NULL DEFAULT 0,
      previous_nav numeric(15,4) DEFAULT 0,
      nav_date date NULL,
      isin text NULL,
      is_sip_active boolean NOT NULL DEFAULT false,
      sip_amount numeric(15,2) DEFAULT 0,
      sip_frequency text DEFAULT 'MONTHLY',
      sip_day integer DEFAULT 1,
      sip_step_up_percent numeric(5,2) DEFAULT 0,
      account_id uuid NULL REFERENCES public.accounts(id),
      notes text NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
  `);

  // Apply ALL 10 November 30 migrations cleanly in exact filename order
  const nov30Migrations = [
    "20261130000000_atomic_recurring_execution.sql",
    "20261130000001_calculation_audit_logs.sql",
    "20261130000002_harden_recurring_rpc_authoritative_values.sql",
    "20261130000003_lock_recurring_rpc_schedule_and_params.sql",
    "20261130000004_handle_concurrent_recurring_replay_cleanly.sql",
    "20261130000005_strict_recurring_due_date_and_grants.sql",
    "20261130000006_mutual_fund_tax_metadata.sql",
    "20261130000007_recurring_frequency_check_and_catchup_hops.sql",
    "20261130000008_harden_mf_provenance_and_catchup_status.sql",
    "20261130000009_fix_recurring_catchup_and_provenance_audit.sql",
  ];

  for (const mig of nov30Migrations) {
    await db.exec(loadMigration(mig));
  }

  // Mirror Supabase table privileges + RLS policy on mutual_fund_holdings so SET LOCAL ROLE authenticated tests both RLS and triggers
  await db.exec(`
    GRANT USAGE ON SCHEMA public TO authenticated, service_role;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.mutual_fund_holdings TO authenticated, service_role;
    ALTER TABLE public.mutual_fund_holdings ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS "Users own mf holdings" ON public.mutual_fund_holdings;
    CREATE POLICY "Users own mf holdings" ON public.mutual_fund_holdings
      FOR ALL TO authenticated
      USING (auth.uid()::text = user_id)
      WITH CHECK (auth.uid()::text = user_id);
  `);

  return db;
}

describe("Real PostgreSQL Migration Verification, Resumable Recurring Catch-up & Adversarial Provenance Tests", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("applies all Nov 30 migrations cleanly and records 1, 10, 400, 401, and 1,000 overdue recurring occurrences without skipping ledger entries or balance updates", async () => {
    const db = await setupRealisticPostgresDb();
    const userId = "11111111-1111-4111-8111-111111111111";

    const istRes = await db.query<{ today: string }>(
      "SELECT ((timezone('Asia/Kolkata', now()))::date)::text AS today"
    );
    const istToday = istRes.rows[0].today;
    const todayMs = Date.parse(`${istToday}T00:00:00Z`);
    const daysAgoIso = (n: number) => new Date(todayMs - n * 86400000).toISOString().slice(0, 10);
    const tomorrowIso = daysAgoIso(-1);

    const runScenario = async (overdueCount: number, initialBalance: number, dailyAmount: number) => {
      const accId = (
        await db.query<{ id: string }>(
          "INSERT INTO public.accounts (user_id, name, balance, classification) VALUES ($1, $2, $3, 'asset') RETURNING id",
          [userId, `Checking-${overdueCount}`, initialBalance]
        )
      ).rows[0].id;

      // overdueCount = N -> start N - 1 days before today so N total dates (start .. istToday) are due
      const startIso = daysAgoIso(overdueCount - 1);
      const ruleId = (
        await db.query<{ id: string }>(
          `INSERT INTO public.recurring_rules
           (user_id, title, transaction_type, amount, category, frequency, from_account_id, next_run_date, is_active)
           VALUES ($1, $2, 'expense', $3, 'Subscriptions', 'daily', $4, $5::date, true)
           RETURNING id`,
          [userId, `Daily-${overdueCount}`, dailyAmount, accId, startIso]
        )
      ).rows[0].id;

      const lockKeys = new Set<string>();

      vi.doMock("@/utils/supabase/admin", () => ({
        supabaseAdmin: {
          from: vi.fn().mockImplementation((table: string) => {
            if (table === "recurring_rules") {
              return {
                select: vi.fn().mockReturnValue({
                  eq: vi.fn().mockReturnValue({
                    lte: vi.fn().mockImplementation(async (_col: string, dStr: string) => {
                      const q = await db.query(
                        `SELECT id, user_id, title, transaction_type, amount, category, frequency,
                                from_account_id, to_account_id, notes, next_run_date::text AS next_run_date, is_active
                         FROM public.recurring_rules
                         WHERE id = $1 AND is_active = true AND next_run_date <= $2::date`,
                        [ruleId, dStr]
                      );
                      return { data: q.rows, error: null };
                    }),
                  }),
                }),
              };
            }
            return { insert: vi.fn().mockResolvedValue({ error: null }) };
          }),
          rpc: vi.fn().mockImplementation(async (fn: string, params: Record<string, unknown>) => {
            if (fn !== "fn_execute_recurring_rule_atomic") throw new Error(`Unexpected RPC: ${fn}`);
            try {
              await db.exec("BEGIN; SET LOCAL request.jwt.claim.role = 'service_role';");
              const r = await db.query<{ res: unknown }>(
                `SELECT public.fn_execute_recurring_rule_atomic($1::uuid, $2::text, $3::date, $4::text[]) AS res`,
                [params.p_recurring_rule_id, params.p_user_id, params.p_scheduled_date, params.p_tags]
              );
              await db.exec("COMMIT;");
              return { data: r.rows[0].res, error: null };
            } catch (e: unknown) {
              await db.exec("ROLLBACK;");
              return { data: null, error: { message: e instanceof Error ? e.message : String(e) } };
            }
          }),
        },
      }));

      vi.doMock("@/utils/rateLimit", () => ({
        checkAndSetIdempotency: vi.fn().mockImplementation(async (key: string) => {
          if (lockKeys.has(key)) return false;
          lockKeys.add(key);
          return true;
        }),
        releaseIdempotency: vi.fn().mockImplementation(async (key: string) => {
          lockKeys.delete(key);
        }),
      }));

      vi.doMock("@/lib/backend/cacheInvalidation", () => ({
        invalidateUserCaches: vi.fn().mockResolvedValue(undefined),
      }));

      vi.resetModules();
      const { runRecurringJobs } = await import("@/utils/recurringJobs");

      let totalProcessed = 0;
      const batchCounts: number[] = [];
      for (let round = 0; round < 5; round++) {
        const res = await runRecurringJobs({ maxOccurrencesPerRule: 400, maxTotalExecutions: 2000 });
        expect(res.errors).toEqual([]);
        batchCounts.push(res.processed);
        totalProcessed += res.processed;
        if (!res.catchupPendingRules || res.catchupPendingRules.length === 0) break;
      }

      const expCount = (
        await db.query<{ c: string }>("SELECT count(*)::text AS c FROM public.expenses WHERE recurring_rule_id = $1", [ruleId])
      ).rows[0].c;
      const execCount = (
        await db.query<{ c: string }>(
          "SELECT count(*)::text AS c FROM public.recurring_rule_executions WHERE recurring_rule_id = $1",
          [ruleId]
        )
      ).rows[0].c;
      const finalBal = (
        await db.query<{ balance: string }>("SELECT balance::text AS balance FROM public.accounts WHERE id = $1", [accId])
      ).rows[0].balance;
      const finalNextRun = (
        await db.query<{ next_run: string }>("SELECT next_run_date::text AS next_run FROM public.recurring_rules WHERE id = $1", [ruleId])
      ).rows[0].next_run;

      expect(totalProcessed).toBe(overdueCount);
      expect(Number(expCount)).toBe(overdueCount);
      expect(Number(execCount)).toBe(overdueCount);
      expect(lockKeys.size).toBe(overdueCount); // Unique idempotency key per occurrence
      expect(Number(finalBal)).toBe(initialBalance - overdueCount * dailyAmount);
      expect(finalNextRun).toBe(tomorrowIso);

      return batchCounts;
    };

    expect(await runScenario(1, 5000, 100)).toEqual([1]);
    expect(await runScenario(10, 5000, 100)).toEqual([10]);
    expect(await runScenario(400, 50000, 50)).toEqual([400]);
    expect(await runScenario(401, 50000, 50)).toEqual([400, 1]);
    expect(await runScenario(1000, 200000, 25)).toEqual([400, 400, 200]);

    await db.close();
  }, 45000);

  it("blocks authenticated users in PostgreSQL from forging/mutating any verified MF provenance field while allowing service_role and downgrading category edits", async () => {
    const db = await setupRealisticPostgresDb();
    const userA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const userB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

    // Helper executing SQL under an authenticated JWT context
    const asAuthenticated = async (sub: string, fn: () => Promise<void>) => {
      await db.exec(`BEGIN; SET LOCAL request.jwt.claim.role = 'authenticated'; SET LOCAL request.jwt.claim.sub = '${sub}'; SET LOCAL ROLE authenticated;`);
      try {
        await fn();
        await db.exec("COMMIT;");
      } catch (e) {
        await db.exec("ROLLBACK;");
        throw e;
      }
    };

    const asServiceRole = async (fn: () => Promise<void>) => {
      await db.exec(`BEGIN; SET LOCAL request.jwt.claim.role = 'service_role';`);
      try {
        await fn();
        await db.exec("COMMIT;");
      } catch (e) {
        await db.exec("ROLLBACK;");
        throw e;
      }
    };

    // 1. Authenticated insert trying to self-attest ANY provenance column must fail (42501)
    for (const badSql of [
      `INSERT INTO public.mutual_fund_holdings (user_id, scheme_code, scheme_name, classification_source) VALUES ('${userA}', '120716', 'Spoofed Src', 'AMFI_VERIFIED')`,
      `INSERT INTO public.mutual_fund_holdings (user_id, scheme_code, scheme_name, source_reference) VALUES ('${userA}', '120716', 'Spoofed Ref', '120716')`,
      `INSERT INTO public.mutual_fund_holdings (user_id, scheme_code, scheme_name, classification_date) VALUES ('${userA}', '120716', 'Spoofed Date', CURRENT_DATE)`,
      `INSERT INTO public.mutual_fund_holdings (user_id, scheme_code, scheme_name, classification_version) VALUES ('${userA}', '120716', 'Spoofed Ver', 'v9')`,
      `INSERT INTO public.mutual_fund_holdings (user_id, scheme_code, scheme_name, verified_by) VALUES ('${userA}', '120716', 'Spoofed Verifier', 'AMFI')`,
      `INSERT INTO public.mutual_fund_holdings (user_id, scheme_code, scheme_name, verified_at) VALUES ('${userA}', '120716', 'Spoofed Timestamp', now())`,
      `INSERT INTO public.mutual_fund_holdings (user_id, scheme_code, scheme_name, provenance_record) VALUES ('${userA}', '120716', 'Spoofed JSON', '{"amfi":true}'::jsonb)`,
    ]) {
      await expect(
        asAuthenticated(userA, async () => {
          await db.exec(badSql);
        })
      ).rejects.toThrow(/Insufficient privilege|verified mutual-fund provenance/i);
    }

    // 2. Clean user insert normalizes to USER_DECLARED / USER
    let holdingId = "";
    await asAuthenticated(userA, async () => {
      const r = await db.query<{ id: string }>(
        `INSERT INTO public.mutual_fund_holdings (user_id, scheme_code, scheme_name, category)
         VALUES ($1, '120716', 'Axis Nifty 50', 'Equity') RETURNING id`,
        [userA]
      );
      holdingId = r.rows[0].id;
    });

    // 3. Trusted service_role ingestion verifies the holding cleanly
    await asServiceRole(async () => {
      await db.query(
        `UPDATE public.mutual_fund_holdings
         SET classification_source = 'AMFI_VERIFIED',
             source_reference = '120716',
             classification_date = CURRENT_DATE,
             classification_version = 'AMFI-2026-11',
             verified_by = 'AMFI_INGESTION_JOB',
             verified_at = now(),
             provenance_record = '{"feed":"amfi"}'::jsonb
         WHERE id = $1`,
        [holdingId]
      );
    });

    // 4. Authenticated user attempting to tamper with verified source_reference / date / version / provenance / verifier fails (42501)
    for (const tamperSql of [
      `UPDATE public.mutual_fund_holdings SET source_reference = '999999' WHERE id = '${holdingId}'`,
      `UPDATE public.mutual_fund_holdings SET classification_date = '2020-01-01' WHERE id = '${holdingId}'`,
      `UPDATE public.mutual_fund_holdings SET classification_version = 'TAMPERED' WHERE id = '${holdingId}'`,
      `UPDATE public.mutual_fund_holdings SET verified_by = 'RTA_ADMIN' WHERE id = '${holdingId}'`,
      `UPDATE public.mutual_fund_holdings SET verified_at = '2026-01-01T00:00:00Z' WHERE id = '${holdingId}'`,
      `UPDATE public.mutual_fund_holdings SET provenance_record = '{"tamper":true}'::jsonb WHERE id = '${holdingId}'`,
      `UPDATE public.mutual_fund_holdings SET classification_source = 'RTA_VERIFIED' WHERE id = '${holdingId}'`,
    ]) {
      await expect(
        asAuthenticated(userA, async () => {
          await db.exec(tamperSql);
        })
      ).rejects.toThrow(/Insufficient privilege|verified mutual-fund provenance/i);
    }

    // 5. Benign user update (notes/units) preserves existing service_role provenance
    await asAuthenticated(userA, async () => {
      await db.query(`UPDATE public.mutual_fund_holdings SET units = 25, notes = 'SIP top-up' WHERE id = $1`, [holdingId]);
    });
    const preserved = await db.query<Record<string, unknown>>(
      `SELECT classification_source, source_reference, verified_by, units FROM public.mutual_fund_holdings WHERE id = $1`,
      [holdingId]
    );
    expect(preserved.rows[0].classification_source).toBe("AMFI_VERIFIED");
    expect(preserved.rows[0].source_reference).toBe("120716");
    expect(Number(preserved.rows[0].units)).toBe(25);

    // 6. Authenticated edit to category downgrades verification and clears provenance metadata
    await asAuthenticated(userA, async () => {
      await db.query(`UPDATE public.mutual_fund_holdings SET category = 'Debt' WHERE id = $1`, [holdingId]);
    });
    const downgraded = await db.query<Record<string, unknown>>(
      `SELECT classification_source, source_reference, classification_date, classification_version, verified_by, verified_at, provenance_record
       FROM public.mutual_fund_holdings WHERE id = $1`,
      [holdingId]
    );
    expect(downgraded.rows[0].classification_source).toBe("USER_DECLARED");
    expect(downgraded.rows[0].verified_by).toBe("USER");
    expect(downgraded.rows[0].source_reference).toBeNull();
    expect(downgraded.rows[0].classification_date).toBeNull();
    expect(downgraded.rows[0].verified_at).toBeNull();
    expect(downgraded.rows[0].provenance_record).toBeNull();

    // 7. Cross-tenant RLS prevents User B from viewing or modifying User A's holding
    await asAuthenticated(userB, async () => {
      const sel = await db.query(`SELECT id FROM public.mutual_fund_holdings WHERE id = $1`, [holdingId]);
      expect(sel.rows).toHaveLength(0);
    });

    await db.close();
  }, 30000);

  it("verifies all 7 recurring frequencies, leap-year/month-end dates, concurrent execution, and partial batch failure recovery in real Postgres", async () => {
    const db = await setupRealisticPostgresDb();
    const userId = "22222222-2222-4222-8222-222222222222";

    const execAsService = async (ruleId: string, scheduledDate: string) => {
      await db.exec("BEGIN; SET LOCAL request.jwt.claim.role = 'service_role';");
      try {
        const r = await db.query<{ res: Record<string, unknown> }>(
          `SELECT public.fn_execute_recurring_rule_atomic($1::uuid, $2::text, $3::date, $4::text[]) AS res`,
          [ruleId, userId, scheduledDate, ["recurring"]]
        );
        await db.exec("COMMIT;");
        return r.rows[0].res;
      } catch (e) {
        await db.exec("ROLLBACK;");
        throw e;
      }
    };

    const accId = (
      await db.query<{ id: string }>(
        "INSERT INTO public.accounts (user_id, name, balance, classification) VALUES ($1, 'Main Bank', 100000, 'asset') RETURNING id",
        [userId]
      )
    ).rows[0].id;

    // 1. Verify all 7 frequencies + leap-year & month-end boundaries directly inside PostgreSQL
    const scheduleVectors: Array<{ freq: string; start: string; expectedNext: string }> = [
      { freq: "daily", start: "2024-02-28", expectedNext: "2024-02-29" },
      { freq: "weekly", start: "2024-02-25", expectedNext: "2024-03-03" },
      { freq: "fortnightly", start: "2024-02-18", expectedNext: "2024-03-03" },
      { freq: "monthly", start: "2024-01-31", expectedNext: "2024-02-29" }, // Leap year Feb 29 clamping!
      { freq: "monthly", start: "2025-01-31", expectedNext: "2025-02-28" }, // Non-leap Feb 28 clamping!
      { freq: "quarterly", start: "2025-11-30", expectedNext: "2026-02-28" },
      { freq: "half-yearly", start: "2025-08-31", expectedNext: "2026-02-28" },
      { freq: "yearly", start: "2024-02-29", expectedNext: "2025-02-28" },
    ];

    for (const vec of scheduleVectors) {
      const rId = (
        await db.query<{ id: string }>(
          `INSERT INTO public.recurring_rules
           (user_id, title, transaction_type, amount, category, frequency, from_account_id, next_run_date, is_active)
           VALUES ($1, $2, 'expense', 100, 'Test', $3, $4, $5::date, true) RETURNING id`,
          [userId, `Freq-${vec.freq}-${vec.start}`, vec.freq, accId, vec.start]
        )
      ).rows[0].id;

      const res = await execAsService(rId, vec.start);
      expect(res.executed).toBe(true);
      expect(res.next_run_date).toBe(vec.expectedNext);

      // Replaying the exact same date fails scheduled-date match cleanly without duplicating ledger rows!
      await expect(execAsService(rId, vec.start)).rejects.toThrow(/does not match authoritative next_run_date/i);
    }

    // Balance after 8 valid single executions of ₹100 = 100000 - 800 = 99200
    const midBal = (await db.query<{ b: string }>("SELECT balance::text AS b FROM public.accounts WHERE id = $1", [accId])).rows[0].b;
    expect(Number(midBal)).toBe(99200);

    // 2. Partial batch failure (fails at occurrence #5 of 10 overdue occurrences) + Concurrent execution safety
    const istToday = (
      await db.query<{ today: string }>("SELECT ((timezone('Asia/Kolkata', now()))::date)::text AS today")
    ).rows[0].today;
    const istTodayMs = Date.parse(`${istToday}T00:00:00Z`);
    const partialStart = new Date(istTodayMs - 9 * 86400000).toISOString().slice(0, 10); // 10 overdue days
    const failOnDate = new Date(istTodayMs - 5 * 86400000).toISOString().slice(0, 10); // 5th overdue date

    const partialAccId = (
      await db.query<{ id: string }>(
        "INSERT INTO public.accounts (user_id, name, balance, classification) VALUES ($1, 'Partial Test Acc', 10000, 'asset') RETURNING id",
        [userId]
      )
    ).rows[0].id;

    const partialRuleId = (
      await db.query<{ id: string }>(
        `INSERT INTO public.recurring_rules
         (user_id, title, transaction_type, amount, category, frequency, from_account_id, next_run_date, is_active)
         VALUES ($1, 'Partial-Failure-Rule', 'expense', 250, 'Bills', 'daily', $2, $3::date, true) RETURNING id`,
        [userId, partialAccId, partialStart]
      )
    ).rows[0].id;

    let failSimulated = true;
    const lockKeys = new Set<string>();
    vi.doMock("@/utils/supabase/admin", () => ({
      supabaseAdmin: {
        from: vi.fn().mockImplementation((table: string) => {
          if (table === "recurring_rules") {
            return {
              select: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  lte: vi.fn().mockImplementation(async (_col: string, dStr: string) => {
                    const q = await db.query(
                      `SELECT id, user_id, title, transaction_type, amount, category, frequency,
                              from_account_id, to_account_id, notes, next_run_date::text AS next_run_date, is_active
                       FROM public.recurring_rules
                       WHERE id = $1 AND is_active = true AND next_run_date <= $2::date`,
                      [partialRuleId, dStr]
                    );
                    return { data: q.rows, error: null };
                  }),
                }),
              }),
            };
          }
          return { insert: vi.fn().mockResolvedValue({ error: null }) };
        }),
        rpc: vi.fn().mockImplementation(async (_fn: string, params: { p_recurring_rule_id: string; p_scheduled_date: string }) => {
          if (failSimulated && params.p_scheduled_date === failOnDate) {
            return { data: null, error: { message: "Simulated transient DB timeout on occurrence 5" } };
          }
          try {
            const r = await execAsService(params.p_recurring_rule_id, params.p_scheduled_date);
            return { data: r, error: null };
          } catch (e: unknown) {
            return { data: null, error: { message: e instanceof Error ? e.message : String(e) } };
          }
        }),
      },
    }));
    vi.doMock("@/utils/rateLimit", () => ({
      checkAndSetIdempotency: vi.fn().mockImplementation(async (k: string) => {
        if (lockKeys.has(k)) return false;
        lockKeys.add(k);
        return true;
      }),
      releaseIdempotency: vi.fn().mockImplementation(async (k: string) => {
        lockKeys.delete(k);
      }),
    }));
    vi.doMock("@/lib/backend/cacheInvalidation", () => ({
      invalidateUserCaches: vi.fn().mockResolvedValue(undefined),
    }));

    vi.resetModules();
    const { runRecurringJobs } = await import("@/utils/recurringJobs");

    // Batch 1 fails on occurrence #5: exactly 4 committed, next_run_date stays at occurrence #5!
    const partialRes = await runRecurringJobs();
    expect(partialRes.processed).toBe(4);
    expect(partialRes.errors).toHaveLength(1);
    const stuckNextRun = (
      await db.query<{ d: string }>("SELECT next_run_date::text AS d FROM public.recurring_rules WHERE id = $1", [partialRuleId])
    ).rows[0].d;
    expect(stuckNextRun).toBe(failOnDate);

    // Recover failure & run TWO workers concurrently: remaining 6 occurrences execute once total = 10!
    failSimulated = false;
    const [raceA, raceB] = await Promise.all([runRecurringJobs(), runRecurringJobs()]);
    expect(raceA.processed + raceB.processed).toBe(6);

    const totalExp = (await db.query<{ c: string }>("SELECT count(*)::text AS c FROM public.expenses WHERE recurring_rule_id = $1", [partialRuleId])).rows[0].c;
    const totalExec = (await db.query<{ c: string }>("SELECT count(*)::text AS c FROM public.recurring_rule_executions WHERE recurring_rule_id = $1", [partialRuleId])).rows[0].c;
    const endBal = (await db.query<{ b: string }>("SELECT balance::text AS b FROM public.accounts WHERE id = $1", [partialAccId])).rows[0].b;
    expect(Number(totalExp)).toBe(10);
    expect(Number(totalExec)).toBe(10);
    expect(Number(endBal)).toBe(10000 - 10 * 250);

    await db.close();
  }, 30000);
});
