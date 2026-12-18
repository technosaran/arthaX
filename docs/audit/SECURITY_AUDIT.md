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
- **Encryption at Rest & Key-Lineage Audit (`src/utils/crypto.ts`, `scripts/verifyEncryptionKeyLineage.ts`):**
  - Uses AES-256-GCM versioned envelopes (`enc:v1:...` for credentials with HKDF domain separation across `binance-credentials`, `gmail-tokens`, `statement-passwords`, and `broker-credentials`; `ARTHAXBK` v2 AEAD envelopes for DB backups).
  - Read-only live Production lineage audit (`npx tsx --env-file=.env.local scripts/verifyEncryptionKeyLineage.ts`): **12 / 12** encrypted credential fields across `binance_integrations.api_secret` (1), `gmail_integrations.access_token_encrypted` (1), `gmail_integrations.refresh_token_encrypted` (1), `statement_password_hints.encrypted_secret` (3), `zerodha_integrations.api_secret` (3), and `zerodha_integrations.access_token` (3) classify as `enc_v1_primary` (`totalNeedsRotation: 0`, `totalUnreadable: 0`, `legacyKeySafeToRetire: true`), with safe zero-plaintext `reEncryptToPrimaryMasterKey()` rotation and regression coverage in `tests/securityRemediation.test.ts`.
- **Platform Auth Setting (`auth_leaked_password_protection`):** Remains disabled at Supabase Auth level (Supabase Pro-plan feature; not enabled automatically per cost/authorization rules).

---

## 3. Function-by-Function Review of All 17 `authenticated`-Callable `SECURITY DEFINER` RPCs

Live `pg_proc` introspection across both **Production** (`fvpfzbuoizzjwgekuhot`) and **Staging** (`vpqsjvnfiilxxqpnfbqb`) verified that all 17 functions share identical authorization logic (the sole catalog diff across all 17 is `?` vs `₹` in default text strings on `fn_record_fno_execution_atomic` and `fn_square_off_fno_position_atomic`), enforce `SET search_path TO 'public', 'pg_temp'`, deny `anon` (`anon_exec = false`), reject empty/`default_user` inputs, and validate `v_caller_role = 'service_role'` or `auth.uid()::text = p_user_id` before scoping every table read/write by `user_id = p_user_id`:

| # | Function (`public.*`) | Fixed `search_path` | `anon` Exec | Caller Check & Ownership Guard |
|---|---|---|---|---|
| 1 | `fn_approve_quarantined_investment_statement` | `public, pg_temp` | `false` | `fn_get_caller_role()` / `auth.uid() = p_user_id`; statement lookup & update filtered `id = p_statement_id AND user_id = p_user_id` |
| 2 | `fn_delete_account_atomic` | `public, pg_temp` | `false` | `fn_get_caller_role()` / `auth.uid() = p_user_id`; locks/updates/deletes `accounts` & `transfers` filtered by `user_id = p_user_id` |
| 3 | `fn_delete_bank_statement_atomic` | `public, pg_temp` | `false` | `fn_get_caller_role()` / `auth.uid() = p_user_id`; filters `bank_statements`, `canonical_transactions`, and cascades via atomic delete RPCs with `p_user_id` |
| 4 | `fn_delete_expense_atomic` | `public, pg_temp` | `false` | `fn_get_caller_role()` / `auth.uid() = p_user_id`; `expenses` and `accounts` locked & updated `AND user_id = p_user_id` |
| 5 | `fn_delete_income_atomic` | `public, pg_temp` | `false` | `fn_get_caller_role()` / `auth.uid() = p_user_id`; `income` and `accounts` locked & updated `AND user_id = p_user_id` |
| 6 | `fn_delete_transfer_atomic` | `public, pg_temp` | `false` | `fn_get_caller_role()` / `auth.uid() = p_user_id`; ordered lock on `from_account_id`/`to_account_id` + `transfers` delete all scoped `AND user_id = p_user_id` |
| 7 | `fn_execute_recurring_rule_atomic` | `public, pg_temp` | `false` | `fn_get_caller_role()` / `auth.uid() = p_user_id`; `recurring_rules` and both `accounts` locked & updated `AND user_id = p_user_id` |
| 8 | `fn_ingest_bank_statement_atomic` | `public, pg_temp` | `false` | `fn_get_caller_role()` / `auth.uid() = p_user_id`; `bank_statements` and `accounts` lookups/writes scoped `user_id = p_user_id` |
| 9 | `fn_reconcile_internal_transfers` | `public, pg_temp` | `false` | Bars `anon` + verifies `auth.uid() = p_user_id`; self-join & updates/deletes scoped `d.user_id = p_user_id` / `user_id = p_user_id` |
| 10 | `fn_record_expense_atomic` | `public, pg_temp` | `false` | `fn_get_caller_role()` / `auth.uid() = p_user_id`; `accounts` lookup & balance deduction scoped `AND user_id = p_user_id` |
| 11 | `fn_record_fno_execution_atomic` | `public, pg_temp` | `false` | `fn_get_caller_role()` / `auth.uid() = p_user_id`; `fno_executions` and `fno_positions` scoped `user_id = p_user_id` |
| 12 | `fn_record_income_atomic` | `public, pg_temp` | `false` | `fn_get_caller_role()` / `auth.uid() = p_user_id`; `accounts` lookup & balance credit scoped `AND user_id = p_user_id` |
| 13 | `fn_record_transfer_atomic` | `public, pg_temp` | `false` | `fn_get_caller_role()` / `auth.uid() = p_user_id`; deadlock-ordered `accounts` lock & updates scoped `AND user_id = p_user_id` |
| 14 | `fn_square_off_fno_position_atomic` | `public, pg_temp` | `false` | `fn_get_caller_role()` / `auth.uid() = p_user_id`; `fno_positions` lookup & `OPEN` close scoped `AND user_id = p_user_id` |
| 15 | `fn_update_expense_atomic` | `public, pg_temp` | `false` | `fn_get_caller_role()` / `auth.uid() = p_user_id`; old/new `accounts` ordered lock + `expenses` update scoped `AND user_id = p_user_id` |
| 16 | `fn_update_income_atomic` | `public, pg_temp` | `false` | `fn_get_caller_role()` / `auth.uid() = p_user_id`; old/new `accounts` ordered lock + `income` update scoped `AND user_id = p_user_id` |
| 17 | `fn_wipe_user_data` | `public, pg_temp` | `false` | `fn_get_caller_role()` / `auth.uid() = p_user_id`; deletes and account/settings resets scoped `WHERE user_id = p_user_id` / `WHERE id = p_user_id` |

Note: Supporting helper `public.fn_get_caller_role()` sets `SET search_path TO 'public', 'pg_temp'` and resolves caller role strictly from `request.jwt.claim.role` -> `auth.role()` -> `current_setting('role', true)`.

### Functional Execution Matrix (`scripts/verifyAll17SecurityDefinerRpcs.ts` Live on Staging `vpqsjvnfiilxxqpnfbqb`)

Executed live functional authorization & positive execution verification against **all 17** `SECURITY DEFINER` RPCs on Staging (`72/72` migrations including `20261218000004` and `20261218000005`), plus live Production (`fvpfzbuoizzjwgekuhot`) `pg_proc` introspection (`17/17` `SET search_path = public, pg_temp`, `anon_exec = false`, `pub_exec = false`, `checks_auth_uid = true`, `filters_user_id = true`):
- **Anonymous (`anon`) Execution:** **17 / 17** rejected strictly with SQLSTATE `42501` (`permission denied for function ...`).
- **Cross-Tenant Spoofing Against Real Seeded User B Records:** Authenticated User A passed real existing User B account/expense/income/transfer/statement/recurring/F&O/investment IDs -> **17 / 17** rejected strictly with authorization errors (`42501` / `P0001` `Access denied` / `Unauthorized` / `Forbidden`, never `not found`), and User B account balances remained `100%` unchanged.
- **Sentinel & Whitespace `p_user_id` (`"default_user"` & `"   "`):** **17 / 17** rejected strictly with validation/auth errors (`22023` / `42501`).
- **Positive Self-Scoped Execution & Live 6-Way Concurrency Race:** **16 / 16** operational RPCs executed cleanly on User A's own seeded fixtures (`fn_wipe_user_data` excluded cleanly from persistent Staging test-user teardown), uncaught `fno_trades_action_check` missing `'ADD'` bug fixed via `20261218000005`, and 6 concurrent `Promise.all` updates on the same `expense_id` succeeded with `0` errors and contiguous immutable `transaction_revisions` (`1:ORIGINAL_RECORDED` through `7:USER_ADJUSTMENT` and `8:DELETION_REVERSAL`). Staging `supabase db advisors --type all --level warn` remains cleanly at `18` (`0` new RLS/security/performance warnings).
