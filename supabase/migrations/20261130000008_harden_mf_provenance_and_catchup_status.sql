-- ============================================================================
-- Migration: 20261130000008_harden_mf_provenance_and_catchup_status.sql
-- Description:
--   1. Adds tamper-resistant metadata provenance columns and trigger on
--      public.mutual_fund_holdings so non-service callers can never self-attest
--      AMFI_VERIFIED / RTA_VERIFIED status or spoof verification metadata.
--   2. Enhances fn_execute_recurring_rule_atomic to report catchup_remaining
--      and catchup_hops whenever overdue catch-up hits the 400-hop ceiling.
-- ============================================================================

BEGIN;

-- 1. Mutual Fund Provenance Columns & Server-Only Verification Guard
ALTER TABLE public.mutual_fund_holdings
  ADD COLUMN IF NOT EXISTS verified_by text NULL,
  ADD COLUMN IF NOT EXISTS verified_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS provenance_record jsonb NULL;

CREATE OR REPLACE FUNCTION public.fn_guard_mf_provenance()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_role text := public.fn_get_caller_role();
BEGIN
  IF v_role <> 'service_role' THEN
    IF TG_OP = 'INSERT' THEN
      IF NEW.classification_source IN ('AMFI_VERIFIED', 'RTA_VERIFIED')
         OR NEW.verified_at IS NOT NULL
         OR upper(coalesce(NEW.verified_by, '')) NOT IN ('', 'USER')
      THEN
        NEW.classification_source := 'USER_DECLARED';
        NEW.verified_by := 'USER';
        NEW.verified_at := NULL;
        NEW.provenance_record := NULL;
      END IF;
    ELSIF TG_OP = 'UPDATE' THEN
      IF NEW.category IS DISTINCT FROM OLD.category THEN
        NEW.classification_source := 'USER_DECLARED';
        NEW.verified_by := 'USER';
        NEW.verified_at := NULL;
        NEW.provenance_record := NULL;
      ELSIF (NEW.classification_source IS DISTINCT FROM OLD.classification_source AND NEW.classification_source IN ('AMFI_VERIFIED', 'RTA_VERIFIED'))
         OR (NEW.verified_by IS DISTINCT FROM OLD.verified_by)
         OR (NEW.verified_at IS DISTINCT FROM OLD.verified_at AND NEW.verified_at IS NOT NULL)
         OR (NEW.provenance_record IS DISTINCT FROM OLD.provenance_record AND NEW.provenance_record IS NOT NULL)
      THEN
        NEW.classification_source := 'USER_DECLARED';
        NEW.verified_by := 'USER';
        NEW.verified_at := NULL;
        NEW.provenance_record := NULL;
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_mf_provenance ON public.mutual_fund_holdings;
CREATE TRIGGER trg_guard_mf_provenance
  BEFORE INSERT OR UPDATE ON public.mutual_fund_holdings
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_guard_mf_provenance();

-- 2. Recurring Execution Catch-up Remaining Telemetry
CREATE OR REPLACE FUNCTION public.fn_execute_recurring_rule_atomic(
  p_recurring_rule_id uuid,
  p_user_id text,
  p_scheduled_date date DEFAULT NULL,
  p_tags text[] DEFAULT ARRAY['recurring', 'automated']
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
  v_ist_today date := (timezone('Asia/Kolkata', now()))::date;
  v_effective_scheduled date;
  v_effective_next date;
  v_effective_flow text;
  v_effective_title text;
  v_effective_notes text;
  v_effective_category text;
  v_effective_frequency text;
  v_amount numeric(14, 2);
  v_months_to_add integer := 1;
  v_step_base date;
  v_target_month_start date;
  v_target_day integer;
  v_days_in_month integer;
  v_hops integer := 0;
  v_catchup_remaining boolean := false;
  v_acc_name text := NULL;
  v_old_balance numeric := 0;
  v_new_balance numeric := 0;
  v_acc_classification text := 'asset';
  v_to_old_balance numeric := 0;
  v_to_new_balance numeric := 0;
  v_to_acc_classification text := 'asset';
  v_from_acc_id uuid;
  v_to_acc_id uuid;
  v_lock_first uuid;
  v_lock_second uuid;
BEGIN
  IF p_user_id IS NULL OR trim(p_user_id) = '' OR p_user_id = 'default_user' THEN
    RAISE EXCEPTION 'Invalid user_id parameter for recurring rule execution.'
      USING ERRCODE = '22023';
  END IF;

  IF v_caller_role <> 'service_role' AND (auth.uid() IS NULL OR auth.uid()::text <> p_user_id) THEN
    RAISE EXCEPTION 'Access denied: caller is not authorized for user %.', p_user_id
      USING ERRCODE = '42501';
  END IF;

  SELECT
    id, title, transaction_type, amount, category, frequency,
    from_account_id, to_account_id, notes, next_run_date, is_active
  INTO v_rule
  FROM public.recurring_rules
  WHERE id = p_recurring_rule_id AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND OR v_rule.is_active IS NOT TRUE THEN
    RETURN jsonb_build_object(
      'executed', false,
      'already_executed', false,
      'reason', 'RULE_NOT_ACTIVE_OR_MISSING'
    );
  END IF;

  IF p_scheduled_date IS NOT NULL AND EXISTS (
    SELECT 1
    FROM public.recurring_rule_executions
    WHERE recurring_rule_id = p_recurring_rule_id
      AND scheduled_date = p_scheduled_date
  ) THEN
    RETURN jsonb_build_object('executed', false, 'already_executed', true);
  END IF;

  IF v_rule.amount IS NULL OR v_rule.amount <= 0 THEN
    RAISE EXCEPTION 'Stored recurring rule amount must be strictly greater than zero.'
      USING ERRCODE = '22023';
  END IF;
  v_amount := round(v_rule.amount::numeric, 2);

  v_effective_flow := lower(trim(coalesce(v_rule.transaction_type, '')));
  IF v_effective_flow NOT IN ('expense', 'income', 'transfer') THEN
    RAISE EXCEPTION 'Unsupported stored recurring rule transaction_type: %.', v_effective_flow
      USING ERRCODE = '22023';
  END IF;

  IF p_scheduled_date IS NOT NULL AND p_scheduled_date <> v_rule.next_run_date THEN
    RAISE EXCEPTION 'Scheduled date % does not match authoritative next_run_date %.', p_scheduled_date, v_rule.next_run_date
      USING ERRCODE = '22023';
  END IF;
  v_effective_scheduled := v_rule.next_run_date;

  IF v_effective_scheduled > v_ist_today THEN
    RETURN jsonb_build_object(
      'executed', false,
      'already_executed', false,
      'reason', 'RULE_NOT_YET_DUE'
    );
  END IF;

  v_effective_title := coalesce(nullif(trim(v_rule.title), ''), 'Recurring Transaction') || ' (Auto)';
  v_effective_notes := coalesce(nullif(trim(v_rule.notes), ''), 'Automatically recorded via ArthaX Recurring Automation');
  v_effective_category := coalesce(nullif(trim(v_rule.category), ''), 'Other');
  v_effective_frequency := lower(trim(coalesce(nullif(v_rule.frequency, ''), 'monthly')));

  v_effective_next := v_effective_scheduled;
  LOOP
    IF v_effective_frequency = 'daily' THEN
      v_effective_next := v_effective_next + 1;
    ELSIF v_effective_frequency = 'weekly' THEN
      v_effective_next := v_effective_next + 7;
    ELSIF v_effective_frequency IN ('biweekly', 'fortnightly') THEN
      v_effective_next := v_effective_next + 14;
    ELSE
      IF v_effective_frequency = 'quarterly' THEN
        v_months_to_add := 3;
      ELSIF v_effective_frequency IN ('half-yearly', 'semi-annual') THEN
        v_months_to_add := 6;
      ELSIF v_effective_frequency IN ('yearly', 'annual', 'annually') THEN
        v_months_to_add := 12;
      ELSE
        v_months_to_add := 1;
      END IF;
      v_step_base := v_effective_next;
      v_target_day := EXTRACT(DAY FROM v_step_base)::integer;
      v_target_month_start := (date_trunc('month', v_step_base)::date + make_interval(months => v_months_to_add));
      v_days_in_month := EXTRACT(DAY FROM (date_trunc('month', v_target_month_start) + interval '1 month - 1 day'))::integer;
      v_effective_next := (v_target_month_start + (LEAST(v_target_day, v_days_in_month) - 1));
    END IF;
    v_hops := v_hops + 1;
    EXIT WHEN v_effective_next > v_ist_today OR v_hops >= 400;
  END LOOP;

  v_catchup_remaining := (v_effective_next <= v_ist_today);

  INSERT INTO public.recurring_rule_executions (
    recurring_rule_id, user_id, scheduled_date, status
  )
  VALUES (
    p_recurring_rule_id, p_user_id, v_effective_scheduled, 'EXECUTED'
  )
  ON CONFLICT (recurring_rule_id, scheduled_date) DO NOTHING
  RETURNING id INTO v_exec_id;

  IF v_exec_id IS NULL THEN
    UPDATE public.recurring_rules
    SET next_run_date = GREATEST(next_run_date, v_effective_next)
    WHERE id = p_recurring_rule_id AND user_id = p_user_id AND next_run_date <= v_effective_scheduled;

    RETURN jsonb_build_object(
      'executed', false,
      'already_executed', true,
      'catchup_remaining', v_catchup_remaining
    );
  END IF;

  IF v_effective_flow = 'transfer' THEN
    v_from_acc_id := v_rule.from_account_id;
    v_to_acc_id := v_rule.to_account_id;

    IF v_from_acc_id IS NULL OR v_to_acc_id IS NULL THEN
      RAISE EXCEPTION 'Recurring transfer rule % requires both from_account_id and to_account_id.', p_recurring_rule_id;
    END IF;
    IF v_from_acc_id = v_to_acc_id THEN
      RAISE EXCEPTION 'Recurring transfer source and destination accounts must differ.';
    END IF;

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
      v_new_balance := round((v_old_balance + v_amount)::numeric, 2);
    ELSE
      v_new_balance := round((v_old_balance - v_amount)::numeric, 2);
    END IF;

    IF v_to_acc_classification = 'liability' THEN
      v_to_new_balance := round((v_to_old_balance - v_amount)::numeric, 2);
    ELSE
      v_to_new_balance := round((v_to_old_balance + v_amount)::numeric, 2);
    END IF;

    UPDATE public.accounts SET balance = v_new_balance WHERE id = v_from_acc_id AND user_id = p_user_id;
    UPDATE public.accounts SET balance = v_to_new_balance WHERE id = v_to_acc_id AND user_id = p_user_id;

    INSERT INTO public.transfers (
      user_id, from_account_id, to_account_id, amount, currency, transfer_date, notes
    )
    VALUES (
      p_user_id, v_from_acc_id, v_to_acc_id, v_amount, 'INR', v_effective_scheduled, v_effective_notes
    )
    RETURNING id INTO v_ledger_id;
  ELSIF v_effective_flow = 'expense' THEN
    v_from_acc_id := coalesce(v_rule.from_account_id, v_rule.to_account_id);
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
        v_new_balance := round((v_old_balance + v_amount)::numeric, 2);
      ELSE
        v_new_balance := round((v_old_balance - v_amount)::numeric, 2);
      END IF;

      UPDATE public.accounts
      SET balance = v_new_balance
      WHERE id = v_from_acc_id AND user_id = p_user_id;
    END IF;

    INSERT INTO public.expenses (
      user_id, title, amount, category, account_id, expense_date, notes, tags, transaction_type, recurring_rule_id
    )
    VALUES (
      p_user_id, v_effective_title, v_amount, v_effective_category, v_from_acc_id, v_effective_scheduled, v_effective_notes, coalesce(p_tags, ARRAY['recurring', 'automated']), 'expense', p_recurring_rule_id
    )
    RETURNING id INTO v_ledger_id;
  ELSE
    v_to_acc_id := coalesce(v_rule.to_account_id, v_rule.from_account_id);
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
        v_new_balance := round((v_old_balance - v_amount)::numeric, 2);
      ELSE
        v_new_balance := round((v_old_balance + v_amount)::numeric, 2);
      END IF;

      UPDATE public.accounts
      SET balance = v_new_balance
      WHERE id = v_to_acc_id AND user_id = p_user_id;
    END IF;

    INSERT INTO public.income (
      user_id, title, amount, category, frequency, account_id, received_date, notes, tags, transaction_type, recurring_rule_id
    )
    VALUES (
      p_user_id, v_effective_title, v_amount, v_effective_category, v_effective_frequency, v_to_acc_id, v_effective_scheduled, v_effective_notes, coalesce(p_tags, ARRAY['recurring', 'automated']), 'income', p_recurring_rule_id
    )
    RETURNING id INTO v_ledger_id;
  END IF;

  UPDATE public.recurring_rule_executions
  SET ledger_id = v_ledger_id
  WHERE id = v_exec_id;

  UPDATE public.recurring_rules
  SET
    next_run_date = v_effective_next,
    last_run_date = v_effective_scheduled,
    last_run_at = timezone('utc'::text, now())
  WHERE id = p_recurring_rule_id AND user_id = p_user_id;

  INSERT INTO public.financial_audit_logs (
    user_id, entity_type, entity_id, action, delta_amount, new_state
  )
  VALUES (
    p_user_id,
    v_effective_flow,
    v_ledger_id,
    'CREATE',
    CASE WHEN v_effective_flow = 'expense' THEN -v_amount ELSE v_amount END,
    jsonb_build_object(
      'title', v_effective_title,
      'amount', v_amount,
      'account', v_acc_name,
      'new_balance', v_new_balance,
      'recurring_rule_id', p_recurring_rule_id,
      'scheduled_date', v_effective_scheduled,
      'next_run_date', v_effective_next,
      'catchup_remaining', v_catchup_remaining,
      'catchup_hops', v_hops
    )
  );

  RETURN jsonb_build_object(
    'executed', true,
    'already_executed', false,
    'ledger_id', v_ledger_id,
    'execution_id', v_exec_id,
    'account_id', coalesce(v_from_acc_id, v_to_acc_id),
    'amount', v_amount,
    'flow_type', v_effective_flow,
    'new_balance', v_new_balance,
    'next_run_date', v_effective_next,
    'catchup_remaining', v_catchup_remaining,
    'catchup_hops', v_hops
  );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_execute_recurring_rule_atomic(uuid, text, date, text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fn_execute_recurring_rule_atomic(uuid, text, date, text[]) FROM anon;
GRANT EXECUTE ON FUNCTION public.fn_execute_recurring_rule_atomic(uuid, text, date, text[]) TO authenticated, service_role;

COMMIT;
