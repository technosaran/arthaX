-- ============================================================================
-- Migration: 20261214000000_harden_rpc_guards_and_rls_fks.sql
-- Description: Security & Schema Hardening (2026-12-14 Audit)
--   1. Add missing updated_at columns on accounts, income, and recurring_rules
--      (referenced by route handlers, reclassify helper, and fn_delete_account_atomic).
--   2. Drop residual DEFAULT 'default_user' on public.user_settings.id.
--   3. Harden RLS WITH CHECK on recurring_rules and bank_statements to enforce
--      account ownership on referenced account_id/from_account_id/to_account_id.
--   4. Harden RPC parameter guards, input validation, errcodes, lease bounds,
--      and defense-in-depth user_id predicates with strict REVOKE/GRANT.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. SCHEMA ALIGNMENT: MISSING updated_at COLUMNS & RESIDUAL DEFAULTS
-- ----------------------------------------------------------------------------
ALTER TABLE public.accounts
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now());

ALTER TABLE public.income
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now());

ALTER TABLE public.recurring_rules
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now());

ALTER TABLE public.user_settings
  ALTER COLUMN id DROP DEFAULT;

-- ----------------------------------------------------------------------------
-- 2. RLS CROSS-TENANT ACCOUNT LINKING HARDENING
-- ----------------------------------------------------------------------------
DROP POLICY IF EXISTS "Users can manage own recurring rules" ON public.recurring_rules;
DROP POLICY IF EXISTS "Users can view own recurring rules" ON public.recurring_rules;
DROP POLICY IF EXISTS "Users can insert own recurring rules" ON public.recurring_rules;
DROP POLICY IF EXISTS "Users can update own recurring rules" ON public.recurring_rules;
DROP POLICY IF EXISTS "Users can delete own recurring rules" ON public.recurring_rules;

CREATE POLICY "Users can view own recurring rules" ON public.recurring_rules
  FOR SELECT TO authenticated
  USING (auth.uid() IS NOT NULL AND auth.uid()::text = user_id);

CREATE POLICY "Users can insert own recurring rules" ON public.recurring_rules
  FOR INSERT TO authenticated
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND auth.uid()::text = user_id
    AND (
      from_account_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.accounts a
        WHERE a.id = recurring_rules.from_account_id
          AND a.user_id = auth.uid()::text
      )
    )
    AND (
      to_account_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.accounts a
        WHERE a.id = recurring_rules.to_account_id
          AND a.user_id = auth.uid()::text
      )
    )
  );

CREATE POLICY "Users can update own recurring rules" ON public.recurring_rules
  FOR UPDATE TO authenticated
  USING (auth.uid() IS NOT NULL AND auth.uid()::text = user_id)
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND auth.uid()::text = user_id
    AND (
      from_account_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.accounts a
        WHERE a.id = recurring_rules.from_account_id
          AND a.user_id = auth.uid()::text
      )
    )
    AND (
      to_account_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.accounts a
        WHERE a.id = recurring_rules.to_account_id
          AND a.user_id = auth.uid()::text
      )
    )
  );

CREATE POLICY "Users can delete own recurring rules" ON public.recurring_rules
  FOR DELETE TO authenticated
  USING (auth.uid() IS NOT NULL AND auth.uid()::text = user_id);

DROP POLICY IF EXISTS "Users can insert own bank statements" ON public.bank_statements;
CREATE POLICY "Users can insert own bank statements" ON public.bank_statements
  FOR INSERT TO authenticated
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND auth.uid()::text = user_id
    AND (
      account_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.accounts a
        WHERE a.id = bank_statements.account_id
          AND a.user_id = auth.uid()::text
      )
    )
  );

DROP POLICY IF EXISTS "Users can update own bank statements" ON public.bank_statements;
CREATE POLICY "Users can update own bank statements" ON public.bank_statements
  FOR UPDATE TO authenticated
  USING (auth.uid() IS NOT NULL AND auth.uid()::text = user_id)
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND auth.uid()::text = user_id
    AND (
      account_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.accounts a
        WHERE a.id = bank_statements.account_id
          AND a.user_id = auth.uid()::text
      )
    )
  );

REVOKE ALL ON TABLE public.recurring_rules FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.recurring_rules TO authenticated;
GRANT ALL ON TABLE public.recurring_rules TO service_role;

REVOKE ALL ON TABLE public.bank_statements FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.bank_statements TO authenticated;
GRANT ALL ON TABLE public.bank_statements TO service_role;

-- ----------------------------------------------------------------------------
-- 3. HARDEN IDEMPOTENCY & OAUTH NONCE RPCS
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_consume_oauth_nonce(
  p_user_id text,
  p_nonce text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_id text := auth.uid()::text;
  v_caller_role text := public.fn_get_caller_role();
  v_rec record;
  v_now timestamptz := timezone('utc'::text, now());
BEGIN
  IF p_user_id IS NULL OR trim(p_user_id) = '' OR p_user_id = 'default_user' THEN
    RAISE EXCEPTION 'Invalid user_id provided.' USING ERRCODE = '22023';
  END IF;

  IF v_caller_role <> 'service_role' AND (v_caller_id IS NULL OR v_caller_id <> p_user_id) THEN
    RAISE EXCEPTION 'fn_consume_oauth_nonce: Unauthorized caller % attempting to consume nonce for % (role: %)', v_caller_id, p_user_id, v_caller_role
      USING ERRCODE = '42501';
  END IF;

  IF p_nonce IS NULL OR trim(p_nonce) = '' THEN
    RETURN false;
  END IF;

  SELECT * INTO v_rec
  FROM public.oauth_state_nonces
  WHERE nonce = p_nonce AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF v_rec.consumed OR v_rec.expires_at < v_now THEN
    RETURN false;
  END IF;

  UPDATE public.oauth_state_nonces
  SET consumed = true,
      consumed_at = v_now
  WHERE id = v_rec.id;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_consume_oauth_nonce(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_consume_oauth_nonce(text, text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.fn_claim_idempotency_key(
  p_user_id text,
  p_key text,
  p_operation_type text,
  p_fingerprint text,
  p_lease_seconds integer DEFAULT 60
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_existing record;
  v_now timestamptz := timezone('utc'::text, now());
  v_bounded_lease integer := GREATEST(10, LEAST(coalesce(p_lease_seconds, 60), 3600));
  v_lock_until timestamptz := v_now + make_interval(secs => v_bounded_lease);
  v_caller_id text := auth.uid()::text;
  v_caller_role text := public.fn_get_caller_role();
BEGIN
  IF p_user_id IS NULL OR trim(p_user_id) = '' OR p_user_id = 'default_user' THEN
    RAISE EXCEPTION 'Invalid user_id provided.' USING ERRCODE = '22023';
  END IF;

  IF v_caller_role <> 'service_role' AND (v_caller_id IS NULL OR v_caller_id <> p_user_id) THEN
    RAISE EXCEPTION 'fn_claim_idempotency_key: Unauthorized caller % for user %', v_caller_id, p_user_id
      USING ERRCODE = '42501';
  END IF;

  IF p_key IS NULL OR trim(p_key) = '' THEN
    RAISE EXCEPTION 'Invalid idempotency key provided.' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_existing
  FROM public.idempotency_keys
  WHERE user_id = p_user_id AND idempotency_key = p_key
  FOR UPDATE;

  IF FOUND THEN
    IF v_existing.request_fingerprint <> p_fingerprint THEN
      RETURN jsonb_build_object(
        'action', 'REJECTED_MISMATCH',
        'message', 'Idempotency key reused with mismatched payload fingerprint'
      );
    END IF;

    IF v_existing.status = 'COMPLETED' THEN
      RETURN jsonb_build_object(
        'action', 'CACHED_RESPONSE',
        'response_status', v_existing.response_status,
        'response_body', v_existing.response_body
      );
    END IF;

    IF v_existing.status = 'PROCESSING' AND v_existing.locked_until > v_now THEN
      RETURN jsonb_build_object(
        'action', 'IN_FLIGHT_CONFLICT',
        'message', 'Concurrent operation with same idempotency key is actively processing'
      );
    END IF;

    UPDATE public.idempotency_keys
    SET status = 'PROCESSING',
        locked_until = v_lock_until,
        updated_at = v_now
    WHERE id = v_existing.id;

    RETURN jsonb_build_object(
      'action', 'LEASE_RENEWED'
    );
  END IF;

  INSERT INTO public.idempotency_keys (
    user_id,
    idempotency_key,
    operation_type,
    request_fingerprint,
    status,
    locked_until,
    created_at,
    updated_at
  ) VALUES (
    p_user_id,
    p_key,
    p_operation_type,
    p_fingerprint,
    'PROCESSING',
    v_lock_until,
    v_now,
    v_now
  );

  RETURN jsonb_build_object(
    'action', 'CLAIMED'
  );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_claim_idempotency_key(text, text, text, text, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_claim_idempotency_key(text, text, text, text, integer) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.fn_complete_idempotency_key(
  p_user_id text,
  p_key text,
  p_response_status integer,
  p_response_body jsonb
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
  IF p_user_id IS NULL OR trim(p_user_id) = '' OR p_user_id = 'default_user' THEN
    RAISE EXCEPTION 'Invalid user_id provided.' USING ERRCODE = '22023';
  END IF;

  IF v_caller_role <> 'service_role' AND (v_caller_id IS NULL OR v_caller_id <> p_user_id) THEN
    RAISE EXCEPTION 'fn_complete_idempotency_key: Unauthorized caller % for user %', v_caller_id, p_user_id
      USING ERRCODE = '42501';
  END IF;

  UPDATE public.idempotency_keys
  SET status = 'COMPLETED',
      response_status = p_response_status,
      response_body = p_response_body,
      updated_at = timezone('utc'::text, now())
  WHERE user_id = p_user_id AND idempotency_key = p_key;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_complete_idempotency_key(text, text, integer, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_complete_idempotency_key(text, text, integer, jsonb) TO authenticated, service_role;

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
  IF p_user_id IS NULL OR trim(p_user_id) = '' OR p_user_id = 'default_user' THEN
    RAISE EXCEPTION 'Invalid user_id provided.' USING ERRCODE = '22023';
  END IF;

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
-- 4. HARDEN FINANCIAL ATOMIC RPCS (GUARDS, ERRCODES, DEFENSE-IN-DEPTH)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_square_off_fno_position_atomic(
  p_position_id uuid,
  p_user_id text,
  p_exit_price numeric,
  p_exit_side text,
  p_brokerage numeric,
  p_exchange_charges numeric,
  p_gst numeric,
  p_stt numeric,
  p_net_pnl numeric,
  p_notes text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_role text := public.fn_get_caller_role();
  v_caller_id text := auth.uid()::text;
  v_pos record;
  v_updated jsonb;
  v_now timestamptz := timezone('utc'::text, now());
  v_exit_side text := upper(coalesce(trim(p_exit_side), ''));
BEGIN
  IF p_user_id IS NULL OR trim(p_user_id) = '' OR p_user_id = 'default_user' THEN
    RAISE EXCEPTION 'Invalid user_id provided.' USING ERRCODE = '22023';
  END IF;

  IF v_caller_role <> 'service_role' AND (v_caller_id IS NULL OR v_caller_id <> p_user_id) THEN
    RAISE EXCEPTION 'Unauthorized caller for F&O square-off.'
      USING ERRCODE = '42501';
  END IF;

  IF p_exit_price IS NULL OR p_exit_price <= 0 THEN
    RAISE EXCEPTION 'Exit price must be strictly greater than zero.' USING ERRCODE = '22023';
  END IF;

  IF v_exit_side NOT IN ('BUY', 'SELL') THEN
    RAISE EXCEPTION 'Invalid exit side: must be BUY or SELL.' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_pos
  FROM public.fno_positions
  WHERE id = p_position_id AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'code', 'NOT_FOUND', 'error', 'Position not found or unauthorized');
  END IF;

  IF v_pos.status = 'CLOSED' THEN
    RETURN jsonb_build_object('success', false, 'code', 'ALREADY_CLOSED', 'error', 'Position is already squared off and closed');
  END IF;

  UPDATE public.fno_positions
  SET status = 'CLOSED',
      exit_price = p_exit_price,
      exit_date = v_now,
      ltp = p_exit_price,
      notes = coalesce(p_notes, v_pos.notes),
      updated_at = v_now
  WHERE id = p_position_id AND user_id = p_user_id AND status = 'OPEN'
  RETURNING to_jsonb(fno_positions.*) INTO v_updated;

  IF v_updated IS NULL THEN
    RETURN jsonb_build_object('success', false, 'code', 'ALREADY_CLOSED', 'error', 'Position is already squared off and closed');
  END IF;

  INSERT INTO public.fno_trades (
    user_id, position_id, symbol, instrument_type, strike_price, expiry_date,
    side, action, quantity, price, brokerage, exchange_charges, gst, stt, pnl, notes
  )
  VALUES (
    p_user_id,
    v_pos.id,
    v_pos.symbol,
    v_pos.instrument_type,
    v_pos.strike_price,
    v_pos.expiry_date,
    v_exit_side,
    'EXIT',
    v_pos.quantity,
    p_exit_price,
    p_brokerage,
    p_exchange_charges,
    p_gst,
    p_stt,
    p_net_pnl,
    coalesce(p_notes, 'Square-off exit on Zerodha Kite at ₹' || p_exit_price::text)
  );

  RETURN jsonb_build_object('success', true, 'position', v_updated);
END;
$$;

REVOKE ALL ON FUNCTION public.fn_square_off_fno_position_atomic(uuid, text, numeric, text, numeric, numeric, numeric, numeric, numeric, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_square_off_fno_position_atomic(uuid, text, numeric, text, numeric, numeric, numeric, numeric, numeric, text) TO authenticated, service_role;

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
    RAISE EXCEPTION 'Access denied: caller is not authorized for user %.', p_user_id
      USING ERRCODE = '42501';
  END IF;

  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'Transfer amount must be strictly greater than zero.' USING ERRCODE = '22023';
  END IF;
  IF p_from_account_id = p_to_account_id THEN
    RAISE EXCEPTION 'Source and destination accounts must be distinct.' USING ERRCODE = '22023';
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

  UPDATE public.accounts
  SET balance = v_from_new_bal,
      updated_at = timezone('utc'::text, now())
  WHERE id = p_from_account_id AND user_id = p_user_id;

  UPDATE public.accounts
  SET balance = v_to_new_bal,
      updated_at = timezone('utc'::text, now())
  WHERE id = p_to_account_id AND user_id = p_user_id;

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

REVOKE ALL ON FUNCTION public.fn_record_transfer_atomic(text, uuid, uuid, numeric, date, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_record_transfer_atomic(text, uuid, uuid, numeric, date, text) TO authenticated, service_role;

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
    RAISE EXCEPTION 'Access denied: caller is not authorized for user %.', p_user_id
      USING ERRCODE = '42501';
  END IF;

  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'Expense amount must be strictly greater than zero.' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_old_rec
  FROM public.expenses
  WHERE id = p_expense_id AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Expense record % not found or unauthorized.', p_expense_id
      USING ERRCODE = 'P0002';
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
        UPDATE public.accounts
        SET balance = round((balance + v_net_delta)::numeric, 2),
            updated_at = timezone('utc'::text, now())
        WHERE id = p_account_id AND user_id = p_user_id;
      ELSE
        UPDATE public.accounts
        SET balance = round((balance - v_net_delta)::numeric, 2),
            updated_at = timezone('utc'::text, now())
        WHERE id = p_account_id AND user_id = p_user_id;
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
          UPDATE public.accounts
          SET balance = round((balance - v_old_rec.amount)::numeric, 2),
              updated_at = timezone('utc'::text, now())
          WHERE id = v_old_rec.account_id AND user_id = p_user_id;
        ELSE
          UPDATE public.accounts
          SET balance = round((balance + v_old_rec.amount)::numeric, 2),
              updated_at = timezone('utc'::text, now())
          WHERE id = v_old_rec.account_id AND user_id = p_user_id;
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
        UPDATE public.accounts
        SET balance = round((balance + p_amount)::numeric, 2),
            updated_at = timezone('utc'::text, now())
        WHERE id = p_account_id AND user_id = p_user_id;
      ELSE
        UPDATE public.accounts
        SET balance = round((balance - p_amount)::numeric, 2),
            updated_at = timezone('utc'::text, now())
        WHERE id = p_account_id AND user_id = p_user_id;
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
      tags = coalesce(p_tags, '{}'),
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
    RAISE EXCEPTION 'Access denied: caller is not authorized for user %.', p_user_id
      USING ERRCODE = '42501';
  END IF;

  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'Income amount must be strictly greater than zero.' USING ERRCODE = '22023';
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
        UPDATE public.accounts
        SET balance = round((balance - v_net_delta)::numeric, 2),
            updated_at = timezone('utc'::text, now())
        WHERE id = p_account_id AND user_id = p_user_id;
      ELSE
        UPDATE public.accounts
        SET balance = round((balance + v_net_delta)::numeric, 2),
            updated_at = timezone('utc'::text, now())
        WHERE id = p_account_id AND user_id = p_user_id;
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
          UPDATE public.accounts
          SET balance = round((balance + v_old_rec.amount)::numeric, 2),
              updated_at = timezone('utc'::text, now())
          WHERE id = v_old_rec.account_id AND user_id = p_user_id;
        ELSE
          UPDATE public.accounts
          SET balance = round((balance - v_old_rec.amount)::numeric, 2),
              updated_at = timezone('utc'::text, now())
          WHERE id = v_old_rec.account_id AND user_id = p_user_id;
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
        UPDATE public.accounts
        SET balance = round((balance - p_amount)::numeric, 2),
            updated_at = timezone('utc'::text, now())
        WHERE id = p_account_id AND user_id = p_user_id;
      ELSE
        UPDATE public.accounts
        SET balance = round((balance + p_amount)::numeric, 2),
            updated_at = timezone('utc'::text, now())
        WHERE id = p_account_id AND user_id = p_user_id;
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
      tags = coalesce(p_tags, '{}'),
      updated_at = timezone('utc'::text, now())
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
