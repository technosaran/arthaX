-- ============================================================================
-- Migration: 20261130000012_reconcile_schema_and_cleanup_overloads.sql
-- Description:
--   1. Reconciles missing production tables (net_worth_snapshots,
--      user_classification_rules) additively with RLS, ownership policies, and indexes.
--   2. Drops obsolete unused fn_record_expense_atomic (7-arg) and
--      fn_record_income_atomic (6-arg) overloads that referenced legacy columns.
--   3. Tightens remaining SECURITY DEFINER search_path & anon EXECUTE revocations.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. ADDITIVE SCHEMA RECONCILIATION: net_worth_snapshots & user_classification_rules
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.net_worth_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL DEFAULT coalesce(auth.uid()::text, 'default_user'),
  snapshot_date date NOT NULL,
  total_assets numeric(15, 2) NOT NULL DEFAULT 0.00,
  total_liabilities numeric(15, 2) NOT NULL DEFAULT 0.00,
  net_worth numeric(15, 2) NOT NULL DEFAULT 0.00,
  currency text NOT NULL DEFAULT 'INR',
  breakdown jsonb DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
  updated_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
  CONSTRAINT uq_net_worth_snapshots_user_date UNIQUE (user_id, snapshot_date)
);

CREATE INDEX IF NOT EXISTS idx_net_worth_snapshots_user_date
  ON public.net_worth_snapshots(user_id, snapshot_date DESC);

ALTER TABLE public.net_worth_snapshots ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own net worth snapshots" ON public.net_worth_snapshots;
CREATE POLICY "Users can view own net worth snapshots" ON public.net_worth_snapshots
  FOR SELECT TO authenticated USING (auth.uid()::text = user_id);

DROP POLICY IF EXISTS "Users can insert own net worth snapshots" ON public.net_worth_snapshots;
CREATE POLICY "Users can insert own net worth snapshots" ON public.net_worth_snapshots
  FOR INSERT TO authenticated WITH CHECK (auth.uid()::text = user_id);

DROP POLICY IF EXISTS "Users can update own net worth snapshots" ON public.net_worth_snapshots;
CREATE POLICY "Users can update own net worth snapshots" ON public.net_worth_snapshots
  FOR UPDATE TO authenticated USING (auth.uid()::text = user_id) WITH CHECK (auth.uid()::text = user_id);

DROP POLICY IF EXISTS "Users can delete own net worth snapshots" ON public.net_worth_snapshots;
CREATE POLICY "Users can delete own net worth snapshots" ON public.net_worth_snapshots
  FOR DELETE TO authenticated USING (auth.uid()::text = user_id);

CREATE TABLE IF NOT EXISTS public.user_classification_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL DEFAULT coalesce(auth.uid()::text, 'default_user'),
  match_field text NOT NULL CHECK (match_field IN ('NARATION_CONTAINS', 'COUNTERPARTY', 'UPI_VPA', 'REGEX')),
  match_pattern text NOT NULL,
  assigned_category text NOT NULL,
  assigned_type text NOT NULL CHECK (assigned_type IN ('EXPENSE', 'INCOME', 'TRANSFER', 'INVESTMENT', 'REFUND')),
  created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
  updated_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
  CONSTRAINT uq_classification_pattern UNIQUE (user_id, match_field, match_pattern)
);

CREATE INDEX IF NOT EXISTS idx_user_classification_rules_user_field
  ON public.user_classification_rules(user_id, match_field);

ALTER TABLE public.user_classification_rules ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own classification rules" ON public.user_classification_rules;
CREATE POLICY "Users can view own classification rules" ON public.user_classification_rules
  FOR SELECT TO authenticated USING (auth.uid()::text = user_id);

DROP POLICY IF EXISTS "Users can insert own classification rules" ON public.user_classification_rules;
CREATE POLICY "Users can insert own classification rules" ON public.user_classification_rules
  FOR INSERT TO authenticated WITH CHECK (auth.uid()::text = user_id);

DROP POLICY IF EXISTS "Users can update own classification rules" ON public.user_classification_rules;
CREATE POLICY "Users can update own classification rules" ON public.user_classification_rules
  FOR UPDATE TO authenticated USING (auth.uid()::text = user_id) WITH CHECK (auth.uid()::text = user_id);

DROP POLICY IF EXISTS "Users can delete own classification rules" ON public.user_classification_rules;
CREATE POLICY "Users can delete own classification rules" ON public.user_classification_rules
  FOR DELETE TO authenticated USING (auth.uid()::text = user_id);

-- ----------------------------------------------------------------------------
-- 2. DROP OBSOLETE UNUSED RPC OVERLOADS
-- ----------------------------------------------------------------------------
-- Current callers exclusively invoke 8-arg fn_record_expense_atomic and 9-arg fn_record_income_atomic.
-- These older 7-arg / 6-arg signatures referenced removed columns (description, merchant, source, income_date).
DROP FUNCTION IF EXISTS public.fn_record_expense_atomic(text, uuid, numeric, text, date, text, text);
DROP FUNCTION IF EXISTS public.fn_record_income_atomic(text, uuid, numeric, text, date, text);

-- ----------------------------------------------------------------------------
-- 3. HARDEN REMAINING SECURITY DEFINER SEARCH_PATH & PRIVILEGES
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regprocedure('public.fn_guard_mf_provenance()') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION public.fn_guard_mf_provenance() FROM PUBLIC, anon;
  END IF;

  IF to_regprocedure('public.decrement_account_balance(uuid, text, numeric)') IS NOT NULL THEN
    ALTER FUNCTION public.decrement_account_balance(uuid, text, numeric)
      SET search_path = public, pg_temp;
  END IF;

  IF to_regprocedure('public.increment_account_balance(uuid, text, numeric)') IS NOT NULL THEN
    ALTER FUNCTION public.increment_account_balance(uuid, text, numeric)
      SET search_path = public, pg_temp;
  END IF;
END $$;

COMMIT;
