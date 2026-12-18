# ArthaX — Performance & Scalability Report

**Audit Date:** 2026-12-18  
**Baseline Commit:** `83fd054a829d8dc8e6a6214fb0824f0609ad18b0`+

---

## 1. Database Query & RLS Performance Audit

### Findings & Remediations
- **Staging RLS Initialization Plan (`auth_rls_initplan`):** Live catalog audit revealed **108** RLS policies on Staging evaluating `auth.uid()` per-row instead of once per query via `(select auth.uid())`, plus **27** `multiple_permissive_policies` warnings (`mutual_fund_holdings` / `mutual_fund_transactions` duplicate policies and 19 legacy `Allow public ...` policies) and **1** duplicate index (`idx_automation_jobs_created` duplicating `idx_automation_jobs_user_created`).
- **Production RLS Initialization Plan (`auth_rls_initplan`):** Live catalog audit revealed **4** RLS policies on `public.fno_executions` (`20261217000001`) evaluating `auth.uid()` without `(select auth.uid())`.
- **Remediation (`20261218000001_reconcile_staging_prod_security_and_rls.sql`):** Wrapped all affected RLS policies (including `fno_executions`) in `(select auth.uid())`, removed duplicate policies and `idx_automation_jobs_created`. Verified on Staging & Production: `auth_rls_initplan` dropped **108 -> 0** (Staging) and **4 -> 0** (Production), `multiple_permissive_policies` dropped **27 -> 0**, `duplicate_index` dropped **1 -> 0**, and `supabase db advisors --type performance` reports **0** issues.
- **Zero-Scan Index Review (Production `pg_stat_user_indexes`):**
  - Out of `183` total `public` indexes in Production, `111` show active scans and `72` show `idx_scan = 0`, breaking down into `21` primary keys (`pkey`), `10` unique integrity constraints (`uq_*` / `idx_unique_*`), and `41` non-unique secondary indexes (`8192 bytes`–`184 kB` each).
  - Review of all `41` non-unique secondary indexes confirmed all are intentional FK/cascade indexes (`*_statement_id`, `idx_fno_trades_position_id`, `idx_transfers_*`), background worker/cron/lock indexes (`idempotency_keys`, `job_outbox`, `recurring_rules`, `automation_jobs`), Telegram lookup indexes, or user-partitioned asset/audit indexes on low-volume tables. All `41` are intentionally retained rather than blindly dropped.
- **Hot-Path Indexing (Verified Active):** Composite indexes for `expenses(user_id, expense_date DESC, id DESC)`, `income(user_id, received_date DESC, id DESC)`, `automation_jobs(user_id, job_type, created_at DESC)`, `statement_attachment_jobs(user_id, updated_at DESC)`, `budgets(user_id, month_year)`, and partial index `canonical_transactions(user_id, updated_at DESC) WHERE user_overridden = true`.
- **Staging FK Index Parity Reconciliation (`20261218000002_reconcile_staging_fk_indexes.sql`):** Live `pg_indexes` parity diff identified 7 indexes present on Production (`fvpfzbuoizzjwgekuhot`) and missing on Staging (`vpqsjvnfiilxxqpnfbqb`): `idx_bank_statements_account_id`, `idx_bond_transactions_statement_id`, `idx_bond_transactions_user_date`, `idx_canonical_transactions_account_id`, `idx_expenses_account_id`, `idx_income_account_id`, and `idx_statement_password_hints_account_id`. Applied `20261218000002` cleanly to Staging: live index diff now reports `PROD_ONLY: []`, and `supabase db advisors --project-ref vpqsjvnfiilxxqpnfbqb --type performance` reports `No issues found`.

---

## 2. Python Calculation & Ingestion Microbenchmarks (Measured 2026-12-18)

Measured locally via Python 3.12 (`time.perf_counter` + `tracemalloc` active; note `tracemalloc` adds allocation instrumentation overhead):

| Workload | Measured Latency | Traced Peak Heap |
|---|---|---|
| 5,000-row HDFC CSV Statement Parse (full SHA-256 + balance chain + dedup) | `4587.1 ms` (with `tracemalloc`) | `25.65 MB` |
| 1,000-transaction Portfolio Evaluation (50 symbols, FIFO + XIRR/CAGR) | `403.2 ms` | `25.65 MB` |
| 500-holding Net Worth Valuation (20 accounts + 500 equities) | `21.5 ms` | `25.65 MB` |

*(Compare uninstrumented baseline in `docs/audit/archive/PRODUCTION_READINESS_REPORT.md`: 5,000-row CSV `956.2 ms`, 1,000-tx Portfolio `211.0 ms`, 500-holding Net Worth `13.7 ms`, peak `13.41 MB`.)*

---

## 3. Serverless, Caching & Memory Guardrails

- **MuPDF C-Store Memory Reclamation (`release_pdf_memory`):** `StatementParserRegistry.parse_statement()` enforces `release_pdf_memory()` in a `finally` block; `gemini_pdf_fallback.py` caps Vision rendering at 4 pages and 110 DPI to stay safely inside Render 512MB / Vercel serverless limits.
- **CSV Row Cap:** `MAX_CSV_ROWS = 50_000` prevents memory exhaustion on malformed uploads.
- **Redis Cache-Aside:** Upstash Redis caches hot market quotes and integration metadata with user-scoped keys invalidated on mutation (`invalidateUserCaches()`).

---

## 4. Controlled 10 / 100 / 1,000 Concurrency & Database Atomicity Benchmark (`scripts/runConcurrencyBenchmark.ts`, 2026-12-18)

Executed `npx tsx scripts/runConcurrencyBenchmark.ts` across three `10 / 100 / 1,000` local concurrency tiers (isolating Python ASGI from live `.env.local` Supabase/Redis sinks) plus bounded read-only HTTP health bursts against live Production (`https://arthax.vercel.app`):

| Tier / Target | Concurrency | Succeeded / Failed | Wall (ms) | Throughput | p50 (ms) | p95 (ms) | p99 (ms) | Invariant / Outcome |
|---|---|---|---|---|---|---|---|---|
| `ts_embedded_engines` (`Portfolio`+`NetWorth`+`Tax`+`F&O`) | 10 | 10 / 0 | 8.58 | 1,164.9/s | 0.35 | 4.80 | 4.80 | **PASS** |
| `ts_embedded_engines` | 100 | 100 / 0 | 15.01 | 6,662.7/s | 0.11 | 0.16 | 0.25 | **PASS** |
| `ts_embedded_engines` | 1,000 | 1,000 / 0 | 74.41 | 13,439.2/s | 0.06 | 0.11 | 0.21 | **PASS** |
| `postgres_pglite_atomic_rpc` (`fn_enqueue_outbox_jobs` 50% dedup + `fn_update_expense_atomic`) | 10 | 10 / 0 | 19.24 | 519.7/s | 15.40 | 17.98 | 17.98 | `outboxRows=5`, `balance+expense=1000000.00` (**PASS**) |
| `postgres_pglite_atomic_rpc` | 100 | 100 / 0 | 70.42 | 1,420.0/s | 53.17 | 67.66 | 69.05 | `outboxRows=50`, `balance+expense=1000000.00` (**PASS**) |
| `postgres_pglite_atomic_rpc` | 1,000 | 1,000 / 0 | 613.67 | 1,629.5/s | 431.99 | 594.34 | 608.40 | `outboxRows=500`, `balance+expense=1000000.00` (**PASS**) |
| `python_fastapi_asgi` (`/api/py/health` + `/calculations/portfolio` + `/calculations/fno`) | 10 | 10 / 0 | 173.98 | 57.5/s | 132.31 | 172.72 | 172.72 | All HTTP 200 OK (**PASS**) |
| `python_fastapi_asgi` | 100 | 100 / 0 | 400.67 | 249.6/s | 316.38 | 394.92 | 397.84 | All HTTP 200 OK (**PASS**) |
| `python_fastapi_asgi` | 1,000 | 1,000 / 0 | 4,357.88 | 229.5/s | 3,707.42 | 4,086.11 | 4,130.18 | All HTTP 200 OK (**PASS**) |
| `hosted_next_health_readonly` (`arthax.vercel.app/api/health`) | 10 | 10 / 0 | 473.19 | 21.1/s | 368.70 | 444.68 | 444.68 | Bounded read-only live HTTP 200 OK |
| `hosted_next_health_readonly` | 50 | 50 / 0 | 755.24 | 66.2/s | 310.64 | 678.20 | 751.49 | Bounded read-only live HTTP 200 OK (repeated burst triggers Upstash 429 rate-limit as designed) |
| `hosted_py_health_readonly` (`arthax.vercel.app/api/py/health`) | 10 | 10 / 0 | 239.64 | 41.7/s | 150.16 | 239.61 | 239.61 | Bounded read-only live HTTP 200 OK |

### Honest Scope Distinction
- `10 / 100 / 1,000` atomic SQL and calculation concurrency measurements were executed locally against WASM PostgreSQL (`PGlite`), Node/V8 (`embeddedEngine.ts`), and FastAPI ASGI (`api.index:app`); hosted `10 / 25 / 50` concurrency is measured directly against Staging (`vpqsjvnfiilxxqpnfbqb`), while `100` / `1,000`-user sustained multi-tenant DDoS soak tests against hosted free/nano pools were deliberately omitted to avoid rate-limiting or disrupting shared platform infrastructure.

---

## 5. Authenticated Multi-Tenant Hosted Staging Benchmark (`scripts/runStagingLoadTest.ts`, 2026-12-18)

Executed against live Staging (`vpqsjvnfiilxxqpnfbqb.supabase.co`) after applying `20261218000003` (`70/70` migrations), interleaving real authenticated `STAGING_USER_A` and `STAGING_USER_B` JWT sessions across PostgREST `accounts`, `expenses`, `transaction_revisions`, `fn_reconcile_internal_transfers`, and continuous cross-tenant probes:

| Concurrency | Operations | Wall (ms) | Throughput | p50 (ms) | p95 (ms) | p99 (ms) | Avg (ms) | Errors | Cross-Tenant Leaks |
|---|---|---|---|---|---|---|---|---|---|
| 10 concurrent workers | 40 | 3,546.45 | 11.28 ops/s | 367.56 | 2,245.62 | 2,407.81 | 733.59 | 0 | 0 |
| 25 concurrent workers | 100 | 2,814.48 | 35.53 ops/s | 346.50 | 1,715.46 | 1,847.77 | 543.60 | 0 | 0 |
| 50 concurrent workers | 200 | 2,700.34 | 74.06 ops/s | 296.01 | 1,249.54 | 1,569.26 | 400.30 | 0 | 0 |

*(Not covered by this hosted Staging run: 1,000-user hosted soak saturation and Vercel serverless origin cold-start bursts.)*
