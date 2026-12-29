# ArthaX — Target & Implemented System Architecture

**Updated:** 2026-12-29  
**Architecture Style:** Modular Monolith across Web/BFF (Next.js), Authoritative Financial Engine (Python FastAPI), Companion Mobile (Expo React Native), and Row-Level-Secured PostgreSQL (Supabase) + Upstash Redis.

---

## 1. End-to-End Runtime Topology

```mermaid
flowchart TB
    subgraph Clients["Client Surfaces"]
        Web["Next.js 16.5.3 / React 19 Web App<br/>(Dynamic Tab Shell, TanStack Query, Accessible SVG Charts)"]
        Mobile["Expo 58 / React Native Mobile App<br/>(expo-secure-store + AppState Refresh + BFF Client)"]
        Telegram["Telegram Bot Webhook & MCP Clients"]
    end

    subgraph EdgeBFF["Web & API BFF Tier (Vercel bom1 / src/app/api/**)"]
        Proxy["src/proxy.ts<br/>(Per-Request CSP Nonce & Security Headers)"]
        ApiRouter["94 Route Handlers (201 Operations)<br/>createApiRoute() + CSRF + Step-Up Cookie + Zod"]
        Outbox["Outbox Worker & Crons<br/>(/api/v1/jobs/outbox, gmail/cron, zerodha/cron, automation/cron)"]
    end

    subgraph PyAFCE["Authoritative Calculation & Ingestion Tier"]
        VercelPy["Vercel Serverless Python (/api/py/* -> api/index.py)"]
        RenderPy["Render Docker FastAPI + Tesseract OCR<br/>(python_service/main.py + calculation_engine/)"]
    end

    subgraph DataPlane["Persistence & Distributed State"]
        SupaDB[("Supabase PostgreSQL 17<br/>81 SQL Migrations, 100% RLS, Immutable Double-Entry Ledger")]
        Redis[("Upstash Redis<br/>Versioned Cache-Aside, Fail-Closed Rate Limits, JTI & Ops Telemetry")]
    end

    Web --> Proxy --> ApiRouter
    Mobile --> ApiRouter
    Telegram --> ApiRouter
    ApiRouter -->|"Delegation JWT (Single-Use JTI)"| RenderPy
    ApiRouter -.->|"Serverless Fallback (No OCR)"| VercelPy
    ApiRouter --> SupaDB
    ApiRouter --> Redis
    Outbox --> SupaDB
    Outbox --> RenderPy
```

---

## 2. Subsystem Architecture

### 2.1 Web Frontend & BFF (`src/app/**`, `src/components/**`, `src/hooks/**`, `src/lib/backend/**`)
- **App Router Shell (`src/app/HomeClient.tsx`):** Dynamic-imports every feature tab (`next/dynamic`), wraps every section in `SectionErrorBoundary` (plus `src/app/error.tsx` and `src/app/global-error.tsx`), and isolates `WealthIntelligencePanel` behind `next/dynamic` so initial Dashboard bundle weight stays bounded.
- **Data Fetching & Caching (`src/hooks/usePortfolioQueries.ts`, `src/utils/apiClient.ts`):** Shared TanStack Query keys deduplicate `/api/v1/analytics`, `/api/v1/calculations/forecast/runway`, `/api/v1/automation/status`, and tax analysis queries across sibling panels. Transaction ledgers (`ExpensesSection`, `IncomeSection`, `LedgerSection`) use cursor pagination (`fetchTransactionsPage` / `fetchTransfersPage`, `limit: 100`) instead of eager 5,000-row fetches.
- **API Contract (`scripts/generateOpenApiSpec.mjs`, `scripts/openapi.arthax.json`):** Automated OpenAPI 3.1.0 scanner inspects all `src/app/api/**/route.ts` files (`94` route files / `94` paths / `201` operations / `0` empty routes) and emits standard `ApiSuccessEnvelope` / `ApiErrorEnvelope` and security scheme definitions (`bearerAuth`, `cookieAuth`, `cronSecret`, `adminKey`, `telegramWebhookSecret`).

### 2.2 Python Financial Calculation & Ingestion Engine (`api/index.py`, `calculation_engine/**`)
- **Dual Deployment:** `api/index.py` runs natively on Vercel Serverless (`maxDuration: 60` in `vercel.json`) for fast deterministic math and text-PDF/CSV parsing, while `Dockerfile` / `render.yaml` deploys the identical FastAPI app on Render (`singapore`) with `tesseract-ocr` + `tesseract-ocr-eng` for scanned PDF OCR.
- **Trust Boundary:** Next.js mints short-lived HMAC-SHA256 delegation JWTs with mandatory `jti` claims; `calculation_engine/api/auth.py` enforces fail-closed Redis `jti` replay protection in production, and `calculation_engine/api/rate_limit.py` enforces fail-closed Redis sliding-window throttling.
- **TypeScript Parity Fallback:** `src/app/api/v1/calculations/[...path]/route.ts` enforces a `2500ms` timeout and falls back cleanly to integer-paise TypeScript engines (`src/lib/engine/embeddedEngine.ts`) tagged `_engine: "ts_embedded_fallback"`. Statement parsers fail closed (`503`) rather than inventing fallback parses.

### 2.3 Database Tier (`supabase/migrations/`)
- **81 Versioned Migrations** (`20261111000000` through `20261229000002`), replayed end-to-end on clean PGlite in `tests/migrationReplayAndRls.test.ts`.
- **Double-Entry Core:** `ledger_accounts`, `ledger_journals`, `ledger_postings` with `DEFERRABLE INITIALLY DEFERRED` balance verification and `BEFORE UPDATE OR DELETE` immutability triggers (`fn_block_append_only_audit_mutation`).
- **Audit & Operations:** `transaction_revisions`, `security_events`, `reconciliation_issue_events`, `job_outbox`, `idempotency_keys`, `cron_execution_locks`, and `workspace_wipe_operations`.

### 2.4 Companion Mobile App (`mobile/**`)
- **Hardware-Backed Auth (`mobile/src/api/supabase.ts`, `mobile/src/context/AuthContext.tsx`):** Chunked `expo-secure-store` adapter (`1800`-char chunks, automatic migration from legacy `AsyncStorage`, fail-closed outside test runtime) with PKCE Google OAuth (`arthax://auth/callback`) and `AppState` foreground/background session refresh + recovery banner.
- **Hybrid Online/Offline Data (`mobile/src/api/webApiClientCore.ts`, `mobile/src/context/FinancialContext.tsx`):** Queries Next.js `/api/v1/*` BFF for live valuations (`/api/v1/analytics`), authoritative tax (`/api/v1/analytics/tax`), 1/3/5/10y wealth forecasts (`/api/v1/calculations/wealth-forecast`), notifications (`/api/v1/notifications`), reconciliation (`/api/v1/reconciliation/issues`), and security status/session revocation (`/api/v1/security/*`), with offline integer-paise `afceCore.ts` fallback.

### 2.5 Caching & Queueing (`Upstash Redis` + `job_outbox`)
- **Versioned Tenant Cache (`src/utils/tenantCache.ts`, `src/lib/backend/cacheInvalidation.ts`):** Single `MGET [verKey, curKey]` resolves tenant cache version atomically; mutations bump version namespaces (`tax`, `accounts`, `automation`, `analytics`, `loans`, `fixed_deposits`, `search`) and purge targeted keys.
- **Transactional Outbox (`src/utils/outboxWorker.ts`):** SQL `SKIP LOCKED` claims (`fn_claim_outbox_jobs`), lease recovery (`fn_recover_stale_outbox_jobs`), bounded per-user wave concurrency (`6`), exponential retry backoff (`fn_fail_outbox_job` -> `DEAD_LETTER`), and user retry API (`POST /api/v1/jobs/outbox`).

---

## 3. Architecture Evaluation: Polars / DuckDB / Rust / Arrow & OpenTelemetry

| Technology | Decision | Evidence-Backed Rationale |
| --- | --- | --- |
| **Polars / DuckDB / PyArrow** | **Deferred (Not Justified)** | Measured in `scripts/benchmarkCalculations.py` (`numpy 2.5.5`, `pyarrow 24.0.0`, `polars`/`duckdb` not installed): at **1,000 rows**, `NetWorthEngine` runs in `18.65 ms`, `RiskAllocationEngine` `42.63 ms`, `TaxEngine` FIFO `135.34 ms`, `CSV_DictReader` `6.62 ms`, `GoalPlanningEngine` (2,000 MC paths) `48.15 ms`; even at **10,000 rows**, `NetWorthEngine` is `154.28 ms` and `CSV_DictReader` is `61.18 ms` (peak `< 9.6 MB`). Per-user retail datasets rarely exceed 10k rows, financial tax/accounting requires base-10 `decimal.Decimal` (`ROUND_HALF_UP`) rather than Arrow `float64`, and adding Polars/DuckDB would push Vercel Serverless Python bundles over the `250 MB` limit and worsen cold-start latency. |
| **Rust Native Extensions** | **Deferred (Not Justified)** | TypeScript embedded engines already sustain `8,007.4 ops/s` at 1,000 concurrent calls (`124.89 ms` wall time in `scripts/runConcurrencyBenchmark.ts`), and NumPy already vectorizes Monte Carlo simulations (`48.15 ms` for 2,000 paths). The primary latency bottleneck is upstream database/market-API I/O and cold starts, not CPU loops. |
| **OpenTelemetry Collector** | **Deferred (Documented)** | Distributed tracing is covered without collector hosting overhead via `X-Request-Id` / `correlationId` propagation across Next.js (`src/utils/apiResponse.ts`, `src/utils/logger.ts`) and FastAPI (`api/index.py`), Sentry SDK (`@sentry/nextjs` + `sentry_init.py`) with PII scrubbing, and durable Upstash Redis operational counters (`src/lib/backend/durableTelemetry.ts`). Revisit only if services split across >3 independent network hops. |
