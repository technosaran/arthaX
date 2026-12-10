-- ============================================================================
-- Migration: 20261210000000_audit_remediation_schema_and_rpcs.sql
-- Description: Full-codebase audit remediation:
--   1. Create missing Crypto & Bonds tables idempotently (with RLS, indexes, reconciliation columns)
--   2. Fix fn_prune_operational_tables (remove nonexistent idempotency_keys.expires_at reference)
--   3. Restore tenant ownership & NULL-account guards in fn_delete_transfer_atomic
--   4. Fix TOCTOU race in fn_ingest_investment_statement_atomic on BLOCKED re-ingestion
--   5. Unify last_four IS NULL resolution, advisory lock key & currency/source_statement_id propagation
--      in fn_ingest_bank_statement_atomic & fn_ingest_bank_statement_atomic_pre_period_guard
--   6. Add atomic fn_delete_bank_statement_atomic RPC
--   7. Deactivate linked recurring_rules in fn_delete_account_atomic
--   8. Switch canonical_transaction_id FKs on expenses/income from ON DELETE CASCADE to SET NULL
--   9. Drop remaining 'default_user' defaults across all tables
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. IDEMPOTENT CREATION OF BONDS & CRYPTO TABLES
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.bond_holdings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL,
  isin text NOT NULL,
  name text NOT NULL,
  issuer_name text NOT NULL,
  bond_type text NOT NULL DEFAULT 'CORPORATE' CHECK (bond_type IN ('CORPORATE', 'GOVERNMENT', 'STATE_DEVELOPMENT', 'SGB', 'TAX_FREE', 'OTHER')),
  platform text NOT NULL DEFAULT 'INDIABONDS' CHECK (platform IN ('INDIABONDS', 'GOLDENPI', 'ZERODHA', 'WINT_WEALTH', 'OTHER')),
  demat_account_id uuid REFERENCES public.accounts(id) ON DELETE SET NULL,
  demat_broker text NOT NULL DEFAULT 'ZERODHA',
  face_value numeric(15, 2) NOT NULL DEFAULT 1000.00 CHECK (face_value > 0),
  quantity numeric(14, 4) NOT NULL DEFAULT 1 CHECK (quantity >= 0),
  avg_buy_price numeric(15, 2) NOT NULL DEFAULT 1000.00 CHECK (avg_buy_price >= 0),
  invested_amount numeric(15, 2) NOT NULL DEFAULT 0 CHECK (invested_amount >= 0),
  current_price numeric(15, 2) NULL,
  coupon_rate numeric(6, 3) NOT NULL DEFAULT 0 CHECK (coupon_rate >= 0),
  ytm numeric(6, 3) NULL CHECK (ytm >= 0),
  coupon_frequency text NOT NULL DEFAULT 'ANNUAL' CHECK (coupon_frequency IN ('MONTHLY', 'QUARTERLY', 'SEMI_ANNUAL', 'ANNUAL', 'CUMULATIVE_AT_MATURITY')),
  next_coupon_date date NULL,
  maturity_date date NOT NULL,
  issue_date date NULL,
  credit_rating text NULL DEFAULT 'CRISIL AAA',
  rating_agency text NULL DEFAULT 'CRISIL',
  seniority text NOT NULL DEFAULT 'SENIOR_SECURED' CHECK (seniority IN ('SENIOR_SECURED', 'SENIOR_UNSECURED', 'SUBORDINATED_TIER_2', 'PERPETUAL_AT1', 'GOVERNMENT_GUARANTEED')),
  tax_status text NOT NULL DEFAULT 'TAXABLE' CHECK (tax_status IN ('TAXABLE', 'TAX_FREE', 'TDS_EXEMPT')),
  order_reference text NULL,
  notes text NULL,
  source text NOT NULL DEFAULT 'manual',
  demat_account text NOT NULL DEFAULT 'DEFAULT',
  last_synced_at timestamptz NULL,
  last_statement_date date NULL,
  created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
  updated_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
  CONSTRAINT uq_user_bond_isin_demat UNIQUE (user_id, isin, demat_account)
);

CREATE INDEX IF NOT EXISTS idx_bond_holdings_user ON public.bond_holdings(user_id);
CREATE INDEX IF NOT EXISTS idx_bond_holdings_isin ON public.bond_holdings(isin);
ALTER TABLE public.bond_holdings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own bond holdings" ON public.bond_holdings;
CREATE POLICY "Users can view own bond holdings" ON public.bond_holdings
  FOR SELECT TO authenticated USING (auth.uid()::text = user_id);
DROP POLICY IF EXISTS "Users can insert own bond holdings" ON public.bond_holdings;
CREATE POLICY "Users can insert own bond holdings" ON public.bond_holdings
  FOR INSERT TO authenticated WITH CHECK (auth.uid()::text = user_id);
DROP POLICY IF EXISTS "Users can update own bond holdings" ON public.bond_holdings;
CREATE POLICY "Users can update own bond holdings" ON public.bond_holdings
  FOR UPDATE TO authenticated USING (auth.uid()::text = user_id) WITH CHECK (auth.uid()::text = user_id);
DROP POLICY IF EXISTS "Users can delete own bond holdings" ON public.bond_holdings;
CREATE POLICY "Users can delete own bond holdings" ON public.bond_holdings
  FOR DELETE TO authenticated USING (auth.uid()::text = user_id);

CREATE TABLE IF NOT EXISTS public.bond_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL,
  holding_id uuid REFERENCES public.bond_holdings(id) ON DELETE CASCADE,
  isin text NOT NULL,
  type text NOT NULL CHECK (type IN ('BUY', 'SELL', 'COUPON_PAYOUT', 'MATURITY_REDEMPTION')),
  quantity numeric(14, 4) NOT NULL DEFAULT 1 CHECK (quantity >= 0),
  price numeric(15, 2) NOT NULL DEFAULT 0 CHECK (price >= 0),
  amount numeric(15, 2) NOT NULL DEFAULT 0 CHECK (amount >= 0),
  platform text NOT NULL DEFAULT 'INDIABONDS',
  demat_account_id uuid REFERENCES public.accounts(id) ON DELETE SET NULL,
  demat_account text NOT NULL DEFAULT 'DEFAULT',
  source text NOT NULL DEFAULT 'manual',
  dedup_hash text NULL,
  statement_id uuid NULL,
  transaction_date date NOT NULL DEFAULT current_date,
  notes text NULL,
  created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
);

DO $$
BEGIN
  IF to_regclass('public.bond_transactions') IS NOT NULL AND to_regclass('public.investment_statements') IS NOT NULL THEN
    ALTER TABLE public.bond_transactions DROP CONSTRAINT IF EXISTS bond_transactions_statement_id_fkey;
    ALTER TABLE public.bond_transactions
      ADD CONSTRAINT bond_transactions_statement_id_fkey
      FOREIGN KEY (statement_id) REFERENCES public.investment_statements(id) ON DELETE SET NULL;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_bond_transactions_user ON public.bond_transactions(user_id);
CREATE INDEX IF NOT EXISTS idx_bond_transactions_holding ON public.bond_transactions(holding_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_bond_tx_user_dedup
  ON public.bond_transactions(user_id, dedup_hash)
  WHERE dedup_hash IS NOT NULL;
ALTER TABLE public.bond_transactions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own bond transactions" ON public.bond_transactions;
CREATE POLICY "Users can view own bond transactions" ON public.bond_transactions
  FOR SELECT TO authenticated USING (auth.uid()::text = user_id);
DROP POLICY IF EXISTS "Users can insert own bond transactions" ON public.bond_transactions;
CREATE POLICY "Users can insert own bond transactions" ON public.bond_transactions
  FOR INSERT TO authenticated WITH CHECK (auth.uid()::text = user_id);
DROP POLICY IF EXISTS "Users can update own bond transactions" ON public.bond_transactions;
CREATE POLICY "Users can update own bond transactions" ON public.bond_transactions
  FOR UPDATE TO authenticated USING (auth.uid()::text = user_id) WITH CHECK (auth.uid()::text = user_id);
DROP POLICY IF EXISTS "Users can delete own bond transactions" ON public.bond_transactions;
CREATE POLICY "Users can delete own bond transactions" ON public.bond_transactions
  FOR DELETE TO authenticated USING (auth.uid()::text = user_id);

CREATE TABLE IF NOT EXISTS public.binance_integrations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL UNIQUE,
  api_key text NOT NULL,
  api_secret text NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  auto_sync boolean NOT NULL DEFAULT true,
  last_synced_at timestamptz NULL,
  sync_error text NULL,
  created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
  updated_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_binance_integrations_user ON public.binance_integrations(user_id);
ALTER TABLE public.binance_integrations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own binance integration" ON public.binance_integrations;
CREATE POLICY "Users can view own binance integration" ON public.binance_integrations
  FOR SELECT TO authenticated USING (auth.uid()::text = user_id);
DROP POLICY IF EXISTS "Users can insert own binance integration" ON public.binance_integrations;
CREATE POLICY "Users can insert own binance integration" ON public.binance_integrations
  FOR INSERT TO authenticated WITH CHECK (auth.uid()::text = user_id);
DROP POLICY IF EXISTS "Users can update own binance integration" ON public.binance_integrations;
CREATE POLICY "Users can update own binance integration" ON public.binance_integrations
  FOR UPDATE TO authenticated USING (auth.uid()::text = user_id) WITH CHECK (auth.uid()::text = user_id);
DROP POLICY IF EXISTS "Users can delete own binance integration" ON public.binance_integrations;
CREATE POLICY "Users can delete own binance integration" ON public.binance_integrations
  FOR DELETE TO authenticated USING (auth.uid()::text = user_id);

CREATE TABLE IF NOT EXISTS public.crypto_holdings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL,
  asset text NOT NULL,
  name text NOT NULL DEFAULT '',
  free_amount numeric(28, 8) NOT NULL DEFAULT 0 CHECK (free_amount >= 0),
  locked_amount numeric(28, 8) NOT NULL DEFAULT 0 CHECK (locked_amount >= 0),
  total_quantity numeric(28, 8) NOT NULL DEFAULT 0 CHECK (total_quantity >= 0),
  current_price_usd numeric(18, 4) NOT NULL DEFAULT 0 CHECK (current_price_usd >= 0),
  total_value_usd numeric(18, 4) NOT NULL DEFAULT 0 CHECK (total_value_usd >= 0),
  change_24h numeric(8, 2) NOT NULL DEFAULT 0,
  last_synced_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
  created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
  updated_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
  CONSTRAINT uq_crypto_user_asset UNIQUE (user_id, asset)
);

CREATE INDEX IF NOT EXISTS idx_crypto_holdings_user ON public.crypto_holdings(user_id);
CREATE INDEX IF NOT EXISTS idx_crypto_holdings_asset ON public.crypto_holdings(asset);
ALTER TABLE public.crypto_holdings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own crypto holdings" ON public.crypto_holdings;
CREATE POLICY "Users can view own crypto holdings" ON public.crypto_holdings
  FOR SELECT TO authenticated USING (auth.uid()::text = user_id);
DROP POLICY IF EXISTS "Users can insert own crypto holdings" ON public.crypto_holdings;
CREATE POLICY "Users can insert own crypto holdings" ON public.crypto_holdings
  FOR INSERT TO authenticated WITH CHECK (auth.uid()::text = user_id);
DROP POLICY IF EXISTS "Users can update own crypto holdings" ON public.crypto_holdings;
CREATE POLICY "Users can update own crypto holdings" ON public.crypto_holdings
  FOR UPDATE TO authenticated USING (auth.uid()::text = user_id) WITH CHECK (auth.uid()::text = user_id);
DROP POLICY IF EXISTS "Users can delete own crypto holdings" ON public.crypto_holdings;
CREATE POLICY "Users can delete own crypto holdings" ON public.crypto_holdings
  FOR DELETE TO authenticated USING (auth.uid()::text = user_id);

CREATE TABLE IF NOT EXISTS public.crypto_trades (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL,
  trade_id bigint NOT NULL,
  order_id bigint NOT NULL,
  symbol text NOT NULL,
  side text NOT NULL CHECK (side IN ('BUY', 'SELL')),
  price numeric(28, 8) NOT NULL DEFAULT 0 CHECK (price >= 0),
  qty numeric(28, 8) NOT NULL DEFAULT 0 CHECK (qty >= 0),
  quote_qty numeric(28, 8) NOT NULL DEFAULT 0 CHECK (quote_qty >= 0),
  commission numeric(28, 8) NOT NULL DEFAULT 0,
  commission_asset text NOT NULL DEFAULT 'USDT',
  is_buyer boolean NOT NULL,
  is_maker boolean NOT NULL DEFAULT false,
  executed_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
  CONSTRAINT uq_crypto_user_trade UNIQUE (user_id, trade_id)
);

CREATE INDEX IF NOT EXISTS idx_crypto_trades_user_sym ON public.crypto_trades(user_id, symbol);
CREATE INDEX IF NOT EXISTS idx_crypto_trades_user_time ON public.crypto_trades(user_id, executed_at DESC);
ALTER TABLE public.crypto_trades ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own crypto trades" ON public.crypto_trades;
CREATE POLICY "Users can view own crypto trades" ON public.crypto_trades
  FOR SELECT TO authenticated USING (auth.uid()::text = user_id);
DROP POLICY IF EXISTS "Users can insert own crypto trades" ON public.crypto_trades;
CREATE POLICY "Users can insert own crypto trades" ON public.crypto_trades
  FOR INSERT TO authenticated WITH CHECK (auth.uid()::text = user_id);
DROP POLICY IF EXISTS "Users can update own crypto trades" ON public.crypto_trades;
CREATE POLICY "Users can update own crypto trades" ON public.crypto_trades
  FOR UPDATE TO authenticated USING (auth.uid()::text = user_id) WITH CHECK (auth.uid()::text = user_id);
DROP POLICY IF EXISTS "Users can delete own crypto trades" ON public.crypto_trades;
CREATE POLICY "Users can delete own crypto trades" ON public.crypto_trades
  FOR DELETE TO authenticated USING (auth.uid()::text = user_id);

-- ----------------------------------------------------------------------------
-- 2. FIX fn_prune_operational_tables (use locked_until / updated_at, not expires_at)
-- ----------------------------------------------------------------------------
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
      WHERE (status IN ('COMPLETED', 'FAILED') AND updated_at < (v_now - interval '24 hours'))
         OR locked_until < (v_now - interval '24 hours')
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
      WHERE status IN ('COMPLETED', 'FAILED', 'CANCELLED')
        AND created_at < (v_now - make_interval(days => GREATEST(1, p_jobs_days)))
      LIMIT v_lim
    )
    DELETE FROM public.automation_jobs j USING doomed d WHERE j.id = d.id;
    GET DIAGNOSTICS v_jobs_deleted = ROW_COUNT;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'idempotency_deleted', v_idemp_deleted,
    'nonces_deleted', v_nonces_deleted,
    'outbox_deleted', v_outbox_deleted,
    'jobs_deleted', v_jobs_deleted
  );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_prune_operational_tables(integer, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_prune_operational_tables(integer, integer, integer) TO service_role;

-- ----------------------------------------------------------------------------
-- 3. RESTORE TENANT OWNERSHIP & NULL GUARDS IN fn_delete_transfer_atomic
-- ----------------------------------------------------------------------------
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
    RAISE EXCEPTION 'Access denied: caller is not authorized for user %.', p_user_id
      USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_tr
  FROM public.transfers
  WHERE id = p_transfer_id AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Transfer record not found or unauthorized.' USING ERRCODE = 'P0002';
  END IF;

  IF v_tr.from_account_id < v_tr.to_account_id THEN
    SELECT * INTO v_from_acc FROM public.accounts WHERE id = v_tr.from_account_id AND user_id = p_user_id FOR UPDATE;
    SELECT * INTO v_to_acc FROM public.accounts WHERE id = v_tr.to_account_id AND user_id = p_user_id FOR UPDATE;
  ELSE
    SELECT * INTO v_to_acc FROM public.accounts WHERE id = v_tr.to_account_id AND user_id = p_user_id FOR UPDATE;
    SELECT * INTO v_from_acc FROM public.accounts WHERE id = v_tr.from_account_id AND user_id = p_user_id FOR UPDATE;
  END IF;

  IF v_from_acc.id IS NOT NULL THEN
    IF v_from_acc.classification = 'liability' THEN
      UPDATE public.accounts SET balance = round((balance - v_tr.amount)::numeric, 2) WHERE id = v_tr.from_account_id AND user_id = p_user_id;
    ELSE
      UPDATE public.accounts SET balance = round((balance + v_tr.amount)::numeric, 2) WHERE id = v_tr.from_account_id AND user_id = p_user_id;
    END IF;
  END IF;

  IF v_to_acc.id IS NOT NULL THEN
    IF v_to_acc.classification = 'liability' THEN
      UPDATE public.accounts SET balance = round((balance + v_tr.amount)::numeric, 2) WHERE id = v_tr.to_account_id AND user_id = p_user_id;
    ELSE
      UPDATE public.accounts SET balance = round((balance - v_tr.amount)::numeric, 2) WHERE id = v_tr.to_account_id AND user_id = p_user_id;
    END IF;
  END IF;

  DELETE FROM public.transfers WHERE id = p_transfer_id AND user_id = p_user_id;

  IF to_regclass('public.financial_audit_logs') IS NOT NULL THEN
    INSERT INTO public.financial_audit_logs (user_id, entity_type, entity_id, action, delta_amount, old_state)
    VALUES (
      p_user_id, 'transfer', p_transfer_id, 'DELETE_AND_REVERSE', v_tr.amount,
      to_jsonb(v_tr)
    );
  END IF;

  RETURN jsonb_build_object('success', true, 'deleted_transfer_id', p_transfer_id);
END;
$$;

REVOKE ALL ON FUNCTION public.fn_delete_transfer_atomic(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_delete_transfer_atomic(uuid, text) TO authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 4. FIX TOCTOU RACE IN fn_ingest_investment_statement_atomic
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_ingest_investment_statement_atomic(
  p_user_id text,
  p_source_type text,
  p_file_name text,
  p_file_hash text,
  p_statement_date date DEFAULT NULL,
  p_period_start date DEFAULT NULL,
  p_period_end date DEFAULT NULL,
  p_holdings jsonb DEFAULT '[]'::jsonb,
  p_transactions jsonb DEFAULT '[]'::jsonb,
  p_raw_metadata jsonb DEFAULT '{}'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_role text := public.fn_get_caller_role();
  v_existing_stmt record;
  v_stmt_id uuid;
  v_effective_date date := coalesce(p_statement_date, p_period_end, current_date);
  v_raw_status text := upper(coalesce(nullif(trim(p_raw_metadata->>'parse_status'), ''), 'INGESTED'));
  v_stmt_status text := CASE
    WHEN v_raw_status IN ('INGESTED', 'SUCCESS', 'PARTIAL_SUCCESS', 'REVIEW_REQUIRED', 'FAILED') THEN v_raw_status
    ELSE 'INGESTED'
  END;
  v_parsing_status text := upper(coalesce(
    nullif(trim(p_raw_metadata->>'parsing_status'), ''),
    CASE
      WHEN v_stmt_status = 'FAILED' THEN 'FAILED'
      WHEN v_stmt_status = 'PARTIAL_SUCCESS' THEN 'PARTIAL_SUCCESS'
      ELSE 'SUCCESS'
    END
  ));
  v_completeness_status text := upper(coalesce(
    nullif(trim(p_raw_metadata->>'completeness_status'), ''),
    CASE
      WHEN v_stmt_status = 'FAILED' THEN 'INCOMPLETE'
      WHEN coalesce((p_raw_metadata->>'is_partial_snapshot')::boolean, false) OR v_stmt_status = 'PARTIAL_SUCCESS' THEN 'PARTIAL'
      ELSE 'COMPLETE'
    END
  ));
  v_identity_status text := upper(coalesce(
    nullif(trim(p_raw_metadata->>'identity_verification_status'), ''),
    nullif(trim(p_raw_metadata->>'pan_verification_status'), ''),
    'UNVERIFIED'
  ));
  v_require_approval_for_unverified boolean := coalesce((p_raw_metadata->>'require_approval_for_unverified')::boolean, false);
  v_apply_res jsonb;
  v_final_recon_status text;
BEGIN
  IF p_user_id IS NULL OR trim(p_user_id) = '' OR p_user_id = 'default_user' THEN
    RAISE EXCEPTION 'Invalid p_user_id for investment statement ingestion.' USING ERRCODE = '22023';
  END IF;

  IF p_file_hash IS NULL OR trim(p_file_hash) = '' THEN
    RAISE EXCEPTION 'Invalid p_file_hash: non-empty SHA-256 hash is required for idempotency.' USING ERRCODE = '22023';
  END IF;

  IF p_source_type IS NULL OR trim(p_source_type) = '' THEN
    RAISE EXCEPTION 'Invalid p_source_type: statement source is required.' USING ERRCODE = '22023';
  END IF;

  IF p_holdings IS NOT NULL AND jsonb_typeof(p_holdings) <> 'array' THEN
    RAISE EXCEPTION 'Invalid p_holdings: expected JSON array.' USING ERRCODE = '22023';
  END IF;

  IF p_transactions IS NOT NULL AND jsonb_typeof(p_transactions) <> 'array' THEN
    RAISE EXCEPTION 'Invalid p_transactions: expected JSON array.' USING ERRCODE = '22023';
  END IF;

  IF v_caller_role <> 'service_role' THEN
    RAISE EXCEPTION 'Unauthorized caller: fn_ingest_investment_statement_atomic requires service_role.' USING ERRCODE = '42501';
  END IF;

  IF v_parsing_status NOT IN ('SUCCESS', 'PARTIAL_SUCCESS', 'FAILED') THEN
    v_parsing_status := 'FAILED';
  END IF;
  IF v_completeness_status NOT IN ('COMPLETE', 'PARTIAL', 'INCOMPLETE') THEN
    v_completeness_status := 'PARTIAL';
  END IF;
  IF v_identity_status NOT IN ('MATCHED', 'MISMATCH', 'UNVERIFIED') THEN
    v_identity_status := 'UNVERIFIED';
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtextextended(p_user_id || chr(31) || trim(p_file_hash), 0)
  );

  SELECT id, status, import_status, reconciliation_status
  INTO v_existing_stmt
  FROM public.investment_statements
  WHERE user_id = p_user_id AND file_hash = trim(p_file_hash)
  FOR UPDATE;

  IF v_existing_stmt.id IS NOT NULL THEN
    IF v_existing_stmt.import_status = 'BLOCKED' THEN
      DELETE FROM public.investment_statements
      WHERE id = v_existing_stmt.id AND user_id = p_user_id;
    ELSE
      RETURN jsonb_build_object(
        'success', true,
        'already_ingested', true,
        'statement_id', v_existing_stmt.id,
        'status', v_existing_stmt.status,
        'import_status', 'SKIPPED_DUPLICATE',
        'existing_import_status', v_existing_stmt.import_status,
        'reconciliation_status', v_existing_stmt.reconciliation_status,
        'holdings_added', 0,
        'holdings_updated', 0,
        'transactions_imported', 0,
        'duplicates_skipped', jsonb_array_length(coalesce(p_transactions, '[]'::jsonb))
      );
    END IF;
  END IF;

  IF v_parsing_status = 'FAILED' OR v_stmt_status = 'FAILED' OR v_identity_status = 'MISMATCH' THEN
    INSERT INTO public.investment_statements (
      user_id, source_type, file_name, file_hash, statement_date, period_start, period_end,
      holdings_count, transactions_count, status,
      parsing_status, completeness_status, identity_verification_status,
      import_status, reconciliation_status, raw_metadata
    ) VALUES (
      p_user_id,
      trim(p_source_type),
      coalesce(nullif(trim(p_file_name), ''), 'statement'),
      trim(p_file_hash),
      v_effective_date,
      p_period_start,
      p_period_end,
      0,
      0,
      'FAILED',
      v_parsing_status,
      v_completeness_status,
      v_identity_status,
      'BLOCKED',
      'PENDING_REVIEW',
      coalesce(p_raw_metadata, '{}'::jsonb)
    )
    RETURNING id INTO v_stmt_id;

    RETURN jsonb_build_object(
      'success', false,
      'blocked', true,
      'already_ingested', false,
      'statement_id', v_stmt_id,
      'status', 'FAILED',
      'parsing_status', v_parsing_status,
      'completeness_status', v_completeness_status,
      'identity_verification_status', v_identity_status,
      'import_status', 'BLOCKED',
      'reconciliation_status', 'PENDING_REVIEW',
      'holdings_added', 0,
      'holdings_updated', 0,
      'transactions_imported', 0,
      'duplicates_skipped', 0
    );
  END IF;

  IF v_stmt_status = 'REVIEW_REQUIRED' OR (v_identity_status = 'UNVERIFIED' AND v_require_approval_for_unverified) THEN
    INSERT INTO public.investment_statements (
      user_id, source_type, file_name, file_hash, statement_date, period_start, period_end,
      holdings_count, transactions_count, status,
      parsing_status, completeness_status, identity_verification_status,
      import_status, reconciliation_status, quarantined_payload, raw_metadata
    ) VALUES (
      p_user_id,
      trim(p_source_type),
      coalesce(nullif(trim(p_file_name), ''), 'statement'),
      trim(p_file_hash),
      v_effective_date,
      p_period_start,
      p_period_end,
      jsonb_array_length(coalesce(p_holdings, '[]'::jsonb)),
      jsonb_array_length(coalesce(p_transactions, '[]'::jsonb)),
      'REVIEW_REQUIRED',
      v_parsing_status,
      v_completeness_status,
      v_identity_status,
      'QUARANTINED',
      'PENDING_REVIEW',
      jsonb_build_object('holdings', coalesce(p_holdings, '[]'::jsonb), 'transactions', coalesce(p_transactions, '[]'::jsonb)),
      coalesce(p_raw_metadata, '{}'::jsonb)
    )
    RETURNING id INTO v_stmt_id;

    RETURN jsonb_build_object(
      'success', true,
      'quarantined', true,
      'already_ingested', false,
      'statement_id', v_stmt_id,
      'status', 'REVIEW_REQUIRED',
      'parsing_status', v_parsing_status,
      'completeness_status', v_completeness_status,
      'identity_verification_status', v_identity_status,
      'import_status', 'QUARANTINED',
      'reconciliation_status', 'PENDING_REVIEW',
      'holdings_added', 0,
      'holdings_updated', 0,
      'transactions_imported', 0,
      'duplicates_skipped', 0
    );
  END IF;

  v_final_recon_status := CASE
    WHEN v_completeness_status IN ('PARTIAL', 'INCOMPLETE') THEN 'PARTIAL_SNAPSHOT'
    ELSE 'RECONCILED'
  END;

  INSERT INTO public.investment_statements (
    user_id, source_type, file_name, file_hash, statement_date, period_start, period_end,
    holdings_count, transactions_count, status,
    parsing_status, completeness_status, identity_verification_status,
    import_status, reconciliation_status, raw_metadata
  ) VALUES (
    p_user_id,
    trim(p_source_type),
    coalesce(nullif(trim(p_file_name), ''), 'statement'),
    trim(p_file_hash),
    v_effective_date,
    p_period_start,
    p_period_end,
    jsonb_array_length(coalesce(p_holdings, '[]'::jsonb)),
    jsonb_array_length(coalesce(p_transactions, '[]'::jsonb)),
    v_stmt_status,
    v_parsing_status,
    v_completeness_status,
    v_identity_status,
    'IMPORTED',
    v_final_recon_status,
    coalesce(p_raw_metadata, '{}'::jsonb)
  )
  RETURNING id INTO v_stmt_id;

  v_apply_res := public.fn_apply_investment_statement_payload(
    v_stmt_id,
    p_user_id,
    trim(p_source_type),
    p_statement_date,
    p_period_end,
    coalesce(p_holdings, '[]'::jsonb),
    coalesce(p_transactions, '[]'::jsonb),
    coalesce(p_raw_metadata, '{}'::jsonb)
  );

  IF coalesce((v_apply_res->>'conflict')::boolean, false) THEN
    UPDATE public.investment_statements
    SET status = 'REVIEW_REQUIRED',
        import_status = 'QUARANTINED',
        reconciliation_status = 'CONFLICT',
        conflict_details = v_apply_res->'conflicts',
        quarantined_payload = jsonb_build_object(
          'holdings', coalesce(p_holdings, '[]'::jsonb),
          'transactions', coalesce(p_transactions, '[]'::jsonb)
        )
    WHERE id = v_stmt_id AND user_id = p_user_id;

    RETURN jsonb_build_object(
      'success', false,
      'quarantined', true,
      'conflict', true,
      'already_ingested', false,
      'statement_id', v_stmt_id,
      'status', 'REVIEW_REQUIRED',
      'parsing_status', v_parsing_status,
      'completeness_status', v_completeness_status,
      'identity_verification_status', v_identity_status,
      'import_status', 'QUARANTINED',
      'reconciliation_status', 'CONFLICT',
      'conflicts', v_apply_res->'conflicts',
      'holdings_added', 0,
      'holdings_updated', 0,
      'transactions_imported', 0,
      'duplicates_skipped', 0
    );
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'quarantined', false,
    'conflict', false,
    'already_ingested', false,
    'statement_id', v_stmt_id,
    'status', v_stmt_status,
    'parsing_status', v_parsing_status,
    'completeness_status', v_completeness_status,
    'identity_verification_status', v_identity_status,
    'import_status', 'IMPORTED',
    'reconciliation_status', v_final_recon_status,
    'holdings_added', coalesce((v_apply_res->>'holdings_added')::integer, 0),
    'holdings_updated', coalesce((v_apply_res->>'holdings_updated')::integer, 0),
    'transactions_imported', coalesce((v_apply_res->>'transactions_imported')::integer, 0),
    'duplicates_skipped', coalesce((v_apply_res->>'duplicates_skipped')::integer, 0)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_ingest_investment_statement_atomic(
  text, text, text, text, date, date, date, jsonb, jsonb, jsonb
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_ingest_investment_statement_atomic(
  text, text, text, text, date, date, date, jsonb, jsonb, jsonb
) TO service_role;

-- ----------------------------------------------------------------------------
-- 5. UNIFY last_four IS NULL RESOLUTION, LOCK KEY & CURRENCY IN STATEMENT INGESTION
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
  v_tx_currency text;
  v_amt_canon text;
  v_tx_date date;
  v_is_transfer boolean;
  v_tx_ident text;
  v_base_key text;
  v_occ_counts jsonb := '{}'::jsonb;
  v_occ_idx integer := 0;
  v_dedup_raw text;
  v_dedup_hash text;
  v_tx_tags text[];
  v_tx_category text;
  v_exp_title text;
  v_is_family_debit boolean;
  v_matched_member_id text;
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

    PERFORM pg_advisory_xact_lock(
      hashtextextended(
        p_user_id || chr(31) || lower(trim(p_new_account_name)) || chr(31) || coalesce(trim(p_new_account_last_four), ''),
        0
      )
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
      v_tx_currency := upper(coalesce(nullif(trim(v_tx->>'currency'), ''), 'INR'));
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
        v_tx_currency,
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
        v_tx_tags := ARRAY['statement_import', 'verified'];
        IF jsonb_typeof(v_tx->'tags') = 'array' AND jsonb_array_length(v_tx->'tags') > 0 THEN
          SELECT ARRAY(
            SELECT DISTINCT elem
            FROM (
              SELECT unnest(ARRAY['statement_import', 'verified']) AS elem
              UNION ALL
              SELECT trim(x) FROM jsonb_array_elements_text(v_tx->'tags') AS x WHERE trim(x) <> ''
            ) t
          ) INTO v_tx_tags;
        END IF;

        IF v_dir = 'DEBIT' THEN
          v_tx_category := coalesce(nullif(v_tx->>'category', ''), coalesce(p_default_expense_category, 'Other & Contingency'));
          v_matched_member_id := nullif(trim(coalesce(v_tx->>'matched_family_member_id', '')), '');
          v_is_family_debit := (
            v_tx_category = 'Family & Child Care'
            OR upper(coalesce(v_tx->>'counterparty_type', '')) = 'FAMILY_MEMBER'
            OR v_matched_member_id IS NOT NULL
            OR 'family' = ANY(v_tx_tags)
            OR 'family_support' = ANY(v_tx_tags)
          );

          IF v_is_family_debit THEN
            SELECT ARRAY(
              SELECT DISTINCT elem
              FROM unnest(
                v_tx_tags
                || ARRAY['family', 'family_support']
                || CASE WHEN v_matched_member_id IS NOT NULL THEN ARRAY['family_member:' || v_matched_member_id] ELSE ARRAY[]::text[] END
              ) AS elem
            ) INTO v_tx_tags;
          END IF;

          IF v_is_family_debit
             AND nullif(trim(coalesce(v_tx->>'matched_family_member_name', v_tx->>'counterparty_name', '')), '') IS NOT NULL
             AND coalesce(v_tx->>'merchant_name', '') NOT ILIKE 'Money sent to %' THEN
            v_exp_title := 'Money sent to ' || trim(coalesce(v_tx->>'matched_family_member_name', v_tx->>'counterparty_name'));
          ELSE
            v_exp_title := coalesce(nullif(v_tx->>'merchant_name', ''), nullif(v_tx->>'normalized_narration', ''), 'Bank Debit');
          END IF;

          INSERT INTO public.expenses (
            user_id, account_id, amount, currency, category, expense_date, title, notes, tags, canonical_transaction_id, source_statement_id
          )
          VALUES (
            p_user_id,
            v_target_account_id,
            v_amount,
            v_tx_currency,
            v_tx_category,
            v_tx_date,
            v_exp_title,
            coalesce(p_note_prefix, 'Statement import') || ': ' || coalesce(v_tx->>'original_narration', v_tx->>'normalized_narration', ''),
            v_tx_tags,
            v_canonical_id,
            v_stmt_id
          )
          ON CONFLICT DO NOTHING;
          IF FOUND THEN
            v_inserted_expenses := v_inserted_expenses + 1;
          END IF;
        ELSIF v_dir = 'CREDIT' THEN
          INSERT INTO public.income (
            user_id, account_id, amount, currency, category, received_date, title, notes, tags, canonical_transaction_id, source_statement_id
          )
          VALUES (
            p_user_id,
            v_target_account_id,
            v_amount,
            v_tx_currency,
            coalesce(nullif(trim(v_tx->>'category'), ''), 'Other Income'),
            v_tx_date,
            coalesce(nullif(v_tx->>'counterparty_name', ''), nullif(v_tx->>'normalized_narration', ''), 'Bank Credit'),
            coalesce(p_note_prefix, 'Statement import') || ': ' || coalesce(v_tx->>'original_narration', v_tx->>'normalized_narration', ''),
            v_tx_tags,
            v_canonical_id,
            v_stmt_id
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

REVOKE ALL ON FUNCTION public.fn_ingest_bank_statement_atomic_pre_period_guard(
  text, uuid, text, text, text, text, date, date, numeric, numeric, numeric,
  numeric, text, text, text, jsonb, jsonb, text, text, text, text, text, text
) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.fn_ingest_bank_statement_atomic(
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
  v_existing_statement record;
  v_account_id uuid := p_account_id;
  v_existing_closing_balance numeric;
  v_balance_conflict boolean := false;
BEGIN
  IF p_user_id IS NULL OR trim(p_user_id) = '' OR p_user_id = 'default_user' THEN
    RAISE EXCEPTION 'Invalid p_user_id for statement ingestion.'
      USING ERRCODE = '22023';
  END IF;

  IF v_caller_role <> 'service_role'
    AND (v_caller_id IS NULL OR v_caller_id <> p_user_id) THEN
    RAISE EXCEPTION 'Unauthorized caller for statement ingestion.'
      USING ERRCODE = '42501';
  END IF;

  IF p_file_hash IS NOT NULL THEN
    SELECT id, created_at, reconciliation_status
    INTO v_existing_statement
    FROM public.bank_statements
    WHERE user_id = p_user_id AND file_hash = p_file_hash
    FOR UPDATE;

    IF FOUND THEN
      RETURN jsonb_build_object(
        'success', false,
        'duplicate', true,
        'statement_id', v_existing_statement.id,
        'created_at', v_existing_statement.created_at,
        'reconciliation_status', v_existing_statement.reconciliation_status
      );
    END IF;
  END IF;

  IF v_account_id IS NOT NULL THEN
    PERFORM 1
    FROM public.accounts
    WHERE id = v_account_id AND user_id = p_user_id
    FOR UPDATE;
  ELSIF p_new_account_name IS NOT NULL AND trim(p_new_account_name) <> '' THEN
    PERFORM pg_advisory_xact_lock(
      hashtextextended(
        p_user_id || chr(31) || lower(trim(p_new_account_name)) || chr(31) || coalesce(trim(p_new_account_last_four), ''),
        0
      )
    );

    IF p_new_account_last_four IS NOT NULL AND trim(p_new_account_last_four) <> '' THEN
      SELECT id INTO v_account_id
      FROM public.accounts
      WHERE user_id = p_user_id
        AND last_four = trim(p_new_account_last_four)
        AND lower(name) = lower(trim(p_new_account_name))
      ORDER BY created_at ASC
      LIMIT 1
      FOR UPDATE;
    ELSE
      SELECT id INTO v_account_id
      FROM public.accounts
      WHERE user_id = p_user_id
        AND last_four IS NULL
        AND lower(name) = lower(trim(p_new_account_name))
      ORDER BY created_at ASC
      LIMIT 1
      FOR UPDATE;
    END IF;
  END IF;

  IF v_account_id IS NOT NULL AND p_period_end IS NOT NULL THEN
    SELECT closing_balance
    INTO v_existing_closing_balance
    FROM public.bank_statements
    WHERE user_id = p_user_id
      AND account_id = v_account_id
      AND period_end = p_period_end
      AND reconciliation_status = 'RECONCILED'
      AND closing_balance IS DISTINCT FROM p_closing_balance
    ORDER BY created_at ASC, id ASC
    LIMIT 1;

    v_balance_conflict := FOUND;
  END IF;

  IF v_balance_conflict THEN
    RETURN jsonb_build_object(
      'success', false,
      'duplicate', false,
      'blocked', true,
      'balance_conflict', true,
      'reconciliation_status', 'REVIEW_REQUIRED',
      'balance_conflict_error',
        'A reconciled statement for this period already exists with a different closing balance. Review the statement versions before importing.'
    );
  END IF;

  RETURN public.fn_ingest_bank_statement_atomic_pre_period_guard(
    p_user_id,
    p_account_id,
    p_bank_name,
    p_statement_source,
    p_file_name,
    p_file_hash,
    p_period_start,
    p_period_end,
    p_opening_balance,
    p_closing_balance,
    p_total_credits,
    p_total_debits,
    p_reconciliation_status,
    p_reconciliation_error,
    p_parser_version,
    p_raw_metadata,
    p_transactions,
    p_note_prefix,
    p_default_expense_category,
    p_new_account_name,
    p_new_account_type,
    p_new_account_classification,
    p_new_account_last_four
  );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_ingest_bank_statement_atomic(
  text, uuid, text, text, text, text, date, date, numeric, numeric, numeric,
  numeric, text, text, text, jsonb, jsonb, text, text, text, text, text, text
) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_ingest_bank_statement_atomic(
  text, uuid, text, text, text, text, date, date, numeric, numeric, numeric,
  numeric, text, text, text, jsonb, jsonb, text, text, text, text, text, text
) TO authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 6. ATOMIC BANK STATEMENT DELETION & PURGE RPC
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_delete_bank_statement_atomic(
  p_statement_id uuid,
  p_user_id text,
  p_purge_transactions boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_role text := public.fn_get_caller_role();
  v_caller_id text := auth.uid()::text;
  v_stmt record;
  v_exp_id uuid;
  v_inc_id uuid;
  v_purged_expenses integer := 0;
  v_purged_income integer := 0;
  v_purged_canonical integer := 0;
BEGIN
  IF p_user_id IS NULL OR trim(p_user_id) = '' OR p_user_id = 'default_user' THEN
    RAISE EXCEPTION 'Invalid p_user_id for statement deletion.' USING ERRCODE = '22023';
  END IF;

  IF v_caller_role <> 'service_role' AND (v_caller_id IS NULL OR v_caller_id <> p_user_id) THEN
    RAISE EXCEPTION 'Unauthorized caller for statement deletion.' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_stmt
  FROM public.bank_statements
  WHERE id = p_statement_id AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Bank statement not found or unauthorized.' USING ERRCODE = 'P0002';
  END IF;

  IF p_purge_transactions THEN
    FOR v_exp_id IN
      SELECT id FROM public.expenses
      WHERE user_id = p_user_id
        AND (
          source_statement_id = p_statement_id
          OR canonical_transaction_id IN (
            SELECT id FROM public.canonical_transactions
            WHERE statement_id = p_statement_id AND user_id = p_user_id
          )
        )
      ORDER BY id
    LOOP
      PERFORM public.fn_delete_expense_atomic(v_exp_id, p_user_id);
      v_purged_expenses := v_purged_expenses + 1;
    END LOOP;

    FOR v_inc_id IN
      SELECT id FROM public.income
      WHERE user_id = p_user_id
        AND (
          source_statement_id = p_statement_id
          OR canonical_transaction_id IN (
            SELECT id FROM public.canonical_transactions
            WHERE statement_id = p_statement_id AND user_id = p_user_id
          )
        )
      ORDER BY id
    LOOP
      PERFORM public.fn_delete_income_atomic(v_inc_id, p_user_id);
      v_purged_income := v_purged_income + 1;
    END LOOP;

    DELETE FROM public.canonical_transactions
    WHERE statement_id = p_statement_id AND user_id = p_user_id;
    GET DIAGNOSTICS v_purged_canonical = ROW_COUNT;
  END IF;

  DELETE FROM public.bank_statements
  WHERE id = p_statement_id AND user_id = p_user_id;

  RETURN jsonb_build_object(
    'success', true,
    'deleted_statement_id', p_statement_id,
    'file_name', v_stmt.file_name,
    'purged_transactions', p_purge_transactions,
    'purged_expenses', v_purged_expenses,
    'purged_income', v_purged_income,
    'purged_canonical', v_purged_canonical
  );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_delete_bank_statement_atomic(uuid, text, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_delete_bank_statement_atomic(uuid, text, boolean) TO authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 7. DEACTIVATE LINKED recurring_rules IN fn_delete_account_atomic
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_delete_account_atomic(
  p_user_id text,
  p_account_id uuid,
  p_clear_transfers boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_id text := auth.uid()::text;
  v_caller_role text := public.fn_get_caller_role();
  v_acc record;
  v_transfer_count integer := 0;
  v_statement_count integer := 0;
  v_deleted_transfers integer := 0;
BEGIN
  IF p_user_id IS NULL OR trim(p_user_id) = '' OR p_user_id = 'default_user' THEN
    RAISE EXCEPTION 'Invalid user_id parameter provided for account deletion'
      USING ERRCODE = '22023';
  END IF;

  IF v_caller_role != 'service_role' AND (v_caller_id IS NULL OR v_caller_id != p_user_id) THEN
    RAISE EXCEPTION 'fn_delete_account_atomic: Unauthorized caller % for user %', v_caller_id, p_user_id
      USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_acc
  FROM public.accounts
  WHERE id = p_account_id AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Account % not found or access denied.', p_account_id
      USING ERRCODE = 'P0002';
  END IF;

  IF v_acc.id = '00000000-0000-0000-0000-000000000001'::uuid
     OR upper(coalesce(v_acc.last_four, '')) = 'CASH'
     OR lower(coalesce(v_acc.type, '')) IN ('liquid cash', 'cash')
     OR lower(coalesce(v_acc.name, '')) IN ('cash in hand', 'cash wallet') THEN
    RAISE EXCEPTION 'Cash in Hand is a permanent built-in card and cannot be deleted.'
      USING ERRCODE = '22023';
  END IF;

  IF lower(coalesce(v_acc.name, '')) LIKE '%zerodha%'
     OR lower(coalesce(v_acc.name, '')) LIKE '%kite%' THEN
    RAISE EXCEPTION 'Zerodha Trading & Demat is an integrated account and cannot be deleted here.'
      USING ERRCODE = '22023';
  END IF;

  SELECT count(*)::integer INTO v_transfer_count
  FROM public.transfers
  WHERE user_id = p_user_id
    AND (from_account_id = p_account_id OR to_account_id = p_account_id);

  SELECT count(*)::integer INTO v_statement_count
  FROM public.bank_statements
  WHERE user_id = p_user_id
    AND account_id = p_account_id;

  IF v_transfer_count > 0 AND NOT p_clear_transfers THEN
    RAISE EXCEPTION 'Account "%" has % linked transfer record(s). Confirm removal to clear them before unlinking.', v_acc.name, v_transfer_count
      USING ERRCODE = '23503';
  END IF;

  IF v_transfer_count > 0 THEN
    DELETE FROM public.transfers
    WHERE user_id = p_user_id
      AND (from_account_id = p_account_id OR to_account_id = p_account_id);
    GET DIAGNOSTICS v_deleted_transfers = ROW_COUNT;
  END IF;

  -- Pause recurring rules bound to this account before account deletion sets FKs to NULL
  IF to_regclass('public.recurring_rules') IS NOT NULL THEN
    UPDATE public.recurring_rules
    SET is_active = false,
        updated_at = timezone('utc'::text, now())
    WHERE user_id = p_user_id
      AND is_active = true
      AND (from_account_id = p_account_id OR to_account_id = p_account_id);
  END IF;

  DELETE FROM public.accounts
  WHERE id = p_account_id AND user_id = p_user_id;

  INSERT INTO public.financial_audit_logs (
    user_id, entity_type, entity_id, action, delta_amount, old_state
  ) VALUES (
    p_user_id,
    'account',
    p_account_id,
    'DELETE',
    v_acc.balance,
    jsonb_build_object(
      'name', v_acc.name,
      'type', v_acc.type,
      'balance', v_acc.balance,
      'cleared_transfers', v_deleted_transfers,
      'cascaded_statements', v_statement_count
    )
  );

  RETURN jsonb_build_object(
    'success', true,
    'deleted_account_id', p_account_id,
    'account_name', v_acc.name,
    'cleared_transfers', v_deleted_transfers,
    'cleared_statements', v_statement_count
  );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_delete_account_atomic(text, uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_delete_account_atomic(text, uuid, boolean) TO authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 8. SWITCH canonical_transaction_id FKs FROM CASCADE TO ON DELETE SET NULL
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.expenses') IS NOT NULL AND to_regclass('public.canonical_transactions') IS NOT NULL THEN
    ALTER TABLE public.expenses DROP CONSTRAINT IF EXISTS expenses_canonical_transaction_id_fkey;
    ALTER TABLE public.expenses
      ADD CONSTRAINT expenses_canonical_transaction_id_fkey
      FOREIGN KEY (canonical_transaction_id) REFERENCES public.canonical_transactions(id) ON DELETE SET NULL;
  END IF;

  IF to_regclass('public.income') IS NOT NULL AND to_regclass('public.canonical_transactions') IS NOT NULL THEN
    ALTER TABLE public.income DROP CONSTRAINT IF EXISTS income_canonical_transaction_id_fkey;
    ALTER TABLE public.income
      ADD CONSTRAINT income_canonical_transaction_id_fkey
      FOREIGN KEY (canonical_transaction_id) REFERENCES public.canonical_transactions(id) ON DELETE SET NULL;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 9. DROP REMAINING 'default_user' DEFAULTS ACROSS ALL USER TABLES
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  t text;
  tables_to_harden text[] := ARRAY[
    'family_members',
    'family_goals',
    'family_responsibilities',
    'family_emergency_vault',
    'transfers',
    'recurring_rules',
    'stock_holdings',
    'stock_transactions',
    'fno_positions',
    'fno_trades',
    'mutual_fund_holdings',
    'mutual_fund_transactions',
    'zerodha_integrations',
    'bullion_holdings',
    'bullion_transactions',
    'investment_statements',
    'bond_holdings',
    'bond_transactions',
    'crypto_holdings',
    'crypto_trades'
  ];
BEGIN
  FOREACH t IN ARRAY tables_to_harden LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I ALTER COLUMN user_id DROP DEFAULT', t);
    END IF;
  END LOOP;
END $$;

COMMIT;
