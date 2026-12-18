# ArthaX — Security Audit Report

**Audit Date:** 2026-12-18  
**Scope:** Supabase PostgreSQL (Production & Staging live catalogs), SQL Migrations, Next.js API Security, Cryptography, OAuth, Supply Chain (`npm audit`), and Secret Hygiene.

---

## 1. Live Database Catalog Audit (Staging vs Production)

### Pre-Remediation State (Directly Queried via `supabase db query` & `supabase db advisors`)

| Finding | Staging (`vpqsjvnfiilxxqpnfbqb`) | Production (`fvpfzbuoizzjwgekuhot`) |
|---|---|---|
| Recorded Migrations | 67 (`20261111000000`–`20261217000004`) | 67 (`20261111000000`–`20261217000004`) |
| Permissive `{public}` policies (`qual=true` / `with_check=true`) | **19** (`accounts`, `budgets`, `expenses`, `income`, `user_settings`) | **0** |
| Permissive `{anon}` policies (`qual=true` / `with_check=true`) | **0** | **8** (`Allow anon dev ...` on `bullion_holdings` & `bullion_transactions`) |
| `anon`-executable `SECURITY DEFINER` balance RPCs | **2** (`increment_account_balance`, `decrement_account_balance` — `proconfig=null`, no `auth.uid()`) | **0** |
| Atomic RPCs with `search_path=public` (missing `pg_temp`) | **4** (`fn_record_expense_atomic`, `fn_delete_expense_atomic`, `fn_record_income_atomic`, `fn_delete_income_atomic`) | **0** |
| `handle_new_user()` executable by `authenticated` | **Yes** | **No** |
| `auth_rls_initplan` performance warnings | **108** | **4** (`fno_executions`) |
| `multiple_permissive_policies` warnings | **27** | **0** |
| Duplicate indexes | **1** (`idx_automation_jobs_created` on `automation_jobs`) | **0** |
| `auth_leaked_password_protection` | Warn (Supabase Auth HIBP setting) | Warn (Supabase Auth HIBP setting) |

### Post-Remediation State on Staging (Verified Live After Applying `20261218000001`)

- Permissive `{public}` / `{anon}` / `true` policies: **0**
- `anon`-executable `SECURITY DEFINER` functions: **0**
- Mutable `search_path` functions: **0**
- `auth_rls_initplan` warnings: **0**
- `multiple_permissive_policies` warnings: **0**
- Duplicate index warnings: **0**
- `authenticated`-callable `SECURITY DEFINER` functions: **17** (all verified to enforce `v_caller_role = 'service_role'` OR `auth.uid()::text = p_user_id` and `SET search_path = public, pg_temp`)
- Live 2-user + `anon` + RPC isolation test (`npx tsx --env-file=.env.local scripts/verifyStagingIsolation.ts`): **PASS** (`0` cross-user or `anon` rows across 10 tables; `anon` RPCs and cross-user `fn_record_expense_atomic` rejected).

### Production Remediation Status (Verified Live)

- `Deploy Supabase Migrations` run `50227831205` applied `supabase/migrations/20261218000001_reconcile_staging_prod_security_and_rls.sql` to Production (`fvpfzbuoizzjwgekuhot`), recording `68` migrations in `supabase_migrations.schema_migrations`.
- Re-queried live Production `pg_policies` and `supabase db advisors`:
  - Permissive `{public}` / `{anon}` / `true` policies: **0** (all 8 `Allow anon dev ...` bullion policies eliminated)
  - `auth_rls_initplan` warnings: **0** (4 `fno_executions` policies fixed)
  - Total advisors: **18** (`17` caller-bound `authenticated_security_definer_function_executable` + `1` Pro-plan `auth_leaked_password_protection`), matching Staging parity cleanly.

---

## 2. Application & Supply-Chain Security Verification

- **Next.js Config & Headers (`next.config.ts`):** `poweredByHeader: false`, `productionBrowserSourceMaps: false`, strict CSP on static `.html`/`.svg`/`.webmanifest`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`.
- **Auth & Delegation:** `getAuthenticatedUser()` enforces Bearer-over-cookie precedence (`tests/authPrecedence.test.ts`). Python service enforces HMAC-signed `X-Service-Delegation-Token` + `X-Internal-Service-Key` and disables `development_bypass` in production (`auth_enabled: true` verified live on `/api/py/health`).
- **Rate Limiting & CSRF:** Sensitive financial write routes enforce `verifyMutationCsrfOrigin`, `validateMutationContentType`, and fail-closed Redis/in-memory rate limiting (`failClosed: true`).
- **Dependency Audit (`npm audit --omit=dev`):** **0 vulnerabilities** (`found 0 vulnerabilities`, exit code `0`).
- **Encryption at Rest:** AES-256-GCM versioned envelopes (`enc:v1:...` for credentials; `ARTHAXBK` v2 AEAD envelopes for DB backups).
- **Platform Auth Setting (`auth_leaked_password_protection`):** Remains disabled at Supabase Auth level (Supabase Pro-plan feature; not enabled automatically per cost/authorization rules).
