/**
 * Non-destructive Live Staging Supabase Two-User & Anon RLS / RPC Isolation Verifier.
 *
 * Requires dedicated staging environment variables (never run against production):
 *   STAGING_SUPABASE_URL
 *   STAGING_SUPABASE_ANON_KEY
 *   STAGING_USER_A_EMAIL / STAGING_USER_A_PASSWORD
 *   STAGING_USER_B_EMAIL / STAGING_USER_B_PASSWORD
 *
 * Usage:
 *   npx tsx --env-file=.env.local scripts/verifyStagingIsolation.ts
 */

import { createClient } from "@supabase/supabase-js";
import {
  PRODUCTION_APP_HOSTS,
  PRODUCTION_SUPABASE_PROJECT_REF,
  STAGING_SUPABASE_PROJECT_REF,
  extractSupabaseProjectRef,
  inspectSupabaseKeyClaims,
} from "../src/utils/envIsolation";

const BLOCKED_PRODUCTION_HOSTS = ["arthax.vercel.app"];

async function main() {
  const url = (process.env.STAGING_SUPABASE_URL || "").trim();
  const anonKey = (process.env.STAGING_SUPABASE_ANON_KEY || "").trim();
  const emailA = (process.env.STAGING_USER_A_EMAIL || "").trim();
  const passA = process.env.STAGING_USER_A_PASSWORD || "";
  const emailB = (process.env.STAGING_USER_B_EMAIL || "").trim();
  const passB = process.env.STAGING_USER_B_PASSWORD || "";

  if (!url || !anonKey || !emailA || !passA || !emailB || !passB) {
    console.error(
      "[StagingIsolation] Skipped/Unverified: set STAGING_SUPABASE_URL, STAGING_SUPABASE_ANON_KEY, STAGING_USER_A_EMAIL/PASSWORD, and STAGING_USER_B_EMAIL/PASSWORD."
    );
    process.exit(2);
  }

  let parsedHost = "";
  try {
    const parsed = new URL(url);
    parsedHost = parsed.hostname.toLowerCase();
    if (parsed.protocol !== "https:") {
      throw new Error("STAGING_SUPABASE_URL must use HTTPS.");
    }
  } catch (err) {
    console.error("[StagingIsolation] Invalid STAGING_SUPABASE_URL:", err);
    process.exit(2);
  }

  if (
    BLOCKED_PRODUCTION_HOSTS.some((h) => parsedHost.includes(h)) ||
    PRODUCTION_APP_HOSTS.has(parsedHost) ||
    extractSupabaseProjectRef(url) === PRODUCTION_SUPABASE_PROJECT_REF
  ) {
    console.error("[StagingIsolation] Refusing to run against production host:", parsedHost);
    process.exit(2);
  }

  const stagingRef = extractSupabaseProjectRef(url);
  if (stagingRef !== STAGING_SUPABASE_PROJECT_REF) {
    console.error(
      `[StagingIsolation] STAGING_SUPABASE_URL ref "${stagingRef || parsedHost}" does not match expected staging project "${STAGING_SUPABASE_PROJECT_REF}".`
    );
    process.exit(2);
  }

  const keyClaims = inspectSupabaseKeyClaims(anonKey);
  if (keyClaims.kind === "sb_secret" || keyClaims.role === "service_role") {
    console.error("[StagingIsolation] STAGING_SUPABASE_ANON_KEY must not be a service_role key.");
    process.exit(2);
  }
  if (keyClaims.ref && keyClaims.ref !== STAGING_SUPABASE_PROJECT_REF) {
    console.error("[StagingIsolation] STAGING_SUPABASE_ANON_KEY JWT ref does not match staging project.");
    process.exit(2);
  }

  if (process.env.NEXT_PUBLIC_SUPABASE_URL && process.env.NEXT_PUBLIC_SUPABASE_URL.trim() === url) {
    if (process.env.CONFIRM_DISTINCT_STAGING_PROJECT !== "YES") {
      console.error(
        "[StagingIsolation] STAGING_SUPABASE_URL matches NEXT_PUBLIC_SUPABASE_URL. Set CONFIRM_DISTINCT_STAGING_PROJECT=YES only if this is an isolated staging project."
      );
      process.exit(2);
    }
  }

  const anonClient = createClient(url, anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const clientA = createClient(url, anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const clientB = createClient(url, anonKey, { auth: { persistSession: false, autoRefreshToken: false } });

  const signA = await clientA.auth.signInWithPassword({ email: emailA, password: passA });
  if (signA.error || !signA.data.user) {
    console.error("[StagingIsolation] Failed User A sign-in:", signA.error?.message || "no user");
    process.exit(1);
  }
  const signB = await clientB.auth.signInWithPassword({ email: emailB, password: passB });
  if (signB.error || !signB.data.user) {
    console.error("[StagingIsolation] Failed User B sign-in:", signB.error?.message || "no user");
    process.exit(1);
  }

  const userAId = signA.data.user.id;
  const userBId = signB.data.user.id;
  if (userAId === userBId) {
    console.error("[StagingIsolation] User A and User B must be distinct accounts.");
    process.exit(1);
  }

  const tablesToCheck: Array<{ name: string; ownerCol: string }> = [
    { name: "accounts", ownerCol: "user_id" },
    { name: "expenses", ownerCol: "user_id" },
    { name: "income", ownerCol: "user_id" },
    { name: "budgets", ownerCol: "user_id" },
    { name: "transfers", ownerCol: "user_id" },
    { name: "bullion_holdings", ownerCol: "user_id" },
    { name: "bullion_transactions", ownerCol: "user_id" },
    { name: "stock_holdings", ownerCol: "user_id" },
    { name: "mutual_fund_holdings", ownerCol: "user_id" },
    { name: "user_settings", ownerCol: "id" },
  ];

  let failed = false;

  // 1. Verify anonymous role cannot read any user-owned table
  for (const { name } of tablesToCheck) {
    const anonRead = await anonClient.from(name).select("*").limit(5);
    if (!anonRead.error && (anonRead.data || []).length > 0) {
      console.error(`[StagingIsolation] FAIL: anon role read ${anonRead.data!.length} rows from ${name}!`);
      failed = true;
    }
  }

  // 2. Verify anonymous role cannot execute legacy balance-changing RPCs
  for (const fnName of ["increment_account_balance", "decrement_account_balance"]) {
    const anonRpc = await anonClient.rpc(fnName, {
      p_account_id: "00000000-0000-0000-0000-000000000001",
      p_user_id: userAId,
      p_amount: 1,
    });
    if (!anonRpc.error) {
      console.error(`[StagingIsolation] FAIL: anon role executed ${fnName} without error!`);
      failed = true;
    }
  }

  // 3. Verify two-user horizontal isolation across all checked tables
  for (const { name, ownerCol } of tablesToCheck) {
    const aReadsB = await clientA.from(name).select("*").eq(ownerCol, userBId).limit(5);
    if (aReadsB.error) {
      console.error(`[StagingIsolation] FAIL: ${name} read probe for User A errored: ${aReadsB.error.message}`);
      failed = true;
    } else if ((aReadsB.data || []).length > 0) {
      console.error(`[StagingIsolation] FAIL: User A read ${aReadsB.data!.length} rows from ${name} belonging to User B!`);
      failed = true;
    }

    const bReadsA = await clientB.from(name).select("*").eq(ownerCol, userAId).limit(5);
    if (bReadsA.error) {
      console.error(`[StagingIsolation] FAIL: ${name} reverse probe for User B errored: ${bReadsA.error.message}`);
      failed = true;
    } else if ((bReadsA.data || []).length > 0) {
      console.error(`[StagingIsolation] FAIL: User B read ${bReadsA.data!.length} rows from ${name} belonging to User A!`);
      failed = true;
    }
  }

  const optionalTablesToCheck: Array<{ name: string; ownerCol: string }> = [
    { name: "real_estate_properties", ownerCol: "user_id" },
    { name: "insurance_policies", ownerCol: "user_id" },
    { name: "retirement_accounts", ownerCol: "user_id" },
    { name: "reconciliation_issues", ownerCol: "user_id" },
    { name: "investment_journal_entries", ownerCol: "user_id" },
    { name: "financial_life_events", ownerCol: "user_id" },
    { name: "financial_document_vault", ownerCol: "user_id" },
    { name: "loans", ownerCol: "user_id" },
    { name: "fixed_deposits", ownerCol: "user_id" },
    { name: "vehicles", ownerCol: "user_id" },
    { name: "in_app_notifications", ownerCol: "user_id" },
    { name: "notification_preferences", ownerCol: "user_id" },
    { name: "ai_copilot_threads", ownerCol: "user_id" },
    { name: "ai_copilot_messages", ownerCol: "user_id" },
    { name: "transaction_revisions", ownerCol: "user_id" },
    { name: "family_members", ownerCol: "user_id" },
    { name: "family_goals", ownerCol: "user_id" },
    { name: "family_responsibilities", ownerCol: "user_id" },
    { name: "family_emergency_vault", ownerCol: "user_id" },
    { name: "fno_positions", ownerCol: "user_id" },
    { name: "fno_trades", ownerCol: "user_id" },
    { name: "fno_executions", ownerCol: "user_id" },
    { name: "stock_transactions", ownerCol: "user_id" },
    { name: "mutual_fund_transactions", ownerCol: "user_id" },
    { name: "bond_holdings", ownerCol: "user_id" },
    { name: "bond_transactions", ownerCol: "user_id" },
    { name: "crypto_holdings", ownerCol: "user_id" },
    { name: "crypto_trades", ownerCol: "user_id" },
    { name: "bank_statements", ownerCol: "user_id" },
    { name: "statement_attachment_jobs", ownerCol: "user_id" },
    { name: "canonical_transactions", ownerCol: "user_id" },
    { name: "workspace_wipe_operations", ownerCol: "user_id" },
    { name: "investment_statements", ownerCol: "user_id" },
    { name: "net_worth_snapshots", ownerCol: "user_id" },
    { name: "recurring_rules", ownerCol: "user_id" },
    { name: "recurring_rule_executions", ownerCol: "user_id" },
    { name: "user_classification_rules", ownerCol: "user_id" },
    { name: "automation_jobs", ownerCol: "user_id" },
    { name: "statement_password_hints", ownerCol: "user_id" },
    { name: "gmail_integrations", ownerCol: "user_id" },
    { name: "zerodha_integrations", ownerCol: "user_id" },
    { name: "binance_integrations", ownerCol: "user_id" },
    { name: "financial_audit_logs", ownerCol: "user_id" },
    { name: "calculation_audit_logs", ownerCol: "user_id" },
    { name: "idempotency_keys", ownerCol: "user_id" },
    { name: "job_outbox", ownerCol: "user_id" },
    { name: "oauth_state_nonces", ownerCol: "user_id" },
  ];

  const requireAllMigrations = process.argv.includes("--require-all-migrations");
  const pendingMigrationTables: string[] = [];
  let verifiedOptionalCount = 0;

  for (const { name, ownerCol } of optionalTablesToCheck) {
    const anonProbe = await anonClient.from(name).select("*").limit(5);
    const errMsg = String(anonProbe.error?.message || "").toLowerCase();
    if (errMsg.includes("does not exist") || errMsg.includes("could not find the table")) {
      pendingMigrationTables.push(name);
      continue;
    }
    verifiedOptionalCount += 1;
    if (!anonProbe.error && (anonProbe.data || []).length > 0) {
      console.error(`[StagingIsolation] FAIL: anon role read ${anonProbe.data!.length} rows from ${name}!`);
      failed = true;
    }
    const aReadsB = await clientA.from(name).select("*").eq(ownerCol, userBId).limit(5);
    if (aReadsB.error) {
      console.error(`[StagingIsolation] FAIL: User A probe error on ${name}: ${aReadsB.error.message}`);
      failed = true;
    } else if ((aReadsB.data || []).length > 0) {
      console.error(`[StagingIsolation] FAIL: User A read rows from ${name} belonging to User B!`);
      failed = true;
    }
    const bReadsA = await clientB.from(name).select("*").eq(ownerCol, userAId).limit(5);
    if (bReadsA.error) {
      console.error(`[StagingIsolation] FAIL: User B probe error on ${name}: ${bReadsA.error.message}`);
      failed = true;
    } else if ((bReadsA.data || []).length > 0) {
      console.error(`[StagingIsolation] FAIL: User B read rows from ${name} belonging to User A!`);
      failed = true;
    }
  }

  if (pendingMigrationTables.length > 0) {
    const msg = `[StagingIsolation] ${pendingMigrationTables.length} migration table(s) not yet present on staging: ${pendingMigrationTables.join(", ")}`;
    if (requireAllMigrations) {
      console.error(`FAIL ${msg}`);
      failed = true;
    } else {
      console.warn(`WARN ${msg}`);
    }
  }

  // 4. Verify User A cannot invoke mutating SECURITY DEFINER RPC targeting User B
  const crossRpc = await clientA.rpc("fn_record_expense_atomic", {
    p_user_id: userBId,
    p_title: "Cross-tenant probe",
    p_amount: 1,
    p_category: "Other & Contingency",
    p_account_id: null,
    p_expense_date: "2026-12-18",
  });
  if (!crossRpc.error) {
    console.error("[StagingIsolation] FAIL: User A executed fn_record_expense_atomic for User B!");
    failed = true;
  }

  await clientA.auth.signOut();
  await clientB.auth.signOut();

  if (failed) {
    process.exit(1);
  }

  console.log(
    `[StagingIsolation] PASS: Verified anon isolation, RPC authorization, and 0 cross-user rows visible across ${tablesToCheck.length} core + ${verifiedOptionalCount} optional tables using real staging JWTs.`
  );
}

void main();
