-- ============================================================================
-- Migration: 20261130000010_remediate_wipe_hints_and_ownership.sql
-- Description:
--   1. Fixes fn_wipe_user_data (replaces broken 20261127000002 version that
--      referenced nonexistent stock_trades/user_integrations/currency/is_default
--      and returned status='success' without success=true). Covers all
--      user-owned tables atomically and returns deleted counts + success=true.
--   2. Deduplicates statement_password_hints and enforces NULL-safe uniqueness
--      across (user_id, bank_name, hint_pattern, coalesce(account_id, zero-uuid)).
--   3. Adds fn_ingest_bank_statement_atomic for single-transaction statement
--      ingestion (account ownership check, statement insert, canonical upsert,
--      ledger sync, and conditional balance update).
--   4. Adds fn_square_off_fno_position_atomic for race-free F&O square-offs.
--   5. Re-enforces REVOKE/GRANT least-privilege on 20261129000000 & new RPCs.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. AUTHORITATIVE ATOMIC WORKSPACE WIPE PROCEDURE
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_wipe_user_data(p_user_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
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
    RAISE EXCEPTION 'Invalid p_user_id for workspace wipe.'
      USING ERRCODE = '22023';
  END IF;

  IF v_caller_role <> 'service_role' AND (v_caller_id IS NULL OR v_caller_id <> p_user_id) THEN
    RAISE EXCEPTION 'fn_wipe_user_data: Unauthorized master wipe request for user %', p_user_id
      USING ERRCODE = '42501';
  END IF;

  -- Delete statement_attachment_jobs first (references bank_statements)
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

  -- Delete all user-owned tables in safe dependency order
  FOREACH v_tbl IN ARRAY v_user_tables LOOP
    IF to_regclass('public.' || v_tbl) IS NOT NULL THEN
      EXECUTE format('DELETE FROM public.%I WHERE user_id = $1', v_tbl) USING p_user_id;
      GET DIAGNOSTICS v_row_count = ROW_COUNT;
      v_deleted_counts := v_deleted_counts || jsonb_build_object(v_tbl, v_row_count);
    END IF;
  END LOOP;

  -- Delete non-cash accounts and reset/recreate built-in Cash in Hand at 0.00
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
      AND (
        id = '00000000-0000-0000-0000-000000000001'::uuid
        OR last_four = 'CASH'
        OR lower(name) = 'cash in hand'
      )
    ORDER BY created_at ASC
    LIMIT 1;

    IF v_cash_id IS NOT NULL THEN
      UPDATE public.accounts
      SET balance = 0.00
      WHERE id = v_cash_id AND user_id = p_user_id;
    ELSE
      INSERT INTO public.accounts (user_id, name, type, balance, last_four)
      VALUES (p_user_id, 'Cash in Hand', 'Liquid Cash', 0.00, 'CASH')
      RETURNING id INTO v_cash_id;
    END IF;
  END IF;

  -- Reset integration & override metadata on user_settings (keep profile row)
  IF to_regclass('public.user_settings') IS NOT NULL THEN
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'user_settings' AND column_name = 'telegram_chat_id'
    ) THEN
      UPDATE public.user_settings
      SET telegram_chat_id = NULL,
          telegram_username = NULL,
          telegram_link_token = NULL,
          telegram_linked_at = NULL,
          updated_at = timezone('utc'::text, now())
      WHERE id = p_user_id;
    END IF;
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'user_settings' AND column_name = 'tax_rule_overrides'
    ) THEN
      UPDATE public.user_settings
      SET tax_rule_overrides = '{}'::jsonb,
          updated_at = timezone('utc'::text, now())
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
$$;

-- ----------------------------------------------------------------------------
-- 2. STATEMENT PASSWORD HINTS: DEDUPLICATE & NULL-SAFE UNIQUENESS
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.statement_password_hints') IS NOT NULL THEN
    -- Keep only the newest row (by updated_at, created_at, id) for each identity
    WITH ranked AS (
      SELECT
        id,
        row_number() OVER (
          PARTITION BY
            user_id,
            bank_name,
            hint_pattern,
            coalesce(account_id, '00000000-0000-0000-0000-000000000000'::uuid)
          ORDER BY updated_at DESC NULLS LAST, created_at DESC NULLS LAST, id DESC
        ) AS rn
      FROM public.statement_password_hints
    )
    DELETE FROM public.statement_password_hints s
    USING ranked r
    WHERE s.id = r.id
      AND r.rn > 1;

    ALTER TABLE public.statement_password_hints
      DROP CONSTRAINT IF EXISTS uq_statement_password_bank;

    CREATE UNIQUE INDEX IF NOT EXISTS uq_statement_password_hints_identity
      ON public.statement_password_hints (
        user_id,
        bank_name,
        hint_pattern,
        coalesce(account_id, '00000000-0000-0000-0000-000000000000'::uuid)
      );
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 3. SINGLE-TRANSACTION ATOMIC BANK STATEMENT INGESTION
-- ----------------------------------------------------------------------------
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
  v_tx_date date;
  v_is_transfer boolean;
BEGIN
  IF p_user_id IS NULL OR trim(p_user_id) = '' OR p_user_id = 'default_user' THEN
    RAISE EXCEPTION 'Invalid p_user_id for statement ingestion.'
      USING ERRCODE = '22023';
  END IF;

  IF v_caller_role <> 'service_role' AND (v_caller_id IS NULL OR v_caller_id <> p_user_id) THEN
    RAISE EXCEPTION 'Unauthorized caller for statement ingestion.'
      USING ERRCODE = '42501';
  END IF;

  -- Ownership guard on explicit account_id BEFORE any writes (eligible OR ineligible)
  IF v_target_account_id IS NOT NULL THEN
    PERFORM 1 FROM public.accounts
    WHERE id = v_target_account_id AND user_id = p_user_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Account % does not belong to user % or does not exist.', v_target_account_id, p_user_id
        USING ERRCODE = '42501';
    END IF;
  END IF;

  -- Duplicate statement check before auto-creating any account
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

  -- Non-reconciled statements must NEVER auto-create accounts or mutate canonical/ledger tables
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

  -- Auto-create account inside the same transaction if needed
  IF v_target_account_id IS NULL THEN
    IF p_new_account_name IS NULL OR trim(p_new_account_name) = '' THEN
      RAISE EXCEPTION 'Either p_account_id or p_new_account_name is required.'
        USING ERRCODE = '22023';
    END IF;

    INSERT INTO public.accounts (
      user_id, name, type, classification, balance, last_four
    )
    VALUES (
      p_user_id,
      trim(p_new_account_name),
      coalesce(nullif(trim(p_new_account_type), ''), 'Savings Account'),
      coalesce(nullif(trim(p_new_account_classification), ''), 'asset'),
      coalesce(p_closing_balance, 0),
      p_new_account_last_four
    )
    RETURNING id INTO v_target_account_id;
  END IF;

  -- Insert authoritative bank_statements record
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

  -- Insert canonical transactions and synchronize non-transfer ledger rows atomically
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
        v_tx->>'dedup_hash'
      )
      ON CONFLICT (user_id, dedup_hash) DO NOTHING
      RETURNING id INTO v_canonical_id;

      IF v_canonical_id IS NOT NULL THEN
        v_imported_count := v_imported_count + 1;
      ELSE
        SELECT id INTO v_canonical_id
        FROM public.canonical_transactions
        WHERE user_id = p_user_id AND dedup_hash = v_tx->>'dedup_hash'
        LIMIT 1;
      END IF;

      IF NOT v_is_transfer AND v_canonical_id IS NOT NULL THEN
        IF v_dir = 'DEBIT' THEN
          INSERT INTO public.expenses (
            user_id, account_id, amount, category, expense_date, title, notes, tags, canonical_transaction_id
          )
          VALUES (
            p_user_id,
            v_target_account_id,
            v_amount,
            coalesce(nullif(v_tx->>'category', ''), coalesce(p_default_expense_category, 'Other & Contingency')),
            v_tx_date,
            coalesce(nullif(v_tx->>'merchant_name', ''), nullif(v_tx->>'normalized_narration', ''), 'Bank Debit'),
            coalesce(p_note_prefix, 'Statement import') || ': ' || coalesce(v_tx->>'original_narration', v_tx->>'normalized_narration', ''),
            ARRAY['statement_import', 'verified'],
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
            CASE WHEN (v_tx->>'category') = 'Salary' THEN 'Salary' ELSE 'Other Income' END,
            v_tx_date,
            coalesce(nullif(v_tx->>'counterparty_name', ''), nullif(v_tx->>'normalized_narration', ''), 'Bank Credit'),
            coalesce(p_note_prefix, 'Statement import') || ': ' || coalesce(v_tx->>'original_narration', v_tx->>'normalized_narration', ''),
            ARRAY['statement_import', 'verified'],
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

  -- Update account balance only if no newer RECONCILED statement exists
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

-- ----------------------------------------------------------------------------
-- 4. ATOMIC F&O POSITION SQUARE-OFF (ROW-LOCKED, PREVENTS DOUBLE EXIT TRADES)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_square_off_fno_position_atomic(
  p_position_id uuid,
  p_user_id text,
  p_exit_price numeric,
  p_exit_side text,
  p_brokerage numeric,
  p_exchange_charges numeric,
  p_gst numeric,
  p_stt numeric,
  p_net_pnl numeric,
  p_notes text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_role text := public.fn_get_caller_role();
  v_caller_id text := auth.uid()::text;
  v_pos record;
  v_updated jsonb;
  v_now timestamptz := timezone('utc'::text, now());
BEGIN
  IF v_caller_role <> 'service_role' AND (v_caller_id IS NULL OR v_caller_id <> p_user_id) THEN
    RAISE EXCEPTION 'Unauthorized caller for F&O square-off.'
      USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_pos
  FROM public.fno_positions
  WHERE id = p_position_id AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'code', 'NOT_FOUND', 'error', 'Position not found or unauthorized');
  END IF;

  IF v_pos.status = 'CLOSED' THEN
    RETURN jsonb_build_object('success', false, 'code', 'ALREADY_CLOSED', 'error', 'Position is already squared off and closed');
  END IF;

  UPDATE public.fno_positions
  SET status = 'CLOSED',
      exit_price = p_exit_price,
      exit_date = v_now,
      ltp = p_exit_price,
      notes = coalesce(p_notes, v_pos.notes),
      updated_at = v_now
  WHERE id = p_position_id AND user_id = p_user_id AND status = 'OPEN'
  RETURNING to_jsonb(fno_positions.*) INTO v_updated;

  IF v_updated IS NULL THEN
    RETURN jsonb_build_object('success', false, 'code', 'ALREADY_CLOSED', 'error', 'Position is already squared off and closed');
  END IF;

  INSERT INTO public.fno_trades (
    user_id, position_id, symbol, instrument_type, strike_price, expiry_date,
    side, action, quantity, price, brokerage, exchange_charges, gst, stt, pnl, notes
  )
  VALUES (
    p_user_id,
    v_pos.id,
    v_pos.symbol,
    v_pos.instrument_type,
    v_pos.strike_price,
    v_pos.expiry_date,
    p_exit_side,
    'EXIT',
    v_pos.quantity,
    p_exit_price,
    p_brokerage,
    p_exchange_charges,
    p_gst,
    p_stt,
    p_net_pnl,
    coalesce(p_notes, 'Square-off exit on Zerodha Kite at ₹' || p_exit_price::text)
  );

  RETURN jsonb_build_object('success', true, 'position', v_updated);
END;
$$;

-- ----------------------------------------------------------------------------
-- 5. HARDEN fn_delete_transfer_atomic OWNERSHIP ON ACCOUNTS LOCK & GRANTS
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
  IF v_caller_role <> 'service_role' AND (auth.uid() IS NULL OR auth.uid()::text <> p_user_id) THEN
    RAISE EXCEPTION 'Access denied: caller is not authorized for user %.', p_user_id
      USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_tr
  FROM public.transfers
  WHERE id = p_transfer_id AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Transfer record not found or unauthorized.';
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

-- Least-privilege execution grants
REVOKE ALL ON FUNCTION public.fn_wipe_user_data(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_wipe_user_data(text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.fn_ingest_bank_statement_atomic(text, uuid, text, text, text, text, date, date, numeric, numeric, numeric, numeric, text, text, text, jsonb, jsonb, text, text, text, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_ingest_bank_statement_atomic(text, uuid, text, text, text, text, date, date, numeric, numeric, numeric, numeric, text, text, text, jsonb, jsonb, text, text, text, text, text, text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.fn_square_off_fno_position_atomic(uuid, text, numeric, text, numeric, numeric, numeric, numeric, numeric, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_square_off_fno_position_atomic(uuid, text, numeric, text, numeric, numeric, numeric, numeric, numeric, text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.fn_delete_transfer_atomic(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_delete_transfer_atomic(uuid, text) TO authenticated, service_role;

DO $$
BEGIN
  IF to_regprocedure('public.fn_record_expense_atomic(text,text,numeric,text,uuid,date,text,text[])') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION public.fn_record_expense_atomic(text,text,numeric,text,uuid,date,text,text[]) FROM PUBLIC, anon;
    GRANT EXECUTE ON FUNCTION public.fn_record_expense_atomic(text,text,numeric,text,uuid,date,text,text[]) TO authenticated, service_role;
  END IF;
  IF to_regprocedure('public.fn_update_expense_atomic(uuid,text,text,numeric,text,uuid,date,text,text[])') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION public.fn_update_expense_atomic(uuid,text,text,numeric,text,uuid,date,text,text[]) FROM PUBLIC, anon;
    GRANT EXECUTE ON FUNCTION public.fn_update_expense_atomic(uuid,text,text,numeric,text,uuid,date,text,text[]) TO authenticated, service_role;
  END IF;
  IF to_regprocedure('public.fn_delete_expense_atomic(uuid,text)') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION public.fn_delete_expense_atomic(uuid,text) FROM PUBLIC, anon;
    GRANT EXECUTE ON FUNCTION public.fn_delete_expense_atomic(uuid,text) TO authenticated, service_role;
  END IF;
  IF to_regprocedure('public.fn_record_income_atomic(text,text,numeric,text,text,uuid,date,text,text[])') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION public.fn_record_income_atomic(text,text,numeric,text,text,uuid,date,text,text[]) FROM PUBLIC, anon;
    GRANT EXECUTE ON FUNCTION public.fn_record_income_atomic(text,text,numeric,text,text,uuid,date,text,text[]) TO authenticated, service_role;
  END IF;
  IF to_regprocedure('public.fn_delete_income_atomic(uuid,text)') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION public.fn_delete_income_atomic(uuid,text) FROM PUBLIC, anon;
    GRANT EXECUTE ON FUNCTION public.fn_delete_income_atomic(uuid,text) TO authenticated, service_role;
  END IF;
  IF to_regprocedure('public.fn_record_transfer_atomic(text,uuid,uuid,numeric,date,text)') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION public.fn_record_transfer_atomic(text,uuid,uuid,numeric,date,text) FROM PUBLIC, anon;
    GRANT EXECUTE ON FUNCTION public.fn_record_transfer_atomic(text,uuid,uuid,numeric,date,text) TO authenticated, service_role;
  END IF;
END $$;

COMMIT;
