# ArthaX — Database Schema, Atomic RPCs & Row Level Security

**Updated:** 2026-12-27  
**Migrations Directory:** `supabase/migrations/` (`79` versioned SQL migrations, `20261111000000`–`20261227000002`)  
**Schema Snapshot:** `supabase_schema.sql`  
**Replay & Isolation Tests:** `tests/migrationReplay202612.test.ts`, `tests/securityRemediationDb.test.ts`, `tests/sqlFunctionSecurity.test.ts`, `tests/postgresMigrationsAndDbBehavior.test.ts`, `tests/jan2027RolloverAndReconciliation.test.ts`

---

## 1. Migration Integrity & Parity

- All `79` migrations apply sequentially from scratch in a clean PostgreSQL (`PGlite` and ephemeral `postgres:17-alpine`) instance with zero SQL errors.
- Historical migrations are strictly append-only (never rewritten or deleted). Reconciliation and 2026-12-27 hardening fixes (`20261227000001_durable_workspace_wipe_and_retention.sql`, `20261227000002_gmail_auto_sync_opt_in.sql`) were applied via forward migrations.
- Both Staging (`vpqsjvnfiilxxqpnfbqb`) and Production (`fvpfzbuoizzjwgekuhot`) are synced to `supabase/migrations/` through `.github/workflows/supabase_migrations.yml`: PGlite replay -> `deploy-staging` (with `verifyStagingIsolation.ts` gate) -> GitHub `production` environment-approved `deploy`.
- Runtime env guards (`src/utils/envIsolation.ts` and `calculation_engine/api/env_isolation.py`) block `development`, `test`, and `staging` processes from connecting to `fvpfzbuoizzjwgekuhot`.

---

## 2. Core Table Relationships & Constraints

- **Core Cash & Ledger:** `accounts` -> `income`, `expenses`, `transfers` (`from_account_id`, `to_account_id`), `ledger_entries` / `canonical_transactions` (`transfer_counterpart_id`, `dedup_hash`), `transaction_revisions` (append-only revision history), `financial_audit_logs`.
- **Budgeting, Goals & Family:** `budgets` (unique `(user_id, category, month_year)` preventing duplicate category ceilings per month), `family_goals`, `family_members`, `family_responsibilities`, `family_emergency_vault`.
- **Investments & F&O:** `stock_holdings`, `stock_transactions`, `mutual_fund_holdings`, `mutual_fund_transactions`, `bond_holdings`, `bond_transactions`, `bullion_holdings`, `bullion_transactions`, `crypto_holdings`, `crypto_trades`, `fno_positions`, `fno_executions`.
- **Ingestion, Integration & Reliability:** `bank_statements`, `investment_statements`, `statement_password_hints` (NULL-safe uniqueness), `user_settings`, `user_classification_rules`, `recurring_rules`, `net_worth_snapshots` (`UNIQUE (user_id, snapshot_date)`, written explicitly via `POST /api/v1/analytics`), `idempotency_keys`, `oauth_nonces`, `job_outbox`, `automation_jobs`, `workspace_wipe_operations` (staged wipe durability & reconciliation audit log), `gmail_integrations` (`auto_sync_enabled` opt-in column defaulting to `false`), `zerodha_integrations`, `binance_integrations`, `telegram_integrations`, `mcp_tokens`.

---

## 3. Row Level Security (RLS) & `SECURITY DEFINER` Governance

- **100% RLS Coverage:** Every table in schema `public` has `ENABLE ROW LEVEL SECURITY` (`relrowsecurity = true`) verified dynamically by `tests/migrationReplay202612.test.ts` and `scripts/backupVerify.sql`.
- **Zero Permissive Policies:** Zero policies grant access to `anon` or `public` or use `USING (true)` / `WITH CHECK (true)`. All tenant-owned policies scope strictly via `(select auth.uid())::text = user_id` (or `id::text` on `user_settings`), eliminating `auth_rls_initplan` per-row re-evaluation overhead.
- **Hardened `SECURITY DEFINER` RPCs:**
  - All `17` `authenticated`-callable `SECURITY DEFINER` RPCs (`fn_record_expense_atomic`, `fn_delete_expense_atomic`, `fn_update_expense_atomic`, `fn_record_income_atomic`, `fn_delete_income_atomic`, `fn_update_income_atomic`, `fn_record_transfer_atomic`, `fn_delete_transfer_atomic`, `fn_ingest_bank_statement_atomic`, `fn_ingest_investment_statement_atomic`, `fn_square_off_fno_position_atomic`, `fn_wipe_user_data`, etc.) pin `SET search_path = public, pg_temp`, revoke execute from `PUBLIC`/`anon`, and enforce `v_caller_role = 'service_role'` OR `auth.uid()::text = p_user_id`.
  - Internal trigger/housekeeping functions (`handle_new_user`, `fn_claim_idempotency_key`, `fn_complete_idempotency_key`, `fn_release_api_idempotency`, `fn_consume_oauth_nonce`, `fn_guard_mf_provenance`, `fn_sync_canonical_transaction_to_ledger`) restrict `EXECUTE` away from `authenticated`.
- **Multi-Tenant Verification:** Verified locally in PGlite (`tests/securityRemediationDb.test.ts`, `tests/jan2027RolloverAndReconciliation.test.ts`), in Playwright E2E (`User A vs User B`), and live against Staging (`scripts/verifyStagingIsolation.ts` & `scripts/verifyAll17SecurityDefinerRpcs.ts`).
