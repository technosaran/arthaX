# Architecture & Technology Recommendations

ArthaX should remain grounded in its current 3-language stack (**TypeScript, Python, and SQL**) unless benchmark bottlenecks justify anything else, with zero LLM involvement inside deterministic financial arithmetic.

---

## 1. Technology Evaluation Matrix (Prompt Section 12)

### 1. OpenTelemetry (Distributed Tracing)
1. **Why it is needed:** Traces a single user request across Next.js route handlers (`src/app/api/**`), external Python analytics/ingestion calls (`/api/py/*` or Render fallback), Redis cache lookups, and Supabase RPCs with correlated trace IDs.
2. **Existing problem it solves:** Currently, diagnosing tail latency across Gmail batch PDF sync, Render cold-start wakeups, and fallback TS calculation switches relies on ad-hoc console logs without end-to-end span waterfall timing.
3. **Integration complexity:** Low–Medium (Node SDK + `@opentelemetry/instrumentation-http` + Python `opentelemetry-instrumentation-fastapi`, exporting OTLP to a free tier backend or stdout/Sentry OTel bridge — `@sentry/nextjs` is already in `package.json`).
4. **Cost:** \$0 using open-source OTel exporters + existing Sentry/self-hosted collector free tier.
5. **Timing:** **Can wait for P2**, prioritize right after core stabilization for production cron/sync latency profiling.

### 2. Hypothesis (Property-Based Financial Testing)
1. **Why it is needed:** Verifies algebraic financial invariants (conservation of lots, non-negative FIFO cost basis, XIRR monotonicity/convergence bounds, Decimal rounding invariance) across thousands of randomized edge cases rather than hand-picked examples.
2. **Existing problem it solves:** Catching obscure boundary conditions in multi-split, negative-flow, zero-cost, and irregular-date portfolios that example tests miss.
3. **Integration complexity:** Already integrated (`hypothesis-6.170.43` observed active in `npm run test:py` inside `calculation_engine/testing/`).
4. **Cost:** \$0 (MIT-licensed Python library).
5. **Timing:** **Already active; expand P1/P2 coverage** to bank adapter fuzzing and transfer matching invariants.

### 3. QuantLib
1. **Why it is needed:** Institutional fixed-income yield curves, bond accrued interest/YTM day-count conventions (ACT/365, 30/360), and exotic/American option binomial lattice pricing.
2. **Existing problem it solves:** Replacing hand-rolled Black-Scholes / approximate bond coupon math if complex multi-leg American options or dirty-price government bond schedules are added.
3. **Integration complexity:** High — heavy C++ native wheel (`QuantLib` binary size exceeds comfortable Vercel Python Serverless limits and requires matching manylinux/Windows compilation targets).
4. **Cost:** \$0 license, high deployment bundle/cold-start overhead on serverless Python.
5. **Timing:** **Can wait (defer until institutional fixed-income / American option pricing becomes a product requirement)**. ArthaX's current `fno_engine.py` BSM + `src/utils/fnoCalculations.ts` is lightweight and accurate for European-style NIFTY/BANKNIFTY index options and retail bond tracking.

### 4. Polars
1. **Why it is needed:** Multi-threaded Arrow columnar aggregation for massive ledger exports or multi-year tick/backtest datasets.
2. **Existing problem it solves:** Slow Python loop aggregations if a single user ingests 100k+ brokerage trades/transactions simultaneously.
3. **Integration complexity:** Low in Python, Medium in deployment (adds Rust binary wheel to `requirements.txt` / Vercel Python function slug limits).
4. **Cost:** \$0 (MIT license), ~40–60MB serverless footprint cost.
5. **Timing:** **Can wait (P2/P3)**. Personal finance workloads (typically hundreds to a few thousand rows per user) run fast in `Decimal` Python and SQL aggregations; adding Polars now increases Vercel serverless packaging risk without a measured bottleneck.

### 5. Docling
1. **Why it is needed:** Layout-aware table/OCR reconstruction for complex multi-column scanned brokerage statements and irregular bank PDFs.
2. **Existing problem it solves:** Brittleness in coordinate/regex heuristics (`sbi_adapter.py`, `generic_pdf_adapter.py`) on scanned or non-standard tabular PDFs.
3. **Integration complexity:** High on Vercel Serverless (pulls PyTorch / Transformer OCR models far exceeding Vercel's serverless bundle size; best hosted asynchronously on the optional worker container / `Dockerfile` if enabled).
4. **Cost:** \$0 OSS library, significant RAM/CPU worker cost if self-hosted.
5. **Timing:** **Can wait (P2/P3)**. Current hardened PyMuPDF (`pymupdf==2.2`) deterministic adapters + running-balance reconciliation cover structured digital bank e-statements cleanly within serverless limits.

### 6. PostgreSQL `pg_stat_statements`
1. **Why it is needed:** Empirical query latency, buffer-hit ratio, and sequential scan identification in Supabase Postgres.
2. **Existing problem it solves:** Eliminates guesswork around slow RLS policy scans, missing foreign-key indexes, or expensive RPC loops before adding indexes or rewriting SQL.
3. **Integration complexity:** Low (built-in Supabase extension, inspectable from Supabase SQL Dashboard without application changes).
4. **Cost:** \$0 (included in PostgreSQL / Supabase).
5. **Timing:** **Adopt immediately operationally (P1/P2)** alongside the 5 FK indexes added in `20261217000004_forensic_audit_remediations.sql`.

### 7. Strict Pydantic Schemas + Generated TypeScript API Types
1. **Why it is needed:** Eliminates runtime schema drift and string/field mismatches between Python FastAPI (`pydantic==2.14.4`), Next.js `zod` routes (`zod==4.6.7`), Web UI, and Mobile.
2. **Existing problem it solves:** Prevents silent mismatches such as field-name divergence (`realized_pnl` vs `realizedPnl`, `"Switch Out"` vs `"SWITCH_OUT"`) or TS helper fallback drift from Python specs.
3. **Integration complexity:** Low–Medium (`openapi-typescript` generated from FastAPI `/openapi.json` plus already-configured `npm run db:types` for Supabase).
4. **Cost:** \$0.
5. **Timing:** **High-value P2 priority** — generate shared contracts from FastAPI OpenAPI schema and enforce CI freshness check in `.github/workflows/ci.yml`.

### 8. Immutable Financial Ledger & Audit History
1. **Why it is needed:** Guarantees every statement ingestion, transfer link, manual edit, refund adjustment, and quarantine resolution produces an append-only audit trail (`canonical_transactions`, ingestion metadata, `audit_logs`) with reproducible balances.
2. **Existing problem it solves:** Prevents silent overwrites, orphaned deletions (as remediated in `fn_delete_account_atomic`), and untraceable discrepancy overrides.
3. **Integration complexity:** Medium (ArthaX already possesses `canonical_transactions`, statement ingestion batch tracking, and atomic RPCs; full event-sourced reversal entries vs mutable `UPDATE` on historical expenses can be deepened incrementally).
4. **Cost:** \$0 (standard PostgreSQL triggers/append-only tables).
5. **Timing:** **Continue strengthening now/P1–P2** (already strengthened via atomic RPC remediations in `20261217000004`).

---

## 2. Prioritized Architectural Roadmap
1. **P1 (Immediate post-push):** Apply `20261217000004_forensic_audit_remediations.sql` via `supabase_migrations.yml` and review `pg_stat_statements` top queries.
2. **P2 (Next engineering milestone):** Generate TypeScript client/response types from FastAPI OpenAPI JSON + keep `src/types/database.types.ts` CI-verified; trim duplicate math helpers between `src/lib/engine/embeddedEngine.ts` and mobile `afceCore.ts` by extracting a shared TS core package or shared parity test vectors; gradually resolve remaining `react-hooks/set-state-in-effect` and `no-explicit-any` lint warnings.
3. **P2/P3 (Observability & Scale):** Wire lightweight OpenTelemetry spans across Next.js API proxy -> Python service -> Supabase, and evaluate background worker containers only if Docling OCR is introduced for scanned PDFs.
