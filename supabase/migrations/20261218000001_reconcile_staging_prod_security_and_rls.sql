-- ============================================================================
-- Migration: 20261218000001_reconcile_staging_prod_security_and_rls.sql
-- Description: Reconcile Staging & Production Database Security, Grants & RLS
--   1. Drop all residual permissive {public} policies ("Allow public ...")
--      on accounts, budgets, expenses, income, and user_settings.
--   2. Drop all residual permissive {anon} policies ("Allow anon dev ...")
--      on bullion_holdings and bullion_transactions (present in production)
--      and revoke anon/PUBLIC table privileges across all user-owned tables.
--   3. Drop legacy insecure balance-changing SECURITY DEFINER RPCs
--      (decrement_account_balance, increment_account_balance) with mutable
--      search_path and anon/PUBLIC EXECUTE grants.
--   4. Reconcile fn_record_expense_atomic, fn_delete_expense_atomic,
--      fn_record_income_atomic, fn_delete_income_atomic to latest hardened
--      definitions (SET search_path = public, pg_temp + caller auth.uid()).
--   5. Revoke direct handle_new_user() execution from PUBLIC/anon/authenticated.
--   6. Drop duplicate/stale RLS policies ("Users can ... own mf ...", stale
--      direct DELETE policies) and wrap all remaining RLS policies (including
--      fno_executions) in (select auth.uid()) to eliminate auth_rls_initplan
--      performance warnings in both Staging and Production.
--   7. Drop redundant index public.idx_automation_jobs_created.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. DROP PERMISSIVE {public} POLICIES (STAGING EXPOSURE REMEDIATION)
-- ----------------------------------------------------------------------------
DROP POLICY IF EXISTS "Allow public read accounts" ON public.accounts;
DROP POLICY IF EXISTS "Allow public insert accounts" ON public.accounts;
DROP POLICY IF EXISTS "Allow public update accounts" ON public.accounts;
DROP POLICY IF EXISTS "Allow public delete accounts" ON public.accounts;

DROP POLICY IF EXISTS "Allow public select on budgets" ON public.budgets;
DROP POLICY IF EXISTS "Allow public insert on budgets" ON public.budgets;
DROP POLICY IF EXISTS "Allow public update on budgets" ON public.budgets;
DROP POLICY IF EXISTS "Allow public delete on budgets" ON public.budgets;

DROP POLICY IF EXISTS "Allow public select on expenses" ON public.expenses;
DROP POLICY IF EXISTS "Allow public insert on expenses" ON public.expenses;
DROP POLICY IF EXISTS "Allow public update on expenses" ON public.expenses;
DROP POLICY IF EXISTS "Allow public delete on expenses" ON public.expenses;

DROP POLICY IF EXISTS "Allow public select on income" ON public.income;
DROP POLICY IF EXISTS "Allow public insert on income" ON public.income;
DROP POLICY IF EXISTS "Allow public update on income" ON public.income;
DROP POLICY IF EXISTS "Allow public delete on income" ON public.income;

DROP POLICY IF EXISTS "Allow public read" ON public.user_settings;
DROP POLICY IF EXISTS "Allow public insert" ON public.user_settings;
DROP POLICY IF EXISTS "Allow public update" ON public.user_settings;

-- ----------------------------------------------------------------------------
-- 2. DROP PERMISSIVE {anon} DEV POLICIES ON BULLION (PROD EXPOSURE REMEDIATION)
-- ----------------------------------------------------------------------------
DROP POLICY IF EXISTS "Allow anon dev select bullion holdings" ON public.bullion_holdings;
DROP POLICY IF EXISTS "Allow anon dev insert bullion holdings" ON public.bullion_holdings;
DROP POLICY IF EXISTS "Allow anon dev update bullion holdings" ON public.bullion_holdings;
DROP POLICY IF EXISTS "Allow anon dev delete bullion holdings" ON public.bullion_holdings;

DROP POLICY IF EXISTS "Allow anon dev select bullion transactions" ON public.bullion_transactions;
DROP POLICY IF EXISTS "Allow anon dev insert bullion transactions" ON public.bullion_transactions;
DROP POLICY IF EXISTS "Allow anon dev update bullion transactions" ON public.bullion_transactions;
DROP POLICY IF EXISTS "Allow anon dev delete bullion transactions" ON public.bullion_transactions;

-- Ensure strict least-privilege table grants on core & bullion tables
REVOKE ALL ON TABLE
  public.user_settings,
  public.accounts,
  public.budgets,
  public.expenses,
  public.income,
  public.transfers,
  public.bullion_holdings,
  public.bullion_transactions
FROM PUBLIC, anon;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.user_settings,
  public.accounts,
  public.budgets,
  public.expenses,
  public.income,
  public.transfers,
  public.bullion_holdings,
  public.bullion_transactions
TO authenticated;

GRANT ALL ON TABLE
  public.user_settings,
  public.accounts,
  public.budgets,
  public.expenses,
  public.income,
  public.transfers,
  public.bullion_holdings,
  public.bullion_transactions
TO service_role;

-- ----------------------------------------------------------------------------
-- 3. DROP LEGACY INSECURE BALANCE-CHANGING RPC OVERLOADS
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.decrement_account_balance(uuid, numeric);
DROP FUNCTION IF EXISTS public.increment_account_balance(uuid, numeric);
DROP FUNCTION IF EXISTS public.decrement_account_balance(uuid, text, numeric);
DROP FUNCTION IF EXISTS public.increment_account_balance(uuid, text, numeric);
DROP FUNCTION IF EXISTS public.decrement_account_balance(uuid, numeric, text);
DROP FUNCTION IF EXISTS public.increment_account_balance(uuid, numeric, text);

-- ----------------------------------------------------------------------------
-- 4. RECONCILE ATOMIC EXPENSE & INCOME RPCs (search_path = public, pg_temp)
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
    RAISE EXCEPTION 'Access denied: caller is not authorized for user %.', p_user_id;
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
    RAISE EXCEPTION 'Access denied: caller is not authorized for user %.', p_user_id;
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

REVOKE ALL ON FUNCTION public.fn_delete_income_atomic(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_delete_income_atomic(uuid, text) TO authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 5. LOCK DOWN TRIGGER FUNCTION handle_new_user() GRANTS
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regprocedure('public.handle_new_user()') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION public.handle_new_user() FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.handle_new_user() TO service_role;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 6. RECONCILE DUPLICATE / STALE POLICIES & (select auth.uid()) INITPLAN
-- ----------------------------------------------------------------------------

-- 6a. user_settings (PK is id)
DROP POLICY IF EXISTS "Users can view own settings" ON public.user_settings;
DROP POLICY IF EXISTS "Users can insert own settings" ON public.user_settings;
DROP POLICY IF EXISTS "Users can update own settings" ON public.user_settings;
DROP POLICY IF EXISTS "Users can delete own settings" ON public.user_settings;

CREATE POLICY "Users can view own settings" ON public.user_settings
  FOR SELECT TO authenticated USING ((select auth.uid())::text = id);
CREATE POLICY "Users can insert own settings" ON public.user_settings
  FOR INSERT TO authenticated WITH CHECK ((select auth.uid())::text = id);
CREATE POLICY "Users can update own settings" ON public.user_settings
  FOR UPDATE TO authenticated USING ((select auth.uid())::text = id) WITH CHECK ((select auth.uid())::text = id);
CREATE POLICY "Users can delete own settings" ON public.user_settings
  FOR DELETE TO authenticated USING ((select auth.uid())::text = id);

-- 6b. accounts
DROP POLICY IF EXISTS "Users can view own accounts" ON public.accounts;
DROP POLICY IF EXISTS "Users can insert own accounts" ON public.accounts;
DROP POLICY IF EXISTS "Users can update own accounts" ON public.accounts;
DROP POLICY IF EXISTS "Users can delete own accounts" ON public.accounts;

CREATE POLICY "Users can view own accounts" ON public.accounts
  FOR SELECT TO authenticated USING ((select auth.uid())::text = user_id);
CREATE POLICY "Users can insert own accounts" ON public.accounts
  FOR INSERT TO authenticated WITH CHECK ((select auth.uid())::text = user_id);
CREATE POLICY "Users can update own accounts" ON public.accounts
  FOR UPDATE TO authenticated USING ((select auth.uid())::text = user_id) WITH CHECK ((select auth.uid())::text = user_id);
CREATE POLICY "Users can delete own accounts" ON public.accounts
  FOR DELETE TO authenticated USING ((select auth.uid())::text = user_id);

-- 6c. budgets
DROP POLICY IF EXISTS "Users can view own budgets" ON public.budgets;
DROP POLICY IF EXISTS "Users can insert own budgets" ON public.budgets;
DROP POLICY IF EXISTS "Users can update own budgets" ON public.budgets;
DROP POLICY IF EXISTS "Users can delete own budgets" ON public.budgets;

CREATE POLICY "Users can view own budgets" ON public.budgets
  FOR SELECT TO authenticated USING ((select auth.uid())::text = user_id);
CREATE POLICY "Users can insert own budgets" ON public.budgets
  FOR INSERT TO authenticated WITH CHECK ((select auth.uid())::text = user_id);
CREATE POLICY "Users can update own budgets" ON public.budgets
  FOR UPDATE TO authenticated USING ((select auth.uid())::text = user_id) WITH CHECK ((select auth.uid())::text = user_id);
CREATE POLICY "Users can delete own budgets" ON public.budgets
  FOR DELETE TO authenticated USING ((select auth.uid())::text = user_id);

-- 6d. expenses (with account_id cross-tenant ownership check)
DROP POLICY IF EXISTS "Users can view own expenses" ON public.expenses;
DROP POLICY IF EXISTS "Users can insert own expenses" ON public.expenses;
DROP POLICY IF EXISTS "Users can update own expenses" ON public.expenses;
DROP POLICY IF EXISTS "Users can delete own expenses" ON public.expenses;

CREATE POLICY "Users can view own expenses" ON public.expenses
  FOR SELECT TO authenticated USING ((select auth.uid())::text = user_id);
CREATE POLICY "Users can insert own expenses" ON public.expenses
  FOR INSERT TO authenticated WITH CHECK (
    (select auth.uid())::text = user_id
    AND (
      account_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.accounts
        WHERE accounts.id = expenses.account_id
          AND accounts.user_id = (select auth.uid())::text
      )
    )
  );
CREATE POLICY "Users can update own expenses" ON public.expenses
  FOR UPDATE TO authenticated
  USING ((select auth.uid())::text = user_id)
  WITH CHECK (
    (select auth.uid())::text = user_id
    AND (
      account_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.accounts
        WHERE accounts.id = expenses.account_id
          AND accounts.user_id = (select auth.uid())::text
      )
    )
  );
CREATE POLICY "Users can delete own expenses" ON public.expenses
  FOR DELETE TO authenticated USING ((select auth.uid())::text = user_id);

-- 6e. income (with account_id cross-tenant ownership check)
DROP POLICY IF EXISTS "Users can view own income" ON public.income;
DROP POLICY IF EXISTS "Users can insert own income" ON public.income;
DROP POLICY IF EXISTS "Users can update own income" ON public.income;
DROP POLICY IF EXISTS "Users can delete own income" ON public.income;

CREATE POLICY "Users can view own income" ON public.income
  FOR SELECT TO authenticated USING ((select auth.uid())::text = user_id);
CREATE POLICY "Users can insert own income" ON public.income
  FOR INSERT TO authenticated WITH CHECK (
    (select auth.uid())::text = user_id
    AND (
      account_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.accounts
        WHERE accounts.id = income.account_id
          AND accounts.user_id = (select auth.uid())::text
      )
    )
  );
CREATE POLICY "Users can update own income" ON public.income
  FOR UPDATE TO authenticated
  USING ((select auth.uid())::text = user_id)
  WITH CHECK (
    (select auth.uid())::text = user_id
    AND (
      account_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.accounts
        WHERE accounts.id = income.account_id
          AND accounts.user_id = (select auth.uid())::text
      )
    )
  );
CREATE POLICY "Users can delete own income" ON public.income
  FOR DELETE TO authenticated USING ((select auth.uid())::text = user_id);

-- 6f. transfers (with from_account_id / to_account_id cross-tenant ownership checks)
DROP POLICY IF EXISTS "Users can view own transfers" ON public.transfers;
DROP POLICY IF EXISTS "Users can insert own transfers" ON public.transfers;
DROP POLICY IF EXISTS "Users can update own transfers" ON public.transfers;
DROP POLICY IF EXISTS "Users can delete own transfers" ON public.transfers;

CREATE POLICY "Users can view own transfers" ON public.transfers
  FOR SELECT TO authenticated USING ((select auth.uid())::text = user_id);
CREATE POLICY "Users can insert own transfers" ON public.transfers
  FOR INSERT TO authenticated WITH CHECK (
    (select auth.uid())::text = user_id
    AND EXISTS (
      SELECT 1 FROM public.accounts
      WHERE accounts.id = transfers.from_account_id
        AND accounts.user_id = (select auth.uid())::text
    )
    AND EXISTS (
      SELECT 1 FROM public.accounts
      WHERE accounts.id = transfers.to_account_id
        AND accounts.user_id = (select auth.uid())::text
    )
  );
CREATE POLICY "Users can update own transfers" ON public.transfers
  FOR UPDATE TO authenticated
  USING ((select auth.uid())::text = user_id)
  WITH CHECK (
    (select auth.uid())::text = user_id
    AND EXISTS (
      SELECT 1 FROM public.accounts
      WHERE accounts.id = transfers.from_account_id
        AND accounts.user_id = (select auth.uid())::text
    )
    AND EXISTS (
      SELECT 1 FROM public.accounts
      WHERE accounts.id = transfers.to_account_id
        AND accounts.user_id = (select auth.uid())::text
    )
  );
CREATE POLICY "Users can delete own transfers" ON public.transfers
  FOR DELETE TO authenticated USING ((select auth.uid())::text = user_id);

-- 6g. bullion_holdings & bullion_transactions
DROP POLICY IF EXISTS "Users can view own bullion holdings" ON public.bullion_holdings;
DROP POLICY IF EXISTS "Users can insert own bullion holdings" ON public.bullion_holdings;
DROP POLICY IF EXISTS "Users can update own bullion holdings" ON public.bullion_holdings;
DROP POLICY IF EXISTS "Users can delete own bullion holdings" ON public.bullion_holdings;

CREATE POLICY "Users can view own bullion holdings" ON public.bullion_holdings
  FOR SELECT TO authenticated USING ((select auth.uid())::text = user_id);
CREATE POLICY "Users can insert own bullion holdings" ON public.bullion_holdings
  FOR INSERT TO authenticated WITH CHECK ((select auth.uid())::text = user_id);
CREATE POLICY "Users can update own bullion holdings" ON public.bullion_holdings
  FOR UPDATE TO authenticated USING ((select auth.uid())::text = user_id) WITH CHECK ((select auth.uid())::text = user_id);
CREATE POLICY "Users can delete own bullion holdings" ON public.bullion_holdings
  FOR DELETE TO authenticated USING ((select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can view own bullion transactions" ON public.bullion_transactions;
DROP POLICY IF EXISTS "Users can insert own bullion transactions" ON public.bullion_transactions;
DROP POLICY IF EXISTS "Users can update own bullion transactions" ON public.bullion_transactions;
DROP POLICY IF EXISTS "Users can delete own bullion transactions" ON public.bullion_transactions;

CREATE POLICY "Users can view own bullion transactions" ON public.bullion_transactions
  FOR SELECT TO authenticated USING ((select auth.uid())::text = user_id);
CREATE POLICY "Users can insert own bullion transactions" ON public.bullion_transactions
  FOR INSERT TO authenticated WITH CHECK ((select auth.uid())::text = user_id);
CREATE POLICY "Users can update own bullion transactions" ON public.bullion_transactions
  FOR UPDATE TO authenticated USING ((select auth.uid())::text = user_id) WITH CHECK ((select auth.uid())::text = user_id);
CREATE POLICY "Users can delete own bullion transactions" ON public.bullion_transactions
  FOR DELETE TO authenticated USING ((select auth.uid())::text = user_id);

-- 6h. mutual_fund_holdings & mutual_fund_transactions (remove legacy duplicate "own mf" policies)
DROP POLICY IF EXISTS "Users can view own mf holdings" ON public.mutual_fund_holdings;
DROP POLICY IF EXISTS "Users can insert own mf holdings" ON public.mutual_fund_holdings;
DROP POLICY IF EXISTS "Users can update own mf holdings" ON public.mutual_fund_holdings;
DROP POLICY IF EXISTS "Users can delete own mf holdings" ON public.mutual_fund_holdings;

DROP POLICY IF EXISTS "Users can view own mutual fund holdings" ON public.mutual_fund_holdings;
DROP POLICY IF EXISTS "Users can insert own mutual fund holdings" ON public.mutual_fund_holdings;
DROP POLICY IF EXISTS "Users can update own mutual fund holdings" ON public.mutual_fund_holdings;
DROP POLICY IF EXISTS "Users can delete own mutual fund holdings" ON public.mutual_fund_holdings;

CREATE POLICY "Users can view own mutual fund holdings" ON public.mutual_fund_holdings
  FOR SELECT TO authenticated USING ((select auth.uid())::text = user_id);
CREATE POLICY "Users can insert own mutual fund holdings" ON public.mutual_fund_holdings
  FOR INSERT TO authenticated WITH CHECK ((select auth.uid())::text = user_id);
CREATE POLICY "Users can update own mutual fund holdings" ON public.mutual_fund_holdings
  FOR UPDATE TO authenticated USING ((select auth.uid())::text = user_id) WITH CHECK ((select auth.uid())::text = user_id);
CREATE POLICY "Users can delete own mutual fund holdings" ON public.mutual_fund_holdings
  FOR DELETE TO authenticated USING ((select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can view own mf transactions" ON public.mutual_fund_transactions;
DROP POLICY IF EXISTS "Users can insert own mf transactions" ON public.mutual_fund_transactions;
DROP POLICY IF EXISTS "Users can update own mf transactions" ON public.mutual_fund_transactions;
DROP POLICY IF EXISTS "Users can delete own mf transactions" ON public.mutual_fund_transactions;

DROP POLICY IF EXISTS "Users can view own mutual fund transactions" ON public.mutual_fund_transactions;
DROP POLICY IF EXISTS "Users can insert own mutual fund transactions" ON public.mutual_fund_transactions;
DROP POLICY IF EXISTS "Users can update own mutual fund transactions" ON public.mutual_fund_transactions;
DROP POLICY IF EXISTS "Users can delete own mutual fund transactions" ON public.mutual_fund_transactions;

CREATE POLICY "Users can view own mutual fund transactions" ON public.mutual_fund_transactions
  FOR SELECT TO authenticated USING ((select auth.uid())::text = user_id);
CREATE POLICY "Users can insert own mutual fund transactions" ON public.mutual_fund_transactions
  FOR INSERT TO authenticated WITH CHECK ((select auth.uid())::text = user_id);
CREATE POLICY "Users can update own mutual fund transactions" ON public.mutual_fund_transactions
  FOR UPDATE TO authenticated USING ((select auth.uid())::text = user_id) WITH CHECK ((select auth.uid())::text = user_id);
CREATE POLICY "Users can delete own mutual fund transactions" ON public.mutual_fund_transactions
  FOR DELETE TO authenticated USING ((select auth.uid())::text = user_id);

-- 6i. fno_executions (fix 4 auth_rls_initplan warnings present in both Prod & Staging)
DO $$
BEGIN
  IF to_regclass('public.fno_executions') IS NOT NULL THEN
    DROP POLICY IF EXISTS "Users can view own fno executions" ON public.fno_executions;
    DROP POLICY IF EXISTS "Users can insert own fno executions" ON public.fno_executions;
    DROP POLICY IF EXISTS "Users can update own fno executions" ON public.fno_executions;
    DROP POLICY IF EXISTS "Users can delete own fno executions" ON public.fno_executions;

    CREATE POLICY "Users can view own fno executions" ON public.fno_executions
      FOR SELECT TO authenticated
      USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

    CREATE POLICY "Users can insert own fno executions" ON public.fno_executions
      FOR INSERT TO authenticated
      WITH CHECK (
        (select auth.uid()) IS NOT NULL
        AND (select auth.uid())::text = user_id
        AND EXISTS (
          SELECT 1 FROM public.fno_positions p
          WHERE p.id = fno_executions.position_id
            AND p.user_id = (select auth.uid())::text
        )
      );

    CREATE POLICY "Users can update own fno executions" ON public.fno_executions
      FOR UPDATE TO authenticated
      USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id)
      WITH CHECK (
        (select auth.uid()) IS NOT NULL
        AND (select auth.uid())::text = user_id
        AND EXISTS (
          SELECT 1 FROM public.fno_positions p
          WHERE p.id = fno_executions.position_id
            AND p.user_id = (select auth.uid())::text
        )
      );

    CREATE POLICY "Users can delete own fno executions" ON public.fno_executions
      FOR DELETE TO authenticated
      USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);
  END IF;
END $$;

-- 6j. Remaining tables with auth_rls_initplan / stale direct DELETE policies in Staging
DROP POLICY IF EXISTS "Users can view own stock holdings" ON public.stock_holdings;
DROP POLICY IF EXISTS "Users can insert own stock holdings" ON public.stock_holdings;
DROP POLICY IF EXISTS "Users can update own stock holdings" ON public.stock_holdings;
DROP POLICY IF EXISTS "Users can delete own stock holdings" ON public.stock_holdings;
CREATE POLICY "Users can view own stock holdings" ON public.stock_holdings
  FOR SELECT TO authenticated USING ((select auth.uid())::text = user_id);
CREATE POLICY "Users can insert own stock holdings" ON public.stock_holdings
  FOR INSERT TO authenticated WITH CHECK ((select auth.uid())::text = user_id);
CREATE POLICY "Users can update own stock holdings" ON public.stock_holdings
  FOR UPDATE TO authenticated USING ((select auth.uid())::text = user_id) WITH CHECK ((select auth.uid())::text = user_id);
CREATE POLICY "Users can delete own stock holdings" ON public.stock_holdings
  FOR DELETE TO authenticated USING ((select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can view own stock transactions" ON public.stock_transactions;
DROP POLICY IF EXISTS "Users can insert own stock transactions" ON public.stock_transactions;
DROP POLICY IF EXISTS "Users can update own stock transactions" ON public.stock_transactions;
DROP POLICY IF EXISTS "Users can delete own stock transactions" ON public.stock_transactions;
CREATE POLICY "Users can view own stock transactions" ON public.stock_transactions
  FOR SELECT TO authenticated USING ((select auth.uid())::text = user_id);
CREATE POLICY "Users can insert own stock transactions" ON public.stock_transactions
  FOR INSERT TO authenticated WITH CHECK ((select auth.uid())::text = user_id);
CREATE POLICY "Users can update own stock transactions" ON public.stock_transactions
  FOR UPDATE TO authenticated USING ((select auth.uid())::text = user_id) WITH CHECK ((select auth.uid())::text = user_id);
CREATE POLICY "Users can delete own stock transactions" ON public.stock_transactions
  FOR DELETE TO authenticated USING ((select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can view own fno positions" ON public.fno_positions;
DROP POLICY IF EXISTS "Users can insert own fno positions" ON public.fno_positions;
DROP POLICY IF EXISTS "Users can update own fno positions" ON public.fno_positions;
DROP POLICY IF EXISTS "Users can delete own fno positions" ON public.fno_positions;
CREATE POLICY "Users can view own fno positions" ON public.fno_positions
  FOR SELECT TO authenticated USING ((select auth.uid())::text = user_id);
CREATE POLICY "Users can insert own fno positions" ON public.fno_positions
  FOR INSERT TO authenticated WITH CHECK ((select auth.uid())::text = user_id);
CREATE POLICY "Users can update own fno positions" ON public.fno_positions
  FOR UPDATE TO authenticated USING ((select auth.uid())::text = user_id) WITH CHECK ((select auth.uid())::text = user_id);
CREATE POLICY "Users can delete own fno positions" ON public.fno_positions
  FOR DELETE TO authenticated USING ((select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can view own fno trades" ON public.fno_trades;
DROP POLICY IF EXISTS "Users can insert own fno trades" ON public.fno_trades;
DROP POLICY IF EXISTS "Users can update own fno trades" ON public.fno_trades;
DROP POLICY IF EXISTS "Users can delete own fno trades" ON public.fno_trades;
CREATE POLICY "Users can view own fno trades" ON public.fno_trades
  FOR SELECT TO authenticated USING ((select auth.uid())::text = user_id);
CREATE POLICY "Users can insert own fno trades" ON public.fno_trades
  FOR INSERT TO authenticated WITH CHECK ((select auth.uid())::text = user_id);
CREATE POLICY "Users can update own fno trades" ON public.fno_trades
  FOR UPDATE TO authenticated USING ((select auth.uid())::text = user_id) WITH CHECK ((select auth.uid())::text = user_id);
CREATE POLICY "Users can delete own fno trades" ON public.fno_trades
  FOR DELETE TO authenticated USING ((select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can view own family members" ON public.family_members;
DROP POLICY IF EXISTS "Users can insert own family members" ON public.family_members;
DROP POLICY IF EXISTS "Users can update own family members" ON public.family_members;
DROP POLICY IF EXISTS "Users can delete own family members" ON public.family_members;
CREATE POLICY "Users can view own family members" ON public.family_members
  FOR SELECT TO authenticated USING ((select auth.uid())::text = user_id);
CREATE POLICY "Users can insert own family members" ON public.family_members
  FOR INSERT TO authenticated WITH CHECK ((select auth.uid())::text = user_id);
CREATE POLICY "Users can update own family members" ON public.family_members
  FOR UPDATE TO authenticated USING ((select auth.uid())::text = user_id) WITH CHECK ((select auth.uid())::text = user_id);
CREATE POLICY "Users can delete own family members" ON public.family_members
  FOR DELETE TO authenticated USING ((select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can view own family goals" ON public.family_goals;
DROP POLICY IF EXISTS "Users can insert own family goals" ON public.family_goals;
DROP POLICY IF EXISTS "Users can update own family goals" ON public.family_goals;
DROP POLICY IF EXISTS "Users can delete own family goals" ON public.family_goals;
CREATE POLICY "Users can view own family goals" ON public.family_goals
  FOR SELECT TO authenticated USING ((select auth.uid())::text = user_id);
CREATE POLICY "Users can insert own family goals" ON public.family_goals
  FOR INSERT TO authenticated WITH CHECK ((select auth.uid())::text = user_id);
CREATE POLICY "Users can update own family goals" ON public.family_goals
  FOR UPDATE TO authenticated USING ((select auth.uid())::text = user_id) WITH CHECK ((select auth.uid())::text = user_id);
CREATE POLICY "Users can delete own family goals" ON public.family_goals
  FOR DELETE TO authenticated USING ((select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can view own family responsibilities" ON public.family_responsibilities;
DROP POLICY IF EXISTS "Users can insert own family responsibilities" ON public.family_responsibilities;
DROP POLICY IF EXISTS "Users can update own family responsibilities" ON public.family_responsibilities;
DROP POLICY IF EXISTS "Users can delete own family responsibilities" ON public.family_responsibilities;
CREATE POLICY "Users can view own family responsibilities" ON public.family_responsibilities
  FOR SELECT TO authenticated USING ((select auth.uid())::text = user_id);
CREATE POLICY "Users can insert own family responsibilities" ON public.family_responsibilities
  FOR INSERT TO authenticated WITH CHECK ((select auth.uid())::text = user_id);
CREATE POLICY "Users can update own family responsibilities" ON public.family_responsibilities
  FOR UPDATE TO authenticated USING ((select auth.uid())::text = user_id) WITH CHECK ((select auth.uid())::text = user_id);
CREATE POLICY "Users can delete own family responsibilities" ON public.family_responsibilities
  FOR DELETE TO authenticated USING ((select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can view own emergency vault" ON public.family_emergency_vault;
DROP POLICY IF EXISTS "Users can insert own emergency vault" ON public.family_emergency_vault;
DROP POLICY IF EXISTS "Users can update own emergency vault" ON public.family_emergency_vault;
DROP POLICY IF EXISTS "Users can delete own emergency vault" ON public.family_emergency_vault;
CREATE POLICY "Users can view own emergency vault" ON public.family_emergency_vault
  FOR SELECT TO authenticated USING ((select auth.uid())::text = user_id);
CREATE POLICY "Users can insert own emergency vault" ON public.family_emergency_vault
  FOR INSERT TO authenticated WITH CHECK ((select auth.uid())::text = user_id);
CREATE POLICY "Users can update own emergency vault" ON public.family_emergency_vault
  FOR UPDATE TO authenticated USING ((select auth.uid())::text = user_id) WITH CHECK ((select auth.uid())::text = user_id);
CREATE POLICY "Users can delete own emergency vault" ON public.family_emergency_vault
  FOR DELETE TO authenticated USING ((select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can read own audit logs" ON public.financial_audit_logs;
CREATE POLICY "Users can read own audit logs" ON public.financial_audit_logs
  FOR SELECT TO authenticated USING ((select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can view own zerodha integration" ON public.zerodha_integrations;
DROP POLICY IF EXISTS "Users can insert own zerodha integration" ON public.zerodha_integrations;
DROP POLICY IF EXISTS "Users can update own zerodha integration" ON public.zerodha_integrations;
DROP POLICY IF EXISTS "Users can delete own zerodha integration" ON public.zerodha_integrations;
CREATE POLICY "Users can view own zerodha integration" ON public.zerodha_integrations
  FOR SELECT TO authenticated USING ((select auth.uid())::text = user_id);
CREATE POLICY "Users can insert own zerodha integration" ON public.zerodha_integrations
  FOR INSERT TO authenticated WITH CHECK ((select auth.uid())::text = user_id);
CREATE POLICY "Users can update own zerodha integration" ON public.zerodha_integrations
  FOR UPDATE TO authenticated USING ((select auth.uid())::text = user_id) WITH CHECK ((select auth.uid())::text = user_id);
CREATE POLICY "Users can delete own zerodha integration" ON public.zerodha_integrations
  FOR DELETE TO authenticated USING ((select auth.uid())::text = user_id);

-- Statement / automation / integration tables: match Production (no raw client DELETE) + (select auth.uid())
DROP POLICY IF EXISTS "Users can view own bank statements" ON public.bank_statements;
DROP POLICY IF EXISTS "Users can delete own bank statements" ON public.bank_statements;
CREATE POLICY "Users can view own bank statements" ON public.bank_statements
  FOR SELECT TO authenticated USING ((select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can view own canonical transactions" ON public.canonical_transactions;
DROP POLICY IF EXISTS "Users can insert own canonical transactions" ON public.canonical_transactions;
DROP POLICY IF EXISTS "Users can update own canonical transactions" ON public.canonical_transactions;
DROP POLICY IF EXISTS "Users can delete own canonical transactions" ON public.canonical_transactions;
CREATE POLICY "Users can view own canonical transactions" ON public.canonical_transactions
  FOR SELECT TO authenticated USING ((select auth.uid())::text = user_id);
CREATE POLICY "Users can insert own canonical transactions" ON public.canonical_transactions
  FOR INSERT TO authenticated WITH CHECK ((select auth.uid())::text = user_id);
CREATE POLICY "Users can update own canonical transactions" ON public.canonical_transactions
  FOR UPDATE TO authenticated USING ((select auth.uid())::text = user_id) WITH CHECK ((select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can view own gmail integration" ON public.gmail_integrations;
DROP POLICY IF EXISTS "Users can insert own gmail integration" ON public.gmail_integrations;
DROP POLICY IF EXISTS "Users can update own gmail integration" ON public.gmail_integrations;
DROP POLICY IF EXISTS "Users can delete own gmail integration" ON public.gmail_integrations;
CREATE POLICY "Users can view own gmail integration" ON public.gmail_integrations
  FOR SELECT TO authenticated USING ((select auth.uid())::text = user_id);
CREATE POLICY "Users can insert own gmail integration" ON public.gmail_integrations
  FOR INSERT TO authenticated WITH CHECK ((select auth.uid())::text = user_id);
CREATE POLICY "Users can update own gmail integration" ON public.gmail_integrations
  FOR UPDATE TO authenticated USING ((select auth.uid())::text = user_id) WITH CHECK ((select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can view own statement password hints" ON public.statement_password_hints;
DROP POLICY IF EXISTS "Users can insert own statement password hints" ON public.statement_password_hints;
DROP POLICY IF EXISTS "Users can update own statement password hints" ON public.statement_password_hints;
DROP POLICY IF EXISTS "Users can delete own statement password hints" ON public.statement_password_hints;
CREATE POLICY "Users can view own statement password hints" ON public.statement_password_hints
  FOR SELECT TO authenticated USING ((select auth.uid())::text = user_id);
CREATE POLICY "Users can insert own statement password hints" ON public.statement_password_hints
  FOR INSERT TO authenticated WITH CHECK ((select auth.uid())::text = user_id);
CREATE POLICY "Users can update own statement password hints" ON public.statement_password_hints
  FOR UPDATE TO authenticated USING ((select auth.uid())::text = user_id) WITH CHECK ((select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can view own statement attachment jobs" ON public.statement_attachment_jobs;
CREATE POLICY "Users can view own statement attachment jobs" ON public.statement_attachment_jobs
  FOR SELECT TO authenticated USING ((select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can view own automation jobs" ON public.automation_jobs;
DROP POLICY IF EXISTS "Users can insert own automation jobs" ON public.automation_jobs;
DROP POLICY IF EXISTS "Users can update own automation jobs" ON public.automation_jobs;
DROP POLICY IF EXISTS "Users can delete own automation jobs" ON public.automation_jobs;
CREATE POLICY "Users can view own automation jobs" ON public.automation_jobs
  FOR SELECT TO authenticated USING ((select auth.uid())::text = user_id);
CREATE POLICY "Users can insert own automation jobs" ON public.automation_jobs
  FOR INSERT TO authenticated WITH CHECK ((select auth.uid())::text = user_id);
CREATE POLICY "Users can update own automation jobs" ON public.automation_jobs
  FOR UPDATE TO authenticated USING ((select auth.uid())::text = user_id) WITH CHECK ((select auth.uid())::text = user_id);

-- ----------------------------------------------------------------------------
-- 7. DROP REDUNDANT DUPLICATE INDEX ON automation_jobs
-- ----------------------------------------------------------------------------
DROP INDEX IF EXISTS public.idx_automation_jobs_created;

COMMIT;
