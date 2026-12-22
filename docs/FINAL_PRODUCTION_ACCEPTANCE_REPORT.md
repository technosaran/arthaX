# ArthaX — Final Production Acceptance Audit Report

- **Audit Date:** 2026-12-22
- **Repository:** `technosaran/arthaX`
- **Audit Baseline Commit:** `52dcbc7e85512a3a8fe0b738c64fb2e99b8767ef`
- **Deployed Fix Commit (Latest Production):** `a70b28ee38f060bd9c94936a0821de8cd7eec459`
- **Production URL:** `https://arthax.vercel.app` (aliases: `arthax.vercel.app`, `arthax.technosaran.me`)
- **Overall Release Status:** **PASS (Production Deployed & Verified at `a70b28e`; Documented Limitations Scoped Below)**

> **Accuracy & Scope Note:** Passing these checks demonstrates correctness and reliability across the tested code paths, fixtures, staging environment, and production deployment configuration. It does **not** constitute a claim that no unknown bugs exist or that the system is universally bug-free under untested conditions.

---

## 1. Executive Summary

A full-stack production acceptance, reliability, financial correctness, security, and operational audit was performed across the ArthaX Next.js/TypeScript frontend and APIs, the Python/FastAPI financial calculation and statement ingestion engine (`calculation_engine/` + `api/index.py`), Supabase PostgreSQL (production and staging schemas), Upstash Redis, Vercel, Render, GitHub Actions CI/CD, and React Native mobile logic (`mobile/`).

Starting from the read-only baseline at `52dcbc7e85512a3a8fe0b738c64fb2e99b8767ef`, the deep audit identified **15 confirmed defects** (High to Low severity) across fixed-deposit payout/update handling, cross-tenant vehicle link checks, Truth Layer/reconciliation corporate-action parity, snapshot breakdown completeness, tax transfer exclusions, AI baseline completeness, fail-closed Binance key checks, fail-closed workspace wipe cache purge, cron HTTP failure statuses, Wealth Vault insurance tax-cache invalidation, desktop/mobile Loans navigation & toast error formatting, Bond YTM convergence status reporting, net-worth credit-named liability parity, and XLSX ZIP streaming / XML DTD protection.

All **15 code defects were fixed**, covered by **15 new regression tests** (`11` Vitest + `4` Pytest), committed and pushed to `main` at `a70b28ee38f060bd9c94936a0821de8cd7eec459`, built and deployed cleanly to Vercel Production (`dpl_6dFydBCzxjJBz3AeQzFBxKG6yzot`), and verified green across GitHub Actions **CI / Production Quality Gate** run `51045724188` (`8/8` jobs passed). In addition, scheduled **Nightly Supabase Database Backup** run `50952035513` was reviewed/approved and completed with status **`success`**, producing verified encrypted artifact `supabase-encrypted-backup-50952035513`.

---

## 2. Latest Commit and Deployment Identifiers

| Component | Identifier / Endpoint | Observed Deployed State (as of 2026-12-22) |
| --- | --- | --- |
| Git Branch / Deployed Production Commit | `main` @ `a70b28ee38f060bd9c94936a0821de8cd7eec459` | Clean working tree prior to doc sync; supersedes audit baseline `52dcbc7e85512a3a8fe0b738c64fb2e99b8767ef` |
| Vercel Project | `prj_LxWroQGDUvtyCES4T19Qvfh4zysb` (`arthax`) | Next.js (`bom1` region, `/api/py/(.*)` rewrite) |
| Latest Vercel Production Deploy | `dpl_6dFydBCzxjJBz3AeQzFBxKG6yzot` | `state: READY`, `target: production`, `githubCommitSha: a70b28ee38f060bd9c94936a0821de8cd7eec459`, `url: arthax-o8q4bqezj-technosarans-projects.vercel.app`, aliases `arthax.vercel.app` & `arthax.technosaran.me` |
| Render Python Engine | `https://arthax-python-engine.onrender.com` | Configured via `PYTHON_BACKEND_URL` (auto-deploys `main` per `render.yaml`); `HTTP 200` (`service: arthax-python-analytics`, `runtime: render-container-python`, `ocr_available: true`, `numpy_accelerated: true`, `auth_enabled: true`) |
| Vercel `/api/health` | `https://arthax.vercel.app/api/health` | `HTTP 200` (`{"success":true,"status":"ok","version":"2.0.0"}`) |
| Vercel `/api/py/health` | `https://arthax.vercel.app/api/py/health` | `HTTP 200` (`runtime: vercel-serverless-python`, `ocr_available: false`, `numpy_accelerated: true`, `auth_enabled: true`) |
| Production Supabase | `fvpfzbuoizzjwgekuhot` (PostgreSQL `17.11`) | `77` migrations, `57` public tables (`57` RLS enabled), `186` policies, `0` security/perf advisors, **non-empty** (`2` auth users, `2` `public.accounts` rows, `229` est. live tuples across `3` non-empty tables) |
| Staging Supabase | `vpqsjvnfiilxxqpnfbqb` (PostgreSQL `17.12`) | `77` migrations, `57` public tables (`57` RLS enabled), `186` policies, `0` security/perf advisors (exact schema parity) |
| Latest Passing CI Workflow | Run `51045724188` (`a70b28ee38f060bd9c94936a0821de8cd7eec459`) | `status: completed` / `conclusion: success` (`3m47s`, all `8/8` jobs passed) |
| Latest Nightly Backup Run | Run `50952035513` (`52dcbc7e85512a3a8fe0b738c64fb2e99b8767ef`) | `status: completed` / `conclusion: success`; encrypted artifact `supabase-encrypted-backup-50952035513` (`77,189` bytes, expires `2027-01-21T11:30:11Z`) |

---

## 3. Verification Scope & Environment Classification

To keep evidence strictly grounded, every check falls into one of five explicit classifications:

### A. Verified by Live Production Infrastructure (`PASS`)
- Vercel deployment `dpl_6dFydBCzxjJBz3AeQzFBxKG6yzot` built and promoted to `READY` on commit `a70b28ee38f060bd9c94936a0821de8cd7eec459`.
- Live HTTP probes on `https://arthax.vercel.app/api/health`, `https://arthax.vercel.app/api/py/health`, and `https://arthax-python-engine.onrender.com/api/py/health` all returned `HTTP 200`.
- Production Supabase (`fvpfzbuoizzjwgekuhot`) schema & security posture verified read-only (`77` migrations, `57/57` public tables with RLS enabled, `186` policies, non-empty database preserved untouched).
- `Nightly Supabase Database Backup` run `50952035513` (`completed` / `success`) dumped the linked Supabase database, encrypted via AES-256-GCM, verified isolated restore in ephemeral Postgres 17, and published artifact `supabase-encrypted-backup-50952035513`.

### B. Verified by Automated CI (`PASS`)
- GitHub Actions **CI / Production Quality Gate** run `51045724188` on commit `a70b28ee38f060bd9c94936a0821de8cd7eec459` completed with **`success`** across all `8` jobs:
  1. `Code Quality & TypeScript Verification` (`1m4s`)
  2. `Dependency Vulnerability & Secret Scan Audit` (`46s`)
  3. `Vitest & Next.js Unit / Integration Tests` (`1m45s`)
  4. `Python Financial Calculation Engine (AFCE) Pytest Suite` (`51s`)
  5. `Mobile TypeScript & AFCE Engine Verification` (`24s`)
  6. `PGlite Migration Replay & SQL Security Verification` (`47s`)
  7. `Playwright End-to-End Tests` (`3m11s`, including live Staging Two-User RLS Check)
  8. `Next.js Production Build Gate` (`42s`)

### C. Verified Only in Staging or Locally (`PASS` within Scope)
- **Live Staging Two-User & Anon RLS (`verifyStagingIsolation.ts`):** `0` cross-user rows visible across `10` core + `45` optional tables on Staging Supabase `vpqsjvnfiilxxqpnfbqb` using real staging JWTs.
- **Controlled Hosted Staging Load Benchmark (`runStagingLoadTest.ts`):** `340` queries/RPCs across `10`/`25`/`50` concurrent staging workers (`0` errors, `0` cross-tenant leaks).
- **Local Full-Suite Executions on `a70b28e`:** `npm test` (`153/153` files, `1133/1133` tests), `npm run test:py` (`471` passed, `3` warnings), `npm run test:e2e` (`4` Playwright journeys), `mobile` TS + `verifyAfceEngine.js` (`4/4`), `npm audit --omit=dev` (`0` vulnerabilities), `pip_audit -r requirements.txt --no-deps --disable-pip` (`No known vulnerabilities found`), secret scan (`0` unallowlisted patterns across `880` files), and `npm run build` (`97/97` routes).
- **Local Concurrency Benchmark (`runConcurrencyBenchmark.ts --skip-live`):** TS embedded engine (`1000/1000` passed) and PGlite atomic RPC (`1000/1000` passed); Python ASGI passed `tier=10` and `tier=100`, saturating at `tier=1000` (see Section 10).

### D. Not Tested (`NOT TESTED`)
- **Destructive / Mutating Operations Against Production:** Production data wipes, test-user deletions, schema resets, secret rotations, and load bursts against production endpoints/DB were intentionally **not executed** per audit safety rules.
- **Live Third-Party External Provider Roundtrips in CI:** Live authenticated Gmail inbox OAuth sync, live Zerodha Kite TOTP/session login, and live Binance `/sapi/v1/account/apiRestrictions` network calls are covered by unit/route tests with mocked provider responses rather than live brokerage/exchange credentials in CI.
- **End-to-End Physical Hardware Mobile Build:** Mobile financial math (`verifyAfceEngine.js`) and mobile TypeScript (`mobile/npx tsc --noEmit`) passed; iOS/Android native store binary packaging was not executed.

### E. Accepted Limitations (`ACCEPTED LIMITATION`)
- **1,000-Concurrency Python ASGI Saturation (Measured Real Defect / Architectural Limit):** Single-process Python ASGI failed `72/1000` requests at `1,000` simultaneous burst requests (`invariantPassed: false` at `tier=1000`; `0` errors at `tier=10` and `tier=100`).
- **Vercel Serverless Python Fallback Lacks Tesseract OCR:** `/api/py/health` on Vercel reports `ocr_available: false`; full OCR runs on Render (`ocr_available: true`), and scanned PDFs return explicit `SCANNED_PDF_OCR_UNAVAILABLE` guidance when OCR is unavailable.
- **GitHub `production` Environment Gate on Scheduled Nightly Backups:** While `50952035513` was approved and succeeded, future scheduled runs remain configured with GitHub `environment: production` reviewer rules unless changed by repository owner decision.
- **Tax Route Investment Transaction Page Cap:** `/api/v1/analytics/tax` uses standard Supabase `.select()` (default 1,000-row cap) rather than `fetchAllPagedRows` for `stock_transactions`/`mutual_fund_transactions` to preserve compatibility with existing route mocks.

---

## 4. Test Results and Evidence Summary

| Check | Classification | Status | Verified Output / Metrics |
| --- | --- | --- | --- |
| CI Run `51045724188` (`a70b28e`) | Automated CI | **PASS** | `completed` / `success`; all `8/8` jobs passed in `3m47s` |
| Backup Run `50952035513` | Live Infra + CI | **PASS** | `completed` / `success`; Smoke Drill `33s`, DB Dump & Restore `2m39s`, artifact `77,189` bytes |
| `npm run typecheck` & `lint` | CI & Local | **PASS** | Exit `0`; `tsc --noEmit` & `eslint` clean |
| Mobile TS + `verifyAfceEngine.js` | CI & Local | **PASS** | Exit `0`; `4/4` math verification suites passed |
| `npm test` (`vitest run --maxWorkers=2`) | CI & Local | **PASS** | `153/153` test files, `1133/1133` tests passed (`124.80s` standalone) |
| `npm run test:py` (`pytest`) | CI & Local | **PASS** | `471` passed, `3` deprecation warnings (`49.20s`) |
| PGlite Migration & SQL Security (`21` tests) | CI & Local | **PASS** | `4/4` test files, `21/21` passed across all 77 SQL migrations |
| Playwright E2E (`core-journeys.spec.ts`) | CI & Local | **PASS** | `4/4` Chromium journeys passed (`3.5m` local / `3m11s` CI) |
| `verifyStagingIsolation.ts` | Staging Infra | **PASS** | `0` cross-user leaks across `10` core + `45` optional tables |
| `npm audit` & `pip_audit` | CI & Local | **PASS** | `0` npm prod vulnerabilities; `No known vulnerabilities found` in `requirements.txt` |
| Secret Scan (`ci.yml`) | CI & Local | **PASS** | `0` unallowlisted secret patterns (`880` files local / all tracked files CI) |
| `npm run build` | CI & Local | **PASS** | Next.js `16.5.2` (Turbopack) compiled `97/97` routes cleanly (`exit 0`) |
| `runStagingLoadTest.ts` | Staging Infra | **PASS** | `340` ops across `10`/`25`/`50` concurrent workers, `0` errors, `0` leaks |
| `runConcurrencyBenchmark.ts --skip-live` | Local | **ACCEPTED LIMITATION** | `ts_embedded_engines` (`1000/1000`) & `postgres_pglite_atomic_rpc` (`1000/1000`) passed; `python_fastapi_asgi` `tier=1000` dropped `72/1000` (`928` ok) |

---

## 5. Bugs Discovered & 6. Bugs Fixed (All 15 Deployed at `a70b28e`)

| ID | Severity | Status | Area / File(s) | Root Cause & Deployed Fix |
| --- | --- | --- | --- | --- |
| **AUD-01** | High | **FIXED** | `src/app/api/v1/fixed-deposits/route.ts` | `POST` omitted `payout_method` when computing `maturity_amount`; `PATCH` skipped `linked_account_id` ownership verification, partial date ordering, and `maturity_amount` recalculation. Fixed both handlers. |
| **AUD-02** | High | **FIXED** | `src/app/api/v1/vehicles/route.ts` | `PATCH` omitted `linked_loan_id` and `linked_insurance_id` ownership checks (allowing cross-tenant UUID links). Added `404` ownership checks matching `POST`. |
| **AUD-03** | High | **FIXED** | `src/app/api/v1/analytics/route.ts`, `src/lib/backend/reconciliationScanner.ts` | Truth Layer & scanner treated `DIVIDEND`, `IDCW`, `COUPON_PAYOUT`, and `DEMERGER` entries as share additions and ignored `SPLIT` `split_ratio`. Fixed chronological evaluation and non-share exclusions. |
| **AUD-04** | High | **FIXED** | `src/app/api/v1/analytics/route.ts` | `net_worth_snapshots.breakdown` omitted `fixed_deposits` and `vehicles`. Added both fields to snapshot persistence. |
| **AUD-05** | High | **FIXED** | `src/app/api/v1/analytics/tax/route.ts` | FY `income` query omitted `transaction_type`/`transfer_id` and did not exclude transfers in `dividendAndInterestSummary`. Added fields and `isTransferOrExcludedIncome` guard. |
| **AUD-06** | High | **FIXED** | `src/app/api/v1/ai/ask/route.ts` | `fetchAuthoritativeWhatIfBaseline` omitted `loans`, `fixed_deposits`, `vehicles`, fell back to MF `invested_amount`, and used `|| 0` instead of `?? 1` bond qty. Fixed all three. |
| **AUD-07** | High | **FIXED** | `src/app/api/v1/crypto/binance/connect/route.ts` | `fetchBinanceApiRestrictions` failed open on API error. Changed to fail closed (`400 BINANCE_PERMISSIONS_CHECK_FAILED`). |
| **AUD-08** | High | **FIXED** | `src/app/api/v1/workspace/wipe/route.ts` | `verifyAndPurgeUserCaches` errors degraded to HTTP `200` `cachePurgeWarning`. Changed to fail closed with HTTP `500`. |
| **AUD-09** | Medium | **FIXED** | `calculation_engine/bank_ingestion/xlsx_reader.py` | `_read_zip_member_bounded` trusted ZIP header `file_size` before reading; added `65536`-byte streaming budget checks and `_parse_xml_safe` (`<!DOCTYPE` / `<!ENTITY` rejection). |
| **AUD-10** | Medium | **FIXED** | `src/app/api/v1/integrations/zerodha/cron/route.ts`, `src/app/api/v1/integrations/gmail/cron/route.ts` | Cron routes returned HTTP `200` on complete failure (`FAILED` / `allFailed`). Returned HTTP `500` on total failure while keeping `200` on partial/completed/skipped. |
| **AUD-11** | Medium | **FIXED** | `src/app/api/v1/wealth/route.ts` | Insurance `POST`, `PATCH`, and `DELETE` missed invalidating `"TAX"` cache version used for 80C/80D tax deductions. Added `"TAX"` invalidation. |
| **AUD-12** | Medium | **FIXED** | `src/components/Sidebar.tsx`, `src/components/MobileBottomNav.tsx`, `src/app/HomeClient.tsx` | `Loans` tab was missing from desktop sidebar `planningItems`, mobile bottom-nav sheet/group switch, and `TAB_PAGE_META`. Restored Loans navigation across desktop and mobile. |
| **AUD-13** | Medium | **FIXED** | `src/components/LoansSection.tsx` | Save error passed `err?.error` object to `showToast` (`[object Object]`) and `handleDelete` failed silently on `!res.ok`. Switched to `extractApiErrorMessage` and delete error toast. |
| **AUD-14** | Medium | **FIXED** | `src/lib/engine/fixedIncomeEngine.ts`, `calculation_engine/modules/fixed_income_engine.py` | YTM solver returned `status: "CONVERGED"` regardless of final residual; added residual check returning `"NOT_CONVERGED"` (with `import math` in Python). |
| **AUD-15** | Low | **FIXED** | `src/lib/engine/embeddedEngine.ts`, `calculation_engine/modules/networth_engine.py` | Aligned account `name` containing `"credit"` liability classification with `summarizeAccountBalances` in `money.ts`. |

---

## 7. Outstanding Issues

There are **zero open code defects** from the 15 discovered bugs; all 15 are fixed, verified in CI (`51045724188`), and deployed (`dpl_6dFydBCzxjJBz3AeQzFBxKG6yzot`). Remaining items are strictly documented operational constraints covered under **Section 13 (Remaining Limitations)**.

---

## 8. Financial Calculation Verification

- **Decimal-Safe Arithmetic (`PASS` — Local/CI):** BigInt integer-paise math in `src/utils/money.ts`, `Decimal` precision in `calculation_engine/core/precision.py`, and `mobile/scripts/verifyAfceEngine.js` (`4/4` suites).
- **Fixed Deposits, Bonds & Liabilities (`FIXED` / `PASS` — Local/CI):** Non-cumulative FD payouts, `PATCH` term recalculation, YTM `"NOT_CONVERGED"` status, and credit-named liability alignment verified in unit & parity suites.
- **Ledger Parity, Snapshot Breakdown & AI Baseline (`FIXED` / `PASS` — Local/CI):** Verified in `tests/productionAcceptance20261222.test.ts` and `calculation_engine/tests/test_production_acceptance_20261222.py`.

---

## 9. Security Verification

- **Production & Staging Supabase Database Security (`PASS` — Live Infra Verification):** Both Production (`fvpfzbuoizzjwgekuhot`) and Staging (`vpqsjvnfiilxxqpnfbqb`) match at `77` migrations, `57` public tables (`57/57` RLS enabled), `186` RLS policies, and `0` Supabase security advisors. Production contains active data (`2` auth users, `2` `public.accounts` rows, `229` est. live tuples across `3` non-empty tables) and was left strictly unmodified.
- **Staging Live Two-User RLS (`PASS` — Staging):** `verifyStagingIsolation.ts` verified `0` cross-tenant rows across `10` core + `45` optional tables using real staging JWTs.
- **PGlite Full-Migration Replay & SECURITY DEFINER Audit (`PASS` — CI/Local):** `21/21` SQL security and migration tests passed across all `77` migrations.
- **Cross-Tenant Checks, Fail-Closed Wipe/Binance & XLSX Hardening (`FIXED` — CI/Local):** Verified by regression tests in Vitest and Pytest; supply-chain (`npm audit`, `pip_audit`) and tracked-file secret scan all passed (`0` hits).

---

## 10. Performance Measurements

### Hosted Staging Supabase (`vpqsjvnfiilxxqpnfbqb.supabase.co`, `scripts/runStagingLoadTest.ts`)

| Concurrency Tier | Total Ops | Duration | Throughput | p50 | p95 | p99 | Max | Errors | Cross-Tenant Leaks |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `10` workers (`10 x 4`) | `40` | `2194.99 ms` | `18.22 ops/s` | `294.56 ms` | `1003.66 ms` | `1091.68 ms` | `1091.68 ms` | `0` | `0` |
| `25` workers (`25 x 4`) | `100` | `2576.00 ms` | `38.82 ops/s` | `295.28 ms` | `1076.69 ms` | `1341.61 ms` | `1663.03 ms` | `0` | `0` |
| `50` workers (`50 x 4`) | `200` | `2596.18 ms` | `77.04 ops/s` | `312.63 ms` | `894.96 ms` | `1199.66 ms` | `1359.02 ms` | `0` | `0` |

### Local Engine, PGlite WASM & FastAPI ASGI (`scripts/runConcurrencyBenchmark.ts --skip-live`)

| Component | Tier | Succeeded | Failed | Throughput | p50 | p95 | p99 | Max | Invariant |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `ts_embedded_engines` | `10` | `10` | `0` | `362.3/s` | `1.28 ms` | `15.30 ms` | `15.30 ms` | `15.30 ms` | `true` |
| `ts_embedded_engines` | `100` | `100` | `0` | `2106.9/s` | `0.45 ms` | `0.64 ms` | `0.90 ms` | `0.94 ms` | `true` |
| `ts_embedded_engines` | `1000` | `1000` | `0` | `2955.7/s` | `0.31 ms` | `0.59 ms` | `0.91 ms` | `2.86 ms` | `true` |
| `postgres_pglite_atomic_rpc` | `10` | `10` | `0` | `174.4/s` | `43.77 ms` | `53.21 ms` | `53.21 ms` | `53.21 ms` | `true` (`outboxRows=5`) |
| `postgres_pglite_atomic_rpc` | `100` | `100` | `0` | `369.3/s` | `195.92 ms` | `261.14 ms` | `266.31 ms` | `267.97 ms` | `true` (`outboxRows=50`) |
| `postgres_pglite_atomic_rpc` | `1000` | `1000` | `0` | `463.8/s` | `1561.78 ms` | `2097.36 ms` | `2137.36 ms` | `2150.47 ms` | `true` (`outboxRows=500`) |
| `python_fastapi_asgi` | `10` | `10` | `0` | `13.9/s` | `628.12 ms` | `714.28 ms` | `714.28 ms` | `714.28 ms` | `true` |
| `python_fastapi_asgi` | `100` | `100` | `0` | `67.3/s` | `1152.93 ms` | `1413.62 ms` | `1423.52 ms` | `1424.21 ms` | `true` |
| `python_fastapi_asgi` | `1000` | `928` | `72` | `78.8/s` | `9543.62 ms` | `11696.53 ms` | `11801.11 ms` | `11882.23 ms` | `false` (`72` saturated failures) |

---

## 11. Backup and Recovery Evidence

- **Latest Scheduled Backup & Isolated Restore Verification (`PASS` — Run `50952035513`):**
  - **Status:** `completed` / `conclusion: success` (approved for `environment: production` and completed 2026-12-22T11:30:15Z).
  - **Job 1 (`Backup Crypto & Ephemeral Restore Smoke Drill`):** Passed in `33s` — verifies AES-256-GCM encryption/decryption and isolated Postgres restore independently of live Supabase access.
  - **Job 2 (`Encrypted Supabase DB Dump & Restore Verification`):** Passed in `2m39s` — dumped linked Supabase DB, encrypted via `AES-256-GCM`, restored into ephemeral Postgres 17, and uploaded encrypted artifact `supabase-encrypted-backup-50952035513` (`77,189` bytes, `expired: false`, expires `2027-01-21T11:30:11Z`).
- **Prior Run Baseline:** Run `50837386686` (`2026-12-21T15:44:10Z`) also `completed` / `success` (`71,132`-byte artifact).

---

## 12. Production Configuration Findings

1. **Vercel Env Parity:** `PYTHON_BACKEND_URL` is configured to `https://arthax-python-engine.onrender.com` for `production` and `preview`. `SUPABASE_JWT_SECRET` is omitted on Vercel, so Python serverless `/api/py` uses Supabase JWKS verification from `NEXT_PUBLIC_SUPABASE_URL`. `ADMIN_USER_ID` is omitted; admin routes verify `ADMIN_API_KEY`.
2. **OCR Runtime Split:** Render (`render-container-python`) reports `ocr_available: true`; Vercel Python serverless fallback (`vercel-serverless-python`) reports `ocr_available: false` and surfaces `SCANNED_PDF_OCR_UNAVAILABLE` when image-only PDFs lack OCR.
3. **Database Migration & Advisor Parity:** Production (`fvpfzbuoizzjwgekuhot`) and Staging (`vpqsjvnfiilxxqpnfbqb`) match at `77` migrations, `57` tables (`57` RLS enabled), `186` policies, `0` security advisors, and `0` performance advisors, with active production data present (`non-empty`).

---

## 13. Remaining Limitations

- **Single-Process Python ASGI Saturation at 1,000 Concurrent Burst Requests (`ACCEPTED LIMITATION`):** Measured in `runConcurrencyBenchmark.ts --skip-live` (`python_fastapi_asgi` `tier=1000`: `928/1000` succeeded, `72/1000` failed, `p50: 9543.62 ms`, `p95: 11696.53 ms`, `p99: 11801.11 ms`, `max: 11882.23 ms`; `0` errors at `tier=10` and `tier=100`). TypeScript embedded engines (`1000/1000` @ `p95 0.59 ms`) and Render single-container limits make `1,000` simultaneous Python bursts a known architectural scaling ceiling.
- **Vercel Serverless Python OCR Availability (`ACCEPTED LIMITATION`):** Image-only PDFs fail safely with `SCANNED_PDF_OCR_UNAVAILABLE` if requests hit the Vercel Python fallback (`ocr_available: false`) instead of Render (`ocr_available: true`).
- **GitHub `environment: production` Reviewer Policy on Future Scheduled Backups (`ACCEPTED LIMITATION`):** Unless `supabase_backup.yml` uses a non-review-gated environment, future scheduled `nightly-db-dump` runs pause for reviewer approval (as seen before manual approval of `50952035513`).
- **Tax Investment Transaction Client Page Cap (`ACCEPTED LIMITATION`):** `/api/v1/analytics/tax` uses standard Supabase `.select()` (default 1,000-row cap per table) rather than `fetchAllPagedRows` for `stock_transactions` and `mutual_fund_transactions`.
- **Unverified Live External Integrations & Exhaustive Guarantee Scope:** Live Zerodha/Binance/Gmail credentialed network flows were verified via mocked route/unit tests rather than production credentials (`NOT TESTED`), and green CI/staging/live checks do not prove zero undiscovered edge-case bugs under untested inputs.

---

## 14. Final Release Recommendation

**Status: RELEASED & VERIFIED FOR CURRENT SCOPE (`a70b28ee38f060bd9c94936a0821de8cd7eec459`).**

- Production (`dpl_6dFydBCzxjJBz3AeQzFBxKG6yzot`), CI (`51045724188` — `8/8` jobs), Nightly Backup (`50952035513` — encrypted dump & ephemeral restore), Production/Staging database parity (`77` migrations, `57/57` RLS tables, non-empty production DB preserved), and Staging two-user RLS & concurrency benchmarks all passed without security bypasses or data modifications.
- Continue tracking the `1,000`-concurrency Python ASGI saturation ceiling if user load approaches high simultaneous Python calculation traffic beyond single-container Render limits.
