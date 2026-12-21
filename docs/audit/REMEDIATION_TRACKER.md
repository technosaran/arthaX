# ArthaX — Audit Remediation Tracker

**Last Updated:** 2026-12-21  
**Branch:** `fix/final-remediation-prod-verification`  
**Canonical Root Tracker:** [docs/REMEDIATION_TRACKER.md](../REMEDIATION_TRACKER.md)

| ID | Priority | Finding | Status | Files & Evidence |
|---|---|---|---|---|
| `FIN-20261221-12` | P0 | Production Supabase (`fvpfzbuoizzjwgekuhot`) is 5 migrations behind staging (`20261218000005` vs `20261223000001`) | `OPEN — REQUIRES OWNER APPROVAL` | `.github/workflows/supabase_migrations.yml` (`apply_production=true`), `docs/audit/FINAL_AUDIT_REPORT.md` |
| `FIN-20261221-07` | P1 | Fail-closed MCP token revocation (`setCachedDataStrict`, `delCachedDataStrict`, read-back verification, strict account delete cache purge) | `FIXED & VERIFIED (LOCAL)` | `src/utils/{redis,mcpAuth}.ts`, `src/lib/backend/{redisStrictBridge,cacheInvalidation,storageCleanup}.ts`, `src/app/api/v1/user/account/route.ts`, `tests/auditRemediation20261221.test.ts` |
| `FIN-20261221-08` | P1 | Workspace wipe verification missed 7 Dec-2026 tables & `user_settings` assumption fields | `FIXED & VERIFIED (LOCAL)` | `src/app/api/v1/workspace/wipe/route.ts`, `tests/auditRemediation20261221.test.ts` |
| `FIN-20261221-09` | P1 | TS/Python mutual-fund & bond valuation mismatch (`invested_amount` substitution) + Telegram `/portfolio` missing `current_price`/`current_rate_per_gram` selects | `FIXED & VERIFIED (LOCAL)` | `src/lib/engine/embeddedEngine.ts`, `calculation_engine/modules/networth_engine.py`, `src/app/api/v1/analytics/route.ts`, `src/app/api/webhooks/telegram/route.ts`, `tests/auditRemediation20261221.test.ts`, `test_networth_engine.py` |
| `FIN-20261221-10` | P1 | CI secret scanner excluded `tests/`, `calculation_engine/testing/`, `.md` and missed Supabase/Upstash/Telegram/Resend/Sentry patterns | `FIXED & VERIFIED (LOCAL)` | `.github/workflows/ci.yml` |
| `FIN-20261221-05` | P1 | Production smoke check fail-closed `CRON_SECRET` enforcement + Render OCR assertion | `FIXED (CODE) / BLOCKED BY EXTERNAL SECRET` | `.github/workflows/production_smoke_check.yml` (`CRON_SECRET` needed in GitHub Secrets) |
| `FIN-20261221-06` | P1 | Live production backup & restore verification (`nightly-db-dump`) gated on `production` reviewer approval | `DIAGNOSED / EXTERNAL APPROVAL GATE` | `.github/workflows/supabase_backup.yml` |
| `FIN-20261221-11` | P2 | Regenerate `src/types/database.types.ts` (57 tables), tighten `verifyCronRequestAuth` test check, add `idempotent: true` on `accounts` POST, sync outdated gap docs | `FIXED & VERIFIED (LOCAL)` | `src/types/database.types.ts`, `src/utils/cronExecution.ts`, `src/app/api/v1/accounts/route.ts`, `docs/PRODUCT_GAP_ANALYSIS.md` |
| `FIN-20261221-01..04` | P1/P2 | 1-RTT tenant cache envelope, pure `Decimal` goal/portfolio solvers, bounded `supabaseAdmin` request pool | `FIXED & VERIFIED (LOCAL)` | `src/utils/{tenantCache,coalesce,supabase/admin}.ts`, `calculation_engine/modules/{goal_engine,portfolio_engine}.py`, `tests/supabasePoolAndTenantCache.test.ts` |
