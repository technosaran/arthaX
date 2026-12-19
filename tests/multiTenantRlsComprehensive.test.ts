import { describe, expect, it } from "vitest";
import fs from "fs";
import path from "path";
import { PGlite } from "@electric-sql/pglite";

describe("Comprehensive Two-User PostgreSQL RLS & Cross-Tenant Isolation", () => {
  it("prevents User B from reading, inserting, updating, or deleting User A financial records across core tables", async () => {
    const db = new PGlite();

    await db.exec(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_realtime_admin') THEN CREATE ROLE supabase_realtime_admin; END IF;
      END $$;
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
          CREATE PUBLICATION supabase_realtime;
        END IF;
      END $$;
      CREATE SCHEMA IF NOT EXISTS auth;
      CREATE SCHEMA IF NOT EXISTS storage;
      CREATE TABLE IF NOT EXISTS auth.users (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        email text UNIQUE,
        raw_user_meta_data jsonb DEFAULT '{}'::jsonb,
        raw_app_meta_data jsonb DEFAULT '{}'::jsonb,
        email_confirmed_at timestamptz,
        confirmed_at timestamptz,
        created_at timestamptz DEFAULT now()
      );
      CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
        SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
      $$;
      CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$
        SELECT coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), '');
      $$;
      CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$
        SELECT coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb);
      $$;
      CREATE TABLE IF NOT EXISTS storage.buckets (id text PRIMARY KEY, name text NOT NULL, public boolean DEFAULT false);
      CREATE TABLE IF NOT EXISTS storage.objects (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        bucket_id text REFERENCES storage.buckets(id),
        name text,
        owner uuid,
        created_at timestamptz DEFAULT now()
      );
    `);

    const migrationsDir = path.join(process.cwd(), "supabase", "migrations");
    const files = fs
      .readdirSync(migrationsDir)
      .filter((f) => f.endsWith(".sql"))
      .sort();

    for (const file of files) {
      const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
      await db.exec(sql);
    }

    const userA = "11111111-1111-4111-8111-111111111111";
    const userB = "22222222-2222-4222-8222-222222222222";
    const accA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const accB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

    await db.exec(`
      SELECT set_config('request.jwt.claim.role', 'service_role', false);
      INSERT INTO auth.users (id, email) VALUES ('${userA}', 'usera@arthax.test'), ('${userB}', 'userb@arthax.test');
      INSERT INTO public.accounts (id, user_id, name, type, classification, balance)
      VALUES ('${accA}', '${userA}', 'User A Primary', 'Savings Account', 'asset', 50000),
             ('${accB}', '${userB}', 'User B Primary', 'Savings Account', 'asset', 25000);
      INSERT INTO public.expenses (user_id, title, amount, category, account_id, expense_date)
      VALUES ('${userA}', 'User A Secret Medical Bill', 4200, 'Healthcare', '${accA}', current_date);
      INSERT INTO public.income (user_id, title, amount, category, account_id, received_date)
      VALUES ('${userA}', 'User A Payroll', 150000, 'Salary', '${accA}', current_date);
      INSERT INTO public.budgets (user_id, category, amount, period, month_year)
      VALUES ('${userA}', 'Groceries', 15000, 'monthly', '2026-12');
      INSERT INTO public.stock_holdings (user_id, symbol, exchange, company_name, quantity, avg_buy_price, account_id)
      VALUES ('${userA}', 'TCS', 'NSE', 'TCS Ltd', 10, 3500, '${accA}');
      INSERT INTO public.mutual_fund_holdings (user_id, scheme_code, scheme_name, units, avg_nav)
      VALUES ('${userA}', '122639', 'PPFAS Direct', 100, 75);
      INSERT INTO public.fno_positions (user_id, symbol, instrument_type, expiry_date, side, quantity, lots, lot_size, avg_price)
      VALUES ('${userA}', 'NIFTY', 'CE', '2026-12-31', 'BUY', 50, 1, 50, 120);
      INSERT INTO public.family_members (user_id, name, relationship)
      VALUES ('${userA}', 'User A Spouse', 'Spouse');
      INSERT INTO public.canonical_transactions (user_id, account_id, transaction_date, amount, direction, original_narration, normalized_narration, dedup_hash)
      VALUES ('${userA}', '${accA}', current_date, 4200, 'DEBIT', 'SECRET TX A', 'secret tx a', 'rls-dedup-hash-a');
      GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.canonical_transactions TO authenticated;
    `);

    // Impersonate authenticated User B
    await db.exec(`
      SET ROLE authenticated;
      SELECT set_config('request.jwt.claim.role', 'authenticated', false);
      SELECT set_config('request.jwt.claim.sub', '${userB}', false);
    `);

    const userTables = [
      "accounts",
      "expenses",
      "income",
      "budgets",
      "stock_holdings",
      "mutual_fund_holdings",
      "fno_positions",
      "family_members",
      "canonical_transactions",
    ];

    for (const tbl of userTables) {
      const res = await db.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM public.${tbl} WHERE user_id = $1`,
        [userA]
      );
      expect(Number(res.rows[0].count), `User B must read 0 rows from ${tbl} owned by User A`).toBe(0);
    }

    // User B cannot update or delete User A's accounts or expenses
    const updAcc = await db.query<{ id: string }>(
      `UPDATE public.accounts SET balance = 0 WHERE id = $1 RETURNING id`,
      [accA]
    );
    expect(updAcc.rows).toHaveLength(0);

    const delExp = await db.query<{ id: string }>(
      `DELETE FROM public.expenses WHERE user_id = $1 RETURNING id`,
      [userA]
    );
    expect(delExp.rows).toHaveLength(0);

    // User B cannot forge rows claiming user_id = User A
    await expect(
      db.query(
        `INSERT INTO public.expenses (user_id, title, amount, category, account_id, expense_date)
         VALUES ($1, 'Forged Expense', 999, 'Food', $2, current_date)`,
        [userA, accB]
      )
    ).rejects.toThrow(/row-level security/i);
  }, 30000);
});
