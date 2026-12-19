# ArthaX — Test & Documentation Cleanup Report

**Phase:** 9 (Test & Documentation Cleanup)  
**Branch:** `chore/repository-cleanup`  
**Date:** 2026-12-19

---

## 1. Test Suite Audit

- **TypeScript / Vitest (`tests/`):** `135` test files (`1,001` baseline tests).
  - **Removed:** Removed only the obsolete `returns clean zero-state fallbacks without fake/mock data` test block (`tests/binanceMarket.test.ts:78-95`) that exclusively tested the `5` removed dead `getDemo*` stubs in `src/utils/binance.ts` (all real market/swap tests in `tests/binanceMarket.test.ts` retained and passing).
  - **Reliability Fix:** Added an explicit `30000`ms test timeout to `tests/multiTenantRlsComprehensive.test.ts` (matching sibling PGlite migration tests `postgresMigrationsAndDbBehavior.test.ts`, `securityRemediationDb.test.ts`, and `migrationReplay202612.test.ts`) to eliminate `5000ms` timeout flakiness under `--maxWorkers=2`.
  - **Retained:** All security, RLS, migration replay, financial golden parity, parser regression, MCP, backup/restore, and E2E tests (`tests/e2e/core-journeys.spec.ts`).
- **Python / Pytest (`calculation_engine/testing/`):** `429` tests across unit, regression, security, and integration suites — all retained and passing.
- **Mobile (`mobile/`):** `tsc --noEmit` and `mobile/scripts/verifyAfceEngine.js` — retained and passing.

---

## 2. Documentation Audit (`docs/` & `README.md`)

- **Retained Audit Evidence (`docs/audit/` & `docs/audit/archive/`):** Preserved intact as historical and compliance evidence.
- **Updated Stale Architecture / Service References:**
  1. `docs/architecture/FINANCIAL_CORE.md`: Corrected the Tax Harvesting & Capital Gains row and Section 4 note to accurately document that `/api/v1/analytics/tax` executes in TypeScript (`taxRules.ts` + `mfMetadataVerifier.ts`), while Python `tax_engine.py` serves `/api/v1/calculations/tax` (fail-closed `503`) and `/api/py/analytics/tax` — aligning with `docs/FINANCIAL_CALCULATION_ENGINE.md`.
  2. `docs/SERVICES.md`: Updated migration count from `67` to `72` migrations.
  3. `docs/architecture/DOMAIN_BOUNDARIES.md`: Updated modularization status to record the newly extracted modules (`src/utils/workspaceExportClient.ts`, `src/utils/fno/*`, `src/lib/engine/forecastAnomalyEngine.ts`, `src/lib/engine/portfolioEngine.ts`, `src/utils/supabaseErrors.ts`, `src/lib/backend/pythonStatementBridge.ts`).
  4. `README.md`: Updated Python requirement (`3.12`) and added `npm run test:py` and `npm run test:e2e` commands.
- **New Cleanup Documentation (`docs/cleanup/`):**
  - `BASELINE_REPORT.md`
  - `DEAD_CODE_INVENTORY.md`
  - `ENGINE_CONSOLIDATION_REPORT.md`
  - `DEPENDENCY_CLEANUP_REPORT.md`
  - `DATABASE_CLEANUP_REPORT.md`
  - `DOCUMENTATION_CLEANUP_REPORT.md`
  - `FINAL_CLEANUP_REPORT.md`
