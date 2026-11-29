-- ============================================================================
-- Migration: 20261129000000_harden_atomic_transaction_rpcs.sql
-- Description: Upgrade remaining atomic transaction RPCs (8-arg/9-arg expense,
--              income, update, delete, transfer) to use fn_get_caller_role()
--              and pinned SET search_path = public, pg_temp.
-- ============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.fn_get_caller_role()
RETURNS text
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
  SELECT coalesce(
    nullif(current_setting('request.jwt.claim.role', true), ''),
    nullif(auth.role(), ''),
    nullif(current_setting('role', true), ''),
    ''
  );
$$;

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
  IF v_caller_role <> 'service_role' AND (auth.uid() IS NULL OR auth.uid()::text <> p_user_id) THEN
    RAISE EXCEPTION 'Access denied: caller is not authorized for user %.', p_user_id;
  END IF;

  IF p_amount <= 0 THEN
    RAISE EXCEPTION 'Expense amount must be strictly greater than zero.';
  END IF;

  IF p_account_id IS NOT NULL THEN
    SELECT name, balance, classification INTO v_acc_name, v_old_balance, v_acc_classification
    FROM public.accounts
    WHERE id = p_account_id AND user_id = p_user_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Account % not found or unauthorized for user %.', p_account_id, p_user_id;
    END IF;

    IF v_acc_classification = 'liability' THEN
      v_new_balance := round((v_old_balance + p_amount)::numeric, 2);
    ELSE
      v_new_balance := round((v_old_balance - p_amount)::numeric, 2);
    END IF;

    UPDATE public.accounts
    SET balance = v_new_balance
    WHERE id = p_account_id AND user_id = p_user_id;
  END IF;

  INSERT INTO public.expenses (
    user_id, title, amount, category, account_id, expense_date, notes, tags
  )
  VALUES (
    p_user_id, trim(p_title), round(p_amount::numeric, 2), p_category, p_account_id, p_expense_date, p_notes, p_tags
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

CREATE OR REPLACE FUNCTION public.fn_update_expense_atomic(
  p_expense_id uuid,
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
  v_old_rec record;
  v_old_acc record;
  v_new_acc record;
  v_caller_role text := public.fn_get_caller_role();
BEGIN
  IF v_caller_role <> 'service_role' AND (auth.uid() IS NULL OR auth.uid()::text <> p_user_id) THEN
    RAISE EXCEPTION 'Access denied: caller is not authorized for user %.', p_user_id;
  END IF;

  IF p_amount <= 0 THEN
    RAISE EXCEPTION 'Expense amount must be strictly greater than zero.';
  END IF;

  SELECT * INTO v_old_rec
  FROM public.expenses
  WHERE id = p_expense_id AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Expense record % not found or unauthorized.', p_expense_id;
  END IF;

  IF v_old_rec.account_id IS NOT NULL THEN
    SELECT * INTO v_old_acc
    FROM public.accounts
    WHERE id = v_old_rec.account_id AND user_id = p_user_id
    FOR UPDATE;

    IF FOUND THEN
      IF v_old_acc.classification = 'liability' THEN
        UPDATE public.accounts SET balance = round((balance - v_old_rec.amount)::numeric, 2) WHERE id = v_old_rec.account_id;
      ELSE
        UPDATE public.accounts SET balance = round((balance + v_old_rec.amount)::numeric, 2) WHERE id = v_old_rec.account_id;
      END IF;
    END IF;
  END IF;

  IF p_account_id IS NOT NULL THEN
    SELECT * INTO v_new_acc
    FROM public.accounts
    WHERE id = p_account_id AND user_id = p_user_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Account % not found or unauthorized.', p_account_id;
    END IF;

    IF v_new_acc.classification = 'liability' THEN
      UPDATE public.accounts SET balance = round((balance + p_amount)::numeric, 2) WHERE id = p_account_id;
    ELSE
      UPDATE public.accounts SET balance = round((balance - p_amount)::numeric, 2) WHERE id = p_account_id;
    END IF;
  END IF;

  UPDATE public.expenses
  SET title = trim(p_title),
      amount = round(p_amount::numeric, 2),
      category = p_category,
      account_id = p_account_id,
      expense_date = p_expense_date,
      notes = p_notes,
      tags = p_tags,
      updated_at = timezone('utc'::text, now())
  WHERE id = p_expense_id AND user_id = p_user_id;

  INSERT INTO public.financial_audit_logs (user_id, entity_type, entity_id, action, delta_amount, old_state, new_state)
  VALUES (
    p_user_id, 'expense', p_expense_id, 'UPDATE', (p_amount - v_old_rec.amount),
    to_jsonb(v_old_rec),
    jsonb_build_object('title', p_title, 'amount', p_amount, 'category', p_category, 'account_id', p_account_id)
  );

  RETURN jsonb_build_object('success', true, 'expense_id', p_expense_id);
END;
$$;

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
  IF v_caller_role <> 'service_role' AND (auth.uid() IS NULL OR auth.uid()::text <> p_user_id) THEN
    RAISE EXCEPTION 'Access denied: caller is not authorized for user %.', p_user_id;
  END IF;

  SELECT * INTO v_rec
  FROM public.expenses
  WHERE id = p_expense_id AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Expense record % not found or unauthorized.', p_expense_id;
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
      SET balance = v_reversed_balance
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
  IF v_caller_role <> 'service_role' AND (auth.uid() IS NULL OR auth.uid()::text <> p_user_id) THEN
    RAISE EXCEPTION 'Access denied: caller is not authorized for user %.', p_user_id;
  END IF;

  IF p_amount <= 0 THEN
    RAISE EXCEPTION 'Income amount must be strictly greater than zero.';
  END IF;

  IF p_account_id IS NOT NULL THEN
    SELECT name, balance, classification INTO v_acc_name, v_old_balance, v_acc_classification
    FROM public.accounts
    WHERE id = p_account_id AND user_id = p_user_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Account % not found or unauthorized for user %.', p_account_id, p_user_id;
    END IF;

    IF v_acc_classification = 'liability' THEN
      v_new_balance := round((v_old_balance - p_amount)::numeric, 2);
    ELSE
      v_new_balance := round((v_old_balance + p_amount)::numeric, 2);
    END IF;

    UPDATE public.accounts
    SET balance = v_new_balance
    WHERE id = p_account_id AND user_id = p_user_id;
  END IF;

  INSERT INTO public.income (
    user_id, title, amount, category, frequency, account_id, received_date, notes, tags
  )
  VALUES (
    p_user_id, trim(p_title), round(p_amount::numeric, 2), p_category, p_frequency, p_account_id, p_received_date, p_notes, p_tags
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
  IF v_caller_role <> 'service_role' AND (auth.uid() IS NULL OR auth.uid()::text <> p_user_id) THEN
    RAISE EXCEPTION 'Access denied: caller is not authorized for user %.', p_user_id;
  END IF;

  SELECT * INTO v_rec
  FROM public.income
  WHERE id = p_income_id AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Income record % not found or unauthorized.', p_income_id;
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
      SET balance = v_reversed_balance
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

CREATE OR REPLACE FUNCTION public.fn_record_transfer_atomic(
  p_user_id text,
  p_from_account_id uuid,
  p_to_account_id uuid,
  p_amount numeric,
  p_transfer_date date,
  p_notes text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_transfer_id uuid;
  v_from_bal numeric;
  v_to_bal numeric;
  v_from_name text;
  v_to_name text;
  v_from_class text;
  v_to_class text;
  v_from_new_bal numeric;
  v_to_new_bal numeric;
  v_caller_role text := public.fn_get_caller_role();
BEGIN
  IF v_caller_role <> 'service_role' AND (auth.uid() IS NULL OR auth.uid()::text <> p_user_id) THEN
    RAISE EXCEPTION 'Access denied: caller is not authorized for user %.', p_user_id;
  END IF;

  IF p_amount <= 0 THEN
    RAISE EXCEPTION 'Transfer amount must be strictly greater than zero.';
  END IF;
  IF p_from_account_id = p_to_account_id THEN
    RAISE EXCEPTION 'Source and destination accounts must be distinct.';
  END IF;

  IF p_from_account_id < p_to_account_id THEN
    SELECT name, balance, classification INTO v_from_name, v_from_bal, v_from_class
    FROM public.accounts WHERE id = p_from_account_id AND user_id = p_user_id FOR UPDATE;
    SELECT name, balance, classification INTO v_to_name, v_to_bal, v_to_class
    FROM public.accounts WHERE id = p_to_account_id AND user_id = p_user_id FOR UPDATE;
  ELSE
    SELECT name, balance, classification INTO v_to_name, v_to_bal, v_to_class
    FROM public.accounts WHERE id = p_to_account_id AND user_id = p_user_id FOR UPDATE;
    SELECT name, balance, classification INTO v_from_name, v_from_bal, v_from_class
    FROM public.accounts WHERE id = p_from_account_id AND user_id = p_user_id FOR UPDATE;
  END IF;

  IF v_from_name IS NULL OR v_to_name IS NULL THEN
    RAISE EXCEPTION 'One or both accounts do not exist or access is unauthorized.';
  END IF;

  IF v_from_class = 'liability' THEN
    v_from_new_bal := round((v_from_bal + p_amount)::numeric, 2);
  ELSE
    v_from_new_bal := round((v_from_bal - p_amount)::numeric, 2);
  END IF;

  IF v_to_class = 'liability' THEN
    v_to_new_bal := round((v_to_bal - p_amount)::numeric, 2);
  ELSE
    v_to_new_bal := round((v_to_bal + p_amount)::numeric, 2);
  END IF;

  UPDATE public.accounts SET balance = v_from_new_bal WHERE id = p_from_account_id;
  UPDATE public.accounts SET balance = v_to_new_bal WHERE id = p_to_account_id;

  INSERT INTO public.transfers (
    user_id, from_account_id, to_account_id, amount, transfer_date, notes
  )
  VALUES (
    p_user_id, p_from_account_id, p_to_account_id, round(p_amount::numeric, 2), p_transfer_date, p_notes
  )
  RETURNING id INTO v_transfer_id;

  INSERT INTO public.financial_audit_logs (user_id, entity_type, entity_id, action, delta_amount, new_state)
  VALUES (
    p_user_id, 'transfer', v_transfer_id, 'EXECUTE_TRANSFER', p_amount,
    jsonb_build_object(
      'from_account', v_from_name,
      'to_account', v_to_name,
      'amount', p_amount,
      'from_new_balance', v_from_new_bal,
      'to_new_balance', v_to_new_bal
    )
  );

  RETURN jsonb_build_object(
    'transfer_id', v_transfer_id,
    'from_account', v_from_name,
    'to_account', v_to_name,
    'amount', p_amount,
    'from_new_balance', v_from_new_bal,
    'to_new_balance', v_to_new_bal
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_delete_transfer_atomic(
  p_transfer_id uuid,
  p_user_id text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_tr record;
  v_from_acc record;
  v_to_acc record;
  v_caller_role text := public.fn_get_caller_role();
BEGIN
  IF v_caller_role <> 'service_role' AND (auth.uid() IS NULL OR auth.uid()::text <> p_user_id) THEN
    RAISE EXCEPTION 'Access denied: caller is not authorized for user %.', p_user_id;
  END IF;

  SELECT * INTO v_tr
  FROM public.transfers
  WHERE id = p_transfer_id AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Transfer record not found or unauthorized.';
  END IF;

  IF v_tr.from_account_id < v_tr.to_account_id THEN
    SELECT * INTO v_from_acc FROM public.accounts WHERE id = v_tr.from_account_id FOR UPDATE;
    SELECT * INTO v_to_acc FROM public.accounts WHERE id = v_tr.to_account_id FOR UPDATE;
  ELSE
    SELECT * INTO v_to_acc FROM public.accounts WHERE id = v_tr.to_account_id FOR UPDATE;
    SELECT * INTO v_from_acc FROM public.accounts WHERE id = v_tr.from_account_id FOR UPDATE;
  END IF;

  IF v_from_acc.classification = 'liability' THEN
    UPDATE public.accounts SET balance = round((balance - v_tr.amount)::numeric, 2) WHERE id = v_tr.from_account_id;
  ELSE
    UPDATE public.accounts SET balance = round((balance + v_tr.amount)::numeric, 2) WHERE id = v_tr.from_account_id;
  END IF;

  IF v_to_acc.classification = 'liability' THEN
    UPDATE public.accounts SET balance = round((balance + v_tr.amount)::numeric, 2) WHERE id = v_tr.to_account_id;
  ELSE
    UPDATE public.accounts SET balance = round((balance - v_tr.amount)::numeric, 2) WHERE id = v_tr.to_account_id;
  END IF;

  DELETE FROM public.transfers WHERE id = p_transfer_id AND user_id = p_user_id;

  INSERT INTO public.financial_audit_logs (user_id, entity_type, entity_id, action, delta_amount, old_state)
  VALUES (
    p_user_id, 'transfer', p_transfer_id, 'DELETE_AND_REVERSE', v_tr.amount,
    to_jsonb(v_tr)
  );

  RETURN jsonb_build_object('success', true, 'deleted_transfer_id', p_transfer_id);
END;
$$;

COMMIT;
