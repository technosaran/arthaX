# ArthaX — Production & Repository Verification Review

**Verified Deployed Production Commit:** `ff46d6251f49f21004d4de3a2b258a47db7a2c02` (`ff46d62`, 2026-11-30)
**Current Repository HEAD (Unverified in Live Production):** `96bf097e2cd599b01258433976f1d9d34d439c72` (`96bf097`, 2026-12-13 — **29 commits** ahead of `ff46d62`)
**Original Audited Production Commit:** `1eb690f0770d86b53914b5d0e894b7077afee99c` (`1eb690f`)
**Production URL:** [arthax.vercel.app](https://arthax.vercel.app) (last verified Ready at `ff46d62`)
**Verified Applied Migrations (2026-11-30):** `20261130000012`–`20261130000014` (`20261202000000`–`20261213000000` exist in repo only; live DB status unverified)
**Verdict:** **`PRODUCTION AT ff46d62 VERIFIED WITH CONDITIONS; REPO HEAD 96bf097 STATICALLY AUDITED (NOT CONFIRMED IN PRODUCTION)`**

> **History Reconciliation Note (Finding #6):** Earlier audit documents recorded `ff46d62` (2026-11-30) as the verified deployed production state. Since `ff46d62`, **29 additional commits** (`5d1161e` through `96bf097`) and **10 database migrations** (`20261202000000`–`20261213000000`) landed in the repository. **Do not treat `96bf097` as verified in live production** until Vercel deployment status and Supabase migration state are explicitly confirmed.

---

## Executive Summary (Historical `1eb690f` -> `ff46d62` Baseline)

Inspection of commit `1eb690f` and the production Supabase project (`<redacted-supabase-project-ref>`) confirmed that prior high-risk remediations—including `20261130000010` and `20261130000011_harden_statement_dedup_in_sql.sql` (SQL SHA-256 `dedup_hash`, fail-closed rate limiting, workspace wipe verification, and outbox worker fixes)—were applied and active in production.

The `ff46d62` verification pass identified and resolved four gaps:
1. **P0 — Statement Ingestion RPC Response Correctness:** `src/app/api/v1/statements/upload/route.ts` fixed to explicitly inspect `success`, `blocked`, and `duplicate`, returning HTTP `422` without creating accounts or ledger records when `blocked: true`.
2. **P1 — Production Schema Reconciliation:** Added `supabase/migrations/20261130000012_reconcile_schema_and_cleanup_overloads.sql` (`net_worth_snapshots`, `user_classification_rules`) and updated `src/types/database.types.ts`.
3. **P1 — Obsolete `SECURITY DEFINER` Overload Cleanup:** Dropped unused 7-arg `fn_record_expense_atomic` and 6-arg `fn_record_income_atomic` overloads, revoked `anon` on `fn_guard_mf_provenance()`, and added `pg_temp` to `search_path` on 3-arg balance helpers.
4. **P1 — Gmail Statement Ingestion Atomicity:** Updated `src/utils/gmail.ts` (`syncUserGmailStatements`) to ingest eligible statements via `fn_ingest_bank_statement_atomic`.

---

## Evidence Classification (Strict Separation)

### 1. Live Database & Deployment Verification (2026-11-30 Baseline at `ff46d62`)
- **Production Deployment:** Commit `ff46d62` was confirmed pushed to `main` with Vercel deployment `<redacted-deployment-id>` reporting **Ready** at [arthax.vercel.app](https://arthax.vercel.app).
- **Migration History (`<redacted-supabase-project-ref>`):** `20261130000010`–`20261130000014` confirmed applied (`supabase migration list --linked`).
- **Live Encryption Envelope Check:** Non-destructive prefix counts confirmed **11 / 11 non-null sensitive credentials** (`zerodha_integrations.api_secret` [3/3], `zerodha_integrations.access_token` [3/3], `binance_integrations.api_secret` [1/1], `gmail_integrations.refresh_token_encrypted` [1/1], `statement_password_hints.encrypted_secret` [3/3]) use `enc:v1:` envelopes (`0` plaintext rows).
- **Automated Test Gates at `ff46d62`:** `npm test -- --maxWorkers=4` (**620 tests passed across 86 files**), `npm run test:py` (**189 passed**, 1 Starlette deprecation warning), `npm run typecheck`, `npm run lint`, and `npm run build` passed.

---

## Follow-Up Static & History Reconciliation Audit (2026-12-13, Repo HEAD `96bf097`)

This pass inspected repository HEAD `96bf097` read-only across calculation modules, routing config, Next.js API routes, Supabase migrations, auth/OAuth, and QA tooling (no live production/DB queries were executed in this pass).

### 1. Repository Drift (`ff46d62` -> `96bf097`, 29 Commits) — Finding #6
- `git rev-list --count ff46d62..96bf097` = **29 commits**, adding:
  - **10 SQL migrations (`20261202000000`–`20261213000000`)**:
    - `20261202000000`: Tightened RLS on internal control tables (`idempotency_keys`, `job_outbox`, `statement_attachment_jobs`) to `SELECT`-only for `authenticated`; dropped `default_user` defaults on reconciled tables; added `p_user_id <> 'default_user'` guards to atomic RPCs; added `fn_release_api_idempotency` and `fn_update_income_atomic`.
    - `20261206000000`: Fixed `public.handle_new_user()` auth signup trigger broken by `20261202000000` (removed nonexistent `currency`/`tax_regime` column references, restored `name` and `'Liquid Cash'` default account, revoked `PUBLIC`/`anon` execute).
    - `20261206120000`, `20261206130000`, `20261206140000`, `20261207000000`: Investment ingestion reconciliation (`investment_statements` table with RLS, quarantine/approval, conflict guards, blocked re-ingestion).
    - `20261207120000`: Scalability indexes, locks, and operational table pruning.
    - `20261210000000`: Idempotent creation of `bond_holdings`, `bond_transactions`, `binance_integrations`, `crypto_holdings`, and `crypto_trades` with RLS enabled and user-scoped policies; dropped remaining `'default_user'` defaults; added `fn_delete_bank_statement_atomic`.
    - `20261213000000`: Split transactions, refund offsets, `excluded_from_cashflow`, and credit-card metadata columns/check constraints on `accounts` and `expenses`.
  - **Application & Python updates**: `514e336` (`VERCEL_AUTOMATION_BYPASS_SECRET` forwarding), `ba81061`/`b1be9d7`/`3b78e4f` (CAS PDF & broker CSV ingestion, AMFI/PAN verification), `c1cfe23` (`vercel.json` `outbox-worker` 15m schedule), `3ec99c0` (`requirements.txt`, `scripts/runPython.mjs`, venv auto-spawn, SSL cert fallback), `9c852f9`/`6183d02` (hybrid ML classifier, 6M RAG, Holt forecast, per-merchant anomalies), `c6bf786` (splits, refunds, CC metrics, merchants), and `96bf097` (a11y/contrast fixes, Resend email alerts, `scripts/qaFullFlowCheck.ts`, brand icons).
- **Live Status**: None of the 29 post-`ff46d62` commits or 10 migrations are confirmed deployed/applied in production.

### 2. Calculation Engine & Tax Documentation Reconciliation — Finding #3
- Reconciled `docs/FINANCIAL_CALCULATION_ENGINE.md` against `calculation_engine/modules/tax_engine.py`, `networth_engine.py`, `portfolio_engine.py`, `investment_engine.py`, `expense_engine.py`, `income_engine.py`, `budget_engine.py`, `reconciliation_engine.py`, `core/precision.py`, and `calculation_routes.py`.
- Confirmed `tax_engine.py` and `src/utils/taxRules.ts` implement versioned rules from `2024-2025` through `2027-2028` (`LATEST_STATUTORY_AY = "2027-2028"`, `BUDGET_2026_NEW_REGIME` under Income-tax Act, 2025 & Union Budget 2026), Sec 50AA date-aware holding rules, AMFI/RTA provenance checks, incomplete FIFO lot quarantine, and dynamic disclaimers, and added explicit documentation that tax assumptions require independent legislative verification.
- Observed open code-level discrepancies at `96bf097` (documented in `REMAINING_RISKS.md` `R-10`):
  - `networth_engine.py` and `calculation_routes.py` fall back to `84.50` USD/INR, whereas `src/lib/engine/embeddedEngine.ts` and `src/lib/backend/marketValuation.ts` fall back to `85.5`.
  - `investment_engine.py` includes unrealized + realized + dividends in `total_absolute_return` while computing `total_return_percent` and `is_profit` from `total_unrealized_pnl` only.
  - `portfolio_engine.py` calculates `total_pnl = final_portfolio_value - total_invested` over open holdings separately from `realized_pnl`, `dividends_interest`, and `total_charges`.

### 3. Python Routing & Serverless Configuration — Finding #4
Static inspection of `vercel.json`, `next.config.ts`, `api/index.py`, `python_service/main.py`, `src/utils/pythonService.ts`, and callers established:
- **Vercel Production Rewrite (`vercel.json`)**:
  - `regions: ["bom1"]`, `rewrites: [{ "source": "/api/py/(.*)", "destination": "/api/index.py" }]`, `functions: { "api/index.py": { "maxDuration": 60 } }`.
  - Four cron schedules (`daily-automation`, `zerodha-post-market-sync`, `outbox-worker` `*/15 * * * *`, `gmail-periodic-sync`).
- **Next.js Rewrite (`next.config.ts`)**:
  - Rewrites `/api/py/:path*`, `/docs`, and `/openapi.json` to `http://127.0.0.1:8000/api/py/*` **only** when `NODE_ENV === "development"`; returns `[]` in production.
- **FastAPI Entrypoint (`api/index.py` & `calculation_engine/api/calculation_routes.py`)**:
  - Exposes `/api/py/health`, `/api/py/forecast/runway`, `/api/py/categorize`, `/api/py/analytics/anomalies`, `/api/py/analytics/recurring-predict`, `/api/py/analytics/tax`, and mounts `calculation_router` at `""`, `"/api"`, and `"/api/py"` (`/api/py/calculations/*`, `/api/py/statements/parse`, `/api/py/transactions/classify`, `/api/py/investments/parse-statement`, `/api/py/statements/gmail/sync`).
  - `is_production_env()` disables docs/OpenAPI and disables `development_bypass` in `calculation_engine/api/auth.py` whenever `NODE_ENV=production`, `VERCEL`, or `VERCEL_ENV` is set.
- **Server-to-Server Callers (`src/utils/pythonService.ts`)**:
  - `getPythonServiceUrl()` resolves `PYTHON_BACKEND_URL || PYTHON_SERVICE_URL`; in production/Vercel falls back to a vetted HTTPS origin (`arthax.vercel.app`, `arthax.technosaran.me`, `*.arthax.app`, `VERCEL_URL`, `NEXT_PUBLIC_APP_URL`); in local dev defaults to `http://127.0.0.1:8000` (with auto-spawn of `python_service/main.py` disabled in production).
  - Forwards `X-Internal-Service-Key`, HMAC-signed `X-Service-Delegation-Token`, `X-User-Id`, and `x-vercel-protection-bypass` (`VERCEL_AUTOMATION_BYPASS_SECRET` from commit `514e336`).
  - **Fallback & Health Masking**:
    - `src/app/api/health/route.ts` calls `GET /api/py/health` (4s timeout) and catches network errors as `{ status: "configured" }` rather than `"unhealthy"`.
    - `src/app/api/v1/calculations/[...path]/route.ts` enforces a `2500ms` POST timeout and silently serves `embeddedEngine.ts` (`_engine: "ts_embedded_fallback"`) on 5xx/timeout/network failure for 7 routes (`networth`, `tax/regimes`, `forecast/runway`, `analytics/anomalies`, `analytics/recurring-predict`, `budget`, `portfolio`), and returns a static TS health payload for `GET /api/v1/calculations/health` on error.
    - `src/app/api/v1/statements/upload/route.ts`, `src/app/api/v1/investments/statements/upload/route.ts`, and `src/utils/gmail.ts` have **no** TS fallback and fail closed (`503`/failed job) if `/api/py/*` is unreachable or misconfigured; direct Vercel serverless uploads enforce a `3.2MB` file cap (when `VERCEL` is set without `PYTHON_BACKEND_URL`/`PYTHON_SERVICE_URL`).
    - `src/app/api/v1/analytics/tax/route.ts` runs entirely in TypeScript (`src/utils/taxRules.ts`), not via Python.

### 4. Auth, OAuth & QA/Demo Login Investigation — Findings #7 & #8
- **Next.js Web Auth (`src/app/login/LoginClient.tsx`, `src/app/auth/callback/route.ts`, `src/utils/supabase/middleware.ts`, `src/utils/auth.ts`)**:
  - Supports **only** Supabase email/password (`signInWithPassword`, `signUp`, `resetPasswordForEmail`) and Google OAuth (`signInWithOAuth` with `gmail.readonly` offline scope, PKCE exchange in `/auth/callback`, `getTrustedOrigin` host validation, and encrypted Google provider token storage in `gmail_integrations`).
  - `getAuthenticatedUser()` validates explicit Bearer tokens before cookies (never falling back from invalid Bearer to cookie).
  - **No synthetic/demo login button, demo user, or auth bypass exists in the Next.js web app or Next.js API routes.**
- **QA E2E Script (`scripts/qaFullFlowCheck.ts`, `npm run qa:e2e`, commit `96bf097`)**:
  - CLI verification script requiring `SUPABASE_SERVICE_ROLE_KEY`, `NEXT_PUBLIC_SUPABASE_URL`, and `NEXT_PUBLIC_SUPABASE_ANON_KEY`.
  - Dynamically provisions an isolated ephemeral user (`qa-e2e-<timestamp>@arthax.test`) via `supabaseAdmin.auth.admin.createUser`, seeds accounts/income/expenses/budgets/goals/investments, obtains a real Supabase JWT via `anonClient.auth.signInWithPassword`, asserts `/api/v1/*` endpoints against `QA_BASE_URL` (default `http://127.0.0.1:3005`), and deletes all seeded rows and the auth user afterward (printing ephemeral credentials only when `--keep-user` is passed).
- **Mobile App Demo Mode (`mobile/src/context/AuthContext.tsx`, `mobile/src/screens/auth/LoginScreen.tsx`, `mobile/src/api/financialServiceCore.ts`)**:
  - The Expo/React Native mobile client provides an offline/local `"Explore Demo Mode"` (`enterDemoMode`, persisted in `AsyncStorage` key `@arthax_demo_mode`), which returns static `fallback*` fixtures in-memory (`user_id: 'demo-user'`) without making authenticated requests to Supabase or production Next.js APIs.

---

## Unverified Assumptions (Require Authorized Live Execution)
1. **Live Production Deployment & Migration Alignment (`96bf097` vs `ff46d62`):** Confirm which commit is live on Vercel and whether migrations `20261202000000`–`20261213000000` are applied on `<redacted-supabase-project-ref>`.
2. **Production Python Routing (`/api/py/*`):** Smoke-test `/api/py/health` and Python-backed endpoints on Vercel (verifying `pymupdf`/`numpy` serverless cold start, `VERCEL_AUTOMATION_BYPASS_SECRET`, and `INTERNAL_SERVICE_KEY`/`SERVICE_DELEGATION_SECRET`/`SUPABASE_JWT_SECRET` without TS fallback masking).
3. **Live Key Lineage of Existing `enc:v1:` Rows:** Runtime decryption check for legacy keys (`R-06`).
4. **Statutory Tax Verification (AY 2027–28):** Independent tax-counsel/gazetted review (`R-04`).
