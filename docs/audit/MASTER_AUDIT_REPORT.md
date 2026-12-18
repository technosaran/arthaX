# ArthaX — Master Engineering Audit Report

**Audit Date:** 2026-12-18  
**Baseline Commit Inspected:** `83fd054a829d8dc8e6a6214fb0824f0609ad18b0` (`main`)  
**Production URL:** `https://arthax.vercel.app`  
**Connected Databases Audited (Read-Only / Staging Remediated):**  
- Production: `fvpfzbuoizzjwgekuhot` (`arthaX`, PostgreSQL 17.11, `ap-south-1`, 67 recorded migrations prior to this remediation)  
- Staging: `vpqsjvnfiilxxqpnfbqb` (`arthaX-staging`, PostgreSQL 17.12, `ap-south-1`, 67 recorded migrations prior to this remediation)  

---

## 1. Executive Summary

This end-to-end engineering audit and remediation pass inspected the live `arthaX` codebase, GitHub Actions CI/CD and backup logs, live Vercel production health endpoints, and the live PostgreSQL catalogs of both the **Production** and **Staging** Supabase projects.

### Key Discoveries & Remediations

1. **Live Database Catalog Drift (P0 — Confirmed & Remediated on Staging; Forward Migration Ready for Production):**
   - **Staging (`vpqsjvnfiilxxqpnfbqb`)** carried 19 permissive `{public}` RLS policies (`Allow public ...` on `accounts`, `budgets`, `expenses`, `income`, `user_settings`), 2 legacy `anon`-executable `SECURITY DEFINER` balance RPCs (`increment_account_balance`, `decrement_account_balance`) with mutable `search_path` and no `auth.uid()` check, 4 atomic RPCs with `search_path=public` (missing `pg_temp`), 108 `auth_rls_initplan` performance warnings, 27 `multiple_permissive_policies` warnings, and 1 duplicate index (`idx_automation_jobs_created`). Running `scripts/verifyStagingIsolation.ts` before remediation directly reproduced cross-user `expenses` leakage between User A and User B.
   - **Production (`fvpfzbuoizzjwgekuhot`)** — contrary to earlier static assumptions — still carried **8 permissive `{anon}` RLS policies** (`Allow anon dev select/insert/update/delete bullion holdings` and `Allow anon dev ... bullion transactions` with `qual=true` / `with_check=true`) plus 4 `auth_rls_initplan` warnings on `fno_executions`.
   - **Fix:** Authored idempotent forward migration `supabase/migrations/20261218000001_reconcile_staging_prod_security_and_rls.sql`, verified it in PGlite (including drift-simulation tests), applied and verified it against **Staging**, reducing Staging advisor security/performance issues from 161 to 0 actionable DB warnings (remaining 17 `authenticated_security_definer_function_executable` verified caller-bound via `auth.uid()`, plus 1 platform auth HIBP advisory). Production was **not** modified directly and awaits standard CI/CD migration deployment (`supabase_migrations.yml`) on merge.

2. **Disaster Recovery Restore Verifier Failure (P0 — Confirmed & Fixed):**
   - GitHub Actions run `50185532616` (`Nightly Supabase Database Backup`) proved AES-256-GCM encryption, SHA-256 verification, and decryption succeeded, while ephemeral Postgres 17 restore failed at `CREATE EXTENSION IF NOT EXISTS "pg_stat_statements" WITH SCHEMA "extensions";` (`ERROR: schema "extensions" does not exist`).
   - **Fix:** Updated `scripts/verifyBackupRestore.sh` to pre-create `extensions`, `graphql`, and `vault` schemas in `STUBS_SQL`, and added a regression assertion in `tests/backupSecurityAndRecovery.test.ts`.

3. **Production Smoke Check Workflow Skipped (P1 — Confirmed & Fixed):**
   - GitHub Actions runs `50185963214` and `50185565668` skipped because `.github/workflows/production_smoke_check.yml` checked `github.event.deployment.environment == 'Production'` whereas GitHub/Vercel emits lowercase `'production'`.
   - **Fix:** Updated `.github/workflows/production_smoke_check.yml` to accept both `'production'` and `'Production'`.

4. **Financial Calculation Status Semantics (P1 — Hardened):**
   - Added `CalculationStatus` (`VALID`, `MISSING_INPUT`, `INVALID_INPUT`, `ZERO_DENOMINATOR`, `INCOMPLETE_COST_BASIS`, `STALE_MARKET_DATA`, `CALCULATION_ERROR`), `require_decimal()`, `divide_with_status()`, and `percentage_with_status()` to `calculation_engine/core/precision.py`, and wired explicit `calculation_status`, `metric_statuses`, and `*_defined` nullable metrics into `portfolio_engine.py`, `investment_engine.py`, and `networth_engine.py` so undefined or incomplete-cost-basis ratios never masquerade as `0.00%`.

5. **Statement Parser Candidate Selection & OCR Diagnostics (P1 — Hardened):**
   - Replaced raw transaction-count candidate selection in `calculation_engine/bank_ingestion/parser_registry.py` with a deterministic multi-factor scorer (`_score_candidate`) prioritizing mathematical reconciliation, bank-format alignment, completeness/direction confidence, date coverage, duplicate penalties, and OCR confidence.
   - Preserved per-page OCR/text extraction diagnostics (`ocr_page_confidences`) in `base_adapter.py` and `generic_pdf_adapter.py`, and expanded `test_golden_statements.py`.

6. **Staging Isolation Verifier Fix (P1 — Fixed & Verified Live):**
   - `scripts/verifyStagingIsolation.ts` previously probed non-existent `bank_accounts` and filtered `user_settings` by non-existent `user_id`. Updated it to probe 10 real tables (`accounts`, `expenses`, `income`, `budgets`, `transfers`, `bullion_holdings`, `bullion_transactions`, `stock_holdings`, `mutual_fund_holdings`, `user_settings` via `id`), `anon` table access, `anon` execution of legacy balance RPCs, and cross-user `fn_record_expense_atomic` rejection. Verified passing against live Staging.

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
