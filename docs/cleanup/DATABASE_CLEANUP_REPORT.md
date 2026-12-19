# ArthaX — Database & Supabase Cleanup Report

**Phase:** 8 (Database & Supabase Cleanup)  
**Branch:** `chore/repository-cleanup`  
**Date:** 2026-12-19

---

## 1. Migration History & Object Audit (`supabase/migrations/`)

- **Total Migration Files:** `72` (`20261111000000` through `20261218000005`), all preserved intact.
- **Tables Created:** `44` distinct `public.*` tables across the migration timeline.
- **RPC Functions & Triggers:** `43` distinct `CREATE [OR REPLACE] FUNCTION public.*` definitions across the migration timeline, with legacy `auto_confirm_user`, `increment_account_balance`, `decrement_account_balance`, and `fn_apply_investment_statement_payload` already dropped by `20261206140000`, `20261216164545`, and `20261218000001`.

---

## 2. Duplicate Index & Policy Reconciliation Verification

Static analysis of all 72 migration files flagged historical duplicate index definitions (`idx_expenses_user_date`, `idx_income_user_date`, `idx_stock_transactions_user`, `idx_mf_transactions_user`, `idx_fno_trades_position`, `idx_automation_jobs_created`, etc.). Tracing subsequent `DROP INDEX IF EXISTS` statements confirmed:
- `20261207120000_scalability_indexes_locks_and_pruning.sql` dropped `idx_expenses_user_date`, `idx_income_user_date`, `idx_stock_transactions_user`, `idx_mf_transactions_user`, `idx_fno_trades_position`.
- `20261215000000_performance_rls_initplan_and_indexes.sql` dropped `18` redundant single-column indexes superseded by composite `(user_id, ...)` indexes.
- `20261218000001_reconcile_staging_prod_security_and_rls.sql` dropped `idx_automation_jobs_created` and reconciled duplicate RLS policies and `auth_rls_initplan` warnings across Staging and Production.
- All remaining repeated `CREATE INDEX IF NOT EXISTS` names (`idx_fno_positions_user_status`, `idx_fno_trades_user_date`, `idx_mf_transactions_holding`, `idx_stock_transactions_holding`, `idx_net_worth_snapshots_user_date`, `uq_bond_tx_user_dedup`, `idx_automation_jobs_user_type_created`) share identical names and idempotently resolve to a single index in PostgreSQL.
- `docs/audit/DATABASE_INDEX_REVIEW.md` (audited `2026-12-18` against live Production `pg_stat_user_indexes`) classified all `43` non-unique zero-scan indexes (`1.41 MB` total, including `7` FK-backing indexes) and recommended **0** `DROP INDEX` migrations.

---

## 3. Root `supabase_schema.sql` Classification

- **Status:** **Retain (`Category E / D`)**.
- **Evidence:** `supabase_schema.sql` (`1,456` lines) is a legacy consolidated schema snapshot explicitly documented in `docs/SERVICES.md` and directly read by automated tests (`tests/cryptoSchema.test.ts`, `tests/securityAuditSuite.test.ts`).

---

## 4. Application-Side DB Error Handling Consolidation

- Consolidated `7` duplicated Supabase PostgREST/Postgres missing-column & missing-relation error checks (`42703`, `PGRST204`, `42P01`, `PGRST205`) across API routes, backend helpers, and `FamilySection.tsx` into `src/utils/supabaseErrors.ts` (`isMissingColumnError`, `isMissingRelationError`, `isMissingRelationOrColumnError`).

---

## 5. Summary

- **Historical migrations modified or deleted:** `0`
- **Destructive SQL executed:** `0`
- **New forward-only migrations required:** `0`
