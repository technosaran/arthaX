# ArthaX — Operations, Monitoring, Backups & Disaster Recovery (Phase 9)

**Date:** 2026-12-19  
**Baseline:** `main` (`0657503`+)  
**Related Workflows:** `.github/workflows/{supabase_backup,production_smoke_check,render_keepalive,supabase_migrations,ci}.yml`

---

## 1. Monitoring, Telemetry & Health Endpoints

- **Application & Calculation Error Monitoring:**
  - Next.js: `@sentry/nextjs` (`next.config.ts`, `instrumentation.ts`, `instrumentation-client.ts`, `sentry.server.config.ts`, `sentry.edge.config.ts`).
  - Python FastAPI AFCE: `sentry-sdk==3.1.0` initialized via `calculation_engine/api/sentry_init.py` (with sensitive payload scrubbing).
- **Tiered Health Checks:**
  - `GET /api/health` (`src/app/api/health/route.ts`): Rate-limited (`60 req / 60s` per IP); strictly separates `public` (minimal `{ success: true, status: "ok", version: "2.0.0" }`), `cron` (`CRON_SECRET`), `internal_service` (`INTERNAL_SERVICE_KEY`), and `admin` (`ADMIN_API_KEY`) access levels without leaking environment or DB internals.
  - `GET /api/py/health` (`api/index.py`): Reports Python FastAPI readiness, NumPy acceleration availability, and JWT auth readiness (`verify_auth_status`).
- **Operational Telemetry & Smoke Checks:**
  - Durable Upstash Redis telemetry (`src/lib/backend/durableTelemetry.ts`, `src/utils/telemetry.ts`) tracks calculation fallback rate, Python wakeups, and error counters surfaced on admin `/api/health`.
  - `.github/workflows/production_smoke_check.yml` automatically probes live `/api/health` and `/api/py/health` after Vercel `production` deployments.
  - `.github/workflows/render_keepalive.yml` keeps the external Python service responsive during daytime traffic alongside Vercel cron schedules in `vercel.json` (`daily-automation` 09:30 IST, `zerodha-post-market-sync` 15:45 IST Mon–Fri, `outbox-worker` 15-min daytime + hourly overnight, `gmail-periodic-sync` hourly 06:00–23:00 IST).

---

## 2. Backup Schedule, Encryption & Retention

- **Workflow:** `.github/workflows/supabase_backup.yml` (`Nightly Supabase Database Backup`)
- **Schedule:** `30 20 * * *` UTC (`02:00 AM IST` daily) + manual `workflow_dispatch`.
- **Encryption Envelope:** `scripts/backupCrypto.mjs` encrypts combined `roles`, `schema`, and `data` SQL dumps using **AES-256-GCM** (`v2 ARTHAXBK` format, `scrypt` + `HKDF-SHA256`, random 96-bit IV, 128-bit authentication tag, AAD-bound header) alongside a `.sha256` digest.
- **Artifact Retention:** `retention-days: 30` (`actions/upload-artifact@v7`).
- **Objectives:**
  - **RPO (Recovery Point Objective):** `24 hours` (nightly dump boundary; plus Supabase PITR if upgraded to Pro).
  - **RTO (Recovery Time Objective):** `~15–30 minutes` for schema/data verification and controlled restore.

---

## 3. Verified Restoration & Rollback Procedures

### Automated Pre-Upload Restore Drill
Every nightly dump and PR/manual smoke run executes `scripts/verifyBackupRestore.sh` against an ephemeral `postgres:17-alpine` service container before artifact upload:
1. Validates destination host via `scripts/validateRestoreTarget.mjs --target-env ephemeral` (refuses any remote Supabase or production host `fvpfzbuoizzjwgekuhot`).
2. Decodes & verifies AES-256-GCM auth tag and gzip checksum.
3. Bootstraps required platform schemas (`extensions`, `graphql`, `vault`, stub `auth`/`storage`).
4. Restores roles, schema, and `public.*` data cleanly.
5. Runs `scripts/backupVerify.sql` confirming expected tables, RLS policies, and `SECURITY DEFINER` RPC counts (`50229108602` verified `RESTORE_VERIFY_OK tables=42 policies=139 secdef_functions=37 total_rows=4866`).

### Production Restore Drill & Code Rollback Checklist
1. **Database Restore (Staging First):**
   - Download `supabase-encrypted-backup-<run_id>` artifact from GitHub Actions.
   - Verify checksum & decrypt with `node scripts/backupCrypto.mjs decrypt` using `BACKUP_ENCRYPTION_PASSPHRASE`.
   - Validate target before any restore write with `node scripts/validateRestoreTarget.mjs`: staging restores require `vpqsjvnfiilxxqpnfbqb` + `CONFIRM_STAGING_RESTORE=YES`; production recovery requires `fvpfzbuoizzjwgekuhot` + `CONFIRM_PRODUCTION_RESTORE=YES` + `PRODUCTION_RESTORE_APPROVAL_ID`.
   - Restore to Staging (`vpqsjvnfiilxxqpnfbqb`) first and run `verifyStagingIsolation.ts` + `verifyAll17SecurityDefinerRpcs.ts` before applying targeted table recovery to Production (`fvpfzbuoizzjwgekuhot`).
2. **Database Migrations Rollback:**
   - Never rewrite/delete historical migrations (`supabase/migrations/`); deploy a compensating forward migration tested via `migrationReplay202612.test.ts` (PGlite) first.
3. **Application Deployment Rollback:**
   - Next.js: Promote the previous green Vercel deployment in the Vercel dashboard.
   - Python FastAPI (`api/index.py` / Render): Roll back to the prior Render deploy image or fall back to Vercel Serverless `/api/py/(.*)` automatically.
