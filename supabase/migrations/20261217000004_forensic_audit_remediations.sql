-- ============================================================================
-- Forensic Audit Remediation Migration (2026-12-17)
-- ============================================================================
-- 1. fn_delete_account_atomic: Reverse surviving counterparty balances for
--    manual transfers (canonical_transfer_id IS NULL) before deleting rows.
-- 2. fn_ingest_bank_statement_atomic_pre_period_guard:
--    - Do not book REFUND credits into public.income.
--    - Allow re-ingesting stale DISCREPANCY / REVIEW_REQUIRED statements when
--      parser_version changes or the re-upload is RECONCILED.
-- 3. fn_ingest_investment_statement_atomic &
--    fn_approve_quarantined_investment_statement:
--    - Allow re-ingesting QUARANTINED investment statements once PAN/review is
--      resolved; update status cleanly upon approval.
-- 4. fn_reconcile_internal_transfers:
--    - Reject matching when both legs carry distinct >=6-char references.
-- 5. fn_claim_outbox_jobs:
--    - Clamp p_lease_seconds, p_batch_size, and p_max_per_user to safe bounds.
-- 6. Missing foreign-key indexes on bullion_holdings, bond_holdings,
--    bond_transactions, and recurring_rules.
-- ============================================================================

BEGIN;

-- 1. Atomic Account Deletion with Counterparty Manual-Transfer Balance Reversal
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
  v_tr record;
  v_counterparty record;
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
    -- Reverse balance impact on surviving counterparty accounts for manual transfers
    -- (statement-reconciled transfers rely on statement closing balances and are not adjusted).
    FOR v_tr IN
      SELECT id, from_account_id, to_account_id, amount
      FROM public.transfers
      WHERE user_id = p_user_id
        AND canonical_transfer_id IS NULL
        AND (from_account_id = p_account_id OR to_account_id = p_account_id)
      ORDER BY id ASC
      FOR UPDATE
    LOOP
      IF v_tr.from_account_id IS NOT NULL AND v_tr.from_account_id <> p_account_id THEN
        SELECT id, classification INTO v_counterparty
        FROM public.accounts
        WHERE id = v_tr.from_account_id AND user_id = p_user_id
        FOR UPDATE;
        IF FOUND THEN
          IF v_counterparty.classification = 'liability' THEN
            UPDATE public.accounts
            SET balance = round((balance - v_tr.amount)::numeric, 2)
            WHERE id = v_counterparty.id AND user_id = p_user_id;
          ELSE
            UPDATE public.accounts
            SET balance = round((balance + v_tr.amount)::numeric, 2)
            WHERE id = v_counterparty.id AND user_id = p_user_id;
          END IF;
        END IF;
      ELSIF v_tr.to_account_id IS NOT NULL AND v_tr.to_account_id <> p_account_id THEN
        SELECT id, classification INTO v_counterparty
        FROM public.accounts
        WHERE id = v_tr.to_account_id AND user_id = p_user_id
        FOR UPDATE;
        IF FOUND THEN
          IF v_counterparty.classification = 'liability' THEN
            UPDATE public.accounts
            SET balance = round((balance + v_tr.amount)::numeric, 2)
            WHERE id = v_counterparty.id AND user_id = p_user_id;
          ELSE
            UPDATE public.accounts
            SET balance = round((balance - v_tr.amount)::numeric, 2)
            WHERE id = v_counterparty.id AND user_id = p_user_id;
          END IF;
        END IF;
      END IF;
    END LOOP;

    DELETE FROM public.transfers
    WHERE user_id = p_user_id
      AND (from_account_id = p_account_id OR to_account_id = p_account_id);
    GET DIAGNOSTICS v_deleted_transfers = ROW_COUNT;
  END IF;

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
    'cascaded_statements', v_statement_count
  );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_delete_account_atomic(text, uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_delete_account_atomic(text, uuid, boolean) TO authenticated, service_role;


-- 2. Bank Statement Ingestion: Skip REFUND Credits in Income & Allow Re-Ingest of Stale Blocked Statements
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
  v_is_refund boolean;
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

  SELECT id, created_at, reconciliation_status, parser_version INTO v_existing_stmt
  FROM public.bank_statements
  WHERE user_id = p_user_id AND file_hash = p_file_hash
  FOR UPDATE;

  IF FOUND THEN
    IF v_existing_stmt.reconciliation_status IN ('DISCREPANCY', 'REVIEW_REQUIRED')
       AND (
         v_existing_stmt.parser_version IS DISTINCT FROM coalesce(p_parser_version, '1.0.0')
         OR v_is_eligible
       ) THEN
      DELETE FROM public.bank_statements
      WHERE id = v_existing_stmt.id
        AND user_id = p_user_id
        AND reconciliation_status IN ('DISCREPANCY', 'REVIEW_REQUIRED');
    ELSE
      RETURN jsonb_build_object(
        'success', false,
        'duplicate', true,
        'statement_id', v_existing_stmt.id,
        'created_at', v_existing_stmt.created_at,
        'reconciliation_status', v_existing_stmt.reconciliation_status
      );
    END IF;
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
      v_is_refund := coalesce((v_tx->>'is_refund')::boolean, false)
                     OR upper(coalesce(v_tx->>'transaction_type', '')) = 'REFUND';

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
        ELSIF v_dir = 'CREDIT' AND NOT v_is_refund THEN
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
  v_is_reconciled_upload boolean := (upper(coalesce(p_reconciliation_status, '')) = 'RECONCILED');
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
    SELECT id, created_at, reconciliation_status, parser_version
    INTO v_existing_statement
    FROM public.bank_statements
    WHERE user_id = p_user_id AND file_hash = p_file_hash
    FOR UPDATE;

    IF FOUND THEN
      IF NOT (
        v_existing_statement.reconciliation_status IN ('DISCREPANCY', 'REVIEW_REQUIRED')
        AND (
          v_existing_statement.parser_version IS DISTINCT FROM coalesce(p_parser_version, '1.0.0')
          OR v_is_reconciled_upload
        )
      ) THEN
        RETURN jsonb_build_object(
          'success', false,
          'duplicate', true,
          'statement_id', v_existing_statement.id,
          'created_at', v_existing_statement.created_at,
          'reconciliation_status', v_existing_statement.reconciliation_status
        );
      END IF;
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


-- 3. Investment Statement Ingestion: Allow Re-Ingestion of Stale QUARANTINED Records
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
    IF v_existing_stmt.import_status = 'BLOCKED'
       OR (
         v_existing_stmt.import_status = 'QUARANTINED'
         AND v_stmt_status <> 'REVIEW_REQUIRED'
         AND (v_identity_status = 'MATCHED' OR NOT v_require_approval_for_unverified)
       ) THEN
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


-- 4. Update status column on quarantined statement approval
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
  v_next_status text;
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
  v_next_status := CASE
    WHEN v_stmt.completeness_status IN ('PARTIAL', 'INCOMPLETE') THEN 'PARTIAL_SUCCESS'
    ELSE 'SUCCESS'
  END;

  UPDATE public.investment_statements
  SET status = v_next_status,
      import_status = 'APPROVED_IMPORTED',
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
    'status', v_next_status,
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


-- 5. Internal Transfer Reconciliation: Reject Mismatched Non-Empty References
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
      RAISE EXCEPTION 'Forbidden: Cannot reconcile transfers for user (%)' , p_user_id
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
      AND NOT (
        d.transaction_reference IS NOT NULL
        AND c.transaction_reference IS NOT NULL
        AND length(regexp_replace(upper(trim(d.transaction_reference)), '[^A-Z0-9]', '', 'g')) >= 6
        AND length(regexp_replace(upper(trim(c.transaction_reference)), '[^A-Z0-9]', '', 'g')) >= 6
        AND regexp_replace(upper(trim(d.transaction_reference)), '[^A-Z0-9]', '', 'g')
            <> regexp_replace(upper(trim(c.transaction_reference)), '[^A-Z0-9]', '', 'g')
      )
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


-- 6. Outbox Job Claiming: Clamp Lease, Batch Size & Max-Per-User Parameters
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
  v_safe_lease integer := greatest(10, least(3600, coalesce(p_lease_seconds, 120)));
  v_safe_batch integer := greatest(1, least(100, coalesce(p_batch_size, 5)));
  v_safe_max_user integer := greatest(1, least(20, coalesce(p_max_per_user, 2)));
  v_lease_until timestamptz := v_now + (v_safe_lease || ' seconds')::interval;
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
    WHERE rc.user_rn <= greatest(0, v_safe_max_user - rc.active_cnt)
    ORDER BY rc.priority ASC, rc.scheduled_at ASC
    LIMIT v_safe_batch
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


-- 7. Missing Foreign-Key Indexes for Query Performance
CREATE INDEX IF NOT EXISTS idx_bullion_holdings_account_id
  ON public.bullion_holdings(account_id);

CREATE INDEX IF NOT EXISTS idx_bond_holdings_demat_account_id
  ON public.bond_holdings(demat_account_id);

CREATE INDEX IF NOT EXISTS idx_bond_transactions_demat_account_id
  ON public.bond_transactions(demat_account_id);

CREATE INDEX IF NOT EXISTS idx_recurring_rules_from_account_id
  ON public.recurring_rules(from_account_id);

CREATE INDEX IF NOT EXISTS idx_recurring_rules_to_account_id
  ON public.recurring_rules(to_account_id);

COMMIT;
