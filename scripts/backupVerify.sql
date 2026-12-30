-- ============================================================================
-- ArthaX Automated Backup Restore Verification Queries
--
-- Executed against an isolated ephemeral Postgres restore database (and
-- verified in PGlite migration replay tests).
-- Security invariant: NEVER select, raise, or emit PII, user IDs, emails,
-- titles, or financial balances/amounts to workflow logs.
-- ============================================================================

DO $$
DECLARE
  v_required_tables text[] := ARRAY[
    'user_settings',
    'accounts',
    'income',
    'expenses',
    'budgets',
    'transfers',
    'recurring_rules',
    'recurring_rule_executions',
    'family_members',
    'family_goals',
    'family_responsibilities',
    'family_emergency_vault',
    'fno_positions',
    'fno_executions',
    'fno_trades',
    'stock_holdings',
    'stock_transactions',
    'mutual_fund_holdings',
    'mutual_fund_transactions',
    'bond_holdings',
    'bond_transactions',
    'bullion_holdings',
    'bullion_transactions',
    'crypto_holdings',
    'crypto_trades',
    'investment_statements',
    'bank_statements',
    'canonical_transactions',
    'transaction_revisions',
    'statement_password_hints',
    'statement_attachment_jobs',
    'gmail_integrations',
    'zerodha_integrations',
    'binance_integrations',
    'automation_jobs',
    'cron_execution_locks',
    'user_classification_rules',
    'net_worth_snapshots',
    'financial_audit_logs',
    'calculation_audit_logs',
    'job_outbox',
    'idempotency_keys',
    'oauth_state_nonces'
  ];
  v_batch_20261220 text[] := ARRAY[
    'real_estate_properties',
    'insurance_policies',
    'retirement_accounts',
    'reconciliation_issues'
  ];
  v_batch_20261221 text[] := ARRAY[
    'investment_journal_entries',
    'financial_life_events',
    'financial_document_vault'
  ];
  v_batch_20261223 text[] := ARRAY[
    'loans',
    'fixed_deposits',
    'vehicles',
    'in_app_notifications',
    'notification_preferences',
    'ai_copilot_threads',
    'ai_copilot_messages'
  ];
  v_batch_20261227 text[] := ARRAY[
    'workspace_wipe_operations'
  ];
  v_batch_20261229 text[] := ARRAY[
    'ledger_accounts',
    'ledger_journals',
    'ledger_postings',
    'reconciliation_issue_events',
    'security_events'
  ];
  v_batch_20261230 text[] := ARRAY[
    'forex_positions',
    'forex_trades'
  ];
  v_strict_all boolean := COALESCE(NULLIF(current_setting('arthax.verify_strict_all', true), ''), '1') = '1';
  v_batch_present integer;
  v_batch_missing text[];
  v_required_functions text[] := ARRAY[
    'fn_ingest_bank_statement_atomic',
    'fn_ingest_investment_statement_atomic',
    'fn_wipe_user_data',
    'handle_new_user',
    'fn_delete_account_atomic',
    'fn_delete_bank_statement_atomic',
    'fn_execute_recurring_rule_atomic',
    'fn_sync_canonical_transaction_to_ledger',
    'fn_reconcile_internal_transfers',
    'fn_square_off_fno_position_atomic',
    'fn_guard_mf_provenance',
    'fn_claim_idempotency_key',
    'fn_complete_idempotency_key',
    'fn_claim_outbox_jobs',
    'fn_complete_outbox_job',
    'fn_record_expense_atomic',
    'fn_record_income_atomic',
    'fn_record_transfer_atomic',
    'fn_get_caller_role'
  ];
  v_missing_tables text[];
  v_rls_disabled text[];
  v_tables_without_policies text[];
  v_bad_policies text[];
  v_missing_functions text[];
  v_unsafe_secdef text[];
  v_table_count integer := 0;
  v_policy_count integer := 0;
  v_secdef_count integer := 0;
  v_total_rows bigint := 0;
  v_tbl text;
  v_tbl_rows bigint := 0;
  v_orphan_count bigint := 0;
BEGIN
  -- 1. Critical schema tables must all exist in public
  SELECT array_agg(req ORDER BY req)
  INTO v_missing_tables
  FROM unnest(v_required_tables) AS req
  WHERE NOT EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind = 'r'
      AND c.relname = req
  );

  IF coalesce(array_length(v_missing_tables, 1), 0) > 0 THEN
    RAISE EXCEPTION 'Restore verification failed: missing critical public tables: %',
      array_to_string(v_missing_tables, ', ');
  END IF;

  -- 1b. Versioned expansion migration batches:
  --     - Strict mode (default '1'): ALL expansion batch tables must be present.
  --     - Live pre-migration backup mode ('0'): partial batch presence fails loudly;
  --       entire un-deployed future batches emit a warning instead of aborting backup upload.
  FOREACH v_tbl IN ARRAY ARRAY['20261220_wealth', '20261221_truth_vault', '20261223_expansion', '20261227_wipe_audit', '20261229_ledger_security', '20261230_forex'] LOOP
    DECLARE
      v_batch_tables text[];
    BEGIN
      IF v_tbl = '20261220_wealth' THEN
        v_batch_tables := v_batch_20261220;
      ELSIF v_tbl = '20261221_truth_vault' THEN
        v_batch_tables := v_batch_20261221;
      ELSIF v_tbl = '20261223_expansion' THEN
        v_batch_tables := v_batch_20261223;
      ELSIF v_tbl = '20261227_wipe_audit' THEN
        v_batch_tables := v_batch_20261227;
      ELSIF v_tbl = '20261229_ledger_security' THEN
        v_batch_tables := v_batch_20261229;
      ELSE
        v_batch_tables := v_batch_20261230;
      END IF;

      SELECT
        count(*) FILTER (WHERE EXISTS (
          SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname = req
        )),
        array_agg(req ORDER BY req) FILTER (WHERE NOT EXISTS (
          SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname = req
        ))
      INTO v_batch_present, v_batch_missing
      FROM unnest(v_batch_tables) AS req;

      IF coalesce(array_length(v_batch_missing, 1), 0) > 0 THEN
        IF v_strict_all THEN
          RAISE EXCEPTION 'Restore verification failed: missing critical public tables: %',
            array_to_string(v_batch_missing, ', ');
        ELSIF coalesce(v_batch_present, 0) > 0 THEN
          RAISE EXCEPTION 'Restore verification failed: partial migration batch % missing tables: %',
            v_tbl, array_to_string(v_batch_missing, ', ');
        ELSE
          RAISE WARNING 'RESTORE_VERIFY_PENDING_MIGRATION_BATCH batch=% missing_tables=%',
            v_tbl, array_to_string(v_batch_missing, ', ');
        END IF;
      END IF;
    END;
  END LOOP;

  -- 2. Every public table must have Row Level Security enabled
  SELECT array_agg(c.relname ORDER BY c.relname)
  INTO v_rls_disabled
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relkind = 'r'
    AND c.relrowsecurity IS DISTINCT FROM true;

  IF coalesce(array_length(v_rls_disabled, 1), 0) > 0 THEN
    RAISE EXCEPTION 'Restore verification failed: RLS disabled on public tables: %',
      array_to_string(v_rls_disabled, ', ');
  END IF;

  -- 3. Every public table must have at least one RLS policy defined
  SELECT array_agg(c.relname ORDER BY c.relname)
  INTO v_tables_without_policies
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relkind = 'r'
    AND NOT EXISTS (
      SELECT 1
      FROM pg_policies p
      WHERE p.schemaname = 'public'
        AND p.tablename = c.relname
    );

  IF coalesce(array_length(v_tables_without_policies, 1), 0) > 0 THEN
    RAISE EXCEPTION 'Restore verification failed: tables missing RLS policies: %',
      array_to_string(v_tables_without_policies, ', ');
  END IF;

  -- 4. Zero permissive USING(true)/WITH CHECK(true) or anon/public RLS policies
  SELECT array_agg(p.tablename || '.' || p.policyname ORDER BY p.tablename, p.policyname)
  INTO v_bad_policies
  FROM pg_policies p
  WHERE p.schemaname = 'public'
    AND (
      'anon' = ANY(p.roles)
      OR 'public' = ANY(p.roles)
      OR p.qual = 'true'
      OR p.with_check = 'true'
    );

  IF coalesce(array_length(v_bad_policies, 1), 0) > 0 THEN
    RAISE EXCEPTION 'Restore verification failed: insecure RLS policies detected: %',
      array_to_string(v_bad_policies, ', ');
  END IF;

  -- 5. Critical SECURITY DEFINER, ledger, ingestion, wipe, and auth functions exist
  SELECT array_agg(req ORDER BY req)
  INTO v_missing_functions
  FROM unnest(v_required_functions) AS req
  WHERE NOT EXISTS (
    SELECT 1
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = req
  );

  IF coalesce(array_length(v_missing_functions, 1), 0) > 0 THEN
    RAISE EXCEPTION 'Restore verification failed: missing critical functions: %',
      array_to_string(v_missing_functions, ', ');
  END IF;

  -- 6. Every SECURITY DEFINER function in public sets search_path and revokes PUBLIC/anon EXECUTE
  SELECT array_agg(
    p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')'
    ORDER BY p.proname
  )
  INTO v_unsafe_secdef
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.prosecdef = true
    AND (
      p.proconfig IS NULL
      OR NOT EXISTS (
        SELECT 1
        FROM unnest(p.proconfig) AS cfg
        WHERE cfg LIKE 'search_path=%'
      )
      OR has_function_privilege('anon', p.oid, 'EXECUTE')
      OR has_function_privilege('public', p.oid, 'EXECUTE')
    );

  IF coalesce(array_length(v_unsafe_secdef, 1), 0) > 0 THEN
    RAISE EXCEPTION 'Restore verification failed: SECURITY DEFINER functions missing search_path or revokes: %',
      array_to_string(v_unsafe_secdef, ', ');
  END IF;

  -- 7. Critical provenance guard trigger must be present on mutual_fund_holdings
  IF NOT EXISTS (
    SELECT 1
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'mutual_fund_holdings'
      AND t.tgname = 'trg_guard_mf_provenance'
      AND NOT t.tgisinternal
  ) THEN
    RAISE EXCEPTION 'Restore verification failed: missing trigger trg_guard_mf_provenance on public.mutual_fund_holdings';
  END IF;

  -- 8. Referential sanity checks (zero PII or financial amounts emitted)
  SELECT count(*) INTO v_orphan_count
  FROM public.expenses e
  WHERE e.account_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM public.accounts a WHERE a.id = e.account_id);
  IF v_orphan_count > 0 THEN
    RAISE EXCEPTION 'Restore verification failed: % orphan expenses.account_id references detected', v_orphan_count;
  END IF;

  SELECT count(*) INTO v_orphan_count
  FROM public.income i
  WHERE i.account_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM public.accounts a WHERE a.id = i.account_id);
  IF v_orphan_count > 0 THEN
    RAISE EXCEPTION 'Restore verification failed: % orphan income.account_id references detected', v_orphan_count;
  END IF;

  SELECT count(*) INTO v_orphan_count
  FROM public.transfers t
  WHERE NOT EXISTS (SELECT 1 FROM public.accounts a WHERE a.id = t.from_account_id)
     OR NOT EXISTS (SELECT 1 FROM public.accounts a WHERE a.id = t.to_account_id)
     OR t.from_account_id = t.to_account_id;
  IF v_orphan_count > 0 THEN
    RAISE EXCEPTION 'Restore verification failed: % invalid or orphan transfers detected', v_orphan_count;
  END IF;

  SELECT count(*) INTO v_orphan_count
  FROM public.canonical_transactions ct
  WHERE (ct.account_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.accounts a WHERE a.id = ct.account_id))
     OR (ct.transfer_counterpart_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.canonical_transactions peer WHERE peer.id = ct.transfer_counterpart_id));
  IF v_orphan_count > 0 THEN
    RAISE EXCEPTION 'Restore verification failed: % orphan canonical_transactions references detected', v_orphan_count;
  END IF;

  -- 9. Aggregate counts summary only (no PII, no financial values, no user identifiers)
  SELECT count(*) INTO v_table_count
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind = 'r';

  SELECT count(*) INTO v_policy_count
  FROM pg_policies
  WHERE schemaname = 'public';

  SELECT count(*) INTO v_secdef_count
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.prosecdef = true;

  FOR v_tbl IN
    SELECT c.relname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r'
    ORDER BY c.relname
  LOOP
    EXECUTE format('SELECT count(*) FROM public.%I', v_tbl) INTO v_tbl_rows;
    v_total_rows := v_total_rows + v_tbl_rows;
  END LOOP;

  RAISE NOTICE 'RESTORE_VERIFY_OK tables=% policies=% secdef_functions=% total_rows=%',
    v_table_count, v_policy_count, v_secdef_count, v_total_rows;
END $$;
