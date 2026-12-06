-- ============================================================================
-- Migration: 20261206140000_investment_quarantine_approval_and_conflict_guard.sql
-- Description:
--   1. Adds separated lifecycle status columns & quarantine/approval columns to
--      public.investment_statements (parsing_status, completeness_status,
--      identity_verification_status, import_status, reconciliation_status,
--      quarantined_payload, conflict_details, approved_by, approved_at, approval_note).
--   2. Extracts shared atomic helper fn_apply_investment_statement_payload with
--      strict multi-match conflict detection (eliminating unsafe LIMIT 1 matching).
--   3. Enforces DB-level lifecycle rules inside fn_ingest_investment_statement_atomic:
--      - FAILED / MISMATCH statements are BLOCKED (zero holdings/txs imported).
--      - REVIEW_REQUIRED / unverified automatic syncs are QUARANTINED until approval.
--      - Multi-match holding lookups return reconciliation CONFLICT & quarantine.
--   4. Adds authenticated ownership-checked fn_approve_quarantined_investment_statement.
--
-- Rollback instructions:
--   BEGIN;
--     REVOKE ALL ON FUNCTION public.fn_approve_quarantined_investment_statement(uuid, text, text) FROM PUBLIC, anon, authenticated, service_role;
--     DROP FUNCTION IF EXISTS public.fn_approve_quarantined_investment_statement(uuid, text, text);
--     DROP FUNCTION IF EXISTS public.fn_apply_investment_statement_payload(uuid, text, text, date, date, jsonb, jsonb, jsonb);
--     ALTER TABLE public.investment_statements
--       DROP CONSTRAINT IF EXISTS chk_inv_stmt_parsing_status,
--       DROP CONSTRAINT IF EXISTS chk_inv_stmt_completeness_status,
--       DROP CONSTRAINT IF EXISTS chk_inv_stmt_identity_status,
--       DROP CONSTRAINT IF EXISTS chk_inv_stmt_import_status,
--       DROP CONSTRAINT IF EXISTS chk_inv_stmt_reconciliation_status,
--       DROP COLUMN IF EXISTS parsing_status,
--       DROP COLUMN IF EXISTS completeness_status,
--       DROP COLUMN IF EXISTS identity_verification_status,
--       DROP COLUMN IF EXISTS import_status,
--       DROP COLUMN IF EXISTS reconciliation_status,
--       DROP COLUMN IF EXISTS quarantined_payload,
--       DROP COLUMN IF EXISTS conflict_details,
--       DROP COLUMN IF EXISTS approved_by,
--       DROP COLUMN IF EXISTS approved_at,
--       DROP COLUMN IF EXISTS approval_note;
--   COMMIT;
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. ADD SEPARATED LIFECYCLE & QUARANTINE COLUMNS TO public.investment_statements
-- ----------------------------------------------------------------------------
ALTER TABLE public.investment_statements
  ADD COLUMN IF NOT EXISTS parsing_status text NOT NULL DEFAULT 'SUCCESS',
  ADD COLUMN IF NOT EXISTS completeness_status text NOT NULL DEFAULT 'COMPLETE',
  ADD COLUMN IF NOT EXISTS identity_verification_status text NOT NULL DEFAULT 'UNVERIFIED',
  ADD COLUMN IF NOT EXISTS import_status text NOT NULL DEFAULT 'IMPORTED',
  ADD COLUMN IF NOT EXISTS reconciliation_status text NOT NULL DEFAULT 'RECONCILED',
  ADD COLUMN IF NOT EXISTS quarantined_payload jsonb NULL,
  ADD COLUMN IF NOT EXISTS conflict_details jsonb NULL,
  ADD COLUMN IF NOT EXISTS approved_by text NULL,
  ADD COLUMN IF NOT EXISTS approved_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS approval_note text NULL;

ALTER TABLE public.investment_statements DROP CONSTRAINT IF EXISTS chk_inv_stmt_parsing_status;
ALTER TABLE public.investment_statements DROP CONSTRAINT IF EXISTS chk_inv_stmt_completeness_status;
ALTER TABLE public.investment_statements DROP CONSTRAINT IF EXISTS chk_inv_stmt_identity_status;
ALTER TABLE public.investment_statements DROP CONSTRAINT IF EXISTS chk_inv_stmt_import_status;
ALTER TABLE public.investment_statements DROP CONSTRAINT IF EXISTS chk_inv_stmt_reconciliation_status;

ALTER TABLE public.investment_statements
  ADD CONSTRAINT chk_inv_stmt_parsing_status
    CHECK (parsing_status IN ('SUCCESS', 'PARTIAL_SUCCESS', 'FAILED')),
  ADD CONSTRAINT chk_inv_stmt_completeness_status
    CHECK (completeness_status IN ('COMPLETE', 'PARTIAL', 'INCOMPLETE')),
  ADD CONSTRAINT chk_inv_stmt_identity_status
    CHECK (identity_verification_status IN ('MATCHED', 'MISMATCH', 'UNVERIFIED')),
  ADD CONSTRAINT chk_inv_stmt_import_status
    CHECK (import_status IN ('IMPORTED', 'QUARANTINED', 'APPROVED_IMPORTED', 'BLOCKED', 'SKIPPED_DUPLICATE')),
  ADD CONSTRAINT chk_inv_stmt_reconciliation_status
    CHECK (reconciliation_status IN ('RECONCILED', 'PARTIAL_SNAPSHOT', 'CONFLICT', 'PENDING_REVIEW'));

-- ----------------------------------------------------------------------------
-- 2. CONFLICT-SAFE ATOMIC PAYLOAD RECONCILIATION HELPER (ZERO LIMIT 1 GUESSING)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_apply_investment_statement_payload(
  p_stmt_id uuid,
  p_user_id text,
  p_source_type text,
  p_effective_date date,
  p_period_end date,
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
  v_has_explicit_date boolean := (p_effective_date IS NOT NULL OR p_period_end IS NOT NULL);
  v_effective_date date := coalesce(p_effective_date, p_period_end, current_date);
  v_is_partial_snapshot boolean := coalesce((p_raw_metadata->>'is_partial_snapshot')::boolean, false);
  v_has_holdings_snapshot boolean := (jsonb_array_length(coalesce(p_holdings, '[]'::jsonb)) > 0 AND NOT v_is_partial_snapshot);
  v_conflicts jsonb := '[]'::jsonb;
  v_match_count integer := 0;
  v_cross_count integer := 0;
  v_exact_id uuid;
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
  -- --------------------------------------------------------------------------
  -- PASS 1: STRICT MULTI-MATCH CONFLICT DETECTION BEFORE ANY MUTATION
  -- --------------------------------------------------------------------------
  FOR v_h IN SELECT value FROM jsonb_array_elements(coalesce(p_holdings, '[]'::jsonb)) LOOP
    v_asset := upper(coalesce(v_h->>'asset_class', ''));
    v_isin := nullif(upper(trim(coalesce(v_h->>'isin', ''))), '');
    v_demat := coalesce(nullif(trim(coalesce(v_h->>'demat_account', '')), ''), 'DEFAULT');

    IF v_asset = 'STOCK' THEN
      v_symbol := upper(coalesce(nullif(trim(v_h->>'symbol'), ''), v_isin, left(coalesce(v_h->>'name', 'STOCK'), 16)));
      v_exchange := CASE WHEN upper(coalesce(nullif(trim(v_h->>'exchange'), ''), 'NSE')) IN ('NSE', 'BSE')
                         THEN upper(coalesce(nullif(trim(v_h->>'exchange'), ''), 'NSE'))
                         ELSE 'NSE' END;

      IF v_isin IS NOT NULL THEN
        SELECT count(*)::integer INTO v_match_count
        FROM public.stock_holdings
        WHERE user_id = p_user_id AND demat_account = v_demat AND isin = v_isin;

        IF v_match_count > 1 THEN
          v_conflicts := v_conflicts || jsonb_build_object(
            'asset_class', 'STOCK',
            'identifier', v_isin,
            'demat_account', v_demat,
            'match_count', v_match_count,
            'reason', 'AMBIGUOUS_MULTIPLE_STOCK_HOLDINGS_FOR_ISIN_AND_DEMAT'
          );
        ELSIF v_match_count = 0 THEN
          SELECT count(*)::integer INTO v_cross_count
          FROM public.stock_holdings
          WHERE user_id = p_user_id AND demat_account = v_demat AND symbol = v_symbol AND exchange = v_exchange
            AND isin IS NULL;
          IF v_cross_count > 1 THEN
            v_conflicts := v_conflicts || jsonb_build_object(
              'asset_class', 'STOCK',
              'identifier', v_symbol,
              'demat_account', v_demat,
              'match_count', v_cross_count,
              'reason', 'AMBIGUOUS_MULTIPLE_UNISINED_STOCK_HOLDINGS'
            );
          END IF;
        END IF;
      ELSE
        SELECT count(*)::integer INTO v_match_count
        FROM public.stock_holdings
        WHERE user_id = p_user_id AND demat_account = v_demat AND symbol = v_symbol AND exchange = v_exchange;

        IF v_match_count > 1 THEN
          v_conflicts := v_conflicts || jsonb_build_object(
            'asset_class', 'STOCK',
            'identifier', v_symbol,
            'demat_account', v_demat,
            'match_count', v_match_count,
            'reason', 'AMBIGUOUS_MULTIPLE_STOCK_HOLDINGS_WITHOUT_ISIN'
          );
        END IF;
      END IF;

    ELSIF v_asset = 'MUTUAL_FUND' THEN
      v_folio := coalesce(nullif(trim(coalesce(v_h->>'folio_number', '')), ''), CASE WHEN v_demat <> 'DEFAULT' THEN v_demat ELSE 'SOA_DEFAULT' END);
      v_scheme_code := coalesce(nullif(trim(coalesce(v_h->>'scheme_code', '')), ''), v_isin, left(coalesce(v_h->>'name', 'MF'), 32));

      SELECT count(*)::integer INTO v_match_count
      FROM public.mutual_fund_holdings
      WHERE user_id = p_user_id
        AND (
          (scheme_code = v_scheme_code AND folio_number = v_folio)
          OR (v_isin IS NOT NULL AND isin = v_isin AND folio_number = v_folio)
        );

      IF v_match_count > 1 THEN
        v_conflicts := v_conflicts || jsonb_build_object(
          'asset_class', 'MUTUAL_FUND',
          'identifier', coalesce(v_isin, v_scheme_code),
          'folio_number', v_folio,
          'match_count', v_match_count,
          'reason', 'AMBIGUOUS_MULTIPLE_MF_HOLDINGS_FOR_SCHEME_ISIN_AND_FOLIO'
        );
      END IF;

    ELSIF v_asset = 'BOND' AND v_isin IS NOT NULL AND to_regclass('public.bond_holdings') IS NOT NULL THEN
      SELECT count(*)::integer INTO v_match_count
      FROM public.bond_holdings
      WHERE user_id = p_user_id AND isin = v_isin AND demat_account = v_demat;

      IF v_match_count > 1 THEN
        v_conflicts := v_conflicts || jsonb_build_object(
          'asset_class', 'BOND',
          'identifier', v_isin,
          'demat_account', v_demat,
          'match_count', v_match_count,
          'reason', 'AMBIGUOUS_MULTIPLE_BOND_HOLDINGS_FOR_ISIN_AND_DEMAT'
        );
      END IF;
    END IF;
  END LOOP;

  -- Check transactions holding lookups for multi-match ambiguity too
  FOR v_t IN SELECT value FROM jsonb_array_elements(coalesce(p_transactions, '[]'::jsonb)) LOOP
    v_asset := upper(coalesce(v_t->>'asset_class', ''));
    v_isin := nullif(upper(trim(coalesce(v_t->>'isin', ''))), '');
    v_demat := coalesce(nullif(trim(coalesce(v_t->>'demat_account', '')), ''), 'DEFAULT');

    IF v_asset = 'STOCK' THEN
      v_symbol := upper(coalesce(nullif(trim(v_t->>'symbol_or_scheme'), ''), v_isin, 'STOCK'));
      IF v_isin IS NOT NULL THEN
        SELECT count(*)::integer INTO v_match_count
        FROM public.stock_holdings
        WHERE user_id = p_user_id AND demat_account = v_demat AND isin = v_isin;
      ELSE
        SELECT count(*)::integer INTO v_match_count
        FROM public.stock_holdings
        WHERE user_id = p_user_id AND demat_account = v_demat AND symbol = v_symbol;
      END IF;
      IF v_match_count > 1 THEN
        v_conflicts := v_conflicts || jsonb_build_object(
          'asset_class', 'STOCK_TX',
          'identifier', coalesce(v_isin, v_symbol),
          'demat_account', v_demat,
          'match_count', v_match_count,
          'reason', 'AMBIGUOUS_STOCK_HOLDING_FOR_TRANSACTION_LINK'
        );
      END IF;
    ELSIF v_asset = 'MUTUAL_FUND' THEN
      v_folio := coalesce(nullif(trim(coalesce(v_t->>'folio_number', '')), ''), CASE WHEN v_demat <> 'DEFAULT' THEN v_demat ELSE 'SOA_DEFAULT' END);
      v_scheme_code := coalesce(nullif(trim(coalesce(v_t->>'scheme_code', '')), ''), v_isin, left(coalesce(v_t->>'symbol_or_scheme', 'MF'), 32));
      SELECT count(*)::integer INTO v_match_count
      FROM public.mutual_fund_holdings
      WHERE user_id = p_user_id
        AND ((v_isin IS NOT NULL AND isin = v_isin AND folio_number = v_folio) OR (scheme_code = v_scheme_code AND folio_number = v_folio));
      IF v_match_count > 1 THEN
        v_conflicts := v_conflicts || jsonb_build_object(
          'asset_class', 'MUTUAL_FUND_TX',
          'identifier', coalesce(v_isin, v_scheme_code),
          'folio_number', v_folio,
          'match_count', v_match_count,
          'reason', 'AMBIGUOUS_MF_HOLDING_FOR_TRANSACTION_LINK'
        );
      END IF;
    END IF;
  END LOOP;

  IF jsonb_array_length(v_conflicts) > 0 THEN
    RETURN jsonb_build_object(
      'success', false,
      'conflict', true,
      'conflicts', v_conflicts,
      'holdings_added', 0,
      'holdings_updated', 0,
      'transactions_imported', 0,
      'duplicates_skipped', 0
    );
  END IF;

  -- --------------------------------------------------------------------------
  -- PASS 2: EXACT SINGLE-MATCH ATOMIC APPLICATION
  -- --------------------------------------------------------------------------
  FOR v_h IN SELECT value FROM jsonb_array_elements(coalesce(p_holdings, '[]'::jsonb)) LOOP
    v_asset := upper(coalesce(v_h->>'asset_class', ''));
    v_isin := nullif(upper(trim(coalesce(v_h->>'isin', ''))), '');
    v_demat := coalesce(nullif(trim(coalesce(v_h->>'demat_account', '')), ''), 'DEFAULT');

    IF v_asset = 'STOCK' THEN
      v_symbol := upper(coalesce(nullif(trim(v_h->>'symbol'), ''), v_isin, left(coalesce(v_h->>'name', 'STOCK'), 16)));
      v_exchange := CASE WHEN upper(coalesce(nullif(trim(v_h->>'exchange'), ''), 'NSE')) IN ('NSE', 'BSE')
                         THEN upper(coalesce(nullif(trim(v_h->>'exchange'), ''), 'NSE'))
                         ELSE 'NSE' END;
      v_existing_id := NULL;

      IF v_isin IS NOT NULL THEN
        SELECT id, source, last_synced_at, last_statement_date
        INTO v_existing_id, v_existing_source, v_existing_synced_at, v_existing_stmt_date
        FROM public.stock_holdings
        WHERE user_id = p_user_id AND demat_account = v_demat AND isin = v_isin;
      END IF;

      IF v_existing_id IS NULL THEN
        SELECT id, source, last_synced_at, last_statement_date
        INTO v_existing_id, v_existing_source, v_existing_synced_at, v_existing_stmt_date
        FROM public.stock_holdings
        WHERE user_id = p_user_id AND demat_account = v_demat AND symbol = v_symbol AND exchange = v_exchange
          AND (v_isin IS NULL OR isin IS NULL OR isin = v_isin);
      END IF;

      IF v_existing_id IS NOT NULL THEN
        IF v_is_partial_snapshot OR (v_existing_source = 'zerodha_api' AND (NOT v_has_explicit_date OR (v_existing_synced_at IS NOT NULL AND v_existing_synced_at::date > v_effective_date))) THEN
          UPDATE public.stock_holdings
          SET isin = coalesce(isin, v_isin),
              last_statement_date = CASE WHEN v_has_explicit_date THEN greatest(coalesce(last_statement_date, v_effective_date), v_effective_date) ELSE last_statement_date END,
              updated_at = timezone('utc'::text, now())
          WHERE id = v_existing_id AND user_id = p_user_id;
        ELSIF v_effective_date >= coalesce(v_existing_stmt_date, '1900-01-01'::date) THEN
          UPDATE public.stock_holdings
          SET isin = coalesce(isin, v_isin),
              quantity = greatest(coalesce((v_h->>'quantity')::numeric, quantity), 0),
              avg_buy_price = CASE WHEN greatest(coalesce((v_h->>'quantity')::numeric, quantity), 0) = 0 THEN 0 WHEN coalesce((v_h->>'avg_cost')::numeric, 0) > 0 THEN (v_h->>'avg_cost')::numeric ELSE avg_buy_price END,
              source = CASE WHEN v_existing_source = 'zerodha_api' THEN v_existing_source ELSE 'cas_statement' END,
              last_statement_date = v_effective_date,
              updated_at = timezone('utc'::text, now())
          WHERE id = v_existing_id AND user_id = p_user_id;
          v_holdings_updated := v_holdings_updated + 1;
        END IF;
      ELSE
        IF v_isin IS NOT NULL AND EXISTS (
          SELECT 1 FROM public.stock_holdings
          WHERE user_id = p_user_id AND demat_account = v_demat AND symbol = v_symbol AND exchange = v_exchange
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
          v_exchange,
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
        );

      IF v_existing_id IS NOT NULL THEN
        IF v_is_partial_snapshot OR (v_existing_source = 'zerodha_api' AND (NOT v_has_explicit_date OR (v_existing_synced_at IS NOT NULL AND v_existing_synced_at::date > v_effective_date))) THEN
          UPDATE public.mutual_fund_holdings
          SET isin = coalesce(isin, v_isin),
              last_statement_date = CASE WHEN v_has_explicit_date THEN greatest(coalesce(last_statement_date, v_effective_date), v_effective_date) ELSE last_statement_date END,
              updated_at = timezone('utc'::text, now())
          WHERE id = v_existing_id AND user_id = p_user_id;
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
          WHERE id = v_existing_id AND user_id = p_user_id;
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
      WHERE user_id = p_user_id AND isin = v_isin AND demat_account = v_demat;

      IF v_existing_id IS NOT NULL THEN
        IF v_is_partial_snapshot OR (v_existing_source = 'zerodha_api' AND (NOT v_has_explicit_date OR (v_existing_synced_at IS NOT NULL AND v_existing_synced_at::date > v_effective_date))) THEN
          UPDATE public.bond_holdings
          SET last_statement_date = CASE WHEN v_has_explicit_date THEN greatest(coalesce(last_statement_date, v_effective_date), v_effective_date) ELSE last_statement_date END,
              updated_at = timezone('utc'::text, now())
          WHERE id = v_existing_id AND user_id = p_user_id;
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
          WHERE id = v_existing_id AND user_id = p_user_id;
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
        WHERE user_id = p_user_id AND demat_account = v_demat AND isin = v_isin;
      END IF;
      IF v_resolved_holding_id IS NULL THEN
        SELECT id INTO v_resolved_holding_id
        FROM public.stock_holdings
        WHERE user_id = p_user_id AND demat_account = v_demat AND symbol = v_symbol
          AND (v_isin IS NULL OR isin IS NULL OR isin = v_isin);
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
        p_stmt_id,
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
            FROM public.stock_holdings WHERE id = v_resolved_holding_id AND user_id = p_user_id;
            IF v_existing_source = 'broker_csv' THEN
              IF v_tx_type IN ('BUY', 'BONUS') THEN
                v_new_qty := v_recon_qty + v_units;
                UPDATE public.stock_holdings
                SET quantity = v_new_qty,
                    avg_buy_price = CASE WHEN v_new_qty > 0 THEN round(((v_recon_qty * v_recon_avg) + (v_units * CASE WHEN v_tx_type = 'BUY' THEN v_price ELSE 0 END)) / v_new_qty, 2) ELSE 0 END,
                    updated_at = timezone('utc'::text, now())
                WHERE id = v_resolved_holding_id AND user_id = p_user_id;
              ELSIF v_tx_type = 'SELL' THEN
                v_new_qty := greatest(v_recon_qty - v_units, 0);
                UPDATE public.stock_holdings
                SET quantity = v_new_qty,
                    avg_buy_price = CASE WHEN v_new_qty = 0 THEN 0 ELSE avg_buy_price END,
                    updated_at = timezone('utc'::text, now())
                WHERE id = v_resolved_holding_id AND user_id = p_user_id;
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
        AND ((v_isin IS NOT NULL AND isin = v_isin AND folio_number = v_folio) OR (scheme_code = v_scheme_code AND folio_number = v_folio));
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
        p_stmt_id,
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
      WHERE user_id = p_user_id AND isin = v_isin AND demat_account = v_demat;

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
        p_stmt_id,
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
    'conflict', false,
    'conflicts', '[]'::jsonb,
    'holdings_added', v_holdings_added,
    'holdings_updated', v_holdings_updated,
    'transactions_imported', v_tx_imported,
    'duplicates_skipped', v_dup_skipped
  );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_apply_investment_statement_payload(
  uuid, text, text, date, date, jsonb, jsonb, jsonb
) FROM PUBLIC, anon, authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 3. LIFECYCLE-ENFORCED ATOMIC INGESTION RPC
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
  v_final_import_status text;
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

  SELECT id, status, import_status, reconciliation_status
  INTO v_existing_stmt
  FROM public.investment_statements
  WHERE user_id = p_user_id AND file_hash = trim(p_file_hash);

  IF v_existing_stmt.id IS NOT NULL THEN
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

  -- Enforce FAILED / MISMATCH block inside DB: never import holdings or txs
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

  -- Enforce quarantine for REVIEW_REQUIRED or unverified automatic identity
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
-- 4. AUTHENTICATED OWNER APPROVAL RPC FOR QUARANTINED STATEMENTS
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_approve_quarantined_investment_statement(
  p_statement_id uuid,
  p_user_id text,
  p_approval_note text DEFAULT NULL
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
  v_apply_res jsonb;
  v_next_recon text;
BEGIN
  IF p_statement_id IS NULL OR p_user_id IS NULL OR trim(p_user_id) = '' OR p_user_id = 'default_user' THEN
    RAISE EXCEPTION 'Invalid arguments for quarantined statement approval.' USING ERRCODE = '22023';
  END IF;

  IF v_caller_role <> 'service_role' AND (v_caller_id IS NULL OR v_caller_id <> p_user_id) THEN
    RAISE EXCEPTION 'Unauthorized approval attempt for user %', p_user_id USING ERRCODE = '42501';
  END IF;

  SELECT *
  INTO v_stmt
  FROM public.investment_statements
  WHERE id = p_statement_id AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Investment statement % not found or unauthorized.', p_statement_id USING ERRCODE = 'P0002';
  END IF;

  IF v_stmt.import_status <> 'QUARANTINED' OR v_stmt.quarantined_payload IS NULL THEN
    RAISE EXCEPTION 'Statement % is not in QUARANTINED state (current import_status=%).', p_statement_id, v_stmt.import_status USING ERRCODE = '22023';
  END IF;

  v_apply_res := public.fn_apply_investment_statement_payload(
    v_stmt.id,
    v_stmt.user_id,
    v_stmt.source_type,
    v_stmt.statement_date,
    v_stmt.period_end,
    coalesce(v_stmt.quarantined_payload->'holdings', '[]'::jsonb),
    coalesce(v_stmt.quarantined_payload->'transactions', '[]'::jsonb),
    coalesce(v_stmt.raw_metadata, '{}'::jsonb)
  );

  IF coalesce((v_apply_res->>'conflict')::boolean, false) THEN
    RAISE EXCEPTION 'Reconciliation conflict detected on statement %; resolve duplicate holdings before approving.', p_statement_id
      USING ERRCODE = '23505', DETAIL = (v_apply_res->'conflicts')::text;
  END IF;

  v_next_recon := CASE
    WHEN v_stmt.completeness_status IN ('PARTIAL', 'INCOMPLETE') THEN 'PARTIAL_SNAPSHOT'
    ELSE 'RECONCILED'
  END;

  UPDATE public.investment_statements
  SET import_status = 'APPROVED_IMPORTED',
      reconciliation_status = v_next_recon,
      conflict_details = NULL,
      quarantined_payload = NULL,
      approved_by = coalesce(nullif(v_caller_id, ''), p_user_id),
      approved_at = timezone('utc'::text, now()),
      approval_note = p_approval_note
  WHERE id = v_stmt.id AND user_id = p_user_id;

  RETURN jsonb_build_object(
    'success', true,
    'statement_id', v_stmt.id,
    'import_status', 'APPROVED_IMPORTED',
    'reconciliation_status', v_next_recon,
    'holdings_added', coalesce((v_apply_res->>'holdings_added')::integer, 0),
    'holdings_updated', coalesce((v_apply_res->>'holdings_updated')::integer, 0),
    'transactions_imported', coalesce((v_apply_res->>'transactions_imported')::integer, 0),
    'duplicates_skipped', coalesce((v_apply_res->>'duplicates_skipped')::integer, 0)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_approve_quarantined_investment_statement(uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_approve_quarantined_investment_statement(uuid, text, text) TO authenticated, service_role;

COMMIT;
