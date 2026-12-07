-- ============================================================================
-- MIGRATION: Backend Scalability Hardening (Indexes, Deadlock-Safe Locking,
--            Outbox Enqueue RPC & Operational Table Pruning)
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. MISSING HOT-PATH PARTIAL & COMPOSITE INDEXES + REDUNDANT INDEX CLEANUP
-- ----------------------------------------------------------------------------

-- canonical_transactions: accelerate unmatched transfer reconciliation self-joins & pending ledger sync
DO $$
BEGIN
  IF to_regclass('public.canonical_transactions') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_canonical_tx_unmatched_transfer
      ON public.canonical_transactions(user_id, direction, amount, transaction_date DESC)
      WHERE transfer_counterpart_id IS NULL;
  END IF;
END $$;

-- expenses & income: accelerate unlinked statement deduplication & drop exact duplicate indexes
DO $$
BEGIN
  IF to_regclass('public.expenses') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_expenses_unlinked_canon
      ON public.expenses(user_id, expense_date DESC)
      WHERE canonical_transaction_id IS NULL;
    DROP INDEX IF EXISTS public.idx_expenses_user_date;
  END IF;

  IF to_regclass('public.income') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_income_unlinked_canon
      ON public.income(user_id, received_date DESC)
      WHERE canonical_transaction_id IS NULL;
    DROP INDEX IF EXISTS public.idx_income_user_date;
  END IF;
END $$;

-- bank_statements: accelerate period_end conflict & latest reconciled statement lookups
DO $$
BEGIN
  IF to_regclass('public.bank_statements') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_bank_statements_reconciled_period
      ON public.bank_statements(user_id, account_id, period_end DESC)
      WHERE reconciliation_status = 'RECONCILED';
  END IF;
END $$;

-- automation_jobs & gmail_integrations: eliminate full-table scans during global cron sweeps
DO $$
BEGIN
  IF to_regclass('public.automation_jobs') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'automation_jobs' AND column_name = 'started_at')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'automation_jobs' AND column_name = 'status') THEN
    CREATE INDEX IF NOT EXISTS idx_automation_jobs_running_started
      ON public.automation_jobs(started_at)
      WHERE status = 'RUNNING';
  END IF;

  IF to_regclass('public.gmail_integrations') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'gmail_integrations' AND column_name = 'sync_status')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'gmail_integrations' AND column_name = 'last_sync_at') THEN
    CREATE INDEX IF NOT EXISTS idx_gmail_integrations_active
      ON public.gmail_integrations(sync_status, last_sync_at)
      WHERE sync_status <> 'DISCONNECTED';
  END IF;
END $$;

-- recurring_rules: optimize active-rule due sweeps and per-user queries
DO $$
BEGIN
  IF to_regclass('public.recurring_rules') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'recurring_rules' AND column_name = 'next_run_date') THEN
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'recurring_rules' AND column_name = 'is_active') THEN
      CREATE INDEX IF NOT EXISTS idx_recurring_rules_due_active
        ON public.recurring_rules(next_run_date, user_id)
        WHERE is_active = true;
    END IF;
    CREATE INDEX IF NOT EXISTS idx_recurring_rules_user_next
      ON public.recurring_rules(user_id, next_run_date);
  END IF;
END $$;

-- investment holdings & transactions: statement FK indexes, bond date index, quarantine filter, dedup cleanup
DO $$
BEGIN
  IF to_regclass('public.stock_transactions') IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'stock_transactions' AND column_name = 'statement_id') THEN
      CREATE INDEX IF NOT EXISTS idx_stock_transactions_statement_id
        ON public.stock_transactions(statement_id)
        WHERE statement_id IS NOT NULL;
    END IF;
    DROP INDEX IF EXISTS public.idx_stock_transactions_user;
  END IF;

  IF to_regclass('public.mutual_fund_transactions') IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'mutual_fund_transactions' AND column_name = 'statement_id') THEN
      CREATE INDEX IF NOT EXISTS idx_mf_transactions_statement_id
        ON public.mutual_fund_transactions(statement_id)
        WHERE statement_id IS NOT NULL;
    END IF;
    DROP INDEX IF EXISTS public.idx_mf_transactions_user;
  END IF;

  IF to_regclass('public.bond_transactions') IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'bond_transactions' AND column_name = 'statement_id') THEN
      CREATE INDEX IF NOT EXISTS idx_bond_transactions_statement_id
        ON public.bond_transactions(statement_id)
        WHERE statement_id IS NOT NULL;
    END IF;
    CREATE INDEX IF NOT EXISTS idx_bond_transactions_user_date
      ON public.bond_transactions(user_id, transaction_date DESC);
  END IF;

  IF to_regclass('public.fno_trades') IS NOT NULL THEN
    DROP INDEX IF EXISTS public.idx_fno_trades_position;
  END IF;

  IF to_regclass('public.investment_statements') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_investment_statements_user_status
      ON public.investment_statements(user_id, import_status, created_at DESC);
  END IF;

  IF to_regclass('public.mutual_fund_holdings') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_mf_holdings_user_scheme_folio
      ON public.mutual_fund_holdings(user_id, scheme_code, folio_number);
  END IF;
END $$;

-- job_outbox: active dedup key + improved claim & stale-recovery indexes
DO $$
BEGIN
  IF to_regclass('public.job_outbox') IS NOT NULL THEN
    ALTER TABLE public.job_outbox ADD COLUMN IF NOT EXISTS dedup_key text;
    CREATE UNIQUE INDEX IF NOT EXISTS uq_job_outbox_active_dedup
      ON public.job_outbox(dedup_key)
      WHERE dedup_key IS NOT NULL AND status IN ('QUEUED', 'PROCESSING');
    CREATE INDEX IF NOT EXISTS idx_job_outbox_due_user
      ON public.job_outbox(scheduled_at, priority, user_id)
      WHERE status = 'QUEUED';
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'job_outbox' AND column_name = 'visibility_timeout') THEN
      CREATE INDEX IF NOT EXISTS idx_job_outbox_stale_null_vis
        ON public.job_outbox(updated_at)
        WHERE status = 'PROCESSING' AND visibility_timeout IS NULL;
    END IF;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 2. SERVICE-ROLE OUTBOX BATCH ENQUEUE & OPERATIONAL PRUNING RPCS
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.fn_enqueue_outbox_jobs(p_jobs jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_role text := public.fn_get_caller_role();
  v_item jsonb;
  v_user_id text;
  v_job_type text;
  v_payload jsonb;
  v_priority integer;
  v_dedup_key text;
  v_scheduled_at timestamptz;
  v_enqueued integer := 0;
  v_skipped integer := 0;
  v_inserted_id uuid;
BEGIN
  IF v_caller_role <> 'service_role' THEN
    RAISE EXCEPTION 'Unauthorized: fn_enqueue_outbox_jobs requires service_role.' USING ERRCODE = '42501';
  END IF;

  IF p_jobs IS NULL OR jsonb_typeof(p_jobs) <> 'array' THEN
    RETURN jsonb_build_object('enqueued', 0, 'skipped', 0);
  END IF;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_jobs) LOOP
    v_user_id := NULLIF(trim(coalesce(v_item->>'user_id', '')), '');
    v_job_type := NULLIF(trim(coalesce(v_item->>'job_type', '')), '');
    IF v_user_id IS NULL OR v_job_type IS NULL THEN
      v_skipped := v_skipped + 1;
      CONTINUE;
    END IF;

    v_payload := coalesce(v_item->'payload', '{}'::jsonb);
    v_priority := GREATEST(1, LEAST(10, coalesce((v_item->>'priority')::integer, 5)));
    v_dedup_key := NULLIF(trim(coalesce(v_item->>'dedup_key', '')), '');
    v_scheduled_at := coalesce((v_item->>'scheduled_at')::timestamptz, timezone('utc'::text, now()));

    v_inserted_id := NULL;
    IF v_dedup_key IS NOT NULL THEN
      INSERT INTO public.job_outbox (user_id, job_type, payload, priority, dedup_key, scheduled_at)
      VALUES (v_user_id, v_job_type, v_payload, v_priority, v_dedup_key, v_scheduled_at)
      ON CONFLICT (dedup_key) WHERE dedup_key IS NOT NULL AND status IN ('QUEUED', 'PROCESSING')
      DO NOTHING
      RETURNING id INTO v_inserted_id;
    ELSE
      INSERT INTO public.job_outbox (user_id, job_type, payload, priority, scheduled_at)
      VALUES (v_user_id, v_job_type, v_payload, v_priority, v_scheduled_at)
      RETURNING id INTO v_inserted_id;
    END IF;

    IF v_inserted_id IS NOT NULL THEN
      v_enqueued := v_enqueued + 1;
    ELSE
      v_skipped := v_skipped + 1;
    END IF;
  END LOOP;

  RETURN jsonb_build_object('enqueued', v_enqueued, 'skipped', v_skipped);
END;
$$;

REVOKE ALL ON FUNCTION public.fn_enqueue_outbox_jobs(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_enqueue_outbox_jobs(jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public.fn_prune_operational_tables(
  p_outbox_days integer DEFAULT 30,
  p_jobs_days integer DEFAULT 60,
  p_batch_limit integer DEFAULT 1000
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_role text := public.fn_get_caller_role();
  v_now timestamptz := timezone('utc'::text, now());
  v_lim integer := GREATEST(50, LEAST(5000, coalesce(p_batch_limit, 1000)));
  v_idemp_deleted integer := 0;
  v_nonces_deleted integer := 0;
  v_outbox_deleted integer := 0;
  v_jobs_deleted integer := 0;
BEGIN
  IF v_caller_role <> 'service_role' THEN
    RAISE EXCEPTION 'Unauthorized: fn_prune_operational_tables requires service_role.' USING ERRCODE = '42501';
  END IF;

  IF to_regclass('public.idempotency_keys') IS NOT NULL THEN
    WITH doomed AS (
      SELECT id FROM public.idempotency_keys
      WHERE expires_at IS NOT NULL AND expires_at < v_now
      LIMIT v_lim
    )
    DELETE FROM public.idempotency_keys k USING doomed d WHERE k.id = d.id;
    GET DIAGNOSTICS v_idemp_deleted = ROW_COUNT;
  END IF;

  IF to_regclass('public.oauth_state_nonces') IS NOT NULL THEN
    WITH doomed AS (
      SELECT id FROM public.oauth_state_nonces
      WHERE expires_at < (v_now - interval '1 day')
      LIMIT v_lim
    )
    DELETE FROM public.oauth_state_nonces n USING doomed d WHERE n.id = d.id;
    GET DIAGNOSTICS v_nonces_deleted = ROW_COUNT;
  END IF;

  IF to_regclass('public.job_outbox') IS NOT NULL THEN
    WITH doomed AS (
      SELECT id FROM public.job_outbox
      WHERE status IN ('COMPLETED', 'DEAD_LETTER')
        AND updated_at < (v_now - make_interval(days => GREATEST(1, p_outbox_days)))
      LIMIT v_lim
    )
    DELETE FROM public.job_outbox o USING doomed d WHERE o.id = d.id;
    GET DIAGNOSTICS v_outbox_deleted = ROW_COUNT;
  END IF;

  IF to_regclass('public.automation_jobs') IS NOT NULL THEN
    WITH doomed AS (
      SELECT id FROM public.automation_jobs
      WHERE status IN ('COMPLETED', 'FAILED', 'PARTIAL')
        AND created_at < (v_now - make_interval(days => GREATEST(7, p_jobs_days)))
      LIMIT v_lim
    )
    DELETE FROM public.automation_jobs a USING doomed d WHERE a.id = d.id;
    GET DIAGNOSTICS v_jobs_deleted = ROW_COUNT;
  END IF;

  RETURN jsonb_build_object(
    'idempotency_deleted', v_idemp_deleted,
    'nonces_deleted', v_nonces_deleted,
    'outbox_deleted', v_outbox_deleted,
    'automation_jobs_deleted', v_jobs_deleted
  );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_prune_operational_tables(integer, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_prune_operational_tables(integer, integer, integer) TO service_role;

-- ----------------------------------------------------------------------------
-- 3. DEADLOCK-SAFE DETERMINISTIC UUID LOCK ORDERING IN EXPENSE/INCOME UPDATES
-- ----------------------------------------------------------------------------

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
  v_first_acc_id uuid;
  v_second_acc_id uuid;
  v_net_delta numeric;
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

  SELECT * INTO v_old_rec
  FROM public.expenses
  WHERE id = p_expense_id AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Expense record % not found or unauthorized.', p_expense_id;
  END IF;

  -- Lock accounts in deterministic UUID order to eliminate cross-transaction deadlocks,
  -- and execute a single net update when the account_id is unchanged.
  IF v_old_rec.account_id IS NOT NULL AND p_account_id IS NOT NULL AND v_old_rec.account_id = p_account_id THEN
    SELECT * INTO v_new_acc
    FROM public.accounts
    WHERE id = p_account_id AND user_id = p_user_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Account % not found or unauthorized.', p_account_id;
    END IF;

    v_net_delta := round((p_amount - v_old_rec.amount)::numeric, 2);
    IF v_net_delta <> 0 THEN
      IF v_new_acc.classification = 'liability' THEN
        UPDATE public.accounts SET balance = round((balance + v_net_delta)::numeric, 2) WHERE id = p_account_id;
      ELSE
        UPDATE public.accounts SET balance = round((balance - v_net_delta)::numeric, 2) WHERE id = p_account_id;
      END IF;
    END IF;
  ELSE
    IF v_old_rec.account_id IS NOT NULL AND p_account_id IS NOT NULL THEN
      v_first_acc_id := LEAST(v_old_rec.account_id, p_account_id);
      v_second_acc_id := GREATEST(v_old_rec.account_id, p_account_id);
      PERFORM 1 FROM public.accounts WHERE id = v_first_acc_id AND user_id = p_user_id FOR UPDATE;
      PERFORM 1 FROM public.accounts WHERE id = v_second_acc_id AND user_id = p_user_id FOR UPDATE;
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

REVOKE ALL ON FUNCTION public.fn_update_expense_atomic(uuid, text, text, numeric, text, uuid, date, text, text[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_update_expense_atomic(uuid, text, text, numeric, text, uuid, date, text, text[]) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.fn_update_income_atomic(
  p_income_id uuid,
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
  v_old_rec record;
  v_old_acc record;
  v_new_acc record;
  v_first_acc_id uuid;
  v_second_acc_id uuid;
  v_net_delta numeric;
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

  SELECT * INTO v_old_rec
  FROM public.income
  WHERE id = p_income_id AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Income record % not found or unauthorized.', p_income_id USING ERRCODE = 'P0002';
  END IF;

  -- Lock accounts in deterministic UUID order to prevent deadlocks,
  -- and perform a single net update when account_id is unchanged.
  IF v_old_rec.account_id IS NOT NULL AND p_account_id IS NOT NULL AND v_old_rec.account_id = p_account_id THEN
    SELECT * INTO v_new_acc
    FROM public.accounts
    WHERE id = p_account_id AND user_id = p_user_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Account % not found or unauthorized.', p_account_id;
    END IF;

    v_net_delta := round((p_amount - v_old_rec.amount)::numeric, 2);
    IF v_net_delta <> 0 THEN
      IF v_new_acc.classification = 'liability' THEN
        UPDATE public.accounts SET balance = round((balance - v_net_delta)::numeric, 2) WHERE id = p_account_id;
      ELSE
        UPDATE public.accounts SET balance = round((balance + v_net_delta)::numeric, 2) WHERE id = p_account_id;
      END IF;
    END IF;
  ELSE
    IF v_old_rec.account_id IS NOT NULL AND p_account_id IS NOT NULL THEN
      v_first_acc_id := LEAST(v_old_rec.account_id, p_account_id);
      v_second_acc_id := GREATEST(v_old_rec.account_id, p_account_id);
      PERFORM 1 FROM public.accounts WHERE id = v_first_acc_id AND user_id = p_user_id FOR UPDATE;
      PERFORM 1 FROM public.accounts WHERE id = v_second_acc_id AND user_id = p_user_id FOR UPDATE;
    END IF;

    IF v_old_rec.account_id IS NOT NULL THEN
      SELECT * INTO v_old_acc
      FROM public.accounts
      WHERE id = v_old_rec.account_id AND user_id = p_user_id
      FOR UPDATE;

      IF FOUND THEN
        IF v_old_acc.classification = 'liability' THEN
          UPDATE public.accounts SET balance = round((balance + v_old_rec.amount)::numeric, 2) WHERE id = v_old_rec.account_id;
        ELSE
          UPDATE public.accounts SET balance = round((balance - v_old_rec.amount)::numeric, 2) WHERE id = v_old_rec.account_id;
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
        UPDATE public.accounts SET balance = round((balance - p_amount)::numeric, 2) WHERE id = p_account_id;
      ELSE
        UPDATE public.accounts SET balance = round((balance + p_amount)::numeric, 2) WHERE id = p_account_id;
      END IF;
    END IF;
  END IF;

  UPDATE public.income
  SET title = trim(p_title),
      amount = round(p_amount::numeric, 2),
      category = p_category,
      frequency = coalesce(nullif(trim(p_frequency), ''), v_old_rec.frequency),
      account_id = p_account_id,
      received_date = p_received_date,
      notes = p_notes,
      tags = coalesce(p_tags, '{}')
  WHERE id = p_income_id AND user_id = p_user_id;

  INSERT INTO public.financial_audit_logs (user_id, entity_type, entity_id, action, delta_amount, old_state, new_state)
  VALUES (
    p_user_id, 'income', p_income_id, 'UPDATE', (p_amount - v_old_rec.amount),
    to_jsonb(v_old_rec),
    jsonb_build_object('title', p_title, 'amount', p_amount, 'category', p_category, 'account_id', p_account_id)
  );

  RETURN jsonb_build_object('success', true, 'income_id', p_income_id);
END;
$$;

REVOKE ALL ON FUNCTION public.fn_update_income_atomic(uuid, text, text, numeric, text, text, uuid, date, text, text[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_update_income_atomic(uuid, text, text, numeric, text, text, uuid, date, text, text[]) TO authenticated, service_role;

COMMIT;
