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

## 4. Scalability Limitations (Honest Assessment)

- **10 / 100 / 1,000 Concurrent User Load Testing:** Full hosted multi-user concurrency load tests against production Vercel + Supabase Free/Pro tiers were **not** executed in this session (avoiding load-induced disruption or quota exhaustion on live endpoints). Scalability claims beyond single-process benchmarks and PGlite tests require dedicated load testing against Staging (`arthaX-staging`) with explicit throughput targets.
