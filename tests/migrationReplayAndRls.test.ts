import { describe, it, expect } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import fs from "node:fs";
import path from "node:path";

async function createFreshSupabaseStubDb(): Promise<PGlite> {
  const db = new PGlite();

  await db.exec(`
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF;
    END $$;

    GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
        CREATE PUBLICATION supabase_realtime;
      END IF;
    END $$;

    CREATE SCHEMA IF NOT EXISTS auth;
    GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;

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

describe("20261229 Migration Replay, Double-Entry Constraints, Immutability & RLS (PGlite)", () => {
  const migrationsDir = path.join(process.cwd(), "supabase/migrations");
  const migrationFiles = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();

  const userA = "11111111-1111-4111-8111-111111111111";
  const userB = "22222222-2222-4222-8222-222222222222";

  it("replays all migrations including 20261229000001 and 20261229000002, enforces balanced ledger postings, immutability, and strict RLS", async () => {
    expect(migrationFiles).toContain("20261229000001_harden_telegram_linking_and_atomic_rpcs.sql");
    expect(migrationFiles).toContain("20261229000002_double_entry_ledger_security_and_recon_audit.sql");

    const db = await createFreshSupabaseStubDb();
    try {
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

      // -----------------------------------------------------------------------
      // 1. Double-entry balanced constraint + fn_post_ledger_journal
      // -----------------------------------------------------------------------
      await db.query(`SELECT set_config('request.jwt.claim.role', 'service_role', false)`);
      await db.query(`SELECT set_config('request.jwt.claim.sub', '', false)`);

      const cashA = await db.query<{ id: string }>(
        `INSERT INTO public.ledger_accounts (user_id, account_code, name, account_type, normal_balance, currency, is_system)
         VALUES ($1, '1000_CASH', 'Cash', 'ASSET', 'DEBIT', 'INR', true) RETURNING id`,
        [userA]
      );
      const expA = await db.query<{ id: string }>(
        `INSERT INTO public.ledger_accounts (user_id, account_code, name, account_type, normal_balance, currency, is_system)
         VALUES ($1, '5000_EXPENSE', 'Expense', 'EXPENSE', 'DEBIT', 'INR', true) RETURNING id`,
        [userA]
      );
      const cashAId = cashA.rows[0].id;
      const expAId = expA.rows[0].id;

      // 1a. Deferred constraint trigger rejects unbalanced postings on COMMIT
      await db.exec("BEGIN");
      const unbalJ = await db.query<{ id: string }>(
        `INSERT INTO public.ledger_journals (user_id, entry_date, description, entry_type, currency)
         VALUES ($1, '2026-12-29', 'Unbalanced test', 'ORIGINAL', 'INR') RETURNING id`,
        [userA]
      );
      await db.query(
        `INSERT INTO public.ledger_postings (journal_id, ledger_account_id, user_id, direction, amount_paise, currency)
         VALUES ($1::uuid, $2::uuid, $3, 'DEBIT', 10000, 'INR'),
                ($1::uuid, $4::uuid, $3, 'CREDIT', 9000, 'INR')`,
        [unbalJ.rows[0].id, expAId, userA, cashAId]
      );
      await expect(db.exec("COMMIT")).rejects.toThrow(/unbalanced/i);
      await db.exec("ROLLBACK").catch(() => {});

      // 1b. fn_post_ledger_journal rejects unbalanced payloads
      await expect(
        db.query(
          `SELECT public.fn_post_ledger_journal(
            $1, '2026-12-29'::date, 'Bad RPC journal', 'ORIGINAL', NULL, NULL, NULL, 'idem-bad-1', 'INR', '{}'::jsonb,
            $2::jsonb
          )`,
          [
            userA,
            JSON.stringify([
              { ledger_account_id: expAId, direction: "DEBIT", amount_paise: 5000 },
              { ledger_account_id: cashAId, direction: "CREDIT", amount_paise: 4000 },
            ]),
          ]
        )
      ).rejects.toThrow(/Unbalanced ledger postings/i);

      // 1c. Balanced journal via fn_post_ledger_journal succeeds and is idempotent
      const balancedRes = await db.query<{ id: string }>(
        `SELECT public.fn_post_ledger_journal(
          $1, '2026-12-29'::date, 'Coffee Expense', 'ORIGINAL', 'expenses', gen_random_uuid(), NULL, 'idem-ok-1', 'INR', '{}'::jsonb,
          $2::jsonb
        ) AS id`,
        [
          userA,
          JSON.stringify([
            { ledger_account_id: expAId, direction: "DEBIT", amount_paise: 25000, memo: "Expense debit" },
            { ledger_account_id: cashAId, direction: "CREDIT", amount_paise: 25000, memo: "Cash credit" },
          ]),
        ]
      );
      const journalIdA = balancedRes.rows[0].id;
      expect(journalIdA).toBeTruthy();

      const idemReplayRes = await db.query<{ id: string }>(
        `SELECT public.fn_post_ledger_journal(
          $1, '2026-12-29'::date, 'Coffee Expense', 'ORIGINAL', 'expenses', NULL, NULL, 'idem-ok-1', 'INR', '{}'::jsonb,
          $2::jsonb
        ) AS id`,
        [
          userA,
          JSON.stringify([
            { ledger_account_id: expAId, direction: "DEBIT", amount_paise: 25000 },
            { ledger_account_id: cashAId, direction: "CREDIT", amount_paise: 25000 },
          ]),
        ]
      );
      expect(idemReplayRes.rows[0].id).toBe(journalIdA);

      // -----------------------------------------------------------------------
      // 2. Seed security_events and reconciliation_issue_events for User A
      // -----------------------------------------------------------------------
      const secEventRes = await db.query<{ id: string }>(
        `SELECT public.fn_record_security_event($1, 'STEP_UP_VERIFIED', 'INFO', '127.0.0.1', 'vitest', '{"method":"password"}'::jsonb) AS id`,
        [userA]
      );
      const secEventIdA = secEventRes.rows[0].id;

      const reconIssueId = "33333333-3333-4333-8333-333333333333";
      const reconEventRes = await db.query<{ id: string }>(
        `INSERT INTO public.reconciliation_issue_events (user_id, issue_id, event_type, previous_status, new_status, actor_role, note)
         VALUES ($1, $2::uuid, 'DETECTED', NULL, 'OPEN', 'system', 'Seeded check') RETURNING id`,
        [userA, reconIssueId]
      );
      const reconEventIdA = reconEventRes.rows[0].id;

      // -----------------------------------------------------------------------
      // 3. Immutability triggers block UPDATE and DELETE on all 4 audit tables
      // -----------------------------------------------------------------------
      await expect(
        db.query(`UPDATE public.ledger_journals SET description = 'Tampered' WHERE id = $1::uuid`, [journalIdA])
      ).rejects.toThrow(/append-only and cannot be modified or deleted/i);
      await expect(
        db.query(`DELETE FROM public.ledger_journals WHERE id = $1::uuid`, [journalIdA])
      ).rejects.toThrow(/append-only and cannot be modified or deleted/i);

      await expect(
        db.query(`UPDATE public.ledger_postings SET amount_paise = 1 WHERE journal_id = $1::uuid`, [journalIdA])
      ).rejects.toThrow(/append-only and cannot be modified or deleted/i);
      await expect(
        db.query(`DELETE FROM public.ledger_postings WHERE journal_id = $1::uuid`, [journalIdA])
      ).rejects.toThrow(/append-only and cannot be modified or deleted/i);

      await expect(
        db.query(`UPDATE public.security_events SET event_type = 'TAMPERED' WHERE id = $1::uuid`, [secEventIdA])
      ).rejects.toThrow(/append-only and cannot be modified or deleted/i);
      await expect(
        db.query(`DELETE FROM public.security_events WHERE id = $1::uuid`, [secEventIdA])
      ).rejects.toThrow(/append-only and cannot be modified or deleted/i);

      await expect(
        db.query(`UPDATE public.reconciliation_issue_events SET note = 'Tampered' WHERE id = $1::uuid`, [reconEventIdA])
      ).rejects.toThrow(/append-only and cannot be modified or deleted/i);
      await expect(
        db.query(`DELETE FROM public.reconciliation_issue_events WHERE id = $1::uuid`, [reconEventIdA])
      ).rejects.toThrow(/append-only and cannot be modified or deleted/i);

      // -----------------------------------------------------------------------
      // 4. RLS isolation under authenticated role: User A sees own rows; User B blocked
      // -----------------------------------------------------------------------
      // User A can read own rows across all 4 tables
      await db.exec("BEGIN");
      await db.exec(`SET LOCAL ROLE authenticated`);
      await db.query(`SELECT set_config('request.jwt.claim.role', 'authenticated', true)`);
      await db.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [userA]);

      const aJournals = await db.query(`SELECT id FROM public.ledger_journals`);
      const aPostings = await db.query(`SELECT id FROM public.ledger_postings`);
      const aSecEvents = await db.query(`SELECT id FROM public.security_events`);
      const aReconEvents = await db.query(`SELECT id FROM public.reconciliation_issue_events`);
      expect(aJournals.rows).toHaveLength(1);
      expect(aPostings.rows).toHaveLength(2);
      expect(aSecEvents.rows).toHaveLength(1);
      expect(aReconEvents.rows).toHaveLength(1);
      await db.exec("COMMIT");

      // User B sees 0 of User A's rows and cannot write to User A's tables or RPCs
      await db.exec("BEGIN");
      await db.exec(`SET LOCAL ROLE authenticated`);
      await db.query(`SELECT set_config('request.jwt.claim.role', 'authenticated', true)`);
      await db.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [userB]);

      expect((await db.query(`SELECT id FROM public.ledger_journals`)).rows).toHaveLength(0);
      expect((await db.query(`SELECT id FROM public.ledger_postings`)).rows).toHaveLength(0);
      expect((await db.query(`SELECT id FROM public.security_events`)).rows).toHaveLength(0);
      expect((await db.query(`SELECT id FROM public.reconciliation_issue_events`)).rows).toHaveLength(0);

      await db.exec("SAVEPOINT sp_sec_ins");
      await expect(
        db.query(`INSERT INTO public.security_events (user_id, event_type) VALUES ($1, 'FORGED')`, [userA])
      ).rejects.toThrow(/permission denied|row-level security/i);
      await db.exec("ROLLBACK TO SAVEPOINT sp_sec_ins");

      await db.exec("SAVEPOINT sp_journal_ins");
      await expect(
        db.query(
          `INSERT INTO public.ledger_journals (user_id, description) VALUES ($1, 'Forged')`,
          [userA]
        )
      ).rejects.toThrow(/permission denied|row-level security/i);
      await db.exec("ROLLBACK TO SAVEPOINT sp_journal_ins");

      await db.exec("SAVEPOINT sp_posting_ins");
      await expect(
        db.query(
          `INSERT INTO public.ledger_postings (journal_id, ledger_account_id, user_id, direction, amount_paise)
           VALUES ($1::uuid, $2::uuid, $3, 'DEBIT', 100)`,
          [journalIdA, expAId, userA]
        )
      ).rejects.toThrow(/permission denied|row-level security/i);
      await db.exec("ROLLBACK TO SAVEPOINT sp_posting_ins");

      await db.exec("SAVEPOINT sp_recon_ins");
      await expect(
        db.query(
          `INSERT INTO public.reconciliation_issue_events (user_id, issue_id, event_type)
           VALUES ($1, $2::uuid, 'APPROVED')`,
          [userA, reconIssueId]
        )
      ).rejects.toThrow(/permission denied|row-level security/i);
      await db.exec("ROLLBACK TO SAVEPOINT sp_recon_ins");

      await db.exec("SAVEPOINT sp_rpc_cross");
      await expect(
        db.query(
          `SELECT public.fn_post_ledger_journal(
            $1, '2026-12-29'::date, 'Cross tenant RPC', 'ORIGINAL', NULL, NULL, NULL, NULL, 'INR', '{}'::jsonb,
            $2::jsonb
          )`,
          [
            userA,
            JSON.stringify([
              { ledger_account_id: expAId, direction: "DEBIT", amount_paise: 100 },
              { ledger_account_id: cashAId, direction: "CREDIT", amount_paise: 100 },
            ]),
          ]
        )
      ).rejects.toThrow(/Unauthorized ledger posting/i);
      await db.exec("ROLLBACK TO SAVEPOINT sp_rpc_cross");

      await db.exec("COMMIT");
    } finally {
      await db.close();
    }
  }, 60000);
});
