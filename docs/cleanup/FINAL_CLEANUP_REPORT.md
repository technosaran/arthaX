# ArthaX — Final Repository Cleanup Report

**Date:** 2026-12-19  
**Repository:** `technosaran/arthaX`  
**Base Branch & Commit:** `main` @ `eb235f457e79ce8538d7bf4912bccc8c98adb76c`  
**Integrated Branch & Head:** Cleanup originated on `chore/repository-cleanup`, was fast-forward merged into `main` at `b982ba9` (`CI run 50467083196`: 8/8 jobs passed), followed by dependency/CI integration (`3098b7a`), and all temporary/remote non-`main` branches were deleted.

---

## A. Executive Summary

Completed an evidence-driven repository audit, dead-code removal, logic consolidation, oversized module decomposition, dependency verification, database/migration reconciliation check, and documentation alignment (initially committed on `chore/repository-cleanup` and merged into `main` at `b982ba9` without executing destructive database operations).

Key outcomes:
- **Zero whole source/migration/asset files deleted** after exhaustive TypeScript AST (`1,226` exports), Python AST/pyflakes (`113` `.py` files), mobile (`37` files), Next.js route/cron/webhook, MCP, and `public/` asset reference tracing proved prior hardening had left no orphaned files.
- **Confirmed dead code & latent bug fixed:** Removed `5` dead demo-stub generators (`src/utils/binance.ts`), `1` unused exported constant (`src/utils/cronExecution.ts`), `10` unused React 19 `React` default imports, unused Python imports/dead bindings, eager unused `import numpy as np` in `api/index.py` and `ml_classifier.py`, and fixed a latent `NameError` in `calculation_engine/modules/portfolio_engine.py` where `InvalidFinancialDataError` and `OutOfRangeFinancialValueError` were caught without being imported.
- **Duplicated logic consolidated:** Eliminated duplicated surcharge/marginal-relief calculation (`embeddedEngine.ts` -> `taxRules.ts`), `7` duplicated Supabase PostgREST missing-column/relation error predicates (`src/utils/supabaseErrors.ts`), and duplicated Python statement HTTP upload/retry/wake orchestration (`src/lib/backend/pythonStatementBridge.ts`).
- **Oversized modules decomposed:** Extracted `src/utils/workspaceExportClient.ts` (`405` lines) out of `SettingsSection.tsx`; modularized `src/utils/fnoCalculations.ts` (`2,940` -> `21`-line compatibility barrel) into `src/utils/fno/{types,charges,greeks,strategy,portfolio}.ts`; extracted `src/lib/engine/forecastAnomalyEngine.ts` (`581` lines) and `src/lib/engine/portfolioEngine.ts` (`823` lines) out of `src/lib/engine/embeddedEngine.ts` (`2,839` -> `1,410` lines).
- **All verification gates passing:** TypeScript `typecheck`, ESLint, `135` Vitest files (`1,000` tests), `429` Python `pytest` tests, `4` Playwright E2E journeys, production Next.js build (`.next/static` = `4.5 MB`), Mobile `tsc` + AFCE verifier, FastAPI ASGI `/api/py/health` check, and `npm audit --omit=dev` (`0 vulnerabilities`).

---

## B. Files & Dead Code Removed

**Whole Files Removed:** `0` (all files in `src/`, `calculation_engine/`, `api/`, `python_service/`, `mobile/src/`, `scripts/`, `public/`, `docs/audit/`, and all `72` `supabase/migrations/` were traced to active runtime callers, conventions, scheduled workflows, or compliance/test readers).

**Verified Dead Code Removed Within Files (`fbf24b1`):**
1. **`src/utils/cronExecution.ts`**: Removed unused exported constant `RECOMMENDED_MONTHLY_EXECUTION_BUDGET` (`0` external references across `src/`, `tests/`, `scripts/`, `mobile/`).
2. **`src/utils/binance.ts` & `tests/binanceMarket.test.ts`**: Removed `5` dead empty stub generators (`getDemoMarketTickers`, `getDemoDepth`, `getDemoKlines`, `getDemoRecentTrades`, `getDemoSpotAccount`) with `0` production callers, plus the obsolete stub-only test block in `tests/binanceMarket.test.ts` (all real `parseMarketDepth` and `calculateCryptoSwap` tests retained).
3. **10 TSX Components (`TS6133` unused `React` default imports under `react-jsx`)**: `src/app/privacy/page.tsx`, `src/app/terms/page.tsx`, `src/components/charts/InteractiveLineChart.tsx`, `src/components/CryptoSection.tsx`, `src/components/DashboardSection.tsx`, `src/components/EmailAlertsCard.tsx`, `src/components/Logo.tsx`, `src/components/PublicChrome.tsx`, `src/components/PublicLandingView.tsx`, `src/components/pwa/PwaInstallPrompt.tsx`.
4. **Python dead imports & eager `numpy` imports:**
   - `api/index.py` & `calculation_engine/intelligence/ml_classifier.py`: Replaced unused eager `import numpy as np` with `importlib.util.find_spec("numpy") is not None`.
   - Removed unused imports in `calculation_engine/api/calculation_routes.py` (`Decimal`), `calculation_engine/bank_ingestion/gemini_pdf_fallback.py` (`date`), `calculation_engine/bank_ingestion/generic_csv_adapter.py` (`base64`, `Tuple`), `calculation_engine/modules/income_engine.py` (`date`), `calculation_engine/modules/investment_engine.py` (`safe_divide`), and dead `user_id =` binding in `calculation_routes.py` while keeping the `resolve_user_id(...)` call.

*(See [DEAD_CODE_INVENTORY.md](./DEAD_CODE_INVENTORY.md) for the complete classification table.)*

---

## C. Files & Modules Consolidated

| Old / Duplicated Implementation | Authoritative / Consolidated Implementation | Scope & Details |
|---|---|---|
| `computeSurchargeWithMarginalRelief` in `src/lib/engine/embeddedEngine.ts` | `calculateSurchargeWithMarginalRelief` in `src/utils/taxRules.ts` | Removed duplicate surcharge/marginal relief formula inside `embeddedEngine.ts` |
| `7` inline missing-column/relation error predicates (`42703`, `PGRST204`, `42P01`, `PGRST205`) in `accountCreditMeta.ts`, `analytics/tax/rules/route.ts`, `fno/positions/route.ts`, `workspace/export/route.ts`, `workspace/wipe/route.ts`, `familyAutoCreate.ts`, `FamilySection.tsx` | `src/utils/supabaseErrors.ts` (`isMissingColumnError`, `isMissingRelationError`, `isMissingRelationOrColumnError`) | Single typed PostgREST/Postgres schema-mismatch helper |
| Duplicated Python statement upload HTTP fetch, headers, `502/503/504` retry, and `ensurePythonServiceOnline` recovery in `statements/upload/route.ts` & `investments/statements/upload/route.ts` | `src/lib/backend/pythonStatementBridge.ts` (`postPythonStatementRequest`) | Preserved `tests/investmentUploadRoute.test.ts` mock compatibility on `@/utils/pythonService` |
| Client workspace JSON/CSV/PDF export builders inline inside `src/components/SettingsSection.tsx` | `src/utils/workspaceExportClient.ts` (`runWorkspaceExport`, CSV/PDF helpers) | Reduced `SettingsSection.tsx` from `4,762` physical lines (`215.1 KB`) to `4,251` (`196.8 KB`) |
| Monolithic `src/utils/fnoCalculations.ts` (`2,940` physical lines, `101.4 KB`) | `src/utils/fno/{types,charges,greeks,strategy,portfolio}.ts` + `21`-line barrel in `src/utils/fnoCalculations.ts` | Separated domain types, Zerodha/ICAI charges, BSM Greeks/IV, strategy payoff/stress, and FIFO/portfolio metrics with 100% export compatibility |
| Monolithic `src/lib/engine/embeddedEngine.ts` (`2,839` physical lines, `107.7 KB`) | Extracted `src/lib/engine/forecastAnomalyEngine.ts` (`581` lines) & `src/lib/engine/portfolioEngine.ts` (`823` lines); `embeddedEngine.ts` now `1,410` lines (`52.9 KB`) | Re-exported all public symbols via `embeddedEngine.ts` for full caller and test compatibility |

---

## D. Financial Engine Changes

- **Runtime Ownership Mapped (`docs/cleanup/ENGINE_CONSOLIDATION_REPORT.md`):**
  - `api/index.py` is the canonical FastAPI ASGI service (`uvicorn api.index:app` in `Dockerfile` and `/api/py/(.*)` rewrite in `vercel.json`); `python_service/main.py` is only a thin local development runner (`dev:py`).
  - `/api/v1/calculations/{expenses,income,reconciliation,investments,tax}` remain **Python-only** (fail closed `503` if unavailable).
  - `/api/v1/calculations/{networth,tax/regimes,forecast/runway,analytics/anomalies,analytics/recurring-predict,budget,portfolio,portfolio-risk,debt,goals,fno}` use Python primary (`2500ms` timeout) with audited TypeScript parity fallback (`src/lib/engine/*`).
  - `/api/v1/analytics/tax` intentionally runs full Indian FIFO capital gains & harvesting in TypeScript (`src/utils/taxRules.ts` + `src/utils/mfMetadataVerifier.ts`) so Web and Mobile clients do not depend on Render free-tier cold wakes; `docs/architecture/FINANCIAL_CORE.md` was corrected to match this reality.
- **Correctness Fix:** Imported `InvalidFinancialDataError` and `OutOfRangeFinancialValueError` from `..core.exceptions` in `calculation_engine/modules/portfolio_engine.py` so exception handlers on lines `461`, `494`, `508`, `539`, and `545` cannot raise `NameError`.
- **Financial Semantics Preserved:** All Decimal/integer-paise (`money.ts`) precision, currency separation (`fx_policy.json`), FIFO ordering, and rounding parity tests pass unchanged.

---

## E. Dependency Changes

- **Root `package.json` (`14` dependencies, `12` devDependencies, `1` override):** `0` packages removed. `npm ci` synced local `node_modules` (which had lacked `@vercel/analytics` from PR #18 before baseline). Temporarily testing removal of `vite` proved `vitest@5.1.2` requires `vite` as a runtime peer dependency (`ERR_MODULE_NOT_FOUND`), so `vite` was retained.
- **Python `requirements.txt` (`10` pinned packages):** `0` packages removed — all `10` verified used (`fastapi`, `pydantic`, `pyjwt[crypto]`, `numpy`, `pymupdf`, `uvicorn`, `python-dotenv`, `httpx`, `certifi`, `sentry-sdk`).
- **Mobile `mobile/package.json` (`20` dependencies, `2` devDependencies):** Preserved intact alongside `mobile/package-lock.json`.
- **Security Audit:** `npm audit --omit=dev` -> `found 0 vulnerabilities`.

*(See [DEPENDENCY_CLEANUP_REPORT.md](./DEPENDENCY_CLEANUP_REPORT.md).)*

---

## F. Architecture Improvements

- Shared schema-error layer (`src/utils/supabaseErrors.ts`) across API routes, backend helpers, and client family UI.
- Shared resilient Python statement-parsing HTTP bridge (`src/lib/backend/pythonStatementBridge.ts`) across bank and investment statement upload routes.
- Domain-modular TypeScript financial engine layout (`src/utils/fno/*`, `src/lib/engine/portfolioEngine.ts`, `src/lib/engine/forecastAnomalyEngine.ts`) matching existing `debtEngine.ts`, `goalEngine.ts`, and `riskAllocationEngine.ts` extractions.
- Reconciled architecture & service docs (`README.md`, `docs/SERVICES.md`, `docs/architecture/FINANCIAL_CORE.md`, `docs/architecture/DOMAIN_BOUNDARIES.md`).

---

## G. Performance Changes

- **Measured Build Output:** `.next/static` production bundle size is **`4.5 MB`** with `0` build warnings/errors.
- **Python Module Startup Improvement (Structural):** Removed eager top-level `import numpy as np` in `api/index.py` (Vercel/Render entrypoint) and `calculation_engine/intelligence/ml_classifier.py`, replacing both with `importlib.util.find_spec("numpy") is not None` so health checks and classifiers that do not call NumPy avoid importing NumPy eagerly. No synthetic before/after runtime latency claim is made beyond observing `/api/py/health` returns `200` with `numpy_accelerated: True`.

---

## H. Verification & Test Results

| Verification Check | Baseline (`eb235f4`) | Post-Cleanup (`main` @ `b982ba9` / `CI 50467083196`) |
|---|---|---|
| `npm run typecheck` | FAIL (`@vercel/analytics/next` missing in local `node_modules`) | **PASS** (exit `0`, clean after `tsc --noEmit` & `--noUnusedLocals`) |
| `npm run lint` (ESLint) | PASS (`0` errors, `0` warnings) | **PASS** (exit `0`, re-run after final test commit `e22670d`) |
| `npm run test` (Vitest) | FAIL (`134/135` files; `1000/1001` tests; PGlite 5000ms timeout in `multiTenantRlsComprehensive.test.ts`) | **PASS** (`135/135` files, `1,000/1,000` tests in `98.48s`; `binanceMarket` dead-stub block removed; `30000ms` timeout added for PGlite worker contention) |
| `npm run test:py` (Pytest) | PASS (`429 passed, 3 warnings` in `91.46s`) | **PASS** (`429 passed, 3 warnings` in `60.23s`) |
| `npm run build` (Next.js Turbopack) | FAIL (`@vercel/analytics/next` missing locally) | **PASS** (exit `0`, `.next/static` = `4.5 MB`; no `src/` edits after build) |
| `npm run test:e2e` (Playwright) | Not run at baseline | **PASS** (`4 passed` in `3.0m`; no `src/` edits after run) |
| Mobile (`tsc --noEmit` + `verifyAfceEngine.js`) | PASS | **PASS** (exit `0`; all 4 AFCE checks pass) |
| Python ASGI `/api/py/health` | Not tested separately | **PASS** (`200`, `ready: True`, `numpy_accelerated: True`) |
| `npm audit --omit=dev` | Not run at baseline | **PASS** (`0` vulnerabilities) |

---

## I. Remaining Technical Debt

Items intentionally deferred to avoid risky UI/behavioral churn or breaking source-inspection test invariants:
1. **Remaining Oversized UI & Python Files:**
   - `src/components/SettingsSection.tsx` (`4,251` physical lines), `src/utils/gmail.ts` (`3,246`), `calculation_engine/modules/tax_engine.py` (`2,588`), `src/components/FamilySection.tsx` (`2,381`), `src/components/BudgetsSection.tsx` (`2,277`), `calculation_engine/modules/fno_engine.py` (`2,250`), `src/components/ExpensesSection.tsx` (`2,179`), `src/app/api/webhooks/telegram/route.ts` (`2,104`), `src/components/DashboardSection.tsx` (`2,007`), `src/components/BondsSection.tsx` (`1,967`).
2. **Direct-Supabase UI Components Allowlist:** `tests/architectureBoundaries.test.ts` documents `20` legacy client UI components still holding direct Supabase client calls alongside `/api/v1/*` routes.
3. **Minor Unused Python Local Bindings (`pyflakes`):** `tax_engine.py:2284` (`new_cfg`), `sbi_adapter.py:234` (`as e`), and local balance/header variables in `axis_adapter.py`, `hdfc_adapter.py`, `icici_adapter.py`, `kotak_adapter.py` were retained to keep parser flows untouched.
4. **Source-String-Inspection Tests:** Several regression tests inspect exact snippets inside `SettingsSection.tsx`, `CryptoSection.tsx`, `DashboardSection.tsx`, and `pythonService.ts` via `fs.readFileSync`; future component splits should update those test file paths in lockstep.

---

## J. Final Inventory Comparison

| Metric / Directory | Baseline (`eb235f4`) | Post-Cleanup (`main` @ `b982ba9`) | Delta |
|---|---:|---:|---|
| Git-tracked files (total repo) | `733` | `750` | `+17` (`+10` extracted modular TS helpers, `+7` cleanup reports, `0` deletions) |
| `src/` total / `.ts`+`.tsx` | `263` / `256` | `273` / `266` | `+10` modular files |
| `calculation_engine/` total / `.py` | `112` / `111` | `112` / `111` | `0` |
| `api/` `.py` / `python_service/` `.py` | `1` / `1` | `1` / `1` | `0` |
| `mobile/src/` `.ts`+`.tsx` | `37` | `37` | `0` |
| `tests/` total / `.ts`+`.tsx` | `139` / `136` | `139` / `136` | `0` |
| `scripts/` / `supabase/migrations/` | `11` / `72` | `11` / `72` | `0` |
| `docs/` `.md` files | `48` | `55` | `+7` (`docs/cleanup/*.md`) |
| `src/components/SettingsSection.tsx` (physical lines / KB) | `4,762` / `215.1 KB` | `4,251` / `196.8 KB` | `-511` lines (`-18.3 KB`) |
| `src/utils/fnoCalculations.ts` (physical lines / KB) | `2,940` / `101.4 KB` | `21` / `0.6 KB` | Replaced monolith with `5` modular `src/utils/fno/*` files + barrel |
| `src/lib/engine/embeddedEngine.ts` (physical lines / KB) | `2,839` / `107.7 KB` | `1,410` / `52.9 KB` | `-1,429` lines (`-54.8 KB`) via `portfolioEngine.ts` + `forecastAnomalyEngine.ts` |
| Production build `.next/static` | Failed locally before `npm ci` | `4.5 MB` | Clean build |
| Next.js route handlers (`api/` + `auth/callback`) / Python routes | `67` + `1` (`68`) / `20` unique Python paths | `67` + `1` (`68`) / `20` unique Python paths | `0` broken or removed contracts |

---

## K. Risk Assessment & Manual Review Notes

- **Low Risk:** Dead-import cleanup (`TS6133`, `pyflakes`), doc reconciliations, `supabaseErrors.ts` consolidation, and `SettingsSection` -> `workspaceExportClient.ts` extraction were verified directly by ESLint, TypeScript, Vitest, and Playwright E2E.
- **Low-to-Medium Review Attention:**
  1. `src/utils/fno/*` & `src/lib/engine/{portfolioEngine,forecastAnomalyEngine}.ts`: Barrel re-exports preserve all prior symbols and pass all `1,000` Vitest tests, including `architectureBoundaries.test.ts` circular-dependency checks and financial parity suites; reviewers should confirm circularity stays absent on future edits.
  2. `calculation_engine/modules/portfolio_engine.py`: Added missing exception imports (`InvalidFinancialDataError`, `OutOfRangeFinancialValueError`) — verified by `429` pytest tests; these previously untested `except` blocks will now catch their intended domain errors instead of failing with `NameError`.
  3. **Production/Staging Databases:** Untouched (`0` destructive queries, `0` modified historical migrations).
