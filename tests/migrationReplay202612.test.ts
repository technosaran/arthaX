import { describe, it, expect } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import fs from "fs";
import path from "path";

async function createFreshSupabaseStubDb(): Promise<PGlite> {
  const db = new PGlite();

  await db.exec(`
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF;
    END $$;

    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
        CREATE PUBLICATION supabase_realtime;
      END IF;
    END $$;

    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE TABLE IF NOT EXISTS auth.users (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      email text,
      raw_user_meta_data jsonb DEFAULT '{}'::jsonb,
      email_confirmed_at timestamptz,
      created_at timestamptz DEFAULT now(),
      updated_at timestamptz DEFAULT now()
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
  `);

  return db;
}

describe("Full-Schema Postgres Migration Replay (PGlite)", () => {
  const migrationsDir = path.join(process.cwd(), "supabase/migrations");
  const migrationFiles = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();

  it("replays every migration in chronological order with zero SQL errors and enforces RLS, strict policies, and SECURITY DEFINER search_path", async () => {
    expect(migrationFiles.length).toBeGreaterThanOrEqual(60);

    const db = await createFreshSupabaseStubDb();
    try {
      // (a) Apply every .sql migration in chronological order without error
      for (const file of migrationFiles) {
        const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
        try {
          await db.exec(sql);
        } catch (err) {
          throw new Error(
            `Migration ${file} failed during fresh-DB replay: ${
              err instanceof Error ? err.message : String(err)
            }`
          );
        }
      }

      // (b) Every table in public has RLS enabled (relrowsecurity = true)
      const publicTables = await db.query<{ relname: string; relrowsecurity: boolean }>(
        `SELECT c.relname, c.relrowsecurity
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relkind = 'r'
         ORDER BY c.relname`
      );
      expect(publicTables.rows.length).toBeGreaterThanOrEqual(40);
      const tablesWithoutRls = publicTables.rows.filter((r) => !r.relrowsecurity);
      expect(tablesWithoutRls).toEqual([]);

      // (c) Zero permissive USING (true)/WITH CHECK (true) or anon/public policies remain
      const badPolicies = await db.query<{
        tablename: string;
        policyname: string;
        roles: string[];
        cmd: string;
        qual: string | null;
        with_check: string | null;
      }>(
        `SELECT tablename, policyname, roles, cmd, qual, with_check
         FROM pg_policies
         WHERE schemaname = 'public'
           AND (
             'anon' = ANY(roles)
             OR 'public' = ANY(roles)
             OR qual = 'true'
             OR with_check = 'true'
           )
         ORDER BY tablename, policyname`
      );
      expect(badPolicies.rows).toEqual([]);

      // Verify bullion_holdings, bullion_transactions, bond_holdings, bond_transactions,
      // binance_integrations, crypto_holdings, and crypto_trades are locked strictly to authenticated
      const hardenedTables = [
        "binance_integrations",
        "bond_holdings",
        "bond_transactions",
        "bullion_holdings",
        "bullion_transactions",
        "crypto_holdings",
        "crypto_trades",
      ];
      const hardenedPols = await db.query<{
        tablename: string;
        policyname: string;
        roles: string[];
        cmd: string;
      }>(
        `SELECT tablename, policyname, roles, cmd
         FROM pg_policies
         WHERE schemaname = 'public'
           AND tablename = ANY($1::text[])
         ORDER BY tablename, cmd`,
        [hardenedTables]
      );

      for (const tbl of hardenedTables) {
        const tblPols = hardenedPols.rows.filter((p) => p.tablename === tbl);
        expect(tblPols.map((p) => p.cmd).sort()).toEqual(["DELETE", "INSERT", "SELECT", "UPDATE"]);
        for (const p of tblPols) {
          expect(p.roles).toEqual(["authenticated"]);
        }
      }

      // Specifically confirm legacy anon dev bullion policies are gone
      const bullionPolicies = hardenedPols.rows.filter(
        (p) => p.tablename === "bullion_holdings" || p.tablename === "bullion_transactions"
      );
      expect(bullionPolicies).toHaveLength(8);
      expect(bullionPolicies.some((p) => p.policyname.toLowerCase().includes("anon"))).toBe(false);

      // (d) Every SECURITY DEFINER function in public sets search_path and revokes PUBLIC/anon EXECUTE
      const secDefFuncs = await db.query<{
        proname: string;
        args: string;
        proconfig: string[] | null;
        anon_exec: boolean;
        pub_exec: boolean;
      }>(
        `SELECT
           p.proname,
           pg_get_function_identity_arguments(p.oid) AS args,
           p.proconfig,
           has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_exec,
           has_function_privilege('public', p.oid, 'EXECUTE') AS pub_exec
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.prosecdef = true
         ORDER BY p.proname, args`
      );
      expect(secDefFuncs.rows.length).toBeGreaterThan(0);

      const missingSearchPath = secDefFuncs.rows.filter(
        (fn) => !fn.proconfig || !fn.proconfig.some((cfg) => cfg.startsWith("search_path="))
      );
      expect(missingSearchPath).toEqual([]);

      const publicOrAnonExecutable = secDefFuncs.rows.filter((fn) => fn.anon_exec || fn.pub_exec);
      expect(publicOrAnonExecutable).toEqual([]);

      // Confirm dropped legacy balance RPC overloads and auto_confirm_user do not exist
      const legacyBalanceFuncs = await db.query<{ proname: string }>(
        `SELECT p.proname
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public'
           AND p.proname IN ('increment_account_balance', 'decrement_account_balance', 'auto_confirm_user')`
      );
      expect(legacyBalanceFuncs.rows).toEqual([]);

      // Confirm internal-only SECURITY DEFINER RPCs are not executable by authenticated
      const internalRpcAuthExec = await db.query<{ proname: string }>(
        `SELECT p.proname
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public'
           AND p.proname IN (
             'fn_claim_idempotency_key',
             'fn_complete_idempotency_key',
             'fn_release_api_idempotency',
             'fn_consume_oauth_nonce',
             'fn_guard_mf_provenance',
             'fn_sync_canonical_transaction_to_ledger',
             'handle_new_user'
           )
           AND has_function_privilege('authenticated', p.oid, 'EXECUTE')`
      );
      expect(internalRpcAuthExec.rows).toEqual([]);
    } finally {
      await db.close();
    }
  }, 60000);

  it("remediates drifted staging/prod permissive policies and legacy balance RPCs via 20261218000001 forward migration", async () => {
    const db = await createFreshSupabaseStubDb();
    try {
      for (const file of migrationFiles) {
        const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
        await db.exec(sql);
      }

      // Simulate exact Staging & Production drift observed in live catalog audit
      await db.exec(`
        CREATE POLICY "Allow public read accounts" ON public.accounts FOR SELECT USING (true);
        CREATE POLICY "Allow public select on expenses" ON public.expenses FOR SELECT USING (true);
        CREATE POLICY "Allow public update" ON public.user_settings FOR UPDATE USING (true);
        CREATE POLICY "Allow anon dev select bullion holdings" ON public.bullion_holdings FOR SELECT TO anon USING (true);
        CREATE POLICY "Allow anon dev insert bullion transactions" ON public.bullion_transactions FOR INSERT TO anon WITH CHECK (true);
        CREATE OR REPLACE FUNCTION public.increment_account_balance(p_account_id uuid, p_user_id text, p_amount numeric)
        RETURNS numeric LANGUAGE plpgsql SECURITY DEFINER AS $$
        BEGIN
          UPDATE public.accounts SET balance = balance + p_amount WHERE id = p_account_id AND user_id = p_user_id;
          RETURN 0;
        END;
        $$;
        CREATE OR REPLACE FUNCTION public.decrement_account_balance(p_account_id uuid, p_user_id text, p_amount numeric)
        RETURNS numeric LANGUAGE plpgsql SECURITY DEFINER AS $$
        BEGIN
          UPDATE public.accounts SET balance = balance - p_amount WHERE id = p_account_id AND user_id = p_user_id;
          RETURN 0;
        END;
        $$;
      `);

      // Apply forward remediation migration
      const fixSql = fs.readFileSync(
        path.join(migrationsDir, "20261218000001_reconcile_staging_prod_security_and_rls.sql"),
        "utf8"
      );
      await db.exec(fixSql);

      const badPolicies = await db.query<{ tablename: string; policyname: string }>(
        `SELECT tablename, policyname
         FROM pg_policies
         WHERE schemaname = 'public'
           AND ('anon' = ANY(roles) OR 'public' = ANY(roles) OR qual = 'true' OR with_check = 'true')`
      );
      expect(badPolicies.rows).toEqual([]);

      const badProcs = await db.query<{ proname: string }>(
        `SELECT p.proname
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public'
           AND p.proname IN ('increment_account_balance', 'decrement_account_balance')`
      );
      expect(badProcs.rows).toEqual([]);

      // Also verify 20261218000002 FK covering indexes apply idempotently
      const fkIdxSql = fs.readFileSync(
        path.join(migrationsDir, "20261218000002_reconcile_staging_fk_indexes.sql"),
        "utf8"
      );
      await db.exec(fkIdxSql);
      const fkIdxRows = await db.query<{ indexname: string }>(
        `SELECT indexname
         FROM pg_indexes
         WHERE schemaname = 'public'
           AND indexname IN (
             'idx_bank_statements_account_id',
             'idx_bond_transactions_statement_id',
             'idx_bond_transactions_user_date',
             'idx_canonical_transactions_account_id',
             'idx_expenses_account_id',
             'idx_income_account_id',
             'idx_statement_password_hints_account_id'
           )
         ORDER BY indexname`
      );
      expect(fkIdxRows.rows.map((r) => r.indexname)).toEqual([
        "idx_bank_statements_account_id",
        "idx_bond_transactions_statement_id",
        "idx_bond_transactions_user_date",
        "idx_canonical_transactions_account_id",
        "idx_expenses_account_id",
        "idx_income_account_id",
        "idx_statement_password_hints_account_id",
      ]);

      // Apply 20261218000003 + 20261218000004 immutable transaction_revisions & advisory lock hardening
      const revSql = fs.readFileSync(
        path.join(migrationsDir, "20261218000003_immutable_transaction_revisions.sql"),
        "utf8"
      );
      await db.exec(revSql);
      const lockSql = fs.readFileSync(
        path.join(migrationsDir, "20261218000004_harden_revision_locking_and_canonical_guard.sql"),
        "utf8"
      );
      await db.exec(lockSql);

      const fnoCheckSql = fs.readFileSync(
        path.join(migrationsDir, "20261218000005_fix_fno_trades_add_action_check.sql"),
        "utf8"
      );
      await db.exec(fnoCheckSql);

      const fnoActionChk = await db.query<{ def: string }>(
        `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'fno_trades_action_check'`
      );
      expect(fnoActionChk.rows[0]?.def).toContain("'ADD'");

      const revFnProc = await db.query<{ prosrc: string }>(
        `SELECT prosrc FROM pg_proc WHERE proname = 'fn_record_ledger_transaction_revision' AND pronamespace = 'public'::regnamespace`
      );
      expect(revFnProc.rows[0]?.prosrc).toContain("pg_advisory_xact_lock");

      await db.query(`SELECT set_config('request.jwt.claim.role', 'service_role', false)`);
      const u1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const accRes = await db.query<{ id: string }>(
        `INSERT INTO public.accounts (user_id, name, type, balance) VALUES ($1, 'LedgerBank', 'Bank', 5000.00) RETURNING id`,
        [u1]
      );
      const expRes = await db.query<{ id: string }>(
        `INSERT INTO public.expenses (user_id, account_id, title, amount, category, expense_date)
         VALUES ($1, $2::uuid, 'Cloud Host', 500.00, 'Utilities', '2026-12-18') RETURNING id`,
        [u1, accRes.rows[0].id]
      );
      const expId = expRes.rows[0].id;
      await db.query(`UPDATE public.expenses SET amount = 650.00 WHERE id = $1::uuid`, [expId]);
      await db.query(`UPDATE public.expenses SET category = 'Software' WHERE id = $1::uuid`, [expId]);
      await db.query(`DELETE FROM public.expenses WHERE id = $1::uuid`, [expId]);

      const revs = await db.query<{
        revision_number: number;
        event_type: string;
        previous_amount: string | null;
        new_amount: string | null;
        delta_amount: string | null;
      }>(
        `SELECT revision_number, event_type, previous_amount::text, new_amount::text, delta_amount::text
         FROM public.transaction_revisions
         WHERE entity_type = 'expense' AND entity_id = $1::uuid
         ORDER BY revision_number ASC`,
        [expId]
      );
      expect(revs.rows.map((r) => ({ rev: r.revision_number, ev: r.event_type, delta: r.delta_amount }))).toEqual([
        { rev: 1, ev: "ORIGINAL_RECORDED", delta: "500.00" },
        { rev: 2, ev: "USER_ADJUSTMENT", delta: "150.00" },
        { rev: 3, ev: "RECLASSIFICATION", delta: "0.00" },
        { rev: 4, ev: "DELETION_REVERSAL", delta: "-650.00" },
      ]);

      // Revision history cannot be mutated or deleted even by service_role
      await expect(
        db.query(`DELETE FROM public.transaction_revisions WHERE entity_id = $1::uuid`, [expId])
      ).rejects.toThrow(/append-only and cannot be modified or deleted/i);

      // Canonical source fields (amount, original_narration) are immutable, while category enrichment succeeds
      const canRes = await db.query<{ id: string }>(
        `INSERT INTO public.canonical_transactions
         (user_id, account_id, transaction_date, amount, direction, original_narration, normalized_narration, dedup_hash)
         VALUES ($1, $2::uuid, '2026-12-18', 1200.00, 'DEBIT', 'UPI/ORIGINAL', 'UPI/ORIGINAL', 'hash-immut-1')
         RETURNING id`,
        [u1, accRes.rows[0].id]
      );
      const canId = canRes.rows[0].id;
      await expect(
        db.query(`UPDATE public.canonical_transactions SET amount = 999.00 WHERE id = $1::uuid`, [canId])
      ).rejects.toThrow(/immutable source fields/i);
      await db.query(`UPDATE public.canonical_transactions SET category = 'Dining', user_overridden = true WHERE id = $1::uuid`, [canId]);

      // Zero RPC / function overloads in public schema (eliminates weaker overload shadow paths)
      const overloadRows = await db.query<{ proname: string; overload_count: number }>(
        `SELECT p.proname, count(*)::int AS overload_count
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public'
         GROUP BY p.proname
         HAVING count(*) > 1`
      );
      expect(overloadRows.rows).toEqual([]);

      // Destructive RPC strict scrutiny: fn_wipe_user_data under authenticated caller vs cross-tenant & anon
      const u2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
      const cashA = await db.query<{ id: string }>(
        `INSERT INTO public.accounts (user_id, name, type, last_four, balance)
         VALUES ($1, 'Cash in Hand', 'Liquid Cash', 'CASH', 2500.00) RETURNING id`,
        [u1]
      );
      const exp2 = await db.query<{ id: string }>(
        `INSERT INTO public.expenses (user_id, account_id, title, amount, category, expense_date)
         VALUES ($1, $2::uuid, 'Audit Wipe Expense', 300.00, 'Utilities', '2026-12-18') RETURNING id`,
        [u1, cashA.rows[0].id]
      );
      // Cross-tenant authenticated user u2 cannot wipe u1
      await db.query(`SELECT set_config('request.jwt.claim.role', 'authenticated', false)`);
      await db.query(`SELECT set_config('request.jwt.claim.sub', $1, false)`, [u2]);
      await expect(db.query(`SELECT public.fn_wipe_user_data($1)`, [u1])).rejects.toThrow(/Unauthorized master wipe request/i);

      // Authenticated owner u1 self-wipes cleanly and preserves DELETION_REVERSAL audit trail in transaction_revisions
      await db.query(`SELECT set_config('request.jwt.claim.sub', $1, false)`, [u1]);
      const wipeRes = await db.query<{ res: { success: boolean } }>(`SELECT public.fn_wipe_user_data($1) AS res`, [u1]);
      expect(wipeRes.rows[0].res.success).toBe(true);

      const postExp2 = await db.query(`SELECT id FROM public.expenses WHERE id = $1::uuid`, [exp2.rows[0].id]);
      expect(postExp2.rows).toHaveLength(0);
      const revDelRows = await db.query<{ event_type: string }>(
        `SELECT event_type FROM public.transaction_revisions WHERE entity_type = 'expense' AND entity_id = $1::uuid ORDER BY revision_number ASC`,
        [exp2.rows[0].id]
      );
      expect(revDelRows.rows.map((r) => r.event_type)).toEqual(["ORIGINAL_RECORDED", "DELETION_REVERSAL"]);
    } finally {
      await db.close();
    }
  }, 60000);
});
