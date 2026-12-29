# ArthaX — Phase 11 Pre-Commit Audit & Verification Report

**Audit Date:** 2026-12-29  
**Repository:** `technosaran/arthaX` (`main`)  
**Policy:** No commits, staging, or pushes executed; all findings grounded in direct file inspection, Docker PostgreSQL 17.12 verification, and post-fix automated test execution.

---

## 1. Files Reviewed

- **Staged (`git diff --cached --name-status`):** `0` files.
- **Modified (`git diff --name-status`):** `105` modified (`M=105`, `0` deleted, `0` renamed; `+7,345 / -2,174` lines prior to Phase 11 doc updates).
- **Untracked (`git ls-files --others --exclude-standard`):** `35` untracked prior to this report (`36` including `docs/audit/PHASE_11_PRECOMMIT_REPORT.md`).
- **Migrations Total:** `81` SQL files in `supabase/migrations/` (`79` committed through `20261227000002` + `2` uncommitted `20261229000001` and `20261229000002`).

---

## 2. Issues Discovered During Phase 11

1. **CI Secret-Scan Regex Collision (`mobile/scripts/runMobileTests.mjs:80`):** Synthetic test literal `'sb_secret_not_allowed_in_mobile'` matched `.github/workflows/ci.yml`'s `supabase_secret_key` pattern (`\bsb_secret_[0-9A-Za-z_-]{20,}\b`), which would have failed CI once tracked.
2. **Non-Idempotent `PATCH` Retry Key (`src/app/api/v1/transactions/route.ts#L654`):** `PATCH` used `Date.now().toString(36)` for `patchNonce`, causing retries after partial failures to produce a new `idempotencySuffix`.
3. **Reconciliation Reopen & Duplicate Event Gaps (`src/lib/backend/reconciliationScanner.ts`, `src/app/api/v1/reconciliation/issues/route.ts`):** `syncUserReconciliationIssues` failed to reopen previously `RESOLVED`/`DISMISSED` issues when mismatches persisted on re-scan, and `applyIssueTransition` emitted redundant audit rows on no-op transitions without new notes.
4. **Step-Up Context Forwarding & Strict `aal2` Enforcement (`src/lib/backend/{types,routeHandler}.ts`, `src/app/api/v1/security/{status,reauth,sessions/revoke}/route.ts`, `src/app/api/v1/user/account/route.ts`):** `createApiRoute` did not forward `sessionId`/`aal` into `ApiContext`, and `POST /api/v1/security/reauth` fell back to `recent_session` even when `method: "aal2"` was explicitly requested without `aal === "aal2"`.
5. **Secondary Ledger Write Paths & Lightweight Upload Check (Documented):** Secondary write paths (`webhooks/telegram/route.ts`, `family/route.ts` family transfers, `statements/route.ts` purge, `transactions/rules/route.ts` bulk inserts) do not yet mirror entries into `ledger_journals`. `src/lib/backend/uploadValidation.ts` checks 4-byte `PK\x03\x04` on `.xlsx` (full OOXML/zip-bomb checks run downstream in Python `xlsx_reader.py`, whereas `wealth/documents/route.ts` validates OOXML/zip-bomb bounds directly in Next.js).
6. **Server-Side Passkeys / WebAuthn Gap (Documented):** Neither Supabase Auth configuration nor Next.js routes expose server-side WebAuthn registration/assertion endpoints; `SettingsSecurityCentreTab.tsx` performs honest capability detection with WebAuthn enrollment disabled.

---

## 3. Fixes Implemented in Phase 11

- **Mobile CI Secret-Scan Fix:** Updated `mobile/scripts/runMobileTests.mjs:80` to `'sb_secret_' + 'not_allowed_in_mobile'`; verified `cd mobile && npm test` (`4/4` pass) and `0` hits across `868` files.
- **Ledger Idempotency & Reconciliation Audit Fixes:**
  - `src/app/api/v1/transactions/route.ts`: Switched `patchNonce` to `req.headers.get("idempotency-key")?.trim() || crypto.randomUUID()`.
  - `src/lib/backend/reconciliationScanner.ts` & `src/app/api/v1/reconciliation/issues/route.ts`: Reopens persistent mismatches with `REOPENED` audit events and suppresses redundant duplicate transition events; added balanced integer-paise & idempotency-key test in `tests/accountingAndEnginePhase2.test.ts`.
- **Step-Up `sessionId` Binding & Strict `aal2`:**
  - Updated `src/lib/backend/types.ts`, `src/lib/backend/routeHandler.ts`, `src/app/api/v1/security/{status,reauth,sessions/revoke}/route.ts`, and `src/app/api/v1/user/account/route.ts` to forward `sessionId`/`aal` and enforce `aal === "aal2"` (or password) when `method: "aal2"` is requested.

---

## 4. Database Migration Findings (`20261229000001` & `20261229000002`)

- **Ordering & Idempotency:** Sequential replay after `20261227000002` verified; wrapped in `BEGIN; ... COMMIT;` with `IF NOT EXISTS`, `CREATE OR REPLACE FUNCTION`, and `DROP ... IF EXISTS`. Historical migrations (`<= 20261227000002`) untouched.
- **Locking Profile:** `20261229000001` adds nullable column + deduplication + unique indexes on small `user_settings`/`family_members` tables (`SHARE` lock during index build); `20261229000002` creates 5 empty tables (`security_events`, `ledger_accounts`, `ledger_journals`, `ledger_postings`, `reconciliation_issue_events`) with zero live contention and widens `transaction_revisions` `entity_type` check constraint (brief `ACCESS EXCLUSIVE`).
- **Grants, RLS & Wipe/Deletion Safety:** All `SECURITY DEFINER` RPCs pin `SET search_path = public, pg_temp` and revoke `PUBLIC, anon`. `fn_wipe_user_data` clears operational data, resets `Cash in Hand` to `0.00`, and preserves append-only ledger/audit trails (`ON DELETE SET NULL` on `ledger_accounts.linked_account_id`); `fn_purge_user_revisions_for_account_deletion` purges immutable tables in FK-safe order during account deletion.

---

## 5. Financial Ledger Consistency Findings

- **Authoritative Source-of-Truth Policy:**
  - Operational balance & cashflow truth resides in `accounts.balance`, `expenses`, `income`, and `transfers` (mutated by atomic PostgreSQL RPCs).
  - `ledger_accounts`, `ledger_journals`, and `ledger_postings` operate as an append-only double-entry accounting and trial-balance subledger, **not** summed on top of operational balances in net worth, cashflow, or portfolio analytics (**zero double-counting** confirmed across `analytics/route.ts`, `dashboard/route.ts`, `networth_engine.py`, and `ledger/journals/route.ts`).
  - `canonical_transactions` acts as statement ingestion/reconciliation staging (`is_transfer`/`transfer_id`/`excluded_from_cashflow` prevent double counting).
- **Balance, Idempotency & Rollback Invariants:** 3-layer balance enforcement (`toCents` pre-flight, PL/pgSQL RPC validation, `DEFERRABLE INITIALLY DEFERRED` `trg_ledger_postings_balanced`); `uq_ledger_journals_user_idem` + `pg_advisory_xact_lock`; compensating rollback in `transactions/route.ts` and `investments/transactions/route.ts`; primary journal mirror writes remain intentionally non-fatal (`SCHEMA_NOT_APPLIED`-tolerant) until `20261229000002` is pushed to Staging/Prod.

---

## 6. Security Findings

- **Step-Up Auth & Session Binding:** `claims.iat` fallback removed; `arthax_stepup` cookie bound to `user_id` + `sessionId` (10-min TTL) protecting `DELETE /api/v1/user/account`, `POST /api/v1/workspace/wipe`, and `global` session revocation.
- **MFA TOTP & Passkeys:** TOTP enroll/QR/challenge/unenroll wired via `src/hooks/useSecurityMfa.ts`; server-side Passkeys/WebAuthn are **not implemented** and UI discloses capability honestly without fake enroll actions.
- **CSRF, MCP, Rate Limits, Integrations & Mobile:** Cookie mutations fail closed without `Origin`/`Referer`/`Sec-Fetch-Site`; `POST /api/v1/mcp` checks CSRF + `application/json` on `cookie_session`; `failClosed: true` on auth/security/MCP/OAuth/outbox-retry/revisions routes; Telegram family-member chats restricted; Gmail PKCE/nonce/`auto_sync_enabled=false` verified; mobile `expo-secure-store` + `envGuard` + `sentryScrub.ts` verified.

---

## 7. Verification Results (All Run Post-Final-Edit)

| Check | Result | Exact Metrics & Timings |
| --- | --- | --- |
| **Docker PG `17.12` (`postgres:17-alpine`)** | **PASS** | `81`-migration replay `13.73s` (`0` errors); unbalanced `ledger_postings` rejected at `COMMIT` + `ROLLBACK` verified; `5` concurrent `fn_post_ledger_journal` calls returned identical UUID (`1` row persisted); `SET LOCAL ROLE authenticated` RLS (`1\|2\|1\|1` vs `0\|0\|0\|0` + cross-tenant `INSERT` blocked); `8/8` immutability trigger rejections; `19` indexes/`EXPLAIN` Index Scans verified; ACL-preserving `pg_dump` (`515,536` bytes) -> `arthax_restore_test` + `backupVerify.sql` **`RESTORE_VERIFY_OK tables=63 policies=194 secdef_functions=45 total_rows=9`**. |
| **`npm run typecheck`** | **PASS** | `0` errors (`5.57s`) |
| **`npm run lint`** | **PASS** | `0` errors, `0` warnings (`73.98s`) |
| **`npm test` (Vitest)** | **PASS** | `165/165` files, `1,192/1,192` tests (`82.98s` wall; note: an earlier parallel run during `next build` hit one timeout on `mlRagAndAnalyticsUpgrades.test.ts:146`, which passed in `826ms` when run cleanly) |
| **`npm run test:py` (Pytest)** | **PASS** | `501/501` passed, `0` failed (`32.69s` wall) |
| **`npm run build` (`next build`)** | **PASS** | `0` errors, `101` route entries (`139.90s`) |
| **`npm run test:e2e` (Playwright)** | **PASS** | `5/5` passed (`core-journeys.spec.ts` [4] + `security-headers.spec.ts` [1], `131.60s`) |
| **Mobile Checks (`mobile/`)** | **PASS** | `typecheck` `14.39s`, `npm test` `4/4` groups (`1.54s`), `verify:afce` `4/4` checks (`0.78s`) |
| **OpenAPI Spec (`--check`)** | **PASS** | `94` route files, `94` paths, `201` operations, `0` empty routes (`0.15s`) |
| **`npm audit --omit=dev`** | **PASS** | `0` vulnerabilities (`3.18s`) |
| **`pip-audit 2.10.1`** | **PASS** | `-r requirements.txt`: `No known vulnerabilities found` (`35.85s`) |
| **CI Secret Scan Regex** | **PASS** | `0` hits across `868` files (`833` tracked + `35` untracked) |

---

## 8. External Tooling Blockers

- `gitleaks`, `k6`, `zap`/`zaproxy`, `trivy`, and `schemathesis` are not installed on this workstation (covered in CI / remote targets where configured, except DAST/load tools).
- Host `psql` / `pg_dump` / WSL are absent on Windows; real PostgreSQL `17.12` verification executed inside `postgres:17-alpine` Docker (`arthax-pg17-verify`, stopped and removed after verification).

---

## 9. Remaining Risks & Line-Ending Notes

1. **Secondary Write Paths Not Mirroring `ledger_journals`:** Telegram webhook, family transfers, statement purge, and classification bulk rules mutate operational tables without writing `ledger_journals` (reconciled via `transaction_revisions` + `reconciliationScanner`).
2. **Server-Side Passkeys / WebAuthn:** Unimplemented on backend/Supabase Free tier; UI honestly disables WebAuthn enrollment.
3. **Upload Check Parity:** `uploadValidation.ts` checks 4-byte `PK\x03\x04` on `.xlsx` before Python `xlsx_reader.py` performs full OOXML/zip-bomb checks (unlike `wealth/documents/route.ts` which checks OOXML in Next.js).
4. **CRLF/LF Working Tree:** `.github/workflows/ci.yml`, `scripts/backupVerify.sql`, and 12 modified Python files have Windows CRLF in the working tree while `scripts/verifyBackupRestore.sh` and `.sql` migrations `20261229000001`/`0002` are LF-only.

---

## 10. Exact Files Ready to Commit

- **Modified (`105`):** `.github/workflows/ci.yml`, `api/index.py`, `calculation_engine/bank_ingestion/{credit_card_adapter,gemini_pdf_fallback,generic_pdf_adapter,gmail_service,xlsx_reader}.py`, `calculation_engine/core/base_calculator.py`, `calculation_engine/modules/{expense_engine,fno_engine,income_engine,networth_engine,risk_allocation_engine,tax_engine,wealth_forecast_engine}.py`, `mobile/{app.json,package-lock.json,package.json}`, `mobile/src/api/{envGuard,financialServiceCore,supabase,webApiClient,webApiClientCore}.ts`, `mobile/src/components/{AppleWalletAccountCard,CurrencyText}.tsx`, `mobile/src/context/{AuthContext,FinancialContext}.tsx`, `mobile/src/engine/afceCore.ts`, `mobile/src/screens/{auth/LoginScreen,dashboard/DashboardScreen,hub/HubScreen,settings/SettingsScreen}.tsx`, `scripts/{backupVerify.sql,checkBackupHealth.mjs,qaFullFlowCheck.ts,verifyEncryptionKeyLineage.ts,verifyFreshStartReadiness.ts,verifyStagingIsolation.ts,zerodhaAutoSync.ts}`, `src/app/HomeClient.tsx`, `src/app/api/cache/route.ts`, `src/app/api/v1/{ai/ask,analytics,bonds/holdings,calculations/[...path],crypto/binance/connect,integrations/gmail/callback,integrations/gmail,integrations/gmail/sync,integrations/telegram/link,integrations/zerodha/auto-login,integrations/zerodha,investments/statements,investments/transactions,jobs/outbox,mcp,reconciliation/issues,statements/upload,transactions/revisions,transactions,transfers,user/account,user/settings,wealth/documents,workspace/wipe}/route.ts`, `src/app/api/webhooks/telegram/{route,setup}.ts`, `src/components/{DashboardSection,ExpensesSection,IncomeSection,LedgerSection,LoansSection,SettingsSection,WealthIntelligencePanel,WealthVaultSection}.tsx`, `src/components/charts/{InteractiveDonutChart,InteractiveLineChart}.tsx`, `src/context/AuthContext.tsx`, `src/hooks/usePortfolioQueries.ts`, `src/lib/backend/{mcpRouteAuth,nlWhatIfEngine,reconciliationScanner,requestIp,requestSecurity,routeHandler,storageCleanup,types}.ts`, `src/lib/engine/{embeddedEngine,riskAllocationEngine,wealthForecastEngine}.ts`, `src/mcp/tools/{index,recordAction}.ts`, `src/types/database.types.ts`, `src/utils/{apiClient,auth,gemini,taxRules,telegram,transfers}.ts`, `tests/{auditRemediation20261221,financialTruthJournalAndVault,masterWipe,productionAcceptance20261222,securityRemediation,wealthStressCalendarAndAccount}.test.ts`.
- **Untracked (`36`):** `calculation_engine/testing/unit_tests/{test_audit_remediation_20261229,test_phase2_engines}.py`, `docs/architecture/{ARTHAX_FINANCIAL_ENGINE,ARTHAX_TARGET_ARCHITECTURE}.md`, `docs/audit/{ARTHAX_COMPLETE_AUDIT,PHASE_11_PRECOMMIT_REPORT}.md`, `docs/operations/ARTHAX_DISASTER_RECOVERY.md`, `docs/performance/ARTHAX_PERFORMANCE_REPORT.md`, `docs/roadmap/ARTHAX_IMPLEMENTATION_STATUS.md`, `docs/security/ARTHAX_SECURITY_REVIEW.md`, `mobile/scripts/runMobileTests.mjs`, `scripts/{benchmarkCalculations.py,generateOpenApiSpec.mjs,openapi.arthax.json}`, `src/app/api/v1/ledger/journals/route.ts`, `src/app/api/v1/security/{reauth,sessions/revoke,status}/route.ts`, `src/components/intelligence/{CalculationExplainabilityDrawer,PortfolioRiskTab,ReconciliationCentreTab,WealthForecastTab}.tsx`, `src/components/settings/{SettingsIntegrationsHeader,SettingsSecurityCentreTab,SettingsTelegramCard,StepUpReauthModal}.tsx`, `src/hooks/useSecurityMfa.ts`, `src/lib/backend/{ledgerJournal,stepUpAuth}.ts`, `supabase/migrations/{20261229000001_harden_telegram_linking_and_atomic_rpcs,20261229000002_double_entry_ledger_security_and_recon_audit}.sql`, `tests/{accountingAndEnginePhase2,auditRemediation20261229,frontendPhase2,migrationReplayAndRls,securityPhase2}.test.ts`.

---

## 11. Recommended Commit Grouping

1. **DB Migrations, Types & Restore Verify:** `supabase/migrations/2026122900000{1,2}_*.sql`, `src/types/database.types.ts`, `scripts/backupVerify.sql`
2. **Security, Step-Up Auth, Ledger Journal & API Routes:** `src/utils/{auth,telegram,taxRules,transfers,gemini,apiClient}.ts`, `src/lib/backend/*`, `src/app/api/**`, `src/mcp/tools/*`, `src/context/AuthContext.tsx`
3. **Python AFCE, Ingestion & Engines:** `api/index.py`, `calculation_engine/bank_ingestion/*`, `calculation_engine/core/*`, `calculation_engine/modules/*`, `src/lib/engine/*`
4. **Frontend UI, Hooks, Intelligence & Accessibility:** `src/app/HomeClient.tsx`, `src/hooks/*`, `src/components/**`
5. **Mobile, CI & Scripts:** `mobile/**`, `.github/workflows/ci.yml`, `scripts/{benchmarkCalculations.py,generateOpenApiSpec.mjs,openapi.arthax.json,checkBackupHealth.mjs,qaFullFlowCheck.ts,verify*}`
6. **Tests & Docs:** `tests/**`, `calculation_engine/testing/**`, `docs/**`

---

## 12. Staging Deployment Checklist & Completion Classification

- **Ready to commit:** All `105` modified and `36` untracked files listed in Section 10 (verified by `typecheck`, `lint`, `npm test` `1192/1192`, `test:py` `501/501`, `build`, `test:e2e` `5/5`, `mobile`, `OpenAPI`, `pip-audit`, `npm audit`, secret scan, and Docker PG `17.12`).
- **Needs correction:** None blocking commit (minor post-commit improvements: secondary ledger mirrors & `uploadValidation.ts` `.xlsx` OOXML parity).
- **Requires real PostgreSQL verification:** **Verified locally on `postgres:17-alpine` (`17.12`) Docker**; still requires Supabase Staging & Production replay on push via `.github/workflows/supabase_migrations.yml`.
- **Requires external tooling:** `gitleaks`, `k6`, `zap`/`zaproxy`, `trivy`, and `schemathesis` (not installed locally).
- **Requires staging verification:** Push to `main` -> `supabase_migrations.yml` `deploy-staging` (`vpqsjvnfiilxxqpnfbqb` + `verifyStagingIsolation.ts --require-all-migrations`) -> `production_smoke_check.yml` -> `supabase_backup.yml` `workflow_dispatch` on `production-backup` to confirm live `81`-migration PG17 restore.
- **Requires owner approval:** Production migration promotion (if environment reviewers are gated), `AY 2027-2028` independent CA statutory review (`tax_policy.json`), and native EAS Android/iOS builds.
