/**
 * ArthaX Controlled Concurrency & Latency Benchmark
 *
 * Benchmarks realistic concurrency tiers (10, 100, 1,000 operations) across:
 *   1. TypeScript Embedded Financial Calculation Engine (Portfolio Metrics + Net Worth + Tax + F&O)
 *   2. PostgreSQL (PGlite WASM) Atomic RPC & Deduplication Outbox Consistency
 *   3. Python FastAPI ASGI Service (`api.index:app` via httpx.ASGITransport)
 *   4. Bounded Live Hosted Production Read-Only Health Burst (10 & 50 concurrent GETs; never floods prod)
 *
 * Usage:
 *   npx tsx scripts/runConcurrencyBenchmark.ts [--skip-live] [--json-out=<path>]
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { PGlite } from "@electric-sql/pglite";
import {
  executeNetWorthTS,
  executePortfolioMetricsTS,
  executeTaxRegimesTS,
} from "../src/lib/engine/embeddedEngine";
import { calculateZerodhaCharges } from "../src/utils/fnoCalculations";

interface LatencySummary {
  label: string;
  tier: number;
  succeeded: number;
  failed: number;
  wallMs: number;
  throughputPerSec: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  invariantPassed: boolean;
  notes?: string;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function summarize(
  label: string,
  tier: number,
  latenciesMs: number[],
  failed: number,
  wallMs: number,
  invariantPassed: boolean,
  notes?: string
): LatencySummary {
  const sorted = [...latenciesMs].sort((a, b) => a - b);
  const succeeded = latenciesMs.length;
  const safeWall = Math.max(0.01, wallMs);
  return {
    label,
    tier,
    succeeded,
    failed,
    wallMs: Number(wallMs.toFixed(2)),
    throughputPerSec: Number((((succeeded + failed) / safeWall) * 1000).toFixed(1)),
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    maxMs: sorted.length > 0 ? Number(sorted[sorted.length - 1].toFixed(2)) : 0,
    invariantPassed,
    notes,
  };
}

async function benchTypeScriptEngines(tier: number): Promise<LatencySummary> {
  const latencies: number[] = [];
  let failed = 0;
  let allValid = true;
  const t0 = performance.now();

  await Promise.all(
    Array.from({ length: tier }, async (_, idx) => {
      const s = performance.now();
      try {
        const portfolio = executePortfolioMetricsTS({
          valuation_date: "2026-12-18",
          holdings: [
            {
              symbol: "INFY",
              quantity: 50,
              avg_price: 1400,
              current_price: 1650 + (idx % 20),
              purchase_date: "2025-01-10",
            },
          ],
          transactions: [
            {
              symbol: "INFY",
              type: "BUY",
              quantity: 50,
              price: 1400,
              amount: 70000,
              transaction_date: "2025-01-10",
            },
          ],
        });
        const netWorth = executeNetWorthTS({
          accounts: [{ id: "a1", name: "HDFC", type: "Bank", classification: "asset", balance: 250000 }],
          stocks: [{ quantity: 50, current_price: 1650, avg_buy_price: 1400 }],
        });
        const tax = executeTaxRegimesTS({
          gross_income: 1275000 + (idx % 5) * 10000,
          special_rate_income: 100000,
          assessment_year: "2026-2027",
        });
        const charges = calculateZerodhaCharges("FUT", "SELL", 75, 24500, {
          tradeDate: "2026-06-15",
        });

        if (
          portfolio.absolute_return_percent_defined === null ||
          Number(netWorth.net_worth) <= 0 ||
          tax.newRegime.totalTax < 0 ||
          charges.totalCharges <= 0
        ) {
          allValid = false;
        }
        latencies.push(performance.now() - s);
      } catch {
        failed += 1;
      }
    })
  );

  return summarize("ts_embedded_engines", tier, latencies, failed, performance.now() - t0, allValid);
}

async function benchPostgresPglite(tier: number): Promise<LatencySummary> {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE SCHEMA IF NOT EXISTS auth;
      DO $$ BEGIN CREATE ROLE anon; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      DO $$ BEGIN CREATE ROLE authenticated; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      DO $$ BEGIN CREATE ROLE service_role; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
        SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
      $$;
      CREATE OR REPLACE FUNCTION public.fn_get_caller_role() RETURNS text LANGUAGE sql STABLE AS $$
        SELECT coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), 'authenticated');
      $$;
      CREATE TABLE public.accounts (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id text NOT NULL,
        name text NOT NULL,
        type text NOT NULL,
        classification text NOT NULL DEFAULT 'asset',
        balance numeric(15, 2) NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
      );
      CREATE TABLE public.expenses (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id text NOT NULL,
        account_id uuid REFERENCES public.accounts(id) ON DELETE SET NULL,
        title text NOT NULL,
        amount numeric(15, 2) NOT NULL,
        category text NOT NULL,
        expense_date date NOT NULL,
        notes text,
        tags text[] DEFAULT '{}',
        canonical_transaction_id uuid,
        created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
        updated_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
      );
      CREATE TABLE public.income (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id text NOT NULL,
        account_id uuid REFERENCES public.accounts(id) ON DELETE SET NULL,
        title text NOT NULL,
        amount numeric(15, 2) NOT NULL,
        category text NOT NULL,
        frequency text DEFAULT 'one-time',
        received_date date NOT NULL,
        notes text,
        tags text[] DEFAULT '{}',
        canonical_transaction_id uuid,
        created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
      );
      CREATE TABLE public.financial_audit_logs (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id text NOT NULL,
        entity_type text NOT NULL,
        entity_id uuid,
        action text NOT NULL,
        delta_amount numeric(15, 2),
        old_state jsonb,
        new_state jsonb,
        created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
      );
      CREATE TABLE public.idempotency_keys (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id text NOT NULL,
        idempotency_key text NOT NULL,
        operation_type text NOT NULL DEFAULT 'EXPENSE_CREATE',
        request_fingerprint text NOT NULL DEFAULT 'fp',
        status text NOT NULL DEFAULT 'PROCESSING',
        locked_until timestamptz NOT NULL,
        created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
        updated_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
      );
      CREATE TABLE public.job_outbox (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id text NOT NULL,
        job_type text NOT NULL,
        payload jsonb NOT NULL DEFAULT '{}'::jsonb,
        priority integer NOT NULL DEFAULT 5,
        status text NOT NULL DEFAULT 'QUEUED',
        scheduled_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
        created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
        updated_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
      );
    `);

    const m1 = fs.readFileSync(
      path.join(process.cwd(), "supabase/migrations/20261207120000_scalability_indexes_locks_and_pruning.sql"),
      "utf8"
    );
    const m2 = fs.readFileSync(
      path.join(process.cwd(), "supabase/migrations/20261210000000_audit_remediation_schema_and_rpcs.sql"),
      "utf8"
    );
    await db.exec(m1);
    await db.exec(m2);
    await db.query(`SELECT set_config('request.jwt.claim.role', 'service_role', false)`);

    const userId = "11111111-1111-4111-8111-111111111111";
    const accId = (
      await db.query<{ id: string }>(
        `INSERT INTO public.accounts (user_id, name, type, balance) VALUES ($1, 'BenchBank', 'Bank', 1000000.00) RETURNING id`,
        [userId]
      )
    ).rows[0].id;
    const expId = (
      await db.query<{ id: string }>(
        `INSERT INTO public.expenses (user_id, account_id, title, amount, category, expense_date)
         VALUES ($1, $2::uuid, 'Initial', 100.00, 'Ops', '2026-12-18') RETURNING id`,
        [userId, accId]
      )
    ).rows[0].id;
    await db.query(`UPDATE public.accounts SET balance = 999900.00 WHERE id = $1::uuid`, [accId]);

    const latencies: number[] = [];
    let failed = 0;
    const t0 = performance.now();

    // Concurrent mix: atomic outbox deduplicated enqueue + sequential-consistent row updates on same account/expense
    await Promise.all(
      Array.from({ length: tier }, async (_, idx) => {
        const s = performance.now();
        try {
          const dedupGroup = Math.floor(idx / 2); // 50% duplicates to verify idempotency deduplication under burst
          await db.query(`SELECT public.fn_enqueue_outbox_jobs($1::jsonb)`, [
            JSON.stringify([
              {
                user_id: userId,
                job_type: "GMAIL_SYNC",
                dedup_key: `bench:${dedupGroup}`,
                payload: { seq: idx },
              },
            ]),
          ]);
          const nextAmount = 100 + idx + 1;
          await db.query(
            `SELECT public.fn_update_expense_atomic($1::uuid, $2, 'BenchExp', $3::numeric, 'Ops', $4::uuid, '2026-12-18')`,
            [expId, userId, nextAmount, accId]
          );
          latencies.push(performance.now() - s);
        } catch {
          failed += 1;
        }
      })
    );

    const outboxCount = Number(
      (await db.query<{ cnt: string }>(`SELECT count(*)::text AS cnt FROM public.job_outbox`)).rows[0].cnt
    );
    const curBal = Number(
      (await db.query<{ balance: string }>(`SELECT balance::text FROM public.accounts WHERE id = $1::uuid`, [accId]))
        .rows[0].balance
    );
    const curExp = Number(
      (await db.query<{ amount: string }>(`SELECT amount::text FROM public.expenses WHERE id = $1::uuid`, [expId]))
        .rows[0].amount
    );

    // Conservation invariant: balance + expense amount must ALWAYS sum to initial 1,000,000.00 regardless of execution order
    const balanceConserved = Math.abs(curBal + curExp - 1000000.0) < 0.005;
    const dedupExact = outboxCount === Math.ceil(tier / 2);
    return summarize(
      "postgres_pglite_atomic_rpc",
      tier,
      latencies,
      failed,
      performance.now() - t0,
      balanceConserved && dedupExact,
      `outboxRows=${outboxCount} (expected ${Math.ceil(tier / 2)}), balance+expense=${(curBal + curExp).toFixed(2)}`
    );
  } finally {
    await db.close();
  }
}

function benchPythonFastApi(tiers: number[]): LatencySummary[] {
  const pyScript = `
import asyncio, json, os, sys, time, types
# Prevent api.index load_dotenv('.env.local') from connecting local benchmark subprocess to live prod Supabase/Redis/Sentry
sys.modules["dotenv"] = types.SimpleNamespace(load_dotenv=lambda *a, **kw: None)
for k in ("NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN", "SENTRY_DSN", "ALLOW_DEV_AUTH_BYPASS"):
    os.environ.pop(k, None)
os.environ["ALLOW_DEV_AUTH_BYPASS"] = "0"
sys.path.insert(0, os.getcwd())
import httpx
from fastapi import Depends
import api.index as api_mod
from api.index import app
from calculation_engine.api.auth import verify_auth_dependency
from calculation_engine.api.rate_limit import rate_limit_dependency, rate_limit_ip_dependency

async def fake_auth():
    return {
        "user_id": "11111111-1111-4111-8111-111111111111",
        "sub": "11111111-1111-4111-8111-111111111111",
        "role": "authenticated",
        "scopes": ["read", "write"],
    }

async def noop_rate_limit():
    return None

async def noop_preauth(_req):
    return None

api_mod.check_preauth_ip_rate_limit_async = noop_preauth
app.dependency_overrides[verify_auth_dependency] = fake_auth
app.dependency_overrides[rate_limit_dependency] = noop_rate_limit
app.dependency_overrides[rate_limit_ip_dependency] = noop_rate_limit

def pct(arr, p):
    if not arr: return 0.0
    s = sorted(arr)
    idx = min(len(s) - 1, max(0, int((p / 100.0) * len(s) + 0.9999) - 1))
    return round(s[idx], 2)

async def run_tier(tier: int):
    lat = []
    failed = 0
    statuses = {}
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://bench.local") as client:
        t0 = time.perf_counter()
        async def one(i: int):
            nonlocal failed
            st = time.perf_counter()
            if i % 3 == 0:
                r = await client.get("/api/py/health")
            elif i % 3 == 1:
                r = await client.post("/api/py/calculations/portfolio", json={
                    "user_id": "11111111-1111-4111-8111-111111111111",
                    "valuation_date": "2026-12-18",
                    "holdings": [{"symbol": "TCS", "quantity": "10", "avg_price": "3500", "current_price": "4000", "purchase_date": "2025-01-01"}],
                    "transactions": [{"symbol": "TCS", "type": "BUY", "quantity": "10", "price": "3500", "amount": "35000", "transaction_date": "2025-01-01"}],
                })
            else:
                r = await client.post("/api/py/calculations/fno", json={
                    "user_id": "11111111-1111-4111-8111-111111111111",
                    "charges": {
                        "instrument_type": "FUT",
                        "side": "SELL",
                        "quantity": 75,
                        "price": 24500,
                        "trade_date": "2026-06-15",
                    },
                })
            el = (time.perf_counter() - st) * 1000.0
            code = str(r.status_code)
            statuses[code] = statuses.get(code, 0) + 1
            if r.status_code == 200:
                lat.append(el)
            else:
                failed += 1
        await asyncio.gather(*(one(i) for i in range(tier)))
        wall = (time.perf_counter() - t0) * 1000.0
        return {
            "label": "python_fastapi_asgi",
            "tier": tier,
            "succeeded": len(lat),
            "failed": failed,
            "wallMs": round(wall, 2),
            "throughputPerSec": round(((len(lat) + failed) / max(0.01, wall)) * 1000.0, 1),
            "p50Ms": pct(lat, 50),
            "p95Ms": pct(lat, 95),
            "p99Ms": pct(lat, 99),
            "maxMs": round(max(lat), 2) if lat else 0.0,
            "invariantPassed": failed == 0,
            "notes": f"statuses={statuses}",
        }

async def main():
    out = []
    for t in ${JSON.stringify(tiers)}:
        out.append(await run_tier(t))
    print(json.dumps(out))

asyncio.run(main())
`;
  const venvCandidates = [
    path.join(process.cwd(), ".venv", "bin", "python"),
    path.join(process.cwd(), ".venv", "Scripts", "python.exe"),
    "python3",
    "python",
  ];
  const pythonExe =
    venvCandidates.find((cand) => cand === "python3" || cand === "python" || fs.existsSync(cand)) ||
    "python3";
  const proc = spawnSync(pythonExe, ["-"], {
    input: pyScript,
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
  });
  if (proc.status !== 0) {
    return tiers.map((tier) => ({
      label: "python_fastapi_asgi",
      tier,
      succeeded: 0,
      failed: tier,
      wallMs: 0,
      throughputPerSec: 0,
      p50Ms: 0,
      p95Ms: 0,
      p99Ms: 0,
      maxMs: 0,
      invariantPassed: false,
      notes: `Python ASGI benchmark failed: ${(proc.stderr || proc.stdout || "").slice(0, 240)}`,
    }));
  }
  const lines = (proc.stdout || "").trim();
  const lastJsonLine = lines.split(/\r?\n/).reverse().find((l) => l.trim().startsWith("[")) || "[]";
  return JSON.parse(lastJsonLine) as LatencySummary[];
}

async function benchHostedReadOnlyHealth(url: string, label: string, tier: number): Promise<LatencySummary> {
  const latencies: number[] = [];
  let failed = 0;
  let rateLimited = 0;
  const t0 = performance.now();

  await Promise.all(
    Array.from({ length: tier }, async () => {
      const s = performance.now();
      try {
        const res = await fetch(url, { method: "GET", headers: { "user-agent": "arthax-audit-bench/1.0" } });
        const el = performance.now() - s;
        if (res.status === 200) {
          latencies.push(el);
        } else if (res.status === 429) {
          rateLimited += 1;
          latencies.push(el);
        } else {
          failed += 1;
        }
      } catch {
        failed += 1;
      }
    })
  );

  return summarize(
    label,
    tier,
    latencies,
    failed,
    performance.now() - t0,
    failed === 0,
    rateLimited > 0 ? `rateLimited429=${rateLimited}` : "all HTTP 200 OK"
  );
}

async function main() {
  const args = process.argv.slice(2);
  const skipLive = args.includes("--skip-live");
  const jsonArg = args.find((a) => a.startsWith("--json-out="));
  const jsonOutPath = jsonArg ? jsonArg.slice("--json-out=".length) : "";

  const tiers = [10, 100, 1000];
  const results: LatencySummary[] = [];

  for (const t of tiers) {
    results.push(await benchTypeScriptEngines(t));
  }
  for (const t of tiers) {
    results.push(await benchPostgresPglite(t));
  }
  results.push(...benchPythonFastApi(tiers));

  if (!skipLive) {
    // Bounded safe read-only probe against live production health endpoints (10 and 50 concurrent GETs only)
    for (const liveTier of [10, 50]) {
      results.push(await benchHostedReadOnlyHealth("https://arthax.vercel.app/api/health", "hosted_next_health_readonly", liveTier));
    }
    results.push(await benchHostedReadOnlyHealth("https://arthax.vercel.app/api/py/health", "hosted_py_health_readonly", 10));
  }

  console.log(JSON.stringify({ measuredAt: new Date().toISOString(), results }, null, 2));

  if (jsonOutPath) {
    fs.mkdirSync(path.dirname(path.resolve(jsonOutPath)), { recursive: true });
    fs.writeFileSync(path.resolve(jsonOutPath), JSON.stringify({ measuredAt: new Date().toISOString(), results }, null, 2), "utf8");
  }

  const anyFailure = results.some((r) => !r.invariantPassed || r.failed > 0);
  if (anyFailure) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
