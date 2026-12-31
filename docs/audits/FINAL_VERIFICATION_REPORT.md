# ArthaX — Final Architecture Consolidation & Verification Report

**Report Date:** 31 December 2026  
**Previous Base Snapshot:** `fe393114` -> **Committed Consolidation:** `229d9b87989416d40737db829564035c7e8e8230` -> **Post-Consolidation Hardening:** `a8587d614895f53040ada0288f56545c2c7051c6` + local Gitleaks/Mobile Outage fixes (awaiting push authorization)  
**Target State:** Single-Authority Python AFCE Engine (`calculation_engine/`), Consolidated Web & Mobile TypeScript BFF, Hardened PostgreSQL Forex RPCs

---

## 1. Executive Summary

- **Financial Integrity Issues Resolved (`229d9b87` + Post-Consolidation Hardening):**
  1. **Forex Partial-Exit Realized P&L (`OPEN` Positions):** Fixed omitted `realized_pnl` on partially exited `OPEN` positions in Python `ForexEngine` (`calculation_engine/modules/forex_engine.py`) and removed duplicate portfolio evaluation math from `src/utils/forexCalculations.ts`. Missing FX conversions now surface `has_unconverted_quotes = true` / `hasUnconvertedQuotes = true`.
  2. **Forex Atomic RPC Privilege & P&L Spoofing Hardening:** Created `supabase/migrations/20261231000002_harden_forex_rpc_service_role_only.sql` revoking `EXECUTE` from `PUBLIC`, `anon`, and `authenticated`, enforcing `service_role` (`ERRCODE 42501`) in `fn_create_forex_position_atomic` and `fn_square_off_forex_position_atomic`, and validating P&L math and currencies inside `FOR UPDATE` transactions.
  3. **Silent `0` FD Interest Masking Removed (`/api/v1/analytics/tax`):** When active Fixed Deposits exist and Python AFCE `/api/py/calculations/fixed-income` fails, `dividendAndInterestSummary.fdEstimatedAnnualInterest` now returns `null` with `fdInterestStatus: "UNAVAILABLE"` (`"NO_ACTIVE_FDS"` when none exist) instead of silently substituting `0`.
  4. **Python AFCE Bridge Credential & Failover Hardening (`pythonAfceClient.ts` & `/api/v1/calculations/[...path]/route.ts`):** In production/preview environments, missing `INTERNAL_SERVICE_KEY` or `SERVICE_DELEGATION_SECRET` now fail closed immediately with `503 SERVICE_UNAVAILABLE` prior to outbound dispatch, `success === false` payloads are rejected explicitly, and Vercel failover hops mint a fresh single-use `jti` delegation token so FastAPI replay protection does not reject legitimate failover.
- **Single-Language Financial Engine Consolidation (`229d9b87` + Post-Consolidation Hardening):**
  - All `17` financial calculation modules live canonically in Python (`calculation_engine/`), served via FastAPI (`api/index.py`).
  - Removed redundant TypeScript calculation files across `229d9b87` (`src/lib/engine/*`, `mobile/src/engine/afceCore.ts`, `src/utils/fnoCalculations.ts`, `src/utils/fno/{charges,greeks,portfolio,strategy}.ts`), retired `src/lib/engine/`, and subsequently removed the 5 unused duplicate TS tax math functions (`calculateProgressiveSlabTax`, `calculateSurchargeWithMarginalRelief`, `calculateAdvanceTaxSchedule`, `analyzeTaxGainHarvesting`, `solveRegimeBreakevenDeductions`, plus `SURCHARGE_TIERS` and `ADVANCE_TAX_INSTALLMENTS`) from `src/utils/taxRules.ts`.
  - Removed live client-side fallback calculations in `mobile/src/context/FinancialContext.tsx`: `projectedRunwayDays` delegates to Python `/api/v1/calculations/forecast/runway` (`fetchRunwayForecast`, yielding `null` / `'UNAVAILABLE'` on outage), live `budgetPacing` emits explicit `status: 'UNAVAILABLE'` when server BFF data is absent, `forexSource` / `forexError` emit explicit `Forex Desk Unavailable` instead of `$0`/`₹0` values on API/AFCE failure, and live `reconciliation` reads PostgreSQL `bank_statements.reconciliation_status` (`SERVER_STATEMENT`) plus server `raw_metadata` (`expectedClosing` / `variance`, or `null` when omitted) rather than fabricating `0` variance.
  - Added exact synthetic test fixture allowlist entry in `.gitleaks.toml` (`test-delegation-secret-32chars-valid` for commit `a8587d6` `tests/calculationsBridgeReliability.test.ts:49` CI Gitleaks failure in run `52999785808`).
  - Consolidated `tests/mobileAfceCore.test.ts` unique assertions into `tests/goldenFinancialParity.test.ts`, migrated the 4 TypeScript tax-upgrade test files onto Python AFCE, and fixed stale `embeddedEngine.ts` references in `tests/crossLanguageEngineParity.test.ts`.

---

## 2. Production Migration & GitHub Actions Operational Status (Commit `229d9b87`)

- **CI / Production Quality Gate (`52995107882`):** `success`.
- **Deploy Supabase Migrations (`52995107811`):**
  - `Verify Migrations Against Fresh PGlite` (`164087178292`): `success`.
  - `Deploy & Verify Staging Database Migrations` (`164087564736` / deployment `8988335186` on `vpqsjvnfiilxxqpnfbqb` + two-user RLS isolation verification): `success`.
  - `Apply Database Migrations to Production` (`164088554020` / deployment `8988371366` on `fvpfzbuoizzjwgekuhot`): **`failure`** — rejected at GitHub environment deployment gate (`"The deployment was rejected or didn't satisfy other protection rules."`, `steps: []`, `runner_id: 0` before any SQL ran). Inspection of `20261231000002_harden_forex_rpc_service_role_only.sql` (verified on PGlite and Staging) found **no SQL defects**, meaning the failure was gate rejection rather than migration failure. **Production has NOT yet applied `20261231000002`.**
- **Production Smoke Check (`52995841847`):** **`skipped`** (triggered only when `deployment_status.state == 'success'` for `production`).

---

## 3. Post-Edit Verification Results (Current Local Workspace)

Every verification gate below executed cleanly after the final code/test edit:

| Gate | Command Executed | Exit Code | Observed Result |
| --- | --- | --- | --- |
| **Next.js Typegen** | `npx next typegen` | `0` | Types generated successfully |
| **TypeScript (Web)** | `npm run typecheck` (`tsc --noEmit`) | `0` | `0` errors |
| **ESLint (Web & Tests)** | `npm run lint` (`eslint`) | `0` | `0` errors |
| **OpenAPI Contract Sync** | `node scripts/generateOpenApiSpec.mjs --check` | `0` | `92` route files / `92` documented paths / `197` operations / `emptyRoutes: []` |
| **Python AFCE Pytest** | `node scripts/runPython.mjs -m pytest calculation_engine -q` | `0` | `501 passed` (`34.69s`; `2` upstream anyio/starlette deprecation warnings) |
| **Vitest Full Suite** | `npm run test` (`vitest run --maxWorkers=2`) | `0` | `165 passed (165)` files, `1177 passed (1177)` tests (`114.83s`, includes PGlite migration replay, SQL security, RLS isolation, golden corpus, and API contracts) |
| **Mobile TypeScript** | `npm --prefix mobile run typecheck` (`tsc --noEmit`) | `0` | `0` errors |
| **Mobile Unit & BFF Tests** | `npm --prefix mobile run test` | `0` | `4/4` test groups passed (`envGuard`, `webApiClientCore`, `money & currency`, `supabase & AuthContext`) |
| **Mobile AFCE Precision** | `npm --prefix mobile run verify:afce` | `0` | `4/4` mathematical verification tests passed |
| **Next.js Production Build** | `npm run build` (`next build`) | `0` | Compiled & generated `99/99` static pages cleanly |
| **Playwright E2E** | `npm run test:e2e` (`playwright test`) | `0` | `5 passed` (`1.9m`, mock backend `tests/e2e/mock-backend.cjs`) |
| **npm Production Audit** | `npm audit --omit=dev` | `0` | `found 0 vulnerabilities` |
| **Python Dependency Audit** | `node scripts/runPython.mjs -m pip_audit -r requirements.txt --cache-dir ... --progress-spinner off` | `0` | `No known vulnerabilities found` (`--cache-dir` used locally due to Windows LocalAppData cache ACL) |
| **Secret & Gitleaks Hygiene** | `npx vitest run tests/gitleaksConfigAndSecrets.test.ts` | `0` | `2/2` tests passed across all git-tracked files |

---

## 4. Deliverables Index

- Architecture Consolidation: [`docs/architecture/ARCHITECTURE_CONSOLIDATION.md`](../architecture/ARCHITECTURE_CONSOLIDATION.md)
- Duplicate Inventory (Markdown): [`docs/architecture/DUPLICATE_IMPLEMENTATION_INVENTORY.md`](../architecture/DUPLICATE_IMPLEMENTATION_INVENTORY.md)
- Duplicate Inventory (JSON): [`docs/audits/DUPLICATE_IMPLEMENTATION_INVENTORY.json`](DUPLICATE_IMPLEMENTATION_INVENTORY.json)
- Financial Engine Source of Truth: [`docs/architecture/FINANCIAL_ENGINE_SOURCE_OF_TRUTH.md`](../architecture/FINANCIAL_ENGINE_SOURCE_OF_TRUTH.md)
- Consolidated API Contracts: [`docs/architecture/API_CONTRACTS.md`](../architecture/API_CONTRACTS.md)
- Financial Integrity & DB Security Audit: [`docs/audits/FINANCIAL_INTEGRITY_AUDIT.md`](FINANCIAL_INTEGRITY_AUDIT.md)
- Removed Code & Dependencies Audit: [`docs/audits/REMOVED_CODE_AND_DEPENDENCIES.md`](REMOVED_CODE_AND_DEPENDENCIES.md)

---

## 5. Blocked / Owner-Only Operational Actions Required Next

1. **Commit & Push Authorization:** Inspect local Gitleaks & Mobile outage/reconciliation fixes (`git status` / `git diff`) and authorize commit/push to `main` so CI (including Gitleaks + Production Build gate) re-runs cleanly.
2. **Apply Hardened Forex Migration to Production:** Approve/re-run `Deploy Supabase Migrations` (`supabase_migrations.yml`) with `apply_production=true` so `supabase/migrations/20261231000002_harden_forex_rpc_service_role_only.sql` is applied to production (`fvpfzbuoizzjwgekuhot`) and `Production Smoke Check` (`production_smoke_check.yml`) executes for the deployed commit.
3. **Verify Production Backup Freshness Against Latest Head:** Once production migration and smoke check complete, run/verify `Nightly Supabase Backup` against production to confirm backup restore parity after `20261231000002`.
