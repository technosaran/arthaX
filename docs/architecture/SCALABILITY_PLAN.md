# ArthaX — Performance & Scalability Plan

**Updated:** 2026-12-18  
**Evidence:** [PERFORMANCE_REPORT.md](../audit/PERFORMANCE_REPORT.md), [runConcurrencyBenchmark.ts](file:///c:/Users/saran/Desktop/arthaX/scripts/runConcurrencyBenchmark.ts)

---

## 1. Measured Latency & Concurrency Profile (2026-12-18)

- **Controlled Local `10 / 100 / 1,000` Benchmarks:**
  - **TypeScript Embedded Engines:** `1,000` concurrent multi-domain calculations (`Portfolio + NetWorth + Tax + F&O`) completed in `74.41 ms` (`13,439.2 ops/s`, `p50=0.06ms`, `p95=0.11ms`, `p99=0.21ms`, `0` errors).
  - **PostgreSQL Atomic RPC & Outbox Dedup (PGlite WASM):** `1,000` concurrent queued ops (`fn_enqueue_outbox_jobs` 50% dedup + `fn_update_expense_atomic`) completed in `613.67 ms` (`1,629.5 ops/s`, `p50=431.99ms`, `p95=594.34ms`, `0` errors, `outboxRows=500`, `balance+expense=1000000.00`).
  - **Python FastAPI ASGI (`api.index:app`):** `1,000` concurrent async HTTP requests across `/api/py/health`, `/api/py/calculations/portfolio`, `/api/py/calculations/fno` completed in `4,357.88 ms` (`229.5 req/s`, `p50=3,707.42ms`, `p95=4,086.11ms`, `0` errors when remote `.env.local` audit/Redis sinks are isolated).
- **Bounded Hosted Production Probes (`https://arthax.vercel.app`):**
  - `/api/health`: `10` GETs (`p50=368.70ms`, `p95=444.68ms`) and `50` GETs (`p50=310.64ms`, `p95=678.20ms`, `66.2 req/s`), `100%` HTTP `200 OK` within fresh rate-limit window; subsequent immediate bursts trigger `429` via Upstash Redis IP limiter as designed.
  - `/api/py/health`: `10` GETs (`p50=150.16ms`, `p95=239.61ms`, `41.7 req/s`, `10/10` `200 OK`).
- **Authenticated Multi-Tenant Hosted Staging Benchmark (`vpqsjvnfiilxxqpnfbqb.supabase.co`, `scripts/runStagingLoadTest.ts`, 2026-12-18):**
  - Executed `340` concurrent authenticated operations interleaving `STAGING_USER_A` and `STAGING_USER_B` across `accounts`, `expenses`, `transaction_revisions`, `fn_reconcile_internal_transfers`, and continuous cross-tenant probes:
    - **10 concurrent workers (40 ops):** `11.28 ops/s`, `p50=367.56ms`, `p95=2245.62ms`, `p99=2407.81ms`, `0` errors, `0` cross-tenant leaks.
    - **25 concurrent workers (100 ops):** `35.53 ops/s`, `p50=346.50ms`, `p95=1715.46ms`, `p99=1847.77ms`, `0` errors, `0` cross-tenant leaks.
    - **50 concurrent workers (200 ops):** `74.06 ops/s`, `p50=296.01ms`, `p95=1249.54ms`, `p99=1569.26ms`, `0` errors, `0` cross-tenant leaks.
  - **Honest Scope:** Verifies live hosted Supabase PostgreSQL + PostgREST + RLS + `SECURITY DEFINER` RPC behavior up to `50` concurrent tenants; `1,000`-user hosted Vercel/Supabase soak testing remains bounded locally (`PGlite` / `ASGI`) until a dedicated paid staging pool is provisioned.

---

## 2. Bottlenecks & Prioritized Scalability Roadmap

| Priority | Identified Bottleneck | Current Mitigation | Planned Action When Needed |
|---|---|---|---|
| **P1** | **Unisolated Sync Audit / Connection Exhaustion at Burst** | Async `ThreadPoolExecutor(max_workers=2)` + serverless Supavisor pooling | Move calculation audit burst writes in Vercel/Render to batched Redis stream flush if >500 calcs/min sustained. |
| **P2** | **Monolithic Client Components (`SettingsSection.tsx` 4,762L)** | Dynamic/conditional rendering inside tabs | Split per-tab subcomponents with `React.lazy` & move 20 direct browser Supabase calls behind BFF APIs. |
| **P2** | **PDF & OCR Serverless Cold-Start / Memory** | MuPDF `release_pdf_memory()`, 4-page / 110 DPI cap, Render worker | Route heavy image PDFs strictly to dedicated container worker (`RENDER_BACKEND_URL`). |
| **P3** | **Large Table Scans (`canonical_transactions`, `financial_audit_logs`)** | Composite cursor indexes (`20261207120000`) & pruning RPC | Range partition by `created_at` year and add read-only dashboard summary materialized views only after table sizes exceed millions of rows. |
