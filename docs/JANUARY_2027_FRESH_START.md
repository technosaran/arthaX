# ArthaX — January 1, 2027 Fresh-Start Execution Strategy

**Updated:** 2026-12-19  
**Automated Proof:** `tests/jan2027RolloverAndReconciliation.test.ts` (live PGlite 72-migration execution)  
**Detailed Notes:** [docs/audit/JANUARY_2027_READINESS.md](./audit/JANUARY_2027_READINESS.md)

---

## 1. Core Principle: Non-Destructive Rollover

**January 1, 2027 fresh start NEVER wipes, truncates, or mutates historical 2026 records.**
All 2026 `expenses`, `income`, `transfers`, `accounts`, `stock_transactions`, `mutual_fund_transactions`, `fno_executions`, `transaction_revisions`, and `financial_audit_logs` remain intact to preserve:
- Multi-year FIFO investment cost-basis lots & STCG/LTCG (`365` / `730` day holding periods).
- Historical net-worth comparisons and YoY trends.
- Audit lineage and immutable revisions.

---

## 2. Boundary Behavior (`2026-12-31` -> `2027-01-01` -> `2027-04-01`)

1. **Account Opening Balances & Wealth Conservation:**
   - Opening balances on `2027-01-01` derive cleanly from `accounts.balance` + `net_worth_snapshots` (keyed by unique `(user_id, snapshot_date)` with `ON CONFLICT DO UPDATE` idempotency so repeated runs never duplicate snapshot rows).
   - Verified in `tests/jan2027RolloverAndReconciliation.test.ts`: `Opening Net Worth (2026-12-31) + Jan 2027 Genuine Income - Jan 2027 Genuine Expense === 2027-01 Closing Net Worth`, while `25,000` internal self-transfer leaves net worth and genuine cashflow untouched.
2. **Monthly Reporting & Budget Partitions:**
   - Transactions query strictly within `getMonthBounds("2027-01")` (`>= 2027-01-01` and `< 2027-02-01`) so Dec 2026 entries are never double-counted in January 2027 totals.
   - Dec 2026 budgets (`month_year = "2026-12"`) do NOT silently apply to January 2027; users explicitly invoke rollover via `BudgetsSection` (`POST /api/v1/budgets` `{ items }` + `prepareBudgetRollover`), which skips any category already budgeted in `2027-01`.
3. **Indian Assessment Year Transition (`2027-04-01` IST):**
   - Already supported via `calculation_engine/config/tax_policy.json` (`AY 2027-2028` active `FY 2026-2027`; Finance Act 2026 F&O STT effective `2026-04-01`), with automatic `AY 2028-2029` rollover on `2027-04-01` IST (`UTC+05:30`).

---

## 3. Environment Isolation & Operational Pre-Flight

- Staging (`vpqsjvnfiilxxqpnfbqb`) and Production (`fvpfzbuoizzjwgekuhot`) use separate Supabase project IDs, separate Vercel/Render secrets, separate Redis stores, and matched `77/77` migration history.
- Before January 1, 2027: confirm recent `Nightly Supabase Database Backup` green run (unattended `production-backup` environment), confirm `/api/health` and `/api/py/health` green smoke check, and run `npx tsx scripts/verifyFreshStartReadiness.ts --target staging` to audit table coverage.

---

## 4. Clean-Slate Fresh-Start Operator Runbook (If Authorized Before Launch)

If the owner explicitly authorizes wiping pre-launch test accounts/data from Production (`fvpfzbuoizzjwgekuhot`) prior to `2027-01-01`:

1. **Verified Encrypted Backup First:** Run `.github/workflows/supabase_backup.yml` and verify the downloaded `.sql.gz.enc` artifact restores cleanly via `scripts/verifyBackupRestore.sh`.
2. **Staging Wipe Drill First:** Exercise `npx tsx scripts/verifyFreshStartReadiness.ts --target staging --execute-staging-wipe --user-id <staging_test_uid> --full-account-erasure` against Staging (`vpqsjvnfiilxxqpnfbqb`), confirming `0` remaining rows across all `54` `VERIFICATION_TABLES`, `accounts` reset to `Cash in Hand = 0.00`, `transaction_revisions` purged via `fn_purge_user_revisions_for_account_deletion`, and `financial-vault` storage emptied via `purgeUserVaultBucket`.
3. **Authorized Production Execution & Fresh-User Verification:** Only with explicit owner authorization, execute the same verified sequence for each pre-launch test user, delete test auth accounts if desired, verify `0` live financial rows via `verifyFreshStartReadiness.ts --target production`, and sign up a fresh user to verify clean onboarding.

---

## 5. User-Initiated Workspace Wipe: Exact Scope (`POST /api/v1/workspace/wipe` + `fn_wipe_user_data`)

- **What it removes:**
  1. All rows belonging to `user_id` across all `54` user-owned tables (`expenses`, `income`, `transfers`, `budgets`, `canonical_transactions`, `bank_statements`, `statement_attachment_jobs`, `statement_password_hints`, `stock_*`, `mutual_fund_*`, `bond_*`, `bullion_*`, `crypto_*`, `fno_*`, `investment_statements`, `family_*`, `gmail_integrations`, `zerodha_integrations`, `binance_integrations`, `automation_jobs`, `user_classification_rules`, `net_worth_snapshots`, `idempotency_keys`, `job_outbox`, `oauth_state_nonces`, `recurring_*`, `calculation_audit_logs`, `financial_audit_logs`, `reconciliation_issues`, `investment_journal_entries`, `financial_life_events`, `financial_document_vault`, `real_estate_properties`, `insurance_policies`, `retirement_accounts`, `loans`, `fixed_deposits`, `vehicles`, `in_app_notifications`, `notification_preferences`, `ai_copilot_*`).
  2. All custom/bank `accounts` (preserving/recreating the default `Cash in Hand` account with `balance = 0.00`).
  3. All private documents under `financial-vault/<userId>/...` in Supabase Storage (`purgeUserVaultBucket`), distributed Redis caches, personal MCP tokens (`verifyAndPurgeUserCaches`), and best-effort Google OAuth token revocation.
  4. `user_settings` Telegram linkage fields (`telegram_chat_id`, `telegram_username`, `telegram_link_token`, `telegram_linked_at`) and JSONB overrides (`tax_rule_overrides`, `tax_regime_assumptions`, `retirement_assumptions`).
- **What it preserves:**
  1. The user's `auth.users` authentication identity and base `user_settings` profile row (`id`, `name`, `theme`).
  2. Immutable append-only `transaction_revisions` audit history (enforced by `fn_block_transaction_revision_mutation`; purged only on full account deletion `DELETE /api/v1/user/account` via `service_role`-only `fn_purge_user_revisions_for_account_deletion`).
  3. All other tenants' records and system-level `cron_execution_locks`.
