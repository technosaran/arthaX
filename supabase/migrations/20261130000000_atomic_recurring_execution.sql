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

DROP FUNCTION IF EXISTS public.fn_execute_recurring_rule_atomic(uuid, text, date, date, text, text, numeric, text, text, uuid, text, text[]);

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
  p_tags text[] DEFAULT ARRAY['recurring', 'automated'],
  p_to_account_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_role text := public.fn_get_caller_role();
  v_rule record;
  v_exec_id uuid;
  v_ledger_id uuid;
  v_acc_name text := NULL;
  v_old_balance numeric := 0;
  v_new_balance numeric := 0;
  v_acc_classification text := 'asset';
  v_to_old_balance numeric := 0;
  v_to_new_balance numeric := 0;
  v_to_acc_classification text := 'asset';
  v_effective_flow text;
  v_from_acc_id uuid;
  v_to_acc_id uuid;
  v_lock_first uuid;
  v_lock_second uuid;
BEGIN
  IF v_caller_role <> 'service_role' AND (auth.uid() IS NULL OR auth.uid()::text <> p_user_id) THEN
    RAISE EXCEPTION 'Access denied: caller is not authorized for user %.', p_user_id;
  END IF;

  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'Recurring rule amount must be strictly greater than zero.';
  END IF;

  -- 1. Lock recurring rule row for update and validate active state & authoritative columns
  SELECT id, transaction_type, from_account_id, to_account_id, is_active
  INTO v_rule
  FROM public.recurring_rules
  WHERE id = p_recurring_rule_id AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND OR v_rule.is_active IS NOT TRUE THEN
    RETURN jsonb_build_object('executed', false, 'already_executed', false, 'reason', 'RULE_NOT_ACTIVE_OR_MISSING');
  END IF;

  v_effective_flow := lower(trim(coalesce(nullif(p_flow_type, ''), v_rule.transaction_type, 'expense')));
  IF v_effective_flow NOT IN ('expense', 'income', 'transfer') THEN
    RAISE EXCEPTION 'Unsupported recurring rule transaction_type/flow_type: %.', v_effective_flow;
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
    -- Already executed previously; ensure next_run_date is never left behind scheduled_date
    UPDATE public.recurring_rules
    SET next_run_date = GREATEST(next_run_date, p_next_run_date)
    WHERE id = p_recurring_rule_id AND user_id = p_user_id AND next_run_date <= p_scheduled_date;

    RETURN jsonb_build_object('executed', false, 'already_executed', true);
  END IF;

  -- 3. Lock & update linked account balance(s) atomically + insert ledger entry
  IF v_effective_flow = 'transfer' THEN
    v_from_acc_id := coalesce(p_account_id, v_rule.from_account_id);
    v_to_acc_id := coalesce(p_to_account_id, v_rule.to_account_id);

    IF v_from_acc_id IS NULL OR v_to_acc_id IS NULL THEN
      RAISE EXCEPTION 'Recurring transfer rule % requires both from_account_id and to_account_id.', p_recurring_rule_id;
    END IF;
    IF v_from_acc_id = v_to_acc_id THEN
      RAISE EXCEPTION 'Recurring transfer source and destination accounts must differ.';
    END IF;

    -- Lock accounts in deterministic UUID order to prevent deadlocks
    IF v_from_acc_id < v_to_acc_id THEN
      v_lock_first := v_from_acc_id;
      v_lock_second := v_to_acc_id;
    ELSE
      v_lock_first := v_to_acc_id;
      v_lock_second := v_from_acc_id;
    END IF;

    PERFORM id FROM public.accounts WHERE id = v_lock_first AND user_id = p_user_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Account % not found or unauthorized for user %.', v_lock_first, p_user_id;
    END IF;
    PERFORM id FROM public.accounts WHERE id = v_lock_second AND user_id = p_user_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Account % not found or unauthorized for user %.', v_lock_second, p_user_id;
    END IF;

    SELECT name, balance, classification INTO v_acc_name, v_old_balance, v_acc_classification
    FROM public.accounts WHERE id = v_from_acc_id AND user_id = p_user_id;

    SELECT balance, classification INTO v_to_old_balance, v_to_acc_classification
    FROM public.accounts WHERE id = v_to_acc_id AND user_id = p_user_id;

    IF v_acc_classification = 'liability' THEN
      v_new_balance := round((v_old_balance + p_amount)::numeric, 2);
    ELSE
      v_new_balance := round((v_old_balance - p_amount)::numeric, 2);
    END IF;

    IF v_to_acc_classification = 'liability' THEN
      v_to_new_balance := round((v_to_old_balance - p_amount)::numeric, 2);
    ELSE
      v_to_new_balance := round((v_to_old_balance + p_amount)::numeric, 2);
    END IF;

    UPDATE public.accounts SET balance = v_new_balance WHERE id = v_from_acc_id AND user_id = p_user_id;
    UPDATE public.accounts SET balance = v_to_new_balance WHERE id = v_to_acc_id AND user_id = p_user_id;

    INSERT INTO public.transfers (
      user_id, from_account_id, to_account_id, amount, currency, transfer_date, notes
    )
    VALUES (
      p_user_id, v_from_acc_id, v_to_acc_id, round(p_amount::numeric, 2), 'INR', p_scheduled_date,
      coalesce(p_notes, trim(p_title))
    )
    RETURNING id INTO v_ledger_id;
  ELSIF v_effective_flow = 'expense' THEN
    v_from_acc_id := coalesce(p_account_id, v_rule.from_account_id, v_rule.to_account_id);
    IF v_from_acc_id IS NOT NULL THEN
      SELECT name, balance, classification
      INTO v_acc_name, v_old_balance, v_acc_classification
      FROM public.accounts
      WHERE id = v_from_acc_id AND user_id = p_user_id
      FOR UPDATE;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'Account % not found or unauthorized for user %.', v_from_acc_id, p_user_id;
      END IF;

      IF v_acc_classification = 'liability' THEN
        v_new_balance := round((v_old_balance + p_amount)::numeric, 2);
      ELSE
        v_new_balance := round((v_old_balance - p_amount)::numeric, 2);
      END IF;

      UPDATE public.accounts
      SET balance = v_new_balance
      WHERE id = v_from_acc_id AND user_id = p_user_id;
    END IF;

    INSERT INTO public.expenses (
      user_id, title, amount, category, account_id, expense_date, notes, tags, transaction_type, recurring_rule_id
    )
    VALUES (
      p_user_id, trim(p_title), round(p_amount::numeric, 2), p_category, v_from_acc_id, p_scheduled_date, p_notes, p_tags, 'expense', p_recurring_rule_id
    )
    RETURNING id INTO v_ledger_id;
  ELSE
    v_to_acc_id := coalesce(p_to_account_id, p_account_id, v_rule.to_account_id, v_rule.from_account_id);
    IF v_to_acc_id IS NOT NULL THEN
      SELECT name, balance, classification
      INTO v_acc_name, v_old_balance, v_acc_classification
      FROM public.accounts
      WHERE id = v_to_acc_id AND user_id = p_user_id
      FOR UPDATE;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'Account % not found or unauthorized for user %.', v_to_acc_id, p_user_id;
      END IF;

      IF v_acc_classification = 'liability' THEN
        v_new_balance := round((v_old_balance - p_amount)::numeric, 2);
      ELSE
        v_new_balance := round((v_old_balance + p_amount)::numeric, 2);
      END IF;

      UPDATE public.accounts
      SET balance = v_new_balance
      WHERE id = v_to_acc_id AND user_id = p_user_id;
    END IF;

    INSERT INTO public.income (
      user_id, title, amount, category, frequency, account_id, received_date, notes, tags, transaction_type, recurring_rule_id
    )
    VALUES (
      p_user_id, trim(p_title), round(p_amount::numeric, 2), p_category, coalesce(p_frequency, 'monthly'), v_to_acc_id, p_scheduled_date, p_notes, p_tags, 'income', p_recurring_rule_id
    )
    RETURNING id INTO v_ledger_id;
  END IF;

  -- 4. Link ledger_id to execution record and advance recurring_rules schedule atomically
  UPDATE public.recurring_rule_executions
  SET ledger_id = v_ledger_id
  WHERE id = v_exec_id;

  UPDATE public.recurring_rules
  SET
    next_run_date = p_next_run_date,
    last_run_date = p_scheduled_date,
    last_run_at = timezone('utc'::text, now())
  WHERE id = p_recurring_rule_id AND user_id = p_user_id;

  -- 5. Append financial audit log
  INSERT INTO public.financial_audit_logs (
    user_id, entity_type, entity_id, action, delta_amount, new_state
  )
  VALUES (
    p_user_id,
    v_effective_flow,
    v_ledger_id,
    'CREATE',
    CASE WHEN v_effective_flow = 'expense' THEN -p_amount ELSE p_amount END,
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
    'account_id', coalesce(v_from_acc_id, v_to_acc_id),
    'new_balance', v_new_balance,
    'next_run_date', p_next_run_date
  );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_execute_recurring_rule_atomic(uuid, text, date, date, text, text, numeric, text, text, uuid, text, text[], uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fn_execute_recurring_rule_atomic(uuid, text, date, date, text, text, numeric, text, text, uuid, text, text[], uuid) FROM anon;
GRANT EXECUTE ON FUNCTION public.fn_execute_recurring_rule_atomic(uuid, text, date, date, text, text, numeric, text, text, uuid, text, text[], uuid) TO authenticated, service_role;

COMMIT;
