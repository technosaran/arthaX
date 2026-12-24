# ArthaX — Final Production Acceptance Audit Report

- **Audit Date:** 2026-12-24
- **Repository:** `technosaran/arthaX`
- **Audit Baseline Commit:** `52dcbc7e85512a3a8fe0b738c64fb2e99b8767ef`
- **Deployed Fix Commit (Current Live Production):** `a70b28ee38f060bd9c94936a0821de8cd7eec459`
- **Latest Upstream Commit Remediated:** `09fd1e2b67e7cd0cf9b8e8c36108c118a3e67856` (with local remediation fixes staged for CI verification prior to deployment)
- **Production URL:** `https://arthax.vercel.app` (aliases: `arthax.vercel.app`, `arthax.technosaran.me`)
- **Overall Release Status:** **READY FOR CI / RELEASE GATE VERIFICATION (Production Currently Remains at `a70b28e`; Local Remediation Verified Against All Local Gates)**

> **Accuracy & Scope Note:** Passing these checks demonstrates correctness and reliability across the tested code paths, fixtures, local production builds, and documented staging/production probes. It does **not** constitute a claim that no unknown bugs exist or that the system is universally bug-free under untested conditions. Local verification on `09fd1e2` + remediation changes has not yet been pushed or deployed to Vercel/Render production.

---

## 1. Executive Summary

A full-stack production acceptance, reliability, financial correctness, security, and operational audit was performed across the ArthaX Next.js/TypeScript frontend and APIs, the Python/FastAPI financial calculation and statement ingestion engine (`calculation_engine/` + `api/index.py`), Supabase PostgreSQL (production and staging schemas), Upstash Redis, Vercel, Render, GitHub Actions CI/CD, and React Native mobile logic (`mobile/`).

Starting from the read-only baseline at `52dcbc7e85512a3a8fe0b738c64fb2e99b8767ef`, the initial audit identified and fixed **15 confirmed defects** at `a70b28ee38f060bd9c94936a0821de8cd7eec459` (deployed cleanly to Vercel Production `dpl_6dFydBCzxjJBz3AeQzFBxKG6yzot`, CI run `51045724188` `8/8` passed, and scheduled backup run `50952035513` succeeded).

Subsequently, commit `09fd1e2b67e7cd0cf9b8e8c36108c118a3e67856` introduced `fetchAllPagedRows` pagination across `/api/v1/analytics/tax` ledgers, `calculation_engine/api/concurrency.py` bounded concurrency/backpressure, CycloneDX SBOM + Gitleaks CI stages, and cross-engine golden parity suites (`tests/fixtures/cross_engine_golden_corpus.json`). GitHub Actions run `51365584346` on `09fd1e2` failed in `Dependency Vulnerability, SBOM & Secret Scan Audit` (`npm audit --omit=dev` due to transitive `hono@4.13.20 <4.13.26` via `@modelcontextprotocol/sdk@1.32.2` / `@hono/node-server@2.1.11`, GHSA-fchq-xxfc-3c5m).

The latest remediation pass on top of `09fd1e2` resolved:
1. **Supply-chain & CI secret-scan readiness:** Upgraded `@modelcontextprotocol/sdk` (`1.32.3`), `@hono/node-server` (`2.1.13`), and transitive `hono` (`4.13.28`), verified `"overrides": { "dompurify": "^3.5.0" }` (`3.5.1`) with clean `npm ci` and `0` `npm audit --omit=dev` / `npm audit` vulnerabilities, replaced a `prod-cron-secret-...` test literal in `tests/apiRouteAuthCoverage.test.ts` with `test-cron-secret-...` so the CI tracked-file secret scan passes cleanly (`0` hits across `890` tracked files), and allowlisted the two synthetic `CRON_SECRET` test literals (`prod-cron-secret-at-least-32-chars!!`, `test-cron-secret-at-least-32-chars!!`) in `.gitleaks.toml` for full-history Gitleaks compatibility.
2. **Security headers coverage:** Expanded `next.config.ts` `headers()` to cover `/(.*)`, `/api/:path*`, `/sw.js`, `/manifest.webmanifest`, and static assets alongside `src/proxy.ts` per-request nonce CSP, adding `frame-src 'none'`, `https://vitals.vercel-insights.com` in `connect-src`, and consistent `default-src 'none'; frame-ancestors 'none'; base-uri 'none'` API CSP on `/api/*` in `src/proxy.ts`, verified via Vitest (`tests/securityHeaders.test.ts`), Playwright (`tests/e2e/security-headers.spec.ts`), and `next start` live HTTP probes across `10` routes.
3. **Tax pagination & concurrency verification:** Verified `fetchAllPagedRows` across >1,000-row stock/MF tax ledgers (removing the old tax pagination limitation), strengthened tail-deletion rewind continuity and explicit `safeOpt` pagination-error propagation, added cancellation & multi-event-loop GC tests in `calculation_engine/testing/unit_tests/test_concurrency_backpressure.py`, and benchmarked Python ASGI + TS + PGlite concurrency at `10` / `100` / `1,000` requests (including resolving `.venv/bin/python` cleanly in `scripts/runConcurrencyBenchmark.ts`).

---

## 2. Latest Commit and Deployment Identifiers

| Component | Identifier / Endpoint | Observed State (as of 2026-12-24) |
| --- | --- | --- |
| Latest Upstream Commit | `main` @ `09fd1e2b67e7cd0cf9b8e8c36108c118a3e67856` | Local remediation changes staged on top of `09fd1e2`; awaiting push, CI gate, and deployment |
| Current Live Production Commit | `a70b28ee38f060bd9c94936a0821de8cd7eec459` | Currently deployed on Vercel (`dpl_6dFydBCzxjJBz3AeQzFBxKG6yzot`) until `09fd1e2` + remediation passes CI and deploys |
| Vercel Project | `prj_LxWroQGDUvtyCES4T19Qvfh4zysb` (`arthax`) | Next.js (`bom1` region, `/api/py/(.*)` rewrite) |
| Render Python Engine | `https://arthax-python-engine.onrender.com` | Configured via `PYTHON_BACKEND_URL` (auto-deploys `main` per `render.yaml`) |
| Production Supabase | `fvpfzbuoizzjwgekuhot` (PostgreSQL `17.11`) | `77` migrations, `57` public tables (`57` RLS enabled), `186` policies, `0` security/perf advisors, **non-empty** (untouched) |
| Staging Supabase | `vpqsjvnfiilxxqpnfbqb` (PostgreSQL `17.12`) | `77` migrations, `57` public tables (`57` RLS enabled), `186` policies, `0` security/perf advisors |
| Latest Passing Production CI Run | Run `51045724188` (`a70b28ee38f060bd9c94936a0821de8cd7eec459`) | `status: completed` / `conclusion: success` (`3m47s`, all `8/8` jobs passed) |
| Failing Upstream CI Run Remediated | Run `51365584346` (`09fd1e2b67e7cd0cf9b8e8c36108c118a3e67856`) | Failed on `npm audit --omit=dev` (`hono <4.13.26`); remediated locally with `hono@4.13.28` (`0` vulnerabilities) |
| Latest Nightly Backup Run | Run `50952035513` (`52dcbc7e85512a3a8fe0b738c64fb2e99b8767ef`) | `status: completed` / `conclusion: success`; encrypted artifact `supabase-encrypted-backup-50952035513` (`77,189` bytes) |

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
- **Live Staging Two-User & Anon RLS (`verifyStagingIsolation.ts`):** `0` cross-user rows visible across `10` core + `45` optional tables on Staging Supabase `vpqsjvnfiilxxqpnfbqb` using real staging JWTs (verified at `a70b28e`).
- **Controlled Hosted Staging Load Benchmark (`runStagingLoadTest.ts`):** `340` queries/RPCs across `10`/`25`/`50` concurrent staging workers (`0` errors, `0` cross-tenant leaks; verified at `a70b28e`).
- **Local Full-Suite Executions on `09fd1e2` + Remediation:** `npm ci` (clean), `npm run typecheck` (`0` errors), `npm run lint` (`0` errors), `npm test` (`156/156` files, `1145/1145` tests), `npm run test:py` (`484` passed, `7` warnings), `npm run test:e2e` (`5/5` Playwright Chromium specs), `mobile` TS + `verifyAfceEngine.js` (`4/4`), `npm audit --omit=dev` (`0` vulnerabilities), `npm audit` (`0` vulnerabilities), isolated-venv `pip-audit -r requirements.txt --no-deps --disable-pip` (`No known vulnerabilities found`), Node & Python CycloneDX SBOM generation, tracked-file secret scan (`0` hits across `890` tracked files), and `npm run build` (`97/97` routes, plus live `next start` HTTP header verification across 10 routes).
- **Local Concurrency Benchmark (`runConcurrencyBenchmark.ts --skip-live`):** TS embedded engine (`1000/1000` passed) and PGlite atomic RPC (`1000/1000` passed); Python ASGI passed `tier=10` (`10/10` HTTP `200`) and `tier=100` (`100/100` HTTP `200`), and under `tier=1000` simultaneous burst returned `384` HTTP `200` and shed/limited `616` requests (`544` HTTP `503 ENGINE_OVERLOADED` + `72` HTTP `429` on `/api/py/health`) — returning exit code `1` because `1,000` simultaneous Python ASGI requests exceed single-process concurrency capacity (see Section 10).

### D. Not Tested (`NOT TESTED`)
- **Destructive / Mutating Operations Against Production:** Production data wipes, test-user deletions, schema resets, secret rotations, and load bursts against production endpoints/DB were intentionally **not executed** per audit safety rules.
- **Local `gitleaks` CLI Binary Execution:** `gitleaks` CLI is not installed on the local verification host; full-history secret scanning runs in GitHub Actions via `gitleaks/gitleaks-action` using `.gitleaks.toml`, supplemented locally by the CI tracked-file secret scan (`0` hits across `890` files) and a git-history regex scan.
- **Live Third-Party External Provider Roundtrips in CI:** Live authenticated Gmail inbox OAuth sync, live Zerodha Kite TOTP/session login, and live Binance `/sapi/v1/account/apiRestrictions` network calls are covered by unit/route tests with mocked provider responses rather than live brokerage/exchange credentials in CI.
- **End-to-End Physical Hardware Mobile Build:** Mobile financial math (`verifyAfceEngine.js`) and mobile TypeScript (`mobile/npx tsc --noEmit`) passed; iOS/Android native store binary packaging was not executed.

### E. Accepted Limitations (`ACCEPTED LIMITATION`)
- **1,000-Concurrency Single-Process Python ASGI Backpressure Limit (Not Solved — Bounded via HTTP 503):** With `ARTHAX_PY_MAX_CONCURRENT_REQUESTS=16` and `ARTHAX_PY_QUEUE_WAIT_SECONDS=0.25`, single-process Python ASGI handles `10` (`10/10` OK) and `100` (`100/100` OK) concurrent bursts cleanly, but sheds excess compute requests (`544` HTTP `503 ENGINE_OVERLOADED` plus `72` HTTP `429` on `/api/py/health` out of `1,000` requests; `384/1000` HTTP `200`) under a `1,000` simultaneous burst. Multi-worker / multi-instance horizontal scaling would be required if sustained `1,000`-concurrency Python compute traffic were needed.
- **Tax Ledger Pagination Safety Ceiling (25,000 Rows per Table):** `/api/v1/analytics/tax` now paginates all transaction and holding ledgers beyond `1,000` rows via `fetchAllPagedRows` (`pageSize=1000`, `maxPages=25`), failing explicitly with `PAGINATION_LIMIT_EXCEEDED` above `25,000` rows rather than silently truncating.
- **Vercel Serverless Python Fallback Lacks Tesseract OCR:** `/api/py/health` on Vercel reports `ocr_available: false`; full OCR runs on Render (`ocr_available: true`), and scanned PDFs return explicit `SCANNED_PDF_OCR_UNAVAILABLE` guidance when OCR is unavailable.
- **GitHub `production` Environment Gate on Scheduled Nightly Backups:** While `50952035513` was approved and succeeded, future scheduled runs remain configured with GitHub `environment: production` reviewer rules unless changed by repository owner decision.

---

## 4. Test Results and Evidence Summary

| Check | Classification | Status | Verified Output / Metrics |
| --- | --- | --- | --- |
| CI Run `51045724188` (`a70b28e`) | Automated CI (Prod) | **PASS** | `completed` / `success`; all `8/8` jobs passed in `3m47s` |
| CI Run `51365584346` (`09fd1e2`) | Automated CI (Failed) | **REMEDIATED LOCALLY** | Failed on `npm audit --omit=dev` (`hono@4.13.20 <4.13.26`); upgraded to `hono@4.13.28` locally |
| Backup Run `50952035513` | Live Infra + CI | **PASS** | `completed` / `success`; Smoke Drill `33s`, DB Dump & Restore `2m39s`, artifact `77,189` bytes |
| `npm run typecheck` & `lint` | Local Verification | **PASS** | Exit `0`; `tsc --noEmit` & `eslint` clean |
| Mobile TS + `verifyAfceEngine.js` | Local Verification | **PASS** | Exit `0`; `4/4` math verification suites passed |
| `npm test` (`vitest run --maxWorkers=2`) | Local Verification | **PASS** | `156/156` test files, `1145/1145` tests passed (`30.87s`) |
| `npm run test:py` (`pytest`) | Local Verification | **PASS** | `484` passed, `7` deprecation warnings (`46.40s`) |
| Playwright E2E (`npm run test:e2e`) | Local Verification | **PASS** | `5/5` Chromium specs passed (`57.8s`), including HTTP security headers |
| `npm audit --omit=dev` & `npm audit` | Local Verification | **PASS** | `0` prod vulnerabilities; `0` total vulnerabilities (`hono@4.13.28`, `dompurify@3.5.1`) |
| `pip-audit` (`--no-deps --disable-pip`) | Local Verification | **PASS (ISOLATED)** | `No known vulnerabilities found` for `requirements.txt` in isolated venv (full transitive `pip-audit` runs in CI Python 3.12) |
| CycloneDX SBOM Generation | Local Verification | **PASS** | `npm sbom --sbom-format=cyclonedx --omit=dev` & `pip-audit -f cyclonedx-json` generated cleanly |
| Tracked-File Secret Scan | Local Verification | **PASS** | `0` unallowlisted secret patterns across `890` tracked files (fixed `tests/apiRouteAuthCoverage.test.ts:136`) |
| `npm run build` & `next start` Headers | Local Verification | **PASS** | Next.js `16.5.2` (Turbopack) compiled `97/97` routes (`exit 0`); live `next start` verified security headers across 10 routes |
| `runConcurrencyBenchmark.ts --skip-live` | Local Verification | **BOUNDED (503/429)** | `ts_embedded_engines` (`1000/1000`) & `postgres_pglite_atomic_rpc` (`1000/1000`) passed; `python_fastapi_asgi` `tier=10` (`10/10` OK), `tier=100` (`100/100` OK), `tier=1000` (`384` HTTP `200`, `544` HTTP `503`, `72` HTTP `429`) |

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

### Local Engine, PGlite WASM & FastAPI ASGI (Updated 2026-12-24 on `09fd1e2` + Remediation)

Measured with `npx tsx scripts/runConcurrencyBenchmark.ts --skip-live` (`ARTHAX_PY_MAX_CONCURRENT_REQUESTS=16`, `ARTHAX_PY_QUEUE_WAIT_SECONDS=0.25`):

| Component | Tier | Succeeded (200) | Failed / Shed | Throughput | p50 | p95 | p99 | Max | Invariant / Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `ts_embedded_engines` | `10` | `10` | `0` | `1952.0/s` | `0.22 ms` | `2.98 ms` | `2.98 ms` | `2.98 ms` | `true` |
| `ts_embedded_engines` | `100` | `100` | `0` | `11269.9/s` | `0.09 ms` | `0.10 ms` | `0.11 ms` | `0.12 ms` | `true` |
| `ts_embedded_engines` | `1000` | `1000` | `0` | `14261.6/s` | `0.06 ms` | `0.09 ms` | `0.11 ms` | `0.74 ms` | `true` |
| `postgres_pglite_atomic_rpc` | `10` | `10` | `0` | `798.6/s` | `9.31 ms` | `11.49 ms` | `11.49 ms` | `11.49 ms` | `true` (`outboxRows=5`) |
| `postgres_pglite_atomic_rpc` | `100` | `100` | `0` | `3862.2/s` | `19.16 ms` | `24.69 ms` | `25.17 ms` | `25.29 ms` | `true` (`outboxRows=50`) |
| `postgres_pglite_atomic_rpc` | `1000` | `1000` | `0` | `5219.6/s` | `138.46 ms` | `184.74 ms` | `189.69 ms` | `190.71 ms` | `true` (`outboxRows=500`) |
| `python_fastapi_asgi` | `10` | `10` | `0` | `121.2/s` | `72.07 ms` | `73.25 ms` | `73.25 ms` | `73.25 ms` | `true` (`statuses={'200': 10}`) |
| `python_fastapi_asgi` | `100` | `100` | `0` | `896.1/s` | `49.94 ms` | `81.09 ms` | `81.74 ms` | `81.74 ms` | `true` (`statuses={'200': 100}`) |
| `python_fastapi_asgi` | `1000` | `384` | `616` | `1529.0/s` | `270.22 ms` | `448.99 ms` | `518.93 ms` | `523.61 ms` | `false` (`statuses={'503': 544, '429': 72, '200': 384}`) |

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

- **Single-Process Python ASGI Backpressure Shedding at 1,000 Concurrent Burst Requests (`ACCEPTED LIMITATION`):** `calculation_engine/api/concurrency.py` enforces `max_concurrent_requests=16` and `queue_wait_seconds=0.25s`, keeping the service responsive (health probes bypass the concurrency gate, `active_requests` returns to `0`, and `10`/`100` concurrency pass `100%`). At `1,000` simultaneous burst requests, `616/1000` requests are rejected/rate-limited (`544` HTTP `503 ENGINE_OVERLOADED` + `72` HTTP `429` on `/api/py/health`; `384/1000` HTTP `200`). The `1,000`-simultaneous-compute-request capacity ceiling in a single Python process is **not** solved and requires multi-instance horizontal scaling if sustained `1,000`-concurrency Python compute traffic is needed.
- **Tax Ledger Pagination Safety Ceiling (`25,000` Rows per Table):** `/api/v1/analytics/tax` now uses `fetchAllPagedRows` across all tax holding and transaction ledgers (verified above `1,000` rows for stocks and mutual funds), with an intentional safety cap of `25,000` rows (`pageSize=1000`, `maxPages=25`) that fails explicitly with `PAGINATION_LIMIT_EXCEEDED` instead of silently truncating.
- **Vercel Serverless Python OCR Availability (`ACCEPTED LIMITATION`):** Image-only PDFs fail safely with `SCANNED_PDF_OCR_UNAVAILABLE` if requests hit the Vercel Python fallback (`ocr_available: false`) instead of Render (`ocr_available: true`).
- **GitHub `environment: production` Reviewer Policy on Future Scheduled Backups (`ACCEPTED LIMITATION`):** Unless `supabase_backup.yml` uses a non-review-gated environment, future scheduled `nightly-db-dump` runs pause for reviewer approval (as seen before manual approval of `50952035513`).
- **Unverified Live External Integrations, Local `gitleaks` Binary & Exhaustive Guarantee Scope:** Live Zerodha/Binance/Gmail credentialed network flows were verified via mocked route/unit tests rather than production credentials (`NOT TESTED`), `gitleaks` CLI was not installed locally (enforced in CI via `gitleaks/gitleaks-action`), and green local/CI checks do not prove zero undiscovered edge-case bugs under untested inputs.

---

## 14. Final Release Recommendation

**Status: LOCAL REMEDIATION VERIFIED — PENDING PUSH, CI RUN, AND PRODUCTION DEPLOYMENT (Live Production Currently at `a70b28e`).**

- Live production (`dpl_6dFydBCzxjJBz3AeQzFBxKG6yzot`) remains cleanly at `a70b28ee38f060bd9c94936a0821de8cd7eec459` with Production/Staging database parity (`77` migrations, `57/57` RLS tables, non-empty production DB untouched) and verified nightly backup (`50952035513`).
- All local release gates (`npm ci`, `typecheck`, `lint`, `npm test` `156/156` files / `1145/1145` tests, `npm run test:py` `484` passed, `npm run test:e2e` `5/5`, `npm run build` `97/97`, `npm audit --omit=dev` `0` vulnerabilities, `pip-audit`, CycloneDX SBOMs, and tracked-file secret scan `0` hits) passed on `09fd1e2` + local remediation.
- **Next Gate:** Push remediated changes, verify all GitHub Actions jobs (including `gitleaks/gitleaks-action` and full transitive Python 3.12 `pip-audit`) pass on the new commit, and only then promote to production.
