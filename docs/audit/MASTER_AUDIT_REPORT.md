# ArthaX — Master Engineering Audit Report

**Audit Date:** 2026-12-18  
**Verified Commits:** `83fd054a` -> `1c20c49` -> `c61bb70` -> `e091d2f` -> current remediation release (`main`)  
**Production URL:** `https://arthax.vercel.app`  
**Connected Databases Audited & Verified:**  
- Production: `fvpfzbuoizzjwgekuhot` (`arthaX`, PostgreSQL 17.11, `ap-south-1`, `69` migrations applied including `20261218000002`; `20261218000003` immutable `transaction_revisions` queued for CI push on `main`)  
- Staging: `vpqsjvnfiilxxqpnfbqb` (`arthaX-staging`, PostgreSQL 17.12, `ap-south-1`, `70` migrations applied including `20261218000001`–`20261218000003`)  

---

## 1. Executive Summary

This end-to-end engineering audit and remediation pass inspected the live `arthaX` codebase, GitHub Actions CI/CD and backup logs, live Vercel production health endpoints, and the live PostgreSQL catalogs of both the **Production** and **Staging** Supabase projects, followed by full CI, migration, smoke-check, and backup restore verification.

### Key Discoveries & Remediations

1. **Live Database Catalog Drift (P0 — Remediated & Verified Live on Both Staging and Production):**
   - **Staging (`vpqsjvnfiilxxqpnfbqb`)** carried 19 permissive `{public}` RLS policies (`Allow public ...` on `accounts`, `budgets`, `expenses`, `income`, `user_settings`), 2 legacy `anon`-executable `SECURITY DEFINER` balance RPCs (`increment_account_balance`, `decrement_account_balance`) with mutable `search_path` and no `auth.uid()` check, 4 atomic RPCs with `search_path=public` (missing `pg_temp`), 108 `auth_rls_initplan` performance warnings, 27 `multiple_permissive_policies` warnings, and 1 duplicate index (`idx_automation_jobs_created`). Running `scripts/verifyStagingIsolation.ts` before remediation directly reproduced cross-user `expenses` leakage between User A and User B.
   - **Production (`fvpfzbuoizzjwgekuhot`)** carried **8 permissive `{anon}` RLS policies** (`Allow anon dev select/insert/update/delete bullion holdings` and `Allow anon dev ... bullion transactions` with `qual=true` / `with_check=true`) plus 4 `auth_rls_initplan` warnings on `fno_executions`.
   - **Fix & Live Verification:** Authored idempotent forward migration `supabase/migrations/20261218000001_reconcile_staging_prod_security_and_rls.sql`, verified it in PGlite (including drift-simulation tests), applied and verified it on **Staging**, and deployed it to **Production** via `Deploy Supabase Migrations` run `50227831205`. Live catalog queries and `supabase db advisors` on both Staging and Production now report `0` permissive `{public}`/`{anon}` policies, `0` mutable `search_path` functions, `0` `anon`-executable functions, `0` `auth_rls_initplan` warnings, `0` duplicate policies/indexes, and `18` total advisors (`17` caller-bound `authenticated_security_definer_function_executable` + `1` Pro-plan `auth_leaked_password_protection`).

2. **Disaster Recovery Restore Verifier Failure (P0 — Confirmed, Fixed & Verified Live):**
   - Live run diagnostics (`50185532616` and `50228284447`) revealed three distinct restore-drill blockers: missing `extensions` schema bootstrap (`ERROR: schema "extensions" does not exist`), managed Supabase platform schema data (`auth.audit_log_entries`) in `data.sql` during ephemeral non-Supabase PG 17 restores, and an outdated `title` column in `.github/workflows/supabase_backup.yml`'s `canonical_transactions` synthetic seed.
   - **Fix & Live Verification:** Updated `scripts/verifyBackupRestore.sh` to create `extensions`/`graphql`/`vault` schemas and filter managed platform schema `COPY`/`setval` streams during ephemeral restore drills (without removing them from the encrypted archive), and fixed `.github/workflows/supabase_backup.yml` seed columns (`original_narration`, `normalized_narration`). Re-dispatched `Nightly Supabase Database Backup` run `50229108602`: **both** `Encrypted Supabase DB Dump & Restore Verification` (`154914638315`: `RESTORE_VERIFY_OK tables=42 policies=139 secdef_functions=37 total_rows=4866`, 42/42 table parity) and `Backup Crypto & Ephemeral Restore Smoke Drill` (`154914638563`) **PASSED**.

3. **Production Smoke Check Workflow Skipped (P1 — Confirmed, Fixed & Verified Live):**
   - GitHub Actions runs `50185963214` and `50185565668` skipped because `.github/workflows/production_smoke_check.yml` checked `github.event.deployment.environment == 'Production'` whereas GitHub/Vercel emits lowercase `'production'`.
   - **Fix & Live Verification:** Updated `.github/workflows/production_smoke_check.yml` to accept both `'production'` and `'Production'`; `Production Smoke Check` run `50228143109` triggered and **PASSED** (`25s`), verifying `/api/health` and `/api/py/health`.

4. **Financial Calculation Status Semantics (P1 — Hardened):**
   - Added `CalculationStatus` (`VALID`, `MISSING_INPUT`, `INVALID_INPUT`, `ZERO_DENOMINATOR`, `INCOMPLETE_COST_BASIS`, `STALE_MARKET_DATA`, `CALCULATION_ERROR`), `require_decimal()`, `divide_with_status()`, and `percentage_with_status()` to `calculation_engine/core/precision.py`, and wired explicit `calculation_status`, `metric_statuses`, and `*_defined` nullable metrics into `portfolio_engine.py`, `investment_engine.py`, and `networth_engine.py` so undefined or incomplete-cost-basis ratios never masquerade as `0.00%`.

5. **Statement Parser Candidate Selection & OCR Diagnostics (P1 — Hardened):**
   - Replaced raw transaction-count candidate selection in `calculation_engine/bank_ingestion/parser_registry.py` with a deterministic multi-factor scorer (`_score_candidate`) prioritizing mathematical reconciliation, bank-format alignment, completeness/direction confidence, date coverage, duplicate penalties, and OCR confidence.
   - Preserved per-page OCR/text extraction diagnostics (`ocr_page_confidences`) in `base_adapter.py` and `generic_pdf_adapter.py`, and expanded `test_golden_statements.py`.

6. **Staging Isolation Verifier Fix (P1 — Fixed & Verified Live):**
   - `scripts/verifyStagingIsolation.ts` previously probed non-existent `bank_accounts` and filtered `user_settings` by non-existent `user_id`. Updated it to probe 10 real tables (`accounts`, `expenses`, `income`, `budgets`, `transfers`, `bullion_holdings`, `bullion_transactions`, `stock_holdings`, `mutual_fund_holdings`, `user_settings` via `id`), `anon` table access, `anon` execution of legacy balance RPCs, and cross-user `fn_record_expense_atomic` rejection. Verified passing against live Staging.

7. **Follow-Up Hardening Pass (`ISS-011`–`ISS-014`, 2026-12-18):**
   - Implemented date-effective Finance Act 2026 F&O STT schedules (`0.05%` FUT / `0.15%` OPT from `2026-04-01`) + contract-note priority across Python, TS, and `/api/v1/fno/positions`.
   - Verified `12/12` Production encrypted credential fields on `enc_v1_primary` (`legacyKeySafeToRetire: true`) via `scripts/verifyEncryptionKeyLineage.ts` + key-rotation tests.
   - Reconciled all 7 missing Staging FK indexes (`20261218000002`, `PROD_ONLY: []`, `0` Staging performance advisors).
   - Fixed Sec 87A combined Total Income check across `tax_engine.py` & `embeddedEngine.ts`, header-weighted bank detection (`generic_pdf_adapter.py`), SBI PDF footer handling (`sbi_adapter.py`), and executed `10 / 100 / 1,000` local + bounded live health concurrency benchmarks (`scripts/runConcurrencyBenchmark.ts`).

---

## 2. Deliverable Index

- [CONFIRMED_ISSUES.md](./CONFIRMED_ISSUES.md)
- [REMEDIATION_LOG.md](./REMEDIATION_LOG.md)
- [SECURITY_AUDIT.md](./SECURITY_AUDIT.md)
- [FINANCIAL_ACCURACY_REPORT.md](./FINANCIAL_ACCURACY_REPORT.md)
- [PARSER_ACCURACY_REPORT.md](./PARSER_ACCURACY_REPORT.md)
- [PERFORMANCE_REPORT.md](./PERFORMANCE_REPORT.md)
- [PRODUCTION_READINESS.md](./PRODUCTION_READINESS.md)
- [TEST_COVERAGE_REPORT.md](./TEST_COVERAGE_REPORT.md)
- [TARGET_ARCHITECTURE.md](../architecture/TARGET_ARCHITECTURE.md)
