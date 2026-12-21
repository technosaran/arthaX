# ArthaX — Automation & Data Ingestion Architecture

**Updated:** 2026-12-20

---

## 1. Scheduled Automation (`vercel.json` & Cron Infrastructure)

**Vercel Cron Schedules (`vercel.json`, `Asia/Kolkata`):**
- `daily-automation` -> `/api/v1/automation/cron`
- `zerodha-post-market-sync` -> `/api/v1/integrations/zerodha/cron`
- `outbox-worker` -> `/api/v1/jobs/outbox`
- `outbox-worker-overnight` -> `/api/v1/jobs/outbox?keepalive=0`
- `gmail-periodic-sync` -> `/api/v1/integrations/gmail/cron`

**Reliability & Safety Controls:**
- **Auth & Locking:** `verifyCronRequestAuth` (`src/utils/cronExecution.ts`) enforces constant-time `CRON_SECRET` Bearer validation and rejects placeholder secrets in production/preview. `/api/v1/jobs/recurring` supports both `GET` and `POST` using `verifyCronRequestAuth` AND `claimCronExecution` / `finishCronExecution`.
- **Execution Locking & Daily Reconciliation:** `cron_execution_locks` (`fn_claim_cron_execution` / `fn_finish_cron_execution`) prevents duplicate concurrent cron sweeps across all scheduled jobs; `daily-automation` runs bounded `syncUserReconciliationIssues` scans across active users to detect/auto-resolve discrepancies.
- **Outbox & Retries:** `job_outbox` (`fn_enqueue_outbox_jobs`, `fn_claim_outbox_jobs`, `fn_complete_outbox_job`, `fn_fail_outbox_job`, `fn_recover_stale_outbox_jobs`) handles asynchronous post-write side effects with retry tracking and stale lock recovery.
- **Per-User Isolation:** Background sync workers process users independently; one user's revoked OAuth token marks only that user's integration `EXPIRED` without halting other tenants.
- **Notifications:** `src/lib/backend/emailAlerts.ts` + `src/utils/resendMailer.ts` (Resend) and `src/app/api/webhooks/telegram/route.ts` (Telegram Bot). Webhook deduplication uses `checkAndSetIdempotencyStrict`, returning HTTP `503` (retryable) on Redis unavailability instead of silently dropping updates.

---

## 2. Automated Financial Data Ingestion Pipeline

### A. Gmail Statement Sync
- **Files:** `src/utils/gmail.ts`, `src/app/api/v1/integrations/gmail/*`, `calculation_engine/bank_ingestion/gmail_service.py`
- **Security:** Signed HMAC OAuth state + PKCE (`oauth_state_nonces`), AES-256-GCM encrypted token persistence (`"gmail-tokens"` HKDF subkey), 2027-01-01 launch cutoff (`launch_cutoff.py`), attachment size/count bounds, and PAN ownership matching (`evaluate_pan_match`).
- **Idempotency:** Message/attachment checkpoints (`statement_attachment_jobs`), SHA-256 `file_hash` deduplication, and `assign_occurrence_dedup_hashes`.

### B. Statement Parsers (`calculation_engine/bank_ingestion/` & `investment_ingestion/`)
- **Bank & Card Formats:**
  - Dedicated adapters: `SbiBankAdapter`, `HdfcBankAdapter`, `IciciBankAdapter`, `AxisBankAdapter`, `KotakBankAdapter`, `IndianBankAdapter`, and `CreditCardStatementAdapter` (liability math `previous_balance + debits - credits == total_amount_due`, TAD/MAD/due-date).
  - Generic & Spreadsheet adapters: `GenericPdfBankAdapter`, `GenericCsvBankAdapter`, and `xlsx_reader.py` (pure-Python stdlib `.xlsx` reader with zip-bomb cap and formula-injection sanitization).
  - Scanned & Encrypted PDFs: Bounded 25-attempt password decryption (`pdf_decryptor.py`), Tesseract OCR (`get_textpage_ocr`), and math-gated Gemini Vision fallback (`gemini_pdf_fallback.py`).
- **Investment & CAS Formats:** `CasCamsAdapter` (CAMS/KFintech/MFCentral), `CasDepositoryAdapter` (NSDL/CDSL), `BrokerCsvAdapter` (Zerodha/Groww), `ZerodhaPdfAdapter`.
- **Web Upload UI:** `src/components/StatementUploadModal.tsx` connects `/api/v1/statements/upload` (PDF/CSV/XLSX) and `/api/v1/investments/statements/upload` (PDF/CSV).

### C. Account Aggregator (RBI AA) & External Broker Status
- **Zerodha Kite:** Live OAuth + optional TOTP auto-login + read-only holdings/positions sync.
- **Binance Spot/Portfolio:** Read-only `/api/v3/account` sync verified on onboarding against `/sapi/v1/account/apiRestrictions` (rejecting keys with trading, futures, withdrawals, or internal transfer permissions).
- **Groww / Upstox / Angel One:** Official CSV/CAS/contract-note ingestion supported; live API connectors remain `BLOCKED BY EXTERNAL DEPENDENCY` pending partner developer credentials (no credential scraping).
- **RBI Account Aggregator:** `BLOCKED BY EXTERNAL DEPENDENCY` — requires an RBI-licensed NBFC-AA / FIU or regulated TSP partnership (Sahamati framework).
