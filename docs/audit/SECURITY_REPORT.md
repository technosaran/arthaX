# ArthaX — Security & Access Control Report

**Report Date:** 2026-12-21  
**Scope:** Authentication, MCP Token Lifecycle, Account Deletion & Workspace Wipe, Database RLS & `SECURITY DEFINER` Functions, Cache/Redis Failure Handling, and Supply Chain / Secret Scanning.

---

## 1. Confirmed Security Remediations (2026-12-21)

1. **Fail-Closed MCP Token Revocation (`FIN-20261221-07`):**
   - `setCachedDataStrict()` and `delCachedDataStrict()` in `src/utils/redis.ts` reject on missing client, active `NOPERM` read-only cooldown, Redis write errors, and write timeouts.
   - `revokeUserMcpTokens()` (`src/utils/mcpAuth.ts`) writes via `setCachedDataStrict` (when Redis is configured or in production/preview) and performs a mandatory read-back check (`safeGetCachedDataStrict`) confirming `persistedCutoff >= revokedBefore` before returning.
   - `DELETE /api/v1/user/account` (`src/app/api/v1/user/account/route.ts`) fails closed at `revoke_mcp` / `purge_caches` (HTTP `500`, `CACHE_ERROR`) without deleting the Supabase Auth user if revocation or strict cache purge cannot be verified.
   - Verified in `tests/auditRemediation20261221.test.ts` against simulated `NOPERM`, `ECONNREFUSED`, timeout, silent write-drop, and Redis recovery scenarios.

2. **Complete Authoritative Workspace Wipe Verification (`FIN-20261221-08`):**
   - `src/app/api/v1/workspace/wipe/route.ts` now verifies all `53` user-owned tables from `fn_wipe_user_data` (adding `loans`, `fixed_deposits`, `vehicles`, `in_app_notifications`, `notification_preferences`, `ai_copilot_threads`, `ai_copilot_messages`), checks `accounts` Cash-in-Hand reset, and inspects `user_settings` via `select("*")` for leftover tokens/overrides/assumptions.
   - Verified in `tests/auditRemediation20261221.test.ts` (residual-row detection fails with HTTP `500`).

3. **Broadened CI Secret Scanning (`FIN-20261221-10`):**
   - `.github/workflows/ci.yml` now scans all tracked files (removing `tests/`, `calculation_engine/testing/`, and `.md` directory exclusions) using an explicit synthetic fixture allowlist and 15 secret patterns (`private_key`, `google_api_key`, `stripe_live_key`, `github_token`, `supabase_pat`, `supabase_secret_key`, `jwt_token`, `aws_access_key`, `slack_token`, `telegram_bot_token`, `resend_api_key`, `sentry_dsn`, `upstash_url`, `upstash_rest_token`, `hardcoded_service_secret`).

4. **Cron Auth & Route Idempotency Hardening (`FIN-20261221-11`):**
   - `verifyCronRequestAuth()` (`src/utils/cronExecution.ts`) restricts test bypass strictly to `VITEST && NODE_ENV === "test" && !VERCEL_ENV && ARTHAX_ENV !== "production" && ARTHAX_ENV !== "staging"`.
   - `POST /api/v1/accounts` (`src/app/api/v1/accounts/route.ts`) now enables `idempotent: true` via `createApiRoute`.

---

## 2. Live Supabase Catalog Verification (Read-Only, 2026-12-21)

Queried live `pg_class`, `pg_policies`, and `pg_proc` across **Staging** (`vpqsjvnfiilxxqpnfbqb`, `57` tables) and **Production** (`fvpfzbuoizzjwgekuhot`, `57` tables post-migration `50835649400`):
- Tables missing RLS: **0** (Staging & Production).
- Tables missing RLS policies: **0** (Staging & Production).
- Permissive (`anon`/`public`/`qual=true`/`with_check=true`) policies: **0** (Staging & Production).
- `SECURITY DEFINER` functions missing `search_path` or executable by `anon`/`public`: **0** (Staging & Production).
- Storage bucket `financial-vault`: private (`public=false`) on both Staging and Production.
- Production `npm audit --omit=dev`: **0 vulnerabilities**.

---

## 3. External / Platform Security Controls Status

- **Repository Visibility & Secret Scanning:** GitHub `secret_scanning` (`enabled`) and `secret_scanning_push_protection` (`enabled`) are verified active on `technosaran/arthaX` (repo is currently `public`; confirm whether public visibility is intended).
- **Supabase Leaked Password Protection:** Disabled in Supabase Auth (requires Supabase Pro plan).
- **Production `CRON_SECRET` GitHub Secret:** Configured in GitHub Repository Secrets and verified via `production_smoke_check.yml` Run `50837361402`.
