# ArthaX — Post-Cleanup Verification & Remaining Technical Debt Review

**Review Date:** 2026-12-19  
**Reviewed Commits on `main`:**
- `eb235f4..b982ba9` (Repository cleanup & modularization commits merged to `main`)
- `3098b7a` (`chore(deps): integrate dependency and CI updates (#19-#29)` + deletion of all `12` stale/merged non-`main` remote branches)

---

## 1. GitHub Actions CI & Local Verification

### GitHub Actions (`b982ba9` — Run [`50467083196`](https://github.com/technosaran/arthaX/actions/runs/50467083196))
All **8/8** required CI jobs **PASSED** (`3m42s`):
1. `PGlite Migration Replay & SQL Security Verification` (`33s`)
2. `Dependency Vulnerability & Secret Scan Audit` (`54s`)
3. `Playwright End-to-End Tests` (`2m28s`)
4. `Mobile TypeScript & AFCE Engine Verification` (`26s`)
5. `Vitest & Next.js Unit / Integration Tests` (`1m38s`)
6. `Code Quality & TypeScript Verification` (`1m0s`)
7. `Python Financial Calculation Engine (AFCE) Pytest Suite` (`42s`)
8. `Next.js Production Build Gate` (`57s`)

### Local Verification After `3098b7a` (Dependency Integration on `main`)
- `npm run typecheck`: **PASS** (exit `0`)
- `npm run lint`: **PASS** (exit `0`)
- `npm run test` (Vitest): **PASS** (`135` files, `1,000` tests in `64.40s`)
- `npm run test:py` (Pytest): **PASS** (`429 passed, 3 warnings` in `22.52s`)
- `npm run build` (Next.js `16.5.2` Turbopack): **PASS** (exit `0`, `74/74` static pages, `.next/static` = `4.5 MB`)
- Mobile (`cd mobile; npx tsc --noEmit; node scripts/verifyAfceEngine.js`): **PASS** (`0` errors, `4/4` AFCE checks passed)

*(Note: After committing these documentation updates on `main`, confirm the triggered CI workflow on GitHub Actions finishes green.)*

---

## 2. Cleanup Documentation Reconciliation (`docs/cleanup/`)

Fixed all documentation inconsistencies identified post-merge:
1. **Broken Windows Local Links:** Replaced `file:///c:/...` links in [FINAL_CLEANUP_REPORT.md](./FINAL_CLEANUP_REPORT.md) with relative repository links (`./DEAD_CODE_INVENTORY.md`, `./DEPENDENCY_CLEANUP_REPORT.md`).
2. **Branch History Consistency:** Updated [FINAL_CLEANUP_REPORT.md](./FINAL_CLEANUP_REPORT.md) and [DEAD_CODE_INVENTORY.md](./DEAD_CODE_INVENTORY.md) to reflect that cleanup commits originating on `chore/repository-cleanup` were fast-forward merged to `main` (`b982ba9`), dependency PRs `#19`–`#29` were integrated at `3098b7a`, and all non-`main` branches were deleted.
3. **Vite Peer Dependency Contradiction:** Updated [DEAD_CODE_INVENTORY.md](./DEAD_CODE_INVENTORY.md) so the `package.json` `devDependencies.vite` row records `Retained (Category C/D)` matching [DEPENDENCY_CLEANUP_REPORT.md](./DEPENDENCY_CLEANUP_REPORT.md) (`0` packages removed).
4. **Route & Count Precision:** Clarified `67` Next.js API route handlers under `src/app/api/` + `1` OAuth callback route (`src/app/auth/callback/route.ts` = `68` total Next.js route handlers) and reconciled physical vs non-empty line counts (`750` git-tracked files at `b982ba9` / `3098b7a` due to `+10` modular TypeScript files and `+7` cleanup reports).

---

## 3. Structural Review of Extracted Modules (`src/utils/fno/*` & `src/lib/engine/*`)

1. **Import Graph & Circularity:**
   - Verified `src/utils/fno/charges.ts` has no internal F&O imports; `src/utils/fno/types.ts` uses `import type { ZerodhaChargesBreakdown } from "./charges"` (type-only import, acyclic at runtime); `greeks.ts` imports `types`; `strategy.ts` imports `charges`, `greeks`, and `types`; `portfolio.ts` imports `charges`, `greeks`, and `types`; `src/utils/fnoCalculations.ts` re-exports all 5 modules cleanly.
   - `src/lib/engine/portfolioEngine.ts` and `src/lib/engine/forecastAnomalyEngine.ts` sit strictly below `src/lib/engine/embeddedEngine.ts` with `0` cycles confirmed by TypeScript Compiler AST analysis in [tests/architectureBoundaries.test.ts](../../tests/architectureBoundaries.test.ts).
   - **Minor Follow-Up Note:** Moving `ZerodhaChargesBreakdown` interface directly into `src/utils/fno/types.ts` (and importing it as `type` in `charges.ts`) would make `types.ts` strictly zero-dependency even for type imports.

---

## 4. Python vs. TypeScript Calculation Ownership & Parity Status

- Audited via [ENGINE_CONSOLIDATION_REPORT.md](./ENGINE_CONSOLIDATION_REPORT.md):
  - **Python-Only (`503` fail-closed):** `/api/v1/calculations/{expenses,income,reconciliation,investments,tax}` and statement PDF/CSV parsing (`/api/v1/statements/upload`, `/api/v1/investments/statements/upload`, Gmail PDF sync).
  - **Python Primary + Verified TS Parity Fallback:** `/api/v1/calculations/{networth,tax/regimes,forecast/runway,analytics/anomalies,analytics/recurring-predict,budget,portfolio,portfolio-risk,debt,goals,fno}`.
  - **Intentional TS Primary (Latency / Offline Resilience):** `/api/v1/analytics` (dashboard single-hop aggregation), `/api/v1/analytics/tax` (`taxRules.ts` + `mfMetadataVerifier.ts`), `/api/v1/fno/positions` + interactive F&O strategy UI (`src/utils/fno/*`), and Mobile offline subset (`mobile/src/engine/afceCore.ts`).
- **Remaining Cross-Language Gap:** Tax rules in `calculation_engine/modules/tax_engine.py` (~`2,588` physical lines) and `src/utils/taxRules.ts` (`1,040`+ lines) + `src/app/api/v1/analytics/tax/route.ts` remain maintained in parallel; golden parity tests cover core rules, but any tax-year slab or surcharge adjustment must still be updated in both places or fed from shared declarative JSON (analogous to `fx_policy.json`).

---

## 5. Remaining Large Files, Direct-Supabase UI Components & Runtime Observations

1. **Direct-Supabase UI Components (`20` files allowlisted in `tests/architectureBoundaries.test.ts`):**
   - Inspection shows two distinct groups inside `DIRECT_SUPABASE_COMPONENT_ALLOWLIST`:
     - **5 components with `0` `.from()` / `.rpc()` calls:** `EmailAlertsCard.tsx`, `FnoSection.tsx`, `GoldSilverSection.tsx`, `McpIntegrationCard.tsx`, `TopNav.tsx` (import `@/utils/supabase/client` only for auth session / `getFreshAccessToken`, not direct table queries).
     - **15 components with active `.from()` / `.rpc()` table calls:** `FamilySection.tsx` (`13` `.from`, `2` `.rpc`), `SettingsSection.tsx` (`11` `.from`), `DashboardSection.tsx` (`10` `.from`), `ExpensesSection.tsx` (`9` `.from`), `BudgetsSection.tsx` (`7` `.from`), `GoalsSection.tsx` (`7` `.from`), `AccountAdjustModal.tsx` (`5` `.from`, `4` `.rpc`), `LedgerSection.tsx` (`5` `.from`), `IncomeSection.tsx` (`4` `.from`), `CommandPalette.tsx` (`3` `.from`), `AccountsSection.tsx` (`2` `.from`), `BondsSection.tsx` (`2` `.from`), `StocksSection.tsx` (`2` `.from`), `EmailStatementStatusBanner.tsx` (`1` `.from`), `MutualFundsSection.tsx` (`1` `.from`).
   - Direct Supabase UI reads/mutations bypass centralized BFF validation, Redis cache invalidation hooks, and unified API error normalization. Migrating those `15` components incrementally to `/api/v1/*` routes is a high-value Phase 5 / Phase 6 hardening candidate.

2. **Remaining Oversized Files & Python `pyflakes` Debt:**
   - `SettingsSection.tsx` (`4,251` physical lines), `src/utils/gmail.ts` (`3,246`), `tax_engine.py` (`2,588`), `FamilySection.tsx` (`2,381`), `BudgetsSection.tsx` (`2,277`), `fno_engine.py` (`2,250`), `ExpensesSection.tsx` (`2,179`), `src/app/api/webhooks/telegram/route.ts` (`2,104`), `DashboardSection.tsx` (`2,007`), `BondsSection.tsx` (`1,967`).
   - `pyflakes` still flags `11` minor unused local variable bindings in `calculation_engine/` (`tax_engine.py:2284` `new_cfg`, `sbi_adapter.py:234` `e`, and `reported_opening`/`closing_balance`/`header_line` in `axis_adapter.py`, `hdfc_adapter.py`, `icici_adapter.py`, `kotak_adapter.py`) plus `13` minor unused test imports/variables in `calculation_engine/testing/unit_tests/`.

3. **Runtime & Service Wakeup Paths:**
   - `ensurePythonServiceOnline` is localized to `src/utils/pythonService.ts`, `src/utils/gmail.ts`, and `src/lib/backend/pythonStatementBridge.ts` (`0` API routes invoke it directly except via `pythonStatementBridge.ts` during bank/investment statement uploads).
   - `48` of `67` API routes under `src/app/api/` reference `supabaseAdmin` (protected by `getAuthenticatedUser()`, `verifyMutationCsrfOrigin()`, or cron/webhook signatures); auditing route-level user scoping and Redis cache invalidation consistency across these `48` handlers belongs in the Phase 4/5 security & backend pass.

---

## 6. Prioritized Next Steps

See the Phase 1 baseline audit & P0–P3 register in [../audit/INITIAL_AUDIT_REPORT.md](../audit/INITIAL_AUDIT_REPORT.md).
