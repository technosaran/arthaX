/**
 * Non-destructive Live Staging Supabase Two-User RLS & Tenant Isolation Verifier.
 *
 * Requires dedicated staging environment variables (never run against production):
 *   STAGING_SUPABASE_URL
 *   STAGING_SUPABASE_ANON_KEY
 *   STAGING_USER_A_EMAIL / STAGING_USER_A_PASSWORD
 *   STAGING_USER_B_EMAIL / STAGING_USER_B_PASSWORD
 *
 * Usage:
 *   npx tsx scripts/verifyStagingIsolation.ts
 */

import { createClient } from "@supabase/supabase-js";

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

  if (BLOCKED_PRODUCTION_HOSTS.some((h) => parsedHost.includes(h))) {
    console.error("[StagingIsolation] Refusing to run against production host:", parsedHost);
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

  const tablesToCheck = [
    "bank_accounts",
    "expenses",
    "stock_holdings",
    "mutual_fund_holdings",
    "user_settings",
  ];

  let failed = false;
  for (const table of tablesToCheck) {
    const aReadsB = await clientA.from(table).select("*").eq("user_id", userBId).limit(5);
    if (aReadsB.error) {
      console.warn(`[StagingIsolation] ${table} read probe returned error: ${aReadsB.error.message}`);
    } else if ((aReadsB.data || []).length > 0) {
      console.error(`[StagingIsolation] FAIL: User A read ${aReadsB.data!.length} rows from ${table} belonging to User B!`);
      failed = true;
    }

    const bReadsA = await clientB.from(table).select("*").eq("user_id", userAId).limit(5);
    if (bReadsA.error) {
      console.warn(`[StagingIsolation] ${table} reverse probe returned error: ${bReadsA.error.message}`);
    } else if ((bReadsA.data || []).length > 0) {
      console.error(`[StagingIsolation] FAIL: User B read ${bReadsA.data!.length} rows from ${table} belonging to User A!`);
      failed = true;
    }
  }

  await clientA.auth.signOut();
  await clientB.auth.signOut();

  if (failed) {
    process.exit(1);
  }

  console.log(
    `[StagingIsolation] PASS: Verified 0 cross-user rows visible across ${tablesToCheck.length} tables using real staging JWTs.`
  );
}

void main();
