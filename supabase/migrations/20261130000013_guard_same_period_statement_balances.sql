BEGIN;

ALTER FUNCTION public.fn_ingest_bank_statement_atomic(
  text, uuid, text, text, text, text, date, date, numeric, numeric, numeric,
  numeric, text, text, text, jsonb, jsonb, text, text, text, text, text, text
) RENAME TO fn_ingest_bank_statement_atomic_pre_period_guard;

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
  ELSIF p_new_account_name IS NOT NULL
    AND trim(p_new_account_name) <> ''
    AND p_new_account_last_four IS NOT NULL
    AND trim(p_new_account_last_four) <> '' THEN
    PERFORM pg_advisory_xact_lock(
      hashtextextended(
        p_user_id || chr(31) || lower(trim(p_new_account_name)) || chr(31) || trim(p_new_account_last_four),
        0
      )
    );

    SELECT id
    INTO v_account_id
    FROM public.accounts
    WHERE user_id = p_user_id
      AND last_four = trim(p_new_account_last_four)
      AND lower(name) = lower(trim(p_new_account_name))
    ORDER BY created_at ASC
    LIMIT 1
    FOR UPDATE;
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

COMMIT;
