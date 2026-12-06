-- ============================================================================
-- Migration: 20261206130000_harden_investment_constraints_and_rpc.sql
-- Description:
--   Safe forward-only database hardening migration following
--   20261206120000_investment_ingestion_reconciliation.sql:
--   1. Drops insecure 'default_user' column default on public.investment_statements
--      and adds explicit CHECK constraints for status, source_type, and counts.
--   2. Ensures explicit named CHECK constraints on stock_transactions,
--      mutual_fund_transactions, and bond_transactions.
--   3. Hardens fn_ingest_investment_statement_atomic with strict argument
--      validation (file_hash, source_type, jsonb array types), statement lifecycle
--      status persistence, and partial-snapshot guard (partial snapshots never
--      blindly overwrite authoritative full CAS/API holdings).
--   4. Re-verifies RLS policies and strict privilege separation on RPCs.
--
-- Rollback instructions:
--   BEGIN;
--     ALTER TABLE public.investment_statements
--       DROP CONSTRAINT IF EXISTS chk_investment_statements_status,
--       DROP CONSTRAINT IF EXISTS chk_investment_statements_source_type,
--       DROP CONSTRAINT IF EXISTS chk_investment_statements_counts;
--   COMMIT;
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. HARDEN public.investment_statements SCHEMA & CHECK CONSTRAINTS
-- ----------------------------------------------------------------------------
ALTER TABLE public.investment_statements
  ALTER COLUMN user_id SET DEFAULT auth.uid()::text;

ALTER TABLE public.investment_statements DROP CONSTRAINT IF EXISTS chk_investment_statements_status;
ALTER TABLE public.investment_statements DROP CONSTRAINT IF EXISTS chk_investment_statements_source_type;
ALTER TABLE public.investment_statements DROP CONSTRAINT IF EXISTS chk_investment_statements_counts;

UPDATE public.investment_statements
SET status = 'INGESTED'
WHERE status NOT IN ('INGESTED', 'SUCCESS', 'PARTIAL_SUCCESS', 'REVIEW_REQUIRED', 'FAILED');

ALTER TABLE public.investment_statements
  ADD CONSTRAINT chk_investment_statements_status
    CHECK (status IN ('INGESTED', 'SUCCESS', 'PARTIAL_SUCCESS', 'REVIEW_REQUIRED', 'FAILED')),
  ADD CONSTRAINT chk_investment_statements_source_type
    CHECK (length(trim(source_type)) > 0),
  ADD CONSTRAINT chk_investment_statements_counts
    CHECK (holdings_count >= 0 AND transactions_count >= 0);

-- Re-verify RLS & strict authenticated tenant isolation
ALTER TABLE public.investment_statements ENABLE ROW LEVEL SECURITY;

-- ----------------------------------------------------------------------------
-- 2. ENSURE EXPLICIT NAMED CONSTRAINTS ON TRANSACTION TABLES
-- ----------------------------------------------------------------------------
ALTER TABLE public.stock_transactions DROP CONSTRAINT IF EXISTS stock_transactions_type_check;
ALTER TABLE public.stock_transactions DROP CONSTRAINT IF EXISTS stock_transactions_quantity_check;
ALTER TABLE public.stock_transactions DROP CONSTRAINT IF EXISTS chk_stock_tx_type;
ALTER TABLE public.stock_transactions DROP CONSTRAINT IF EXISTS chk_stock_tx_qty;
ALTER TABLE public.stock_transactions
  ADD CONSTRAINT chk_stock_tx_type CHECK (type IN ('BUY', 'SELL', 'DIVIDEND', 'BONUS', 'SPLIT')),
  ADD CONSTRAINT chk_stock_tx_qty CHECK (quantity >= 0);

ALTER TABLE public.mutual_fund_transactions DROP CONSTRAINT IF EXISTS mutual_fund_transactions_type_check;
ALTER TABLE public.mutual_fund_transactions DROP CONSTRAINT IF EXISTS mutual_fund_transactions_units_check;
ALTER TABLE public.mutual_fund_transactions DROP CONSTRAINT IF EXISTS chk_mf_tx_type;
ALTER TABLE public.mutual_fund_transactions DROP CONSTRAINT IF EXISTS chk_mf_tx_units;
ALTER TABLE public.mutual_fund_transactions
  ADD CONSTRAINT chk_mf_tx_type CHECK (type IN ('SIP', 'BUY', 'SELL', 'SWITCH_IN', 'SWITCH_OUT', 'DIVIDEND', 'BONUS')),
  ADD CONSTRAINT chk_mf_tx_units CHECK (units >= 0);

DO $$
BEGIN
  IF to_regclass('public.bond_transactions') IS NOT NULL THEN
    ALTER TABLE public.bond_transactions DROP CONSTRAINT IF EXISTS bond_transactions_quantity_check;
    ALTER TABLE public.bond_transactions DROP CONSTRAINT IF EXISTS chk_bond_tx_qty;
    ALTER TABLE public.bond_transactions
      ADD CONSTRAINT chk_bond_tx_qty CHECK (quantity >= 0);
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 3. HARDENED ATOMIC INVESTMENT INGESTION RPC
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
  v_is_partial_snapshot boolean := coalesce((p_raw_metadata->>'is_partial_snapshot')::boolean, false);
  v_has_holdings_snapshot boolean := (jsonb_array_length(coalesce(p_holdings, '[]'::jsonb)) > 0 AND NOT v_is_partial_snapshot);
  v_raw_status text := upper(coalesce(nullif(trim(p_raw_metadata->>'parse_status'), ''), 'INGESTED'));
  v_stmt_status text := CASE
    WHEN v_raw_status IN ('INGESTED', 'SUCCESS', 'PARTIAL_SUCCESS', 'REVIEW_REQUIRED', 'FAILED') THEN v_raw_status
    ELSE 'INGESTED'
  END;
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
    trim(p_source_type),
    coalesce(nullif(trim(p_file_name), ''), 'statement'),
    trim(p_file_hash),
    v_effective_date,
    p_period_start,
    p_period_end,
    jsonb_array_length(coalesce(p_holdings, '[]'::jsonb)),
    jsonb_array_length(coalesce(p_transactions, '[]'::jsonb)),
    v_stmt_status,
    coalesce(p_raw_metadata, '{}'::jsonb)
  )
  RETURNING id INTO v_stmt_id;

  -- Reconcile holdings (only overwrite existing holdings when snapshot is authoritative & complete)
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
        IF v_is_partial_snapshot OR (v_existing_source = 'zerodha_api' AND (NOT v_has_explicit_date OR (v_existing_synced_at IS NOT NULL AND v_existing_synced_at::date > v_effective_date))) THEN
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
      v_is_rta_verified := coalesce((v_h->>'rta_verified')::boolean, false) AND upper(coalesce(v_h->>'classification_source', '')) = 'RTA_VERIFIED';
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
        IF v_is_partial_snapshot OR (v_existing_source = 'zerodha_api' AND (NOT v_has_explicit_date OR (v_existing_synced_at IS NOT NULL AND v_existing_synced_at::date > v_effective_date))) THEN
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
        IF v_is_partial_snapshot OR (v_existing_source = 'zerodha_api' AND (NOT v_has_explicit_date OR (v_existing_synced_at IS NOT NULL AND v_existing_synced_at::date > v_effective_date))) THEN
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
    'status', v_stmt_status,
    'holdings_added', v_holdings_added,
    'holdings_updated', v_holdings_updated,
    'transactions_imported', v_tx_imported,
    'duplicates_skipped', v_dup_skipped
  );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_ingest_investment_statement_atomic(
  text, text, text, text, date, date, date, jsonb, jsonb, jsonb
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_ingest_investment_statement_atomic(
  text, text, text, text, date, date, date, jsonb, jsonb, jsonb
) TO service_role;

COMMIT;
