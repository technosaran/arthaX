# ArthaX — Test Coverage & Verification Report

**Audit Date:** 2026-12-18  
**Verified Commits:** `1c20c49` -> `c61bb70` -> `e091d2f` -> current remediation release

---

## 1. Executed Test Suites & Live CI Workflows

| Suite | Command / Workflow | Scope | Result |
|---|---|---|---|
| **ESLint** | `npm run lint` | Entire Next.js / TypeScript / test codebase | **Passed** (`0` errors, `0` warnings) |
| **Web TypeScript** | `npm run typecheck` | `tsc --noEmit` across `src/`, `scripts/`, `tests/` | **Passed** (`0` errors) |
| **Vitest Unit, API & PGlite DB Suite** | `npm test` (`vitest run --maxWorkers=2`) | 134 test files including PGlite full migration replay (`20261218000002`), F&O date-effective & contract-note tests, Sec 87A parity, key-lineage rotation regression, backup crypto & `backupVerify.sql`, golden financial parity, and API hardening | **134 files passed, 993 tests passed, 0 failed** |
| **Python AFCE & Ingestion Pytest Suite** | `npm run test:py` | Precision & explicit `CalculationStatus` + Hypothesis invariants, date-effective F&O STT, Sec 87A special-rate CG threshold, Dietz/TWR/Bonus+Split FIFO, 6 bank adapters + header-weighted bank detection + SBI footer guards + CAMS CAS Switch reconciliation, FastAPI integration routes | **419 passed, 0 failed** (`24.87s`, 3 third-party deprecation warnings) |
| **Playwright End-to-End (Chromium)** | `npm run test:e2e` | Unauth redirects, login hydration, dashboard financial consistency, module navigation, expense creation, mobile viewport (`390x844`), two-user UI isolation, CSV upload reconciliation, `SCANNED_PDF_OCR_UNAVAILABLE`, and tax approval UI | **4 passed, 0 failed** (`1.9m`, against `tests/e2e/mock-backend.cjs`) |
| **Concurrency & Atomicity Benchmark** | `npx tsx scripts/runConcurrencyBenchmark.ts` | `10 / 100 / 1,000` local concurrency (TS embedded engines, PGlite atomic RPC/outbox dedup, FastAPI ASGI) + bounded live Production `/api/health` (`10`, `50`) & `/api/py/health` (`10`) probes | **100% pass across all 12 benchmark tiers** |
| **Mobile TypeScript & AFCE** | `cd mobile && npx tsc --noEmit && node scripts/verifyAfceEngine.js` | Mobile client types & integer-paise financial math verification | **0 TS errors**, **4/4 AFCE checks passed** |
| **Live Staging Isolation Check** | `npx tsx --env-file=.env.local scripts/verifyStagingIsolation.ts` | Live `arthaX-staging` (`vpqsjvnfiilxxqpnfbqb`): `anon` read/RPC rejection + 2-user JWT horizontal isolation across 10 tables + cross-user RPC rejection | **Passed** (`STAGING_ISOLATION_EXIT=0`) |
| **Live GitHub CI Quality Gate** | `CI / Production Quality Gate` (`50227831147`) | All 8 CI jobs (Vitest, Pytest, Mobile, PGlite, Playwright, Lint/TSC, Audit/Secret Scan, Production Build) | **Passed** (`8/8` jobs green) |
| **Live Migration Deployment** | `Deploy Supabase Migrations` (`50227831205`) | PGlite pre-check + Production `supabase db push` applying `20261218000001` | **Passed** (`2/2` jobs green) |
| **Live Production Smoke Check** | `Production Smoke Check` (`50228143109`) | Vercel `production` deployment `/api/health` and `/api/py/health` verification | **Passed** (`25s`) |
| **Live Backup & Ephemeral Restore Drill** | `Nightly Supabase Database Backup` (`50229108602`) | Encrypted Production dump + AES-256-GCM verify + ephemeral PG 17 restore (`154914638315`: `RESTORE_VERIFY_OK tables=42 policies=139 secdef_functions=37 total_rows=4866`, 42/42 parity) + synthetic smoke drill (`154914638563`) | **Passed** (`2/2` jobs green) |
| **Dependency Supply Chain** | `npm audit --omit=dev` | Production npm dependency tree | **0 vulnerabilities** |

---

## 2. New Regression Coverage Added in This Remediation

1. **`tests/migrationReplay202612.test.ts`**: Added live PGlite drift-simulation test reproducing Staging (`Allow public ...`, `increment_account_balance`, `decrement_account_balance`) and Production (`Allow anon dev ... bullion ...`) policy/RPC drift and verifying `20261218000001_reconcile_staging_prod_security_and_rls.sql` removes all insecure policies and legacy RPCs. Also checks `handle_new_user` is revoked from `authenticated`.
2. **`tests/backupSecurityAndRecovery.test.ts`**: Added assertion verifying `scripts/verifyBackupRestore.sh` creates `extensions` schema (`CREATE SCHEMA IF NOT EXISTS extensions;`) prior to schema restoration.
3. **`calculation_engine/testing/unit_tests/test_precision.py`**: Added unit and Hypothesis property-based tests for `require_decimal`, `divide_with_status`, and `percentage_with_status` (`MISSING_INPUT`, `INVALID_INPUT`, `ZERO_DENOMINATOR`, `VALID`).
4. **`calculation_engine/testing/unit_tests/test_portfolio_engine.py` & `test_investment_engine.py`**: Added tests verifying `calculation_status`, `metric_statuses`, `absolute_return_percent_defined`, `total_return_percent_defined`, and `profit_factor_defined` under zero-investment and incomplete-cost-basis scenarios.
5. **`calculation_engine/testing/unit_tests/test_golden_statements.py`**: Added golden tests for semicolon-delimited CP1252 CSVs, noisy high-count vs low-discrepancy candidate scoring, page-level `ocr_page_confidences`, multi-channel IMPS/NEFT/RTGS/POS/ATM + refund classification, same-day distinct RRNs, corrupt PDF quarantine, and AES-256 wrong/right password handling.
6. **`tests/portfolioMetricsParity.test.ts`, `tests/bullion.test.ts`, `tests/telegram.test.ts`**: Added end-to-end Python/TS differential parity for `CalculationStatus` and nullable `absolute_return_percent_defined` across zero-cost-basis bonus shares, sell-exceeding-lots incomplete cost basis, and partial FIFO sales with dividends, plus UI/Telegram `N/A` zero-denominator tests.
7. **`scripts/verifyStagingIsolation.ts`**: Fixed table/column probes (`accounts`, `user_settings.id`) and added `anon` table SELECT, `anon` legacy balance RPC, and cross-user `fn_record_expense_atomic` checks across 10 tables.
8. **F&O Date-Effective STT, Key-Lineage, Index Parity, Sec 87A & Golden Corpus Expansion (`fno.test.ts`, `test_fno_engine.py`, `securityRemediation.test.ts`, `migrationReplay202612.test.ts`, `test_tax_engine.py`, `taxAdvancedUpgrades.test.ts`, `test_portfolio_engine.py`, `test_golden_statements.py`, `test_cas_cams_adapter.py`):** Added tests for `PRE_OCT_2024` / `FINANCE_ACT_2_2024` / `FINANCE_ACT_2026` STT schedules and contract-note overrides, legacy key rotation to `enc_v1_primary`, 7 reconciled Staging FK indexes, combined Total Income Sec 87A threshold across Python/TS, hand-verified Modified Dietz/TWR/Bonus+Split FIFO, Kotak/Indian Bank/SBI multi-page PDFs, and CAMS CAS Switch reconciliation.
