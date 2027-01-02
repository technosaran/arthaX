-- Prevent standalone SELL transactions (or 0-qty snapshot entries with no prior holding)
-- from inserting phantom 0-quantity rows into public.stock_holdings, and safely unlink +
-- remove any previously reconstructed 0-qty SELL-only rows without cascade-deleting
-- their stock_transactions history.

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
      ELSIF greatest(coalesce((v_h->>'quantity')::numeric, 0), 0) > 0 THEN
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
            -- Standalone SELL without a matching holding must only be logged in stock_transactions
            -- (do not create a phantom 0-quantity row in stock_holdings).
            IF v_tx_type IN ('BUY', 'BONUS') AND v_units > 0 THEN
              v_new_qty := v_units;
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

-- Safely unlink stock_transactions and remove phantom 0-qty stock_holdings rows
-- that were reconstructed solely from SELL transactions with no prior BUY/BONUS.
DO $$
DECLARE
  v_orphan_ids uuid[];
BEGIN
  SELECT array_agg(sh.id)
  INTO v_orphan_ids
  FROM public.stock_holdings sh
  WHERE sh.quantity <= 0
    AND sh.avg_buy_price = 0
    AND sh.source = 'broker_csv'
    AND coalesce(sh.notes, '') LIKE 'Reconstructed from %'
    AND NOT EXISTS (
      SELECT 1
      FROM public.stock_transactions st
      WHERE st.holding_id = sh.id
        AND upper(coalesce(st.type, '')) IN ('BUY', 'BONUS', 'SPLIT', 'RIGHTS', 'MERGER_IN', 'DIVIDEND_REINVEST')
    );

  IF v_orphan_ids IS NOT NULL AND array_length(v_orphan_ids, 1) > 0 THEN
    UPDATE public.stock_transactions
    SET holding_id = NULL
    WHERE holding_id = ANY(v_orphan_ids);

    DELETE FROM public.stock_holdings
    WHERE id = ANY(v_orphan_ids);
  END IF;
END $$;
