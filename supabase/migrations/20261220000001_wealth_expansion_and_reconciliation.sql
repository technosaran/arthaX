-- ============================================================================
-- Migration: 20261220000001_wealth_expansion_and_reconciliation.sql
-- Description:
--   1. Adds dedicated wealth management expansion tables:
--      - public.real_estate_properties (property valuation, rental, loans)
--      - public.insurance_policies (life/health cover, premiums, renewals, nominees)
--      - public.retirement_accounts (EPF/PPF/NPS balances & contributions)
--   2. Adds centralized reconciliation queue table:
--      - public.reconciliation_issues (severity, source, affected records, resolution)
--   3. Enforces initplan-optimized authenticated-only RLS, strict grants, and indexes.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. REAL ESTATE PROPERTIES
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.real_estate_properties (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL DEFAULT auth.uid()::text,
  name text NOT NULL,
  property_type text NOT NULL DEFAULT 'RESIDENTIAL'
    CHECK (property_type IN ('RESIDENTIAL', 'COMMERCIAL', 'LAND', 'REIT_PHYSICAL', 'OTHER')),
  purchase_cost numeric(16, 2) NOT NULL DEFAULT 0 CHECK (purchase_cost >= 0),
  current_valuation numeric(16, 2) NOT NULL DEFAULT 0 CHECK (current_valuation >= 0),
  outstanding_loan numeric(16, 2) NOT NULL DEFAULT 0 CHECK (outstanding_loan >= 0),
  linked_loan_account_id uuid NULL REFERENCES public.accounts(id) ON DELETE SET NULL,
  monthly_rental_income numeric(14, 2) NOT NULL DEFAULT 0 CHECK (monthly_rental_income >= 0),
  monthly_maintenance_expense numeric(14, 2) NOT NULL DEFAULT 0 CHECK (monthly_maintenance_expense >= 0),
  annual_property_tax numeric(14, 2) NOT NULL DEFAULT 0 CHECK (annual_property_tax >= 0),
  purchase_date date NULL,
  notes text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_real_estate_properties_user_id
  ON public.real_estate_properties (user_id);
CREATE INDEX IF NOT EXISTS idx_real_estate_properties_linked_loan
  ON public.real_estate_properties (linked_loan_account_id)
  WHERE linked_loan_account_id IS NOT NULL;

ALTER TABLE public.real_estate_properties ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own real estate properties" ON public.real_estate_properties;
CREATE POLICY "Users can view own real estate properties" ON public.real_estate_properties
  FOR SELECT TO authenticated
  USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can insert own real estate properties" ON public.real_estate_properties;
CREATE POLICY "Users can insert own real estate properties" ON public.real_estate_properties
  FOR INSERT TO authenticated
  WITH CHECK ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can update own real estate properties" ON public.real_estate_properties;
CREATE POLICY "Users can update own real estate properties" ON public.real_estate_properties
  FOR UPDATE TO authenticated
  USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id)
  WITH CHECK ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can delete own real estate properties" ON public.real_estate_properties;
CREATE POLICY "Users can delete own real estate properties" ON public.real_estate_properties
  FOR DELETE TO authenticated
  USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

REVOKE ALL ON TABLE public.real_estate_properties FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.real_estate_properties TO authenticated;
GRANT ALL ON TABLE public.real_estate_properties TO service_role;

-- ----------------------------------------------------------------------------
-- 2. INSURANCE POLICIES
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.insurance_policies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL DEFAULT auth.uid()::text,
  policy_name text NOT NULL,
  provider text NOT NULL DEFAULT '',
  policy_type text NOT NULL DEFAULT 'LIFE'
    CHECK (policy_type IN ('LIFE', 'TERM', 'HEALTH', 'CRITICAL_ILLNESS', 'MOTOR', 'HOME', 'OTHER')),
  policy_number_masked text NULL,
  coverage_amount numeric(16, 2) NOT NULL DEFAULT 0 CHECK (coverage_amount >= 0),
  premium_amount numeric(14, 2) NOT NULL DEFAULT 0 CHECK (premium_amount >= 0),
  premium_frequency text NOT NULL DEFAULT 'ANNUAL'
    CHECK (premium_frequency IN ('MONTHLY', 'QUARTERLY', 'HALF_YEARLY', 'ANNUAL', 'SINGLE')),
  renewal_date date NULL,
  nominee_name text NULL,
  document_url text NULL,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_insurance_policies_user_id
  ON public.insurance_policies (user_id);
CREATE INDEX IF NOT EXISTS idx_insurance_policies_user_renewal
  ON public.insurance_policies (user_id, renewal_date)
  WHERE is_active = true;

ALTER TABLE public.insurance_policies ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own insurance policies" ON public.insurance_policies;
CREATE POLICY "Users can view own insurance policies" ON public.insurance_policies
  FOR SELECT TO authenticated
  USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can insert own insurance policies" ON public.insurance_policies;
CREATE POLICY "Users can insert own insurance policies" ON public.insurance_policies
  FOR INSERT TO authenticated
  WITH CHECK ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can update own insurance policies" ON public.insurance_policies;
CREATE POLICY "Users can update own insurance policies" ON public.insurance_policies
  FOR UPDATE TO authenticated
  USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id)
  WITH CHECK ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can delete own insurance policies" ON public.insurance_policies;
CREATE POLICY "Users can delete own insurance policies" ON public.insurance_policies
  FOR DELETE TO authenticated
  USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

REVOKE ALL ON TABLE public.insurance_policies FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.insurance_policies TO authenticated;
GRANT ALL ON TABLE public.insurance_policies TO service_role;

-- ----------------------------------------------------------------------------
-- 3. RETIREMENT ACCOUNTS (EPF / PPF / NPS / VPF / OTHER)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.retirement_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL DEFAULT auth.uid()::text,
  account_name text NOT NULL,
  scheme_type text NOT NULL DEFAULT 'EPF'
    CHECK (scheme_type IN ('EPF', 'PPF', 'NPS', 'VPF', 'SUPERANNUATION', 'OTHER')),
  current_balance numeric(16, 2) NOT NULL DEFAULT 0 CHECK (current_balance >= 0),
  monthly_contribution numeric(14, 2) NOT NULL DEFAULT 0 CHECK (monthly_contribution >= 0),
  expected_return_pct numeric(5, 2) NOT NULL DEFAULT 8.25 CHECK (expected_return_pct >= 0 AND expected_return_pct <= 30),
  maturity_date date NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_retirement_accounts_user_id
  ON public.retirement_accounts (user_id);

ALTER TABLE public.retirement_accounts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own retirement accounts" ON public.retirement_accounts;
CREATE POLICY "Users can view own retirement accounts" ON public.retirement_accounts
  FOR SELECT TO authenticated
  USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can insert own retirement accounts" ON public.retirement_accounts;
CREATE POLICY "Users can insert own retirement accounts" ON public.retirement_accounts
  FOR INSERT TO authenticated
  WITH CHECK ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can update own retirement accounts" ON public.retirement_accounts;
CREATE POLICY "Users can update own retirement accounts" ON public.retirement_accounts
  FOR UPDATE TO authenticated
  USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id)
  WITH CHECK ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can delete own retirement accounts" ON public.retirement_accounts;
CREATE POLICY "Users can delete own retirement accounts" ON public.retirement_accounts
  FOR DELETE TO authenticated
  USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

REVOKE ALL ON TABLE public.retirement_accounts FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.retirement_accounts TO authenticated;
GRANT ALL ON TABLE public.retirement_accounts TO service_role;

-- ----------------------------------------------------------------------------
-- 4. CENTRALIZED RECONCILIATION ISSUES CENTRE
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.reconciliation_issues (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL DEFAULT auth.uid()::text,
  issue_fingerprint text NOT NULL,
  issue_type text NOT NULL
    CHECK (issue_type IN (
      'DUPLICATE_TRANSACTION',
      'MISSING_TRANSACTION',
      'BALANCE_MISMATCH',
      'UNMATCHED_TRANSFER',
      'QUANTITY_DISCREPANCY',
      'COST_BASIS_INCOMPLETE',
      'MISSING_MARKET_PRICE',
      'IMPORT_FAILURE',
      'STALE_DATA'
    )),
  severity text NOT NULL DEFAULT 'MEDIUM'
    CHECK (severity IN ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL')),
  source_module text NOT NULL,
  title text NOT NULL,
  description text NOT NULL,
  affected_records jsonb NOT NULL DEFAULT '[]'::jsonb,
  suggested_resolution text NOT NULL,
  status text NOT NULL DEFAULT 'OPEN'
    CHECK (status IN ('OPEN', 'APPROVED', 'RESOLVED', 'DISMISSED')),
  resolution_note text NULL,
  resolved_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, issue_fingerprint)
);

CREATE INDEX IF NOT EXISTS idx_reconciliation_issues_user_status
  ON public.reconciliation_issues (user_id, status, severity);

ALTER TABLE public.reconciliation_issues ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own reconciliation issues" ON public.reconciliation_issues;
CREATE POLICY "Users can view own reconciliation issues" ON public.reconciliation_issues
  FOR SELECT TO authenticated
  USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can insert own reconciliation issues" ON public.reconciliation_issues;
CREATE POLICY "Users can insert own reconciliation issues" ON public.reconciliation_issues
  FOR INSERT TO authenticated
  WITH CHECK ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can update own reconciliation issues" ON public.reconciliation_issues;
CREATE POLICY "Users can update own reconciliation issues" ON public.reconciliation_issues
  FOR UPDATE TO authenticated
  USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id)
  WITH CHECK ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can delete own reconciliation issues" ON public.reconciliation_issues;
CREATE POLICY "Users can delete own reconciliation issues" ON public.reconciliation_issues
  FOR DELETE TO authenticated
  USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

REVOKE ALL ON TABLE public.reconciliation_issues FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.reconciliation_issues TO authenticated;
GRANT ALL ON TABLE public.reconciliation_issues TO service_role;

COMMIT;
