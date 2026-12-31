# ArthaX — Implementation Status, Verification Ledger & Release Checklist

**Report Date:** 2026-12-29  
**Repository:** `technosaran/arthaX` (`main`)  
**Workspace Delta (`git status -sb`):** `135` porcelain entries (`M=105`, `??=30`, plus `docs/audit/PHASE_11_PRECOMMIT_REPORT.md` -> `31` untracked), `81` SQL migrations under `supabase/migrations/`.

---

## 1. Status Classification Matrix

### 1.1 Implemented and Verified (Local Gates, Real PostgreSQL 17.12 Docker & Automated Tests Passed)
- **Immutable Double-Entry Ledger & Extended Audit Revisions:** `20261229000002_double_entry_ledger_security_and_recon_audit.sql`, `src/lib/backend/ledgerJournal.ts`, `src/app/api/v1/ledger/journals/route.ts`, `transactions/route.ts` (including idempotent `PATCH` key fix), `transfers/route.ts`, `recordAction.ts`, `LedgerSection.tsx` — verified on real **PostgreSQL 17.12 Docker** (81-migration replay, deferred constraint rejection at `COMMIT`, `ROLLBACK`, 5-session concurrent idempotency, `8/8` immutability trigger rejections, `SET LOCAL ROLE authenticated` RLS, `19` index / `EXPLAIN` checks, ACL-preserving `pg_dump` + `backupVerify.sql` restore) plus `tests/migrationReplayAndRls.test.ts` and `tests/accountingAndEnginePhase2.test.ts`.
- **Step-Up Authentication Fix, Security Centre & Session Revocation:** Removed `claims.iat` bypass (`src/utils/auth.ts`), forwarded `sessionId`/`aal` through `createApiRoute` (`types.ts`, `routeHandler.ts`), built `src/lib/backend/stepUpAuth.ts`, `/api/v1/security/{status,reauth,sessions/revoke}` (strict `aal2` enforcement), `security_events` table, `useSecurityMfa.ts`, `SettingsSecurityCentreTab.tsx`, `StepUpReauthModal.tsx`, and wired step-up reauth into `wipe` and `account` deletion — verified via `tests/securityPhase2.test.ts`, `tests/masterWipe.test.ts`, and `tests/wealthStressCalendarAndAccount.test.ts`.
- **Telegram, CSRF, MCP, Rate-Limit, XLSX & IP Hardening:** `20261229000001_harden_telegram_linking_and_atomic_rpcs.sql`, `webhooks/telegram/route.ts`, `requestSecurity.ts`, `mcpRouteAuth.ts`, `mcp/route.ts`, `wealth/documents/route.ts`, `requestIp.ts`, `zerodha/auto-login/route.ts`, `transactions/revisions/route.ts` — verified via `tests/securityPhase2.test.ts` and `tests/auditRemediation20261229.test.ts`.
- **Reconciliation Centre, Corporate Actions, Bullion Purity, Bond Accrued Interest & F&O Exposure:** `reconciliationScanner.ts`, `reconciliation/issues/route.ts`, `ReconciliationCentreTab.tsx`, `investments/transactions/route.ts`, `networth_engine.py`, `bonds/holdings/route.ts`, `fno_engine.py` — verified via `test_phase2_engines.py` (`501/501` pytest) and `tests/accountingAndEnginePhase2.test.ts`.
- **1/3/5/10y Monte Carlo Forecasting, Portfolio Risk UI, Calculation Provenance & AI Safeguards:** `wealth_forecast_engine.py`, `wealthForecastEngine.ts`, `risk_allocation_engine.py`, `WealthForecastTab.tsx`, `PortfolioRiskTab.tsx`, `CalculationExplainabilityDrawer.tsx`, `ai/ask/route.ts`, `gemini.ts`, `nlWhatIfEngine.ts`.
- **Frontend Performance, Pagination, Accessibility & Jobs/DLQ UI:** `next/dynamic` for `WealthIntelligencePanel`, TanStack Query deduplication (`usePortfolioQueries.ts`), paginated `fetchTransactionsPage`/`fetchTransfersPage` (`limit: 100`), `React.memo` list rows & charts, keyboard-navigable accessible SVG charts, `EmptyState`/`Skeleton` coverage (`LoansSection`, `WealthVaultSection`, `SettingsSection`), and user Outbox DLQ retry UI (`SettingsIntegrationsHeader.tsx`, `/api/v1/jobs/outbox`).
- **Mobile Hardening, BFF Parity & Test Suite:** `AuthContext.tsx` (`AppState` refresh + session expiry recovery), `webApiClientCore.ts` + `FinancialContext.tsx` BFF integration (Analytics, Notifications, Reconciliation, Security/Session Revoke, 1/3/5/10y Forecast), `mobile/scripts/runMobileTests.mjs`, and CI wiring.
- **OpenAPI 3.1.0 Generator & Python Benchmarks:** `scripts/generateOpenApiSpec.mjs` (`94` paths, `201` operations) and `scripts/benchmarkCalculations.py`.

### 1.2 Implemented But Not Fully Verified (Environment / External Runtime Bounds)
- **Live Production/Staging Deployment of `20261229000001`, `20261229000002` & `20261230000001`:** Replayed cleanly in PGlite (`tests/migrationReplayAndRls.test.ts` and `tests/securityPhase2.test.ts`); push to remote Supabase Staging/Production happens via CI/migrations workflow.
- **Secondary Ledger Write Paths & Upload Validation Parity (Completed 2026-12-31):** Mirror `ledger_journals` entries (`SCHEMA_NOT_APPLIED`-tolerant) are now wired into `family/route.ts`, `statements/route.ts` (reversals on statement transaction purge), `transactions/rules/route.ts` (restored `is_transfer` rows), and `webhooks/telegram/route.ts` (expense, income, transfer, and undo reversals). `src/lib/backend/uploadValidation.ts` now enforces full OOXML ZIP central directory structure, zip-slip path safety, zip-bomb size/ratio limits, and embedded XML XXE guards at the Next.js edge (`validateXlsxArchiveBuffer`).
- **Forex USD Desk & Mobile Parity (Completed 2026-12-31):** `ForexSection.tsx` includes Live FX Spot Desk ticker, Interactive FX Converter (`convertForexAmount`), USD/INR display toggle across KPIs/positions/exposure, and trade rate formatting. Mobile app (`InvestmentsScreen.tsx`, `DashboardScreen.tsx`, `FinancialContext.tsx`, `webApiClientCore.ts`) includes Forex USD Desk BFF parity (`fetchForexPositions`, `fetchForexRates`).
- **Native Mobile Binaries & Physical Device Flows:** `mobile` TypeScript (`tsc --noEmit`), `mobile/scripts/runMobileTests.mjs`, and `verifyAfceEngine.js` pass, while native APK/AAB/IPA compilation (`expo-secure-store` native linking and `arthax://` deep-link intents on physical Android/iOS devices) requires EAS / Xcode / Android SDK.
- **Browser MFA TOTP Enrollment Against Live Supabase Auth:** Tested via mocked Supabase `auth.mfa` hooks (`tests/frontendPhase2.test.ts`); live QR scan & TOTP challenge require an interactive Supabase Auth session.

### 1.3 Existing and Retained
- Core Next.js App Router BFF architecture (`createApiRoute`, `src/proxy.ts` CSP nonces), AES-256-GCM credential encryption (`src/utils/crypto.ts`), Upstash Redis versioned tenant cache (`src/utils/tenantCache.ts`), Sentry PII-scrubbed telemetry, Playwright mock-backend E2E suite (`core-journeys.spec.ts`, `security-headers.spec.ts`), and `ARTHAXBK` v2 backup encryption & restore verification pipeline.

### 1.4 Not Implemented
- **WebAuthn / Passkey Enrollment:** Supabase Free tier passkey enrollment is not enabled; `SettingsSecurityCentreTab.tsx` performs capability inspection only and discloses availability honestly.
- **Multi-User Ledger Accounting & Live Mutual Fund Underlying Stock Constituents:** App remains personal/family-scoped; MF overlap remains scheme-metadata/name heuristic with explicit `requires_constituent_holdings_for_exact_overlap: true` disclosure until third-party AMC constituent feeds are licensed.

### 1.5 Blocked by External Action / Tooling
- **Unavailable Local External Clis:** `gitleaks`, `k6`, `zap`/`zaproxy`, `trivy`, and `schemathesis` are not installed locally, and host `psql`/`pg_dump`/WSL are absent (real PG 17.12 verification ran via `postgres:17-alpine` Docker; `pip-audit 2.10.1` ran cleanly with `--cache-dir`, finding 0 vulnerabilities; CI regex secret scan passed across `868` files with `0` hits).
- **Owner / External Actions Required Before Production Sign-Off:**
  1. Push changes and allow `.github/workflows/supabase_migrations.yml` to apply `20261229000001` & `20261229000002` to Staging (`verifyStagingIsolation.ts`) and Production.
  2. Complete independent CA statutory sign-off before removing `AY 2027-2028` advisory disclaimers (`tax_policy.json`).
  3. Trigger `supabase_backup.yml` `workflow_dispatch` on `production-backup` after deployment to confirm live PG 17 restore with the `5` new `20261229000002` tables (`81` migrations total).

### 1.6 Deferred Because Unnecessary / Not Justified
- **Polars / DuckDB / PyArrow Compute Rewrite & Rust Extensions:** Benchmarked (`1,000`–`10,000` rows in `18ms`–`1,792ms` with `<9.6 MB` RAM; TS fallback at `8,007.4 ops/s`). Not justified due to decimal precision requirements and Vercel `250 MB` serverless bundle limits.
- **Standalone OpenTelemetry Collector:** Deferred; `X-Request-Id` correlation + Sentry + Redis durable telemetry already satisfy operational observability without collector infrastructure cost.

---

## 2. Migrations Added & Key File Changes

- **New SQL Migrations (`supabase/migrations/`):**
  - `20261229000001_harden_telegram_linking_and_atomic_rpcs.sql` — SHA-256 single-use `telegram_link_token_hash` + 15-min expiry, direct-write trigger guard, restored expense/income RPC protections.
  - `20261229000002_double_entry_ledger_security_and_recon_audit.sql` — `security_events`, `ledger_accounts`, `ledger_journals`, `ledger_postings` (+ deferred balance constraint & immutability triggers), `fn_post_ledger_journal`, extended `transaction_revisions` triggers, `reconciliation_issue_events`, and FK indexes.
- **Key New Backend/Frontend/Mobile/Ops Files:**
  - `src/app/api/v1/security/{status,reauth,sessions/revoke}/route.ts`, `src/lib/backend/stepUpAuth.ts`
  - `src/app/api/v1/ledger/journals/route.ts`, `src/lib/backend/ledgerJournal.ts`
  - `src/components/settings/{SettingsSecurityCentreTab,StepUpReauthModal}.tsx`, `src/hooks/useSecurityMfa.ts`
  - `src/components/intelligence/{WealthForecastTab,PortfolioRiskTab,CalculationExplainabilityDrawer,ReconciliationCentreTab}.tsx`
  - `mobile/scripts/runMobileTests.mjs`, `scripts/generateOpenApiSpec.mjs`, `scripts/openapi.arthax.json`, `scripts/benchmarkCalculations.py`
  - `tests/{migrationReplayAndRls,securityPhase2,accountingAndEnginePhase2,frontendPhase2,auditRemediation20261229}.test.ts`, `calculation_engine/testing/unit_tests/test_{phase2_engines,audit_remediation_20261229}.py`

---

## 3. Final Phase 11 Verification Ledger (`#51`)

| Check | Command / Target | Result | Timing |
| --- | --- | --- | --- |
| Real PostgreSQL 17.12 | `postgres:17-alpine` Docker (`81` migrations, deferred constraint, 5x concurrent RPC, RLS, `8/8` immutability, `19` indexes/`EXPLAIN`, ACL `pg_dump` -> restore + `backupVerify.sql`) | PASS (`RESTORE_VERIFY_OK tables=63 policies=194 secdef_functions=45 total_rows=9`) | `13.73s` replay |
| TypeScript | `npm run typecheck` | PASS (`0` errors) | `5.57s` |
| ESLint | `npm run lint` | PASS (`0` errors, `0` warnings) | `73.98s` |
| Vitest Suite | `npm test` | PASS (`165/165` files, `1,192/1,192` tests) | `82.98s` |
| Python Pytest | `npm run test:py` | PASS (`501/501` passed, `0` failed) | `32.69s` |
| Production Build | `npm run build` | PASS (`101` route entries) | `139.90s` |
| Playwright E2E | `npm run test:e2e` | PASS (`5/5` Chromium specs) | `131.60s` |
| Mobile Suite | `cd mobile && npm run typecheck && npm test && npm run verify:afce` | PASS (`0` TS errors, `4/4` test groups, `4/4` AFCE) | `14.39s` / `1.54s` / `0.78s` |
| OpenAPI Spec | `node scripts/generateOpenApiSpec.mjs --check` | PASS (`94` paths, `201` operations) | `0.15s` |
| Supply Chain & Secrets | `npm audit --omit=dev` + `pip-audit 2.10.1` + CI regex scan (`868` files) | PASS (`0` Node vulns, `0` Python vulns, `0` secret hits) | `3.18s` / `35.85s` |
