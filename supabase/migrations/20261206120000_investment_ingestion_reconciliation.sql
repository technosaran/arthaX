-- ============================================================================
-- Migration: 20261206120000_investment_ingestion_reconciliation.sql
-- Description:
--   1. Creates public.investment_statements for CAS/CSV file-hash idempotency.
--   2. Adds gmail_integrations.last_cas_sync_at for 365-day CAS backfill & cursoring.
--   3. Adds per-demat isolation (demat_account), ISIN, source provenance, dedup_hash,
--      and corporate action support (DIVIDEND, BONUS, SPLIT) across stock/MF/bond tables.
--   4. Creates service_role atomic RPC fn_ingest_investment_statement_atomic.
--   5. Updates fn_wipe_user_data to include investment_statements.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. INVESTMENT STATEMENTS TABLE
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.investment_statements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL DEFAULT coalesce(auth.uid()::text, 'default_user'),
  source_type text NOT NULL,
  file_name text NOT NULL,
  file_hash text NOT NULL,
  statement_date date NULL,
  period_start date NULL,
  period_end date NULL,
  holdings_count integer NOT NULL DEFAULT 0,
  transactions_count integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'INGESTED',
  raw_metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
  CONSTRAINT uq_investment_statements_user_hash UNIQUE (user_id, file_hash)
);

CREATE INDEX IF NOT EXISTS idx_investment_statements_user ON public.investment_statements(user_id, created_at DESC);
ALTER TABLE public.investment_statements ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own investment statements" ON public.investment_statements;
CREATE POLICY "Users can view own investment statements"
  ON public.investment_statements FOR SELECT TO authenticated
  USING (auth.uid()::text = user_id);

DROP POLICY IF EXISTS "Users can insert own investment statements" ON public.investment_statements;
CREATE POLICY "Users can insert own investment statements"
  ON public.investment_statements FOR INSERT TO authenticated
  WITH CHECK (auth.uid()::text = user_id);

DROP POLICY IF EXISTS "Users can update own investment statements" ON public.investment_statements;
CREATE POLICY "Users can update own investment statements"
  ON public.investment_statements FOR UPDATE TO authenticated
  USING (auth.uid()::text = user_id)
  WITH CHECK (auth.uid()::text = user_id);

DROP POLICY IF EXISTS "Users can delete own investment statements" ON public.investment_statements;
CREATE POLICY "Users can delete own investment statements"
  ON public.investment_statements FOR DELETE TO authenticated
  USING (auth.uid()::text = user_id);

-- ----------------------------------------------------------------------------
-- 2. GMAIL CAS SYNC CHECKPOINT
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.gmail_integrations') IS NOT NULL THEN
    ALTER TABLE public.gmail_integrations
      ADD COLUMN IF NOT EXISTS last_cas_sync_at timestamptz NULL;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 3. STOCK HOLDINGS & TRANSACTIONS RECONCILIATION COLUMNS
-- ----------------------------------------------------------------------------
ALTER TABLE public.stock_holdings
  ADD COLUMN IF NOT EXISTS isin text NULL,
  ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'manual',
  ADD COLUMN IF NOT EXISTS demat_account text NOT NULL DEFAULT 'DEFAULT',
  ADD COLUMN IF NOT EXISTS last_synced_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS last_statement_date date NULL;

UPDATE public.stock_holdings SET demat_account = 'DEFAULT' WHERE demat_account IS NULL;

ALTER TABLE public.stock_holdings DROP CONSTRAINT IF EXISTS uq_user_symbol_exchange;
ALTER TABLE public.stock_holdings DROP CONSTRAINT IF EXISTS uq_user_symbol_exchange_demat;
ALTER TABLE public.stock_holdings
  ADD CONSTRAINT uq_user_symbol_exchange_demat UNIQUE (user_id, symbol, exchange, demat_account);

CREATE INDEX IF NOT EXISTS idx_stock_holdings_user_isin
  ON public.stock_holdings(user_id, isin)
  WHERE isin IS NOT NULL;

ALTER TABLE public.stock_transactions
  ADD COLUMN IF NOT EXISTS amount numeric(15, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS split_ratio numeric(12, 6) NULL,
  ADD COLUMN IF NOT EXISTS isin text NULL,
  ADD COLUMN IF NOT EXISTS demat_account text NOT NULL DEFAULT 'DEFAULT',
  ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'manual',
  ADD COLUMN IF NOT EXISTS dedup_hash text NULL,
  ADD COLUMN IF NOT EXISTS statement_id uuid NULL REFERENCES public.investment_statements(id) ON DELETE SET NULL;

DO $$
DECLARE
  v_con record;
BEGIN
  FOR v_con IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON c.conrelid = t.oid
    JOIN pg_namespace n ON t.relnamespace = n.oid
    WHERE n.nspname = 'public' AND t.relname = 'stock_transactions' AND c.contype = 'c'
      AND (pg_get_constraintdef(c.oid) ILIKE '%type%' OR pg_get_constraintdef(c.oid) ILIKE '%quantity%')
  LOOP
    EXECUTE format('ALTER TABLE public.stock_transactions DROP CONSTRAINT IF EXISTS %I', v_con.conname);
  END LOOP;
END $$;

ALTER TABLE public.stock_transactions
  ADD CONSTRAINT chk_stock_tx_type CHECK (type IN ('BUY', 'SELL', 'DIVIDEND', 'BONUS', 'SPLIT')),
  ADD CONSTRAINT chk_stock_tx_qty CHECK (quantity >= 0);

CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_tx_user_dedup
  ON public.stock_transactions(user_id, dedup_hash)
  WHERE dedup_hash IS NOT NULL;

-- ----------------------------------------------------------------------------
-- 4. MUTUAL FUND HOLDINGS & TRANSACTIONS RECONCILIATION COLUMNS
-- ----------------------------------------------------------------------------
ALTER TABLE public.mutual_fund_holdings
  ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'manual',
  ADD COLUMN IF NOT EXISTS last_synced_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS last_statement_date date NULL;

CREATE INDEX IF NOT EXISTS idx_mf_holdings_user_isin
  ON public.mutual_fund_holdings(user_id, isin)
  WHERE isin IS NOT NULL;

ALTER TABLE public.mutual_fund_transactions
  ADD COLUMN IF NOT EXISTS isin text NULL,
  ADD COLUMN IF NOT EXISTS folio_number text NULL,
  ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'manual',
  ADD COLUMN IF NOT EXISTS dedup_hash text NULL,
  ADD COLUMN IF NOT EXISTS statement_id uuid NULL REFERENCES public.investment_statements(id) ON DELETE SET NULL;

DO $$
DECLARE
  v_con record;
BEGIN
  FOR v_con IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON c.conrelid = t.oid
    JOIN pg_namespace n ON t.relnamespace = n.oid
    WHERE n.nspname = 'public' AND t.relname = 'mutual_fund_transactions' AND c.contype = 'c'
      AND (pg_get_constraintdef(c.oid) ILIKE '%type%' OR pg_get_constraintdef(c.oid) ILIKE '%units%')
  LOOP
    EXECUTE format('ALTER TABLE public.mutual_fund_transactions DROP CONSTRAINT IF EXISTS %I', v_con.conname);
  END LOOP;
END $$;

ALTER TABLE public.mutual_fund_transactions
  ADD CONSTRAINT chk_mf_tx_type CHECK (type IN ('SIP', 'BUY', 'SELL', 'SWITCH_IN', 'SWITCH_OUT', 'DIVIDEND', 'BONUS')),
  ADD CONSTRAINT chk_mf_tx_units CHECK (units >= 0);

CREATE UNIQUE INDEX IF NOT EXISTS uq_mf_tx_user_dedup
  ON public.mutual_fund_transactions(user_id, dedup_hash)
  WHERE dedup_hash IS NOT NULL;

-- ----------------------------------------------------------------------------
-- 5. BOND HOLDINGS & TRANSACTIONS RECONCILIATION COLUMNS
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.bond_holdings') IS NOT NULL THEN
    ALTER TABLE public.bond_holdings
      ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'manual',
      ADD COLUMN IF NOT EXISTS demat_account text NOT NULL DEFAULT 'DEFAULT',
      ADD COLUMN IF NOT EXISTS last_synced_at timestamptz NULL,
      ADD COLUMN IF NOT EXISTS last_statement_date date NULL;

    UPDATE public.bond_holdings SET demat_account = 'DEFAULT' WHERE demat_account IS NULL;

    ALTER TABLE public.bond_holdings DROP CONSTRAINT IF EXISTS uq_user_bond_isin;
    ALTER TABLE public.bond_holdings DROP CONSTRAINT IF EXISTS uq_user_bond_isin_demat;
    ALTER TABLE public.bond_holdings
      ADD CONSTRAINT uq_user_bond_isin_demat UNIQUE (user_id, isin, demat_account);
  END IF;

  IF to_regclass('public.bond_transactions') IS NOT NULL THEN
    ALTER TABLE public.bond_transactions
      ADD COLUMN IF NOT EXISTS demat_account text NOT NULL DEFAULT 'DEFAULT',
      ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'manual',
      ADD COLUMN IF NOT EXISTS dedup_hash text NULL,
      ADD COLUMN IF NOT EXISTS statement_id uuid NULL REFERENCES public.investment_statements(id) ON DELETE SET NULL;

    DECLARE
      v_bcon record;
    BEGIN
      FOR v_bcon IN
        SELECT c.conname
        FROM pg_constraint c
        JOIN pg_class t ON c.conrelid = t.oid
        JOIN pg_namespace n ON t.relnamespace = n.oid
        WHERE n.nspname = 'public' AND t.relname = 'bond_transactions' AND c.contype = 'c'
          AND pg_get_constraintdef(c.oid) ILIKE '%quantity%'
      LOOP
        EXECUTE format('ALTER TABLE public.bond_transactions DROP CONSTRAINT IF EXISTS %I', v_bcon.conname);
      END LOOP;
    END;

    ALTER TABLE public.bond_transactions
      ADD CONSTRAINT chk_bond_tx_qty CHECK (quantity >= 0);

    CREATE UNIQUE INDEX IF NOT EXISTS uq_bond_tx_user_dedup
      ON public.bond_transactions(user_id, dedup_hash)
      WHERE dedup_hash IS NOT NULL;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 6. ATOMIC INVESTMENT STATEMENT INGESTION & RECONCILIATION RPC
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
  v_existing_stmt_id uuid;
  v_stmt_id uuid;
  v_has_explicit_date boolean := (p_statement_date IS NOT NULL OR p_period_end IS NOT NULL);
  v_effective_date date := coalesce(p_statement_date, p_period_end, current_date);
  v_has_holdings_snapshot boolean := (jsonb_array_length(coalesce(p_holdings, '[]'::jsonb)) > 0);
  v_h jsonb;
  v_t jsonb;
  v_asset text;
  v_isin text;
  v_demat text;
  v_symbol text;
  v_exchange text;
  v_folio text;
  v_scheme_code text;
  v_found_scheme_code text;
  v_existing_id uuid;
  v_existing_source text;
  v_existing_synced_at timestamptz;
  v_existing_stmt_date date;
  v_existing_isin text;
  v_holdings_added integer := 0;
  v_holdings_updated integer := 0;
  v_tx_imported integer := 0;
  v_dup_skipped integer := 0;
  v_row_count integer := 0;
  v_resolved_holding_id uuid;
  v_tx_type text;
  v_dedup_hash text;
  v_is_rta_verified boolean;
  v_source_ref text;
  v_cls_date date;
  v_cls_version text;
  v_units numeric;
  v_price numeric;
  v_amount numeric;
  v_recon_qty numeric;
  v_recon_avg numeric;
  v_new_qty numeric;
BEGIN
  IF p_user_id IS NULL OR trim(p_user_id) = '' OR p_user_id = 'default_user' THEN
    RAISE EXCEPTION 'Invalid p_user_id for investment statement ingestion.' USING ERRCODE = '22023';
  END IF;

  IF v_caller_role <> 'service_role' THEN
    RAISE EXCEPTION 'Unauthorized caller: fn_ingest_investment_statement_atomic requires service_role.' USING ERRCODE = '42501';
  END IF;

  SELECT id INTO v_existing_stmt_id
  FROM public.investment_statements
  WHERE user_id = p_user_id AND file_hash = p_file_hash
  LIMIT 1;

  IF v_existing_stmt_id IS NOT NULL THEN
    RETURN jsonb_build_object(
      'success', true,
      'already_ingested', true,
      'statement_id', v_existing_stmt_id,
      'holdings_added', 0,
      'holdings_updated', 0,
      'transactions_imported', 0,
      'duplicates_skipped', jsonb_array_length(coalesce(p_transactions, '[]'::jsonb))
    );
  END IF;

  INSERT INTO public.investment_statements (
    user_id, source_type, file_name, file_hash, statement_date, period_start, period_end,
    holdings_count, transactions_count, status, raw_metadata
  ) VALUES (
    p_user_id,
    coalesce(nullif(trim(p_source_type), ''), 'UNKNOWN'),
    coalesce(nullif(trim(p_file_name), ''), 'statement'),
    p_file_hash,
    v_effective_date,
    p_period_start,
    p_period_end,
    jsonb_array_length(coalesce(p_holdings, '[]'::jsonb)),
    jsonb_array_length(coalesce(p_transactions, '[]'::jsonb)),
    'INGESTED',
    coalesce(p_raw_metadata, '{}'::jsonb)
  )
  RETURNING id INTO v_stmt_id;

  -- Reconcile holdings
  FOR v_h IN SELECT value FROM jsonb_array_elements(coalesce(p_holdings, '[]'::jsonb)) LOOP
    v_asset := upper(coalesce(v_h->>'asset_class', ''));
    v_isin := nullif(upper(trim(coalesce(v_h->>'isin', ''))), '');
    v_demat := coalesce(nullif(trim(coalesce(v_h->>'demat_account', '')), ''), 'DEFAULT');

    IF v_asset = 'STOCK' THEN
      v_symbol := upper(coalesce(nullif(trim(v_h->>'symbol'), ''), v_isin, left(coalesce(v_h->>'name', 'STOCK'), 16)));
      v_exchange := upper(coalesce(nullif(trim(v_h->>'exchange'), ''), 'NSE'));
      v_existing_id := NULL;

      IF v_isin IS NOT NULL THEN
        SELECT id, source, last_synced_at, last_statement_date
        INTO v_existing_id, v_existing_source, v_existing_synced_at, v_existing_stmt_date
        FROM public.stock_holdings
        WHERE user_id = p_user_id AND demat_account = v_demat AND isin = v_isin
        LIMIT 1;
      END IF;

      IF v_existing_id IS NULL THEN
        SELECT id, source, last_synced_at, last_statement_date, isin
        INTO v_existing_id, v_existing_source, v_existing_synced_at, v_existing_stmt_date, v_existing_isin
        FROM public.stock_holdings
        WHERE user_id = p_user_id AND demat_account = v_demat AND symbol = v_symbol AND exchange = v_exchange
          AND (v_isin IS NULL OR isin IS NULL OR isin = v_isin)
        LIMIT 1;
      END IF;

      IF v_existing_id IS NOT NULL THEN
        IF v_existing_source = 'zerodha_api' AND (NOT v_has_explicit_date OR (v_existing_synced_at IS NOT NULL AND v_existing_synced_at::date > v_effective_date)) THEN
          UPDATE public.stock_holdings
          SET isin = coalesce(isin, v_isin),
              last_statement_date = CASE WHEN v_has_explicit_date THEN greatest(coalesce(last_statement_date, v_effective_date), v_effective_date) ELSE last_statement_date END,
              updated_at = timezone('utc'::text, now())
          WHERE id = v_existing_id;
        ELSIF v_effective_date >= coalesce(v_existing_stmt_date, '1900-01-01'::date) THEN
          UPDATE public.stock_holdings
          SET isin = coalesce(isin, v_isin),
              quantity = greatest(coalesce((v_h->>'quantity')::numeric, quantity), 0),
              avg_buy_price = CASE WHEN greatest(coalesce((v_h->>'quantity')::numeric, quantity), 0) = 0 THEN 0 WHEN coalesce((v_h->>'avg_cost')::numeric, 0) > 0 THEN (v_h->>'avg_cost')::numeric ELSE avg_buy_price END,
              source = CASE WHEN v_existing_source = 'zerodha_api' THEN v_existing_source ELSE 'cas_statement' END,
              last_statement_date = v_effective_date,
              updated_at = timezone('utc'::text, now())
          WHERE id = v_existing_id;
          v_holdings_updated := v_holdings_updated + 1;
        END IF;
      ELSE
        -- Prevent collision if same inferred symbol in same demat is already occupied by a different ISIN
        IF v_isin IS NOT NULL AND EXISTS (
          SELECT 1 FROM public.stock_holdings
          WHERE user_id = p_user_id AND demat_account = v_demat AND symbol = v_symbol AND exchange = (CASE WHEN v_exchange IN ('NSE', 'BSE') THEN v_exchange ELSE 'NSE' END)
            AND isin IS NOT NULL AND isin <> v_isin
        ) THEN
          v_symbol := left(v_symbol, 11) || '_' || right(v_isin, 4);
        END IF;

        INSERT INTO public.stock_holdings (
          user_id, symbol, exchange, company_name, sector, quantity, avg_buy_price,
          isin, source, demat_account, last_statement_date, notes
        ) VALUES (
          p_user_id,
          v_symbol,
          CASE WHEN v_exchange IN ('NSE', 'BSE') THEN v_exchange ELSE 'NSE' END,
          coalesce(nullif(trim(v_h->>'name'), ''), v_symbol),
          coalesce(nullif(trim(v_h->>'sector'), ''), 'Other'),
          greatest(coalesce((v_h->>'quantity')::numeric, 0), 0),
          greatest(coalesce((v_h->>'avg_cost')::numeric, 0), 0),
          v_isin,
          CASE WHEN upper(p_source_type) LIKE '%CSV%' THEN 'broker_csv' ELSE 'cas_statement' END,
          v_demat,
          v_effective_date,
          coalesce(v_h->>'notes', 'Imported via ' || p_source_type)
        )
        ON CONFLICT (user_id, symbol, exchange, demat_account) DO UPDATE
        SET isin = coalesce(public.stock_holdings.isin, EXCLUDED.isin),
            last_statement_date = greatest(coalesce(public.stock_holdings.last_statement_date, EXCLUDED.last_statement_date), EXCLUDED.last_statement_date);
        v_holdings_added := v_holdings_added + 1;
      END IF;

    ELSIF v_asset = 'MUTUAL_FUND' THEN
      v_folio := coalesce(nullif(trim(coalesce(v_h->>'folio_number', '')), ''), CASE WHEN v_demat <> 'DEFAULT' THEN v_demat ELSE 'SOA_DEFAULT' END);
      v_scheme_code := coalesce(nullif(trim(coalesce(v_h->>'scheme_code', '')), ''), v_isin, left(coalesce(v_h->>'name', 'MF'), 32));
      v_is_rta_verified := coalesce((v_h->>'rta_verified')::boolean, false) OR upper(coalesce(v_h->>'classification_source', '')) = 'RTA_VERIFIED';
      v_source_ref := coalesce(nullif(trim(coalesce(v_h->>'source_reference', '')), ''), v_scheme_code);
      v_cls_date := coalesce((v_h->>'classification_date')::date, v_effective_date);
      v_cls_version := coalesce(nullif(trim(coalesce(v_h->>'classification_version', '')), ''), 'CAS_AMFI_V1');

      SELECT id, source, last_synced_at, last_statement_date
      INTO v_existing_id, v_existing_source, v_existing_synced_at, v_existing_stmt_date
      FROM public.mutual_fund_holdings
      WHERE user_id = p_user_id
        AND (
          (scheme_code = v_scheme_code AND folio_number = v_folio)
          OR (v_isin IS NOT NULL AND isin = v_isin AND folio_number = v_folio)
        )
      LIMIT 1;

      IF v_existing_id IS NOT NULL THEN
        IF v_existing_source = 'zerodha_api' AND (NOT v_has_explicit_date OR (v_existing_synced_at IS NOT NULL AND v_existing_synced_at::date > v_effective_date)) THEN
          UPDATE public.mutual_fund_holdings
          SET isin = coalesce(isin, v_isin),
              last_statement_date = CASE WHEN v_has_explicit_date THEN greatest(coalesce(last_statement_date, v_effective_date), v_effective_date) ELSE last_statement_date END,
              updated_at = timezone('utc'::text, now())
          WHERE id = v_existing_id;
        ELSIF v_effective_date >= coalesce(v_existing_stmt_date, '1900-01-01'::date) THEN
          UPDATE public.mutual_fund_holdings
          SET isin = coalesce(isin, v_isin),
              units = greatest(coalesce((v_h->>'quantity')::numeric, units), 0),
              avg_nav = CASE WHEN greatest(coalesce((v_h->>'quantity')::numeric, units), 0) = 0 THEN 0 WHEN coalesce((v_h->>'avg_cost')::numeric, 0) > 0 THEN (v_h->>'avg_cost')::numeric ELSE avg_nav END,
              invested_amount = CASE
                WHEN greatest(coalesce((v_h->>'quantity')::numeric, units), 0) = 0 THEN 0
                WHEN v_h ? 'invested_amount' AND coalesce((v_h->>'invested_amount')::numeric, 0) >= 0 THEN (v_h->>'invested_amount')::numeric
                ELSE invested_amount
              END,
              current_nav = CASE WHEN coalesce((v_h->>'current_price')::numeric, 0) > 0 THEN (v_h->>'current_price')::numeric ELSE current_nav END,
              category = coalesce(nullif(trim(v_h->>'category'), ''), category),
              sub_category = coalesce(nullif(trim(coalesce(v_h->>'sub_category', '')), ''), sub_category),
              classification_source = CASE WHEN v_is_rta_verified THEN 'RTA_VERIFIED' ELSE classification_source END,
              source_reference = CASE WHEN v_is_rta_verified THEN v_source_ref ELSE source_reference END,
              classification_date = CASE WHEN v_is_rta_verified THEN v_cls_date ELSE classification_date END,
              classification_version = CASE WHEN v_is_rta_verified THEN v_cls_version ELSE classification_version END,
              verified_by = CASE WHEN v_is_rta_verified THEN 'CAS_INGESTION' ELSE verified_by END,
              verified_at = CASE WHEN v_is_rta_verified THEN timezone('utc'::text, now()) ELSE verified_at END,
              provenance_record = CASE WHEN v_is_rta_verified THEN coalesce(v_h->'provenance_record', provenance_record) ELSE provenance_record END,
              last_statement_date = v_effective_date,
              updated_at = timezone('utc'::text, now())
          WHERE id = v_existing_id;
          v_holdings_updated := v_holdings_updated + 1;
        END IF;
      ELSE
        INSERT INTO public.mutual_fund_holdings (
          user_id, scheme_code, scheme_name, fund_house, category, sub_category,
          plan_type, dividend_option, folio_number, units, avg_nav, invested_amount,
          current_nav, isin, source, last_statement_date,
          classification_source, source_reference, classification_date, classification_version,
          verified_by, verified_at, provenance_record, notes
        ) VALUES (
          p_user_id,
          v_scheme_code,
          coalesce(nullif(trim(v_h->>'name'), ''), v_scheme_code),
          coalesce(nullif(trim(v_h->>'fund_house'), ''), 'Other'),
          coalesce(nullif(trim(v_h->>'category'), ''), 'Equity'),
          nullif(trim(coalesce(v_h->>'sub_category', '')), ''),
          CASE WHEN v_h->>'plan_type' IN ('Direct', 'Regular') THEN v_h->>'plan_type' ELSE 'Direct' END,
          CASE WHEN v_h->>'dividend_option' IN ('Growth', 'IDCW', 'Bonus') THEN v_h->>'dividend_option' ELSE 'Growth' END,
          v_folio,
          greatest(coalesce((v_h->>'quantity')::numeric, 0), 0),
          greatest(coalesce((v_h->>'avg_cost')::numeric, 0), 0),
          CASE WHEN greatest(coalesce((v_h->>'quantity')::numeric, 0), 0) = 0 THEN 0 ELSE greatest(coalesce((v_h->>'invested_amount')::numeric, 0), 0) END,
          greatest(coalesce((v_h->>'current_price')::numeric, 0), 0),
          v_isin,
          CASE WHEN upper(p_source_type) LIKE '%CSV%' THEN 'broker_csv' ELSE 'cas_statement' END,
          v_effective_date,
          CASE WHEN v_is_rta_verified THEN 'RTA_VERIFIED' ELSE 'USER_DECLARED' END,
          CASE WHEN v_is_rta_verified THEN v_source_ref ELSE NULL END,
          CASE WHEN v_is_rta_verified THEN v_cls_date ELSE NULL END,
          CASE WHEN v_is_rta_verified THEN v_cls_version ELSE NULL END,
          CASE WHEN v_is_rta_verified THEN 'CAS_INGESTION' ELSE 'USER' END,
          CASE WHEN v_is_rta_verified THEN timezone('utc'::text, now()) ELSE NULL END,
          CASE WHEN v_is_rta_verified THEN v_h->'provenance_record' ELSE NULL END,
          'Imported via ' || p_source_type
        )
        ON CONFLICT (user_id, scheme_code, folio_number) DO UPDATE
        SET isin = coalesce(public.mutual_fund_holdings.isin, EXCLUDED.isin),
            last_statement_date = greatest(coalesce(public.mutual_fund_holdings.last_statement_date, EXCLUDED.last_statement_date), EXCLUDED.last_statement_date);
        v_holdings_added := v_holdings_added + 1;
      END IF;

    ELSIF v_asset = 'BOND' AND v_isin IS NOT NULL AND to_regclass('public.bond_holdings') IS NOT NULL THEN
      SELECT id, source, last_synced_at, last_statement_date
      INTO v_existing_id, v_existing_source, v_existing_synced_at, v_existing_stmt_date
      FROM public.bond_holdings
      WHERE user_id = p_user_id AND isin = v_isin AND demat_account = v_demat
      LIMIT 1;

      IF v_existing_id IS NOT NULL THEN
        IF v_existing_source = 'zerodha_api' AND (NOT v_has_explicit_date OR (v_existing_synced_at IS NOT NULL AND v_existing_synced_at::date > v_effective_date)) THEN
          UPDATE public.bond_holdings
          SET last_statement_date = CASE WHEN v_has_explicit_date THEN greatest(coalesce(last_statement_date, v_effective_date), v_effective_date) ELSE last_statement_date END,
              updated_at = timezone('utc'::text, now())
          WHERE id = v_existing_id;
        ELSIF v_effective_date >= coalesce(v_existing_stmt_date, '1900-01-01'::date) THEN
          UPDATE public.bond_holdings
          SET quantity = greatest(coalesce((v_h->>'quantity')::numeric, quantity), 0),
              avg_buy_price = CASE WHEN greatest(coalesce((v_h->>'quantity')::numeric, quantity), 0) = 0 THEN 0 WHEN coalesce((v_h->>'avg_cost')::numeric, 0) > 0 THEN (v_h->>'avg_cost')::numeric ELSE avg_buy_price END,
              invested_amount = CASE
                WHEN greatest(coalesce((v_h->>'quantity')::numeric, quantity), 0) = 0 THEN 0
                WHEN coalesce((v_h->>'invested_amount')::numeric, 0) > 0 THEN (v_h->>'invested_amount')::numeric
                ELSE greatest(coalesce((v_h->>'quantity')::numeric, quantity), 0) * coalesce(nullif((v_h->>'avg_cost')::numeric, 0), avg_buy_price)
              END,
              current_price = CASE WHEN coalesce((v_h->>'current_price')::numeric, 0) > 0 THEN (v_h->>'current_price')::numeric ELSE current_price END,
              last_statement_date = v_effective_date,
              updated_at = timezone('utc'::text, now())
          WHERE id = v_existing_id;
          v_holdings_updated := v_holdings_updated + 1;
        END IF;
      ELSE
        INSERT INTO public.bond_holdings (
          user_id, isin, name, issuer_name, bond_type, platform, demat_broker, demat_account,
          face_value, quantity, avg_buy_price, invested_amount, current_price, coupon_rate,
          maturity_date, source, last_statement_date, notes
        ) VALUES (
          p_user_id,
          v_isin,
          coalesce(nullif(trim(v_h->>'name'), ''), v_isin),
          coalesce(nullif(trim(v_h->>'issuer_name'), ''), 'Issuer'),
          CASE WHEN v_h->>'bond_type' IN ('CORPORATE', 'GOVERNMENT', 'STATE_DEVELOPMENT', 'SGB', 'TAX_FREE', 'OTHER') THEN v_h->>'bond_type' ELSE 'CORPORATE' END,
          CASE WHEN v_h->>'platform' IN ('INDIABONDS', 'GOLDENPI', 'ZERODHA', 'WINT_WEALTH', 'OTHER') THEN v_h->>'platform' ELSE 'OTHER' END,
          coalesce(nullif(trim(v_h->>'broker_or_rta'), ''), 'CAS'),
          v_demat,
          greatest(coalesce((v_h->>'face_value')::numeric, 1000), 1),
          greatest(coalesce((v_h->>'quantity')::numeric, 0), 0),
          greatest(coalesce((v_h->>'avg_cost')::numeric, 0), 0),
          CASE WHEN greatest(coalesce((v_h->>'quantity')::numeric, 0), 0) = 0 THEN 0 ELSE greatest(coalesce((v_h->>'invested_amount')::numeric, 0), 0) END,
          (v_h->>'current_price')::numeric,
          greatest(coalesce((v_h->>'coupon_rate')::numeric, 0), 0),
          coalesce((v_h->>'maturity_date')::date, '2099-12-31'::date),
          CASE WHEN upper(p_source_type) LIKE '%CSV%' THEN 'broker_csv' ELSE 'cas_statement' END,
          v_effective_date,
          'Imported via ' || p_source_type
        )
        ON CONFLICT (user_id, isin, demat_account) DO UPDATE
        SET last_statement_date = greatest(coalesce(public.bond_holdings.last_statement_date, EXCLUDED.last_statement_date), EXCLUDED.last_statement_date);
        v_holdings_added := v_holdings_added + 1;
      END IF;
    END IF;
  END LOOP;

  -- Ingest deduplicated transactions
  FOR v_t IN SELECT value FROM jsonb_array_elements(coalesce(p_transactions, '[]'::jsonb)) LOOP
    v_asset := upper(coalesce(v_t->>'asset_class', ''));
    v_isin := nullif(upper(trim(coalesce(v_t->>'isin', ''))), '');
    v_demat := coalesce(nullif(trim(coalesce(v_t->>'demat_account', '')), ''), 'DEFAULT');
    v_tx_type := upper(trim(coalesce(v_t->>'tx_type', 'BUY')));
    v_dedup_hash := nullif(trim(coalesce(v_t->>'dedup_hash', '')), '');

    IF v_asset = 'STOCK' THEN
      v_symbol := upper(coalesce(nullif(trim(v_t->>'symbol_or_scheme'), ''), v_isin, 'STOCK'));
      v_units := greatest(coalesce((v_t->>'units')::numeric, 0), 0);
      v_price := greatest(coalesce((v_t->>'price_or_nav')::numeric, 0), 0);
      v_amount := greatest(coalesce((v_t->>'amount')::numeric, 0), 0);

      v_resolved_holding_id := NULL;
      IF v_isin IS NOT NULL THEN
        SELECT id INTO v_resolved_holding_id
        FROM public.stock_holdings
        WHERE user_id = p_user_id AND demat_account = v_demat AND isin = v_isin
        LIMIT 1;
      END IF;
      IF v_resolved_holding_id IS NULL THEN
        SELECT id INTO v_resolved_holding_id
        FROM public.stock_holdings
        WHERE user_id = p_user_id AND demat_account = v_demat AND symbol = v_symbol
          AND (v_isin IS NULL OR isin IS NULL OR isin = v_isin)
        LIMIT 1;
      END IF;

      INSERT INTO public.stock_transactions (
        user_id, holding_id, symbol, exchange, type, quantity, price, brokerage_charges,
        amount, split_ratio, isin, demat_account, source, dedup_hash, statement_id,
        transaction_date, notes
      ) VALUES (
        p_user_id,
        v_resolved_holding_id,
        v_symbol,
        'NSE',
        CASE WHEN v_tx_type IN ('BUY', 'SELL', 'DIVIDEND', 'BONUS', 'SPLIT') THEN v_tx_type ELSE 'BUY' END,
        v_units,
        v_price,
        greatest(coalesce((v_t->>'charges')::numeric, 0), 0),
        v_amount,
        (v_t->>'split_ratio')::numeric,
        v_isin,
        v_demat,
        p_source_type,
        v_dedup_hash,
        v_stmt_id,
        coalesce((v_t->>'tx_date')::date, v_effective_date),
        v_t->>'notes'
      )
      ON CONFLICT (user_id, dedup_hash) WHERE dedup_hash IS NOT NULL DO NOTHING;

      GET DIAGNOSTICS v_row_count = ROW_COUNT;
      IF v_row_count > 0 THEN
        v_tx_imported := v_tx_imported + 1;
        IF NOT v_has_holdings_snapshot AND v_tx_type IN ('BUY', 'SELL', 'BONUS') THEN
          IF v_resolved_holding_id IS NULL THEN
            v_new_qty := CASE WHEN v_tx_type IN ('BUY', 'BONUS') THEN v_units ELSE 0 END;
            INSERT INTO public.stock_holdings (
              user_id, symbol, exchange, company_name, sector, quantity, avg_buy_price,
              isin, source, demat_account, notes
            ) VALUES (
              p_user_id, v_symbol, 'NSE', v_symbol, 'Other', v_new_qty,
              CASE WHEN v_tx_type = 'BUY' THEN v_price ELSE 0 END,
              v_isin, 'broker_csv', v_demat, 'Reconstructed from ' || p_source_type
            )
            ON CONFLICT (user_id, symbol, exchange, demat_account) DO NOTHING
            RETURNING id INTO v_resolved_holding_id;
            IF v_resolved_holding_id IS NOT NULL THEN
              v_holdings_added := v_holdings_added + 1;
              UPDATE public.stock_transactions SET holding_id = v_resolved_holding_id
              WHERE user_id = p_user_id AND dedup_hash = v_dedup_hash AND holding_id IS NULL;
            END IF;
          ELSE
            SELECT quantity, avg_buy_price, source INTO v_recon_qty, v_recon_avg, v_existing_source
            FROM public.stock_holdings WHERE id = v_resolved_holding_id;
            IF v_existing_source = 'broker_csv' THEN
              IF v_tx_type IN ('BUY', 'BONUS') THEN
                v_new_qty := v_recon_qty + v_units;
                UPDATE public.stock_holdings
                SET quantity = v_new_qty,
                    avg_buy_price = CASE WHEN v_new_qty > 0 THEN round(((v_recon_qty * v_recon_avg) + (v_units * CASE WHEN v_tx_type = 'BUY' THEN v_price ELSE 0 END)) / v_new_qty, 2) ELSE 0 END,
                    updated_at = timezone('utc'::text, now())
                WHERE id = v_resolved_holding_id;
              ELSIF v_tx_type = 'SELL' THEN
                v_new_qty := greatest(v_recon_qty - v_units, 0);
                UPDATE public.stock_holdings
                SET quantity = v_new_qty,
                    avg_buy_price = CASE WHEN v_new_qty = 0 THEN 0 ELSE avg_buy_price END,
                    updated_at = timezone('utc'::text, now())
                WHERE id = v_resolved_holding_id;
              END IF;
            END IF;
          END IF;
        END IF;
      ELSE
        v_dup_skipped := v_dup_skipped + 1;
      END IF;

    ELSIF v_asset = 'MUTUAL_FUND' THEN
      v_folio := coalesce(nullif(trim(coalesce(v_t->>'folio_number', '')), ''), CASE WHEN v_demat <> 'DEFAULT' THEN v_demat ELSE 'SOA_DEFAULT' END);
      v_scheme_code := coalesce(nullif(trim(coalesce(v_t->>'scheme_code', '')), ''), v_isin, left(coalesce(v_t->>'symbol_or_scheme', 'MF'), 32));
      v_resolved_holding_id := NULL;
      v_found_scheme_code := NULL;

      SELECT id, scheme_code INTO v_resolved_holding_id, v_found_scheme_code
      FROM public.mutual_fund_holdings
      WHERE user_id = p_user_id
        AND ((v_isin IS NOT NULL AND isin = v_isin AND folio_number = v_folio) OR (scheme_code = v_scheme_code AND folio_number = v_folio))
      LIMIT 1;
      IF FOUND AND v_found_scheme_code IS NOT NULL THEN
        v_scheme_code := v_found_scheme_code;
      END IF;

      INSERT INTO public.mutual_fund_transactions (
        user_id, holding_id, scheme_code, scheme_name, type, units, nav, amount, stamp_duty,
        isin, folio_number, source, dedup_hash, statement_id, transaction_date, notes
      ) VALUES (
        p_user_id,
        v_resolved_holding_id,
        coalesce(v_scheme_code, v_isin, 'MF'),
        coalesce(nullif(trim(v_t->>'symbol_or_scheme'), ''), v_scheme_code, 'Mutual Fund'),
        CASE WHEN v_tx_type IN ('SIP', 'BUY', 'SELL', 'SWITCH_IN', 'SWITCH_OUT', 'DIVIDEND', 'BONUS') THEN v_tx_type ELSE 'BUY' END,
        greatest(coalesce((v_t->>'units')::numeric, 0), 0),
        greatest(coalesce((v_t->>'price_or_nav')::numeric, 0), 0),
        greatest(coalesce((v_t->>'amount')::numeric, 0), 0),
        greatest(coalesce((v_t->>'charges')::numeric, 0), 0),
        v_isin,
        v_folio,
        p_source_type,
        v_dedup_hash,
        v_stmt_id,
        coalesce((v_t->>'tx_date')::date, v_effective_date),
        v_t->>'notes'
      )
      ON CONFLICT (user_id, dedup_hash) WHERE dedup_hash IS NOT NULL DO NOTHING;

      GET DIAGNOSTICS v_row_count = ROW_COUNT;
      IF v_row_count > 0 THEN v_tx_imported := v_tx_imported + 1; ELSE v_dup_skipped := v_dup_skipped + 1; END IF;

    ELSIF v_asset = 'BOND' AND v_isin IS NOT NULL AND to_regclass('public.bond_transactions') IS NOT NULL THEN
      v_resolved_holding_id := NULL;
      SELECT id INTO v_resolved_holding_id
      FROM public.bond_holdings
      WHERE user_id = p_user_id AND isin = v_isin AND demat_account = v_demat
      LIMIT 1;

      INSERT INTO public.bond_transactions (
        user_id, holding_id, isin, type, quantity, price, amount, platform,
        demat_account, source, dedup_hash, statement_id, transaction_date, notes
      ) VALUES (
        p_user_id,
        v_resolved_holding_id,
        v_isin,
        CASE WHEN v_tx_type IN ('BUY', 'SELL', 'COUPON_PAYOUT', 'MATURITY_REDEMPTION') THEN v_tx_type ELSE 'BUY' END,
        greatest(coalesce((v_t->>'units')::numeric, 0), 0),
        greatest(coalesce((v_t->>'price_or_nav')::numeric, 0), 0),
        greatest(coalesce((v_t->>'amount')::numeric, 0), 0),
        'OTHER',
        v_demat,
        p_source_type,
        v_dedup_hash,
        v_stmt_id,
        coalesce((v_t->>'tx_date')::date, v_effective_date),
        v_t->>'notes'
      )
      ON CONFLICT (user_id, dedup_hash) WHERE dedup_hash IS NOT NULL DO NOTHING;

      GET DIAGNOSTICS v_row_count = ROW_COUNT;
      IF v_row_count > 0 THEN v_tx_imported := v_tx_imported + 1; ELSE v_dup_skipped := v_dup_skipped + 1; END IF;
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'success', true,
    'already_ingested', false,
    'statement_id', v_stmt_id,
    'holdings_added', v_holdings_added,
    'holdings_updated', v_holdings_updated,
    'transactions_imported', v_tx_imported,
    'duplicates_skipped', v_dup_skipped
  );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_ingest_investment_statement_atomic(
  text, text, text, text, date, date, date, jsonb, jsonb, jsonb
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_ingest_investment_statement_atomic(
  text, text, text, text, date, date, date, jsonb, jsonb, jsonb
) TO service_role;

-- ----------------------------------------------------------------------------
-- 7. UPDATE MASTER WIPE TO ALSO CLEAR investment_statements
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regprocedure('public.fn_wipe_user_data(text)') IS NOT NULL THEN
    -- Keep existing procedure intact; add cleanup of investment_statements via wrapper/trigger or redefine if needed.
    -- Redefine fn_wipe_user_data safely using existing table list + investment_statements:
    CREATE OR REPLACE FUNCTION public.fn_wipe_user_data(p_user_id text)
    RETURNS jsonb
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = public, pg_temp
    AS $wipe$
    DECLARE
      v_caller_role text := public.fn_get_caller_role();
      v_caller_id text := auth.uid()::text;
      v_cash_id uuid;
      v_deleted_counts jsonb := '{}'::jsonb;
      v_row_count integer := 0;
      v_deleted_accounts integer := 0;
      v_tbl text;
      v_user_tables text[] := ARRAY[
        'canonical_transactions',
        'bank_statements',
        'statement_password_hints',
        'automation_jobs',
        'user_classification_rules',
        'net_worth_snapshots',
        'idempotency_keys',
        'job_outbox',
        'oauth_state_nonces',
        'recurring_rule_executions',
        'recurring_rules',
        'calculation_audit_logs',
        'financial_audit_logs',
        'transfers',
        'expenses',
        'income',
        'budgets',
        'family_responsibilities',
        'family_goals',
        'family_emergency_vault',
        'family_members',
        'stock_transactions',
        'stock_holdings',
        'fno_trades',
        'fno_positions',
        'mutual_fund_transactions',
        'mutual_fund_holdings',
        'bond_transactions',
        'bond_holdings',
        'investment_statements',
        'bullion_transactions',
        'bullion_holdings',
        'crypto_trades',
        'crypto_holdings',
        'gmail_integrations',
        'zerodha_integrations',
        'binance_integrations'
      ];
    BEGIN
      IF p_user_id IS NULL OR trim(p_user_id) = '' OR p_user_id = 'default_user' THEN
        RAISE EXCEPTION 'Invalid p_user_id for workspace wipe.' USING ERRCODE = '22023';
      END IF;
      IF v_caller_role <> 'service_role' AND (v_caller_id IS NULL OR v_caller_id <> p_user_id) THEN
        RAISE EXCEPTION 'fn_wipe_user_data: Unauthorized master wipe request for user %', p_user_id USING ERRCODE = '42501';
      END IF;

      IF to_regclass('public.statement_attachment_jobs') IS NOT NULL THEN
        IF to_regclass('public.bank_statements') IS NOT NULL THEN
          DELETE FROM public.statement_attachment_jobs
          WHERE user_id = p_user_id
             OR statement_id IN (SELECT id FROM public.bank_statements WHERE user_id = p_user_id);
        ELSE
          DELETE FROM public.statement_attachment_jobs WHERE user_id = p_user_id;
        END IF;
        GET DIAGNOSTICS v_row_count = ROW_COUNT;
        v_deleted_counts := v_deleted_counts || jsonb_build_object('statement_attachment_jobs', v_row_count);
      END IF;

      FOREACH v_tbl IN ARRAY v_user_tables LOOP
        IF to_regclass('public.' || v_tbl) IS NOT NULL THEN
          EXECUTE format('DELETE FROM public.%I WHERE user_id = $1', v_tbl) USING p_user_id;
          GET DIAGNOSTICS v_row_count = ROW_COUNT;
          v_deleted_counts := v_deleted_counts || jsonb_build_object(v_tbl, v_row_count);
        END IF;
      END LOOP;

      IF to_regclass('public.accounts') IS NOT NULL THEN
        DELETE FROM public.accounts
        WHERE user_id = p_user_id
          AND id <> '00000000-0000-0000-0000-000000000001'::uuid
          AND coalesce(last_four, '') <> 'CASH'
          AND lower(name) <> 'cash in hand';
        GET DIAGNOSTICS v_deleted_accounts = ROW_COUNT;
        v_deleted_counts := v_deleted_counts || jsonb_build_object('accounts', v_deleted_accounts);

        SELECT id INTO v_cash_id
        FROM public.accounts
        WHERE user_id = p_user_id
          AND (id = '00000000-0000-0000-0000-000000000001'::uuid OR last_four = 'CASH' OR lower(name) = 'cash in hand')
        ORDER BY created_at ASC LIMIT 1;

        IF v_cash_id IS NOT NULL THEN
          UPDATE public.accounts SET balance = 0.00 WHERE id = v_cash_id AND user_id = p_user_id;
        ELSE
          INSERT INTO public.accounts (user_id, name, type, balance, last_four)
          VALUES (p_user_id, 'Cash in Hand', 'Liquid Cash', 0.00, 'CASH')
          RETURNING id INTO v_cash_id;
        END IF;
      END IF;

      IF to_regclass('public.user_settings') IS NOT NULL THEN
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'user_settings' AND column_name = 'telegram_chat_id') THEN
          UPDATE public.user_settings
          SET telegram_chat_id = NULL, telegram_username = NULL, telegram_link_token = NULL, telegram_linked_at = NULL, updated_at = timezone('utc'::text, now())
          WHERE id = p_user_id;
        END IF;
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'user_settings' AND column_name = 'tax_rule_overrides') THEN
          UPDATE public.user_settings
          SET tax_rule_overrides = '{}'::jsonb, updated_at = timezone('utc'::text, now())
          WHERE id = p_user_id;
        END IF;
      END IF;

      RETURN jsonb_build_object(
        'success', true,
        'status', 'success',
        'message', 'Workspace data wiped successfully. Liquid cash reset to zero.',
        'user_id', p_user_id,
        'default_cash_account_id', v_cash_id,
        'deleted_accounts', v_deleted_accounts,
        'deleted_counts', v_deleted_counts,
        'timestamp', timezone('utc'::text, now())
      );
    END;
    $wipe$;
  END IF;
END $$;

COMMIT;
