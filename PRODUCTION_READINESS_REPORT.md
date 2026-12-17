# ArthaX Production Readiness Report

**Audit Date:** 2026-12-17  
**Audited Baseline Commit:** `847d07e494d53c23115fb9f3d878abe4b93e5adf` (`main`)  
**Audit Branch:** `audit/production-readiness-20261217` (no direct pushes to `main`; no production mutations performed)  
**Production URL:** `https://arthax.vercel.app`  

---

## 1. Executive Verdict: Conditionally Ready (Pending Live Authenticated E2E & OCR/PDF Total Completeness)

ArthaX demonstrates strong deterministic financial precision, strict database Row-Level Security (verified in full PGlite replay across all 45+ migrations), automated nightly AES-256-GCM database backups with ephemeral PostgreSQL 17 restore drills, zero high-confidence secrets in git history, zero production dependency vulnerabilities (`npm audit --omit=dev`), and green Python (`394 passed`), Vitest (`134 files / 989 tests passed`), Playwright E2E against deterministic local mock backend (`3 passed`), mobile TypeScript/AFCE checks, lint (`0 errors`), and Next.js build (`74/74` pages).

However, under strict enterprise production-readiness criteria, **ArthaX cannot yet be declared unconditionally production-ready solely from CI and local/mocked runs** because:
1. Authenticated end-to-end tests against live Supabase Auth + live Vercel + live Gmail/Zerodha OAuth sessions were not executed cleanly against production accounts (`unverified` live third-party OAuth roundtrips).
2. `PY_HEALTH` in production reports `"ocr_available": false` (Vercel serverless Python lacks Tesseract binary), leaving scanned/image-only PDF statements dependent on Gemini Vision fallback or unextracted unless self-hosted OCR is available (`confirmed`).
3. Bank-specific adapters beyond `GenericCsvBankAdapter` retain legacy `errors="replace"` decode calls on fallback/aux paths and do not extract summary `total_credits`/`total_debits` footers from PDFs automatically (`confirmed`).
4. Python FastAPI (`api/index.py`, `requirements.txt`) lacks `sentry-sdk` telemetry even though Next.js (`src/instrumentation*.ts`) integrates `@sentry/nextjs` (`confirmed`).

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
- **Exact File & Line Reference:** `vercel.json:10-13`, `calculation_engine/bank_ingestion/base_adapter.py:1121-1148` (`extract_pdf_text_with_ocr_fallback`), live `/api/py/health`
- **Reproduction Steps:** `GET https://arthax.vercel.app/api/py/health` returns `"ocr_available": false`.
- **Actual Impact:** Image-only/scanned PDFs on serverless Vercel cannot run PyMuPDF Tesseract OCR and rely solely on Gemini Vision fallback (`gemini_pdf_fallback.py`) when `GEMINI_API_KEY` is configured.
- **Recommended Fix:** Clearly surface scanned-PDF OCR limitation in UI upload notices or route scanned image PDFs to an async worker container (`Dockerfile`) with Tesseract installed if scanned bank PDFs are a target tier.
- **Test Required to Prove Resolution:** Integration test verifying explicit user-facing `REVIEW_REQUIRED`/error feedback when scanned PDF arrives with `ocr_available=false` and Gemini unavailable.
- **Status:** confirmed.

### Finding PR-04: Python FastAPI Microservice Lacks Sentry SDK Error Reporting
- **Severity:** P2
- **Exact File & Line Reference:** `requirements.txt:1-9`, `api/index.py:1-60`, `python_service/main.py:1-60` (contrast `src/instrumentation.ts:1-14`)
- **Reproduction Steps:** Inspect `requirements.txt` and `api/index.py` -> `sentry-sdk` is absent; unhandled Python exceptions rely only on Vercel stdout logs.
- **Actual Impact:** Calculation or statement-parser crashes in `/api/py/*` do not trigger unified Sentry error aggregation/alerts alongside Next.js errors.
- **Recommended Fix:** Add `sentry-sdk[fastapi]` conditionally initialized when `SENTRY_DSN` is present (and strip PII via `send_default_pii=False`).
- **Test Required to Prove Resolution:** Unit test asserting FastAPI exception handler captures scrubbed error event when DSN configured without attaching narration/PAN/credentials.
- **Status:** confirmed.

### Finding PR-05: Bank-Specific Adapters Retain Legacy `errors="replace"` & Lack PDF Summary Total Extraction
- **Severity:** P2
- **Exact File & Line Reference:** `calculation_engine/bank_ingestion/axis_adapter.py:74`, `hdfc_adapter.py:73`, `icici_adapter.py:73`, `kotak_adapter.py:74`, `indian_bank_adapter.py:118`, `sbi_adapter.py:278`, `gmail_service.py:104`, `calculation_engine/investment_ingestion/parser_registry.py:144`
- **Reproduction Steps:** Pass invalid UTF-8 CSV/text bytes to bank-specific `.decode("utf-8-sig", errors="replace")` lines outside `GenericCsvBankAdapter`.
- **Actual Impact:** Non-UTF-8 characters in CSV variants routed directly to bank-specific adapters could silently substitute `U+FFFD`, and PDF footer `Total Credits`/`Total Debits` remain `None` unless supplied.
- **Recommended Fix:** Route all CSV byte decoding through `_decode_csv_bytes` from `generic_csv_adapter.py` and add PDF summary total extraction in SBI/HDFC/ICICI/Axis/Kotak adapters.
- **Test Required to Prove Resolution:** Unit regression suite per bank adapter with cp1252 and malformed byte inputs.
- **Status:** confirmed.

### Finding PR-06: Live Authenticated Third-Party E2E Flows Remain Unverified Against Production
- **Severity:** P1 (Operational Gate)
- **Exact File & Line Reference:** `src/app/api/v1/integrations/gmail/**`, `src/app/api/v1/integrations/zerodha/**`, `src/app/api/webhooks/{telegram,whatsapp}/route.ts`
- **Reproduction Steps:** Audit executed offline/branch-isolated against `mock-backend.cjs` and `PGlite` due to strict rule prohibiting production mutations.
- **Actual Impact:** Live OAuth token refresh edge cases, Render cold-start latency under live traffic, and live Meta/Telegram webhook deliveries are verified only via unit/mock tests and historical CI smoke checks.
- **Recommended Fix:** Establish a dedicated staging Supabase project + staging Vercel preview environment with seeded non-PII test users to run `playwright test` live prior to major releases.
- **Test Required to Prove Resolution:** Scheduled post-deploy staging E2E run covering real Supabase Auth, Zerodha sandbox, and upload workflows.
- **Status:** unverified (by non-destructive constraint).
