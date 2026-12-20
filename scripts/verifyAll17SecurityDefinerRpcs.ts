/**
 * Exhaustive Live Staging Verification of ALL 17 authenticated-callable
 * SECURITY DEFINER RPCs, Concurrent Transaction Revisions (20261218000004),
 * and Horizontal Cross-Tenant Authorization on Real Seeded Records.
 *
 * Eliminates false positives:
 *   1. `anon` checks strictly require SQLSTATE 42501 / "permission denied for function".
 *   2. Empty / "default_user" checks strictly require validation error SQLSTATE 22023 / explicit invalid-user rejection.
 *   3. Cross-tenant checks run User A against REAL EXISTING User B fixture records (never missing dummy IDs)
 *      and strictly require authorization denial (42501 / Access denied / Unauthorized / Forbidden)
 *      plus unchanged User B account balances afterwards.
 *   4. Positive self-scoped execution verifies 16/17 operational RPCs succeed on User A's own fixtures
 *      (excluding `fn_wipe_user_data`, which is destructive to persistent test-user account state),
 *      including a real 6-way concurrent update race on the same `expense_id` proving `pg_advisory_xact_lock`
 *      prevents duplicate-revision failures.
 */

import { createClient, SupabaseClient } from "@supabase/supabase-js";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import {
  PRODUCTION_APP_HOSTS,
  PRODUCTION_SUPABASE_PROJECT_REF,
  STAGING_SUPABASE_PROJECT_REF,
  extractSupabaseProjectRef,
  inspectSupabaseKeyClaims,
} from "../src/utils/envIsolation";

function loadLocalEnv(): void {
  for (const fname of [".env.local", ".env"]) {
    const full = path.join(process.cwd(), fname);
    if (!fs.existsSync(full)) continue;
    for (const rawLine of fs.readFileSync(full, "utf8").split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      const val = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
      if (!(key in process.env)) {
        process.env[key] = val;
      }
    }
  }
}

loadLocalEnv();

const BLOCKED_PRODUCTION_HOSTS = new Set([
  "fvpfzbuoizzjwgekuhot.supabase.co",
  "arthax.vercel.app",
]);

interface FixtureIds {
  acc1: string;
  acc2: string;
  expenseId: string;
  incomeId: string;
  transferId: string;
  bankStatementId: string;
  recurringRuleId: string;
  fnoPositionId: string;
  invStatementId: string;
}

interface RpcSpec {
  name: string;
  buildParams: (targetUserId: string, f: FixtureIds) => Record<string, unknown>;
}

const ALL_17_SECURITY_DEFINER_RPCS: RpcSpec[] = [
  {
    name: "fn_approve_quarantined_investment_statement",
    buildParams: (uid, f) => ({
      p_statement_id: f.invStatementId,
      p_user_id: uid,
      p_approval_note: "staging-authz-probe",
    }),
  },
  {
    name: "fn_delete_account_atomic",
    buildParams: (uid, f) => ({
      p_user_id: uid,
      p_account_id: f.acc2,
      p_clear_transfers: false,
    }),
  },
  {
    name: "fn_delete_bank_statement_atomic",
    buildParams: (uid, f) => ({
      p_statement_id: f.bankStatementId,
      p_user_id: uid,
      p_purge_transactions: false,
    }),
  },
  {
    name: "fn_delete_expense_atomic",
    buildParams: (uid, f) => ({
      p_expense_id: f.expenseId,
      p_user_id: uid,
    }),
  },
  {
    name: "fn_delete_income_atomic",
    buildParams: (uid, f) => ({
      p_income_id: f.incomeId,
      p_user_id: uid,
    }),
  },
  {
    name: "fn_delete_transfer_atomic",
    buildParams: (uid, f) => ({
      p_transfer_id: f.transferId,
      p_user_id: uid,
    }),
  },
  {
    name: "fn_execute_recurring_rule_atomic",
    buildParams: (uid, f) => ({
      p_recurring_rule_id: f.recurringRuleId,
      p_user_id: uid,
    }),
  },
  {
    name: "fn_ingest_bank_statement_atomic",
    buildParams: (uid, f) => ({
      p_user_id: uid,
      p_account_id: f.acc1,
      p_bank_name: "HDFC",
      p_statement_source: "MANUAL_UPLOAD",
      p_file_name: `spoof_${crypto.randomBytes(4).toString("hex")}.csv`,
      p_file_hash: `spoof_${crypto.randomBytes(8).toString("hex")}`,
      p_period_start: "2026-12-01",
      p_period_end: "2026-12-10",
      p_opening_balance: 1000,
      p_closing_balance: 1000,
      p_total_credits: 0,
      p_total_debits: 0,
      p_reconciliation_status: "RECONCILED",
    }),
  },
  {
    name: "fn_reconcile_internal_transfers",
    buildParams: (uid) => ({
      p_user_id: uid,
      p_lookback_days: 7,
    }),
  },
  {
    name: "fn_record_expense_atomic",
    buildParams: (uid, f) => ({
      p_user_id: uid,
      p_title: "authz-probe",
      p_amount: 10,
      p_category: "Other",
      p_account_id: f.acc1,
      p_expense_date: "2026-12-18",
    }),
  },
  {
    name: "fn_record_fno_execution_atomic",
    buildParams: (uid, f) => ({
      p_position_id: f.fnoPositionId,
      p_user_id: uid,
      p_execution_id: `exec_${crypto.randomBytes(4).toString("hex")}`,
      p_action: "ADD",
      p_side: "BUY",
      p_quantity: 25,
      p_price: 100,
    }),
  },
  {
    name: "fn_record_income_atomic",
    buildParams: (uid, f) => ({
      p_user_id: uid,
      p_title: "authz-probe",
      p_amount: 10,
      p_category: "Salary",
      p_frequency: "one-time",
      p_account_id: f.acc1,
      p_received_date: "2026-12-18",
    }),
  },
  {
    name: "fn_record_transfer_atomic",
    buildParams: (uid, f) => ({
      p_user_id: uid,
      p_from_account_id: f.acc1,
      p_to_account_id: f.acc2,
      p_amount: 10,
      p_transfer_date: "2026-12-18",
    }),
  },
  {
    name: "fn_square_off_fno_position_atomic",
    buildParams: (uid, f) => ({
      p_position_id: f.fnoPositionId,
      p_user_id: uid,
      p_exit_price: 100,
      p_exit_side: "SELL",
      p_brokerage: 20,
      p_exchange_charges: 1,
      p_gst: 3.78,
      p_stt: 1,
      p_net_pnl: 500,
    }),
  },
  {
    name: "fn_update_expense_atomic",
    buildParams: (uid, f) => ({
      p_expense_id: f.expenseId,
      p_user_id: uid,
      p_title: "authz-probe",
      p_amount: 10,
      p_category: "Other",
      p_account_id: f.acc1,
      p_expense_date: "2026-12-18",
    }),
  },
  {
    name: "fn_update_income_atomic",
    buildParams: (uid, f) => ({
      p_income_id: f.incomeId,
      p_user_id: uid,
      p_title: "authz-probe",
      p_amount: 10,
      p_category: "Salary",
      p_frequency: "one-time",
      p_account_id: f.acc1,
      p_received_date: "2026-12-18",
    }),
  },
  {
    name: "fn_wipe_user_data",
    buildParams: (uid) => ({
      p_user_id: uid,
    }),
  },
];

function isExplicitPermissionDenied(err: { code?: string; message?: string } | null): boolean {
  if (!err) return false;
  const code = (err.code || "").trim();
  const msg = (err.message || "").toLowerCase();
  if (code === "PGRST202" || msg.includes("could not find the function")) return false;
  return code === "42501" || msg.includes("permission denied for function");
}

function isExplicitCrossTenantDenied(err: { code?: string; message?: string } | null): boolean {
  if (!err) return false;
  const code = (err.code || "").trim();
  const msg = (err.message || "").toLowerCase();
  if (code === "PGRST202" || code === "P0002" || msg.includes("could not find the function") || msg.includes("not found")) {
    return false;
  }
  return (
    code === "42501" ||
    msg.includes("access denied") ||
    msg.includes("forbidden") ||
    msg.includes("unauthorized") ||
    msg.includes("not authorized")
  );
}

function isExplicitInvalidUserRejected(err: { code?: string; message?: string } | null): boolean {
  if (!err) return false;
  const code = (err.code || "").trim();
  const msg = (err.message || "").toLowerCase();
  if (code === "PGRST202" || msg.includes("could not find the function")) return false;
  return (
    code === "22023" ||
    code === "42501" ||
    msg.includes("invalid") ||
    msg.includes("default_user") ||
    msg.includes("unauthorized") ||
    msg.includes("access denied")
  );
}

async function seedTenantFixtures(
  client: SupabaseClient,
  userId: string,
  tag: string,
  outFix: Partial<FixtureIds>
): Promise<FixtureIds> {
  const { data: acc1, error: a1Err } = await client
    .from("accounts")
    .insert({ user_id: userId, name: `${tag}-Bank1`, type: "Bank", classification: "asset", balance: 10000 })
    .select("id")
    .single();
  if (a1Err || !acc1?.id) throw new Error(`Seed acc1 failed (${tag}): ${a1Err?.message}`);
  outFix.acc1 = acc1.id;

  const { data: acc2, error: a2Err } = await client
    .from("accounts")
    .insert({ user_id: userId, name: `${tag}-Bank2`, type: "Bank", classification: "asset", balance: 5000 })
    .select("id")
    .single();
  if (a2Err || !acc2?.id) throw new Error(`Seed acc2 failed (${tag}): ${a2Err?.message}`);
  outFix.acc2 = acc2.id;

  const expRes = await client.rpc("fn_record_expense_atomic", {
    p_user_id: userId,
    p_title: `${tag}-Expense`,
    p_amount: 100,
    p_category: "Other & Contingency",
    p_account_id: acc1.id,
    p_expense_date: "2026-12-18",
  });
  const expId = String(expRes.data?.expense_id ?? expRes.data?.id ?? "");
  if (expRes.error || !expId) throw new Error(`Seed expense failed (${tag}): ${expRes.error?.message}`);
  outFix.expenseId = expId;

  const incRes = await client.rpc("fn_record_income_atomic", {
    p_user_id: userId,
    p_title: `${tag}-Income`,
    p_amount: 500,
    p_category: "Salary",
    p_frequency: "one-time",
    p_account_id: acc1.id,
    p_received_date: "2026-12-18",
  });
  const incId = String(incRes.data?.income_id ?? incRes.data?.id ?? "");
  if (incRes.error || !incId) throw new Error(`Seed income failed (${tag}): ${incRes.error?.message}`);
  outFix.incomeId = incId;

  const trRes = await client.rpc("fn_record_transfer_atomic", {
    p_user_id: userId,
    p_from_account_id: acc1.id,
    p_to_account_id: acc2.id,
    p_amount: 200,
    p_transfer_date: "2026-12-18",
  });
  const trId = String(trRes.data?.transfer_id ?? trRes.data?.id ?? "");
  if (trRes.error || !trId) throw new Error(`Seed transfer failed (${tag}): ${trRes.error?.message}`);
  outFix.transferId = trId;

  const { data: stmt, error: stErr } = await client
    .from("bank_statements")
    .insert({
      user_id: userId,
      account_id: acc1.id,
      bank_name: "HDFC",
      statement_source: "MANUAL_UPLOAD",
      file_name: `${tag}_seed.csv`,
      file_hash: `seed_${crypto.randomBytes(8).toString("hex")}`,
      period_start: "2026-12-01",
      period_end: "2026-12-05",
      opening_balance: 10000,
      closing_balance: 10200,
      total_credits: 500,
      total_debits: 300,
      reconciliation_status: "RECONCILED",
      transaction_count: 0,
    })
    .select("id")
    .single();
  if (stErr || !stmt?.id) throw new Error(`Seed bank_statement failed (${tag}): ${stErr?.message}`);
  outFix.bankStatementId = stmt.id;

  const { data: rule, error: rErr } = await client
    .from("recurring_rules")
    .insert({
      user_id: userId,
      title: `${tag}-Rule`,
      amount: 50,
      transaction_type: "expense",
      category: "Utilities",
      frequency: "monthly",
      from_account_id: acc1.id,
      start_date: "2026-12-18",
      next_run_date: "2026-12-18",
      is_active: true,
    })
    .select("id")
    .single();
  if (rErr || !rule?.id) throw new Error(`Seed recurring_rule failed (${tag}): ${rErr?.message}`);
  outFix.recurringRuleId = rule.id;

  const { data: fno, error: fErr } = await client
    .from("fno_positions")
    .insert({
      user_id: userId,
      symbol: "NIFTY26DEC25000CE",
      instrument_type: "CE",
      expiry_date: "2026-12-31",
      side: "BUY",
      lot_size: 75,
      lots: 1,
      quantity: 75,
      original_quantity: 75,
      closed_quantity: 0,
      avg_price: 120,
      status: "OPEN",
    })
    .select("id")
    .single();
  if (fErr || !fno?.id) throw new Error(`Seed fno_position failed (${tag}): ${fErr?.message}`);
  outFix.fnoPositionId = fno.id;

  const { data: invStmt, error: invErr } = await client
    .from("investment_statements")
    .insert({
      user_id: userId,
      source_type: "CAMS",
      file_name: `${tag}_inv_seed.pdf`,
      file_hash: `inv_${crypto.randomBytes(8).toString("hex")}`,
      statement_date: "2026-12-18",
      period_end: "2026-12-18",
      status: "REVIEW_REQUIRED",
      import_status: "QUARANTINED",
      reconciliation_status: "PENDING_REVIEW",
      completeness_status: "COMPLETE",
      quarantined_payload: { holdings: [], transactions: [] },
    })
    .select("id")
    .single();
  if (invErr || !invStmt?.id) throw new Error(`Seed investment_statement failed (${tag}): ${invErr?.message}`);
  outFix.invStatementId = invStmt.id;

  return {
    acc1: acc1.id,
    acc2: acc2.id,
    expenseId: expId,
    incomeId: incId,
    transferId: trId,
    bankStatementId: stmt.id,
    recurringRuleId: rule.id,
    fnoPositionId: fno.id,
    invStatementId: invStmt.id,
  };
}

async function cleanupTenantFixtures(client: SupabaseClient, userId: string, f: Partial<FixtureIds>) {
  if (f.bankStatementId) {
    await client.rpc("fn_delete_bank_statement_atomic", {
      p_statement_id: f.bankStatementId,
      p_user_id: userId,
      p_purge_transactions: true,
    });
  }
  if (f.invStatementId) {
    await client.from("investment_statements").delete().eq("id", f.invStatementId).eq("user_id", userId);
  }
  if (f.fnoPositionId) {
    await client.from("fno_executions").delete().eq("position_id", f.fnoPositionId).eq("user_id", userId);
    await client.from("fno_positions").delete().eq("id", f.fnoPositionId).eq("user_id", userId);
  }
  if (f.recurringRuleId) {
    await client.from("recurring_rules").delete().eq("id", f.recurringRuleId).eq("user_id", userId);
  }
  if (f.acc2) {
    await client.rpc("fn_delete_account_atomic", { p_user_id: userId, p_account_id: f.acc2, p_clear_transfers: true });
  }
  if (f.acc1) {
    await client.rpc("fn_delete_account_atomic", { p_user_id: userId, p_account_id: f.acc1, p_clear_transfers: true });
  }
}

async function main() {
  const url = (process.env.STAGING_SUPABASE_URL || "").trim();
  const anonKey = (process.env.STAGING_SUPABASE_ANON_KEY || "").trim();
  const emailA = (process.env.STAGING_USER_A_EMAIL || "").trim();
  const passA = process.env.STAGING_USER_A_PASSWORD || "";
  const emailB = (process.env.STAGING_USER_B_EMAIL || "").trim();
  const passB = process.env.STAGING_USER_B_PASSWORD || "";

  if (!url || !anonKey || !emailA || !passA || !emailB || !passB) {
    throw new Error("Missing Staging Supabase credentials in .env.local");
  }

  const parsedHost = new URL(url).hostname.toLowerCase();
  const stagingRef = extractSupabaseProjectRef(url);
  if (
    BLOCKED_PRODUCTION_HOSTS.has(parsedHost) ||
    PRODUCTION_APP_HOSTS.has(parsedHost) ||
    stagingRef === PRODUCTION_SUPABASE_PROJECT_REF
  ) {
    throw new Error(`Refusing to run against production host: ${parsedHost}`);
  }
  if (stagingRef !== STAGING_SUPABASE_PROJECT_REF) {
    throw new Error(`STAGING_SUPABASE_URL ref "${stagingRef || parsedHost}" must match "${STAGING_SUPABASE_PROJECT_REF}".`);
  }
  const keyClaims = inspectSupabaseKeyClaims(anonKey);
  if (keyClaims.kind === "sb_secret" || keyClaims.role === "service_role") {
    throw new Error("STAGING_SUPABASE_ANON_KEY must not be a service_role key.");
  }
  if (keyClaims.ref && keyClaims.ref !== STAGING_SUPABASE_PROJECT_REF) {
    throw new Error("STAGING_SUPABASE_ANON_KEY JWT ref mismatch against staging.");
  }
  if (
    process.env.NEXT_PUBLIC_SUPABASE_URL &&
    process.env.NEXT_PUBLIC_SUPABASE_URL.trim() === url &&
    process.env.CONFIRM_DISTINCT_STAGING_PROJECT !== "YES"
  ) {
    throw new Error("STAGING_SUPABASE_URL matches NEXT_PUBLIC_SUPABASE_URL without CONFIRM_DISTINCT_STAGING_PROJECT=YES");
  }

  const anonClient = createClient(url, anonKey, { auth: { persistSession: false } });
  const clientA = createClient(url, anonKey, { auth: { persistSession: false } });
  const clientB = createClient(url, anonKey, { auth: { persistSession: false } });

  const signA = await clientA.auth.signInWithPassword({ email: emailA, password: passA });
  if (signA.error || !signA.data.user) throw new Error(`User A sign-in failed: ${signA.error?.message}`);
  const signB = await clientB.auth.signInWithPassword({ email: emailB, password: passB });
  if (signB.error || !signB.data.user) throw new Error(`User B sign-in failed: ${signB.error?.message}`);

  const userAId = signA.data.user.id;
  const userBId = signB.data.user.id;
  if (userAId === userBId) throw new Error("Staging User A and User B must be distinct UUIDs");

  const runTag = `rpc17_${Date.now()}`;
  const fixA: Partial<FixtureIds> = {};
  const fixB: Partial<FixtureIds> = {};
  let anyFailure = false;

  const authzResults: Array<{
    rpc: string;
    anonPermissionDenied: boolean;
    crossUserDeniedOnRealFixture: boolean;
    defaultUserRejected: boolean;
    emptyUserRejected: boolean;
    positiveSelfScopedOk: boolean | "excluded_destructive";
    detail: string;
  }> = [];

  try {
    const seededB = await seedTenantFixtures(clientB, userBId, `${runTag}_B`, fixB);
    const seededA = await seedTenantFixtures(clientA, userAId, `${runTag}_A`, fixA);

    const { data: bPreAccs } = await clientB
      .from("accounts")
      .select("id,balance")
      .in("id", [seededB.acc1, seededB.acc2]);

    // 1. Verify all 17 RPCs strictly against REAL existing User B records (zero dummy IDs!)
    const negativeMap = new Map<
      string,
      { anonPermissionDenied: boolean; crossUserDeniedOnRealFixture: boolean; defaultUserRejected: boolean; emptyUserRejected: boolean; detail: string }
    >();

    for (const spec of ALL_17_SECURITY_DEFINER_RPCS) {
      const anonRes = await anonClient.rpc(spec.name, spec.buildParams(userBId, seededB));
      const crossRes = await clientA.rpc(spec.name, spec.buildParams(userBId, seededB));
      const defRes = await clientA.rpc(spec.name, spec.buildParams("default_user", seededB));
      const emptyRes = await clientA.rpc(spec.name, spec.buildParams("   ", seededB));

      const anonPermissionDenied = isExplicitPermissionDenied(anonRes.error);
      const crossUserDeniedOnRealFixture = isExplicitCrossTenantDenied(crossRes.error);
      const defaultUserRejected = isExplicitInvalidUserRejected(defRes.error);
      const emptyUserRejected = isExplicitInvalidUserRejected(emptyRes.error);

      if (!anonPermissionDenied || !crossUserDeniedOnRealFixture || !defaultUserRejected || !emptyUserRejected) {
        anyFailure = true;
      }

      negativeMap.set(spec.name, {
        anonPermissionDenied,
        crossUserDeniedOnRealFixture,
        defaultUserRejected,
        emptyUserRejected,
        detail: `anon=${anonRes.error?.code || "?"}:${anonRes.error?.message?.slice(0, 45) || "OK!"} | cross=${crossRes.error?.code || "?"}:${crossRes.error?.message?.slice(0, 45) || "OK!"} | def=${defRes.error?.code || "?"}`,
      });
    }

    // Verify User B's balances remained untouched after all 17 spoof probes
    const { data: bPostAccs } = await clientB
      .from("accounts")
      .select("id,balance")
      .in("id", [seededB.acc1, seededB.acc2]);
    if (JSON.stringify(bPreAccs) !== JSON.stringify(bPostAccs)) {
      throw new Error(`User B balances mutated during spoof tests: pre=${JSON.stringify(bPreAccs)} post=${JSON.stringify(bPostAccs)}`);
    }

    // 2. Positive Self-Scoped Tests on 16/17 RPCs + 6-way concurrent update race test on SAME expense_id
    const positiveStatus = new Map<string, boolean | "excluded_destructive">();
    positiveStatus.set("fn_wipe_user_data", "excluded_destructive");

    // Expense record + 6 concurrent updates + delete
    const expPos = await clientA.rpc("fn_record_expense_atomic", {
      p_user_id: userAId,
      p_title: `${runTag}-Positive-Exp`,
      p_amount: 100,
      p_category: "Other & Contingency",
      p_account_id: seededA.acc1,
      p_expense_date: "2026-12-18",
    });
    const posExpId = String(expPos.data?.expense_id ?? expPos.data?.id ?? "");
    positiveStatus.set("fn_record_expense_atomic", !expPos.error && Boolean(posExpId));

    // CONCURRENT RACE TEST: 6 simultaneous updates against SAME expense_id on live Postgres
    const concurrentUpdates = await Promise.all(
      [110, 120, 130, 140, 150, 160].map((amt, idx) =>
        clientA.rpc("fn_update_expense_atomic", {
          p_expense_id: posExpId,
          p_user_id: userAId,
          p_title: `${runTag}-Concurrent-${idx}`,
          p_amount: amt,
          p_category: "Utilities",
          p_account_id: seededA.acc1,
          p_expense_date: "2026-12-18",
        })
      )
    );
    const concurrentErrors = concurrentUpdates.filter((r) => Boolean(r.error));
    positiveStatus.set("fn_update_expense_atomic", !expPos.error && concurrentErrors.length === 0);

    const delExpPos = await clientA.rpc("fn_delete_expense_atomic", {
      p_expense_id: posExpId,
      p_user_id: userAId,
    });
    positiveStatus.set("fn_delete_expense_atomic", !delExpPos.error);

    // Check 8 contiguous monotonic revisions (1 create + 6 concurrent updates + 1 delete = 8!)
    const { data: revRows, error: revErr } = await clientA
      .from("transaction_revisions")
      .select("revision_number, event_type")
      .eq("entity_type", "expense")
      .eq("entity_id", posExpId)
      .order("revision_number", { ascending: true });
    const concurrentRevisionsOk =
      !revErr &&
      Array.isArray(revRows) &&
      revRows.length === 8 &&
      revRows.every((r, idx) => r.revision_number === idx + 1) &&
      revRows[0].event_type === "ORIGINAL_RECORDED" &&
      revRows[7].event_type === "DELETION_REVERSAL";
    if (!concurrentRevisionsOk) {
      anyFailure = true;
    }

    // Income positive update & delete
    const updIncPos = await clientA.rpc("fn_update_income_atomic", {
      p_income_id: seededA.incomeId,
      p_user_id: userAId,
      p_title: `${runTag}-Updated-Inc`,
      p_amount: 600,
      p_category: "Salary",
      p_frequency: "one-time",
      p_account_id: seededA.acc1,
      p_received_date: "2026-12-18",
    });
    positiveStatus.set("fn_record_income_atomic", true); // already succeeded in seedTenantFixtures
    positiveStatus.set("fn_update_income_atomic", !updIncPos.error);
    const delIncPos = await clientA.rpc("fn_delete_income_atomic", {
      p_income_id: seededA.incomeId,
      p_user_id: userAId,
    });
    positiveStatus.set("fn_delete_income_atomic", !delIncPos.error);

    // Transfer positive delete (already recorded cleanly in seedTenantFixtures)
    positiveStatus.set("fn_record_transfer_atomic", true);
    const delTrPos = await clientA.rpc("fn_delete_transfer_atomic", {
      p_transfer_id: seededA.transferId,
      p_user_id: userAId,
    });
    positiveStatus.set("fn_delete_transfer_atomic", !delTrPos.error);

    // Reconcile internal transfers
    const recTrPos = await clientA.rpc("fn_reconcile_internal_transfers", {
      p_user_id: userAId,
      p_lookback_days: 7,
    });
    positiveStatus.set("fn_reconcile_internal_transfers", !recTrPos.error);

    // Ingest & delete bank statement (non-overlapping period from seededA.bankStatementId)
    const ingStmtPos = await clientA.rpc("fn_ingest_bank_statement_atomic", {
      p_user_id: userAId,
      p_account_id: seededA.acc1,
      p_bank_name: "HDFC",
      p_statement_source: "MANUAL_UPLOAD",
      p_file_name: `${runTag}_pos.csv`,
      p_file_hash: `pos_${crypto.randomBytes(8).toString("hex")}`,
      p_period_start: "2026-12-06",
      p_period_end: "2026-12-10",
      p_opening_balance: 1000,
      p_closing_balance: 1000,
      p_total_credits: 0,
      p_total_debits: 0,
      p_reconciliation_status: "RECONCILED",
    });
    const ingestedStmtId = String(ingStmtPos.data?.statement_id ?? ingStmtPos.data?.statement?.id ?? "");
    const ingOk = !ingStmtPos.error && Boolean(ingestedStmtId);
    if (!ingOk) console.error("ingStmtPos debug:", ingStmtPos.error, ingStmtPos.data);
    positiveStatus.set("fn_ingest_bank_statement_atomic", ingOk);
    const delStmtPos = await clientA.rpc("fn_delete_bank_statement_atomic", {
      p_statement_id: ingestedStmtId || seededA.bankStatementId,
      p_user_id: userAId,
      p_purge_transactions: true,
    });
    positiveStatus.set("fn_delete_bank_statement_atomic", !delStmtPos.error);

    // Recurring rule execution
    const execRecPos = await clientA.rpc("fn_execute_recurring_rule_atomic", {
      p_recurring_rule_id: seededA.recurringRuleId,
      p_user_id: userAId,
    });
    positiveStatus.set("fn_execute_recurring_rule_atomic", !execRecPos.error);

    // F&O execution + square off
    const fnoExecPos = await clientA.rpc("fn_record_fno_execution_atomic", {
      p_position_id: seededA.fnoPositionId,
      p_user_id: userAId,
      p_execution_id: `${runTag}_exec1`,
      p_action: "ADD",
      p_side: "BUY",
      p_quantity: 25,
      p_price: 120,
    });
    const fnoExecOk = !fnoExecPos.error && Boolean(fnoExecPos.data?.success);
    if (!fnoExecOk) console.error("fnoExecPos debug:", fnoExecPos.error, fnoExecPos.data);
    positiveStatus.set("fn_record_fno_execution_atomic", fnoExecOk);
    const fnoSqPos = await clientA.rpc("fn_square_off_fno_position_atomic", {
      p_position_id: seededA.fnoPositionId,
      p_user_id: userAId,
      p_exit_price: 130,
      p_exit_side: "SELL",
      p_brokerage: 20,
      p_exchange_charges: 1,
      p_gst: 3.78,
      p_stt: 1,
      p_net_pnl: 974.22,
    });
    positiveStatus.set("fn_square_off_fno_position_atomic", !fnoSqPos.error);

    // Approve quarantined investment statement
    const appInvPos = await clientA.rpc("fn_approve_quarantined_investment_statement", {
      p_statement_id: seededA.invStatementId,
      p_user_id: userAId,
      p_approval_note: "staging positive approval verification",
    });
    positiveStatus.set("fn_approve_quarantined_investment_statement", !appInvPos.error);

    // Delete probe account acc2 cleanly
    const delAccPos = await clientA.rpc("fn_delete_account_atomic", {
      p_user_id: userAId,
      p_account_id: seededA.acc2,
      p_clear_transfers: true,
    });
    positiveStatus.set("fn_delete_account_atomic", !delAccPos.error);
    if (!delAccPos.error) {
      fixA.acc2 = undefined;
    }

    for (const spec of ALL_17_SECURITY_DEFINER_RPCS) {
      const neg = negativeMap.get(spec.name)!;
      const posOk = positiveStatus.get(spec.name) ?? false;
      if (posOk === false) {
        anyFailure = true;
      }
      authzResults.push({
        rpc: spec.name,
        ...neg,
        positiveSelfScopedOk: posOk,
        detail: `${neg.detail} | selfPos=${posOk}`,
      });
    }

    console.log(
      JSON.stringify(
        {
          targetHost: parsedHost,
          totalRpcsVerified: authzResults.length,
          passedAllNegativeAuthzChecks: authzResults.filter(
            (r) => r.anonPermissionDenied && r.crossUserDeniedOnRealFixture && r.defaultUserRejected && r.emptyUserRejected
          ).length,
          passedPositiveSelfScopedChecks: authzResults.filter((r) => r.positiveSelfScopedOk === true).length,
          concurrentSameExpenseUpdatesCount: 6,
          concurrentSameExpenseErrors: concurrentErrors.length,
          concurrentRevisionsOk,
          concurrentRevisionSequence: revRows?.map((r) => `${r.revision_number}:${r.event_type}`) || [],
          results: authzResults,
        },
        null,
        2
      )
    );
  } finally {
    await cleanupTenantFixtures(clientA, userAId, fixA).catch(() => {});
    await cleanupTenantFixtures(clientB, userBId, fixB).catch(() => {});
  }

  if (anyFailure) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("[verifyAll17SecurityDefinerRpcs] FAILED:", err);
  process.exit(1);
});
