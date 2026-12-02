-- ============================================================================
-- Migration: 20261202000000_audit_remediation_rls_rpcs_and_schema.sql
-- Description:
--   Comprehensive backend/database audit remediation:
--   1. Add missing expenses.updated_at column (fixes fn_update_expense_atomic 42703).
--   2. Drop default_user defaults on net_worth_snapshots and user_classification_rules.
--   3. Tighten RLS on internal control tables (idempotency_keys, job_outbox,
--      statement_attachment_jobs) to SELECT-only for authenticated users.
--   4. Add fn_release_api_idempotency to clear in-flight leases on 5xx/exceptions.
--   5. Upgrade fn_sync_canonical_transaction_to_ledger & fn_reconcile_internal_transfers
--      to use fn_get_caller_role(), preserve non-Salary income categories,
--      propagate currency, and eliminate false-positive substring transfer matches.
--   6. Fix fn_claim_outbox_jobs intra-batch p_max_per_user limit and
--      fn_recover_stale_outbox_jobs p_stale_threshold_seconds enforcement.
--   7. Drop unused broken legacy decrement_account_balance / increment_account_balance overloads.
--   8. Add p_user_id <> 'default_user' guards to all atomic transaction RPCs and add
--      fn_update_income_atomic for atomic income edits.
--   9. Add advisory lock in fn_ingest_bank_statement_atomic for concurrent first uploads
--      and preserve non-Salary income categories.
--  10. Harden handle_new_user / auto_confirm_user search_path and default theme.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. SCHEMA ALIGNMENT: expenses.updated_at & DROP DEFAULT ON RECONCILED TABLES
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.expenses') IS NOT NULL THEN
    ALTER TABLE public.expenses
      ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now());
  END IF;

  IF to_regclass('public.net_worth_snapshots') IS NOT NULL THEN
    ALTER TABLE public.net_worth_snapshots ALTER COLUMN user_id DROP DEFAULT;
  END IF;

  IF to_regclass('public.user_classification_rules') IS NOT NULL THEN
    ALTER TABLE public.user_classification_rules ALTER COLUMN user_id DROP DEFAULT;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 2. TIGHTEN RLS ON INTERNAL CONTROL TABLES (SELECT ONLY FOR authenticated)
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.idempotency_keys') IS NOT NULL THEN
    DROP POLICY IF EXISTS "Users can insert own idempotency records" ON public.idempotency_keys;
    DROP POLICY IF EXISTS "Users can update own idempotency records" ON public.idempotency_keys;
    DROP POLICY IF EXISTS "Users can insert own idempotency keys" ON public.idempotency_keys;
    DROP POLICY IF EXISTS "Users can update own idempotency keys" ON public.idempotency_keys;
  END IF;

  IF to_regclass('public.job_outbox') IS NOT NULL THEN
    DROP POLICY IF EXISTS "Users can insert own outbox jobs" ON public.job_outbox;
    DROP POLICY IF EXISTS "Users can enqueue own outbox jobs" ON public.job_outbox;
  END IF;

  IF to_regclass('public.statement_attachment_jobs') IS NOT NULL THEN
    DROP POLICY IF EXISTS "Users can update own statement attachment jobs" ON public.statement_attachment_jobs;
    DROP POLICY IF EXISTS "Users can insert own statement attachment jobs" ON public.statement_attachment_jobs;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 3. DATABASE IDEMPOTENCY LEASE RELEASE (prevents 120s 409 lockouts on 5xx)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_release_api_idempotency(
  p_user_id text,
  p_key text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_id text := auth.uid()::text;
  v_caller_role text := public.fn_get_caller_role();
BEGIN
  IF v_caller_role <> 'service_role' AND (v_caller_id IS NULL OR v_caller_id <> p_user_id) THEN
    RAISE EXCEPTION 'fn_release_api_idempotency: Unauthorized caller % for user %', v_caller_id, p_user_id
      USING ERRCODE = '42501';
  END IF;

  DELETE FROM public.idempotency_keys
  WHERE user_id = p_user_id
    AND idempotency_key = p_key
    AND status = 'PROCESSING';
END;
$$;

REVOKE ALL ON FUNCTION public.fn_release_api_idempotency(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_release_api_idempotency(text, text) TO authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 4. UPGRADE CANONICAL LEDGER SYNC & TRANSFER RECONCILIATION (fn_get_caller_role)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_sync_canonical_transaction_to_ledger(
  p_user_id text,
  p_canonical_tx_id uuid,
  p_account_id uuid,
  p_direction text,
  p_amount numeric(15, 2),
  p_transaction_date date,
  p_title text,
  p_category text,
  p_original_narration text,
  p_is_transfer boolean DEFAULT false,
  p_transfer_to_account_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_inserted_id uuid;
  v_calling_user text;
  v_calling_role text;
BEGIN
  v_calling_user := auth.uid()::text;
  v_calling_role := public.fn_get_caller_role();

  IF v_calling_role = 'anon' THEN
    RAISE EXCEPTION 'Unauthorized: Anonymous callers are barred from executing ledger synchronization'
      USING ERRCODE = '42501';
  END IF;

  IF p_user_id IS NULL OR trim(p_user_id) = '' OR p_user_id = 'default_user' THEN
    RAISE EXCEPTION 'Invalid user_id parameter provided for ledger synchronization'
      USING ERRCODE = '22023';
  END IF;

  IF v_calling_role <> 'service_role' THEN
    IF v_calling_user IS NULL OR trim(v_calling_user) = '' THEN
      RAISE EXCEPTION 'Unauthorized: Authenticated identity missing for ledger synchronization'
        USING ERRCODE = '42501';
    END IF;
    IF v_calling_user <> p_user_id THEN
      RAISE EXCEPTION 'Forbidden: Authenticated user (%) cannot sync financial records for user (%)',
        v_calling_user, p_user_id
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'Transaction amount must be strictly positive and greater than 0'
      USING ERRCODE = '22023';
  END IF;

  IF upper(coalesce(p_direction, '')) NOT IN ('DEBIT', 'CREDIT') THEN
    RAISE EXCEPTION 'Invalid transaction direction (%). Must be DEBIT or CREDIT', p_direction
      USING ERRCODE = '22023';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.accounts
    WHERE id = p_account_id AND user_id = p_user_id
  ) THEN
    RAISE EXCEPTION 'Source account (%) does not exist or does not belong to user (%)',
      p_account_id, p_user_id
      USING ERRCODE = '42501';
  END IF;

  IF p_canonical_tx_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.canonical_transactions
      WHERE id = p_canonical_tx_id AND user_id = p_user_id AND account_id = p_account_id
    ) THEN
      RAISE EXCEPTION 'Canonical transaction (%) does not exist or does not match account (%) for user (%)',
        p_canonical_tx_id, p_account_id, p_user_id
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF p_is_transfer THEN
    IF p_transfer_to_account_id IS NULL THEN
      RAISE EXCEPTION 'Destination transfer account must be provided when transaction is marked as transfer'
        USING ERRCODE = '22023';
    END IF;

    IF p_account_id = p_transfer_to_account_id THEN
      RAISE EXCEPTION 'Transfer source account and destination account must be distinct'
        USING ERRCODE = '22023';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM public.accounts
      WHERE id = p_transfer_to_account_id AND user_id = p_user_id
    ) THEN
      RAISE EXCEPTION 'Destination transfer account (%) does not exist or does not belong to user (%)',
        p_transfer_to_account_id, p_user_id
        USING ERRCODE = '42501';
    END IF;

    INSERT INTO public.transfers (
      user_id, from_account_id, to_account_id, amount, currency,
      transfer_date, notes, canonical_transfer_id
    ) VALUES (
      p_user_id, p_account_id, p_transfer_to_account_id, p_amount, 'INR',
      p_transaction_date,
      'Automated statement transfer: ' || coalesce(p_original_narration, p_title),
      p_canonical_tx_id
    )
    ON CONFLICT (user_id, canonical_transfer_id) WHERE canonical_transfer_id IS NOT NULL DO NOTHING
    RETURNING id INTO v_inserted_id;

    RETURN jsonb_build_object(
      'success', true,
      'type', 'transfer',
      'ledger_id', v_inserted_id,
      'is_new', (v_inserted_id IS NOT NULL)
    );
  END IF;

  IF upper(p_direction) = 'DEBIT' THEN
    INSERT INTO public.expenses (
      user_id, account_id, amount, category, expense_date, title, notes,
      tags, canonical_transaction_id, currency
    ) VALUES (
      p_user_id, p_account_id, p_amount, coalesce(nullif(trim(p_category), ''), 'Other & Contingency'),
      p_transaction_date, p_title,
      'Statement import: ' || coalesce(p_original_narration, p_title),
      ARRAY['statement_import', 'verified'],
      p_canonical_tx_id, 'INR'
    )
    ON CONFLICT (user_id, canonical_transaction_id) WHERE canonical_transaction_id IS NOT NULL DO NOTHING
    RETURNING id INTO v_inserted_id;

    RETURN jsonb_build_object(
      'success', true,
      'type', 'expense',
      'ledger_id', v_inserted_id,
      'is_new', (v_inserted_id IS NOT NULL)
    );
  END IF;

  IF upper(p_direction) = 'CREDIT' THEN
    INSERT INTO public.income (
      user_id, account_id, amount, category, received_date, title, notes,
      tags, canonical_transaction_id, currency
    ) VALUES (
      p_user_id, p_account_id, p_amount,
      coalesce(nullif(trim(p_category), ''), 'Other Income'),
      p_transaction_date, p_title,
      'Statement import: ' || coalesce(p_original_narration, p_title),
      ARRAY['statement_import', 'verified'],
      p_canonical_tx_id, 'INR'
    )
    ON CONFLICT (user_id, canonical_transaction_id) WHERE canonical_transaction_id IS NOT NULL DO NOTHING
    RETURNING id INTO v_inserted_id;

    RETURN jsonb_build_object(
      'success', true,
      'type', 'income',
      'ledger_id', v_inserted_id,
      'is_new', (v_inserted_id IS NOT NULL)
    );
  END IF;

  RETURN jsonb_build_object('success', false, 'error', 'Unknown transaction direction: ' || p_direction);
END;
$$;

REVOKE ALL ON FUNCTION public.fn_sync_canonical_transaction_to_ledger(text, uuid, uuid, text, numeric, date, text, text, text, boolean, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_sync_canonical_transaction_to_ledger(text, uuid, uuid, text, numeric, date, text, text, text, boolean, uuid) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.fn_reconcile_internal_transfers(
  p_user_id text,
  p_lookback_days integer DEFAULT 60
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_calling_user text;
  v_calling_role text;
  v_pair RECORD;
  v_matched_count integer := 0;
  v_cleaned_expenses integer := 0;
  v_cleaned_income integer := 0;
  v_transfer_id uuid;
BEGIN
  v_calling_user := auth.uid()::text;
  v_calling_role := public.fn_get_caller_role();

  IF v_calling_role = 'anon' THEN
    RAISE EXCEPTION 'Unauthorized: Anonymous callers are barred from running transfer reconciliation'
      USING ERRCODE = '42501';
  END IF;

  IF p_user_id IS NULL OR trim(p_user_id) = '' OR p_user_id = 'default_user' THEN
    RAISE EXCEPTION 'Invalid user_id provided for transfer reconciliation'
      USING ERRCODE = '22023';
  END IF;

  IF v_calling_role <> 'service_role' THEN
    IF v_calling_user IS NULL OR trim(v_calling_user) = '' THEN
      RAISE EXCEPTION 'Unauthorized: Authenticated identity missing for transfer reconciliation'
        USING ERRCODE = '42501';
    END IF;
    IF v_calling_user <> p_user_id THEN
      RAISE EXCEPTION 'Forbidden: Cannot reconcile transfers for user (%)', p_user_id
        USING ERRCODE = '42501';
    END IF;
  END IF;

  FOR v_pair IN
    SELECT DISTINCT ON (d.id)
      d.id AS debit_id,
      d.account_id AS from_acc_id,
      d.transaction_date AS transfer_date,
      d.amount AS amount,
      coalesce(nullif(d.currency, ''), 'INR') AS currency,
      d.original_narration AS debit_narration,
      c.id AS credit_id,
      c.account_id AS to_acc_id,
      c.original_narration AS credit_narration,
      abs(d.transaction_date - c.transaction_date) AS days_diff
    FROM public.canonical_transactions d
    JOIN public.canonical_transactions c
      ON  c.user_id = d.user_id
      AND c.account_id <> d.account_id
      AND coalesce(nullif(c.currency, ''), 'INR') = coalesce(nullif(d.currency, ''), 'INR')
      AND c.direction = 'CREDIT'
      AND c.amount = d.amount
      AND abs(d.transaction_date - c.transaction_date) <= 3
      AND c.transfer_counterpart_id IS NULL
    WHERE d.user_id = p_user_id
      AND d.direction = 'DEBIT'
      AND d.transfer_counterpart_id IS NULL
      AND d.transaction_date >= current_date - (greatest(1, least(3650, coalesce(p_lookback_days, 60))) || ' days')::interval
      AND (
        (d.transaction_reference IS NOT NULL AND c.transaction_reference IS NOT NULL
          AND length(trim(d.transaction_reference)) >= 6
          AND d.transaction_reference = c.transaction_reference)
        OR
        d.original_narration ~* '\y(SELF TRANSFER|OWN A/?C|TO OWN ACCOUNT|INTERNAL TRANSFER|CC BILL PAY|CREDIT CARD PAYMENT|AUTOSWEEP|SWEEP TRANSFER)\y'
        OR
        c.original_narration ~* '\y(SELF TRANSFER|OWN A/?C|FROM OWN ACCOUNT|INTERNAL TRANSFER|CC BILL PAY|CREDIT CARD PAYMENT|AUTOSWEEP|SWEEP TRANSFER)\y'
        OR
        (
          d.original_narration ~* '\y(TRANSFER|TRF|SWEEP|NEFT|RTGS|IMPS|SELF|OWN A/?C|TO A/?C|FROM A/?C)\y'
          AND
          c.original_narration ~* '\y(TRANSFER|TRF|SWEEP|NEFT|RTGS|IMPS|SELF|OWN A/?C|TO A/?C|FROM A/?C)\y'
        )
      )
    ORDER BY d.id, abs(d.transaction_date - c.transaction_date) ASC
  LOOP
    UPDATE public.canonical_transactions
    SET is_transfer = true,
        transfer_counterpart_id = v_pair.credit_id,
        updated_at = timezone('utc'::text, now())
    WHERE id = v_pair.debit_id
      AND user_id = p_user_id
      AND transfer_counterpart_id IS NULL;

    IF NOT FOUND THEN
      CONTINUE;
    END IF;

    UPDATE public.canonical_transactions
    SET is_transfer = true,
        transfer_counterpart_id = v_pair.debit_id,
        updated_at = timezone('utc'::text, now())
    WHERE id = v_pair.credit_id
      AND user_id = p_user_id
      AND transfer_counterpart_id IS NULL;

    IF NOT FOUND THEN
      UPDATE public.canonical_transactions
      SET is_transfer = false,
          transfer_counterpart_id = NULL
      WHERE id = v_pair.debit_id;
      CONTINUE;
    END IF;

    INSERT INTO public.transfers (
      user_id, from_account_id, to_account_id, amount, currency,
      transfer_date, notes, canonical_transfer_id
    ) VALUES (
      p_user_id, v_pair.from_acc_id, v_pair.to_acc_id, v_pair.amount, v_pair.currency,
      v_pair.transfer_date,
      'Reconciled statement transfer (' || v_pair.days_diff || 'd settlement window)',
      v_pair.debit_id
    )
    ON CONFLICT (user_id, canonical_transfer_id) WHERE canonical_transfer_id IS NOT NULL DO NOTHING
    RETURNING id INTO v_transfer_id;

    DELETE FROM public.expenses
    WHERE user_id = p_user_id AND canonical_transaction_id = v_pair.debit_id;
    IF FOUND THEN
      v_cleaned_expenses := v_cleaned_expenses + 1;
    END IF;

    DELETE FROM public.income
    WHERE user_id = p_user_id AND canonical_transaction_id = v_pair.credit_id;
    IF FOUND THEN
      v_cleaned_income := v_cleaned_income + 1;
    END IF;

    v_matched_count := v_matched_count + 1;
  END LOOP;

  RETURN jsonb_build_object(
    'success', true,
    'user_id', p_user_id,
    'transfers_reconciled', v_matched_count,
    'expenses_cleaned', v_cleaned_expenses,
    'income_cleaned', v_cleaned_income
  );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_reconcile_internal_transfers(text, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_reconcile_internal_transfers(text, integer) TO authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 5. FIX OUTBOX CLAIM PER-USER BATCH CAP & STALE RECOVERY THRESHOLD
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_claim_outbox_jobs(
  p_worker_id text,
  p_batch_size integer DEFAULT 5,
  p_lease_seconds integer DEFAULT 120,
  p_max_per_user integer DEFAULT 2
)
RETURNS TABLE (
  job_id uuid,
  target_user_id text,
  target_job_type text,
  job_payload jsonb,
  job_priority integer,
  current_attempts integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_role text := public.fn_get_caller_role();
  v_now timestamptz := timezone('utc'::text, now());
  v_lease_until timestamptz := v_now + (p_lease_seconds || ' seconds')::interval;
BEGIN
  IF v_caller_role != 'service_role' THEN
    RAISE EXCEPTION 'fn_claim_outbox_jobs: Access denied. Only service_role worker processes may claim outbox jobs.';
  END IF;

  RETURN QUERY
  WITH active_counts AS (
    SELECT a.user_id, count(*)::integer AS active_cnt
    FROM public.job_outbox a
    WHERE a.status = 'PROCESSING'
      AND a.visibility_timeout > v_now
    GROUP BY a.user_id
  ),
  ranked_candidates AS (
    SELECT
      j.id,
      j.priority,
      j.scheduled_at,
      row_number() OVER (PARTITION BY j.user_id ORDER BY j.priority ASC, j.scheduled_at ASC) AS user_rn,
      coalesce(ac.active_cnt, 0) AS active_cnt
    FROM public.job_outbox j
    LEFT JOIN active_counts ac ON ac.user_id = j.user_id
    WHERE j.status = 'QUEUED'
      AND j.scheduled_at <= v_now
  ),
  candidate_jobs AS (
    SELECT j.id
    FROM public.job_outbox j
    JOIN ranked_candidates rc ON rc.id = j.id
    WHERE rc.user_rn <= greatest(0, p_max_per_user - rc.active_cnt)
    ORDER BY rc.priority ASC, rc.scheduled_at ASC
    LIMIT p_batch_size
    FOR UPDATE OF j SKIP LOCKED
  ),
  claimed AS (
    UPDATE public.job_outbox u
    SET status = 'PROCESSING',
        locked_by = p_worker_id,
        visibility_timeout = v_lease_until,
        attempts = u.attempts + 1,
        updated_at = v_now
    FROM candidate_jobs c
    WHERE u.id = c.id
    RETURNING u.id, u.user_id, u.job_type, u.payload, u.priority, u.attempts
  )
  SELECT c.id, c.user_id, c.job_type, c.payload, c.priority, c.attempts
  FROM claimed c;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_claim_outbox_jobs(text, integer, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_claim_outbox_jobs(text, integer, integer, integer) TO service_role;

CREATE OR REPLACE FUNCTION public.fn_recover_stale_outbox_jobs(
  p_stale_threshold_seconds integer DEFAULT 300
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_role text := public.fn_get_caller_role();
  v_recovered_count integer := 0;
  v_now timestamptz := timezone('utc'::text, now());
  v_stale_cutoff timestamptz := v_now - (greatest(10, coalesce(p_stale_threshold_seconds, 300)) || ' seconds')::interval;
BEGIN
  IF v_caller_role != 'service_role' THEN
    RAISE EXCEPTION 'fn_recover_stale_outbox_jobs: Access denied. Only service_role worker processes may recover outbox jobs.';
  END IF;

  WITH stale_candidates AS (
    SELECT id
    FROM public.job_outbox
    WHERE status = 'PROCESSING'
      AND (
        (visibility_timeout IS NOT NULL AND visibility_timeout < v_now)
        OR (visibility_timeout IS NULL AND updated_at < v_stale_cutoff)
      )
    FOR UPDATE SKIP LOCKED
  ),
  reset_jobs AS (
    UPDATE public.job_outbox u
    SET status = CASE WHEN u.attempts >= u.max_attempts THEN 'DEAD_LETTER' ELSE 'QUEUED' END,
        locked_by = NULL,
        visibility_timeout = NULL,
        last_error = coalesce(last_error, 'Job visibility lease timed out (recovered)'),
        updated_at = v_now
    FROM stale_candidates s
    WHERE u.id = s.id
    RETURNING u.id
  )
  SELECT count(*) INTO v_recovered_count FROM reset_jobs;

  RETURN v_recovered_count;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_recover_stale_outbox_jobs(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_recover_stale_outbox_jobs(integer) TO service_role;

-- ----------------------------------------------------------------------------
-- 6. DROP UNUSED BROKEN LEGACY ACCOUNT BALANCE OVERLOADS
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.decrement_account_balance(uuid, numeric);
DROP FUNCTION IF EXISTS public.increment_account_balance(uuid, numeric);
DROP FUNCTION IF EXISTS public.decrement_account_balance(uuid, text, numeric);
DROP FUNCTION IF EXISTS public.increment_account_balance(uuid, text, numeric);

-- ----------------------------------------------------------------------------
-- 7. HARDEN ATOMIC CORE RPCs AGAINST default_user / NULL & ADD fn_update_income_atomic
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
  IF p_user_id IS NULL OR trim(p_user_id) = '' OR p_user_id = 'default_user' THEN
    RAISE EXCEPTION 'Invalid user_id provided.' USING ERRCODE = '22023';
  END IF;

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
  IF p_user_id IS NULL OR trim(p_user_id) = '' OR p_user_id = 'default_user' THEN
    RAISE EXCEPTION 'Invalid user_id provided.' USING ERRCODE = '22023';
  END IF;

  IF v_caller_role <> 'service_role' AND (auth.uid() IS NULL OR auth.uid()::text <> p_user_id) THEN
    RAISE EXCEPTION 'Access denied: caller is not authorized for user %.', p_user_id;
  END IF;

  SELECT * INTO v_tr
  FROM public.transfers
  WHERE id = p_transfer_id AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Transfer record not found or unauthorized.' USING ERRCODE = 'P0002';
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

-- ----------------------------------------------------------------------------
-- 8. STATEMENT INGESTION: CONCURRENT ACCOUNT LOCK & PRESERVE INCOME CATEGORY
-- Updates the inner _pre_period_guard function so 20261130000013's outer
-- same-period balance conflict wrapper remains intact.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_ingest_bank_statement_atomic_pre_period_guard(
  p_user_id text,
  p_account_id uuid,
  p_bank_name text,
  p_statement_source text,
  p_file_name text,
  p_file_hash text,
  p_period_start date,
  p_period_end date,
  p_opening_balance numeric,
  p_closing_balance numeric,
  p_total_credits numeric,
  p_total_debits numeric,
  p_reconciliation_status text,
  p_reconciliation_error text DEFAULT NULL,
  p_parser_version text DEFAULT '1.0.0',
  p_raw_metadata jsonb DEFAULT '{}'::jsonb,
  p_transactions jsonb DEFAULT '[]'::jsonb,
  p_note_prefix text DEFAULT 'Statement import',
  p_default_expense_category text DEFAULT 'Other & Contingency',
  p_new_account_name text DEFAULT NULL,
  p_new_account_type text DEFAULT NULL,
  p_new_account_classification text DEFAULT NULL,
  p_new_account_last_four text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_role text := public.fn_get_caller_role();
  v_caller_id text := auth.uid()::text;
  v_existing_stmt record;
  v_target_account_id uuid := p_account_id;
  v_stmt_record jsonb;
  v_stmt_id uuid;
  v_tx jsonb;
  v_canonical_id uuid;
  v_imported_count integer := 0;
  v_total_count integer := 0;
  v_inserted_expenses integer := 0;
  v_inserted_income integer := 0;
  v_is_latest boolean := true;
  v_is_eligible boolean := (upper(coalesce(p_reconciliation_status, '')) = 'RECONCILED');
  v_dir text;
  v_amount numeric(15, 2);
  v_amt_canon text;
  v_tx_date date;
  v_is_transfer boolean;
  v_tx_ident text;
  v_base_key text;
  v_occ_counts jsonb := '{}'::jsonb;
  v_occ_idx integer := 0;
  v_dedup_raw text;
  v_dedup_hash text;
BEGIN
  IF p_user_id IS NULL OR trim(p_user_id) = '' OR p_user_id = 'default_user' THEN
    RAISE EXCEPTION 'Invalid p_user_id for statement ingestion.'
      USING ERRCODE = '22023';
  END IF;

  IF v_caller_role <> 'service_role' AND (v_caller_id IS NULL OR v_caller_id <> p_user_id) THEN
    RAISE EXCEPTION 'Unauthorized caller for statement ingestion.'
      USING ERRCODE = '42501';
  END IF;

  IF v_target_account_id IS NOT NULL THEN
    PERFORM 1 FROM public.accounts
    WHERE id = v_target_account_id AND user_id = p_user_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Account % does not belong to user % or does not exist.', v_target_account_id, p_user_id
        USING ERRCODE = '42501';
    END IF;
  END IF;

  SELECT id, created_at, reconciliation_status INTO v_existing_stmt
  FROM public.bank_statements
  WHERE user_id = p_user_id AND file_hash = p_file_hash
  FOR UPDATE;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'success', false,
      'duplicate', true,
      'statement_id', v_existing_stmt.id,
      'created_at', v_existing_stmt.created_at,
      'reconciliation_status', v_existing_stmt.reconciliation_status
    );
  END IF;

  IF NOT v_is_eligible THEN
    IF v_target_account_id IS NOT NULL THEN
      INSERT INTO public.bank_statements (
        user_id, account_id, bank_name, statement_source, file_name, file_hash,
        period_start, period_end, opening_balance, closing_balance,
        total_credits, total_debits, transaction_count,
        reconciliation_status, reconciliation_error, parser_version, raw_metadata
      )
      VALUES (
        p_user_id, v_target_account_id, p_bank_name, coalesce(p_statement_source, 'MANUAL_UPLOAD'),
        p_file_name, p_file_hash, p_period_start, p_period_end,
        p_opening_balance, p_closing_balance, coalesce(p_total_credits, 0), coalesce(p_total_debits, 0),
        coalesce(jsonb_array_length(p_transactions), 0),
        CASE WHEN upper(coalesce(p_reconciliation_status, '')) = 'REVIEW_REQUIRED' THEN 'REVIEW_REQUIRED' ELSE 'DISCREPANCY' END,
        p_reconciliation_error, coalesce(p_parser_version, '1.0.0'), coalesce(p_raw_metadata, '{}'::jsonb)
      )
      RETURNING id INTO v_stmt_id;
    END IF;

    RETURN jsonb_build_object(
      'success', false,
      'duplicate', false,
      'blocked', true,
      'statement_id', v_stmt_id
    );
  END IF;

  IF v_target_account_id IS NULL THEN
    IF p_new_account_name IS NULL OR trim(p_new_account_name) = '' THEN
      RAISE EXCEPTION 'Either p_account_id or p_new_account_name is required.'
        USING ERRCODE = '22023';
    END IF;

    -- Serialize concurrent first-time statement uploads for the same user + account name
    PERFORM pg_advisory_xact_lock(
      hashtext(p_user_id || ':' || lower(trim(p_new_account_name)) || ':' || coalesce(trim(p_new_account_last_four), ''))
    );

    IF p_new_account_last_four IS NOT NULL AND trim(p_new_account_last_four) <> '' THEN
      SELECT id INTO v_target_account_id
      FROM public.accounts
      WHERE user_id = p_user_id
        AND last_four = trim(p_new_account_last_four)
        AND lower(name) = lower(trim(p_new_account_name))
      ORDER BY created_at ASC
      LIMIT 1
      FOR UPDATE;
    ELSE
      SELECT id INTO v_target_account_id
      FROM public.accounts
      WHERE user_id = p_user_id
        AND last_four IS NULL
        AND lower(name) = lower(trim(p_new_account_name))
      ORDER BY created_at ASC
      LIMIT 1
      FOR UPDATE;
    END IF;

    IF v_target_account_id IS NULL THEN
      INSERT INTO public.accounts (
        user_id, name, type, classification, balance, last_four
      )
      VALUES (
        p_user_id,
        trim(p_new_account_name),
        coalesce(nullif(trim(p_new_account_type), ''), 'Savings Account'),
        coalesce(nullif(trim(p_new_account_classification), ''), 'asset'),
        coalesce(p_closing_balance, 0),
        nullif(trim(coalesce(p_new_account_last_four, '')), '')
      )
      RETURNING id INTO v_target_account_id;
    END IF;
  END IF;

  INSERT INTO public.bank_statements (
    user_id, account_id, bank_name, statement_source, file_name, file_hash,
    period_start, period_end, opening_balance, closing_balance,
    total_credits, total_debits, transaction_count,
    reconciliation_status, reconciliation_error, parser_version, raw_metadata
  )
  VALUES (
    p_user_id, v_target_account_id, p_bank_name, coalesce(p_statement_source, 'MANUAL_UPLOAD'),
    p_file_name, p_file_hash, p_period_start, p_period_end,
    p_opening_balance, p_closing_balance, coalesce(p_total_credits, 0), coalesce(p_total_debits, 0),
    coalesce(jsonb_array_length(p_transactions), 0),
    'RECONCILED', p_reconciliation_error, coalesce(p_parser_version, '1.0.0'), coalesce(p_raw_metadata, '{}'::jsonb)
  )
  RETURNING to_jsonb(bank_statements.*) INTO v_stmt_record;

  v_stmt_id := (v_stmt_record->>'id')::uuid;

  IF p_transactions IS NOT NULL AND jsonb_typeof(p_transactions) = 'array' THEN
    v_total_count := jsonb_array_length(p_transactions);
    FOR v_tx IN SELECT * FROM jsonb_array_elements(p_transactions) LOOP
      v_dir := upper(coalesce(v_tx->>'direction', ''));
      v_amount := round((v_tx->>'amount')::numeric, 2);
      v_tx_date := (v_tx->>'transaction_date')::date;
      v_is_transfer := coalesce((v_tx->>'is_transfer')::boolean, false);

      IF v_amount <= 0 THEN
        RAISE EXCEPTION 'Statement transaction amount must be strictly positive.'
          USING ERRCODE = '22023';
      END IF;
      IF v_dir NOT IN ('DEBIT', 'CREDIT') THEN
        RAISE EXCEPTION 'Invalid statement transaction direction: %', v_dir
          USING ERRCODE = '22023';
      END IF;

      v_amt_canon := regexp_replace(v_amount::text, '(\.\d*?[1-9])0+$|\.0+$', '\1');
      v_tx_ident := coalesce(
        nullif(v_tx->>'transaction_reference', ''),
        coalesce(v_tx->>'normalized_narration', '')
      );
      v_base_key := v_target_account_id::text || ':' || v_tx_date::text || ':' || v_amt_canon || ':' || v_dir || ':' || v_tx_ident;
      v_occ_idx := coalesce((v_occ_counts->>v_base_key)::integer, 0);
      v_occ_counts := v_occ_counts || jsonb_build_object(v_base_key, v_occ_idx + 1);
      v_dedup_raw := CASE WHEN v_occ_idx = 0 THEN v_base_key ELSE v_base_key || '#' || v_occ_idx::text END;
      v_dedup_hash := encode(sha256(convert_to(v_dedup_raw, 'UTF8')), 'hex');

      v_canonical_id := NULL;
      INSERT INTO public.canonical_transactions (
        user_id, account_id, statement_id, transaction_date, value_date,
        amount, currency, direction, original_narration, normalized_narration,
        transaction_reference, counterparty_name, counterparty_identifier,
        merchant_name, merchant_category, channel, category, transaction_type,
        classification_confidence, classification_reason, is_transfer, raw_data, dedup_hash
      )
      VALUES (
        p_user_id,
        v_target_account_id,
        v_stmt_id,
        v_tx_date,
        coalesce((v_tx->>'value_date')::date, v_tx_date),
        v_amount,
        coalesce(nullif(v_tx->>'currency', ''), 'INR'),
        v_dir,
        coalesce(v_tx->>'original_narration', ''),
        coalesce(v_tx->>'normalized_narration', ''),
        v_tx->>'transaction_reference',
        v_tx->>'counterparty_name',
        v_tx->>'counterparty_identifier',
        v_tx->>'merchant_name',
        v_tx->>'merchant_category',
        coalesce(nullif(v_tx->>'channel', ''), 'OTHER'),
        coalesce(nullif(v_tx->>'category', ''), 'Unknown'),
        coalesce(nullif(v_tx->>'transaction_type', ''), 'UNKNOWN'),
        coalesce((v_tx->>'classification_confidence')::numeric, 0.5000),
        v_tx->>'classification_reason',
        v_is_transfer,
        coalesce(v_tx->'raw_data', '{}'::jsonb),
        v_dedup_hash
      )
      ON CONFLICT (user_id, dedup_hash) DO NOTHING
      RETURNING id INTO v_canonical_id;

      IF v_canonical_id IS NOT NULL THEN
        v_imported_count := v_imported_count + 1;
      ELSE
        SELECT id INTO v_canonical_id
        FROM public.canonical_transactions
        WHERE user_id = p_user_id AND dedup_hash = v_dedup_hash
        LIMIT 1;
      END IF;

      IF NOT v_is_transfer AND v_canonical_id IS NOT NULL THEN
        IF v_dir = 'DEBIT' THEN
          INSERT INTO public.expenses (
            user_id, account_id, amount, category, expense_date, title, notes, tags, canonical_transaction_id
          )
          VALUES (
            p_user_id,
            v_target_account_id,
            v_amount,
            coalesce(nullif(v_tx->>'category', ''), coalesce(p_default_expense_category, 'Other & Contingency')),
            v_tx_date,
            coalesce(nullif(v_tx->>'merchant_name', ''), nullif(v_tx->>'normalized_narration', ''), 'Bank Debit'),
            coalesce(p_note_prefix, 'Statement import') || ': ' || coalesce(v_tx->>'original_narration', v_tx->>'normalized_narration', ''),
            ARRAY['statement_import', 'verified'],
            v_canonical_id
          )
          ON CONFLICT DO NOTHING;
          IF FOUND THEN
            v_inserted_expenses := v_inserted_expenses + 1;
          END IF;
        ELSIF v_dir = 'CREDIT' THEN
          INSERT INTO public.income (
            user_id, account_id, amount, category, received_date, title, notes, tags, canonical_transaction_id
          )
          VALUES (
            p_user_id,
            v_target_account_id,
            v_amount,
            coalesce(nullif(trim(v_tx->>'category'), ''), 'Other Income'),
            v_tx_date,
            coalesce(nullif(v_tx->>'counterparty_name', ''), nullif(v_tx->>'normalized_narration', ''), 'Bank Credit'),
            coalesce(p_note_prefix, 'Statement import') || ': ' || coalesce(v_tx->>'original_narration', v_tx->>'normalized_narration', ''),
            ARRAY['statement_import', 'verified'],
            v_canonical_id
          )
          ON CONFLICT DO NOTHING;
          IF FOUND THEN
            v_inserted_income := v_inserted_income + 1;
          END IF;
        END IF;
      END IF;
    END LOOP;
  END IF;

  IF p_period_end IS NOT NULL THEN
    SELECT NOT EXISTS (
      SELECT 1 FROM public.bank_statements
      WHERE user_id = p_user_id
        AND account_id = v_target_account_id
        AND reconciliation_status = 'RECONCILED'
        AND period_end > p_period_end
        AND id <> v_stmt_id
    ) INTO v_is_latest;
  END IF;

  IF v_is_latest AND p_closing_balance IS NOT NULL THEN
    UPDATE public.accounts
    SET balance = round(p_closing_balance::numeric, 2)
    WHERE id = v_target_account_id AND user_id = p_user_id;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'duplicate', false,
    'account_id', v_target_account_id,
    'statement', v_stmt_record,
    'imported_count', v_imported_count,
    'duplicate_count', greatest(0, v_total_count - v_imported_count),
    'inserted_expenses', v_inserted_expenses,
    'inserted_income', v_inserted_income,
    'balance_updated', v_is_latest
  );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_ingest_bank_statement_atomic_pre_period_guard(text, uuid, text, text, text, text, date, date, numeric, numeric, numeric, numeric, text, text, text, jsonb, jsonb, text, text, text, text, text, text) FROM PUBLIC, anon, authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 9. HARDEN AUTH TRIGGER HELPERS (search_path = public, pg_temp & dark theme)
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regprocedure('public.handle_new_user()') IS NOT NULL THEN
    CREATE OR REPLACE FUNCTION public.handle_new_user()
    RETURNS TRIGGER
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = public, pg_temp
    AS $fn$
    BEGIN
      INSERT INTO public.user_settings (id, currency, tax_regime, theme)
      VALUES (NEW.id::text, 'INR', 'new', 'dark')
      ON CONFLICT (id) DO NOTHING;

      INSERT INTO public.accounts (user_id, name, type, balance, currency, classification, last_four)
      VALUES (NEW.id::text, 'Cash in Hand', 'Cash', 0.00, 'INR', 'asset', 'CASH')
      ON CONFLICT DO NOTHING;

      RETURN NEW;
    END;
    $fn$;
  END IF;

  IF to_regprocedure('public.auto_confirm_user()') IS NOT NULL THEN
    ALTER FUNCTION public.auto_confirm_user() SET search_path = public, pg_temp;
  END IF;
END $$;

COMMIT;
