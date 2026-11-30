import { describe, it, expect } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import fs from "fs";
import path from "path";

async function setupRemediationPostgresDb() {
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

    CREATE OR REPLACE FUNCTION public.fn_get_caller_role()
    RETURNS text LANGUAGE sql STABLE AS $$
      SELECT coalesce(
        nullif(current_setting('request.jwt.claim.role', true), ''),
        nullif(auth.role(), ''),
        nullif(current_setting('role', true), ''),
        ''
      );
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
      is_transfer boolean NOT NULL DEFAULT false,
      raw_data jsonb DEFAULT '{}'::jsonb,
      dedup_hash text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
      updated_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
      CONSTRAINT uq_canonical_transactions_dedup UNIQUE (user_id, dedup_hash)
    );

    CREATE TABLE IF NOT EXISTS public.expenses (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id text NOT NULL,
      account_id uuid REFERENCES public.accounts(id) ON DELETE CASCADE,
      amount numeric(15, 2) NOT NULL CHECK (amount > 0),
      category text NOT NULL,
      expense_date date NOT NULL,
      title text NOT NULL,
      notes text,
      tags text[] DEFAULT ARRAY[]::text[],
      canonical_transaction_id uuid UNIQUE,
      created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
    );

    CREATE TABLE IF NOT EXISTS public.income (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id text NOT NULL,
      account_id uuid REFERENCES public.accounts(id) ON DELETE CASCADE,
      amount numeric(15, 2) NOT NULL CHECK (amount > 0),
      category text NOT NULL,
      received_date date NOT NULL,
      title text NOT NULL,
      notes text,
      tags text[] DEFAULT ARRAY[]::text[],
      canonical_transaction_id uuid UNIQUE,
      created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
    );

    CREATE TABLE IF NOT EXISTS public.statement_password_hints (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id text NOT NULL,
      bank_name text NOT NULL,
      account_id uuid REFERENCES public.accounts(id) ON DELETE CASCADE,
      hint_pattern text NOT NULL,
      encrypted_secret text,
      created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
      updated_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
      CONSTRAINT uq_statement_password_bank UNIQUE (user_id, bank_name, account_id)
    );

    CREATE TABLE IF NOT EXISTS public.statement_attachment_jobs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id text NOT NULL,
      statement_id uuid REFERENCES public.bank_statements(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS public.gmail_integrations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id text NOT NULL,
      email_address text
    );
    CREATE TABLE IF NOT EXISTS public.automation_jobs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id text NOT NULL
    );
    CREATE TABLE IF NOT EXISTS public.user_classification_rules (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id text NOT NULL
    );
    CREATE TABLE IF NOT EXISTS public.net_worth_snapshots (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id text NOT NULL
    );
    CREATE TABLE IF NOT EXISTS public.transfers (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id text NOT NULL,
      from_account_id uuid,
      to_account_id uuid,
      amount numeric(15, 2) NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS public.financial_audit_logs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id text NOT NULL,
      entity_type text,
      entity_id uuid,
      action text,
      delta_amount numeric(15, 2),
      old_state jsonb
    );
    CREATE TABLE IF NOT EXISTS public.user_settings (
      id text PRIMARY KEY,
      telegram_chat_id text,
      telegram_username text,
      telegram_link_token text,
      telegram_linked_at timestamptz,
      tax_rule_overrides jsonb DEFAULT '{}'::jsonb,
      updated_at timestamptz DEFAULT timezone('utc'::text, now())
    );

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
  `);

  const migrationSql = fs.readFileSync(
    path.join(process.cwd(), "supabase/migrations/20261130000010_remediate_wipe_hints_and_ownership.sql"),
    "utf8"
  );
  await db.exec(migrationSql);

  return db;
}

describe("Security & Atomicity Remediation (Live PGlite Execution)", () => {
  const userA = "11111111-1111-4111-8111-111111111111";
  const userB = "22222222-2222-4222-8222-222222222222";

  it("executes fn_wipe_user_data completely across previously omitted tables while isolating other tenants", async () => {
    const db = await setupRemediationPostgresDb();
    try {
      await db.query(`SELECT set_config('request.jwt.claim.role', 'service_role', false)`);

      await db.query(
        `INSERT INTO public.accounts (id, user_id, name, type, balance, last_four)
         VALUES
           ('00000000-0000-0000-0000-000000000001', $1, 'Cash in Hand', 'Liquid Cash', 5000.00, 'CASH'),
           ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', $1, 'HDFC Bank', 'Savings Account', 99000.00, '1234'),
           ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', $2, 'User B Bank', 'Savings Account', 42000.00, '5678')`,
        [userA, userB]
      );

      await db.query(`INSERT INTO public.gmail_integrations (user_id, email_address) VALUES ($1, 'a@example.com'), ($2, 'b@example.com')`, [userA, userB]);
      await db.query(`INSERT INTO public.statement_password_hints (user_id, bank_name, hint_pattern) VALUES ($1, 'HDFC', 'CUSTOM'), ($2, 'SBI', 'CUSTOM')`, [userA, userB]);
      await db.query(`INSERT INTO public.automation_jobs (user_id) VALUES ($1), ($2)`, [userA, userB]);
      await db.query(`INSERT INTO public.net_worth_snapshots (user_id) VALUES ($1), ($2)`, [userA, userB]);
      await db.query(`INSERT INTO public.user_classification_rules (user_id) VALUES ($1), ($2)`, [userA, userB]);
      await db.query(
        `INSERT INTO public.user_settings (id, telegram_chat_id, telegram_username, tax_rule_overrides)
         VALUES ($1, 'chat_a', 'user_a', '{"custom":true}'::jsonb), ($2, 'chat_b', 'user_b', '{"custom":true}'::jsonb)`,
        [userA, userB]
      );

      // Cross-tenant caller rejection (authenticated user B trying to wipe user A)
      await db.query(`SELECT set_config('request.jwt.claim.role', 'authenticated', false)`);
      await db.query(`SELECT set_config('request.jwt.claim.sub', $1, false)`, [userB]);
      await expect(db.query(`SELECT public.fn_wipe_user_data($1)`, [userA])).rejects.toThrow(/Unauthorized master wipe request/i);

      // Authorized wipe by user A
      await db.query(`SELECT set_config('request.jwt.claim.sub', $1, false)`, [userA]);
      const res = await db.query<{ res: { success: boolean; deleted_counts: Record<string, number> } }>(
        `SELECT public.fn_wipe_user_data($1) AS res`,
        [userA]
      );
      const payload = res.rows[0].res;
      expect(payload.success).toBe(true);
      expect(payload.deleted_counts.gmail_integrations).toBe(1);
      expect(payload.deleted_counts.statement_password_hints).toBe(1);
      expect(payload.deleted_counts.automation_jobs).toBe(1);
      expect(payload.deleted_counts.net_worth_snapshots).toBe(1);
      expect(payload.deleted_counts.user_classification_rules).toBe(1);

      // Verify Cash in Hand reset to 0, non-cash removed, User B untouched
      const accA = await db.query<{ name: string; balance: string }>(`SELECT name, balance::text FROM public.accounts WHERE user_id = $1`, [userA]);
      expect(accA.rows).toHaveLength(1);
      expect(accA.rows[0].name).toBe("Cash in Hand");
      expect(Number(accA.rows[0].balance)).toBe(0);

      const gmailB = await db.query(`SELECT * FROM public.gmail_integrations WHERE user_id = $1`, [userB]);
      expect(gmailB.rows).toHaveLength(1);

      const settingsA = await db.query<{ telegram_chat_id: string | null; tax_rule_overrides: Record<string, unknown> }>(
        `SELECT telegram_chat_id, tax_rule_overrides FROM public.user_settings WHERE id = $1`,
        [userA]
      );
      expect(settingsA.rows[0].telegram_chat_id).toBeNull();
      expect(settingsA.rows[0].tax_rule_overrides).toEqual({});
    } finally {
      await db.close();
    }
  });

  it("enforces NULL-safe uniqueness on statement_password_hints", async () => {
    const db = await setupRemediationPostgresDb();
    try {
      await db.query(
        `INSERT INTO public.statement_password_hints (user_id, bank_name, account_id, hint_pattern, encrypted_secret)
         VALUES ($1, 'ICICI', NULL, 'CUSTOM_PASSWORD', 'v1:old')`,
        [userA]
      );

      await expect(
        db.query(
          `INSERT INTO public.statement_password_hints (user_id, bank_name, account_id, hint_pattern, encrypted_secret)
           VALUES ($1, 'ICICI', NULL, 'CUSTOM_PASSWORD', 'v1:dup')`,
          [userA]
        )
      ).rejects.toThrow(/duplicate key|unique constraint/i);
    } finally {
      await db.close();
    }
  });

  it("enforces cross-tenant account ownership and single-transaction rollback in fn_ingest_bank_statement_atomic", async () => {
    const db = await setupRemediationPostgresDb();
    try {
      await db.query(`SELECT set_config('request.jwt.claim.role', 'service_role', false)`);
      const accA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const accB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

      await db.query(
        `INSERT INTO public.accounts (id, user_id, name, type, balance, last_four)
         VALUES ($1, $2, 'User A HDFC', 'Savings Account', 10000.00, '1111'),
                ($3, $4, 'User B ICICI', 'Savings Account', 20000.00, '2222')`,
        [accA, userA, accB, userB]
      );

      // User B tries to associate their statement upload with User A's account_id -> rejected with SQLSTATE 42501
      await db.query(`SELECT set_config('request.jwt.claim.role', 'authenticated', false)`);
      await db.query(`SELECT set_config('request.jwt.claim.sub', $1, false)`, [userB]);

      await expect(
        db.query(
          `SELECT public.fn_ingest_bank_statement_atomic(
            $1, $2::uuid, 'HDFC', 'MANUAL_UPLOAD', 'evil.pdf', 'hash_cross_tenant',
            '2026-04-01'::date, '2026-04-30'::date, 1000, 1500, 500, 0,
            'RECONCILED', NULL, '1.0.0', '{}'::jsonb, '[]'::jsonb
          )`,
          [userB, accA]
        )
      ).rejects.toThrow(/does not belong to user/i);

      // Invalid transaction payload inside User B's legitimate statement rolls back ALL tables cleanly
      await expect(
        db.query(
          `SELECT public.fn_ingest_bank_statement_atomic(
            $1, $2::uuid, 'ICICI', 'MANUAL_UPLOAD', 'bad_row.pdf', 'hash_bad_tx',
            '2026-04-01'::date, '2026-04-30'::date, 20000, 19500, 0, 500,
            'RECONCILED', NULL, '1.0.0', '{}'::jsonb,
            '[{"transaction_date":"2026-04-05","amount":500,"direction":"DEBIT","original_narration":"Coffee","normalized_narration":"Coffee","dedup_hash":"d1","category":"Dining"},{"transaction_date":"2026-04-06","amount":-100,"direction":"DEBIT","original_narration":"Corrupt","normalized_narration":"Corrupt","dedup_hash":"d2"}]'::jsonb
          )`,
          [userB, accB]
        )
      ).rejects.toThrow(/strictly positive/i);

      const stmtsB = await db.query(`SELECT * FROM public.bank_statements WHERE user_id = $1`, [userB]);
      const canonB = await db.query(`SELECT * FROM public.canonical_transactions WHERE user_id = $1`, [userB]);
      const expB = await db.query(`SELECT * FROM public.expenses WHERE user_id = $1`, [userB]);
      expect(stmtsB.rows).toHaveLength(0);
      expect(canonB.rows).toHaveLength(0);
      expect(expB.rows).toHaveLength(0);

      // Valid statement succeeds atomically
      const ok = await db.query<{ res: { success: boolean; imported_count: number; inserted_expenses: number } }>(
        `SELECT public.fn_ingest_bank_statement_atomic(
          $1, $2::uuid, 'ICICI', 'MANUAL_UPLOAD', 'good.pdf', 'hash_good',
          '2026-04-01'::date, '2026-04-30'::date, 20000, 19500, 0, 500,
          'RECONCILED', NULL, '1.0.0', '{}'::jsonb,
          '[{"transaction_date":"2026-04-05","amount":500,"direction":"DEBIT","original_narration":"Coffee","normalized_narration":"Coffee","dedup_hash":"d_good","category":"Dining"}]'::jsonb
        ) AS res`,
        [userB, accB]
      );
      expect(ok.rows[0].res.success).toBe(true);
      expect(ok.rows[0].res.imported_count).toBe(1);
      expect(ok.rows[0].res.inserted_expenses).toBe(1);

      const balRes = await db.query<{ balance: string }>(`SELECT balance::text FROM public.accounts WHERE id = $1`, [accB]);
      expect(Number(balRes.rows[0].balance)).toBe(19500);
    } finally {
      await db.close();
    }
  });

  it("prevents concurrent double square-off EXIT trades in fn_square_off_fno_position_atomic", async () => {
    const db = await setupRemediationPostgresDb();
    try {
      await db.query(`SELECT set_config('request.jwt.claim.role', 'service_role', false)`);
      const posId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
      await db.query(
        `INSERT INTO public.fno_positions (id, user_id, symbol, instrument_type, strike_price, expiry_date, side, lot_size, lots, quantity, avg_price, status)
         VALUES ($1, $2, 'NIFTY', 'CE', 24000, '2026-05-28', 'BUY', 25, 1, 25, 120, 'OPEN')`,
        [posId, userA]
      );

      const [first, second] = await Promise.all([
        db.query<{ res: { success: boolean; code?: string } }>(
          `SELECT public.fn_square_off_fno_position_atomic($1::uuid, $2, 160, 'SELL', 20, 1, 3, 2, 974, 'Exit 1') AS res`,
          [posId, userA]
        ),
        db.query<{ res: { success: boolean; code?: string } }>(
          `SELECT public.fn_square_off_fno_position_atomic($1::uuid, $2, 160, 'SELL', 20, 1, 3, 2, 974, 'Exit 2') AS res`,
          [posId, userA]
        ),
      ]);

      const outcomes = [first.rows[0].res, second.rows[0].res];
      expect(outcomes.filter((o) => o.success)).toHaveLength(1);
      expect(outcomes.filter((o) => !o.success && o.code === "ALREADY_CLOSED")).toHaveLength(1);

      const exits = await db.query(`SELECT * FROM public.fno_trades WHERE position_id = $1 AND action = 'EXIT'`, [posId]);
      expect(exits.rows).toHaveLength(1);
    } finally {
      await db.close();
    }
  });
});
