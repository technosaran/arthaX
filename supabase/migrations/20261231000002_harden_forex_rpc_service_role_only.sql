-- Migration: 20261231000002_harden_forex_rpc_service_role_only.sql
-- Purpose:
-- 1. Restrict fn_create_forex_position_atomic and fn_square_off_forex_position_atomic strictly
--    to service_role execution so authenticated clients cannot directly invoke these RPCs
--    with fabricated P&L values (p_leg_pnl / p_updated_realized_pnl).
-- 2. Enforce database-level realized P&L invariant checks when currency matches prior state
--    or quote/fee currency, alongside existing FOR UPDATE row locking and search_path hardening.

BEGIN;

CREATE OR REPLACE FUNCTION public.fn_create_forex_position_atomic(
  p_user_id text,
  p_pair text,
  p_base_currency text,
  p_quote_currency text,
  p_direction text,
  p_market_type text,
  p_units numeric,
  p_entry_rate numeric,
  p_current_rate numeric,
  p_margin_used numeric,
  p_margin_currency text,
  p_broker text,
  p_opened_at date,
  p_fees numeric,
  p_fee_currency text,
  p_notes text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_role text := public.fn_get_caller_role();
  v_dir text := upper(coalesce(trim(p_direction), ''));
  v_mkt text := upper(coalesce(trim(p_market_type), 'SPOT'));
  v_side text;
  v_pos record;
  v_trade record;
  v_now timestamptz := timezone('utc'::text, now());
BEGIN
  IF v_caller_role IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Unauthorized caller for Forex position creation: service_role required.'
      USING ERRCODE = '42501';
  END IF;

  IF p_user_id IS NULL OR trim(p_user_id) = '' OR p_user_id = 'default_user' THEN
    RAISE EXCEPTION 'Invalid user_id provided.' USING ERRCODE = '22023';
  END IF;

  IF v_dir NOT IN ('LONG', 'SHORT') THEN
    RAISE EXCEPTION 'Invalid direction: must be LONG or SHORT.' USING ERRCODE = '22023';
  END IF;

  IF v_mkt NOT IN ('SPOT', 'CURRENCY_FUTURES', 'CURRENCY_OPTIONS', 'FORWARD') THEN
    RAISE EXCEPTION 'Invalid market_type.' USING ERRCODE = '22023';
  END IF;

  IF p_units IS NULL OR p_units <= 0 OR p_entry_rate IS NULL OR p_entry_rate <= 0 THEN
    RAISE EXCEPTION 'Units and entry_rate must be strictly greater than zero.' USING ERRCODE = '22023';
  END IF;

  IF coalesce(p_margin_used, 0) < 0 OR coalesce(p_fees, 0) < 0 THEN
    RAISE EXCEPTION 'Margin and fees must be non-negative.' USING ERRCODE = '22023';
  END IF;

  v_side := CASE WHEN v_dir = 'LONG' THEN 'BUY' ELSE 'SELL' END;

  INSERT INTO public.forex_positions (
    user_id,
    pair,
    base_currency,
    quote_currency,
    direction,
    market_type,
    units,
    entry_rate,
    current_rate,
    margin_used,
    margin_currency,
    broker,
    status,
    opened_at,
    notes,
    created_at,
    updated_at
  )
  VALUES (
    p_user_id,
    upper(trim(p_pair)),
    upper(trim(p_base_currency)),
    upper(trim(p_quote_currency)),
    v_dir,
    v_mkt,
    p_units,
    p_entry_rate,
    coalesce(p_current_rate, p_entry_rate),
    coalesce(p_margin_used, 0),
    upper(coalesce(nullif(trim(p_margin_currency), ''), 'INR')),
    nullif(trim(coalesce(p_broker, '')), ''),
    'OPEN',
    coalesce(p_opened_at, (timezone('Asia/Kolkata', now()))::date),
    nullif(trim(coalesce(p_notes, '')), ''),
    v_now,
    v_now
  )
  RETURNING * INTO v_pos;

  INSERT INTO public.forex_trades (
    user_id,
    position_id,
    pair,
    side,
    action,
    units,
    rate,
    fees,
    fee_currency,
    pnl,
    pnl_currency,
    trade_date,
    broker,
    notes,
    created_at
  )
  VALUES (
    p_user_id,
    v_pos.id,
    v_pos.pair,
    v_side,
    'ENTRY',
    p_units,
    p_entry_rate,
    coalesce(p_fees, 0),
    upper(coalesce(nullif(trim(p_fee_currency), ''), 'INR')),
    0,
    'INR',
    v_pos.opened_at,
    v_pos.broker,
    v_pos.notes,
    v_now
  )
  RETURNING * INTO v_trade;

  RETURN jsonb_build_object(
    'success', true,
    'position', to_jsonb(v_pos),
    'trade', to_jsonb(v_trade)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_create_forex_position_atomic(
  text, text, text, text, text, text, numeric, numeric, numeric, numeric, text, text, date, numeric, text, text
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_create_forex_position_atomic(
  text, text, text, text, text, text, numeric, numeric, numeric, numeric, text, text, date, numeric, text, text
) TO service_role;

CREATE OR REPLACE FUNCTION public.fn_square_off_forex_position_atomic(
  p_position_id uuid,
  p_user_id text,
  p_exit_rate numeric,
  p_exit_units numeric,
  p_fees numeric,
  p_fee_currency text,
  p_leg_pnl numeric,
  p_updated_realized_pnl numeric,
  p_pnl_currency text,
  p_exit_date date,
  p_expected_open_units numeric DEFAULT NULL,
  p_notes text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_role text := public.fn_get_caller_role();
  v_pos record;
  v_effective_exit_units numeric;
  v_is_partial boolean;
  v_remaining_units numeric;
  v_close_side text;
  v_action text;
  v_updated_pos jsonb;
  v_trade record;
  v_now timestamptz := timezone('utc'::text, now());
  v_pnl_ccy text := upper(coalesce(nullif(trim(p_pnl_currency), ''), 'INR'));
  v_fee_ccy text := upper(coalesce(nullif(trim(p_fee_currency), ''), 'INR'));
  v_expected_quote_pnl numeric;
BEGIN
  IF v_caller_role IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Unauthorized caller for Forex square-off: service_role required.'
      USING ERRCODE = '42501';
  END IF;

  IF p_user_id IS NULL OR trim(p_user_id) = '' OR p_user_id = 'default_user' THEN
    RAISE EXCEPTION 'Invalid user_id provided.' USING ERRCODE = '22023';
  END IF;

  IF p_exit_rate IS NULL OR p_exit_rate <= 0 THEN
    RAISE EXCEPTION 'Exit rate must be strictly greater than zero.' USING ERRCODE = '22023';
  END IF;

  IF p_exit_units IS NOT NULL AND p_exit_units <= 0 THEN
    RAISE EXCEPTION 'Exit units must be strictly greater than zero.' USING ERRCODE = '22023';
  END IF;

  IF coalesce(p_fees, 0) < 0 THEN
    RAISE EXCEPTION 'Fees must be non-negative.' USING ERRCODE = '22023';
  END IF;

  IF p_leg_pnl IS NULL OR p_updated_realized_pnl IS NULL THEN
    RAISE EXCEPTION 'Leg and cumulative realized P&L values are required.' USING ERRCODE = '22023';
  END IF;

  IF v_pnl_ccy !~ '^[A-Z]{3}$' OR v_fee_ccy !~ '^[A-Z]{3}$' THEN
    RAISE EXCEPTION 'Invalid currency code.' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_pos
  FROM public.forex_positions
  WHERE id = p_position_id AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'code', 'NOT_FOUND', 'error', 'Forex position not found.');
  END IF;

  IF v_pos.status = 'CLOSED' THEN
    RETURN jsonb_build_object('success', false, 'code', 'ALREADY_CLOSED', 'error', 'Position is already closed.');
  END IF;

  IF p_expected_open_units IS NOT NULL AND abs(v_pos.units - p_expected_open_units) > 0.000001 THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'CONCURRENT_MODIFICATION',
      'error', 'Position units changed concurrently; please retry.'
    );
  END IF;

  v_effective_exit_units := coalesce(p_exit_units, v_pos.units);
  IF v_effective_exit_units > v_pos.units + 0.000001 THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'EXCEEDS_OPEN_UNITS',
      'error', 'Exit units cannot exceed remaining open position units.'
    );
  END IF;

  v_effective_exit_units := least(v_pos.units, v_effective_exit_units);

  -- Enforce P&L mathematical consistency inside the database lock when units/currencies match directly.
  IF v_pnl_ccy = upper(v_pos.quote_currency) AND v_fee_ccy = upper(v_pos.quote_currency) THEN
    v_expected_quote_pnl := CASE
      WHEN v_pos.direction = 'LONG'
        THEN (p_exit_rate - v_pos.entry_rate) * v_effective_exit_units - coalesce(p_fees, 0)
      ELSE (v_pos.entry_rate - p_exit_rate) * v_effective_exit_units - coalesce(p_fees, 0)
    END;
    IF abs(p_leg_pnl - v_expected_quote_pnl) > 0.05 THEN
      RAISE EXCEPTION 'Leg P&L mismatch against position entry/exit rates and fees.'
        USING ERRCODE = '22023';
    END IF;
  END IF;

  IF coalesce(v_pos.realized_pnl, 0) = 0 THEN
    IF abs(p_updated_realized_pnl - p_leg_pnl) > 0.02 THEN
      RAISE EXCEPTION 'Initial realized P&L must match leg P&L.'
        USING ERRCODE = '22023';
    END IF;
  ELSIF upper(coalesce(v_pos.realized_pnl_currency, 'INR')) = v_pnl_ccy THEN
    IF abs(p_updated_realized_pnl - (v_pos.realized_pnl + p_leg_pnl)) > 0.02 THEN
      RAISE EXCEPTION 'Cumulative realized P&L must equal prior realized P&L plus leg P&L.'
        USING ERRCODE = '22023';
    END IF;
  END IF;

  v_is_partial := v_effective_exit_units < (v_pos.units - 0.000001);
  v_remaining_units := CASE
    WHEN v_is_partial THEN round((v_pos.units - v_effective_exit_units)::numeric, 6)
    ELSE v_pos.units
  END;

  v_close_side := CASE WHEN v_pos.direction = 'LONG' THEN 'SELL' ELSE 'BUY' END;
  v_action := CASE WHEN v_is_partial THEN 'PARTIAL_EXIT' ELSE 'EXIT' END;

  UPDATE public.forex_positions
  SET units = v_remaining_units,
      status = CASE WHEN v_is_partial THEN 'OPEN' ELSE 'CLOSED' END,
      exit_rate = CASE WHEN v_is_partial THEN v_pos.exit_rate ELSE p_exit_rate END,
      exit_date = CASE WHEN v_is_partial THEN v_pos.exit_date ELSE coalesce(p_exit_date, (timezone('Asia/Kolkata', now()))::date) END,
      current_rate = p_exit_rate,
      realized_pnl = p_updated_realized_pnl,
      realized_pnl_currency = v_pnl_ccy,
      updated_at = v_now
  WHERE id = p_position_id AND user_id = p_user_id AND status = 'OPEN'
  RETURNING to_jsonb(forex_positions.*) INTO v_updated_pos;

  IF v_updated_pos IS NULL THEN
    RETURN jsonb_build_object('success', false, 'code', 'ALREADY_CLOSED', 'error', 'Position is already closed.');
  END IF;

  INSERT INTO public.forex_trades (
    user_id,
    position_id,
    pair,
    side,
    action,
    units,
    rate,
    fees,
    fee_currency,
    pnl,
    pnl_currency,
    trade_date,
    broker,
    notes,
    created_at
  )
  VALUES (
    p_user_id,
    v_pos.id,
    v_pos.pair,
    v_close_side,
    v_action,
    v_effective_exit_units,
    p_exit_rate,
    coalesce(p_fees, 0),
    v_fee_ccy,
    p_leg_pnl,
    v_pnl_ccy,
    coalesce(p_exit_date, (timezone('Asia/Kolkata', now()))::date),
    v_pos.broker,
    nullif(trim(coalesce(p_notes, '')), ''),
    v_now
  )
  RETURNING * INTO v_trade;

  RETURN jsonb_build_object(
    'success', true,
    'position', v_updated_pos,
    'trade', to_jsonb(v_trade),
    'isPartial', v_is_partial
  );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_square_off_forex_position_atomic(
  uuid, text, numeric, numeric, numeric, text, numeric, numeric, text, date, numeric, text
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_square_off_forex_position_atomic(
  uuid, text, numeric, numeric, numeric, text, numeric, numeric, text, date, numeric, text
) TO service_role;

COMMIT;
