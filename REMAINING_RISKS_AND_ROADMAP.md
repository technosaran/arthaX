# Remaining Risks, Monitoring, Technology Review & Engineering Roadmap

**Date:** 2026-12-17  
**Branch:** `audit/production-readiness-20261217`  

---

## 1. Monitoring, Error Tracking & Disaster Recovery Assessment

- **Error Tracking (`@sentry/nextjs`)**: Configured cleanly in `src/instrumentation.ts`, `src/instrumentation-client.ts` (replay masked: `maskAllText: true, blockAllMedia: true, maskAllInputs: true`), `src/sentry.server.config.ts`, `src/sentry.edge.config.ts`, and `next.config.ts` (`deleteSourcemapsAfterUpload: true`). **Gap:** FastAPI Python service (`api/index.py`, `requirements.txt`) has no `sentry-sdk` instrumentation (`P2`).
- **Automated Health & Cron Monitoring**: `.github/workflows/production_smoke_check.yml` checks `/api/health`, `/api/py/health` (`numpy_accelerated: true`), and authenticated DB + calculation readiness daily at `04:00 UTC` (`09:30 AM IST`) and post-deployment. `vercel.json` runs 5 IST schedules (`/api/v1/automation/cron`, `/api/v1/integrations/zerodha/cron`, `/api/v1/jobs/outbox`, `/api/v1/integrations/gmail/cron`) protected by `CRON_SECRET` and `cron_execution_locks`. **Gap:** Alert escalation (email/Slack on cron failures or failed import spikes) depends on Vercel/GitHub Actions notifications and Sentry alert rules (`P2`).
- **Backups & Recovery (`docs/DISASTER_RECOVERY.md`, `.github/workflows/supabase_backup.yml`)**: Automated nightly `supabase db dump` encrypted with **AES-256-GCM** (`scripts/backupCrypto.mjs`) + ephemeral `postgres:17-alpine` restore verification (`scripts/verifyBackupRestore.sh`, `scripts/backupVerify.sql`), with confirmed successful scheduled runs (`49950968619`, `49761726548`). **Gap:** Supabase Free tier lacks continuous PITR/WAL backups, yielding an RPO of <= 24 hours.

---

## 2. Architecture & Technology Evaluation (Evidence-Based)

| Technology | Verdict | Evidence & Justification |
|---|---|---|
| **Hypothesis** | **Keep & Expand (Already Active)** | Already active (`hypothesis-6.170.43` in `npm run test:py`) validating FIFO lot-conservation and precision invariants (`test_financial_invariants.py`). Free, zero runtime overhead. |
| **PostgreSQL `pg_stat_statements`** | **Enable / Query Now (P1/P2)** | Zero application change or paid cost; built into Postgres/Supabase to empirically validate RLS/index latency under real user data before tuning further. |
| **OpenTelemetry** | **Adopt Incrementally in P2** | Needed to trace tail latency across Next.js API routes -> Redis -> Python `/api/py/*` -> Supabase RPCs via unified trace IDs (integrate with existing Sentry OTel support rather than paid collectors). |
| **Polars** | **Defer (Not Needed Now)** | Empirical Python benchmark processed **5,000 CSV rows in `956.2 ms` (`13.41 MB` peak)** and **500 holdings in `13.7 ms`**. Adding Polars/Arrow binaries risks Vercel serverless slug limits for no current user bottleneck. |
| **QuantLib** | **Defer (Not Needed Now)** | Retail equity/MF/index F&O & BSM Greeks run cleanly in deterministic Python `Decimal`/`math` & TS `fnoCalculations.ts`; QuantLib's C++ wheel adds high packaging complexity without solving a verified gap today. |
| **Document Extraction (Tesseract / Docling)** | **Targeted P1/P2 Product Decision** | Live `/api/py/health` confirms `"ocr_available": false` on Vercel Python Serverless. Neither Tesseract nor heavy PyTorch Docling models fit comfortably inside Vercel serverless limits; if scanned non-text PDFs must work reliably without Gemini Vision fallback, route scanned uploads to an isolated async worker (`Dockerfile`). |

---

## 3. Prioritized Engineering Roadmap

### P1 (Before Declaring Full Live Production Readiness)
1. **Merge & Deploy Verified Fixes Cleanly via PR**: Review `audit/production-readiness-20261217` diff -> merge cleanly -> verify CI + live production smoke check.
2. **Add Playwright E2E Job to CI (`.github/workflows/ci.yml`)**: Run `npm run test:e2e` on every PR against `mock-backend.cjs` + Chromium.
3. **Establish Non-Production Staging Environment + Live Authenticated E2E Smoke Check**: Verify live Supabase Auth, RLS under real hosted Postgres JWTs across 2 test users, Zerodha sandbox, Gmail sync, and PDF/CSV upload flows end-to-end.
4. **Query `pg_stat_statements` on Live Supabase**: Verify sequential scans, RLS query plans, and utilization of the 5 FK indexes added in `20261217000004`.

### P2 (Reliability, Ingestion Completeness & Observability)
1. **Add `sentry-sdk[fastapi]` to `api/index.py` & `python_service/main.py`** with `send_default_pii=False` so Python exceptions correlate cleanly with Next.js Sentry events.
2. **Unify Remaining Bank Adapters on Strict `_decode_csv_bytes` & Add PDF Footer Totals Parsing**: Eliminate remaining `errors="replace"` in `axis/hdfc/icici/kotak/indian_bank/sbi` CSV branches, `gmail_service.py`, and `parser_registry.py`; extract `Total Credits`/`Total Debits` summary lines from bank PDFs.
3. **Harden `next.config.ts` Static CSP & `crypto/icon` Redirects**: Drop `'unsafe-inline'` on `.html` once `public/offline.html` is verified script-free, and disallow untrusted redirects in `resolveCryptoIcon`.
4. **Shared OpenAPI / TS Schema Generation**: Generate TypeScript response types from Python FastAPI schemas alongside `npm run db:types` to curb drift between `embeddedEngine.ts`, `afceCore.ts`, and `calculation_engine/modules/`.

### P3 (Scale & Hygiene)
1. **Gradually burn down the `489` pre-existing ESLint warnings** (`no-explicit-any` & `react-hooks/set-state-in-effect`).
2. **Async OCR Worker Path**: Only if scanned-image statement volume warrants it, offload scanned PDFs (`ocr_available=false` on Vercel) to the containerized FastAPI worker (`Dockerfile`).
