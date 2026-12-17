import { describe, it, expect, vi, afterEach } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import fs from "fs";
import path from "path";
import { NextRequest } from "next/server";

// ---------------------------------------------------------------------------
// 1. Live PostgreSQL (PGlite) Migration 20261202000000 Verification
// ---------------------------------------------------------------------------
async function setupFullAuditPostgresDb() {
  const db = new PGlite();

  await db.exec(`
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF;
    END $$;

    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
      SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
    $$;
    CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$
      SELECT coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), '');
    $$;

    CREATE TABLE IF NOT EXISTS public.accounts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id text NOT NULL,
      name text NOT NULL,
      type text NOT NULL DEFAULT 'Savings Account',
      classification text NOT NULL DEFAULT 'asset',
      balance numeric(15, 2) NOT NULL DEFAULT 0.00,
      last_four text,
      created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
      updated_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
    );

    CREATE TABLE IF NOT EXISTS public.expenses (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id text NOT NULL,
      title text NOT NULL,
      amount numeric(15, 2) NOT NULL,
      category text NOT NULL,
      account_id uuid REFERENCES public.accounts(id) ON DELETE CASCADE,
      expense_date date NOT NULL DEFAULT CURRENT_DATE,
      notes text,
      tags text[] DEFAULT '{}',
      transaction_type text DEFAULT 'expense',
      canonical_transaction_id uuid,
      dedup_hash text,
      currency text NOT NULL DEFAULT 'INR',
      created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
    );

    CREATE TABLE IF NOT EXISTS public.income (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id text NOT NULL,
      title text NOT NULL,
      amount numeric(15, 2) NOT NULL,
      category text NOT NULL DEFAULT 'Salary',
      frequency text DEFAULT 'ONE_TIME',
      account_id uuid REFERENCES public.accounts(id) ON DELETE CASCADE,
      received_date date NOT NULL DEFAULT CURRENT_DATE,
      notes text,
      tags text[] DEFAULT '{}',
      transaction_type text DEFAULT 'income',
      canonical_transaction_id uuid,
      dedup_hash text,
      currency text NOT NULL DEFAULT 'INR',
      created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
      updated_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
    );

    CREATE TABLE IF NOT EXISTS public.transfers (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id text NOT NULL,
      from_account_id uuid REFERENCES public.accounts(id) ON DELETE CASCADE,
      to_account_id uuid REFERENCES public.accounts(id) ON DELETE CASCADE,
      amount numeric(15, 2) NOT NULL,
      currency text NOT NULL DEFAULT 'INR',
      transfer_date date NOT NULL DEFAULT CURRENT_DATE,
      notes text,
      canonical_transfer_id text,
      created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
      updated_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
    );

    CREATE TABLE IF NOT EXISTS public.bank_statements (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id text NOT NULL,
      account_id uuid REFERENCES public.accounts(id) ON DELETE CASCADE,
      bank_name text NOT NULL,
      statement_source text NOT NULL DEFAULT 'MANUAL_UPLOAD',
      file_name text NOT NULL,
      file_hash text NOT NULL,
      period_start date NOT NULL,
      period_end date NOT NULL,
      opening_balance numeric(15, 2) NOT NULL,
      closing_balance numeric(15, 2) NOT NULL,
      total_credits numeric(15, 2) NOT NULL DEFAULT 0.00,
      total_debits numeric(15, 2) NOT NULL DEFAULT 0.00,
      transaction_count integer NOT NULL DEFAULT 0,
      reconciliation_status text NOT NULL DEFAULT 'PENDING',
      reconciliation_error text,
      parser_version text NOT NULL DEFAULT '1.0.0',
      raw_metadata jsonb DEFAULT '{}'::jsonb,
      created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
      updated_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
      CONSTRAINT uq_bank_statements_user_file_hash UNIQUE (user_id, file_hash)
    );

    CREATE TABLE IF NOT EXISTS public.canonical_transactions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id text NOT NULL,
      account_id uuid REFERENCES public.accounts(id) ON DELETE CASCADE,
      statement_id uuid REFERENCES public.bank_statements(id) ON DELETE SET NULL,
      transaction_date date NOT NULL,
      value_date date,
      amount numeric(15, 2) NOT NULL,
      currency text NOT NULL DEFAULT 'INR',
      direction text NOT NULL CHECK (direction IN ('DEBIT', 'CREDIT')),
      original_narration text NOT NULL,
      normalized_narration text NOT NULL,
      transaction_reference text,
      counterparty_name text,
      counterparty_identifier text,
      merchant_name text,
      merchant_category text,
      channel text NOT NULL DEFAULT 'OTHER',
      category text NOT NULL DEFAULT 'Unknown',
      transaction_type text NOT NULL DEFAULT 'UNKNOWN',
      classification_confidence numeric(5, 4) NOT NULL DEFAULT 0.5000,
      classification_reason text,
      dedup_hash text NOT NULL,
      is_transfer boolean NOT NULL DEFAULT false,
      transfer_id uuid,
      transfer_counterpart_id uuid,
      raw_metadata jsonb DEFAULT '{}'::jsonb,
      created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
      updated_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
    );

    CREATE TABLE IF NOT EXISTS public.financial_audit_logs (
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

    CREATE TABLE IF NOT EXISTS public.recurring_rules (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id text NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
    );
    CREATE TABLE IF NOT EXISTS public.budgets (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id text NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
    );
    CREATE TABLE IF NOT EXISTS public.gmail_integrations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id text NOT NULL,
      email_address text,
      updated_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
    );
    CREATE TABLE IF NOT EXISTS public.statement_password_hints (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id text NOT NULL,
      bank_name text,
      hint_pattern text,
      hint_value text,
      encrypted_secret text,
      account_id uuid,
      created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
      updated_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
    );
    CREATE TABLE IF NOT EXISTS public.automation_jobs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id text NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
    );
    CREATE TABLE IF NOT EXISTS public.user_settings (
      id text PRIMARY KEY,
      currency text DEFAULT 'INR',
      tax_regime text DEFAULT 'new',
      theme text DEFAULT 'dark',
      telegram_chat_id text,
      telegram_username text,
      telegram_link_token text,
      telegram_linked_at timestamptz,
      tax_rule_overrides jsonb DEFAULT '{}'::jsonb,
      updated_at timestamptz DEFAULT timezone('utc'::text, now())
    );
    CREATE OR REPLACE FUNCTION public.auto_confirm_user() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      RETURN NEW;
    END;
    $$;
    CREATE OR REPLACE FUNCTION public.handle_new_user() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      RETURN NEW;
    END;
    $$;
    CREATE TABLE IF NOT EXISTS public.fno_positions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id text NOT NULL,
      symbol text NOT NULL,
      instrument_type text NOT NULL CHECK (instrument_type IN ('CE', 'PE', 'FUT')),
      strike_price numeric(15, 2),
      expiry_date date NOT NULL,
      side text NOT NULL CHECK (side IN ('BUY', 'SELL')),
      product text NOT NULL DEFAULT 'NRML',
      lot_size integer NOT NULL DEFAULT 25,
      lots numeric(10, 2) NOT NULL DEFAULT 1,
      quantity numeric(14, 4) NOT NULL,
      avg_price numeric(15, 2) NOT NULL DEFAULT 0,
      ltp numeric(15, 2),
      status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'CLOSED')),
      exit_price numeric(15, 2),
      exit_date timestamptz,
      notes text,
      created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
      updated_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
    );
    CREATE TABLE IF NOT EXISTS public.fno_trades (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id text NOT NULL,
      position_id uuid REFERENCES public.fno_positions(id) ON DELETE CASCADE,
      symbol text NOT NULL,
      instrument_type text NOT NULL CHECK (instrument_type IN ('CE', 'PE', 'FUT')),
      strike_price numeric(15, 2),
      expiry_date date NOT NULL,
      side text NOT NULL CHECK (side IN ('BUY', 'SELL')),
      action text NOT NULL DEFAULT 'ENTRY',
      quantity numeric(14, 4) NOT NULL,
      price numeric(15, 2) NOT NULL,
      brokerage numeric(10, 2) DEFAULT 20.00,
      exchange_charges numeric(10, 2) DEFAULT 0,
      gst numeric(10, 2) DEFAULT 0,
      stt numeric(10, 2) DEFAULT 0,
      pnl numeric(15, 2) DEFAULT 0,
      notes text,
      created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
    );

    CREATE TABLE IF NOT EXISTS public.net_worth_snapshots (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id text DEFAULT 'default_user',
      snapshot_date date NOT NULL,
      total_assets numeric(15, 2) NOT NULL DEFAULT 0,
      total_liabilities numeric(15, 2) NOT NULL DEFAULT 0,
      net_worth numeric(15, 2) NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS public.user_classification_rules (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id text DEFAULT 'default_user',
      match_field text NOT NULL,
      match_pattern text NOT NULL,
      assigned_category text NOT NULL,
      assigned_type text NOT NULL
    );

    GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
    GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated;
  `);

  const files = [
    "20261125000000_secure_ledger_and_transfer_reconciliation.sql",
    "20261127000000_database_idempotency_outbox_and_provenance.sql",
    "20261127000001_harden_rpc_security_and_outbox_authorization.sql",
    "20261127000002_fix_service_role_caller_detection.sql",
    "20261129000000_harden_atomic_transaction_rpcs.sql",
    "20261130000010_remediate_wipe_hints_and_ownership.sql",
    "20261130000011_harden_statement_dedup_in_sql.sql",
    "20261130000012_reconcile_schema_and_cleanup_overloads.sql",
    "20261130000013_guard_same_period_statement_balances.sql",
    "20261130000014_harden_auth_trigger_search_path.sql",
    "20261202000000_audit_remediation_rls_rpcs_and_schema.sql",
  ];
  for (const f of files) {
    const sql = fs.readFileSync(path.join(process.cwd(), "supabase/migrations", f), "utf8");
    await db.exec(sql);
  }
  return db;
}

describe("Audit Remediation Verification Suite (Live PGlite + TS)", () => {
  const userA = "11111111-1111-4111-8111-111111111111";
  const userB = "22222222-2222-4222-8222-222222222222";

  it("verifies 20261202000000 schema fixes, atomic expense/income updates, idempotency release, and outbox per-user caps", async () => {
    const db = await setupFullAuditPostgresDb();
    try {
      await db.query(`SELECT set_config('request.jwt.claim.role', 'service_role', false)`);
      const accRes = await db.query<{ id: string }>(
        `INSERT INTO public.accounts (user_id, name, type, balance) VALUES ($1, 'HDFC', 'Bank', 50000.00) RETURNING id`,
        [userA]
      );
      const accId = accRes.rows[0].id;

      // 1. Atomic expense create + update works cleanly with expenses.updated_at present
      const expCreate = await db.query<{ res: { expense_id: string; new_balance: number } }>(
        `SELECT public.fn_record_expense_atomic($1, 'Lunch', 500.00, 'Food', $2::uuid, '2026-04-01') AS res`,
        [userA, accId]
      );
      const expenseId = expCreate.rows[0].res.expense_id;
      expect(expCreate.rows[0].res.new_balance).toBe(49500);

      const expUpdate = await db.query<{ res: { success: boolean; expense_id: string } }>(
        `SELECT public.fn_update_expense_atomic($1::uuid, $2, 'Team Lunch', 800.00, 'Food', $3::uuid, '2026-04-01') AS res`,
        [expenseId, userA, accId]
      );
      expect(expUpdate.rows[0].res.success).toBe(true);
      const balAfterExp = await db.query<{ balance: string }>(
        `SELECT balance::text FROM public.accounts WHERE id = $1::uuid`,
        [accId]
      );
      expect(Number(balAfterExp.rows[0].balance)).toBe(49200);

      // 2. Atomic income create + update works accurately
      const incCreate = await db.query<{ res: { income_id: string; new_balance: number } }>(
        `SELECT public.fn_record_income_atomic($1, 'Bonus', 10000.00, 'Bonus', 'ONE_TIME', $2::uuid, '2026-04-02') AS res`,
        [userA, accId]
      );
      const incomeId = incCreate.rows[0].res.income_id;
      expect(incCreate.rows[0].res.new_balance).toBe(59200);

      const incUpdate = await db.query<{ res: { success: boolean; income_id: string } }>(
        `SELECT public.fn_update_income_atomic($1::uuid, $2, 'Annual Bonus', 15000.00, 'Bonus', 'ONE_TIME', $3::uuid, '2026-04-02') AS res`,
        [incomeId, userA, accId]
      );
      expect(incUpdate.rows[0].res.success).toBe(true);
      const balAfterInc = await db.query<{ balance: string }>(
        `SELECT balance::text FROM public.accounts WHERE id = $1::uuid`,
        [accId]
      );
      expect(Number(balAfterInc.rows[0].balance)).toBe(64200);

      // 3. 'default_user' rejected on atomic RPCs
      await expect(
        db.query(
          `SELECT public.fn_record_expense_atomic('default_user', 'Bad', 100.00, 'Other', $1::uuid, '2026-04-01')`,
          [accId]
        )
      ).rejects.toThrow(/Invalid user_id/i);

      // 4. fn_release_api_idempotency clears PROCESSING locks cleanly
      await db.query(
        `SELECT public.fn_claim_idempotency_key($1, 'req-key-1', 'POST:/api/v1/transactions', 'hash-abc', 120)`,
        [userA]
      );
      await db.query(`SELECT public.fn_release_api_idempotency($1, 'req-key-1')`, [userA]);
      const remain = await db.query(`SELECT count(*)::int AS cnt FROM public.idempotency_keys WHERE idempotency_key = 'req-key-1'`);
      expect((remain.rows[0] as { cnt: number }).cnt).toBe(0);

      // 5. fn_claim_outbox_jobs respects intra-batch p_max_per_user
      for (let i = 0; i < 4; i++) {
        await db.query(
          `INSERT INTO public.job_outbox (user_id, job_type, payload, priority) VALUES ($1, 'RECONCILIATION', '{}'::jsonb, 1)`,
          [userA]
        );
      }
      for (let i = 0; i < 2; i++) {
        await db.query(
          `INSERT INTO public.job_outbox (user_id, job_type, payload, priority) VALUES ($1, 'RECONCILIATION', '{}'::jsonb, 1)`,
          [userB]
        );
      }
      const claimed = await db.query<{ target_user_id: string }>(
        `SELECT * FROM public.fn_claim_outbox_jobs('worker-1', 10, 120, 2)`
      );
      const userAClaims = claimed.rows.filter((r) => r.target_user_id === userA);
      const userBClaims = claimed.rows.filter((r) => r.target_user_id === userB);
      expect(userAClaims.length).toBe(2);
      expect(userBClaims.length).toBe(2);

      // 6. Authenticated role cannot directly insert into idempotency_keys or job_outbox even with INSERT table grant (RLS blocks it)
      await db.exec(`GRANT SELECT, INSERT, UPDATE ON public.idempotency_keys, public.job_outbox TO authenticated;`);
      await db.query(`SELECT set_config('role', 'authenticated', false)`);
      await db.query(`SELECT set_config('request.jwt.claim.role', 'authenticated', false)`);
      await db.query(`SELECT set_config('request.jwt.claim.sub', $1, false)`, [userA]);
      await expect(
        db.query(
          `INSERT INTO public.idempotency_keys (user_id, idempotency_key, operation_type, request_fingerprint, locked_until)
           VALUES ($1, 'forged', 'EXPENSE_CREATE', 'h', now() + interval '60 seconds')`,
          [userA]
        )
      ).rejects.toThrow(/row-level security/i);
      await expect(
        db.query(
          `INSERT INTO public.job_outbox (user_id, job_type, payload) VALUES ($1, 'RECONCILIATION', '{}'::jsonb)`,
          [userA]
        )
      ).rejects.toThrow(/row-level security/i);
    } finally {
      await db.close();
    }
  }, 20000);

  describe("OAuth Origin Validation Regressions", () => {
    const savedEnv = { ...process.env };
    afterEach(() => {
      process.env = { ...savedEnv };
    });

    it("rejects arbitrary preview/subdomain/userinfo hosts on x-forwarded-host in production", async () => {
      const env = process.env as Record<string, string | undefined>;
      env.NODE_ENV = "production";
      env.NEXT_PUBLIC_APP_URL = "https://arthax.vercel.app";
      delete env.VERCEL_URL;
      delete env.VERCEL_BRANCH_URL;
      delete env.VERCEL_PROJECT_PRODUCTION_URL;

      const { getTrustedOrigin } = await import("@/utils/oauthSecurity");

      const spoofedVercel = new NextRequest("https://arthax.vercel.app/api/test", {
        headers: { "x-forwarded-host": "attacker.vercel.app", "x-forwarded-proto": "https" },
      });
      expect(getTrustedOrigin(spoofedVercel)).toBe("https://arthax.vercel.app");

      const userinfoInjection = new NextRequest("https://arthax.vercel.app/api/test", {
        headers: { "x-forwarded-host": "evil.com@arthax.vercel.app", "x-forwarded-proto": "https" },
      });
      expect(getTrustedOrigin(userinfoInjection)).toBe("https://arthax.vercel.app");
    });
  });

  describe("RouteHandler Admin Non-Escalation & DB Idempotency Release", () => {
    const savedEnv = { ...process.env };
    afterEach(() => {
      process.env = { ...savedEnv };
      vi.resetModules();
      vi.clearAllMocks();
    });

    it("rejects CRON_SECRET on admin:true routes and releases idempotency lock on handler 500 error", async () => {
      const env = process.env as Record<string, string | undefined>;
      env.CRON_SECRET = "cron-secret-value-long-enough-1234";
      env.ADMIN_API_KEY = "real-admin-key-value-long-enough-5678";

      const rpcMock = vi.fn().mockImplementation((fn: string) => {
        if (fn === "fn_claim_idempotency_key") {
          return Promise.resolve({
            data: { action: "CLAIMED" },
            error: null,
          });
        }
        if (fn === "fn_release_api_idempotency") {
          return Promise.resolve({ data: null, error: null });
        }
        return Promise.resolve({ data: null, error: null });
      });

      vi.doMock("@/utils/auth", () => ({
        getAuthenticatedUser: vi.fn().mockResolvedValue({
          user: { id: "user-123", email: "user@example.com" },
          userId: "user-123",
          error: null,
        }),
      }));
      vi.doMock("@/utils/supabase/admin", () => ({
        supabaseAdmin: { rpc: rpcMock },
      }));
      vi.doMock("@/utils/rateLimit", () => ({
        rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 99, limit: 100 }),
        checkAndSetIdempotency: vi.fn().mockResolvedValue({ acquired: true, cachedResponse: null }),
        releaseIdempotency: vi.fn().mockResolvedValue(undefined),
      }));

      const { createApiRoute } = await import("@/lib/backend/routeHandler");

      const adminRoute = createApiRoute({
        auth: "admin",
        rateLimit: false,
        handler: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      });

      const cronAttemptReq = new NextRequest("https://arthax.vercel.app/api/admin-only", {
        headers: { Authorization: `Bearer ${env.CRON_SECRET}` },
      });
      const adminRes = await adminRoute(cronAttemptReq);
      expect([401, 403]).toContain(adminRes.status);

      const failingIdemRoute = createApiRoute({
        auth: "required",
        rateLimit: false,
        idempotent: true,
        handler: async () => {
          throw new Error("Simulated transient crash");
        },
      });

      const idemReq = new NextRequest("https://arthax.vercel.app/api/v1/tx", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer valid-jwt",
          "Idempotency-Key": "client-idem-key-12345",
        },
        body: JSON.stringify({ amount: 100 }),
      });
      const failRes = await failingIdemRoute(idemReq);
      expect(failRes.status).toBe(500);
      expect(rpcMock).toHaveBeenCalledWith("fn_release_api_idempotency", {
        p_user_id: "user-123",
        p_key: "client-idem-key-12345",
      });
    });
  });

  describe("Outbox Worker RPC Mapping & MCP UUID / Revocation Safety", () => {
    afterEach(() => {
      vi.resetModules();
      vi.clearAllMocks();
    });

    it("normalizes fn_claim_outbox_jobs SQL columns and passes p_lookback_days to fn_reconcile_internal_transfers", async () => {
      const rpcMock = vi.fn().mockImplementation((fn: string) => {
        if (fn === "fn_recover_stale_outbox_jobs") return Promise.resolve({ data: 0, error: null });
        if (fn === "fn_claim_outbox_jobs") {
          return Promise.resolve({
            data: [
              {
                job_id: "job-uuid-1",
                target_user_id: "11111111-1111-4111-8111-111111111111",
                target_job_type: "RECONCILIATION",
                job_payload: { lookbackDays: 7 },
                job_priority: 1,
                current_attempts: 1,
              },
            ],
            error: null,
          });
        }
        if (fn === "fn_reconcile_internal_transfers") {
          return Promise.resolve({ data: { matches_created: 1 }, error: null });
        }
        if (fn === "fn_complete_outbox_job") return Promise.resolve({ data: null, error: null });
        return Promise.resolve({ data: null, error: null });
      });

      vi.doMock("@/utils/supabase/admin", () => ({
        supabaseAdmin: { rpc: rpcMock },
      }));

      const { processOutboxBatch } = await import("@/utils/outboxWorker");
      const stats = await processOutboxBatch({ workerId: "worker-test", batchSize: 5 });
      expect(stats.claimed).toBe(1);
      expect(stats.completed).toBe(1);
      expect(rpcMock).toHaveBeenCalledWith("fn_reconcile_internal_transfers", {
        p_user_id: "11111111-1111-4111-8111-111111111111",
        p_lookback_days: 7,
      });
    });

    it("revokes all personal MCP tokens via revokeUserMcpTokens and rejects non-UUID accountId in MCP transactions", async () => {
      vi.resetModules();
      const env = process.env as Record<string, string | undefined>;
      env.MCP_TOKEN_SECRET = "test-mcp-secret-minimum-32-chars-abcdefg";

      const kvStore = new Map<string, string>();
      vi.doMock("@/utils/redis", () => ({
        getCachedData: vi.fn(async (k: string) => {
          const val = kvStore.get(k);
          return val ? JSON.parse(val) : null;
        }),
        setCachedData: vi.fn(async (k: string, v: unknown) => {
          kvStore.set(k, JSON.stringify(v));
          return true;
        }),
      }));

      const {
        createPersonalMcpToken,
        verifyPersonalMcpTokenAsync,
        revokeUserMcpTokens,
      } = await import("@/utils/mcpAuth");

      const issued = createPersonalMcpToken("11111111-1111-4111-8111-111111111111");
      expect(await verifyPersonalMcpTokenAsync(issued)).not.toBeNull();

      await revokeUserMcpTokens("11111111-1111-4111-8111-111111111111");
      expect(await verifyPersonalMcpTokenAsync(issued)).toBeNull();

      const fromSpy = vi.fn();
      const fakeDb = { from: fromSpy } as unknown as import("@supabase/supabase-js").SupabaseClient<import("@/types/database.types").Database>;
      const { handleQueryTransactions } = await import("@/mcp/tools/transactions");
      await expect(
        handleQueryTransactions(fakeDb, "11111111-1111-4111-8111-111111111111", {
          accountId: "not-a-uuid,user_id.eq.victim",
        })
      ).rejects.toThrow(/Invalid accountId format/i);
      expect(fromSpy).not.toHaveBeenCalled();
    });
  });
});
