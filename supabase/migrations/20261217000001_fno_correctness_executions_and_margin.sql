-- ============================================================================
-- Migration: 20261217000001_fno_correctness_executions_and_margin.sql
-- Description: F&O Financial Correctness Remediation (Additive Migration)
--   1. Adds broker/user margin, spot, IV, broker_greeks, and reconciled realized P&L
--      columns to public.fno_positions (eliminating hardcoded ₹1.1L/lot assumptions).
--   2. Adds execution_id, sebi_charges, stamp_duty, gross_pnl, and
--      allocated_entry_charges to public.fno_trades with per-user execution_id uniqueness.
--   3. Creates public.fno_executions for idempotent, position-linked execution tracking
--      supporting partial exits, multiple entries/adds, and duplicate execution prevention.
--   4. Enforces strict authenticated-only RLS and grants on public.fno_executions.
--   5. Adds SECURITY DEFINER RPC fn_record_fno_execution_atomic with row locking,
--      execution_id deduplication, and clean partial-exit quantity updates.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. ADDITIVE COLUMNS ON public.fno_positions
-- ----------------------------------------------------------------------------
ALTER TABLE public.fno_positions
  ADD COLUMN IF NOT EXISTS broker_margin numeric(15, 2) NULL,
  ADD COLUMN IF NOT EXISTS margin_source text NOT NULL DEFAULT 'UNAVAILABLE',
  ADD COLUMN IF NOT EXISTS underlying_spot numeric(15, 4) NULL,
  ADD COLUMN IF NOT EXISTS implied_volatility numeric(10, 6) NULL,
  ADD COLUMN IF NOT EXISTS broker_greeks jsonb NULL,
  ADD COLUMN IF NOT EXISTS realized_pnl numeric(15, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS closed_quantity numeric(14, 4) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS original_quantity numeric(14, 4) NULL,
  ADD COLUMN IF NOT EXISTS broker_contract_symbol text NULL,
  ADD COLUMN IF NOT EXISTS external_position_key text NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'fno_positions_broker_margin_non_neg'
  ) THEN
    ALTER TABLE public.fno_positions
      ADD CONSTRAINT fno_positions_broker_margin_non_neg
      CHECK (broker_margin IS NULL OR broker_margin >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'fno_positions_margin_source_check'
  ) THEN
    ALTER TABLE public.fno_positions
      ADD CONSTRAINT fno_positions_margin_source_check
      CHECK (margin_source IN ('BROKER_REPORTED', 'USER_SUPPLIED', 'PREMIUM_PAID', 'UNAVAILABLE'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'fno_positions_underlying_spot_pos'
  ) THEN
    ALTER TABLE public.fno_positions
      ADD CONSTRAINT fno_positions_underlying_spot_pos
      CHECK (underlying_spot IS NULL OR underlying_spot > 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'fno_positions_iv_non_neg'
  ) THEN
    ALTER TABLE public.fno_positions
      ADD CONSTRAINT fno_positions_iv_non_neg
      CHECK (implied_volatility IS NULL OR implied_volatility >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'fno_positions_closed_qty_non_neg'
  ) THEN
    ALTER TABLE public.fno_positions
      ADD CONSTRAINT fno_positions_closed_qty_non_neg
      CHECK (closed_quantity >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'fno_positions_original_qty_pos'
  ) THEN
    ALTER TABLE public.fno_positions
      ADD CONSTRAINT fno_positions_original_qty_pos
      CHECK (original_quantity IS NULL OR original_quantity > 0);
  END IF;
END $$;

-- Backfill original_quantity safely where NULL without overwriting existing values
UPDATE public.fno_positions
SET original_quantity = quantity + coalesce(closed_quantity, 0)
WHERE original_quantity IS NULL;

-- Backfill margin_source for long options that currently sit at UNAVAILABLE without broker_margin
UPDATE public.fno_positions
SET margin_source = 'PREMIUM_PAID'
WHERE margin_source = 'UNAVAILABLE'
  AND broker_margin IS NULL
  AND instrument_type IN ('CE', 'PE')
  AND side = 'BUY';

-- ----------------------------------------------------------------------------
-- 2. ADDITIVE COLUMNS & DEDUP INDEX ON public.fno_trades
-- ----------------------------------------------------------------------------
ALTER TABLE public.fno_trades
  ADD COLUMN IF NOT EXISTS execution_id text NULL,
  ADD COLUMN IF NOT EXISTS sebi_charges numeric(10, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS stamp_duty numeric(10, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS gross_pnl numeric(15, 2) NULL,
  ADD COLUMN IF NOT EXISTS allocated_entry_charges numeric(10, 2) NOT NULL DEFAULT 0;

CREATE UNIQUE INDEX IF NOT EXISTS uq_fno_trades_user_execution_id
  ON public.fno_trades(user_id, execution_id)
  WHERE execution_id IS NOT NULL;

-- ----------------------------------------------------------------------------
-- 3. CANONICAL EXECUTION LEDGER: public.fno_executions
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.fno_executions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL,
  position_id uuid NOT NULL REFERENCES public.fno_positions(id) ON DELETE CASCADE,
  execution_id text NOT NULL,
  symbol text NOT NULL,
  instrument_type text NOT NULL CHECK (instrument_type IN ('CE', 'PE', 'FUT')),
  strike_price numeric(15, 2) NULL,
  expiry_date date NOT NULL,
  side text NOT NULL CHECK (side IN ('BUY', 'SELL')),
  action text NOT NULL CHECK (action IN ('ENTRY', 'ADD', 'PARTIAL_EXIT', 'EXIT', 'ROLLOVER')),
  quantity numeric(14, 4) NOT NULL CHECK (quantity > 0),
  price numeric(15, 2) NOT NULL CHECK (price >= 0),
  brokerage numeric(10, 2) NOT NULL DEFAULT 0,
  exchange_charges numeric(10, 2) NOT NULL DEFAULT 0,
  sebi_charges numeric(10, 2) NOT NULL DEFAULT 0,
  stamp_duty numeric(10, 2) NOT NULL DEFAULT 0,
  gst numeric(10, 2) NOT NULL DEFAULT 0,
  stt numeric(10, 2) NOT NULL DEFAULT 0,
  total_charges numeric(10, 2) NOT NULL DEFAULT 0,
  allocated_entry_charges numeric(10, 2) NOT NULL DEFAULT 0,
  gross_pnl numeric(15, 2) NOT NULL DEFAULT 0,
  net_pnl numeric(15, 2) NOT NULL DEFAULT 0,
  source text NOT NULL DEFAULT 'API' CHECK (source IN ('MANUAL', 'ZERODHA_SYNC', 'API', 'BACKFILL')),
  executed_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
  notes text NULL,
  created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
  CONSTRAINT uq_fno_executions_user_exec_id UNIQUE (user_id, execution_id)
);

CREATE INDEX IF NOT EXISTS idx_fno_executions_user_date
  ON public.fno_executions(user_id, executed_at DESC);

CREATE INDEX IF NOT EXISTS idx_fno_executions_position_exec
  ON public.fno_executions(position_id, executed_at ASC, created_at ASC);

-- ----------------------------------------------------------------------------
-- 4. STRICT RLS & LEAST-PRIVILEGE GRANTS ON public.fno_executions
-- ----------------------------------------------------------------------------
ALTER TABLE public.fno_executions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own fno executions" ON public.fno_executions;
CREATE POLICY "Users can view own fno executions" ON public.fno_executions
  FOR SELECT TO authenticated
  USING (auth.uid() IS NOT NULL AND auth.uid()::text = user_id);

DROP POLICY IF EXISTS "Users can insert own fno executions" ON public.fno_executions;
CREATE POLICY "Users can insert own fno executions" ON public.fno_executions
  FOR INSERT TO authenticated
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND auth.uid()::text = user_id
    AND EXISTS (
      SELECT 1 FROM public.fno_positions p
      WHERE p.id = fno_executions.position_id
        AND p.user_id = auth.uid()::text
    )
  );

DROP POLICY IF EXISTS "Users can update own fno executions" ON public.fno_executions;
CREATE POLICY "Users can update own fno executions" ON public.fno_executions
  FOR UPDATE TO authenticated
  USING (auth.uid() IS NOT NULL AND auth.uid()::text = user_id)
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND auth.uid()::text = user_id
    AND EXISTS (
      SELECT 1 FROM public.fno_positions p
      WHERE p.id = fno_executions.position_id
        AND p.user_id = auth.uid()::text
    )
  );

DROP POLICY IF EXISTS "Users can delete own fno executions" ON public.fno_executions;
CREATE POLICY "Users can delete own fno executions" ON public.fno_executions
  FOR DELETE TO authenticated
  USING (auth.uid() IS NOT NULL AND auth.uid()::text = user_id);

REVOKE ALL ON TABLE public.fno_executions FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.fno_executions TO authenticated;
GRANT ALL ON TABLE public.fno_executions TO service_role;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime'
  ) AND NOT EXISTS (
    SELECT 1
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'fno_executions'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.fno_executions;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 5. ATOMIC F&O EXECUTION & PARTIAL-EXIT RECONCILIATION RPC
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_record_fno_execution_atomic(
  p_position_id uuid,
  p_user_id text,
  p_execution_id text,
  p_action text,
  p_side text,
  p_quantity numeric,
  p_price numeric,
  p_brokerage numeric DEFAULT 0,
  p_exchange_charges numeric DEFAULT 0,
  p_sebi_charges numeric DEFAULT 0,
  p_stamp_duty numeric DEFAULT 0,
  p_gst numeric DEFAULT 0,
  p_stt numeric DEFAULT 0,
  p_allocated_entry_charges numeric DEFAULT 0,
  p_gross_pnl numeric DEFAULT 0,
  p_net_pnl numeric DEFAULT 0,
  p_new_avg_price numeric DEFAULT NULL,
  p_source text DEFAULT 'API',
  p_executed_at timestamptz DEFAULT timezone('utc'::text, now()),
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
  v_existing_exec record;
  v_existing_pos jsonb;
  v_updated_pos jsonb;
  v_inserted_exec jsonb;
  v_now timestamptz := timezone('utc'::text, now());
  v_exec_time timestamptz := coalesce(p_executed_at, v_now);
  v_exec_id text := nullif(trim(coalesce(p_execution_id, '')), '');
  v_action text := upper(coalesce(trim(p_action), ''));
  v_side text := upper(coalesce(trim(p_side), ''));
  v_source text := upper(coalesce(trim(p_source), 'API'));
  v_total_charges numeric(10, 2);
  v_remaining_qty numeric(14, 4);
  v_new_qty numeric(14, 4);
  v_new_lots numeric(10, 2);
  v_new_avg numeric(15, 2);
  v_new_realized numeric(15, 2);
BEGIN
  IF p_user_id IS NULL OR trim(p_user_id) = '' OR p_user_id = 'default_user' THEN
    RAISE EXCEPTION 'Invalid user_id provided.' USING ERRCODE = '22023';
  END IF;

  IF v_caller_role <> 'service_role' AND (v_caller_id IS NULL OR v_caller_id <> p_user_id) THEN
    RAISE EXCEPTION 'Unauthorized caller for F&O execution recording.'
      USING ERRCODE = '42501';
  END IF;

  IF v_exec_id IS NULL THEN
    RAISE EXCEPTION 'execution_id is required.' USING ERRCODE = '22023';
  END IF;

  IF v_action NOT IN ('ENTRY', 'ADD', 'PARTIAL_EXIT', 'EXIT', 'ROLLOVER') THEN
    RAISE EXCEPTION 'Invalid execution action: %.', v_action USING ERRCODE = '22023';
  END IF;

  IF v_side NOT IN ('BUY', 'SELL') THEN
    RAISE EXCEPTION 'Invalid execution side: must be BUY or SELL.' USING ERRCODE = '22023';
  END IF;

  IF p_quantity IS NULL OR p_quantity <= 0 THEN
    RAISE EXCEPTION 'Execution quantity must be strictly positive.' USING ERRCODE = '22023';
  END IF;

  IF p_price IS NULL OR p_price < 0 THEN
    RAISE EXCEPTION 'Execution price must be non-negative.' USING ERRCODE = '22023';
  END IF;

  IF v_source NOT IN ('MANUAL', 'ZERODHA_SYNC', 'API', 'BACKFILL') THEN
    v_source := 'API';
  END IF;

  -- Idempotency check on (user_id, execution_id)
  SELECT * INTO v_existing_exec
  FROM public.fno_executions
  WHERE user_id = p_user_id AND execution_id = v_exec_id;

  IF FOUND THEN
    IF v_existing_exec.position_id <> p_position_id THEN
      RETURN jsonb_build_object(
        'success', false,
        'deduplicated', true,
        'code', 'EXECUTION_ID_CONFLICT',
        'error', 'execution_id is already associated with a different position'
      );
    END IF;

    SELECT to_jsonb(p.*) INTO v_existing_pos
    FROM public.fno_positions p
    WHERE p.id = v_existing_exec.position_id AND p.user_id = p_user_id;

    RETURN jsonb_build_object(
      'success', true,
      'deduplicated', true,
      'execution', to_jsonb(v_existing_exec),
      'position', v_existing_pos
    );
  END IF;

  -- Lock target position row
  SELECT * INTO v_pos
  FROM public.fno_positions
  WHERE id = p_position_id AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'code', 'NOT_FOUND', 'error', 'Position not found or unauthorized');
  END IF;

  v_total_charges := round((
    coalesce(p_brokerage, 0) +
    coalesce(p_exchange_charges, 0) +
    coalesce(p_sebi_charges, 0) +
    coalesce(p_stamp_duty, 0) +
    coalesce(p_gst, 0) +
    coalesce(p_stt, 0)
  )::numeric, 2);

  IF v_action IN ('PARTIAL_EXIT', 'EXIT') THEN
    IF v_pos.status = 'CLOSED' THEN
      RETURN jsonb_build_object('success', false, 'code', 'ALREADY_CLOSED', 'error', 'Position is already squared off and closed');
    END IF;

    IF p_quantity > v_pos.quantity THEN
      RETURN jsonb_build_object(
        'success', false,
        'code', 'INSUFFICIENT_OPEN_QUANTITY',
        'error', 'Exit quantity exceeds remaining open position quantity'
      );
    END IF;

    v_remaining_qty := round((v_pos.quantity - p_quantity)::numeric, 4);
    v_new_realized := round((coalesce(v_pos.realized_pnl, 0) + coalesce(p_net_pnl, 0))::numeric, 2);

    IF v_remaining_qty <= 0 THEN
      UPDATE public.fno_positions
      SET original_quantity = coalesce(v_pos.original_quantity, v_pos.quantity),
          status = 'CLOSED',
          exit_price = p_price,
          exit_date = v_exec_time,
          ltp = p_price,
          closed_quantity = round((coalesce(v_pos.closed_quantity, 0) + p_quantity)::numeric, 4),
          realized_pnl = v_new_realized,
          notes = coalesce(p_notes, v_pos.notes),
          updated_at = v_now
      WHERE id = p_position_id AND user_id = p_user_id AND status = 'OPEN'
      RETURNING to_jsonb(fno_positions.*) INTO v_updated_pos;
    ELSE
      v_action := 'PARTIAL_EXIT';
      v_new_lots := greatest(0.01, round((v_remaining_qty / greatest(v_pos.lot_size, 1))::numeric, 2));
      UPDATE public.fno_positions
      SET original_quantity = coalesce(v_pos.original_quantity, v_pos.quantity),
          status = 'OPEN',
          quantity = v_remaining_qty,
          lots = v_new_lots,
          ltp = p_price,
          closed_quantity = round((coalesce(v_pos.closed_quantity, 0) + p_quantity)::numeric, 4),
          realized_pnl = v_new_realized,
          notes = coalesce(p_notes, v_pos.notes),
          updated_at = v_now
      WHERE id = p_position_id AND user_id = p_user_id AND status = 'OPEN'
      RETURNING to_jsonb(fno_positions.*) INTO v_updated_pos;
    END IF;

    IF v_updated_pos IS NULL THEN
      RETURN jsonb_build_object('success', false, 'code', 'ALREADY_CLOSED', 'error', 'Position could not be updated');
    END IF;
  ELSIF v_action = 'ADD' THEN
    IF v_pos.status = 'CLOSED' THEN
      RETURN jsonb_build_object('success', false, 'code', 'ALREADY_CLOSED', 'error', 'Cannot add execution to a closed position');
    END IF;

    v_new_qty := round((v_pos.quantity + p_quantity)::numeric, 4);
    v_new_lots := greatest(0.01, round((v_new_qty / greatest(v_pos.lot_size, 1))::numeric, 2));
    v_new_avg := coalesce(
      p_new_avg_price,
      round((((v_pos.avg_price * v_pos.quantity) + (p_price * p_quantity)) / v_new_qty)::numeric, 2)
    );

    UPDATE public.fno_positions
    SET original_quantity = round((coalesce(v_pos.original_quantity, v_pos.quantity) + p_quantity)::numeric, 4),
        quantity = v_new_qty,
        lots = v_new_lots,
        avg_price = v_new_avg,
        notes = coalesce(p_notes, v_pos.notes),
        updated_at = v_now
    WHERE id = p_position_id AND user_id = p_user_id AND status = 'OPEN'
    RETURNING to_jsonb(fno_positions.*) INTO v_updated_pos;
  ELSE
    -- ENTRY or ROLLOVER logging against locked position
    v_updated_pos := to_jsonb(v_pos);
  END IF;

  INSERT INTO public.fno_executions (
    user_id, position_id, execution_id, symbol, instrument_type, strike_price, expiry_date,
    side, action, quantity, price, brokerage, exchange_charges, sebi_charges, stamp_duty,
    gst, stt, total_charges, allocated_entry_charges, gross_pnl, net_pnl,
    source, executed_at, notes
  )
  VALUES (
    p_user_id, v_pos.id, v_exec_id, v_pos.symbol, v_pos.instrument_type, v_pos.strike_price, v_pos.expiry_date,
    v_side, v_action, p_quantity, p_price, coalesce(p_brokerage, 0), coalesce(p_exchange_charges, 0),
    coalesce(p_sebi_charges, 0), coalesce(p_stamp_duty, 0), coalesce(p_gst, 0), coalesce(p_stt, 0),
    v_total_charges, coalesce(p_allocated_entry_charges, 0), coalesce(p_gross_pnl, 0), coalesce(p_net_pnl, 0),
    v_source, v_exec_time, p_notes
  )
  RETURNING to_jsonb(fno_executions.*) INTO v_inserted_exec;

  INSERT INTO public.fno_trades (
    user_id, position_id, execution_id, symbol, instrument_type, strike_price, expiry_date,
    side, action, quantity, price, brokerage, exchange_charges, sebi_charges, stamp_duty,
    gst, stt, allocated_entry_charges, gross_pnl, pnl, trade_date, notes
  )
  VALUES (
    p_user_id, v_pos.id, v_exec_id, v_pos.symbol, v_pos.instrument_type, v_pos.strike_price, v_pos.expiry_date,
    v_side, v_action, p_quantity, p_price, coalesce(p_brokerage, 0), coalesce(p_exchange_charges, 0),
    coalesce(p_sebi_charges, 0), coalesce(p_stamp_duty, 0), coalesce(p_gst, 0), coalesce(p_stt, 0),
    coalesce(p_allocated_entry_charges, 0), coalesce(p_gross_pnl, 0), coalesce(p_net_pnl, 0),
    v_exec_time, coalesce(p_notes, v_action || ' execution at ₹' || p_price::text)
  )
  ON CONFLICT (user_id, execution_id) WHERE execution_id IS NOT NULL DO NOTHING;

  RETURN jsonb_build_object(
    'success', true,
    'deduplicated', false,
    'position', v_updated_pos,
    'execution', v_inserted_exec
  );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_record_fno_execution_atomic(
  uuid, text, text, text, text, numeric, numeric,
  numeric, numeric, numeric, numeric, numeric, numeric,
  numeric, numeric, numeric, numeric, text, timestamptz, text
) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.fn_record_fno_execution_atomic(
  uuid, text, text, text, text, numeric, numeric,
  numeric, numeric, numeric, numeric, numeric, numeric,
  numeric, numeric, numeric, numeric, text, timestamptz, text
) TO authenticated, service_role;

COMMIT;
