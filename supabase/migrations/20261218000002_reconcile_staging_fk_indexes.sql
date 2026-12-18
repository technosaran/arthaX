-- ============================================================================
-- Migration: 20261218000002_reconcile_staging_fk_indexes.sql
-- Purpose:   Reconcile 6 foreign-key covering indexes + 1 user-date query index
--            present in Production so Staging and fresh PGlite replays match
--            100% and eliminate unindexed FK notices cleanly.
-- Safe:      Idempotent IF NOT EXISTS additive indexes only; zero data changes.
-- ============================================================================

CREATE INDEX IF NOT EXISTS idx_bank_statements_account_id
  ON public.bank_statements USING btree (account_id);

CREATE INDEX IF NOT EXISTS idx_bond_transactions_statement_id
  ON public.bond_transactions USING btree (statement_id)
  WHERE (statement_id IS NOT NULL);

CREATE INDEX IF NOT EXISTS idx_bond_transactions_user_date
  ON public.bond_transactions USING btree (user_id, transaction_date DESC);

CREATE INDEX IF NOT EXISTS idx_canonical_transactions_account_id
  ON public.canonical_transactions USING btree (account_id);

CREATE INDEX IF NOT EXISTS idx_expenses_account_id
  ON public.expenses USING btree (account_id);

CREATE INDEX IF NOT EXISTS idx_income_account_id
  ON public.income USING btree (account_id);

CREATE INDEX IF NOT EXISTS idx_statement_password_hints_account_id
  ON public.statement_password_hints USING btree (account_id);
