# ArthaX — Operations, Observability, Backup & Disaster Recovery

**Updated:** 2026-12-29  
**RPO Target:** `<= 24 hours` (Nightly `02:00 AM IST` / `20:30 UTC` encrypted dump + 30-day retention)  
**RTO Target:** `<= 15 minutes` (Vercel/Render rollback); `<= 1 hour` (PostgreSQL restore from verified `.sql.gz.enc`)

---

## 1. Encrypted Backup & Restore Verification Pipeline

### 1.1 Automated Workflow (`.github/workflows/supabase_backup.yml`)
- **Schedule & Concurrency:** Runs daily at `20:30 UTC` (`02:00 AM IST`) against the unattended `production-backup` GitHub environment (`cancel-in-progress: true` on `supabase-backup-v2-schedule`).
- **Encryption (`scripts/backupCrypto.mjs`):** `ARTHAXBK` v2 AEAD envelopes using **AES-256-GCM** (`scrypt` `N=32768, r=8, p=1` + `HKDF-SHA256`, 96-bit random IV, 128-bit GCM auth tag, AAD-bound header). Never uploads unencrypted `.sql` or `.sql.gz` artifacts.
- **Pre-Upload Restore Drill (`scripts/verifyBackupRestore.sh` + `scripts/backupVerify.sql`):**
  - Restores roles, schema (`ON_ERROR_STOP=1`), and data into an ephemeral `postgres:17-alpine` service container (`BACKUP_VERIFY_STRICT_ALL=1`).
  - `scripts/backupVerify.sql` now validates `v_batch_20261229` (`ledger_accounts`, `ledger_journals`, `ledger_postings`, `reconciliation_issue_events`, `security_events`), `100%` RLS coverage, `0` permissive policies, and `SECURITY DEFINER` function pinning.
- **Verification Observed (2026-12-29):**
  - **Real PostgreSQL `17.12` (`postgres:17-alpine` Docker, ephemeral `arthax-pg17-verify`):** Full `81`-migration replay (`13.73s`), ACL-preserving `pg_dump` (`515,536` bytes) -> fresh `arthax_restore_test` restore -> `scripts/backupVerify.sql` **PASSED (`RESTORE_VERIFY_OK tables=63 policies=194 secdef_functions=45 total_rows=9`)**. (Note: `--no-acl` dumps strip `REVOKE ALL FROM PUBLIC`, which `backupVerify.sql` properly rejects.)
  - `npx vitest run tests/backupSecurityAndRecovery.test.ts`: **PASS (`12/12` tests)** — verifies AES-256-GCM roundtrip, tamper/bit-flip/IV/AAD/truncation rejection, legacy CBC anti-downgrade, `checkBackupHealth.mjs` alert logic, and live PGlite execution of `scripts/backupVerify.sql` across all `81` migrations.
  - `scripts/checkBackupHealth.mjs --mock-json`: **PASS (`healthy: true`)**; `scripts/verifyBackupRestore.sh`: verified LF-only (`has_crlf: false`, `13,972` bytes).
  - *Local Host Note:* Host `psql`/`pg_dump` binaries and WSL are absent on Windows, so local PG17 verification ran inside `postgres:17-alpine` Docker and CI `supabase_backup.yml` runs the production `pg_dump` + restore drill.

### 1.2 Manual Disaster Recovery Runbook
1. Download `supabase-encrypted-backup-<run_id>` (`.sql.gz.enc` + `.sha256`) into a `chmod 0700` workspace.
2. Export `BACKUP_ENCRYPTION_PASSPHRASE` cleanly (`read -r -s`) and verify integrity:
   ```bash
   sha256sum -c arthax_db_backup_<ts>.sql.gz.enc.sha256
   node scripts/backupCrypto.mjs verify --in arthax_db_backup_<ts>.sql.gz.enc --sha256 arthax_db_backup_<ts>.sql.gz.enc.sha256 --verify-gzip
   ```
3. Run an isolated drill against disposable Postgres 17 (`bash scripts/verifyBackupRestore.sh <enc> <sha256>`) before restoring into the target database, then shred plaintext `.sql`/`.sql.gz` files immediately.

---

## 2. Background Jobs, Cron Idempotency & Outbox DLQ

- **Vercel Cron Schedules (`vercel.json`):**
  - `daily-automation`: `30 9 * * *` IST (`GET /api/v1/automation/cron`)
  - `zerodha-post-market-sync`: `45 15 * * 1-5` IST (`GET /api/v1/integrations/zerodha/cron`)
  - `outbox-worker`: `5,20,35,50 6-23 * * *` IST (`GET /api/v1/jobs/outbox`, consolidates Render keepalive)
  - `outbox-worker-overnight`: `30 0-5 * * *` IST (`GET /api/v1/jobs/outbox?keepalive=0`)
  - `gmail-periodic-sync`: `0 6-23 * * *` IST (`GET /api/v1/integrations/gmail/cron`)
- **Cron Execution Locking (`src/utils/cronExecution.ts`):** Acquires DB leases (`cron_execution_locks`) with slot deduplication before running and finalizes status (`COMPLETED`/`FAILED`) in `finally`.
- **Outbox Worker & DLQ UI (`src/utils/outboxWorker.ts`, `src/app/api/v1/jobs/outbox/route.ts`, `src/components/settings/SettingsIntegrationsHeader.tsx`):**
  - Recovers stale leases (`fn_recover_stale_outbox_jobs`), claims via `SKIP LOCKED` (`fn_claim_outbox_jobs`), runs bounded waves (`6` users concurrently), retries with exponential delay (`fn_fail_outbox_job` -> `DEAD_LETTER`), and exposes user-owned `GET /api/v1/jobs/outbox?scope=user` + `POST` (`action: "retry"`) in Settings -> Integrations.

---

## 3. Observability, Health & Incident Runbooks

- **Sentry & PII Scrubbing (`src/instrumentation*.ts`, `src/sentry.*.config.ts`, `src/utils/sentryScrub.ts`, `calculation_engine/api/sentry_init.py`):** Enabled when DSN is set; strips auth headers, cookies, JWTs, PANs, narrations, and raw statement bytes; defers `@sentry/replay` until browser idle and records only on errors.
- **Redis Durable Telemetry (`src/lib/backend/durableTelemetry.ts`, `src/utils/telemetry.ts`):** Uses atomic Lua `EVAL` (or `pipeline()`/`HINCRBY -> HSET -> EXPIRE`) against `arthax:ops_telemetry:v1` (30-day rolling TTL) via Next.js `after()` and `flushDurableTelemetry()`.
- **Health Checks (`GET /api/health`):** Public callers receive minimal `200 ok`; `CRON_SECRET` / `INTERNAL_SERVICE_KEY` / `ADMIN_API_KEY` callers receive dependency diagnostics (`database`, `calculationEngine`, `redis`, `workerQueue`, `durableTelemetry`, and `evaluateOperationalAlerts`), failing closed with `503` on critical DB/engine outage.

| Failure Scenario | Detection | Recovery Action |
| --- | --- | --- |
| **Python / Render Outage** | `/api/health` `calculationEngine` unhealthy; `/api/v1/calculations/health` `fallback_active: true` | Fallback-capable calculations auto-route to `ts_embedded_fallback`; check Render logs & `PYTHON_BACKEND_URL`; OCR routes fail closed (`503`/`422`) until Render recovers. |
| **Redis Outage / `NOPERM`** | `RedisCache` warnings; `evaluateOperationalAlerts` `REDIS_OUTAGE` | Reads degrade gracefully; security-critical rate limits/step-up/idempotency fail closed (`503`); verify `UPSTASH_REDIS_REST_URL` & writable `UPSTASH_REDIS_REST_TOKEN`. |
| **Dead-Letter Outbox Jobs** | Admin `/api/health` `workerQueue.deadLetter > 0` or Settings Integrations queue card | Inspect failed job error in Settings -> Integrations -> Background Jobs & Retry (`POST /api/v1/jobs/outbox`). |
| **Backup Missed / Failed** | `production_smoke_check.yml` (`checkBackupHealth.mjs --max-age-hours 26`) | Check `supabase_backup.yml` logs and GitHub `production-backup` secrets (`SUPABASE_ACCESS_TOKEN`, `SUPABASE_DB_PASSWORD`, `BACKUP_ENCRYPTION_PASSPHRASE`), re-run `workflow_dispatch`. |
