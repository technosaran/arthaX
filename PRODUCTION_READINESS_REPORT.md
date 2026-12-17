# ArthaX Production Readiness Report

**Audit Date:** 2026-12-17  
**Audited Baseline Commit:** `ca7ab65` (`main`)  
**Audit / Remediation Branch:** `fix/remaining-priorities-20261217` (no direct pushes to `main`; no production mutations performed)  
**Production URL:** `https://arthax.vercel.app`  

---

## 1. Executive Verdict: Conditionally Ready (Codebase Controls Complete; Live Staging Verification Pending Staging Credentials)

ArthaX demonstrates strong deterministic financial precision, strict database Row-Level Security (verified in full PGlite replay across all 45+ migrations), automated nightly AES-256-GCM database backups with ephemeral PostgreSQL 17 restore drills, zero high-confidence secrets in git history, zero production dependency vulnerabilities (`npm audit --omit=dev`), Playwright E2E gated in `.github/workflows/ci.yml`, approval-based & gov-cited tax rule updates, unified strict CSV decoding across all bank/investment adapters, PDF summary footer reconciliation (`total_credits` / `total_debits`), privacy-scrubbed Python Sentry (`sentry-sdk==3.1.0`), explicit `SCANNED_PDF_OCR_UNAVAILABLE` feedback, strict `'self'` static HTML CSP, and `redirect: "error"` icon fetching. Verified runs: Python (`400 passed, 0 failed`), Vitest (`134 files / 989 tests passed`), Playwright E2E (`3 passed` in `1.7m` against local mock backend), mobile TypeScript (`0 errors`) & AFCE (`4/4` passed), ESLint (`0 errors`), web `tsc --noEmit` (`0 errors`), and Next.js build (`74/74` pages).

However, under strict enterprise production-readiness criteria, **ArthaX remains conditionally ready pending live staging execution**:
1. Hosted staging two-user JWT isolation (`scripts/verifyStagingIsolation.ts`) and authenticated end-to-end tests against live Supabase Auth + live Zerodha/Gmail OAuth sessions remain `unverified` until dedicated staging credentials are supplied.
2. `PY_HEALTH` in serverless production reports `"ocr_available": false` (Vercel Python lacks Tesseract binary), so scanned/image-only PDFs now return `SCANNED_PDF_OCR_UNAVAILABLE` diagnostics when Gemini Vision fallback cannot verify transactions; running native OCR requires deploying an isolated container worker (`Dockerfile`) with Tesseract installed (`confirmed`).

---

## 2. Live Production & CI Verification Snapshot (Read-Only)

| Target | Verification Method | Observed Result |
|---|---|---|
| `https://arthax.vercel.app/` | Live HTTP `GET` probe | `200 OK` (`2954 ms`), strict nonced CSP, HSTS (`max-age=63072000; includeSubDomains; preload`), `X-Frame-Options: DENY`, `nosniff`, `no-store` |
| `https://arthax.vercel.app/api/health` | Live HTTP `GET` probe | `200 OK` (`1603 ms`): `{"success":true,"status":"ok","version":"2.0.0"}` |
| `https://arthax.vercel.app/api/py/health` | Live HTTP `GET` probe | `200 OK`: `{"status":"healthy","ready":true,"service":"arthax-python-analytics","engine_provenance":"python_fastapi_afce","runtime":"vercel-serverless-python","ocr_available":false,"version":"2.0.0","numpy_accelerated":true,"auth_enabled":true}` |
| `https://arthax.vercel.app/login`, `/privacy`, `/terms` | Live HTTP `GET` probe | `200 OK` (`533 ms`, `246 ms`, `306 ms`) |
| `https://arthax.vercel.app/api/v1/accounts` (unauth) | Live HTTP `GET` probe | `401 Unauthorized` (`1034 ms`) |
| Live Supabase Migration Ledger | CI run `50037208742` log inspection | Applied `20261217000004_forensic_audit_remediations.sql`; `Verified: 0 pending unapplied local migrations.` *(Local `supabase migration list` unlinked -> remote runtime table contents not queried locally)* |
| Nightly Backup Workflow | `gh run list --workflow=supabase_backup.yml` | Latest scheduled runs `49950968619` (`2026-12-17T01:29:00Z`) & `49761726548` (`2026-12-16T09:15:02Z`) completed `success` |
| Production Smoke Check | `gh run view 50037523992` | `completed success` (`4s` job) |

---

## 3. Empirical Workload & Performance Benchmarks

Measured locally via `calculation_engine` Python process (`tracemalloc` + `time.perf_counter`):
- **5,000-row Generic CSV Statement Parse**: `956.2 ms`, peak traced Python heap `13.41 MB` (full sorting, SHA-256 + base64 preservation, running-balance chain scan).
- **1,000-transaction Portfolio Evaluation (50 symbols, FIFO + XIRR/CAGR)**: `211.0 ms`.
- **500-holding Net Worth Valuation (20 accounts + 500 equities)**: `13.7 ms`, overall peak `13.41 MB`.

---

## 4. Prioritized Audit Findings Summary

### Finding PR-01: Missing Playwright Configuration & Spec Files Left `npm run test:e2e` Non-Executable
- **Severity:** P1
- **Exact File & Line Reference:** `package.json:14` (`"test:e2e": "playwright test"`), `tests/e2e/mock-backend.cjs:1-1560`, `vitest.config.mjs:11`
- **Reproduction Steps:** Prior to this audit, run `npm run test:e2e` -> exited failing with missing `playwright.config.ts` and zero `.spec.ts` files despite `@playwright/test` and `mock-backend.cjs` already existing.
- **Actual Impact:** Critical browser flows (login hydration, CSRF/CSP behavior in Chromium, tab routing, API persistence, responsive layout, two-user UI isolation) had zero automated verification.
- **Recommended Fix:** Add `playwright.config.ts` and `tests/e2e/core-journeys.spec.ts` against `tests/e2e/mock-backend.cjs` + `outbound-fetch-mock.cjs`, and wire into CI.
- **Test Required to Prove Resolution:** `npm run test:e2e` executing headless Chromium across unauth redirects, login, dashboard, 12 tabs, expense creation, mobile viewport (`390x844`), and 2-user isolation (**Implemented & Passing: 3/3**).
- **Status:** confirmed (fixed on branch `audit/production-readiness-20261217`).

### Finding PR-02: Login `<form>` Defaulted to HTTP `GET`, Risking Pre-Hydration Password Leak in URL
- **Severity:** P1
- **Exact File & Line Reference:** `src/app/login/LoginClient.tsx:512`
- **Reproduction Steps:** Navigate to `/login`, fill `input[name="password"]`, click submit before React hydration completes -> browser issues native GET `/login?email=...&password=...` exposing plaintext password in URL history/referrer/logs (reproduced in initial Playwright run).
- **Actual Impact:** Potential credential exposure in browser history or HTTP logs under slow client networks.
- **Recommended Fix:** Explicitly set `method="post"` on `<form method="post" onSubmit={handleAuthSubmit} ...>`.
- **Test Required to Prove Resolution:** Playwright login E2E verifying clean client-side auth without password query strings (**Implemented & Passing**).
- **Status:** confirmed (fixed on branch `audit/production-readiness-20261217`).

### Finding PR-03: Production Python Runtime Lacks Tesseract OCR (`ocr_available: false`)
- **Severity:** P2
- **Exact File & Line Reference:** `vercel.json:10-13`, `calculation_engine/bank_ingestion/parser_registry.py`, `calculation_engine/investment_ingestion/parser_registry.py`, `src/app/api/v1/statements/upload/route.ts`, `src/app/api/v1/investments/statements/upload/route.ts`
- **Reproduction Steps:** `GET https://arthax.vercel.app/api/py/health` returns `"ocr_available": false`.
- **Actual Impact:** Image-only/scanned PDFs on serverless Vercel cannot run PyMuPDF Tesseract OCR and rely solely on Gemini Vision fallback (`gemini_pdf_fallback.py`) when `GEMINI_API_KEY` is configured.
- **Recommended Fix:** Surface `SCANNED_PDF_OCR_UNAVAILABLE` explicitly across Python parsers and Next.js upload APIs (with guidance to export digital PDFs/CSVs or deploy a Tesseract worker container).
- **Test Required to Prove Resolution:** `test_scanned_pdf_surfaces_explicit_ocr_unavailable_feedback` in `test_remaining_priorities_202612.py` verifying both bank & investment registries return `SCANNED_PDF_OCR_UNAVAILABLE` (`Implemented & Passing`; containerized Tesseract worker remains optional P3 product decision).
- **Status:** confirmed (user-facing `SCANNED_PDF_OCR_UNAVAILABLE` diagnostics fixed on `fix/remaining-priorities-20261217`; serverless Vercel lacks native Tesseract binary).

### Finding PR-04: Python FastAPI Microservice Lacked Sentry SDK Error Reporting
- **Severity:** P2
- **Exact File & Line Reference:** `requirements.txt:10` (`sentry-sdk==3.1.0`), `calculation_engine/api/sentry_init.py`, `api/index.py:59-60`
- **Reproduction Steps:** Inspect `requirements.txt` and `api/index.py` prior to `fix/remaining-priorities-20261217`.
- **Actual Impact:** Calculation or statement-parser crashes in `/api/py/*` did not report to Sentry alongside Next.js errors.
- **Recommended Fix:** Add `sentry-sdk==3.1.0` initialized on `SENTRY_DSN`/`PYTHON_SENTRY_DSN` with `max_request_body_size="never"` and recursive `scrub_sentry_event` redacting PAN, JWTs, Bearer tokens, narrations, raw bytes, and balances.
- **Test Required to Prove Resolution:** `test_sentry_scrubber_redacts_pan_jwt_narrations_and_statement_bytes` and `test_init_python_sentry_configures_privacy_guards` in `test_remaining_priorities_202612.py` (**Implemented & Passing**).
- **Status:** confirmed (fixed on branch `fix/remaining-priorities-20261217`).

### Finding PR-05: Bank-Specific Adapters Retained Legacy `errors="replace"` & Lacked PDF Summary Total Extraction
- **Severity:** P2
- **Exact File & Line Reference:** `calculation_engine/core/text_encoding.py`, `calculation_engine/bank_ingestion/{base,axis,hdfc,icici,kotak,indian_bank,sbi,generic_pdf}_adapter.py`, `gmail_service.py`, `calculation_engine/investment_ingestion/parser_registry.py`
- **Reproduction Steps:** Pass invalid UTF-8 CSV/text bytes to bank-specific decoders or omit matching debit/credit transactions from a PDF with summary footer totals.
- **Actual Impact:** Non-UTF-8 characters could substitute `U+FFFD`, and canceling missed rows escaped running-balance checks without PDF footer totals.
- **Recommended Fix:** Route all CSV/text decoding through shared strict `decode_csv_bytes` (`utf-16`/`utf-8-sig`/`cp1252`, raising `CSV_ENCODING_ERROR` and preserving `original_bytes_b64`) and extract PDF `Total Credits`/`Total Debits` via `extract_pdf_reported_summary_totals` across all PDF adapters.
- **Test Required to Prove Resolution:** `test_dedicated_bank_adapters_reject_corrupted_bytes_and_preserve_raw_metadata`, `test_investment_registry_and_gmail_decode_strictly`, and `test_extract_pdf_reported_summary_totals_and_symmetric_missing_row_detection` (**Implemented & Passing**).
- **Status:** confirmed (fixed on branch `fix/remaining-priorities-20261217`).

### Finding PR-06: Live Staging Two-User Isolation & Live Authenticated Third-Party E2E Flows Remain Unverified Against Hosted Environments
- **Severity:** P1 (Operational Gate)
- **Exact File & Line Reference:** `scripts/verifyStagingIsolation.ts`, `src/app/api/v1/integrations/{gmail,zerodha}/**`, `src/app/api/webhooks/{telegram,whatsapp}/route.ts`
- **Reproduction Steps:** Audit executed cleanly against PGlite (`multiTenantRlsComprehensive.test.ts`), Chromium `mock-backend.cjs`, and added `scripts/verifyStagingIsolation.ts` (exits cleanly refusing execution when dedicated `STAGING_SUPABASE_*` credentials are unset or pointed at production URLs).
- **Actual Impact:** Hosted PostgreSQL JWT/RLS behavior across two real Supabase users and live OAuth roundtrips remain unverified against hosted staging until staging credentials are provisioned in CI/local secrets.
- **Recommended Fix:** Provision a dedicated staging Supabase project with two non-PII accounts and run `npx tsx scripts/verifyStagingIsolation.ts` plus staged Playwright smoke tests.
- **Test Required to Prove Resolution:** Live execution of `npx tsx scripts/verifyStagingIsolation.ts` passing with `PASS` against dedicated staging project.
- **Status:** unverified (by non-destructive production rule; non-destructive staging runner implemented).

### Finding PR-07: Tax-Rule Auto-Updater Silently Auto-Applied Feed & Gemini Overrides Without Verification / Approval
- **Severity:** P1
- **Exact File & Line Reference:** `src/utils/taxAutoUpdater.ts`, `src/app/api/v1/analytics/tax/route.ts`, `src/app/api/v1/analytics/tax/rules/route.ts`, `src/components/TaxSection.tsx`, `src/hooks/usePortfolioQueries.ts`
- **Reproduction Steps:** Prior to `fix/remaining-priorities-20261217`, cached feed or Gemini-grounded overrides in Redis (`autoRecord.override`) were merged automatically inside `computeTaxAnalysis` and persisted via `POST /api/v1/analytics/tax/rules`.
- **Actual Impact:** AI-generated or third-party feed tax-rate changes could alter statutory tax liability calculations without official government verification or explicit user/admin approval.
- **Recommended Fix:** Require at least one HTTPS `*.gov.in` / `*.nic.in` / `rbi.org.in` citation, stage updates strictly as `approvalStatus: "PENDING_APPROVAL"` (`proposedOverride`, `override: null`, `autoActivated: false`), never auto-apply unapproved proposals in `tax/route.ts` or `POST /tax/rules`, and require explicit review & approval (`PUT /api/v1/analytics/tax/rules`) in UI.
- **Test Required to Prove Resolution:** `tests/taxRulesAndApi.test.ts` verifying unapproved AI/feed proposals never affect live calculations, non-gov citations are rejected, and only explicitly approved overrides take effect (**Implemented & Passing: 9/9**).
- **Status:** confirmed (fixed on branch `fix/remaining-priorities-20261217`).
