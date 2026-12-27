# ArthaX — Final Production Acceptance Audit Report

> **Historical Checkpoint Notice:** This report records the `2026-12-25` audit at commit `998e0e9`. For the current authoritative post-remediation status (`d8bd26e` + 2026-12-27 hardening), see [docs/PRODUCTION_READINESS.md](./PRODUCTION_READINESS.md).

- **Audit Date:** 2026-12-25
- **Repository:** `technosaran/arthaX`
- **Audit Baseline Commit:** `52dcbc7e85512a3a8fe0b738c64fb2e99b8767ef`
- **Prior Production Checkpoints:** `a70b28ee38f060bd9c94936a0821de8cd7eec459` (`dpl_6dFydBCzxjJBz3AeQzFBxKG6yzot`), `aacbd4ac2264d6c7d956d1b680ec2fa715219580` (`dpl_FL7ZrnmLDXLmXsWfURSNdZLMUiVX`)
- **Latest Verified Commit (Live Production):** `998e0e99816047f959df19232097e952c142d70a` (`main`)
- **Latest Vercel Production Deployment:** `dpl_9Sgk9NpTDxE2VWVN1BsG8TJmjAF8` (`READY` / GitHub `Vercel` status `success`)
- **Production URLs:** `https://arthax.vercel.app` (aliases: `arthax.vercel.app`, `arthax.technosaran.me`)
- **Overall Release Status:** **APPLICATION CI & LIVE SMOKE VERIFIED (`998e0e9` / `dpl_9Sgk9NpTDxE2VWVN1BsG8TJmjAF8` / CI `51768021751` / Smoke `51771675786`); UNATTENDED BACKUP VERIFICATION BLOCKED ON `production-backup` SECRETS & STALLED SCHEDULE QUEUE (`51209661803` -> `51693625700`)**

> **Accuracy & Scope Note:** Passing these CI gates, deployment checks, safe read-only production HTTP probes, staging isolation tests, and local benchmarks demonstrates correctness and reliability across the verified code paths, fixtures, and bounded test conditions. It does **not** constitute a claim of unlimited scalability or that zero unknown bugs exist under untested inputs or conditions.

---

## 1. Executive Summary

A full-stack production acceptance, reliability, financial correctness, security, and operational verification was completed for the ArthaX Next.js/TypeScript web platform and APIs, the Python/FastAPI financial calculation and statement ingestion engine (`calculation_engine/` + `api/index.py`), Supabase PostgreSQL (production and staging schemas), Upstash Redis, Vercel, Render, GitHub Actions CI/CD, and React Native mobile math/types (`mobile/`).

1. **Initial Baseline & 15 Defect Fixes (`52dcbc7` → `a70b28e`):** Identified and fixed 15 confirmed defects across FD calculations, vehicle ownership checks, investment ledger truth layer, snapshot breakdowns, FY tax income exclusion, What-If AI baseline, fail-closed Binance & wipe caches, XLSX ZIP streaming bounds, cron failure HTTP codes, insurance `TAX` cache invalidation, Loans navigation/toast handling, YTM convergence detection, and credit-account classification.
2. **Hardening & Supply-Chain Remediation (`09fd1e2` → `aacbd4a`):**
   - Remediated GitHub Actions run `51365584346` failure (`hono <4.13.26` GHSA-fchq-xxfc-3c5m) by upgrading `@modelcontextprotocol/sdk` (`1.32.3`), `@hono/node-server` (`2.1.13`), and transitive `hono` (`4.13.28`) alongside `"overrides": { "dompurify": "^3.5.0" }` (`3.5.1`).
   - Eliminated secret-scan risk by switching `prod-cron-secret-...` in `tests/apiRouteAuthCoverage.test.ts` to `test-cron-secret-...` and allowlisting both synthetic test fixtures in `.gitleaks.toml`.
   - Enforced comprehensive HTTP security headers & CSP (`next.config.ts` + `src/proxy.ts`), returning strict `default-src 'none'; frame-ancestors 'none'; base-uri 'none'` on `/api/*` and nonced `'strict-dynamic'` CSP (`frame-src 'none'`, `frame-ancestors 'none'`, `https://vitals.vercel-insights.com`) on pages.
   - Verified `fetchAllPagedRows` pagination across `>1,000`-row stock/MF tax ledgers, concurrent insert/delete recovery, and explicit `PAGINATION_LIMIT_EXCEEDED` (`25,000`-row cap) / DB error propagation.
   - Verified `calculation_engine/api/concurrency.py` semaphore lifecycle, request cancellation, HTTP `503`/`504` responses, `/api/py/health` bypass, and cross-engine golden corpus parity (`tests/fixtures/cross_engine_golden_corpus.json`).
3. **CI & Live Production Acceptance (`aacbd4ac2264d6c7d956d1b680ec2fa715219580`):**
   - GitHub Actions run `51503000530` passed all **8/8 jobs** (including full-history Gitleaks scan, full Python 3.12 transitive `pip-audit`, `npm audit --omit=dev`, CycloneDX SBOM uploads, tracked-file secret scan across `892` files, `156/156` Vitest files / `1,145` tests, `484` Pytest tests, PGlite migration replay, mobile checks, Playwright E2E + Staging Two-User RLS, and Next.js production build).
   - Vercel deployment `dpl_FL7ZrnmLDXLmXsWfURSNdZLMUiVX` reached `READY` (`Vercel` status `success`), and read-only HTTP GET smoke checks verified `200`/`307` status codes, health payloads, and live security headers across `arthax.vercel.app`, `arthax.technosaran.me`, and `arthax-python-engine.onrender.com`.

---

## 2. Latest Commit and Deployment Identifiers

| Component | Identifier / Endpoint | Verified State (2026-12-25) |
| --- | --- | --- |
| Latest Verified Main Commit | `main` @ `998e0e99816047f959df19232097e952c142d70a` | Live in Vercel production (`dpl_9Sgk9NpTDxE2VWVN1BsG8TJmjAF8`); CI run `51768021751` `success` (`8/8` jobs) |
| Latest Vercel Production Deployment | `dpl_9Sgk9NpTDxE2VWVN1BsG8TJmjAF8` (`https://arthax-eel2mj8vx-technosarans-projects.vercel.app`) | `READY` (`2026-12-25T15:38:17+05:30` / GitHub `Vercel` commit status `success` at `2026-12-25T10:09:06Z`, linked to `998e0e9`) |
| Production Aliases Verified | `https://arthax.vercel.app`, `https://arthax.technosaran.me` | Live GET smoke checks `200 OK` across `/`, `/login`, `/privacy`, `/terms`, `/api/health`, `/api/py/health` with security headers (`bom1`) |
| Render Python Engine | `https://arthax-python-engine.onrender.com` | Live `GET /api/py/health` `200 OK` (`render-container-python`, `ocr_available: true`, `max_concurrent_requests: 16`) |
| Latest Production Smoke Check | Run `51771675786` (`workflow_dispatch` on `998e0e9`, job `160050271424`) | `status: completed` / `conclusion: success` (`12s`, `2026-12-25T10:37:29Z`; public + `CRON_SECRET` authenticated `/api/health`, Vercel & Render `/api/py/health`) |
| Production Supabase | `fvpfzbuoizzjwgekuhot` (PostgreSQL `17.11`) | `77` migrations, `57` public tables (`57` RLS enabled), `186` policies, `0` security/perf advisors, **non-empty** (untouched) |
| Staging Supabase | `vpqsjvnfiilxxqpnfbqb` (PostgreSQL `17.12`) | `77` migrations, `57` public tables (`57` RLS enabled), `186` policies, `0` security/perf advisors |
| Latest Passing CI Run | Run `51768021751` (`998e0e99816047f959df19232097e952c142d70a`) | `status: completed` / `conclusion: success` (`5m19s`, `2026-12-25T10:08:17Z` -> `10:13:36Z`, all `8/8` jobs passed) |
| Prior Passing CI Baseline | Run `51503000530` (`aacbd4ac2264d6c7d956d1b680ec2fa715219580`) | `status: completed` / `conclusion: success` (`3m47s`, all `8/8` jobs passed; SBOM & Gitleaks SARIF artifacts uploaded) |
| Latest Completed Backup Run | Run `50952035513` (`52dcbc7e85512a3a8fe0b738c64fb2e99b8767ef`) | `status: completed` / `conclusion: success`; encrypted artifact `supabase-encrypted-backup-50952035513` (`77,189` bytes, SHA-256 `3d31b8744300360afd6343af92cffb924962a0aa09d09e3a3dc4d445791e716d`) |
| Pending Scheduled Backup Run | Run `51693625700` (`79e712783d5cfaad06206a80c561e76b39be3613`) | `status: pending` (`jobs: []`); blocked in `supabase-nightly-backup-schedule` concurrency group behind `51209661803` (`waiting` on `production` reviewer approval) |

---

## 3. Verification Scope & Environment Classification

To keep evidence strictly separated and auditable, every verification result falls into one of six explicit categories:

### A. Vercel Deployment Verification (`PASS`)
- GitHub commit status for `aacbd4ac2264d6c7d956d1b680ec2fa715219580` reports `creator: vercel[bot]`, `context: Vercel`, `state: success` (`"Deployment has completed"` at `2026-12-24T03:45:15Z`) targeting `https://vercel.com/technosarans-projects/arthax/FL7ZrnmLDXLmXsWfURSNdZLMUiVX` (`dpl_FL7ZrnmLDXLmXsWfURSNdZLMUiVX`).
- Note: Local `vercel` CLI was not authenticated on the operator workstation; deployment linkage and live rollout of `aacbd4a` are corroborated directly via GitHub's `Vercel` deployment status and the newly deployed `/api/*` strict CSP (`default-src 'none'; frame-ancestors 'none'; base-uri 'none'`) observed in live HTTP responses.

### B. Live Production Smoke Verification (`PASS` — Read-Only GETs, Zero Production Mutations)
- Safe read-only `GET` probes executed against `https://arthax.vercel.app`, `https://arthax.technosaran.me`, and `https://arthax-python-engine.onrender.com` returned zero `5xx` errors:
  - `GET https://arthax.vercel.app/` → `200 OK`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy`, `HSTS`, `COOP: same-origin`, `CORP: same-origin`, nonced `'strict-dynamic'` CSP (`frame-src 'none'`, `frame-ancestors 'none'`, `vitals.vercel-insights.com`).
  - `GET https://arthax.vercel.app/login`, `/privacy`, `/terms` → all `200 OK` with full security headers and nonced CSP.
  - `GET https://arthax.vercel.app/auth/callback` (no code) → `307 Temporary Redirect` to `/login?error=auth_callback_failed` with full security headers.
  - `GET https://arthax.vercel.app/api/health` → `200 OK` (`{"success":true,"status":"ok","version":"2.0.0"}`), `Cache-Control: no-store, max-age=0`, `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'; base-uri 'none'`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`.
  - `GET https://arthax.vercel.app/api/py/health` → `200 OK` (`status: "healthy"`, `ready: true`, `runtime: "vercel-serverless-python"`, `ocr_available: false`, `auth_enabled: true`, `concurrency.max_concurrent_requests: 16`), strict API CSP & security headers.
  - `GET https://arthax.technosaran.me/` → `200 OK` and `GET https://arthax.technosaran.me/api/health` → `200 OK` (`status: "ok"`, strict API CSP).
  - `GET https://arthax-python-engine.onrender.com/api/py/health` → `200 OK` (`status: "healthy"`, `ready: true`, `runtime: "render-container-python"`, `ocr_available: true`, `concurrency.max_concurrent_requests: 16`).
- Production Supabase (`fvpfzbuoizzjwgekuhot`) was inspected read-only (`77` migrations, `57/57` public tables with RLS enabled, `186` policies, non-empty production financial data preserved completely untouched).
- `Nightly Supabase Database Backup` run `50952035513` (`completed` / `success`) dumped the linked Supabase DB, encrypted via AES-256-GCM, verified isolated restore in ephemeral Postgres 17, and published artifact `supabase-encrypted-backup-50952035513`.

### C. GitHub Actions CI Verification (`PASS` — Run `51503000530` on `aacbd4a`)
- Workflow **CI / Production Quality Gate** (`51503000530`) completed with **`success`** across all **8/8** jobs (`2026-12-24T03:44:28Z` → `03:48:15Z`, `3m47s`):
  1. `Code Quality & TypeScript Verification` (`51s`, job `159165891396`): `npm ci`, `npm run typecheck`, `npm run lint` passed.
  2. `Dependency Vulnerability, SBOM & Secret Scan Audit` (`49s`, job `159165891688`): `npm audit --omit=dev` (`found 0 vulnerabilities`), Node CycloneDX SBOM generation (`sbom-node.cdx.json`), Python 3.12 full transitive `pip-audit` & CycloneDX SBOM generation (`No known vulnerabilities found`), uploaded `cyclonedx-sboms` (`32,663` bytes), Gitleaks full-history scan (`✅ No leaks detected`, `gitleaks-results.sarif` `6,756` bytes), tracked-file secret scan (`0` unallowlisted secret patterns across `892` tracked files).
  3. `Vitest & Next.js Unit / Integration Tests` (`1m14s`, job `159165890762`): `156/156` test files, `1,145/1,145` tests passed.
  4. `Python Financial Calculation Engine (AFCE) Pytest Suite` (`35s`, job `159165891081`): `484` passed, `2` warnings in `15.88s`.
  5. `Mobile TypeScript & AFCE Engine Verification` (`20s`, job `159165891186`): `tsc --noEmit` and `4/4` AFCE math verification tests passed.
  6. `PGlite Migration Replay & SQL Security Verification` (`45s`, job `159165891115`): `3/3` files (`19` tests) + `1/1` (`2` tests) passed (`21/21`).
  7. `Playwright End-to-End Tests` (`2m45s`, job `159165891402`): Playwright Chromium specs + Staging Two-User & Anon RLS check (`0` cross-user rows visible across `10` core + `45` optional tables on Staging Supabase `vpqsjvnfiilxxqpnfbqb`).
  8. `Next.js Production Build Gate` (`46s`, job `159167224862`): production `next build` passed after all 7 upstream gates.

### D. Local-Only Test Results (`PASS` within Bounded Scope)
- **Hosted Staging Load Benchmark (`runStagingLoadTest.ts`, measured prior to doc sync):** `340` queries/RPCs across `10`/`25`/`50` concurrent staging workers (`0` errors, `0` cross-tenant leaks on `vpqsjvnfiilxxqpnfbqb`).
- **Local Production Server Security Headers (`next start` probe):** Verified all `10` routes including static assets (`/offline.html`, `/sw.js`, `/manifest.webmanifest`, `/icon-192x192.png`, `/icon.svg`, `/`, `/login`, `/privacy`, `/api/health`, `/api/v1/transactions`).
- **Local Concurrency Benchmark (`npx tsx scripts/runConcurrencyBenchmark.ts --skip-live` on `aacbd4a` codebase):** TS embedded engine (`1,000/1,000` passed) and PGlite atomic RPC (`1,000/1,000` passed); Python ASGI passed `tier=10` (`10/10` HTTP `200`) and `tier=100` (`100/100` HTTP `200`), and under `tier=1000` simultaneous burst returned `384` HTTP `200` and shed/rate-limited `616` requests (`544` HTTP `503 ENGINE_OVERLOADED` + `72` HTTP `429` on `/api/py/health`) — exiting `1` because single-process Python ASGI intentionally sheds >16 concurrent queued compute requests (see Section 10).

### E. Not Tested (`NOT TESTED`)
- **Destructive / Mutating Operations Against Production:** Production data wipes, test-user deletions, schema resets, secret rotations, and load bursts against production endpoints/DB were intentionally **not executed** per audit safety constraints.
- **Live Third-Party External Provider Roundtrips in CI:** Live authenticated Gmail inbox OAuth sync, live Zerodha Kite TOTP/session login, and live Binance `/sapi/v1/account/apiRestrictions` network calls are covered via mocked provider tests rather than live production credentials in CI.
- **End-to-End Physical Hardware Mobile Build:** Mobile financial math (`verifyAfceEngine.js`) and TypeScript (`mobile/npx tsc --noEmit`) passed; iOS/Android native store packaging was not executed.

### F. Accepted Limitations (`ACCEPTED LIMITATION`)
- **1,000-Concurrency Single-Process Python ASGI Backpressure Limit (Not Solved — Bounded via HTTP 503):** With `ARTHAX_PY_MAX_CONCURRENT_REQUESTS=16` and `ARTHAX_PY_QUEUE_WAIT_SECONDS=0.25`, single-process Python ASGI handles `10` (`10/10` OK) and `100` (`100/100` OK) concurrent bursts cleanly, but sheds excess compute requests (`544` HTTP `503 ENGINE_OVERLOADED` plus `72` HTTP `429` on `/api/py/health` out of `1,000` requests; `384/1000` HTTP `200`) under a `1,000` simultaneous burst. Multi-worker / multi-instance horizontal scaling is required if sustained `1,000`-concurrency Python compute traffic is ever needed.
- **Tax Ledger Pagination Safety Ceiling (25,000 Rows per Table):** `/api/v1/analytics/tax` paginates all transaction and holding ledgers beyond `1,000` rows via `fetchAllPagedRows` (`pageSize=1000`, `maxPages=25`), failing explicitly with `PAGINATION_LIMIT_EXCEEDED` above `25,000` rows rather than silently truncating.
- **Vercel Serverless Python Fallback Lacks Tesseract OCR:** `https://arthax.vercel.app/api/py/health` reports `ocr_available: false`; full OCR runs on Render (`https://arthax-python-engine.onrender.com`, `ocr_available: true`), and image-only PDFs return explicit `SCANNED_PDF_OCR_UNAVAILABLE` guidance when OCR is unavailable.
- **GitHub `production` Environment Gate on Scheduled Nightly Backups:** Future scheduled `nightly-db-dump` runs remain configured with GitHub `environment: production` reviewer rules unless changed by repository owner decision.
- **Verification Scope:** Green checks verify tested paths and fixtures only and make no claim of unlimited scalability or zero undiscovered bugs.

---

## 4. Test Results and Evidence Summary

| Check | Classification | Status | Verified Output / Metrics |
| --- | --- | --- | --- |
| Vercel Deployment `dpl_FL7ZrnmLDXLmXsWfURSNdZLMUiVX` | Vercel Production | **READY (`success`)** | Deployed commit `aacbd4ac2264d6c7d956d1b680ec2fa715219580` (`2026-12-24T03:45:15Z`) |
| Live Prod Smoke (`arthax.vercel.app`, `arthax.technosaran.me`, Render) | Live Prod GET Probes | **PASS** | All `10` probes `200`/`307`, zero `5xx`, health endpoints `ok`/`healthy`, strict API/page CSP verified |
| CI Run `51503000530` (`aacbd4a`) | Automated CI (8/8 Jobs) | **PASS** | `completed` / `success` in `3m47s`; all `8/8` jobs passed |
| CI `npm audit --omit=dev` & `pip-audit` (`51503000530`) | Automated CI | **PASS** | `found 0 vulnerabilities` (`npm`); `No known vulnerabilities found` (full Python 3.12 `pip-audit`) |
| CI CycloneDX SBOM & Gitleaks (`51503000530`) | Automated CI | **PASS** | `cyclonedx-sboms` (`32,663` B), Gitleaks `✅ No leaks detected` (`6,756` B SARIF), tracked-file scan `0` hits (`892` files) |
| CI Vitest (`159165890762`) & Pytest (`159165891081`) | Automated CI | **PASS** | Vitest `156/156` files (`1,145/1,145` tests); Pytest `484` passed (`15.88s`); PGlite SQL `21/21`; Mobile `tsc` + `4/4` AFCE |
| CI Playwright E2E + Staging Two-User RLS (`159165891402`) | Automated CI + Staging | **PASS** | `5/5` Chromium specs + live Staging `vpqsjvnfiilxxqpnfbqb` RLS (`0` cross-tenant rows across `55` tables) |
| CI Next.js Production Build (`159167224862`) | Automated CI | **PASS** | `next build` compiled cleanly after all `7` upstream gates |
| Backup Run `50952035513` | Live Infra + CI | **PASS** | `completed` / `success`; Smoke Drill `33s`, DB Dump & Restore `2m39s`, artifact `77,189` bytes |
| Local `next start` Static & Page Header Verification | Local Verification | **PASS** | Verified security & CSP headers across `10` routes including `/offline.html`, `/sw.js`, `/manifest.webmanifest`, `/icon-192x192.png`, `/icon.svg` |
| `runConcurrencyBenchmark.ts --skip-live` | Local Benchmark | **BOUNDED (503/429)** | `ts_embedded_engines` (`1000/1000`) & `postgres_pglite_atomic_rpc` (`1000/1000`) passed; `python_fastapi_asgi` `tier=10` (`10/10`), `tier=100` (`100/100`), `tier=1000` (`384` HTTP `200`, `544` HTTP `503`, `72` HTTP `429`) |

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

### Local Engine, PGlite WASM & FastAPI ASGI (Measured on `aacbd4a` Codebase)

Measured locally via `npx tsx scripts/runConcurrencyBenchmark.ts --skip-live` (`ARTHAX_PY_MAX_CONCURRENT_REQUESTS=16`, `ARTHAX_PY_QUEUE_WAIT_SECONDS=0.25`):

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
- **Unverified Live External Integrations & Verification Scope:** Live Zerodha/Binance/Gmail credentialed network flows remain covered via mocked route/unit tests rather than live production credentials in CI (`NOT TESTED`), and green CI/smoke checks do not constitute a guarantee of unlimited scalability or zero undiscovered bugs under untested inputs.

---

## 14. Final Release Recommendation

**Status: VERIFIED & LIVE IN PRODUCTION (`aacbd4ac2264d6c7d956d1b680ec2fa715219580` / `dpl_FL7ZrnmLDXLmXsWfURSNdZLMUiVX`).**

- GitHub Actions run `51503000530` passed all **8/8** release gates (`npm audit --omit=dev`, full Python 3.12 `pip-audit`, CycloneDX SBOM uploads, full-history Gitleaks `✅ No leaks detected`, tracked-file secret scan `892` files, `156/156` Vitest files / `1,145` tests, `484` Pytest tests, PGlite migration replay, Mobile TypeScript + AFCE math, Playwright E2E + Staging Two-User RLS, and `next build`).
- Vercel deployment `dpl_FL7ZrnmLDXLmXsWfURSNdZLMUiVX` succeeded on `aacbd4ac2264d6c7d956d1b680ec2fa715219580`, and safe read-only GET probes across `arthax.vercel.app`, `arthax.technosaran.me`, and `arthax-python-engine.onrender.com` returned expected `200`/`307` responses and security headers with zero `5xx` errors and Production/Staging Supabase left completely untouched (`77` migrations, `57/57` RLS tables).
- This synchronization commits documentation updates only (`docs/FINAL_PRODUCTION_ACCEPTANCE_REPORT.md`); no source code changes or extra Vercel production deployments are required.

---

## 15. Post-Audit Remediation Update (2026-12-25)

Following the 2026-12-25 repository-wide audit, Phases 1–4 were executed locally across code, workflows, tests, and documentation:

- **Phase 1 (Production Readiness Prep):**
  - Updated `.github/workflows/supabase_backup.yml` so scheduled nightly dumps target the unattended `production-backup` environment (preventing reviewer-gate pauses) and emit explicit failure annotations.
  - Added `scripts/verifyFreshStartReadiness.ts` + `tests/freshStartReadiness.test.ts` verifying 100% wipe coverage across all `57` public tables and providing a production-refusing staging wipe drill; updated `docs/JANUARY_2027_FRESH_START.md`.
  - Standardized explicit INR/USD valuation contracts (`STRICT_INR_USD_SEPARATED` vs `INR_CRYPTO_CONSOLIDATED`, `include_crypto_in_net_worth`, `net_worth_inr_only`, `net_worth_consolidated_inr`) across `networth_engine.py`, `embeddedEngine.ts`, `src/mcp/tools/netWorth.ts`, and `/api/v1/analytics`, backed by cross-engine golden parity vectors including live/missing/stale FX.
  - Added `statutory_verification_status`, `is_advisory_only`, and `official_source_urls` metadata to `calculation_engine/config/tax_policy.json` (marking `AY 2027-2028` as `PENDING_EXTERNAL_CA_REVIEW` / advisory-only) and added AY `2024-2025` & `2026-2027` golden regression vectors.
- **Phase 2 (Security Hardening):**
  - Added atomic one-time `jti` replay prevention (`SET NX EX` in Upstash Redis + bounded TTL in-memory registry) to `_verify_service_delegation_token()` in `calculation_engine/api/auth.py`.
  - Removed all DB/auto-login/OAuth-nonce side effects from `GET /api/v1/integrations/zerodha`, moving `init_oauth` and `renew` to explicit `POST` actions and updating `SettingsSection.tsx`.
  - Added explicit `fail_closed_when_redis_unavailable` enforcement on sensitive Python endpoints (`/statements/gmail/sync`, `/statements/parse`, `/investments/parse-statement`) in `calculation_engine/api/rate_limit.py`.
  - Replaced the public RFC 4648 TOTP example seed in `.env.example` and added production/staging placeholder seed rejection in `zerodhaAutoLogin.ts` and `envIsolation.ts`.
- **Phase 3 & 4 (Architecture & Documentation Hygiene):**
  - Documented canonical contracts in `docs/architecture/FINANCIAL_CONTRACTS.md`, decomposed domain helpers/components out of `src/app/api/v1/analytics/tax/route.ts` (`taxAnalysisExport.ts`, `taxMfClassifier.ts`), `src/app/api/webhooks/telegram/route.ts` (`telegramPortfolioCommands.ts`), and `src/components/SettingsSection.tsx` (`SettingsStatementsTab.tsx`, `SettingsDangerTab.tsx`), and marked superseded historical audit reports (`PRODUCTION_READINESS_AUDIT_2027.md`, `PRODUCT_GAP_ANALYSIS.md`, `docs/audit/REMAINING_RISKS.md`).

---

## 16. Backup & Release Operations Verification (2026-12-25 on `998e0e9`)

### A. Pending Scheduled Backup Run Root Cause (`51693625700`)
- **Observed Run State:** `Nightly Supabase Database Backup` run `51693625700` (`event: schedule`, `created_at: 2026-12-25T00:24:48Z`, `head_sha: 79e712783d5cfaad06206a80c561e76b39be3613`) has `status: pending`, `jobs: []`, and `pending_deployments: []` (check suite `139702259355` with `0` check runs).
- **Root Cause:** `.github/workflows/supabase_backup.yml` uses workflow-level concurrency `group: supabase-nightly-backup-${{ github.event_name }}` with `cancel-in-progress: false`. Prior scheduled run `51209661803` (`created_at: 2026-12-23T00:35:11Z`, `head_sha: 7718e035ca8652a508d97109b69651092bb3cee6`) is still `waiting` because job `158172846164` (`Encrypted Supabase DB Dump & Restore Verification`) targeted `environment: production` (`id: 30301864590`), which has a `required_reviewers` gate (`technosaran`). Because `51209661803` still holds the active concurrency slot in `supabase-nightly-backup-schedule`, GitHub Actions queued `51473847797` (`2026-12-24T00:32:01Z`) as `pending`, and when `51693625700` triggered on `2026-12-25T00:24:48Z`, GitHub cancelled `51473847797` (at `2026-12-25T00:24:50Z`, due to the single-pending-run limit per concurrency group) and left `51693625700` in `pending` with zero jobs. Additionally, `51693625700` ran on commit `79e7127` prior to `0dce91c` switching `supabase_backup.yml` to `production-backup`.

### B. `production-backup` Environment & Secrets Verification
- **Environment Protection (`PASS`):** GitHub environment `production-backup` (`id: 32110521143`, created `2026-12-25T10:08:28Z`) has `protection_rules: []` (no `required_reviewers`, no wait timer), `deployment_branch_policy: null`, and `can_admins_bypass: true`. On `main` (`998e0e9`), `supabase_backup.yml` line 182 routes `schedule` runs and default `workflow_dispatch` runs to `production-backup`, confirming scheduled runs will not require manual reviewer approval once the stalled `schedule` concurrency queue is cleared.
- **Required Backup Secrets (`BLOCKED`):** Inspecting `production-backup` secrets via GitHub API shows **only** `SUPABASE_PROJECT_ID` (`2026-12-25T10:08:30Z`) is configured. `SUPABASE_ACCESS_TOKEN`, `SUPABASE_DB_PASSWORD`, and `BACKUP_ENCRYPTION_PASSPHRASE` are **not** configured in `production-backup` (they currently reside only in the reviewer-gated `production` environment).
- **Blocked Operations:** Because `production-backup` is missing `SUPABASE_ACCESS_TOKEN`, `SUPABASE_DB_PASSWORD`, and `BACKUP_ENCRYPTION_PASSPHRASE`, triggering a manual backup on `production-backup`, verifying a newly produced encrypted `.sql.gz.enc` artifact, SHA-256 checksum, AES-256-GCM decryption, isolated Postgres 17 restore, and confirming the backup's production Supabase project (`fvpfzbuoizzjwgekuhot`) via a `production-backup` run are **BLOCKED** pending secret provisioning (and owner cancellation of stalled `schedule` runs `51209661803` and `51693625700`).

### C. Latest Deployment (`998e0e9`) & Production Smoke Verification (`PASS`)
- **CI Quality Gate (`PASS`):** Run `51768021751` (`998e0e99816047f959df19232097e952c142d70a`, `2026-12-25T10:08:17Z` -> `10:13:36Z`) passed all `8/8` jobs (`160038491518`, `160038491689`, `160038491680`, `160038491696`, `160038491490`, `160038491710`, `160038491268`, `160040141645`).
- **Vercel Production Deployment (`PASS`):** `dpl_9Sgk9NpTDxE2VWVN1BsG8TJmjAF8` (`https://arthax-eel2mj8vx-technosarans-projects.vercel.app`, `target: production`, `status: Ready`, created `2026-12-25T15:38:17+05:30`, GitHub `Vercel` commit status `success` at `2026-12-25T10:09:06Z`), serving aliases `https://arthax.vercel.app` and `https://arthax.technosaran.me`.
- **Production Smoke Check Workflow (`PASS`):** Run `51771675786` (`workflow_dispatch` on `998e0e9`, job `160050271424`, `2026-12-25T10:37:29Z`, `12s`) passed all assertions:
  - Public `GET /api/health` -> `200 OK` (`status: "ok"`, `requestId: req_fea66e5c323e92a7`).
  - Authenticated (`CRON_SECRET`) `GET /api/health` -> `200 OK` (`database: healthy`, `calculationEngine: { status: "healthy", configured: true, reachable: true, ready: true }`, `requestId: req_94194986f317f9e5`).
  - Vercel `GET /api/py/health` -> `200 OK` (`status: "healthy"`, `ready: true`, `runtime: "vercel-serverless-python"`, `numpy_accelerated: true`, `ocr_available: false`, `auth_enabled: true`).
  - Render `GET https://arthax-python-engine.onrender.com/api/py/health` -> `200 OK` (`status: "healthy"`, `ready: true`, `runtime: "render-container-python"`, `ocr_available: true`, `auth_enabled: true`).
- **Direct Read-Only GET Probes (`PASS`):** Verified `200 OK` with `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, and CSP headers across `https://arthax.vercel.app` (`/`, `/login`, `/privacy`, `/terms`, `/api/health`, `/api/py/health`) and `https://arthax.technosaran.me` (`/`, `/api/health`), plus `200 OK` on `https://arthax-python-engine.onrender.com/api/py/health`.
