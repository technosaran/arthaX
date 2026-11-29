-- ============================================================================
-- Migration: 20261130000000_atomic_recurring_execution.sql
-- Description: Guarantees database-level exactly-once execution and atomic
--              schedule advancement for recurring transaction rules.
-- ============================================================================

BEGIN;

ALTER TABLE public.recurring_rules
  ADD COLUMN IF NOT EXISTS last_run_at timestamptz NULL;

CREATE TABLE IF NOT EXISTS public.recurring_rule_executions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  recurring_rule_id uuid NOT NULL REFERENCES public.recurring_rules(id) ON DELETE CASCADE,
  user_id text NOT NULL,
  scheduled_date date NOT NULL,
  ledger_id uuid NULL,
  status text NOT NULL DEFAULT 'EXECUTED' CHECK (status IN ('EXECUTED', 'SKIPPED', 'FAILED')),
  created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
  CONSTRAINT uq_recurring_rule_occurrence UNIQUE (recurring_rule_id, scheduled_date)
);

CREATE INDEX IF NOT EXISTS idx_recurring_rule_executions_user
  ON public.recurring_rule_executions(user_id, scheduled_date DESC);

ALTER TABLE public.recurring_rule_executions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own recurring rule executions" ON public.recurring_rule_executions;
CREATE POLICY "Users can view own recurring rule executions"
  ON public.recurring_rule_executions
  FOR SELECT TO authenticated
  USING (auth.uid()::text = user_id);

CREATE OR REPLACE FUNCTION public.fn_execute_recurring_rule_atomic(
  p_recurring_rule_id uuid,
  p_user_id text,
  p_scheduled_date date,
  p_next_run_date date,
  p_title text,
  p_flow_type text,
  p_amount numeric,
  p_category text,
  p_frequency text DEFAULT 'monthly',
  p_account_id uuid DEFAULT NULL,
  p_notes text DEFAULT 'Automatically recorded via ArthaX Recurring Automation',
  p_tags text[] DEFAULT ARRAY['recurring', 'automated']
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_role text := public.fn_get_caller_role();
  v_rule_id uuid;
  v_exec_id uuid;
  v_ledger_id uuid;
  v_acc_name text := NULL;
  v_old_balance numeric := 0;
  v_new_balance numeric := 0;
  v_acc_classification text := 'asset';
  v_norm_flow text := lower(trim(coalesce(p_flow_type, 'expense')));
BEGIN
  IF v_caller_role <> 'service_role' AND (auth.uid() IS NULL OR auth.uid()::text <> p_user_id) THEN
    RAISE EXCEPTION 'Access denied: caller is not authorized for user %.', p_user_id;
  END IF;

  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'Recurring rule amount must be strictly greater than zero.';
  END IF;

  IF v_norm_flow NOT IN ('expense', 'income') THEN
    RAISE EXCEPTION 'Unsupported recurring rule flow_type: %.', p_flow_type;
  END IF;

  -- 1. Lock recurring rule row for update
  SELECT id INTO v_rule_id
  FROM public.recurring_rules
  WHERE id = p_recurring_rule_id AND user_id = p_user_id AND is_active = true
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('executed', false, 'already_executed', false, 'reason', 'RULE_NOT_ACTIVE_OR_MISSING');
  END IF;

  -- 2. Claim unique occurrence (recurring_rule_id, scheduled_date) atomically inside this DB transaction
  INSERT INTO public.recurring_rule_executions (
    recurring_rule_id, user_id, scheduled_date, status
  )
  VALUES (
    p_recurring_rule_id, p_user_id, p_scheduled_date, 'EXECUTED'
  )
  ON CONFLICT (recurring_rule_id, scheduled_date) DO NOTHING
  RETURNING id INTO v_exec_id;

  IF v_exec_id IS NULL THEN
    -- Already executed previously; ensure next_run_date does not stay stale behind p_next_run_date
    UPDATE public.recurring_rules
    SET next_run_date = GREATEST(next_run_date, p_next_run_date)
    WHERE id = p_recurring_rule_id AND user_id = p_user_id;

    RETURN jsonb_build_object('executed', false, 'already_executed', true);
  END IF;

  -- 3. Lock & update linked account balance atomically
  IF p_account_id IS NOT NULL THEN
    SELECT name, balance, classification
    INTO v_acc_name, v_old_balance, v_acc_classification
    FROM public.accounts
    WHERE id = p_account_id AND user_id = p_user_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Account % not found or unauthorized for user %.', p_account_id, p_user_id;
    END IF;

    IF v_norm_flow = 'expense' THEN
      IF v_acc_classification = 'liability' THEN
        v_new_balance := round((v_old_balance + p_amount)::numeric, 2);
      ELSE
        v_new_balance := round((v_old_balance - p_amount)::numeric, 2);
      END IF;
    ELSE
      IF v_acc_classification = 'liability' THEN
        v_new_balance := round((v_old_balance - p_amount)::numeric, 2);
      ELSE
        v_new_balance := round((v_old_balance + p_amount)::numeric, 2);
      END IF;
    END IF;

    UPDATE public.accounts
    SET balance = v_new_balance
    WHERE id = p_account_id AND user_id = p_user_id;
  END IF;

  -- 4. Record ledger transaction
  IF v_norm_flow = 'expense' THEN
    INSERT INTO public.expenses (
      user_id, title, amount, category, account_id, expense_date, notes, tags
    )
    VALUES (
      p_user_id, trim(p_title), round(p_amount::numeric, 2), p_category, p_account_id, p_scheduled_date, p_notes, p_tags
    )
    RETURNING id INTO v_ledger_id;
  ELSE
    INSERT INTO public.income (
      user_id, title, amount, category, frequency, account_id, received_date, notes, tags
    )
    VALUES (
      p_user_id, trim(p_title), round(p_amount::numeric, 2), p_category, coalesce(p_frequency, 'monthly'), p_account_id, p_scheduled_date, p_notes, p_tags
    )
    RETURNING id INTO v_ledger_id;
  END IF;

  -- 5. Link ledger_id to execution record and advance recurring_rules schedule atomically
  UPDATE public.recurring_rule_executions
  SET ledger_id = v_ledger_id
  WHERE id = v_exec_id;

  UPDATE public.recurring_rules
  SET
    next_run_date = p_next_run_date,
    last_run_date = p_scheduled_date,
    last_run_at = timezone('utc'::text, now())
  WHERE id = p_recurring_rule_id AND user_id = p_user_id;

  -- 6. Append financial audit log
  INSERT INTO public.financial_audit_logs (
    user_id, entity_type, entity_id, action, delta_amount, new_state
  )
  VALUES (
    p_user_id,
    v_norm_flow,
    v_ledger_id,
    'CREATE',
    CASE WHEN v_norm_flow = 'expense' THEN -p_amount ELSE p_amount END,
    jsonb_build_object(
      'title', p_title,
      'amount', p_amount,
      'account', v_acc_name,
      'new_balance', v_new_balance,
      'recurring_rule_id', p_recurring_rule_id,
      'scheduled_date', p_scheduled_date
    )
  );

  RETURN jsonb_build_object(
    'executed', true,
    'already_executed', false,
    'ledger_id', v_ledger_id,
    'execution_id', v_exec_id,
    'account_id', p_account_id,
    'new_balance', v_new_balance,
    'next_run_date', p_next_run_date
  );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_execute_recurring_rule_atomic(uuid, text, date, date, text, text, numeric, text, text, uuid, text, text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fn_execute_recurring_rule_atomic(uuid, text, date, date, text, text, numeric, text, text, uuid, text, text[]) FROM anon;
GRANT EXECUTE ON FUNCTION public.fn_execute_recurring_rule_atomic(uuid, text, date, date, text, text, numeric, text, text, uuid, text, text[]) TO authenticated, service_role;

COMMIT;
