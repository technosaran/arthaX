/**
 * ArthaX Fresh-Start Readiness & Staging Wipe Drill Script
 *
 * - Pure helpers (`extractPublicTablesFromMigrations`, `auditWipeTableCoverage`) verify
 *   that `VERIFICATION_TABLES` and `fn_wipe_user_data` cover every user-owned table.
 * - Read-only audit mode (`--target staging|production`) inspects table counts, auth users,
 *   and `financial-vault` storage objects without mutating any data.
 * - Staging wipe drill (`--target staging --execute-staging-wipe --user-id <uuid>`)
 *   explicitly refuses Production (`fvpfzbuoizzjwgekuhot`) and tests full wipe + storage
 *   purge + revision erasure on Staging (`vpqsjvnfiilxxqpnfbqb`).
 */

import fs from "node:fs";
import path from "node:path";
import { createClient } from "@supabase/supabase-js";
import {
  PRODUCTION_SUPABASE_PROJECT_REF,
  STAGING_SUPABASE_PROJECT_REF,
  extractSupabaseProjectRef,
} from "../src/utils/envIsolation";

export const WIPE_EXEMPT_PUBLIC_TABLES = new Set<string>([
  "accounts", // Handled explicitly in fn_wipe_user_data (deletes non-cash accounts & resets Cash in Hand to 0.00)
  "user_settings", // Handled explicitly in fn_wipe_user_data (resets telegram & JSONB rule overrides)
  "transaction_revisions", // Append-only during workspace wipes; purged by fn_purge_user_revisions_for_account_deletion
  "workspace_wipe_operations", // Durable wipe audit/operation history preserved during wipes; purged on account deletion
  "ledger_accounts", // Referenced by immutable ledger_postings; purged on account deletion by fn_purge_user_revisions_for_account_deletion
  "ledger_journals", // Append-only double-entry journal audit history; purged on account deletion by fn_purge_user_revisions_for_account_deletion
  "ledger_postings", // Append-only double-entry postings audit history; purged on account deletion by fn_purge_user_revisions_for_account_deletion
  "reconciliation_issue_events", // Append-only reconciliation audit history; purged on account deletion by fn_purge_user_revisions_for_account_deletion
  "security_events", // Append-only security audit trail; purged on account deletion by fn_purge_user_revisions_for_account_deletion
  "cron_execution_locks", // System-wide distributed cron lock table (no user_id)
]);

export function extractPublicTablesFromMigrations(migrationsDir: string): string[] {
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const tables = new Set<string>();
  const re = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?([a-z_][a-z0-9_]*)\s*\(/gi;

  for (const file of files) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
    let match: RegExpExecArray | null;
    while ((match = re.exec(sql)) !== null) {
      const name = match[1].toLowerCase();
      if (name !== "users") {
        tables.add(name);
      }
    }
  }
  return Array.from(tables).sort();
}

export function findLatestFnWipeMigrationSql(migrationsDir: string): string {
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .reverse();
  for (const file of files) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
    if (sql.includes("CREATE OR REPLACE FUNCTION public.fn_wipe_user_data")) {
      return sql;
    }
  }
  throw new Error("No migration defining fn_wipe_user_data found.");
}

export function extractFnWipeUserTables(migrationSql: string): string[] {
  const fnIdx = migrationSql.lastIndexOf("CREATE OR REPLACE FUNCTION public.fn_wipe_user_data");
  if (fnIdx === -1) return [];
  const slice = migrationSql.slice(fnIdx);
  const arrMatch = slice.match(/v_user_tables\s+text\[\]\s*:=\s*ARRAY\s*\[([\s\S]*?)\];/i);
  const tables = new Set<string>();
  if (arrMatch) {
    const itemRe = /'([a-z0-9_]+)'/gi;
    let m: RegExpExecArray | null;
    while ((m = itemRe.exec(arrMatch[1])) !== null) {
      tables.add(m[1].toLowerCase());
    }
  }
  if (slice.includes("DELETE FROM public.statement_attachment_jobs")) {
    tables.add("statement_attachment_jobs");
  }
  return Array.from(tables).sort();
}

export function auditWipeTableCoverage(params: {
  allMigrationTables: string[];
  verificationTables: readonly string[];
  sqlWipeTables: string[];
}) {
  const verSet = new Set(params.verificationTables.map((t) => t.toLowerCase()));
  const sqlSet = new Set(params.sqlWipeTables.map((t) => t.toLowerCase()));

  const missingFromVerification = params.allMigrationTables.filter(
    (t) => !WIPE_EXEMPT_PUBLIC_TABLES.has(t) && !verSet.has(t)
  );
  const missingFromSqlWipe = params.allMigrationTables.filter(
    (t) => !WIPE_EXEMPT_PUBLIC_TABLES.has(t) && !sqlSet.has(t)
  );
  const extraInVerification = Array.from(verSet).filter(
    (t) => !params.allMigrationTables.includes(t)
  );

  return {
    totalMigrationTables: params.allMigrationTables.length,
    missingFromVerification,
    missingFromSqlWipe,
    extraInVerification,
    isComplete:
      missingFromVerification.length === 0 &&
      missingFromSqlWipe.length === 0 &&
      extraInVerification.length === 0,
  };
}

function parseCliArg(flag: string): string | null {
  const idx = process.argv.indexOf(flag);
  if (idx === -1) return null;
  return process.argv[idx + 1] || null;
}

async function main() {
  const target = (parseCliArg("--target") || "staging").toLowerCase();
  const executeStagingWipe = process.argv.includes("--execute-staging-wipe");
  const fullAccountErasure = process.argv.includes("--full-account-erasure");
  const targetUserId = parseCliArg("--user-id");

  const repoRoot = process.cwd();
  const migrationsDir = path.join(repoRoot, "supabase", "migrations");
  const wipeRouteSrc = fs.readFileSync(
    path.join(repoRoot, "src", "app", "api", "v1", "workspace", "wipe", "route.ts"),
    "utf8"
  );
  const verMatch = wipeRouteSrc.match(/export const VERIFICATION_TABLES = \[([\s\S]*?)\] as const;/);
  const verificationTables: string[] = [];
  if (verMatch) {
    const itemRe = /"([a-z0-9_]+)"/g;
    let m: RegExpExecArray | null;
    while ((m = itemRe.exec(verMatch[1])) !== null) {
      verificationTables.push(m[1]);
    }
  }
  const latestWipeMig = findLatestFnWipeMigrationSql(migrationsDir);
  const coverage = auditWipeTableCoverage({
    allMigrationTables: extractPublicTablesFromMigrations(migrationsDir),
    verificationTables,
    sqlWipeTables: extractFnWipeUserTables(latestWipeMig),
  });

  if (!coverage.isComplete) {
    console.error("Wipe table coverage audit failed:", JSON.stringify(coverage, null, 2));
    process.exit(1);
  }

  const supabaseUrl =
    target === "production"
      ? process.env.PROD_SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || ""
      : process.env.STAGING_SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || "";
  const serviceKey =
    target === "production"
      ? process.env.PROD_SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || ""
      : process.env.STAGING_SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || "";

  if (!supabaseUrl || !serviceKey) {
    console.log(
      JSON.stringify(
        {
          mode: "static_coverage_only",
          target,
          coverage,
          note: "Provide Supabase URL & service role key env vars to inspect live row counts and storage.",
        },
        null,
        2
      )
    );
    return;
  }

  const ref = extractSupabaseProjectRef(supabaseUrl);
  if (executeStagingWipe) {
    if (target !== "staging" || ref === PRODUCTION_SUPABASE_PROJECT_REF) {
      throw new Error(
        `Safety refusal: --execute-staging-wipe is strictly forbidden against production (${ref}).`
      );
    }
    if (ref && ref !== STAGING_SUPABASE_PROJECT_REF) {
      throw new Error(`Unexpected staging project ref '${ref}'; expected '${STAGING_SUPABASE_PROJECT_REF}'.`);
    }
    if (!targetUserId) {
      throw new Error("--execute-staging-wipe requires --user-id <uuid>.");
    }
  }

  const admin = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const nonEmptyTables: Array<{ table: string; count: number }> = [];
  for (const tbl of [...verificationTables, "accounts", "user_settings", "transaction_revisions"]) {
    const res = await admin.from(tbl).select("*", { count: "exact", head: true });
    if (!res.error && (res.count ?? 0) > 0) {
      nonEmptyTables.push({ table: tbl, count: res.count ?? 0 });
    }
  }

  const usersRes = await admin.auth.admin.listUsers({ page: 1, perPage: 50 });
  const userCount = usersRes.data?.users?.length ?? 0;

  if (executeStagingWipe && targetUserId) {
    const { data: wipeRes, error: wipeErr } = await admin.rpc("fn_wipe_user_data", {
      p_user_id: targetUserId,
    });
    if (wipeErr) throw wipeErr;

    let revisionsPurged = 0;
    if (fullAccountErasure) {
      const { data: revRes, error: revErr } = await admin.rpc(
        "fn_purge_user_revisions_for_account_deletion",
        { p_user_id: targetUserId }
      );
      if (revErr) throw revErr;
      revisionsPurged = Number(revRes ?? 0);
    }

    const { data: storageObjs } = await admin.storage.from("financial-vault").list(targetUserId, { limit: 100 });
    console.log(
      JSON.stringify(
        {
          mode: "staging_wipe_drill",
          projectRef: ref,
          targetUserId,
          wipeRes,
          revisionsPurged,
          remainingStorageObjectsInRoot: storageObjs?.length ?? 0,
        },
        null,
        2
      )
    );
    return;
  }

  console.log(
    JSON.stringify(
      {
        mode: "read_only_audit",
        target,
        projectRef: ref,
        authUsersSampled: userCount,
        nonEmptyTables,
        coverage,
      },
      null,
      2
    )
  );
}

const isCli =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  process.argv[1]?.replace(/\\/g, "/").endsWith("scripts/verifyFreshStartReadiness.ts");

if (isCli) {
  main().catch((err) => {
    console.error("[FreshStartReadiness] Failed:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
