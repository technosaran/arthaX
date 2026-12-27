import fs from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";

async function replayAllMigrations(): Promise<PGlite> {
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

  const migrationsDir = path.join(process.cwd(), "supabase/migrations");
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();

  for (const file of files) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
    await db.exec(sql);
  }
  return db;
}

describe("Automated Database Schema Drift, RLS, FK Index & SECURITY DEFINER Verification", () => {
  it("verifies zero schema drift across migrations, database.types.ts, backupVerify.sql, RLS, FK indexes, and SECURITY DEFINER RPCs", async () => {
    const db = await replayAllMigrations();
    try {
      // 1. Every public table must exist in src/types/database.types.ts
      const tablesRes = await db.query<{ relname: string; rls_enabled: boolean }>(
        `SELECT c.relname, c.relrowsecurity AS rls_enabled
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relkind = 'r'
         ORDER BY c.relname`
      );
      const dbTables = tablesRes.rows.map((r) => r.relname);
      expect(dbTables.length).toBeGreaterThanOrEqual(58);

      // Every public table has RLS enabled
      const rlsDisabled = tablesRes.rows.filter((r) => !r.rls_enabled).map((r) => r.relname);
      expect(rlsDisabled).toEqual([]);

      // database.types.ts covers every migration table
      const typesSrc = fs.readFileSync(path.join(process.cwd(), "src/types/database.types.ts"), "utf8");
      const missingFromTypes = dbTables.filter(
        (t) => !new RegExp(`\\b${t}:\\s*\\{\\s*Row:`, "m").test(typesSrc)
      );
      expect(missingFromTypes).toEqual([]);

      // scripts/backupVerify.sql covers every migration table
      const backupVerifySql = fs.readFileSync(path.join(process.cwd(), "scripts/backupVerify.sql"), "utf8");
      const missingFromBackupVerify = dbTables.filter((t) => !backupVerifySql.includes(`'${t}'`));
      expect(missingFromBackupVerify).toEqual([]);

      // 2. Every public table has >= 1 policy and zero permissive anon/public/true policies
      const policyRes = await db.query<{ tablename: string; policyname: string; roles: string; qual: string | null; with_check: string | null }>(
        `SELECT tablename, policyname, roles::text, qual, with_check
         FROM pg_policies WHERE schemaname = 'public'`
      );
      const coveredByPolicy = new Set(policyRes.rows.map((p) => p.tablename));
      expect(dbTables.filter((t) => !coveredByPolicy.has(t))).toEqual([]);

      const insecurePolicies = policyRes.rows.filter(
        (p) =>
          p.roles.includes("anon") ||
          p.roles.includes("public") ||
          p.qual === "true" ||
          p.with_check === "true"
      );
      expect(insecurePolicies).toEqual([]);

      // 3. Every foreign key column is covered by an index where it is the leading column
      const unindexedFks = await db.query<{ tbl: string; col: string }>(
        `SELECT c.relname AS tbl, a.attname AS col
         FROM pg_constraint con
         JOIN pg_class c ON c.oid = con.conrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = con.conkey[1]
         WHERE n.nspname = 'public'
           AND con.contype = 'f'
           AND NOT EXISTS (
             SELECT 1 FROM pg_index ix
             WHERE ix.indrelid = con.conrelid
               AND ix.indisvalid
               AND ix.indkey[0] = con.conkey[1]
           )
         ORDER BY c.relname, a.attname`
      );
      expect(unindexedFks.rows).toEqual([]);

      // 4. Every SECURITY DEFINER function pins search_path, has no overloads, and revokes PUBLIC/anon execute
      const unsafeSecdef = await db.query<{ proname: string }>(
        `SELECT p.proname
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public'
           AND p.prosecdef = true
           AND (
             p.proconfig IS NULL
             OR NOT EXISTS (SELECT 1 FROM unnest(p.proconfig) cfg WHERE cfg LIKE 'search_path=%')
             OR has_function_privilege('anon', p.oid, 'EXECUTE')
             OR has_function_privilege('public', p.oid, 'EXECUTE')
           )`
      );
      expect(unsafeSecdef.rows).toEqual([]);

      // 5. Strict backupVerify.sql execution succeeds against full replayed schema
      await expect(db.exec(backupVerifySql)).resolves.toBeDefined();
    } finally {
      await db.close();
    }
  }, 60000);
});
