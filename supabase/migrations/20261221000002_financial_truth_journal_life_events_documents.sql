-- Migration: 20261221000002_financial_truth_journal_life_events_documents.sql
-- Purpose: Introduce:
--   1. investment_journal_entries (Investment Decision Journal - Sec 6.5)
--   2. financial_life_events (Financial Life Events Manager - Sec 6.6)
--   3. financial_document_vault (Private Financial Document Vault & Estate/Nominee metadata - Sec 6.13 / 14)
--   4. Optional private Supabase Storage bucket 'financial-vault' with strict user-folder isolation
--   5. Extend fn_wipe_user_data(p_user_id) to purge all newly created tables

BEGIN;

-- 1. Investment Decision Journal
CREATE TABLE IF NOT EXISTS public.investment_journal_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL DEFAULT auth.uid()::text,
  asset_class text NOT NULL CHECK (
    asset_class IN ('STOCK', 'MUTUAL_FUND', 'BOND', 'BULLION', 'CRYPTO', 'FNO', 'REAL_ESTATE', 'OTHER')
  ),
  symbol_or_scheme text NOT NULL,
  thesis text NOT NULL,
  purchase_reason text NOT NULL DEFAULT '',
  expected_annual_return_pct numeric(6, 2) NOT NULL DEFAULT 12.00 CHECK (expected_annual_return_pct >= -100 AND expected_annual_return_pct <= 500),
  target_horizon_months integer NOT NULL DEFAULT 36 CHECK (target_horizon_months >= 1 AND target_horizon_months <= 600),
  risk_assumptions text NOT NULL DEFAULT '',
  exit_conditions text NOT NULL DEFAULT '',
  entry_price numeric(15, 2) NOT NULL DEFAULT 0 CHECK (entry_price >= 0),
  invested_amount numeric(15, 2) NOT NULL DEFAULT 0 CHECK (invested_amount >= 0),
  review_date date NULL,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'REVIEW_DUE', 'CLOSED')),
  outcome_notes text NULL,
  created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
  updated_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_investment_journal_user_status
  ON public.investment_journal_entries (user_id, status, review_date);

ALTER TABLE public.investment_journal_entries ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.investment_journal_entries FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.investment_journal_entries TO authenticated, service_role;

DROP POLICY IF EXISTS "Users manage own investment journal entries" ON public.investment_journal_entries;
CREATE POLICY "Users manage own investment journal entries"
  ON public.investment_journal_entries
  FOR ALL
  TO authenticated
  USING ((select auth.uid())::text = user_id)
  WITH CHECK ((select auth.uid())::text = user_id);

-- 2. Financial Life Events Manager
CREATE TABLE IF NOT EXISTS public.financial_life_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL DEFAULT auth.uid()::text,
  event_type text NOT NULL CHECK (
    event_type IN ('EDUCATION', 'MARRIAGE', 'HOME_PURCHASE', 'VEHICLE_PURCHASE', 'FAMILY_EXPENSE', 'EMERGENCY_RESERVE', 'RETIREMENT', 'MILESTONE', 'OTHER')
  ),
  title text NOT NULL,
  target_date date NOT NULL,
  estimated_cost numeric(15, 2) NOT NULL CHECK (estimated_cost >= 0),
  down_payment numeric(15, 2) NOT NULL DEFAULT 0 CHECK (down_payment >= 0),
  funding_source text NOT NULL DEFAULT 'SAVINGS_AND_LOAN',
  linked_goal_id uuid NULL,
  linked_loan_account_id uuid NULL,
  priority text NOT NULL DEFAULT 'MEDIUM' CHECK (priority IN ('HIGH', 'MEDIUM', 'LOW')),
  status text NOT NULL DEFAULT 'PLANNED' CHECK (status IN ('PLANNED', 'IN_PROGRESS', 'FUNDED', 'COMPLETED')),
  notes text NULL,
  created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
  updated_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_financial_life_events_user_date
  ON public.financial_life_events (user_id, target_date);

ALTER TABLE public.financial_life_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.financial_life_events FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.financial_life_events TO authenticated, service_role;

DROP POLICY IF EXISTS "Users manage own financial life events" ON public.financial_life_events;
CREATE POLICY "Users manage own financial life events"
  ON public.financial_life_events
  FOR ALL
  TO authenticated
  USING ((select auth.uid())::text = user_id)
  WITH CHECK ((select auth.uid())::text = user_id);

-- 3. Financial Document Vault & Estate / Nominee Metadata
CREATE TABLE IF NOT EXISTS public.financial_document_vault (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL DEFAULT auth.uid()::text,
  document_type text NOT NULL CHECK (
    document_type IN (
      'BANK_STATEMENT',
      'INVESTMENT_STATEMENT',
      'INSURANCE_POLICY',
      'TAX_DOCUMENT',
      'LOAN_DOCUMENT',
      'PROPERTY_DOCUMENT',
      'RECEIPT',
      'ESTATE_NOMINEE'
    )
  ),
  title text NOT NULL,
  issuer_or_counterparty text NOT NULL DEFAULT '',
  document_date date NULL,
  expiry_date date NULL,
  nominee_or_beneficiary text NULL,
  storage_path text NULL,
  file_name text NULL,
  mime_type text NULL,
  file_size_bytes bigint NULL CHECK (file_size_bytes IS NULL OR file_size_bytes >= 0),
  sha256_hash text NULL,
  retention_until date NULL,
  notes text NULL,
  created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
  updated_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_financial_document_vault_user_type
  ON public.financial_document_vault (user_id, document_type, created_at DESC);

ALTER TABLE public.financial_document_vault ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.financial_document_vault FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.financial_document_vault TO authenticated, service_role;

DROP POLICY IF EXISTS "Users manage own financial document vault" ON public.financial_document_vault;
CREATE POLICY "Users manage own financial document vault"
  ON public.financial_document_vault
  FOR ALL
  TO authenticated
  USING ((select auth.uid())::text = user_id)
  WITH CHECK ((select auth.uid())::text = user_id);

-- 4. Provision private Supabase Storage bucket 'financial-vault' if storage schema is present (never public)
DO $$
BEGIN
  IF to_regclass('storage.buckets') IS NOT NULL THEN
    EXECUTE $b$
      INSERT INTO storage.buckets (id, name, public)
      VALUES ('financial-vault', 'financial-vault', false)
      ON CONFLICT (id) DO UPDATE SET public = false
    $b$;
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'storage' AND table_name = 'buckets' AND column_name = 'file_size_limit'
    ) THEN
      EXECUTE $b2$
        UPDATE storage.buckets
        SET file_size_limit = 10485760,
            allowed_mime_types = ARRAY['application/pdf', 'image/png', 'image/jpeg', 'text/csv', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet']
        WHERE id = 'financial-vault'
      $b2$;
    END IF;
  END IF;

  IF to_regclass('storage.objects') IS NOT NULL
     AND EXISTS (
       SELECT 1
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'storage' AND p.proname = 'foldername'
     ) THEN
    BEGIN
      EXECUTE 'DROP POLICY IF EXISTS "Users read own financial vault objects" ON storage.objects';
      EXECUTE 'CREATE POLICY "Users read own financial vault objects" ON storage.objects FOR SELECT TO authenticated USING (bucket_id = ''financial-vault'' AND (storage.foldername(name))[1] = (select auth.uid())::text)';

      EXECUTE 'DROP POLICY IF EXISTS "Users upload own financial vault objects" ON storage.objects';
      EXECUTE 'CREATE POLICY "Users upload own financial vault objects" ON storage.objects FOR INSERT TO authenticated WITH CHECK (bucket_id = ''financial-vault'' AND (storage.foldername(name))[1] = (select auth.uid())::text)';

      EXECUTE 'DROP POLICY IF EXISTS "Users update own financial vault objects" ON storage.objects';
      EXECUTE 'CREATE POLICY "Users update own financial vault objects" ON storage.objects FOR UPDATE TO authenticated USING (bucket_id = ''financial-vault'' AND (storage.foldername(name))[1] = (select auth.uid())::text) WITH CHECK (bucket_id = ''financial-vault'' AND (storage.foldername(name))[1] = (select auth.uid())::text)';

      EXECUTE 'DROP POLICY IF EXISTS "Users delete own financial vault objects" ON storage.objects';
      EXECUTE 'CREATE POLICY "Users delete own financial vault objects" ON storage.objects FOR DELETE TO authenticated USING (bucket_id = ''financial-vault'' AND (storage.foldername(name))[1] = (select auth.uid())::text)';
    EXCEPTION
      WHEN insufficient_privilege THEN
        RAISE NOTICE 'Skipping storage.objects financial-vault policies (insufficient_privilege on hosted storage.objects).';
    END;
  END IF;
END $$;

-- 5. Keep fn_wipe_user_data synchronized so master wipe & account deletion purge these tables atomically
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
      SET tax_rule_overrides = '{}'::jsonb, updated_at = timezone('utc'::text, now())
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
