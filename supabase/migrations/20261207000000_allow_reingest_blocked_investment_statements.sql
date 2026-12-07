-- ============================================================================
-- Allow re-ingestion of previously BLOCKED investment statements
-- (e.g., after the user updates their profile PAN or fixes a failed file)
-- ============================================================================

BEGIN;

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

  SELECT id, status, import_status, reconciliation_status
  INTO v_existing_stmt
  FROM public.investment_statements
  WHERE user_id = p_user_id AND file_hash = trim(p_file_hash);

  IF v_existing_stmt.id IS NOT NULL THEN
    -- Never let a previously BLOCKED upload permanently poison file_hash idempotency.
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

COMMIT;
