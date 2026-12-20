-- Migration: 20261221000001_wipe_wealth_tables.sql
-- Purpose: Extend fn_wipe_user_data(p_user_id) to purge Wealth Expansion & Reconciliation
-- tables introduced in 20261220000001 (real_estate_properties, insurance_policies,
-- retirement_accounts, reconciliation_issues) so master wipe and account deletion
-- leave zero residual records in any user-owned table.

BEGIN;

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
