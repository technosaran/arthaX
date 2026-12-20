/**
 * Controlled Authenticated Multi-Tenant Hosted Load Benchmark against Staging Supabase.
 *
 * Strictly targets Staging (`vpqsjvnfiilxxqpnfbqb`) and refuses any production host.
 * Measures real hosted PostgREST + RLS + SECURITY DEFINER RPC p50/p95/p99 latencies
 * across interleaved tenant sessions (`STAGING_USER_A` and `STAGING_USER_B`) while
 * continuously verifying zero cross-tenant leaks across controlled concurrency waves
 * (10, 25, 50 concurrent workers).
 */

import { createClient, SupabaseClient } from "@supabase/supabase-js";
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

interface WaveReport {
  concurrency: number;
  iterationsPerWorker: number;
  totalOperations: number;
  durationMs: number;
  throughputOpsPerSec: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  avgMs: number;
  maxMs: number;
  errors: number;
  crossTenantLeaks: number;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx] * 100) / 100;
}

async function runConcurrencyWave(
  concurrency: number,
  iterationsPerWorker: number,
  tenants: Array<{ label: string; client: SupabaseClient; ownId: string; otherId: string }>
): Promise<WaveReport> {
  const latenciesMs: number[] = [];
  let errors = 0;
  let crossTenantLeaks = 0;
  const waveStart = performance.now();

  const workers = Array.from({ length: concurrency }, async (_, workerIdx) => {
    const tenant = tenants[workerIdx % tenants.length];
    for (let iter = 0; iter < iterationsPerWorker; iter += 1) {
      const opChoice = (workerIdx + iter) % 5;
      const opStart = performance.now();
      try {
        if (opChoice === 0) {
          const { error } = await tenant.client.from("accounts").select("id,name,balance").limit(20);
          if (error) errors += 1;
        } else if (opChoice === 1) {
          const { error } = await tenant.client
            .from("expenses")
            .select("id,amount,expense_date,category")
            .order("expense_date", { ascending: false })
            .limit(25);
          if (error) errors += 1;
        } else if (opChoice === 2) {
          const { error } = await tenant.client
            .from("transaction_revisions")
            .select("id,event_type,previous_amount,new_amount,delta_amount")
            .limit(20);
          if (error) errors += 1;
        } else if (opChoice === 3) {
          const { error } = await tenant.client.rpc("fn_reconcile_internal_transfers", {
            p_user_id: tenant.ownId,
            p_lookback_days: 7,
          });
          if (error) errors += 1;
        } else {
          const { data, error } = await tenant.client
            .from("accounts")
            .select("id")
            .eq("user_id", tenant.otherId)
            .limit(5);
          if (error) errors += 1;
          if (Array.isArray(data) && data.length > 0) {
            crossTenantLeaks += data.length;
          }
        }
      } catch {
        errors += 1;
      } finally {
        latenciesMs.push(performance.now() - opStart);
      }
    }
  });

  await Promise.all(workers);

  const durationMs = Math.max(1, performance.now() - waveStart);
  const sorted = [...latenciesMs].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);

  return {
    concurrency,
    iterationsPerWorker,
    totalOperations: latenciesMs.length,
    durationMs: Math.round(durationMs * 100) / 100,
    throughputOpsPerSec: Math.round((latenciesMs.length / (durationMs / 1000)) * 100) / 100,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    avgMs: sorted.length > 0 ? Math.round((sum / sorted.length) * 100) / 100 : 0,
    maxMs: sorted.length > 0 ? Math.round(sorted[sorted.length - 1] * 100) / 100 : 0,
    errors,
    crossTenantLeaks,
  };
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
    throw new Error(`Refusing to load-test production host: ${parsedHost}`);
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
    throw new Error("User A and User B must be distinct UUIDs");
  }

  const tenants = [
    { label: "UserA", client: clientA, ownId: userAId, otherId: userBId },
    { label: "UserB", client: clientB, ownId: userBId, otherId: userAId },
  ];

  // Warmup (4 ops) so TLS/connection pool warm state is separated from wave timings
  await runConcurrencyWave(2, 2, tenants);

  const waves: WaveReport[] = [];
  for (const concurrency of [10, 25, 50]) {
    waves.push(await runConcurrencyWave(concurrency, 4, tenants));
  }

  const totalErrors = waves.reduce((sum, w) => sum + w.errors, 0);
  const totalLeaks = waves.reduce((sum, w) => sum + w.crossTenantLeaks, 0);

  console.log(
    JSON.stringify(
      {
        targetHost: parsedHost,
        executedAt: new Date().toISOString(),
        tenantCount: 2,
        scope: "hosted_staging_supabase_postgrest_rls_and_rpcs",
        notCovered: "hosted_1000_user_ddos_and_vercel_edge_saturation",
        waves,
        totalErrors,
        totalCrossTenantLeaks: totalLeaks,
      },
      null,
      2
    )
  );

  if (totalLeaks > 0 || totalErrors > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("[runStagingLoadTest] FAILED:", err);
  process.exit(1);
});
