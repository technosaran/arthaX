import { describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import fs from "fs";
import path from "path";

describe("statement and auth migration hardening", () => {
  it("hardens auth trigger search paths and revokes direct anonymous execution", async () => {
    const db = new PGlite();
    try {
      await db.exec(`
        CREATE ROLE anon;
        CREATE FUNCTION public.auto_confirm_user()
        RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
        CREATE FUNCTION public.handle_new_user()
        RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
      `);
      const migration = fs.readFileSync(
        path.join(process.cwd(), "supabase/migrations/20261130000014_harden_auth_trigger_search_path.sql"),
        "utf8"
      );
      await db.exec(migration);

      const result = await db.query<{
        auto_path: string;
        new_user_path: string;
        auto_anon_exec: boolean;
        new_user_anon_exec: boolean;
      }>(`
        SELECT
          (SELECT proconfig[1] FROM pg_proc WHERE oid = 'public.auto_confirm_user()'::regprocedure) AS auto_path,
          (SELECT proconfig[1] FROM pg_proc WHERE oid = 'public.handle_new_user()'::regprocedure) AS new_user_path,
          has_function_privilege('anon', 'public.auto_confirm_user()', 'EXECUTE') AS auto_anon_exec,
          has_function_privilege('anon', 'public.handle_new_user()', 'EXECUTE') AS new_user_anon_exec
      `);

      expect(result.rows[0].auto_path).toBe("search_path=public, pg_temp");
      expect(result.rows[0].new_user_path).toBe("search_path=public, pg_temp");
      expect(result.rows[0].auto_anon_exec).toBe(false);
      expect(result.rows[0].new_user_anon_exec).toBe(false);
    } finally {
      await db.close();
    }
  }, 30000);

  it("preserves the account balance and returns a conflict when reconciled statements disagree", async () => {
    const db = new PGlite();
    try {
      await db.exec(`
        CREATE ROLE anon;
        CREATE ROLE authenticated;
        CREATE ROLE service_role;
        CREATE SCHEMA auth;
        CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$;
        CREATE FUNCTION public.fn_get_caller_role() RETURNS text LANGUAGE sql AS $$ SELECT 'service_role'::text $$;

        CREATE TABLE public.accounts (
          id uuid PRIMARY KEY,
          user_id text NOT NULL,
          name text NOT NULL,
          last_four text,
          balance numeric NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now()
        );

        CREATE TABLE public.bank_statements (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id text NOT NULL,
          account_id uuid NOT NULL,
          file_hash text,
          period_end date,
          reconciliation_status text NOT NULL,
          closing_balance numeric,
          created_at timestamptz NOT NULL DEFAULT now()
        );

        INSERT INTO public.accounts (id, user_id, name, balance)
        VALUES ('11111111-1111-4111-8111-111111111111', 'user-1', 'Bank', 1000);
        INSERT INTO public.bank_statements (
          user_id, account_id, file_hash, period_end, reconciliation_status, closing_balance
        )
        VALUES (
          'user-1',
          '11111111-1111-4111-8111-111111111111',
          'existing-hash',
          '2026-10-31',
          'RECONCILED',
          1000
        );
        CREATE TABLE public.atomic_call_log (called boolean NOT NULL);

        CREATE FUNCTION public.fn_ingest_bank_statement_atomic(
          text, uuid, text, text, text, text, date, date, numeric, numeric, numeric,
          numeric, text, text, text, jsonb, jsonb, text, text, text, text, text, text
        )
        RETURNS jsonb
        LANGUAGE plpgsql
        AS $$
        DECLARE
          p_user_id ALIAS FOR $1;
          p_account_id ALIAS FOR $2;
          p_file_hash ALIAS FOR $6;
          p_period_end ALIAS FOR $8;
          p_closing_balance ALIAS FOR $10;
          v_statement_id uuid;
        BEGIN
          UPDATE public.accounts
          SET balance = p_closing_balance
          WHERE id = p_account_id AND user_id = p_user_id;

          INSERT INTO public.bank_statements (
            user_id, account_id, file_hash, period_end, reconciliation_status, closing_balance
          )
          VALUES (p_user_id, p_account_id, p_file_hash, p_period_end, 'RECONCILED', p_closing_balance)
          RETURNING id INTO v_statement_id;
          INSERT INTO public.atomic_call_log VALUES (true);

          RETURN jsonb_build_object(
            'success', true,
            'account_id', p_account_id,
            'statement', jsonb_build_object('id', v_statement_id)
          );
        END;
        $$;
      `);

      const migration = fs.readFileSync(
        path.join(process.cwd(), "supabase/migrations/20261130000013_guard_same_period_statement_balances.sql"),
        "utf8"
      );
      await db.exec(migration);

      const result = await db.query<{ data: Record<string, unknown> }>(`
        SELECT public.fn_ingest_bank_statement_atomic(
          'user-1',
          '11111111-1111-4111-8111-111111111111',
          'Bank',
          'MANUAL_UPLOAD',
          'statement.pdf',
          'hash-1',
          '2026-10-01',
          '2026-10-31',
          500,
          900,
          400,
          500,
          'RECONCILED',
          NULL,
          '1.0.0',
          '{}'::jsonb,
          '[]'::jsonb,
          'Statement import',
          'Other',
          NULL,
          NULL,
          NULL,
          NULL
        ) AS data
      `);
      const account = await db.query<{ balance: string }>(
        "SELECT balance::text FROM public.accounts WHERE id = '11111111-1111-4111-8111-111111111111'"
      );

      expect(result.rows[0].data.balance_conflict).toBe(true);
      expect(result.rows[0].data.blocked).toBe(true);
      expect(account.rows[0].balance).toBe("1000");
      const statementCount = await db.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM public.bank_statements"
      );
      const underlyingCallCount = await db.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM public.atomic_call_log"
      );
      expect(statementCount.rows[0].count).toBe("1");
      expect(underlyingCallCount.rows[0].count).toBe("0");

      const duplicate = await db.query<{ data: Record<string, unknown> }>(`
        SELECT public.fn_ingest_bank_statement_atomic(
          'user-1',
          '11111111-1111-4111-8111-111111111111',
          'Bank',
          'MANUAL_UPLOAD',
          'statement.pdf',
          'existing-hash',
          '2026-10-01',
          '2026-10-31',
          500,
          900,
          400,
          500,
          'RECONCILED',
          NULL,
          '1.0.0',
          '{}'::jsonb,
          '[]'::jsonb,
          'Statement import',
          'Other',
          NULL,
          NULL,
          NULL,
          NULL
        ) AS data
      `);
      expect(duplicate.rows[0].data.duplicate).toBe(true);
      expect(duplicate.rows[0].data.balance_conflict).toBeUndefined();
    } finally {
      await db.close();
    }
  }, 30000);
});
