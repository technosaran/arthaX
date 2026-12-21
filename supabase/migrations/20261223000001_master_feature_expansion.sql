-- ============================================================================
-- Migration: 20261223000001_master_feature_expansion.sql
-- Description:
--   1. Adds dedicated wealth modules without duplicating existing tables:
--      - public.loans (structured amortisation, EMI, rate, tenure, linked account)
--      - public.fixed_deposits (principal, rate, compounding, maturity, premature rules)
--      - public.vehicles (asset tracking, depreciation, linked loan/insurance)
--      - public.in_app_notifications (idempotent dedup_key per user)
--      - public.notification_preferences (durable Postgres alert settings)
--      - public.ai_copilot_threads & public.ai_copilot_messages (persistent AI sessions)
--   2. Extends existing tables additively:
--      - public.accounts (credit card APR/fees/waiver + nominee fields)
--      - public.financial_document_vault (tags, FY, version history, parent ref, entity links, dedup index)
--      - public.family_goals (priority, monthly_sip, non-double-counted linked_account_ids)
--      - Nominee metadata columns on wealth & investment holdings tables
--      - public.user_settings (persisted tax_regime_assumptions & retirement_assumptions)
--   3. Enforces strict initplan-optimized authenticated-only RLS, grants, indexes,
--      and keeps fn_wipe_user_data synchronized.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. LOANS
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.loans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL DEFAULT auth.uid()::text,
  name text NOT NULL,
  loan_type text NOT NULL DEFAULT 'PERSONAL'
    CHECK (loan_type IN ('HOME', 'VEHICLE', 'PERSONAL', 'EDUCATION', 'BUSINESS', 'OTHER')),
  lender text NOT NULL DEFAULT '',
  original_principal numeric(16, 2) NOT NULL CHECK (original_principal >= 0),
  outstanding_principal numeric(16, 2) NOT NULL CHECK (outstanding_principal >= 0),
  annual_interest_rate numeric(6, 3) NOT NULL CHECK (annual_interest_rate >= 0 AND annual_interest_rate <= 100),
  rate_type text NOT NULL DEFAULT 'FLOATING' CHECK (rate_type IN ('FIXED', 'FLOATING')),
  tenure_months integer NOT NULL DEFAULT 12 CHECK (tenure_months > 0),
  remaining_months integer NULL CHECK (remaining_months IS NULL OR remaining_months >= 0),
  emi_amount numeric(14, 2) NOT NULL DEFAULT 0 CHECK (emi_amount >= 0),
  payment_frequency text NOT NULL DEFAULT 'MONTHLY'
    CHECK (payment_frequency IN ('MONTHLY', 'QUARTERLY', 'CUSTOM')),
  emi_due_day integer NULL CHECK (emi_due_day IS NULL OR (emi_due_day BETWEEN 1 AND 31)),
  start_date date NULL,
  maturity_date date NULL,
  status text NOT NULL DEFAULT 'ACTIVE'
    CHECK (status IN ('ACTIVE', 'CLOSED', 'PREPAID', 'MORATORIUM')),
  linked_account_id uuid NULL REFERENCES public.accounts(id) ON DELETE SET NULL,
  notes text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_loans_user_id ON public.loans (user_id);
CREATE INDEX IF NOT EXISTS idx_loans_linked_account_id
  ON public.loans (linked_account_id) WHERE linked_account_id IS NOT NULL;

ALTER TABLE public.loans ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own loans" ON public.loans;
CREATE POLICY "Users can view own loans" ON public.loans
  FOR SELECT TO authenticated
  USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can insert own loans" ON public.loans;
CREATE POLICY "Users can insert own loans" ON public.loans
  FOR INSERT TO authenticated
  WITH CHECK ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can update own loans" ON public.loans;
CREATE POLICY "Users can update own loans" ON public.loans
  FOR UPDATE TO authenticated
  USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id)
  WITH CHECK ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can delete own loans" ON public.loans;
CREATE POLICY "Users can delete own loans" ON public.loans
  FOR DELETE TO authenticated
  USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

REVOKE ALL ON TABLE public.loans FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.loans TO authenticated;
GRANT ALL ON TABLE public.loans TO service_role;

-- ----------------------------------------------------------------------------
-- 2. FIXED DEPOSITS
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.fixed_deposits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL DEFAULT auth.uid()::text,
  bank_name text NOT NULL,
  deposit_name text NOT NULL DEFAULT '',
  principal_amount numeric(16, 2) NOT NULL CHECK (principal_amount >= 0),
  interest_rate_pct numeric(6, 3) NOT NULL CHECK (interest_rate_pct >= 0 AND interest_rate_pct <= 50),
  compounding_frequency text NOT NULL DEFAULT 'QUARTERLY'
    CHECK (compounding_frequency IN ('MONTHLY', 'QUARTERLY', 'HALF_YEARLY', 'ANNUAL')),
  payout_method text NOT NULL DEFAULT 'CUMULATIVE'
    CHECK (payout_method IN ('CUMULATIVE', 'MONTHLY_PAYOUT', 'QUARTERLY_PAYOUT', 'ANNUAL_PAYOUT')),
  start_date date NOT NULL,
  maturity_date date NOT NULL,
  maturity_amount numeric(16, 2) NULL CHECK (maturity_amount IS NULL OR maturity_amount >= 0),
  premature_penalty_pct numeric(5, 2) NOT NULL DEFAULT 1.00
    CHECK (premature_penalty_pct >= 0 AND premature_penalty_pct <= 10),
  tds_deducted numeric(14, 2) NOT NULL DEFAULT 0 CHECK (tds_deducted >= 0),
  auto_renew boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'ACTIVE'
    CHECK (status IN ('ACTIVE', 'MATURED', 'PREMATURELY_CLOSED')),
  linked_account_id uuid NULL REFERENCES public.accounts(id) ON DELETE SET NULL,
  nominee_name text NULL,
  nominee_relation text NULL,
  notes text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_fixed_deposits_user_id ON public.fixed_deposits (user_id);
CREATE INDEX IF NOT EXISTS idx_fixed_deposits_maturity
  ON public.fixed_deposits (user_id, maturity_date);
CREATE INDEX IF NOT EXISTS idx_fixed_deposits_linked_account
  ON public.fixed_deposits (linked_account_id) WHERE linked_account_id IS NOT NULL;

ALTER TABLE public.fixed_deposits ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own fixed deposits" ON public.fixed_deposits;
CREATE POLICY "Users can view own fixed deposits" ON public.fixed_deposits
  FOR SELECT TO authenticated
  USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can insert own fixed deposits" ON public.fixed_deposits;
CREATE POLICY "Users can insert own fixed deposits" ON public.fixed_deposits
  FOR INSERT TO authenticated
  WITH CHECK ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can update own fixed deposits" ON public.fixed_deposits;
CREATE POLICY "Users can update own fixed deposits" ON public.fixed_deposits
  FOR UPDATE TO authenticated
  USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id)
  WITH CHECK ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can delete own fixed deposits" ON public.fixed_deposits;
CREATE POLICY "Users can delete own fixed deposits" ON public.fixed_deposits
  FOR DELETE TO authenticated
  USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

REVOKE ALL ON TABLE public.fixed_deposits FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.fixed_deposits TO authenticated;
GRANT ALL ON TABLE public.fixed_deposits TO service_role;

-- ----------------------------------------------------------------------------
-- 3. VEHICLES
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.vehicles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL DEFAULT auth.uid()::text,
  name text NOT NULL,
  vehicle_type text NOT NULL DEFAULT 'CAR'
    CHECK (vehicle_type IN ('CAR', 'TWO_WHEELER', 'EV', 'OTHER')),
  registration_masked text NULL,
  purchase_cost numeric(16, 2) NOT NULL CHECK (purchase_cost >= 0),
  current_estimated_value numeric(16, 2) NOT NULL CHECK (current_estimated_value >= 0),
  annual_depreciation_pct numeric(5, 2) NOT NULL DEFAULT 15.00
    CHECK (annual_depreciation_pct >= 0 AND annual_depreciation_pct <= 100),
  purchase_date date NULL,
  linked_loan_id uuid NULL REFERENCES public.loans(id) ON DELETE SET NULL,
  linked_insurance_id uuid NULL REFERENCES public.insurance_policies(id) ON DELETE SET NULL,
  notes text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_vehicles_user_id ON public.vehicles (user_id);
CREATE INDEX IF NOT EXISTS idx_vehicles_linked_loan ON public.vehicles (linked_loan_id) WHERE linked_loan_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_vehicles_linked_insurance ON public.vehicles (linked_insurance_id) WHERE linked_insurance_id IS NOT NULL;

ALTER TABLE public.vehicles ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own vehicles" ON public.vehicles;
CREATE POLICY "Users can view own vehicles" ON public.vehicles
  FOR SELECT TO authenticated
  USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can insert own vehicles" ON public.vehicles;
CREATE POLICY "Users can insert own vehicles" ON public.vehicles
  FOR INSERT TO authenticated
  WITH CHECK ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can update own vehicles" ON public.vehicles;
CREATE POLICY "Users can update own vehicles" ON public.vehicles
  FOR UPDATE TO authenticated
  USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id)
  WITH CHECK ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can delete own vehicles" ON public.vehicles;
CREATE POLICY "Users can delete own vehicles" ON public.vehicles
  FOR DELETE TO authenticated
  USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

REVOKE ALL ON TABLE public.vehicles FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.vehicles TO authenticated;
GRANT ALL ON TABLE public.vehicles TO service_role;

-- ----------------------------------------------------------------------------
-- 4. IN-APP NOTIFICATIONS & NOTIFICATION PREFERENCES
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.in_app_notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL DEFAULT auth.uid()::text,
  category text NOT NULL
    CHECK (category IN (
      'CC_DUE', 'CC_UTILIZATION', 'EMI_DUE', 'MISSED_PAYMENT',
      'INSURANCE_RENEWAL', 'FD_MATURITY', 'BOND_COUPON', 'SIP_UPCOMING',
      'DOCUMENT_EXPIRY', 'TAX_DEADLINE', 'BUDGET_ALERT', 'ANOMALY', 'SYSTEM'
    )),
  severity text NOT NULL DEFAULT 'INFO' CHECK (severity IN ('INFO', 'WARNING', 'CRITICAL')),
  title text NOT NULL,
  message text NOT NULL,
  dedup_key text NOT NULL,
  action_tab text NULL,
  source_entity_type text NULL,
  source_entity_id text NULL,
  is_read boolean NOT NULL DEFAULT false,
  is_dismissed boolean NOT NULL DEFAULT false,
  read_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_in_app_notifications_user_dedup UNIQUE (user_id, dedup_key)
);

CREATE INDEX IF NOT EXISTS idx_in_app_notifications_user_unread
  ON public.in_app_notifications (user_id, is_read, is_dismissed, created_at DESC);

ALTER TABLE public.in_app_notifications ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own notifications" ON public.in_app_notifications;
CREATE POLICY "Users can view own notifications" ON public.in_app_notifications
  FOR SELECT TO authenticated
  USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can insert own notifications" ON public.in_app_notifications;
CREATE POLICY "Users can insert own notifications" ON public.in_app_notifications
  FOR INSERT TO authenticated
  WITH CHECK ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can update own notifications" ON public.in_app_notifications;
CREATE POLICY "Users can update own notifications" ON public.in_app_notifications
  FOR UPDATE TO authenticated
  USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id)
  WITH CHECK ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can delete own notifications" ON public.in_app_notifications;
CREATE POLICY "Users can delete own notifications" ON public.in_app_notifications
  FOR DELETE TO authenticated
  USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

REVOKE ALL ON TABLE public.in_app_notifications FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.in_app_notifications TO authenticated;
GRANT ALL ON TABLE public.in_app_notifications TO service_role;

CREATE TABLE IF NOT EXISTS public.notification_preferences (
  user_id text PRIMARY KEY DEFAULT auth.uid()::text,
  email_enabled boolean NOT NULL DEFAULT false,
  in_app_enabled boolean NOT NULL DEFAULT true,
  cc_due_days_before integer NOT NULL DEFAULT 5 CHECK (cc_due_days_before BETWEEN 0 AND 30),
  cc_utilization_threshold_pct numeric(5, 2) NOT NULL DEFAULT 30.00
    CHECK (cc_utilization_threshold_pct BETWEEN 1 AND 100),
  emi_due_days_before integer NOT NULL DEFAULT 5 CHECK (emi_due_days_before BETWEEN 0 AND 30),
  insurance_renewal_days_before integer NOT NULL DEFAULT 30 CHECK (insurance_renewal_days_before BETWEEN 0 AND 90),
  fd_maturity_days_before integer NOT NULL DEFAULT 30 CHECK (fd_maturity_days_before BETWEEN 0 AND 90),
  document_expiry_days_before integer NOT NULL DEFAULT 30 CHECK (document_expiry_days_before BETWEEN 0 AND 90),
  missed_payment_alerts boolean NOT NULL DEFAULT true,
  weekly_digest boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.notification_preferences ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own notification preferences" ON public.notification_preferences;
CREATE POLICY "Users can view own notification preferences" ON public.notification_preferences
  FOR SELECT TO authenticated
  USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can insert own notification preferences" ON public.notification_preferences;
CREATE POLICY "Users can insert own notification preferences" ON public.notification_preferences
  FOR INSERT TO authenticated
  WITH CHECK ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can update own notification preferences" ON public.notification_preferences;
CREATE POLICY "Users can update own notification preferences" ON public.notification_preferences
  FOR UPDATE TO authenticated
  USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id)
  WITH CHECK ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can delete own notification preferences" ON public.notification_preferences;
CREATE POLICY "Users can delete own notification preferences" ON public.notification_preferences
  FOR DELETE TO authenticated
  USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

REVOKE ALL ON TABLE public.notification_preferences FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.notification_preferences TO authenticated;
GRANT ALL ON TABLE public.notification_preferences TO service_role;

-- ----------------------------------------------------------------------------
-- 5. AI COPILOT CONVERSATION HISTORY
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.ai_copilot_threads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL DEFAULT auth.uid()::text,
  title text NOT NULL DEFAULT 'Wealth Copilot Session',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ai_copilot_threads_user_updated
  ON public.ai_copilot_threads (user_id, updated_at DESC);

ALTER TABLE public.ai_copilot_threads ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own ai threads" ON public.ai_copilot_threads;
CREATE POLICY "Users can view own ai threads" ON public.ai_copilot_threads
  FOR SELECT TO authenticated
  USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can insert own ai threads" ON public.ai_copilot_threads;
CREATE POLICY "Users can insert own ai threads" ON public.ai_copilot_threads
  FOR INSERT TO authenticated
  WITH CHECK ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can update own ai threads" ON public.ai_copilot_threads;
CREATE POLICY "Users can update own ai threads" ON public.ai_copilot_threads
  FOR UPDATE TO authenticated
  USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id)
  WITH CHECK ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can delete own ai threads" ON public.ai_copilot_threads;
CREATE POLICY "Users can delete own ai threads" ON public.ai_copilot_threads
  FOR DELETE TO authenticated
  USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

REVOKE ALL ON TABLE public.ai_copilot_threads FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.ai_copilot_threads TO authenticated;
GRANT ALL ON TABLE public.ai_copilot_threads TO service_role;

CREATE TABLE IF NOT EXISTS public.ai_copilot_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  thread_id uuid NOT NULL REFERENCES public.ai_copilot_threads(id) ON DELETE CASCADE,
  user_id text NOT NULL DEFAULT auth.uid()::text,
  role text NOT NULL CHECK (role IN ('user', 'assistant')),
  content text NOT NULL,
  mode text NULL,
  sources jsonb NOT NULL DEFAULT '[]'::jsonb,
  simulation jsonb NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ai_copilot_messages_thread_created
  ON public.ai_copilot_messages (thread_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_ai_copilot_messages_user_id
  ON public.ai_copilot_messages (user_id);

ALTER TABLE public.ai_copilot_messages ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own ai messages" ON public.ai_copilot_messages;
CREATE POLICY "Users can view own ai messages" ON public.ai_copilot_messages
  FOR SELECT TO authenticated
  USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can insert own ai messages" ON public.ai_copilot_messages;
CREATE POLICY "Users can insert own ai messages" ON public.ai_copilot_messages
  FOR INSERT TO authenticated
  WITH CHECK (
    (select auth.uid()) IS NOT NULL
    AND (select auth.uid())::text = user_id
    AND EXISTS (
      SELECT 1 FROM public.ai_copilot_threads t
      WHERE t.id = thread_id AND t.user_id = (select auth.uid())::text
    )
  );

DROP POLICY IF EXISTS "Users can delete own ai messages" ON public.ai_copilot_messages;
CREATE POLICY "Users can delete own ai messages" ON public.ai_copilot_messages
  FOR DELETE TO authenticated
  USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

REVOKE ALL ON TABLE public.ai_copilot_messages FROM PUBLIC, anon;
GRANT SELECT, INSERT, DELETE ON TABLE public.ai_copilot_messages TO authenticated;
GRANT ALL ON TABLE public.ai_copilot_messages TO service_role;

-- ----------------------------------------------------------------------------
-- 6. ADDITIVE EXTENSIONS TO EXISTING TABLES
-- ----------------------------------------------------------------------------
ALTER TABLE public.accounts
  ADD COLUMN IF NOT EXISTS apr_pct numeric(6, 2) NULL CHECK (apr_pct IS NULL OR (apr_pct >= 0 AND apr_pct <= 100)),
  ADD COLUMN IF NOT EXISTS min_due_pct numeric(5, 2) NULL CHECK (min_due_pct IS NULL OR (min_due_pct >= 0 AND min_due_pct <= 100)),
  ADD COLUMN IF NOT EXISTS min_due_floor numeric(10, 2) NULL CHECK (min_due_floor IS NULL OR min_due_floor >= 0),
  ADD COLUMN IF NOT EXISTS annual_fee numeric(10, 2) NULL CHECK (annual_fee IS NULL OR annual_fee >= 0),
  ADD COLUMN IF NOT EXISTS late_fee numeric(10, 2) NULL CHECK (late_fee IS NULL OR late_fee >= 0),
  ADD COLUMN IF NOT EXISTS fee_waiver_spend numeric(14, 2) NULL CHECK (fee_waiver_spend IS NULL OR fee_waiver_spend >= 0),
  ADD COLUMN IF NOT EXISTS reward_point_value_inr numeric(8, 4) NULL CHECK (reward_point_value_inr IS NULL OR reward_point_value_inr >= 0),
  ADD COLUMN IF NOT EXISTS utilization_alert_pct numeric(5, 2) NULL DEFAULT 30.00 CHECK (utilization_alert_pct IS NULL OR (utilization_alert_pct >= 1 AND utilization_alert_pct <= 100)),
  ADD COLUMN IF NOT EXISTS nominee_name text NULL,
  ADD COLUMN IF NOT EXISTS nominee_relation text NULL;

ALTER TABLE public.financial_document_vault
  ADD COLUMN IF NOT EXISTS tags text[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN IF NOT EXISTS financial_year text NULL,
  ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  ADD COLUMN IF NOT EXISTS parent_document_id uuid NULL REFERENCES public.financial_document_vault(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS linked_entity_type text NULL,
  ADD COLUMN IF NOT EXISTS linked_entity_id text NULL;

CREATE INDEX IF NOT EXISTS idx_document_vault_user_hash
  ON public.financial_document_vault (user_id, sha256_hash)
  WHERE sha256_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_document_vault_parent_id
  ON public.financial_document_vault (parent_document_id)
  WHERE parent_document_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_document_vault_fy
  ON public.financial_document_vault (user_id, financial_year)
  WHERE financial_year IS NOT NULL;

ALTER TABLE public.family_goals
  ADD COLUMN IF NOT EXISTS priority text NOT NULL DEFAULT 'MEDIUM'
    CHECK (priority IN ('CRITICAL', 'HIGH', 'MEDIUM', 'LOW')),
  ADD COLUMN IF NOT EXISTS monthly_sip numeric(14, 2) NOT NULL DEFAULT 0 CHECK (monthly_sip >= 0),
  ADD COLUMN IF NOT EXISTS linked_account_ids uuid[] NOT NULL DEFAULT '{}'::uuid[];

ALTER TABLE public.insurance_policies
  ADD COLUMN IF NOT EXISTS nominee_relation text NULL,
  ADD COLUMN IF NOT EXISTS nominee_share_pct numeric(5, 2) NULL CHECK (nominee_share_pct IS NULL OR (nominee_share_pct > 0 AND nominee_share_pct <= 100));

ALTER TABLE public.retirement_accounts
  ADD COLUMN IF NOT EXISTS nominee_name text NULL,
  ADD COLUMN IF NOT EXISTS nominee_relation text NULL,
  ADD COLUMN IF NOT EXISTS nominee_share_pct numeric(5, 2) NULL CHECK (nominee_share_pct IS NULL OR (nominee_share_pct > 0 AND nominee_share_pct <= 100));

ALTER TABLE public.real_estate_properties
  ADD COLUMN IF NOT EXISTS nominee_name text NULL,
  ADD COLUMN IF NOT EXISTS nominee_relation text NULL;

ALTER TABLE public.stock_holdings
  ADD COLUMN IF NOT EXISTS nominee_name text NULL,
  ADD COLUMN IF NOT EXISTS nominee_relation text NULL;

ALTER TABLE public.mutual_fund_holdings
  ADD COLUMN IF NOT EXISTS nominee_name text NULL,
  ADD COLUMN IF NOT EXISTS nominee_relation text NULL;

ALTER TABLE public.bond_holdings
  ADD COLUMN IF NOT EXISTS nominee_name text NULL,
  ADD COLUMN IF NOT EXISTS nominee_relation text NULL;

ALTER TABLE public.user_settings
  ADD COLUMN IF NOT EXISTS tax_regime_assumptions jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS retirement_assumptions jsonb NOT NULL DEFAULT '{}'::jsonb;

-- ----------------------------------------------------------------------------
-- 7. UPDATE fn_wipe_user_data TO INCLUDE ALL NEW TABLES & SETTINGS FIELDS
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_wipe_user_data(p_user_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $wipe$
DECLARE
  v_caller_role text := public.fn_get_caller_role();
  v_caller_id text := auth.uid()::text;
  v_cash_id uuid;
  v_deleted_counts jsonb := '{}'::jsonb;
  v_row_count integer := 0;
  v_deleted_accounts integer := 0;
  v_tbl text;
  v_user_tables text[] := ARRAY[
    'ai_copilot_messages',
    'ai_copilot_threads',
    'in_app_notifications',
    'notification_preferences',
    'vehicles',
    'fixed_deposits',
    'loans',
    'canonical_transactions',
    'bank_statements',
    'statement_password_hints',
    'automation_jobs',
    'user_classification_rules',
    'net_worth_snapshots',
    'idempotency_keys',
    'job_outbox',
    'oauth_state_nonces',
    'recurring_rule_executions',
    'recurring_rules',
    'calculation_audit_logs',
    'financial_audit_logs',
    'reconciliation_issues',
    'investment_journal_entries',
    'financial_life_events',
    'financial_document_vault',
    'real_estate_properties',
    'insurance_policies',
    'retirement_accounts',
    'transfers',
    'expenses',
    'income',
    'budgets',
    'family_responsibilities',
    'family_goals',
    'family_emergency_vault',
    'family_members',
    'stock_transactions',
    'stock_holdings',
    'fno_executions',
    'fno_trades',
    'fno_positions',
    'mutual_fund_transactions',
    'mutual_fund_holdings',
    'bond_transactions',
    'bond_holdings',
    'investment_statements',
    'bullion_transactions',
    'bullion_holdings',
    'crypto_trades',
    'crypto_holdings',
    'gmail_integrations',
    'zerodha_integrations',
    'binance_integrations'
  ];
BEGIN
  IF p_user_id IS NULL OR trim(p_user_id) = '' OR p_user_id = 'default_user' THEN
    RAISE EXCEPTION 'Invalid p_user_id for workspace wipe.' USING ERRCODE = '22023';
  END IF;
  IF v_caller_role <> 'service_role' AND (v_caller_id IS NULL OR v_caller_id <> p_user_id) THEN
    RAISE EXCEPTION 'fn_wipe_user_data: Unauthorized master wipe request for user %', p_user_id USING ERRCODE = '42501';
  END IF;

  IF to_regclass('public.statement_attachment_jobs') IS NOT NULL THEN
    IF to_regclass('public.bank_statements') IS NOT NULL THEN
      DELETE FROM public.statement_attachment_jobs
      WHERE user_id = p_user_id
         OR statement_id IN (SELECT id FROM public.bank_statements WHERE user_id = p_user_id);
    ELSE
      DELETE FROM public.statement_attachment_jobs WHERE user_id = p_user_id;
    END IF;
    GET DIAGNOSTICS v_row_count = ROW_COUNT;
    v_deleted_counts := v_deleted_counts || jsonb_build_object('statement_attachment_jobs', v_row_count);
  END IF;

  FOREACH v_tbl IN ARRAY v_user_tables LOOP
    IF to_regclass('public.' || v_tbl) IS NOT NULL THEN
      EXECUTE format('DELETE FROM public.%I WHERE user_id = $1', v_tbl) USING p_user_id;
      GET DIAGNOSTICS v_row_count = ROW_COUNT;
      v_deleted_counts := v_deleted_counts || jsonb_build_object(v_tbl, v_row_count);
    END IF;
  END LOOP;

  IF to_regclass('public.accounts') IS NOT NULL THEN
    DELETE FROM public.accounts
    WHERE user_id = p_user_id
      AND id <> '00000000-0000-0000-0000-000000000001'::uuid
      AND coalesce(last_four, '') <> 'CASH'
      AND lower(name) <> 'cash in hand';
    GET DIAGNOSTICS v_deleted_accounts = ROW_COUNT;
    v_deleted_counts := v_deleted_counts || jsonb_build_object('accounts', v_deleted_accounts);

    SELECT id INTO v_cash_id
    FROM public.accounts
    WHERE user_id = p_user_id
      AND (id = '00000000-0000-0000-0000-000000000001'::uuid OR last_four = 'CASH' OR lower(name) = 'cash in hand')
    ORDER BY created_at ASC LIMIT 1;

    IF v_cash_id IS NOT NULL THEN
      UPDATE public.accounts SET balance = 0.00 WHERE id = v_cash_id AND user_id = p_user_id;
    ELSE
      INSERT INTO public.accounts (user_id, name, type, balance, last_four)
      VALUES (p_user_id, 'Cash in Hand', 'Liquid Cash', 0.00, 'CASH')
      RETURNING id INTO v_cash_id;
    END IF;
  END IF;

  IF to_regclass('public.user_settings') IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'user_settings' AND column_name = 'telegram_chat_id') THEN
      UPDATE public.user_settings
      SET telegram_chat_id = NULL, telegram_username = NULL, telegram_link_token = NULL, telegram_linked_at = NULL, updated_at = timezone('utc'::text, now())
      WHERE id = p_user_id;
    END IF;
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'user_settings' AND column_name = 'tax_rule_overrides') THEN
      UPDATE public.user_settings
      SET tax_rule_overrides = '{}'::jsonb,
          tax_regime_assumptions = '{}'::jsonb,
          retirement_assumptions = '{}'::jsonb,
          updated_at = timezone('utc'::text, now())
      WHERE id = p_user_id;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'status', 'success',
    'message', 'Workspace data wiped successfully. Liquid cash reset to zero.',
    'user_id', p_user_id,
    'default_cash_account_id', v_cash_id,
    'deleted_accounts', v_deleted_accounts,
    'deleted_counts', v_deleted_counts,
    'timestamp', timezone('utc'::text, now())
  );
END;
$wipe$;

REVOKE ALL ON FUNCTION public.fn_wipe_user_data(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_wipe_user_data(text) TO authenticated, service_role;

COMMIT;
