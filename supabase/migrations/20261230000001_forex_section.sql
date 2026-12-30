-- Migration: 20261230000001_forex_section.sql
-- Purpose:
-- 1. Add user-scoped forex_positions and forex_trades tables with strict RLS and FK indexes.
-- 2. Register forex_positions and forex_trades in fn_wipe_user_data.

BEGIN;

CREATE TABLE IF NOT EXISTS public.forex_positions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL,
  pair text NOT NULL,
  base_currency text NOT NULL,
  quote_currency text NOT NULL,
  direction text NOT NULL CHECK (direction IN ('LONG', 'SHORT')),
  market_type text NOT NULL DEFAULT 'SPOT' CHECK (market_type IN ('SPOT', 'CURRENCY_FUTURES', 'CURRENCY_OPTIONS', 'FORWARD')),
  units numeric NOT NULL CHECK (units > 0),
  entry_rate numeric NOT NULL CHECK (entry_rate > 0),
  current_rate numeric,
  margin_used numeric NOT NULL DEFAULT 0 CHECK (margin_used >= 0),
  margin_currency text NOT NULL DEFAULT 'INR',
  broker text,
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'CLOSED')),
  exit_rate numeric,
  exit_date date,
  realized_pnl numeric,
  realized_pnl_currency text,
  opened_at date NOT NULL,
  notes text,
  created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
  updated_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_forex_positions_user_status
  ON public.forex_positions (user_id, status, opened_at DESC);

ALTER TABLE public.forex_positions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own forex positions" ON public.forex_positions;
CREATE POLICY "Users can view own forex positions"
  ON public.forex_positions
  FOR SELECT
  TO authenticated
  USING ((select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can insert own forex positions" ON public.forex_positions;
CREATE POLICY "Users can insert own forex positions"
  ON public.forex_positions
  FOR INSERT
  TO authenticated
  WITH CHECK ((select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can update own forex positions" ON public.forex_positions;
CREATE POLICY "Users can update own forex positions"
  ON public.forex_positions
  FOR UPDATE
  TO authenticated
  USING ((select auth.uid())::text = user_id)
  WITH CHECK ((select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can delete own forex positions" ON public.forex_positions;
CREATE POLICY "Users can delete own forex positions"
  ON public.forex_positions
  FOR DELETE
  TO authenticated
  USING ((select auth.uid())::text = user_id);

REVOKE ALL ON TABLE public.forex_positions FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.forex_positions TO authenticated;
GRANT ALL ON TABLE public.forex_positions TO service_role;

CREATE TABLE IF NOT EXISTS public.forex_trades (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL,
  position_id uuid REFERENCES public.forex_positions(id) ON DELETE SET NULL,
  pair text NOT NULL,
  side text NOT NULL CHECK (side IN ('BUY', 'SELL')),
  action text NOT NULL DEFAULT 'ENTRY' CHECK (action IN ('ENTRY', 'ADD', 'PARTIAL_EXIT', 'EXIT', 'CONVERSION')),
  units numeric NOT NULL CHECK (units > 0),
  rate numeric NOT NULL CHECK (rate > 0),
  fees numeric NOT NULL DEFAULT 0 CHECK (fees >= 0),
  fee_currency text NOT NULL DEFAULT 'INR',
  pnl numeric NOT NULL DEFAULT 0,
  pnl_currency text NOT NULL DEFAULT 'INR',
  trade_date date NOT NULL,
  broker text,
  notes text,
  created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_forex_trades_position_id
  ON public.forex_trades (position_id);

CREATE INDEX IF NOT EXISTS idx_forex_trades_user_date
  ON public.forex_trades (user_id, trade_date DESC);

ALTER TABLE public.forex_trades ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own forex trades" ON public.forex_trades;
CREATE POLICY "Users can view own forex trades"
  ON public.forex_trades
  FOR SELECT
  TO authenticated
  USING ((select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can insert own forex trades" ON public.forex_trades;
CREATE POLICY "Users can insert own forex trades"
  ON public.forex_trades
  FOR INSERT
  TO authenticated
  WITH CHECK ((select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can update own forex trades" ON public.forex_trades;
CREATE POLICY "Users can update own forex trades"
  ON public.forex_trades
  FOR UPDATE
  TO authenticated
  USING ((select auth.uid())::text = user_id)
  WITH CHECK ((select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can delete own forex trades" ON public.forex_trades;
CREATE POLICY "Users can delete own forex trades"
  ON public.forex_trades
  FOR DELETE
  TO authenticated
  USING ((select auth.uid())::text = user_id);

REVOKE ALL ON TABLE public.forex_trades FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.forex_trades TO authenticated;
GRANT ALL ON TABLE public.forex_trades TO service_role;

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
    'forex_trades',
    'forex_positions',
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
      UPDATE public.accounts SET balance = 0.00, updated_at = timezone('utc'::text, now()) WHERE id = v_cash_id AND user_id = p_user_id;
    ELSE
      INSERT INTO public.accounts (user_id, name, type, balance, last_four)
      VALUES (p_user_id, 'Cash in Hand', 'Liquid Cash', 0.00, 'CASH')
      RETURNING id INTO v_cash_id;
    END IF;
  END IF;

  IF to_regclass('public.user_settings') IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'user_settings' AND column_name = 'telegram_chat_id') THEN
      UPDATE public.user_settings
      SET telegram_chat_id = NULL,
          telegram_username = NULL,
          telegram_link_token = NULL,
          telegram_linked_at = NULL,
          telegram_link_token_hash = NULL,
          telegram_link_token_expires_at = NULL,
          updated_at = timezone('utc'::text, now())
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
