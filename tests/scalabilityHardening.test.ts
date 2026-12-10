import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import fs from "fs";
import path from "path";
import { PGlite } from "@electric-sql/pglite";

describe("Backend Scalability Hardening Suite", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("coalesceInFlight deduplicates concurrent cache misses into one upstream invocation", async () => {
    const { coalesceInFlight } = await import("@/utils/coalesce");
    let execCount = 0;
    const factory = async () => {
      execCount += 1;
      await new Promise((r) => setTimeout(r, 15));
      return { price: 2450.5, execCount };
    };

    const [a, b, c, d] = await Promise.all([
      coalesceInFlight("stock_meta:RELIANCE.NS", factory),
      coalesceInFlight("stock_meta:RELIANCE.NS", factory),
      coalesceInFlight("stock_meta:RELIANCE.NS", factory),
      coalesceInFlight("stock_meta:RELIANCE.NS", factory),
    ]);

    expect(execCount).toBe(1);
    expect(a.price).toBe(2450.5);
    expect(b).toEqual(a);
    expect(c).toEqual(a);
    expect(d).toEqual(a);

    // After resolution, subsequent calls trigger fresh execution
    const next = await coalesceInFlight("stock_meta:RELIANCE.NS", factory);
    expect(execCount).toBe(2);
    expect(next.execCount).toBe(2);
  });

  it("rateLimit executes atomic Lua script via redis.eval when available and supports strict failClosed idempotency", async () => {
    const evalMock = vi.fn().mockResolvedValue([1, 60]);
    vi.doMock("@/utils/redis", () => ({
      isRedisConfigured: true,
      redis: {
        eval: evalMock,
        pipeline: vi.fn(),
        expire: vi.fn(),
        set: vi.fn().mockResolvedValue("OK"),
        del: vi.fn().mockResolvedValue(1),
      },
    }));

    const { rateLimit, checkAndSetIdempotency } = await import("@/utils/rateLimit");
    const rl = await rateLimit("test_user:api", 10, 60);
    expect(rl.success).toBe(true);
    expect(rl.backend).toBe("redis");
    expect(evalMock).toHaveBeenCalledTimes(1);

    // Fail-closed test with Redis unavailable
    vi.resetModules();
    vi.doMock("@/utils/redis", () => ({
      isRedisConfigured: false,
      redis: null,
    }));
    const rlDownMod = await import("@/utils/rateLimit");
    const blocked = await rlDownMod.checkAndSetIdempotency("cron:lock", 60, {
      failClosed: true,
      enforceInTest: true,
    });
    expect(blocked).toBe(false);
  });

  it("processes all messages in batched Meta WhatsApp payloads instead of truncating at index 0", async () => {
    const rpcMock = vi.fn().mockResolvedValue({
      data: { expense_id: "exp-1", new_balance: 9500, account_name: "HDFC" },
      error: null,
    });

    vi.doMock("@/utils/supabase/admin", () => ({
      supabaseAdmin: {
        from: vi.fn((table: string) => {
          if (table === "family_members") {
            return {
              select: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  limit: vi.fn().mockReturnValue({
                    maybeSingle: vi.fn().mockResolvedValue({ data: { user_id: "11111111-1111-4111-8111-111111111111" }, error: null }),
                  }),
                }),
              }),
            };
          }
          if (table === "accounts") {
            return {
              select: vi.fn().mockReturnValue({
                eq: vi.fn().mockResolvedValue({
                  data: [{ id: "acc-1", name: "HDFC", type: "Bank", balance: 10000, last_four: "1234", classification: "asset", is_active: true }],
                  error: null,
                }),
              }),
            };
          }
          return {
            select: vi.fn().mockReturnValue({
              ilike: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  limit: vi.fn().mockReturnValue({
                    maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
                  }),
                }),
              }),
              eq: vi.fn().mockResolvedValue({ data: [], error: null }),
            }),
          };
        }),
        rpc: rpcMock,
      },
    }));

    vi.doMock("@/utils/rateLimit", () => ({
      rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 10 }),
      checkAndSetIdempotency: vi.fn().mockResolvedValue(true),
      releaseIdempotency: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/backend/cacheInvalidation", () => ({
      invalidateUserCaches: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/utils/whatsapp", () => ({
      sendWhatsAppTextMessage: vi.fn().mockResolvedValue(true),
    }));

    delete process.env.WHATSAPP_APP_SECRET;
    (process.env as Record<string, string | undefined>).NODE_ENV = "test";
    process.env.VITEST = "true";

    const { POST } = await import("@/app/api/webhooks/whatsapp/route");
    const req = new NextRequest("https://arthax.vercel.app/api/webhooks/whatsapp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        entry: [
          {
            changes: [
              {
                value: {
                  metadata: { phone_number_id: "pn-1" },
                  messages: [
                    { id: "wamid.1", from: "919876543210", type: "text", text: { body: "Coffee 250 HDFC" } },
                    { id: "wamid.2", from: "919876543210", type: "text", text: { body: "Lunch 500 HDFC" } },
                  ],
                },
              },
            ],
          },
        ],
      }),
    });

    const res = await POST(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.status).toBe("batch_processed");
    expect(json.count).toBe(2);
    expect(rpcMock).toHaveBeenCalledTimes(2);
  });

  it("applies 20261207120000 scalability migration in live PGlite, enqueues deduplicated outbox jobs, prunes stale rows, and updates expenses atomically", async () => {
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
        CREATE TABLE public.accounts (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id text NOT NULL,
          name text NOT NULL,
          type text NOT NULL,
          classification text NOT NULL DEFAULT 'asset',
          balance numeric(15, 2) NOT NULL DEFAULT 0,
          created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
        );
        CREATE TABLE public.expenses (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id text NOT NULL,
          account_id uuid REFERENCES public.accounts(id) ON DELETE SET NULL,
          title text NOT NULL,
          amount numeric(15, 2) NOT NULL,
          category text NOT NULL,
          expense_date date NOT NULL,
          notes text,
          tags text[] DEFAULT '{}',
          canonical_transaction_id uuid,
          created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
          updated_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
        );
        CREATE TABLE public.income (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id text NOT NULL,
          account_id uuid REFERENCES public.accounts(id) ON DELETE SET NULL,
          title text NOT NULL,
          amount numeric(15, 2) NOT NULL,
          category text NOT NULL,
          frequency text DEFAULT 'one-time',
          received_date date NOT NULL,
          notes text,
          tags text[] DEFAULT '{}',
          canonical_transaction_id uuid,
          created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
        );
        CREATE TABLE public.financial_audit_logs (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id text NOT NULL,
          entity_type text NOT NULL,
          entity_id uuid,
          action text NOT NULL,
          delta_amount numeric(15, 2),
          old_state jsonb,
          new_state jsonb,
          created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
        );
        CREATE TABLE public.idempotency_keys (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id text NOT NULL,
          idempotency_key text NOT NULL,
          operation_type text NOT NULL DEFAULT 'EXPENSE_CREATE',
          request_fingerprint text NOT NULL DEFAULT 'fp',
          status text NOT NULL DEFAULT 'PROCESSING',
          locked_until timestamptz NOT NULL,
          created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
          updated_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
        );
        CREATE TABLE public.job_outbox (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id text NOT NULL,
          job_type text NOT NULL,
          payload jsonb NOT NULL DEFAULT '{}'::jsonb,
          priority integer NOT NULL DEFAULT 5,
          status text NOT NULL DEFAULT 'QUEUED',
          scheduled_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
          created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
          updated_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
        );
      `);

      const migrationSql = fs.readFileSync(
        path.join(process.cwd(), "supabase/migrations/20261207120000_scalability_indexes_locks_and_pruning.sql"),
        "utf8"
      );
      await db.exec(migrationSql);

      const remediationSql = fs.readFileSync(
        path.join(process.cwd(), "supabase/migrations/20261210000000_audit_remediation_schema_and_rpcs.sql"),
        "utf8"
      );
      await db.exec(remediationSql);

      await db.query(`SELECT set_config('request.jwt.claim.role', 'service_role', false)`);
      const userId = "11111111-1111-4111-8111-111111111111";

      // Test fn_enqueue_outbox_jobs deduplication
      const enq = await db.query<{ res: { enqueued: number; skipped: number } }>(
        `SELECT public.fn_enqueue_outbox_jobs($1::jsonb) AS res`,
        [
          JSON.stringify([
            { user_id: userId, job_type: "GMAIL_SYNC", dedup_key: "daily:u1", payload: { lookbackDays: 14 } },
            { user_id: userId, job_type: "GMAIL_SYNC", dedup_key: "daily:u1", payload: { lookbackDays: 14 } },
          ]),
        ]
      );
      expect(enq.rows[0].res.enqueued).toBe(1);
      expect(enq.rows[0].res.skipped).toBe(1);

      // Test fn_prune_operational_tables removes expired idempotency keys & old completed outbox jobs
      await db.query(
        `INSERT INTO public.idempotency_keys (user_id, idempotency_key, status, locked_until, updated_at)
         VALUES ($1, 'expired-k', 'COMPLETED', timezone('utc'::text, now()) - interval '25 hours', timezone('utc'::text, now()) - interval '25 hours'),
                ($1, 'fresh-k', 'COMPLETED', timezone('utc'::text, now()) + interval '2 hours', timezone('utc'::text, now()))`,
        [userId]
      );
      await db.query(
        `INSERT INTO public.job_outbox (user_id, job_type, status, updated_at)
         VALUES ($1, 'GMAIL_SYNC', 'COMPLETED', timezone('utc'::text, now()) - interval '45 days')`,
        [userId]
      );

      const pruneRes = await db.query<{ res: { idempotency_deleted: number; outbox_deleted: number } }>(
        `SELECT public.fn_prune_operational_tables(30, 60, 500) AS res`
      );
      expect(pruneRes.rows[0].res.idempotency_deleted).toBe(1);
      expect(pruneRes.rows[0].res.outbox_deleted).toBe(1);

      // Test fn_update_expense_atomic single-account net delta update and cross-account transfer update
      const acc1 = (
        await db.query<{ id: string }>(
          `INSERT INTO public.accounts (user_id, name, type, balance) VALUES ($1, 'HDFC', 'Bank', 10000) RETURNING id`,
          [userId]
        )
      ).rows[0].id;
      const acc2 = (
        await db.query<{ id: string }>(
          `INSERT INTO public.accounts (user_id, name, type, balance) VALUES ($1, 'SBI', 'Bank', 5000) RETURNING id`,
          [userId]
        )
      ).rows[0].id;
      const expId = (
        await db.query<{ id: string }>(
          `INSERT INTO public.expenses (user_id, account_id, title, amount, category, expense_date)
           VALUES ($1, $2::uuid, 'Groceries', 1000, 'Food', '2026-12-01') RETURNING id`,
          [userId, acc1]
        )
      ).rows[0].id;
      await db.query(`UPDATE public.accounts SET balance = 9000 WHERE id = $1::uuid`, [acc1]);

      // Same-account delta (+500 expense -> HDFC drops from 9000 to 8500)
      await db.query(
        `SELECT public.fn_update_expense_atomic($1::uuid, $2, 'Groceries Plus', 1500, 'Food', $3::uuid, '2026-12-01')`,
        [expId, userId, acc1]
      );
      const bal1AfterSame = (await db.query<{ balance: string }>(`SELECT balance::text FROM public.accounts WHERE id = $1::uuid`, [acc1])).rows[0].balance;
      expect(Number(bal1AfterSame)).toBe(8500);

      // Cross-account move (1500 moved from HDFC to SBI -> HDFC returns to 10000, SBI becomes 3500)
      await db.query(
        `SELECT public.fn_update_expense_atomic($1::uuid, $2, 'Groceries SBI', 1500, 'Food', $3::uuid, '2026-12-01')`,
        [expId, userId, acc2]
      );
      const bal1Final = (await db.query<{ balance: string }>(`SELECT balance::text FROM public.accounts WHERE id = $1::uuid`, [acc1])).rows[0].balance;
      const bal2Final = (await db.query<{ balance: string }>(`SELECT balance::text FROM public.accounts WHERE id = $1::uuid`, [acc2])).rows[0].balance;
      expect(Number(bal1Final)).toBe(10000);
      expect(Number(bal2Final)).toBe(3500);
    } finally {
      await db.close();
    }
  }, 15000);
});
