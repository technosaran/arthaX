# Remaining Risks, Monitoring, Technology Review & Engineering Roadmap

**Date:** 2026-12-17  
**Branch:** `fix/remaining-priorities-20261217`  

---

## 1. Monitoring, Error Tracking & Disaster Recovery Assessment

- **Error Tracking (`@sentry/nextjs` + Python `sentry-sdk`)**: Configured cleanly across Next.js (`src/instrumentation.ts`, `src/instrumentation-client.ts`, `src/sentry.server.config.ts`, `src/sentry.edge.config.ts`, `next.config.ts`) and Python FastAPI (`calculation_engine/api/sentry_init.py`, `api/index.py`, `requirements.txt` `sentry-sdk==3.1.0`) with `max_request_body_size="never"` and recursive scrubbing (`scrub_sentry_event`) for PAN, JWTs, Bearer tokens, narrations, raw bytes, and balances.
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

### P1 (Operational Verification Remaining Before Full Live Certification)
1. **Run `scripts/verifyStagingIsolation.ts` Against Dedicated Staging Supabase**: Provision staging Supabase (`STAGING_SUPABASE_URL`, `STAGING_SUPABASE_ANON_KEY`, two staging users) and execute `npx tsx scripts/verifyStagingIsolation.ts` plus staged Playwright authenticated OAuth smoke tests.
2. **Query `pg_stat_statements` on Live Supabase**: Verify sequential scans, RLS query plans, and utilization of the 5 FK indexes added in `20261217000004`.

*(Completed on `fix/remaining-priorities-20261217`: Playwright E2E CI job in `.github/workflows/ci.yml`, `*.gov.in` + explicit user-approval gate in `taxAutoUpdater.ts` / Tax APIs / UI, unified strict CSV decoding via `calculation_engine/core/text_encoding.py`, PDF summary footer `total_credits`/`total_debits` extraction across all bank PDF adapters, `sentry-sdk==3.1.0` with recursive PII scrubbing in Python FastAPI, `SCANNED_PDF_OCR_UNAVAILABLE` upload diagnostics, strict `script-src 'self'` static CSP in `next.config.ts`, and `redirect: "error"` in `crypto/icon`.)*

### P2 (Future Architecture Hardening — Without QuantLib/Polars/Extra Languages)
1. **Shared OpenAPI / TS Schema Generation**: Generate TypeScript response types from Python FastAPI schemas alongside `npm run db:types` to curb drift between `embeddedEngine.ts`, `afceCore.ts`, and `calculation_engine/modules/`.
2. **Sentry Release & Alert Rules**: Connect `SENTRY_DSN` in Vercel/Render env and add Sentry issue alert routing for `/api/py/statements/parse` spikes.

### P3 (Scale & Hygiene)
1. **Gradually burn down the `489` pre-existing ESLint warnings** (`no-explicit-any` & `react-hooks/set-state-in-effect`).
2. **Async OCR Worker Path**: Only if scanned-image statement volume warrants it, offload scanned PDFs (`ocr_available=false` on Vercel) to the containerized FastAPI worker (`Dockerfile`).
