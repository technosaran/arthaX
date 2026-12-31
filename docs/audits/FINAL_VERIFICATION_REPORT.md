# ArthaX — Final Architecture Consolidation & Production Readiness Verification Report

**Report Date:** 31 December 2026  
**Commit Lineage:** `fe393114` -> `229d9b87` -> `a8587d6` -> **`a52f991ed42e5c22a305a12beb68d00b37978012`** (`main`)  
**Target Architecture:** Single-Authority Python AFCE (`calculation_engine/`), Consolidated Web & Mobile TypeScript BFF, Hardened PostgreSQL Forex RPCs (`service_role`-only)

---

## 1. Executive Summary & Production Readiness Verdict

**Verdict: NOT YET PRODUCTION-READY FOR FOREX WRITE OPERATIONS** — While commit [`a52f991`](https://github.com/technosaran/arthaX/commit/a52f991ed42e5c22a305a12beb68d00b37978012) passes all 8 GitHub CI quality gates, passes live Production Smoke Check, and passes encrypted Supabase backup + ephemeral PostgreSQL 17 restore verification, database migration `supabase/migrations/20261231000002_harden_forex_rpc_service_role_only.sql` is **verified in PGlite and Staging only and has NOT yet been applied to production (`fvpfzbuoizzjwgekuhot`)**.

### Consolidation & Remediation Completed Through `a52f991`
1. **Forex Partial-Exit P&L & Atomic RPC Hardening:** Fixed omitted `realized_pnl` on `OPEN` partially-exited Forex positions in Python `ForexEngine` (`calculation_engine/modules/forex_engine.py`); authored `supabase/migrations/20261231000002_harden_forex_rpc_service_role_only.sql` revoking `EXECUTE` from `PUBLIC`, `anon`, and `authenticated`, enforcing `service_role` (`ERRCODE 42501`), and validating P&L invariants under `FOR UPDATE` row locks.
2. **Single-Language Python AFCE Consolidation:** Retained all `17` canonical financial calculation modules in `calculation_engine/`; deleted `src/lib/engine/*`, `mobile/src/engine/afceCore.ts`, `src/utils/fnoCalculations.ts`, `src/utils/fno/{charges,greeks,portfolio,strategy}.ts`, and the 5 duplicate tax math functions (`calculateProgressiveSlabTax`, `calculateSurchargeWithMarginalRelief`, `calculateAdvanceTaxSchedule`, `analyzeTaxGainHarvesting`, `solveRegimeBreakevenDeductions`) in `src/utils/taxRules.ts`.
3. **Fail-Closed Bridges & Unavailable-State Handling:**
   - `pythonAfceClient.ts` & `/api/v1/calculations/[...path]/route.ts` fail closed (`503 SERVICE_UNAVAILABLE`) before outbound dispatch if production credentials are missing, reject `success === false` envelopes, and mint a fresh single-use `jti` delegation token on Vercel failover hops.
   - `/api/v1/analytics/tax` emits `fdEstimatedAnnualInterest: null` and `fdInterestStatus: "UNAVAILABLE"` when active FDs exist and Python FixedIncomeEngine is unavailable (never silent `0`).
   - Mobile `FinancialContext.tsx`, `InvestmentsScreen.tsx`, `DashboardScreen.tsx`, and `HubScreen.tsx` delegate runway to Python `/api/v1/calculations/forecast/runway`, emit explicit `UNAVAILABLE` states for missing server budget pacing and live Forex outages (`forexSource` / `forexError`), and avoid fabricated `variance: 0` / `expectedClosing` when omitted by server statement metadata.
4. **Secret Hygiene Fix (`a52f991`):** Narrow exact-match synthetic test allowlist entry (`test-delegation-secret-32chars-valid`) added in `.gitleaks.toml` for commit `a8587d6` (`tests/calculationsBridgeReliability.test.ts:49`).

---

## 2. Production Migration Investigation (`52995107811`)

- **Workflow Run:** [`Deploy Supabase Migrations #81` (`52995107811`)](https://github.com/technosaran/arthaX/actions/runs/52995107811) on `229d9b87989416d40737db829564035c7e8e8230` (the latest commit touching `supabase/migrations/**`).
  - `Verify Migrations Against Fresh PGlite` (`164087178292`): **`success`**.
  - `Deploy & Verify Staging Database Migrations` (`164087564736`, deployment `8988335186` on `vpqsjvnfiilxxqpnfbqb` + `verifyStagingIsolation.ts --require-all-migrations`): **`success`**.
  - `Apply Database Migrations to Production` (`164088554020`, deployment `8988371366` on `fvpfzbuoizzjwgekuhot`): **`failure`** (`runner_id: 0`, `steps: []`, zero SQL executed).
- **Exact GitHub API Root Cause:**
  - At `2026-12-31T16:01:06Z`, deployment `8988371366` entered `state: "waiting"` under the `production` environment's `required_reviewers` gate.
  - At `2026-12-31T16:03:02Z`, `/actions/runs/52995107811/approvals` recorded `"state": "canceled"`, `"comment": "Required reviewers protection rule deleted."`, and check-run annotation `"The deployment was rejected or didn't satisfy other protection rules."`.
  - Current `repos/technosaran/arthaX/environments/production` configuration reports `protection_rules: []` and `can_admins_bypass: true`.
- **Production Migration Status:** Because the last successful production migration deployment (`52978318058` / `8986280962` on `819e79a2` at `14:10:19Z`) pre-dates commit `229d9b87` (`15:58:16Z`), **`20261231000002_harden_forex_rpc_service_role_only.sql` is NOT yet applied in production**.
- **Deployment Workflow Safety:** `.github/workflows/supabase_migrations.yml` runs `supabase db push --linked` idempotently and verifies `0` pending local migrations via `supabase migration list --linked`, gated behind `workflow_dispatch` (`apply_production=true`) or `push` to `main` touching `supabase/migrations/**`.

---

## 3. Verification Matrix by Environment (`a52f991` Snapshot)

### A. CI Verified — Commit `a52f991` ([Run `53002387025`](https://github.com/technosaran/arthaX/actions/runs/53002387025))
All **8/8 jobs** passed on push to `main`:
1. `Mobile TypeScript & AFCE Engine Verification` (`164111543033`): `success`
2. `Playwright End-to-End Tests` (`164111543376`): `success` (using mock backend `tests/e2e/mock-backend.cjs`)
3. `Dependency Vulnerability, SBOM & Secret Scan Audit` (`164111543388`): `success` (`npm audit`, `pip_audit`, CycloneDX SBOMs, Gitleaks, tracked-file secret scan)
4. `Code Quality & TypeScript Verification` (`164111543480`): `success`
5. `PGlite Migration Replay & SQL Security Verification` (`164111543603`): `success`
6. `Python Financial Calculation Engine (AFCE) Pytest Suite` (`164111543623`): `success`
7. `Vitest & Next.js Unit / Integration Tests` (`164111543761`): `success`
8. `Next.js Production Build Gate` (`164113555281`): `success`

### B. Staging Verified — Migration Baseline `229d9b87` ([Run `52995107811`](https://github.com/technosaran/arthaX/actions/runs/52995107811))
- `Deploy & Verify Staging Database Migrations` (`164087564736`, deployment `8988335186` on `vpqsjvnfiilxxqpnfbqb`): **`success`**, including chronological Supabase push of `20261231000002_harden_forex_rpc_service_role_only.sql` and `scripts/verifyStagingIsolation.ts --require-all-migrations`.

### C. Production Verified — Commit `a52f991`
- **Production Smoke Check ([Run `53003813141`](https://github.com/technosaran/arthaX/actions/runs/53003813141)):** **`success`** against `https://arthax.vercel.app`:
  - Public `/api/health`: `200`, `status: "ok"`.
  - Authenticated `/api/health` (`X-Cron-Secret`): `200`, `database: { status: "healthy" }`, `calculationEngine: { status: "healthy", configured: true, reachable: true, ready: true }`.
  - Vercel Python `/api/py/health`: `200`, `status: "healthy"`, `ready: true`, `engine_provenance: "python_fastapi_afce"`, `runtime: "vercel-serverless-python"`, `numpy_accelerated: true`, `auth_enabled: true`.
  - Render Python `/api/py/health`: `200`, `status: "healthy"`, `ready: true`, `runtime: "render-container-python"`, `ocr_available: true`, `numpy_accelerated: true`, `auth_enabled: true`.
  - Backup health check (`checkBackupHealth.mjs --max-age-hours 26`): `warnings: []` (`lastSuccessAgeHours: 2.72` at smoke time, subsequently `0.00` after backup run `53003819482`).
- **Unauthenticated Fail-Closed Checks (`https://arthax.vercel.app`):** Verified HTTP `200` on `/api/health` & `/api/py/health` and HTTP `401 UNAUTHORIZED` across `/api/v1/analytics`, `/api/v1/analytics/tax`, `/api/v1/forex/positions`, `/api/v1/reconciliation/issues`, `/api/v1/investments/ledger`, and `/api/v1/calculations/health`.
- **Encrypted Backup & Ephemeral PostgreSQL 17 Restore ([Run `53003819482`](https://github.com/technosaran/arthaX/actions/runs/53003819482)):** **`success`** (environment `production-backup`):
  - `Backup Crypto & Ephemeral Restore Smoke Drill` (`164116396036`): **`success`**.
  - `Encrypted Supabase DB Dump & Restore Verification` (`164116396457`): **`success`**.
  - AES-256-GCM v2 encryption (`scrypt-hkdf-sha256`, `bytesIn: 155958`, `bytesOut: 156345`, `sha256:0648f8d435e0d24a11bc32193e0ba38488915b6c0cf7a615b51791ef1cd06b3f`), decrypted and restored into isolated ephemeral `postgres:17-alpine` (`[Restore Guard] Destination validated: env=ephemeral`, `RESTORE_VERIFY_OK tables=65 policies=202 secdef_functions=48 total_rows=1149`, exact zero-PII row-count parity across 65 tables).
  - Encrypted artifact [`supabase-encrypted-backup-53003819482`](https://github.com/technosaran/arthaX/actions/runs/53003819482/artifacts/18344689236) (ID `18344689236`, `156890` bytes, `sha256:0f83fe51f3deb2e18a2ca84b08d50b8802834296e333063ab5e162818246b2e7`, expires `2027-01-30T16:59:27Z`); confirmed zero backup passphrases/DB secrets printed in workflow logs (`***`).

### D. Owner Approval Required (Incomplete / Blocked Pending Owner Action)
- **Apply `20261231000002_harden_forex_rpc_service_role_only.sql` to Production (`fvpfzbuoizzjwgekuhot`):** Currently unapplied because `52995107811` was canceled when `required_reviewers` was deleted on `production`. Also note `environments/production` presently has `protection_rules: []`; restore desired reviewer protection on `production` before running `Deploy Supabase Migrations` (`apply_production=true`).

### E. Not Tested Against Live Production
- **Authenticated User Write/Read Journeys on Live Production:** Live signed-in dashboard/ledger/Forex/reconciliation API writes and user-scoped responses were not executed against live production user data (zero synthetic financial data written to production; authenticated journeys were verified in CI Vitest/PGlite and Playwright mock-backend E2E).
- **Live Production Forex RPC ACL Verification Post-`20261231000002`:** Cannot pass against live production until `20261231000002` is actually applied to `fvpfzbuoizzjwgekuhot`. After applying, run SQL verification confirming `has_function_privilege('authenticated', ..., 'EXECUTE') = false`, `has_function_privilege('anon', ..., 'EXECUTE') = false`, `has_function_privilege('public', ..., 'EXECUTE') = false`, and `has_function_privilege('service_role', ..., 'EXECUTE') = true` on `fn_create_forex_position_atomic` and `fn_square_off_forex_position_atomic`, followed by a fresh `Nightly Supabase Database Backup` and `Production Smoke Check`.

---

## 4. Architecture & Audit Deliverables Index

- Architecture Consolidation: [`docs/architecture/ARCHITECTURE_CONSOLIDATION.md`](../architecture/ARCHITECTURE_CONSOLIDATION.md)
- Duplicate Inventory (Markdown): [`docs/architecture/DUPLICATE_IMPLEMENTATION_INVENTORY.md`](../architecture/DUPLICATE_IMPLEMENTATION_INVENTORY.md)
- Duplicate Inventory (JSON): [`docs/audits/DUPLICATE_IMPLEMENTATION_INVENTORY.json`](DUPLICATE_IMPLEMENTATION_INVENTORY.json)
- Financial Engine Source of Truth: [`docs/architecture/FINANCIAL_ENGINE_SOURCE_OF_TRUTH.md`](../architecture/FINANCIAL_ENGINE_SOURCE_OF_TRUTH.md)
- Consolidated API Contracts: [`docs/architecture/API_CONTRACTS.md`](../architecture/API_CONTRACTS.md)
- Financial Integrity & DB Security Audit: [`docs/audits/FINANCIAL_INTEGRITY_AUDIT.md`](FINANCIAL_INTEGRITY_AUDIT.md)
- Removed Code & Dependencies Audit: [`docs/audits/REMOVED_CODE_AND_DEPENDENCIES.md`](REMOVED_CODE_AND_DEPENDENCIES.md)
