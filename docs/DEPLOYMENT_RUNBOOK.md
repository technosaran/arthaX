# ArthaX — Production Deployment & Rollback Runbook

**Updated:** 2026-12-27  
**Detailed Operational Reference:** [docs/DEPLOYMENT_GUIDE.md](./DEPLOYMENT_GUIDE.md), [docs/BACKUP_AND_RECOVERY.md](./BACKUP_AND_RECOVERY.md), [docs/audit/OPERATIONS_AND_RECOVERY.md](./audit/OPERATIONS_AND_RECOVERY.md)

---

## 1. Deployment Topology

- **Web & BFF Tier (Vercel `bom1` Mumbai — `vercel.json`):**
  - Deployed automatically from `main` to `https://arthax.vercel.app`.
  - Schedules 5 authenticated cron jobs (`Asia/Kolkata`): `/api/v1/automation/cron` (`09:30`), `/api/v1/integrations/zerodha/cron` (`15:45` Mon-Fri), `/api/v1/jobs/outbox` (`5,20,35,50 6-23`), `/api/v1/jobs/outbox?keepalive=0` (`30 0-5`), and `/api/v1/integrations/gmail/cron` (`0 6-23`).
  - Fallbacks: `/api/py/(.*)` rewrites to `api/index.py` (`maxDuration: 60`) if `PYTHON_BACKEND_URL` is unset.
- **Python FastAPI AFCE Tier (Render `singapore` — `render.yaml` & `Dockerfile`):**
  - Python `3.12.10-slim-bookworm` container with `tesseract-ocr` + `tesseract-ocr-eng` for scanned bank PDF OCR.
  - Filtered rebuild triggers only on changes under `calculation_engine/**`, `api/**`, `python_service/**`, `requirements.txt`, `Dockerfile`, or `render.yaml`.
  - Health endpoint: `GET /api/py/health` (requires `INTERNAL_SERVICE_KEY` for privileged metadata, safe public heartbeat on `/api/health`; admin `GET /api/health` includes operational alert evaluation via `evaluateOperationalAlerts`).
  - Nightly automated backups run via `.github/workflows/supabase_backup.yml` targeting the unattended `production-backup` GitHub environment and evaluated by `scripts/checkBackupHealth.mjs`.
- **Database Tier (Supabase PostgreSQL):**
  - Forward SQL migrations under `supabase/migrations/` deployed via `.github/workflows/supabase_migrations.yml`: PGlite replay -> `deploy-staging` (`vpqsjvnfiilxxqpnfbqb` + `verifyStagingIsolation.ts` gate) -> GitHub `production` environment-approved `deploy` (`fvpfzbuoizzjwgekuhot`).
  - Failed staging verification blocks production promotion, and pull requests never run staging or production migration jobs.

---

## 2. Pre-Release Checklist

Run and confirm before any production push/deploy:
1. `npm run typecheck` (`0` errors)
2. `npm run lint` (`0` errors, `0` warnings)
3. `npm run test` (Vitest unit, BFF API, PGlite 79-migration & Jan-2027 rollover, boundary AST)
4. `node scripts/runPython.mjs -m pyflakes api calculation_engine` + `npm run test:py` (`484+` passing)
5. `npx tsc --noEmit -p mobile/tsconfig.json` and `node mobile/scripts/verifyAfceEngine.js` (also verify `mobile/app.json` Android `intentFilters` `"scheme": "arthax"` before native EAS builds)
6. `npm run build` (`next build`)
7. `npm run test:e2e` (Playwright Chromium E2E)
8. Confirm GitHub Actions `CI / Production Quality Gate` (`8/8` jobs green) and post-deploy `Production Smoke Check` (`/api/health` + `/api/py/health`).

---

## 3. Rollback Procedures

1. **Web / BFF Rollback (Vercel Instant Rollback — `< 2 min`):**
   - In Vercel Dashboard -> **Deployments**, promote the prior verified production deployment (`Promote to Production`) or `git revert <commit>` on `main` if forward fix is needed.
2. **Python AFCE Rollback (`< 5 min`):**
   - In Render Dashboard -> **Events / Deploys**, redeploy the previous working commit; OR temporarily unset `PYTHON_BACKEND_URL` in Vercel to fall back to `api/index.py` (CSV/text PDF & all calculations remain active; scanned-PDF Tesseract OCR is temporarily unavailable on serverless fallback).
3. **Database Schema Rollback (Forward-Only Compensation):**
   - **Never** edit or delete historical migration files or run `supabase db reset` on Production.
   - Author a compensating forward migration `supabase/migrations/<timestamp>_revert_<name>.sql` validated in local PGlite (`tests/migrationReplay202612.test.ts`) and Staging before Production application.
