# ArthaX — Production Readiness Report

**Audit Date:** 2026-12-18  
**Baseline Commit:** `83fd054a829d8dc8e6a6214fb0824f0609ad18b0` (plus local verified remediations ready for PR/commit)  
**Production URL:** `https://arthax.vercel.app`

---

## 1. Readiness Verdict: Conditionally Ready (Pending Production DB Migration Push & Nightly Backup CI Re-Run)

### Verified Passing Gates
- **ESLint (`npm run lint`):** `0` errors, `0` warnings.
- **TypeScript (`npm run typecheck`):** `0` errors.
- **Next.js Production Build (`npm run build`):** `0` errors (`74/74` static pages generated).
- **Vitest (`npm test`):** `134` files passed, `990` tests passed, `0` failed (includes full PGlite replay across all 68 migrations, drift-remediation verification, `backupVerify.sql`, SQL function security, golden financial parity, and API hardening).
- **Pytest (`npm run test:py`):** `407` passed, `0` failed (including `CalculationStatus` invariants, multi-factor statement candidate scoring, OCR page diagnostics, and golden bank/investment statements).
- **Playwright E2E (`npm run test:e2e`):** `4` passed, `0` failed in Chromium against `tests/e2e/mock-backend.cjs`.
- **Mobile (`mobile/`):** `npx tsc --noEmit` (`0` errors) and `node scripts/verifyAfceEngine.js` (`4/4` checks passed).
- **Supply Chain (`npm audit --omit=dev`):** `0` vulnerabilities.
- **Live Production Health Probes (2026-12-18):**
  - `GET https://arthax.vercel.app/api/health` -> `200 OK` (`{"success":true,"status":"ok","version":"2.0.0"}`)
  - `GET https://arthax.vercel.app/api/py/health` -> `200 OK` (`{"status":"healthy","ready":true,"engine_provenance":"python_fastapi_afce","numpy_accelerated":true,"auth_enabled":true}`)
- **Live Staging Verification (2026-12-18):**
  - Applied `supabase/migrations/20261218000001_reconcile_staging_prod_security_and_rls.sql` to `arthaX-staging` (`vpqsjvnfiilxxqpnfbqb`).
  - `npx tsx --env-file=.env.local scripts/verifyStagingIsolation.ts` -> **PASS** (`0` cross-user or `anon` rows across 10 tables; `anon` RPCs and cross-user atomic RPCs rejected).
  - `supabase db advisors --linked --project-ref vpqsjvnfiilxxqpnfbqb` -> **0** permissive/initplan/mutable-search_path/duplicate-index warnings.

---

## 2. Mandatory Pre-Promotion Checklist (Remaining Manual / CI Steps)

1. **Apply `20261218000001_reconcile_staging_prod_security_and_rls.sql` to Production (`fvpfzbuoizzjwgekuhot`):**
   - Drops the 8 residual `"Allow anon dev ... bullion ..."` `{anon}` policies on `bullion_holdings` and `bullion_transactions` discovered in Production's live catalog, revokes `PUBLIC`/`anon` table grants, and wraps `fno_executions` RLS policies in `(select auth.uid())`.
   - Executed automatically by `.github/workflows/supabase_migrations.yml` once reviewed, committed, and pushed to `main`.
2. **Trigger & Verify `Nightly Supabase Database Backup` (`supabase_backup.yml`):**
   - Re-run via `workflow_dispatch` after push to confirm `scripts/verifyBackupRestore.sh` (with `CREATE SCHEMA IF NOT EXISTS extensions;`) passes end-to-end against a real Production dump in the ephemeral PostgreSQL 17 container.
3. **Verify `Production Smoke Check` (`production_smoke_check.yml`):**
   - Confirm the next Vercel production `deployment_status` event triggers `smoke-check` instead of skipping.
4. **Optional Advisory Items:**
   - Enable `auth_leaked_password_protection` (requires Supabase Pro plan).
   - Independent statutory sign-off on AY `2027-2028` (`BUDGET_2026_NEW_REGIME`) tax parameters before removing simulation disclaimers.
