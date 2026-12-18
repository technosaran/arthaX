/**
 * Exhaustive Live Staging Verification of ALL 17 authenticated-callable
 * SECURITY DEFINER RPCs and Immutable Transaction Revisions (20261218000003).
 *
 * Strictly targets Staging (`vpqsjvnfiilxxqpnfbqb`) and refuses any production URL.
 * Requires `.env.local` (or env vars):
 *   STAGING_SUPABASE_URL
 *   STAGING_SUPABASE_ANON_KEY
 *   CONFIRM_DISTINCT_STAGING_PROJECT=true
 *   STAGING_USER_A_EMAIL / STAGING_USER_A_PASSWORD
 *   STAGING_USER_B_EMAIL / STAGING_USER_B_PASSWORD
 */

import { createClient } from "@supabase/supabase-js";
import crypto from "crypto";
import fs from "fs";
import path from "path";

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

interface RpcSpec {
  name: string;
  buildParams: (targetUserId: string, uuidA: string, uuidB: string) => Record<string, unknown>;
}

const ALL_17_SECURITY_DEFINER_RPCS: RpcSpec[] = [
  {
    name: "fn_approve_quarantined_investment_statement",
    buildParams: (uid, uuidA) => ({
      p_statement_id: uuidA,
      p_user_id: uid,
      p_approval_note: "staging-authz-probe",
    }),
  },
  {
    name: "fn_delete_account_atomic",
    buildParams: (uid, uuidA) => ({
      p_user_id: uid,
      p_account_id: uuidA,
      p_clear_transfers: false,
    }),
  },
  {
    name: "fn_delete_bank_statement_atomic",
    buildParams: (uid, uuidA) => ({
      p_statement_id: uuidA,
      p_user_id: uid,
      p_purge_transactions: false,
    }),
  },
  {
    name: "fn_delete_expense_atomic",
    buildParams: (uid, uuidA) => ({
      p_expense_id: uuidA,
      p_user_id: uid,
    }),
  },
  {
    name: "fn_delete_income_atomic",
    buildParams: (uid, uuidA) => ({
      p_income_id: uuidA,
      p_user_id: uid,
    }),
  },
  {
    name: "fn_delete_transfer_atomic",
    buildParams: (uid, uuidA) => ({
      p_transfer_id: uuidA,
      p_user_id: uid,
    }),
  },
  {
    name: "fn_execute_recurring_rule_atomic",
    buildParams: (uid, uuidA) => ({
      p_recurring_rule_id: uuidA,
      p_user_id: uid,
    }),
  },
  {
    name: "fn_ingest_bank_statement_atomic",
    buildParams: (uid, uuidA) => ({
      p_user_id: uid,
      p_account_id: uuidA,
      p_bank_name: "HDFC",
      p_statement_source: "MANUAL_UPLOAD",
      p_file_name: "probe.csv",
      p_file_hash: `probe_${crypto.randomBytes(8).toString("hex")}`,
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
    buildParams: (uid, uuidA) => ({
      p_user_id: uid,
      p_title: "authz-probe",
      p_amount: 10,
      p_category: "Other",
      p_account_id: uuidA,
      p_expense_date: "2026-12-18",
    }),
  },
  {
    name: "fn_record_fno_execution_atomic",
    buildParams: (uid, uuidA) => ({
      p_position_id: uuidA,
      p_user_id: uid,
      p_execution_id: `exec_${crypto.randomBytes(4).toString("hex")}`,
      p_action: "EXIT",
      p_side: "SELL",
      p_quantity: 50,
      p_price: 100,
    }),
  },
  {
    name: "fn_record_income_atomic",
    buildParams: (uid, uuidA) => ({
      p_user_id: uid,
      p_title: "authz-probe",
      p_amount: 10,
      p_category: "Salary",
      p_frequency: "one-time",
      p_account_id: uuidA,
      p_received_date: "2026-12-18",
    }),
  },
  {
    name: "fn_record_transfer_atomic",
    buildParams: (uid, uuidA, uuidB) => ({
      p_user_id: uid,
      p_from_account_id: uuidA,
      p_to_account_id: uuidB,
      p_amount: 10,
      p_transfer_date: "2026-12-18",
    }),
  },
  {
    name: "fn_square_off_fno_position_atomic",
    buildParams: (uid, uuidA) => ({
      p_position_id: uuidA,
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
    buildParams: (uid, uuidA, uuidB) => ({
      p_expense_id: uuidA,
      p_user_id: uid,
      p_title: "authz-probe",
      p_amount: 10,
      p_category: "Other",
      p_account_id: uuidB,
      p_expense_date: "2026-12-18",
    }),
  },
  {
    name: "fn_update_income_atomic",
    buildParams: (uid, uuidA, uuidB) => ({
      p_income_id: uuidA,
      p_user_id: uid,
      p_title: "authz-probe",
      p_amount: 10,
      p_category: "Salary",
      p_frequency: "one-time",
      p_account_id: uuidB,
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

function isSignatureMismatch(errMsg: string): boolean {
  const lower = errMsg.toLowerCase();
  return lower.includes("could not find the function") || lower.includes("pgrst202");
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
  if (BLOCKED_PRODUCTION_HOSTS.has(parsedHost)) {
    throw new Error(`Refusing to run against production host: ${parsedHost}`);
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
  if (signA.error || !signA.data.user) {
    throw new Error(`User A sign-in failed: ${signA.error?.message}`);
  }
  const signB = await clientB.auth.signInWithPassword({ email: emailB, password: passB });
  if (signB.error || !signB.data.user) {
    throw new Error(`User B sign-in failed: ${signB.error?.message}`);
  }

  const userAId = signA.data.user.id;
  const userBId = signB.data.user.id;
  if (userAId === userBId) {
    throw new Error("Staging User A and User B must be distinct UUIDs");
  }

  const uuid1 = "00000000-0000-4000-8000-000000000001";
  const uuid2 = "00000000-0000-4000-8000-000000000002";

  const results: Array<{
    rpc: string;
    anonRejected: boolean;
    crossUserRejected: boolean;
    defaultUserRejected: boolean;
    detail: string;
  }> = [];

  let anyFailure = false;

  for (const spec of ALL_17_SECURITY_DEFINER_RPCS) {
    const anonRes = await anonClient.rpc(spec.name, spec.buildParams(userBId, uuid1, uuid2));
    const anonErr = anonRes.error?.message || "";
    const anonRejected = Boolean(anonRes.error) && !isSignatureMismatch(anonErr);

    const crossRes = await clientA.rpc(spec.name, spec.buildParams(userBId, uuid1, uuid2));
    const crossErr = crossRes.error?.message || "";
    const crossUserRejected =
      Boolean(crossRes.error) &&
      !isSignatureMismatch(crossErr) &&
      (crossErr.toLowerCase().includes("access denied") ||
        crossErr.toLowerCase().includes("forbidden") ||
        crossErr.toLowerCase().includes("unauthorized") ||
        crossErr.toLowerCase().includes("not authorized") ||
        crossErr.toLowerCase().includes("permission denied"));

    const defRes = await clientA.rpc(spec.name, spec.buildParams("default_user", uuid1, uuid2));
    const defErr = defRes.error?.message || "";
    const defaultUserRejected = Boolean(defRes.error) && !isSignatureMismatch(defErr);

    if (!anonRejected || !crossUserRejected || !defaultUserRejected) {
      anyFailure = true;
    }

    results.push({
      rpc: spec.name,
      anonRejected,
      crossUserRejected,
      defaultUserRejected,
      detail: `anon=${anonErr.slice(0, 60) || "OK!"} | cross=${crossErr.slice(0, 60) || "OK!"} | default=${defErr.slice(0, 60) || "OK!"}`,
    });
  }

  // Test authorized self-scoped lifecycle + immutable transaction_revisions on Staging
  let ledgerRevisionLifecycleOk = false;
  let ledgerRevisionDetail = "";
  let createdAccountId: string | null = null;
  let createdExpenseId: string | null = null;

  try {
    const { data: accRow, error: accErr } = await clientA
      .from("accounts")
      .insert({
        user_id: userAId,
        name: `Staging Audit Probe ${Date.now()}`,
        type: "Bank",
        classification: "asset",
        balance: 5000,
      })
      .select("id")
      .single();

    if (accErr || !accRow?.id) {
      throw new Error(`Failed creating Staging probe account: ${accErr?.message}`);
    }
    createdAccountId = accRow.id;

    const recExp = await clientA.rpc("fn_record_expense_atomic", {
      p_user_id: userAId,
      p_title: "RPC17 Probe Expense",
      p_amount: 250,
      p_category: "Other & Contingency",
      p_account_id: createdAccountId,
      p_expense_date: "2026-12-18",
      p_notes: "staging lifecycle test",
      p_tags: ["audit"],
    });
    const recExpId = recExp.data?.expense_id ?? recExp.data?.id;
    if (recExp.error || !recExpId) {
      throw new Error(`fn_record_expense_atomic failed: ${recExp.error?.message || JSON.stringify(recExp.data)}`);
    }
    createdExpenseId = String(recExpId);

    const updExp = await clientA.rpc("fn_update_expense_atomic", {
      p_expense_id: createdExpenseId,
      p_user_id: userAId,
      p_title: "RPC17 Probe Expense Updated",
      p_amount: 400,
      p_category: "Food & Dining",
      p_account_id: createdAccountId,
      p_expense_date: "2026-12-18",
      p_notes: "staging adjustment",
      p_tags: ["audit"],
    });
    if (updExp.error) {
      throw new Error(`fn_update_expense_atomic failed: ${updExp.error.message}`);
    }

    const delExp = await clientA.rpc("fn_delete_expense_atomic", {
      p_expense_id: createdExpenseId,
      p_user_id: userAId,
    });
    if (delExp.error) {
      throw new Error(`fn_delete_expense_atomic failed: ${delExp.error.message}`);
    }

    const { data: revRows, error: revErr } = await clientA
      .from("transaction_revisions")
      .select("revision_number, event_type, new_amount, previous_amount, delta_amount")
      .eq("entity_type", "expense")
      .eq("entity_id", createdExpenseId)
      .order("revision_number", { ascending: true });

    if (revErr || !Array.isArray(revRows) || revRows.length !== 3) {
      throw new Error(`Expected 3 immutable revisions, got ${revRows?.length ?? 0}: ${revErr?.message}`);
    }

    // Attempt forbidden User A update & User B cross-tenant read on transaction_revisions
    const { error: mutErr } = await clientA
      .from("transaction_revisions")
      .update({ new_amount: 1 })
      .eq("entity_id", createdExpenseId);
    const { data: bReadRevs } = await clientB
      .from("transaction_revisions")
      .select("id")
      .eq("entity_id", createdExpenseId);

    const events = revRows.map((r) => r.event_type).join(",");
    if (
      events !== "ORIGINAL_RECORDED,USER_ADJUSTMENT,DELETION_REVERSAL" ||
      !mutErr ||
      (bReadRevs && bReadRevs.length > 0)
    ) {
      throw new Error(`Unexpected revision state: events=${events}, mutErr=${mutErr?.message}, bRead=${bReadRevs?.length}`);
    }

    ledgerRevisionLifecycleOk = true;
    ledgerRevisionDetail = `3 immutable revisions (${events}), mutation blocked (${mutErr.code || "RLS/Trigger"}), cross-tenant read = 0 rows`;
  } finally {
    if (createdAccountId) {
      await clientA.rpc("fn_delete_account_atomic", {
        p_user_id: userAId,
        p_account_id: createdAccountId,
        p_clear_transfers: true,
      });
    }
  }

  if (!ledgerRevisionLifecycleOk) {
    anyFailure = true;
  }

  console.log(
    JSON.stringify(
      {
        targetHost: parsedHost,
        totalRpcsVerified: results.length,
        passedAllAuthzChecks: results.filter((r) => r.anonRejected && r.crossUserRejected && r.defaultUserRejected).length,
        ledgerRevisionLifecycleOk,
        ledgerRevisionDetail,
        results,
      },
      null,
      2
    )
  );

  if (anyFailure) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("[verifyAll17SecurityDefinerRpcs] FAILED:", err);
  process.exit(1);
});
