-- Migration: 20261229000001_harden_telegram_linking_and_atomic_rpcs.sql
-- Purpose:
-- 1. Harden Telegram linking in public.user_settings & public.family_members:
--    - Store SHA-256 token hash (telegram_link_token_hash) + short expiry (telegram_link_token_expires_at).
--    - Enforce uniqueness on active telegram_chat_id and telegram_link_token_hash via partial unique indexes.
--    - Block direct PostgREST authenticated mutations of Telegram linking/chat fields via BEFORE trigger.
--    - Clear new token hash/expiry fields in fn_wipe_user_data.
-- 2. Restore missing guards in fn_record_expense_atomic, fn_delete_expense_atomic,
--    fn_record_income_atomic, and fn_delete_income_atomic (coalesce(p_tags, '{}'),
--    p_amount IS NULL checks, ERRCODE '42501', and accounts.updated_at).

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Telegram Token Hash, Expiry & Uniqueness Constraints
-- ----------------------------------------------------------------------------
ALTER TABLE public.user_settings
  ADD COLUMN IF NOT EXISTS telegram_link_token_hash text,
  ADD COLUMN IF NOT EXISTS telegram_link_token_expires_at timestamptz;

-- Normalize blank strings to NULL so partial unique indexes stay clean
UPDATE public.user_settings
SET telegram_chat_id = NULL
WHERE telegram_chat_id IS NOT NULL AND trim(telegram_chat_id) = '';

UPDATE public.user_settings
SET telegram_link_token = NULL
WHERE telegram_link_token IS NOT NULL AND trim(telegram_link_token) = '';

UPDATE public.family_members
SET telegram_chat_id = NULL
WHERE telegram_chat_id IS NOT NULL AND trim(telegram_chat_id) = '';

-- Deduplicate any hypothetical pre-existing duplicate telegram_chat_id rows before indexing
WITH ranked_us AS (
  SELECT id,
         row_number() OVER (
           PARTITION BY telegram_chat_id
           ORDER BY telegram_linked_at DESC NULLS LAST, updated_at DESC NULLS LAST, id ASC
         ) AS rn
  FROM public.user_settings
  WHERE telegram_chat_id IS NOT NULL
)
UPDATE public.user_settings us
SET telegram_chat_id = NULL,
    telegram_username = NULL,
    telegram_linked_at = NULL
FROM ranked_us
WHERE us.id = ranked_us.id
  AND ranked_us.rn > 1;

WITH ranked_fm AS (
  SELECT id,
         row_number() OVER (
           PARTITION BY telegram_chat_id
           ORDER BY created_at DESC NULLS LAST, id ASC
         ) AS rn
  FROM public.family_members
  WHERE telegram_chat_id IS NOT NULL
)
UPDATE public.family_members fm
SET telegram_chat_id = NULL,
    telegram_username = NULL
FROM ranked_fm
WHERE fm.id = ranked_fm.id
  AND ranked_fm.rn > 1;

DROP INDEX IF EXISTS public.uq_user_settings_telegram_chat_id;
CREATE UNIQUE INDEX uq_user_settings_telegram_chat_id
  ON public.user_settings (telegram_chat_id)
  WHERE telegram_chat_id IS NOT NULL;

DROP INDEX IF EXISTS public.uq_user_settings_telegram_link_token_hash;
CREATE UNIQUE INDEX uq_user_settings_telegram_link_token_hash
  ON public.user_settings (telegram_link_token_hash)
  WHERE telegram_link_token_hash IS NOT NULL;

DROP INDEX IF EXISTS public.uq_family_members_telegram_chat_id;
CREATE UNIQUE INDEX uq_family_members_telegram_chat_id
  ON public.family_members (telegram_chat_id)
  WHERE telegram_chat_id IS NOT NULL;

-- ----------------------------------------------------------------------------
-- 2. Block Direct Authenticated PostgREST Mutations to Telegram Integration Columns
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_guard_user_settings_telegram_fields()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_role text := public.fn_get_caller_role();
BEGIN
  -- Allow server/service_role and internal migration/superuser contexts; block authenticated direct writes
  IF v_caller_role = 'authenticated' THEN
    IF TG_OP = 'INSERT' THEN
      IF NEW.telegram_chat_id IS NOT NULL
         OR NEW.telegram_username IS NOT NULL
         OR NEW.telegram_linked_at IS NOT NULL
         OR NEW.telegram_link_token IS NOT NULL
         OR NEW.telegram_link_token_hash IS NOT NULL
         OR NEW.telegram_link_token_expires_at IS NOT NULL THEN
        RAISE EXCEPTION 'Direct modification of Telegram integration fields is not allowed.'
          USING ERRCODE = '42501';
      END IF;
    ELSIF TG_OP = 'UPDATE' THEN
      IF NEW.telegram_chat_id IS DISTINCT FROM OLD.telegram_chat_id
         OR NEW.telegram_username IS DISTINCT FROM OLD.telegram_username
         OR NEW.telegram_linked_at IS DISTINCT FROM OLD.telegram_linked_at
         OR NEW.telegram_link_token IS DISTINCT FROM OLD.telegram_link_token
         OR NEW.telegram_link_token_hash IS DISTINCT FROM OLD.telegram_link_token_hash
         OR NEW.telegram_link_token_expires_at IS DISTINCT FROM OLD.telegram_link_token_expires_at THEN
        RAISE EXCEPTION 'Direct modification of Telegram integration fields is not allowed.'
          USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_guard_user_settings_telegram_fields() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_guard_user_settings_telegram_fields() TO service_role;

DROP TRIGGER IF EXISTS trg_guard_user_settings_telegram_fields ON public.user_settings;
CREATE TRIGGER trg_guard_user_settings_telegram_fields
  BEFORE INSERT OR UPDATE ON public.user_settings
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_guard_user_settings_telegram_fields();

-- ----------------------------------------------------------------------------
-- 3. Update fn_wipe_user_data to Clear Telegram Token Hash & Expiry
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

-- ----------------------------------------------------------------------------
-- 4. Restore Hardened Expense / Income Atomic RPC Guards (NULL p_tags / p_amount / 42501 / updated_at)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_record_expense_atomic(
  p_user_id text,
  p_title text,
  p_amount numeric,
  p_category text,
  p_account_id uuid,
  p_expense_date date,
  p_notes text DEFAULT NULL,
  p_tags text[] DEFAULT '{}'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_expense_id uuid;
  v_old_balance numeric := 0;
  v_new_balance numeric := 0;
  v_acc_name text := NULL;
  v_acc_classification text := 'asset';
  v_caller_role text := public.fn_get_caller_role();
BEGIN
  IF p_user_id IS NULL OR trim(p_user_id) = '' OR p_user_id = 'default_user' THEN
    RAISE EXCEPTION 'Invalid user_id provided.' USING ERRCODE = '22023';
  END IF;

  IF v_caller_role <> 'service_role' AND (auth.uid() IS NULL OR auth.uid()::text <> p_user_id) THEN
    RAISE EXCEPTION 'Access denied: caller is not authorized for user %.', p_user_id USING ERRCODE = '42501';
  END IF;

  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'Expense amount must be strictly greater than zero.' USING ERRCODE = '22023';
  END IF;

  IF p_account_id IS NOT NULL THEN
    SELECT name, balance, classification INTO v_acc_name, v_old_balance, v_acc_classification
    FROM public.accounts
    WHERE id = p_account_id AND user_id = p_user_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Account % not found or unauthorized for user %.', p_account_id, p_user_id USING ERRCODE = 'P0002';
    END IF;

    IF v_acc_classification = 'liability' THEN
      v_new_balance := round((v_old_balance + p_amount)::numeric, 2);
    ELSE
      v_new_balance := round((v_old_balance - p_amount)::numeric, 2);
    END IF;

    UPDATE public.accounts
    SET balance = v_new_balance,
        updated_at = timezone('utc'::text, now())
    WHERE id = p_account_id AND user_id = p_user_id;
  END IF;

  INSERT INTO public.expenses (
    user_id, title, amount, category, account_id, expense_date, notes, tags
  )
  VALUES (
    p_user_id, trim(p_title), round(p_amount::numeric, 2), p_category, p_account_id, p_expense_date, p_notes, coalesce(p_tags, '{}')
  )
  RETURNING id INTO v_expense_id;

  INSERT INTO public.financial_audit_logs (
    user_id, entity_type, entity_id, action, delta_amount, new_state
  )
  VALUES (
    p_user_id, 'expense', v_expense_id, 'CREATE', -p_amount,
    jsonb_build_object('title', p_title, 'amount', p_amount, 'account', v_acc_name, 'new_balance', v_new_balance)
  );

  RETURN jsonb_build_object(
    'expense_id', v_expense_id,
    'account_id', p_account_id,
    'account_name', v_acc_name,
    'new_balance', v_new_balance
  );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_record_expense_atomic(text, text, numeric, text, uuid, date, text, text[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_record_expense_atomic(text, text, numeric, text, uuid, date, text, text[]) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.fn_delete_expense_atomic(
  p_expense_id uuid,
  p_user_id text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_rec record;
  v_acc record;
  v_reversed_balance numeric;
  v_caller_role text := public.fn_get_caller_role();
BEGIN
  IF p_user_id IS NULL OR trim(p_user_id) = '' OR p_user_id = 'default_user' THEN
    RAISE EXCEPTION 'Invalid user_id provided.' USING ERRCODE = '22023';
  END IF;

  IF v_caller_role <> 'service_role' AND (auth.uid() IS NULL OR auth.uid()::text <> p_user_id) THEN
    RAISE EXCEPTION 'Access denied: caller is not authorized for user %.', p_user_id USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_rec
  FROM public.expenses
  WHERE id = p_expense_id AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Expense record % not found or unauthorized.', p_expense_id USING ERRCODE = 'P0002';
  END IF;

  IF v_rec.account_id IS NOT NULL THEN
    SELECT * INTO v_acc
    FROM public.accounts
    WHERE id = v_rec.account_id AND user_id = p_user_id
    FOR UPDATE;

    IF FOUND THEN
      IF v_acc.classification = 'liability' THEN
        v_reversed_balance := round((v_acc.balance - v_rec.amount)::numeric, 2);
      ELSE
        v_reversed_balance := round((v_acc.balance + v_rec.amount)::numeric, 2);
      END IF;

      UPDATE public.accounts
      SET balance = v_reversed_balance,
          updated_at = timezone('utc'::text, now())
      WHERE id = v_rec.account_id AND user_id = p_user_id;
    END IF;
  END IF;

  DELETE FROM public.expenses WHERE id = p_expense_id AND user_id = p_user_id;

  INSERT INTO public.financial_audit_logs (user_id, entity_type, entity_id, action, delta_amount, old_state)
  VALUES (
    p_user_id, 'expense', p_expense_id, 'DELETE_AND_REVERSE', v_rec.amount,
    to_jsonb(v_rec)
  );

  RETURN jsonb_build_object(
    'success', true,
    'deleted_expense_id', p_expense_id,
    'reversed_amount', v_rec.amount,
    'account_new_balance', v_reversed_balance
  );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_delete_expense_atomic(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_delete_expense_atomic(uuid, text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.fn_record_income_atomic(
  p_user_id text,
  p_title text,
  p_amount numeric,
  p_category text,
  p_frequency text,
  p_account_id uuid,
  p_received_date date,
  p_notes text DEFAULT NULL,
  p_tags text[] DEFAULT '{}'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_income_id uuid;
  v_old_balance numeric := 0;
  v_new_balance numeric := 0;
  v_acc_name text := NULL;
  v_acc_classification text := 'asset';
  v_caller_role text := public.fn_get_caller_role();
BEGIN
  IF p_user_id IS NULL OR trim(p_user_id) = '' OR p_user_id = 'default_user' THEN
    RAISE EXCEPTION 'Invalid user_id provided.' USING ERRCODE = '22023';
  END IF;

  IF v_caller_role <> 'service_role' AND (auth.uid() IS NULL OR auth.uid()::text <> p_user_id) THEN
    RAISE EXCEPTION 'Access denied: caller is not authorized for user %.', p_user_id USING ERRCODE = '42501';
  END IF;

  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'Income amount must be strictly greater than zero.' USING ERRCODE = '22023';
  END IF;

  IF p_account_id IS NOT NULL THEN
    SELECT name, balance, classification INTO v_acc_name, v_old_balance, v_acc_classification
    FROM public.accounts
    WHERE id = p_account_id AND user_id = p_user_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Account % not found or unauthorized for user %.', p_account_id, p_user_id USING ERRCODE = 'P0002';
    END IF;

    IF v_acc_classification = 'liability' THEN
      v_new_balance := round((v_old_balance - p_amount)::numeric, 2);
    ELSE
      v_new_balance := round((v_old_balance + p_amount)::numeric, 2);
    END IF;

    UPDATE public.accounts
    SET balance = v_new_balance,
        updated_at = timezone('utc'::text, now())
    WHERE id = p_account_id AND user_id = p_user_id;
  END IF;

  INSERT INTO public.income (
    user_id, title, amount, category, frequency, account_id, received_date, notes, tags
  )
  VALUES (
    p_user_id, trim(p_title), round(p_amount::numeric, 2), p_category, p_frequency, p_account_id, p_received_date, p_notes, coalesce(p_tags, '{}')
  )
  RETURNING id INTO v_income_id;

  INSERT INTO public.financial_audit_logs (
    user_id, entity_type, entity_id, action, delta_amount, new_state
  )
  VALUES (
    p_user_id, 'income', v_income_id, 'CREATE', p_amount,
    jsonb_build_object('title', p_title, 'amount', p_amount, 'account', v_acc_name, 'new_balance', v_new_balance)
  );

  RETURN jsonb_build_object(
    'income_id', v_income_id,
    'account_id', p_account_id,
    'account_name', v_acc_name,
    'new_balance', v_new_balance
  );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_record_income_atomic(text, text, numeric, text, text, uuid, date, text, text[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_record_income_atomic(text, text, numeric, text, text, uuid, date, text, text[]) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.fn_delete_income_atomic(
  p_income_id uuid,
  p_user_id text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_rec record;
  v_acc record;
  v_reversed_balance numeric;
  v_caller_role text := public.fn_get_caller_role();
BEGIN
  IF p_user_id IS NULL OR trim(p_user_id) = '' OR p_user_id = 'default_user' THEN
    RAISE EXCEPTION 'Invalid user_id provided.' USING ERRCODE = '22023';
  END IF;

  IF v_caller_role <> 'service_role' AND (auth.uid() IS NULL OR auth.uid()::text <> p_user_id) THEN
    RAISE EXCEPTION 'Access denied: caller is not authorized for user %.', p_user_id USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_rec
  FROM public.income
  WHERE id = p_income_id AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Income record % not found or unauthorized.', p_income_id USING ERRCODE = 'P0002';
  END IF;

  IF v_rec.account_id IS NOT NULL THEN
    SELECT * INTO v_acc
    FROM public.accounts
    WHERE id = v_rec.account_id AND user_id = p_user_id
    FOR UPDATE;

    IF FOUND THEN
      IF v_acc.classification = 'liability' THEN
        v_reversed_balance := round((v_acc.balance + v_rec.amount)::numeric, 2);
      ELSE
        v_reversed_balance := round((v_acc.balance - v_rec.amount)::numeric, 2);
      END IF;

      UPDATE public.accounts
      SET balance = v_reversed_balance,
          updated_at = timezone('utc'::text, now())
      WHERE id = v_rec.account_id AND user_id = p_user_id;
    END IF;
  END IF;

  DELETE FROM public.income WHERE id = p_income_id AND user_id = p_user_id;

  INSERT INTO public.financial_audit_logs (user_id, entity_type, entity_id, action, delta_amount, old_state)
  VALUES (
    p_user_id, 'income', p_income_id, 'DELETE_AND_REVERSE', -v_rec.amount,
    to_jsonb(v_rec)
  );

  RETURN jsonb_build_object(
    'success', true,
    'deleted_income_id', p_income_id,
    'reversed_amount', v_rec.amount,
    'account_new_balance', v_reversed_balance
  );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_delete_income_atomic(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_delete_income_atomic(uuid, text) TO authenticated, service_role;

COMMIT;
