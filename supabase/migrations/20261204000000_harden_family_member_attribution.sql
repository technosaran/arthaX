-- Migration: Harden Family Member Attribution via family_member:<uuid> Tag
-- Ensures bank statement & Gmail imports preserve matched_family_member_id in expenses.tags
-- so two family members with the same name never collide in Family Vault attribution.

BEGIN;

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
            user_id, account_id, amount, category, expense_date, title, notes, tags, canonical_transaction_id
          )
          VALUES (
            p_user_id,
            v_target_account_id,
            v_amount,
            v_tx_category,
            v_tx_date,
            v_exp_title,
            coalesce(p_note_prefix, 'Statement import') || ': ' || coalesce(v_tx->>'original_narration', v_tx->>'normalized_narration', ''),
            v_tx_tags,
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
            v_tx_tags,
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

REVOKE ALL ON FUNCTION public.fn_ingest_bank_statement_atomic_pre_period_guard(
  text, uuid, text, text, text, text, date, date, numeric, numeric, numeric,
  numeric, text, text, text, jsonb, jsonb, text, text, text, text, text, text
) FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
