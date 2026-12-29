-- Migration: 20261229000002_double_entry_ledger_security_and_recon_audit.sql
-- Purpose:
--   1. Add append-only security_events audit table & fn_record_security_event RPC.
--   2. Add double-entry accounting ledger tables (ledger_accounts, ledger_journals,
--      ledger_postings) with strict immutability and DEFERRED balanced-journal
--      constraint trigger + atomic fn_post_ledger_journal RPC.
--   3. Extend immutable transaction_revisions coverage to transfers and all
--      investment transaction tables (stock, mutual fund, bond, bullion).
--   4. Add reconciliation confidence/provenance columns and append-only
--      reconciliation_issue_events audit history.
--   5. Extend fn_purge_user_revisions_for_account_deletion for full GDPR erasure.

BEGIN;

-- ============================================================================
-- 0. SHARED APPEND-ONLY IMMUTABILITY GUARD (respects GDPR account erasure GUC)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.fn_block_append_only_audit_mutation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE'
     AND coalesce(current_setting('arthax.allow_account_delete_revisions', true), '') = 'on' THEN
    RETURN OLD;
  END IF;

  RAISE EXCEPTION '% is strictly append-only and cannot be modified or deleted', TG_TABLE_NAME
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

REVOKE ALL ON FUNCTION public.fn_block_append_only_audit_mutation() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_block_append_only_audit_mutation() TO service_role;

-- ============================================================================
-- 1. SECURITY EVENTS AUDIT TABLE & RECORDING RPC
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.security_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL,
  event_type text NOT NULL,
  severity text NOT NULL DEFAULT 'INFO'
    CHECK (severity IN ('INFO', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL')),
  ip_address text NULL,
  user_agent text NULL,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_security_events_user_created
  ON public.security_events (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_security_events_user_type
  ON public.security_events (user_id, event_type, created_at DESC);

ALTER TABLE public.security_events ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.security_events FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.security_events TO authenticated;
GRANT ALL ON TABLE public.security_events TO service_role;

DROP POLICY IF EXISTS "Users can view own security events" ON public.security_events;
CREATE POLICY "Users can view own security events"
  ON public.security_events
  FOR SELECT
  TO authenticated
  USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

DROP TRIGGER IF EXISTS trg_immutable_security_events ON public.security_events;
CREATE TRIGGER trg_immutable_security_events
  BEFORE UPDATE OR DELETE ON public.security_events
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_block_append_only_audit_mutation();

CREATE OR REPLACE FUNCTION public.fn_record_security_event(
  p_user_id text,
  p_event_type text,
  p_severity text DEFAULT 'INFO',
  p_ip_address text DEFAULT NULL,
  p_user_agent text DEFAULT NULL,
  p_metadata jsonb DEFAULT '{}'::jsonb
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_role text := public.fn_get_caller_role();
  v_event_id uuid;
  v_severity text := upper(coalesce(nullif(trim(p_severity), ''), 'INFO'));
BEGIN
  IF v_caller_role <> 'service_role' THEN
    RAISE EXCEPTION 'fn_record_security_event requires service_role' USING ERRCODE = '42501';
  END IF;

  IF p_user_id IS NULL OR trim(p_user_id) = '' OR p_user_id = 'default_user' THEN
    RAISE EXCEPTION 'Invalid p_user_id for security event' USING ERRCODE = '22023';
  END IF;

  IF p_event_type IS NULL OR trim(p_event_type) = '' THEN
    RAISE EXCEPTION 'p_event_type is required' USING ERRCODE = '22023';
  END IF;

  IF v_severity NOT IN ('INFO', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL') THEN
    v_severity := 'INFO';
  END IF;

  INSERT INTO public.security_events (
    user_id,
    event_type,
    severity,
    ip_address,
    user_agent,
    metadata
  ) VALUES (
    trim(p_user_id),
    trim(p_event_type),
    v_severity,
    NULLIF(trim(coalesce(p_ip_address, '')), ''),
    NULLIF(left(trim(coalesce(p_user_agent, '')), 512), ''),
    coalesce(p_metadata, '{}'::jsonb)
  )
  RETURNING id INTO v_event_id;

  RETURN v_event_id;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_record_security_event(text, text, text, text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_record_security_event(text, text, text, text, text, jsonb) TO service_role;

-- ============================================================================
-- 2. DOUBLE-ENTRY ACCOUNTING LEDGER (ACCOUNTS, JOURNALS, POSTINGS)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.ledger_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL,
  account_code text NOT NULL,
  name text NOT NULL,
  account_type text NOT NULL
    CHECK (account_type IN ('ASSET', 'LIABILITY', 'EQUITY', 'INCOME', 'EXPENSE')),
  normal_balance text NOT NULL
    CHECK (normal_balance IN ('DEBIT', 'CREDIT')),
  currency varchar(3) NOT NULL DEFAULT 'INR',
  linked_account_id uuid NULL REFERENCES public.accounts(id) ON DELETE SET NULL,
  is_system boolean NOT NULL DEFAULT false,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
  updated_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
  CONSTRAINT uq_ledger_accounts_user_code UNIQUE (user_id, account_code)
);

CREATE INDEX IF NOT EXISTS idx_ledger_accounts_user_type
  ON public.ledger_accounts (user_id, account_type, is_active);

CREATE INDEX IF NOT EXISTS idx_ledger_accounts_linked
  ON public.ledger_accounts (user_id, linked_account_id)
  WHERE linked_account_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ledger_accounts_linked_fk
  ON public.ledger_accounts (linked_account_id);

ALTER TABLE public.ledger_accounts ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.ledger_accounts FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE ON TABLE public.ledger_accounts TO authenticated;
GRANT ALL ON TABLE public.ledger_accounts TO service_role;

DROP POLICY IF EXISTS "Users can view own ledger accounts" ON public.ledger_accounts;
CREATE POLICY "Users can view own ledger accounts"
  ON public.ledger_accounts
  FOR SELECT
  TO authenticated
  USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can insert own ledger accounts" ON public.ledger_accounts;
CREATE POLICY "Users can insert own ledger accounts"
  ON public.ledger_accounts
  FOR INSERT
  TO authenticated
  WITH CHECK ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

DROP POLICY IF EXISTS "Users can update own ledger accounts" ON public.ledger_accounts;
CREATE POLICY "Users can update own ledger accounts"
  ON public.ledger_accounts
  FOR UPDATE
  TO authenticated
  USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id)
  WITH CHECK ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

CREATE TABLE IF NOT EXISTS public.ledger_journals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL,
  entry_date date NOT NULL DEFAULT current_date,
  description text NOT NULL,
  entry_type text NOT NULL DEFAULT 'ORIGINAL'
    CHECK (entry_type IN ('ORIGINAL', 'REVERSAL', 'ADJUSTMENT')),
  source_table text NULL,
  source_id uuid NULL,
  reverses_journal_id uuid NULL REFERENCES public.ledger_journals(id) ON DELETE RESTRICT,
  idempotency_key text NULL,
  currency varchar(3) NOT NULL DEFAULT 'INR',
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_ledger_journals_user_date
  ON public.ledger_journals (user_id, entry_date DESC, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_ledger_journals_source
  ON public.ledger_journals (user_id, source_table, source_id)
  WHERE source_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ledger_journals_reverses_fk
  ON public.ledger_journals (reverses_journal_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_ledger_journals_user_idem
  ON public.ledger_journals (user_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

ALTER TABLE public.ledger_journals ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.ledger_journals FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.ledger_journals TO authenticated;
GRANT ALL ON TABLE public.ledger_journals TO service_role;

DROP POLICY IF EXISTS "Users can view own ledger journals" ON public.ledger_journals;
CREATE POLICY "Users can view own ledger journals"
  ON public.ledger_journals
  FOR SELECT
  TO authenticated
  USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

DROP TRIGGER IF EXISTS trg_immutable_ledger_journals ON public.ledger_journals;
CREATE TRIGGER trg_immutable_ledger_journals
  BEFORE UPDATE OR DELETE ON public.ledger_journals
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_block_append_only_audit_mutation();

CREATE TABLE IF NOT EXISTS public.ledger_postings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  journal_id uuid NOT NULL REFERENCES public.ledger_journals(id) ON DELETE RESTRICT,
  ledger_account_id uuid NOT NULL REFERENCES public.ledger_accounts(id) ON DELETE RESTRICT,
  user_id text NOT NULL,
  direction text NOT NULL CHECK (direction IN ('DEBIT', 'CREDIT')),
  amount_paise bigint NOT NULL CHECK (amount_paise > 0),
  currency varchar(3) NOT NULL DEFAULT 'INR',
  memo text NULL,
  created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_ledger_postings_journal
  ON public.ledger_postings (journal_id);

CREATE INDEX IF NOT EXISTS idx_ledger_postings_user_account
  ON public.ledger_postings (user_id, ledger_account_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_ledger_postings_account_fk
  ON public.ledger_postings (ledger_account_id);

ALTER TABLE public.ledger_postings ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.ledger_postings FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.ledger_postings TO authenticated;
GRANT ALL ON TABLE public.ledger_postings TO service_role;

DROP POLICY IF EXISTS "Users can view own ledger postings" ON public.ledger_postings;
CREATE POLICY "Users can view own ledger postings"
  ON public.ledger_postings
  FOR SELECT
  TO authenticated
  USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

DROP TRIGGER IF EXISTS trg_immutable_ledger_postings ON public.ledger_postings;
CREATE TRIGGER trg_immutable_ledger_postings
  BEFORE UPDATE OR DELETE ON public.ledger_postings
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_block_append_only_audit_mutation();

CREATE OR REPLACE FUNCTION public.fn_enforce_balanced_ledger_journal()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_debits bigint := 0;
  v_credits bigint := 0;
  v_count bigint := 0;
BEGIN
  SELECT
    coalesce(sum(CASE WHEN direction = 'DEBIT' THEN amount_paise ELSE 0 END), 0),
    coalesce(sum(CASE WHEN direction = 'CREDIT' THEN amount_paise ELSE 0 END), 0),
    count(*)
  INTO v_debits, v_credits, v_count
  FROM public.ledger_postings
  WHERE journal_id = NEW.journal_id;

  IF v_count < 2 OR v_debits <= 0 OR v_debits <> v_credits THEN
    RAISE EXCEPTION 'Ledger journal % is unbalanced (debits=% paise, credits=% paise, lines=%)',
      NEW.journal_id, v_debits, v_credits, v_count
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_enforce_balanced_ledger_journal() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_enforce_balanced_ledger_journal() TO service_role;

DROP TRIGGER IF EXISTS trg_ledger_postings_balanced ON public.ledger_postings;
CREATE CONSTRAINT TRIGGER trg_ledger_postings_balanced
  AFTER INSERT ON public.ledger_postings
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_enforce_balanced_ledger_journal();

CREATE OR REPLACE FUNCTION public.fn_post_ledger_journal(
  p_user_id text,
  p_entry_date date,
  p_description text,
  p_entry_type text DEFAULT 'ORIGINAL',
  p_source_table text DEFAULT NULL,
  p_source_id uuid DEFAULT NULL,
  p_reverses_journal_id uuid DEFAULT NULL,
  p_idempotency_key text DEFAULT NULL,
  p_currency varchar(3) DEFAULT 'INR',
  p_metadata jsonb DEFAULT '{}'::jsonb,
  p_postings jsonb DEFAULT '[]'::jsonb
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_role text := public.fn_get_caller_role();
  v_caller_uid text := nullif((select auth.uid())::text, '');
  v_existing_id uuid;
  v_journal_id uuid;
  v_currency varchar(3) := upper(coalesce(nullif(trim(p_currency), ''), 'INR'));
  v_entry_type text := upper(coalesce(nullif(trim(p_entry_type), ''), 'ORIGINAL'));
  v_idem text := NULLIF(trim(coalesce(p_idempotency_key, '')), '');
  v_line jsonb;
  v_acct_id uuid;
  v_acct_code text;
  v_acct_user text;
  v_acct_currency varchar(3);
  v_dir text;
  v_paise bigint;
  v_debits bigint := 0;
  v_credits bigint := 0;
  v_line_count integer := 0;
BEGIN
  IF v_caller_role <> 'service_role' THEN
    IF v_caller_uid IS NULL OR v_caller_uid <> p_user_id THEN
      RAISE EXCEPTION 'Unauthorized ledger posting for user %', p_user_id USING ERRCODE = '42501';
    END IF;
  END IF;

  IF p_user_id IS NULL OR trim(p_user_id) = '' OR p_user_id = 'default_user' THEN
    RAISE EXCEPTION 'Invalid p_user_id for ledger journal' USING ERRCODE = '22023';
  END IF;

  IF v_entry_type NOT IN ('ORIGINAL', 'REVERSAL', 'ADJUSTMENT') THEN
    RAISE EXCEPTION 'Invalid entry_type: %', v_entry_type USING ERRCODE = '22023';
  END IF;

  IF p_description IS NULL OR trim(p_description) = '' THEN
    RAISE EXCEPTION 'Journal description is required' USING ERRCODE = '22023';
  END IF;

  IF v_idem IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtext('ledger_idem:' || p_user_id), hashtext(v_idem));
    SELECT id INTO v_existing_id
    FROM public.ledger_journals
    WHERE user_id = p_user_id AND idempotency_key = v_idem
    LIMIT 1;
    IF v_existing_id IS NOT NULL THEN
      RETURN v_existing_id;
    END IF;
  END IF;

  IF p_reverses_journal_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.ledger_journals
      WHERE id = p_reverses_journal_id AND user_id = p_user_id
    ) THEN
      RAISE EXCEPTION 'Referenced reversal journal % not found for user', p_reverses_journal_id
        USING ERRCODE = 'foreign_key_violation';
    END IF;
  END IF;

  IF p_postings IS NULL OR jsonb_typeof(p_postings) <> 'array' OR jsonb_array_length(p_postings) < 2 THEN
    RAISE EXCEPTION 'p_postings must be a JSON array with at least 2 lines' USING ERRCODE = '22023';
  END IF;

  -- Pre-validate all postings before creating journal header
  FOR v_line IN SELECT value FROM jsonb_array_elements(p_postings) LOOP
    v_line_count := v_line_count + 1;
    v_dir := upper(coalesce(nullif(trim(v_line->>'direction'), ''), ''));
    IF v_dir NOT IN ('DEBIT', 'CREDIT') THEN
      RAISE EXCEPTION 'Invalid posting direction on line %', v_line_count USING ERRCODE = '22023';
    END IF;

    BEGIN
      v_paise := (v_line->>'amount_paise')::bigint;
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION 'Invalid amount_paise on line %', v_line_count USING ERRCODE = '22023';
    END;

    IF v_paise IS NULL OR v_paise <= 0 THEN
      RAISE EXCEPTION 'amount_paise must be positive on line %', v_line_count USING ERRCODE = '22023';
    END IF;

    IF v_dir = 'DEBIT' THEN
      v_debits := v_debits + v_paise;
    ELSE
      v_credits := v_credits + v_paise;
    END IF;
  END LOOP;

  IF v_debits <= 0 OR v_debits <> v_credits THEN
    RAISE EXCEPTION 'Unbalanced ledger postings: debits=% paise, credits=% paise', v_debits, v_credits
      USING ERRCODE = 'check_violation';
  END IF;

  INSERT INTO public.ledger_journals (
    user_id,
    entry_date,
    description,
    entry_type,
    source_table,
    source_id,
    reverses_journal_id,
    idempotency_key,
    currency,
    metadata
  ) VALUES (
    p_user_id,
    coalesce(p_entry_date, current_date),
    trim(p_description),
    v_entry_type,
    NULLIF(trim(coalesce(p_source_table, '')), ''),
    p_source_id,
    p_reverses_journal_id,
    v_idem,
    v_currency,
    coalesce(p_metadata, '{}'::jsonb)
  )
  RETURNING id INTO v_journal_id;

  FOR v_line IN SELECT value FROM jsonb_array_elements(p_postings) LOOP
    v_acct_id := NULL;
    IF NULLIF(trim(coalesce(v_line->>'ledger_account_id', '')), '') IS NOT NULL THEN
      v_acct_id := (v_line->>'ledger_account_id')::uuid;
      SELECT user_id, currency INTO v_acct_user, v_acct_currency
      FROM public.ledger_accounts
      WHERE id = v_acct_id;
    ELSE
      v_acct_code := NULLIF(trim(coalesce(v_line->>'account_code', '')), '');
      IF v_acct_code IS NOT NULL THEN
        SELECT id, user_id, currency INTO v_acct_id, v_acct_user, v_acct_currency
        FROM public.ledger_accounts
        WHERE user_id = p_user_id AND account_code = v_acct_code
        LIMIT 1;
      END IF;
    END IF;

    IF v_acct_id IS NULL OR v_acct_user IS DISTINCT FROM p_user_id THEN
      RAISE EXCEPTION 'Ledger account not found or belongs to another user' USING ERRCODE = '42501';
    END IF;

    IF v_acct_currency IS DISTINCT FROM v_currency THEN
      RAISE EXCEPTION 'Ledger posting currency mismatch (% vs %)', v_acct_currency, v_currency
        USING ERRCODE = 'check_violation';
    END IF;

    INSERT INTO public.ledger_postings (
      journal_id,
      ledger_account_id,
      user_id,
      direction,
      amount_paise,
      currency,
      memo
    ) VALUES (
      v_journal_id,
      v_acct_id,
      p_user_id,
      upper(trim(v_line->>'direction')),
      (v_line->>'amount_paise')::bigint,
      v_currency,
      NULLIF(trim(coalesce(v_line->>'memo', '')), '')
    );
  END LOOP;

  RETURN v_journal_id;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_post_ledger_journal(text, date, text, text, text, uuid, uuid, text, varchar, jsonb, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_post_ledger_journal(text, date, text, text, text, uuid, uuid, text, varchar, jsonb, jsonb) TO authenticated, service_role;

-- ============================================================================
-- 3. EXTEND IMMUTABLE TRANSACTION REVISIONS TO TRANSFERS & INVESTMENTS
-- ============================================================================
ALTER TABLE public.transaction_revisions
  DROP CONSTRAINT IF EXISTS transaction_revisions_entity_type_check;

ALTER TABLE public.transaction_revisions
  ADD CONSTRAINT transaction_revisions_entity_type_check CHECK (
    entity_type IN (
      'expense',
      'income',
      'canonical_transaction',
      'transfer',
      'stock_transaction',
      'mutual_fund_transaction',
      'bond_transaction',
      'bullion_transaction'
    )
  );

CREATE OR REPLACE FUNCTION public.fn_record_ledger_transaction_revision()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_entity_type text;
  v_entity_id uuid;
  v_user_id text;
  v_canonical_id uuid;
  v_event_type text;
  v_prev_amt numeric(15, 2);
  v_new_amt numeric(15, 2);
  v_delta numeric(15, 2);
  v_prev_snap jsonb;
  v_new_snap jsonb;
  v_old_json jsonb;
  v_new_json jsonb;
  v_next_rev integer;
  v_actor text;
BEGIN
  v_entity_type := CASE TG_TABLE_NAME
    WHEN 'expenses' THEN 'expense'
    WHEN 'income' THEN 'income'
    WHEN 'transfers' THEN 'transfer'
    WHEN 'stock_transactions' THEN 'stock_transaction'
    WHEN 'mutual_fund_transactions' THEN 'mutual_fund_transaction'
    WHEN 'bond_transactions' THEN 'bond_transaction'
    WHEN 'bullion_transactions' THEN 'bullion_transaction'
    ELSE 'canonical_transaction'
  END;

  v_actor := coalesce(nullif(public.fn_get_caller_role(), ''), 'system');

  IF TG_OP = 'INSERT' THEN
    v_new_json := to_jsonb(NEW);
    v_entity_id := (v_new_json->>'id')::uuid;
    v_user_id := v_new_json->>'user_id';
    v_canonical_id := CASE
      WHEN v_new_json ? 'canonical_transaction_id' AND NULLIF(v_new_json->>'canonical_transaction_id', '') IS NOT NULL
      THEN (v_new_json->>'canonical_transaction_id')::uuid
      ELSE NULL
    END;
    v_event_type := 'ORIGINAL_RECORDED';
    v_prev_amt := NULL;
    v_new_amt := coalesce(
      NULLIF(v_new_json->>'amount', '')::numeric,
      NULLIF(v_new_json->>'total_amount', '')::numeric,
      (coalesce(NULLIF(v_new_json->>'quantity', '')::numeric, 0) * coalesce(NULLIF(v_new_json->>'price', '')::numeric, 0)),
      0.00
    )::numeric(15, 2);
    v_delta := v_new_amt;
    v_prev_snap := NULL;
    v_new_snap := v_new_json;
  ELSIF TG_OP = 'UPDATE' THEN
    v_old_json := to_jsonb(OLD);
    v_new_json := to_jsonb(NEW);
    v_entity_id := (v_new_json->>'id')::uuid;
    v_user_id := v_new_json->>'user_id';
    v_canonical_id := CASE
      WHEN v_new_json ? 'canonical_transaction_id' AND NULLIF(v_new_json->>'canonical_transaction_id', '') IS NOT NULL
      THEN (v_new_json->>'canonical_transaction_id')::uuid
      ELSE NULL
    END;
    v_prev_amt := coalesce(
      NULLIF(v_old_json->>'amount', '')::numeric,
      NULLIF(v_old_json->>'total_amount', '')::numeric,
      (coalesce(NULLIF(v_old_json->>'quantity', '')::numeric, 0) * coalesce(NULLIF(v_old_json->>'price', '')::numeric, 0)),
      0.00
    )::numeric(15, 2);
    v_new_amt := coalesce(
      NULLIF(v_new_json->>'amount', '')::numeric,
      NULLIF(v_new_json->>'total_amount', '')::numeric,
      (coalesce(NULLIF(v_new_json->>'quantity', '')::numeric, 0) * coalesce(NULLIF(v_new_json->>'price', '')::numeric, 0)),
      0.00
    )::numeric(15, 2);
    IF v_prev_amt IS DISTINCT FROM v_new_amt THEN
      v_event_type := 'USER_ADJUSTMENT';
      v_delta := v_new_amt - v_prev_amt;
    ELSE
      v_event_type := 'RECLASSIFICATION';
      v_delta := 0.00;
    END IF;
    v_prev_snap := v_old_json;
    v_new_snap := v_new_json;
  ELSIF TG_OP = 'DELETE' THEN
    v_old_json := to_jsonb(OLD);
    v_entity_id := (v_old_json->>'id')::uuid;
    v_user_id := v_old_json->>'user_id';
    v_canonical_id := CASE
      WHEN v_old_json ? 'canonical_transaction_id' AND NULLIF(v_old_json->>'canonical_transaction_id', '') IS NOT NULL
      THEN (v_old_json->>'canonical_transaction_id')::uuid
      ELSE NULL
    END;
    v_event_type := 'DELETION_REVERSAL';
    v_prev_amt := coalesce(
      NULLIF(v_old_json->>'amount', '')::numeric,
      NULLIF(v_old_json->>'total_amount', '')::numeric,
      (coalesce(NULLIF(v_old_json->>'quantity', '')::numeric, 0) * coalesce(NULLIF(v_old_json->>'price', '')::numeric, 0)),
      0.00
    )::numeric(15, 2);
    v_new_amt := 0.00;
    v_delta := -v_prev_amt;
    v_prev_snap := v_old_json;
    v_new_snap := NULL;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('txrev:' || v_entity_type), hashtext(v_entity_id::text));

  SELECT coalesce(max(revision_number), 0) + 1
  INTO v_next_rev
  FROM public.transaction_revisions
  WHERE entity_type = v_entity_type AND entity_id = v_entity_id;

  INSERT INTO public.transaction_revisions (
    user_id,
    entity_type,
    entity_id,
    canonical_transaction_id,
    revision_number,
    event_type,
    previous_amount,
    new_amount,
    delta_amount,
    previous_snapshot,
    new_snapshot,
    actor_role
  ) VALUES (
    v_user_id,
    v_entity_type,
    v_entity_id,
    v_canonical_id,
    v_next_rev,
    v_event_type,
    v_prev_amt,
    v_new_amt,
    v_delta,
    v_prev_snap,
    v_new_snap,
    v_actor
  );

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_record_ledger_transaction_revision() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_record_ledger_transaction_revision() TO service_role;

DROP TRIGGER IF EXISTS trg_transfers_immutable_revisions ON public.transfers;
CREATE TRIGGER trg_transfers_immutable_revisions
  AFTER INSERT OR UPDATE OR DELETE ON public.transfers
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_record_ledger_transaction_revision();

DROP TRIGGER IF EXISTS trg_stock_transactions_immutable_revisions ON public.stock_transactions;
CREATE TRIGGER trg_stock_transactions_immutable_revisions
  AFTER INSERT OR UPDATE OR DELETE ON public.stock_transactions
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_record_ledger_transaction_revision();

DROP TRIGGER IF EXISTS trg_mf_transactions_immutable_revisions ON public.mutual_fund_transactions;
CREATE TRIGGER trg_mf_transactions_immutable_revisions
  AFTER INSERT OR UPDATE OR DELETE ON public.mutual_fund_transactions
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_record_ledger_transaction_revision();

DROP TRIGGER IF EXISTS trg_bond_transactions_immutable_revisions ON public.bond_transactions;
CREATE TRIGGER trg_bond_transactions_immutable_revisions
  AFTER INSERT OR UPDATE OR DELETE ON public.bond_transactions
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_record_ledger_transaction_revision();

DROP TRIGGER IF EXISTS trg_bullion_transactions_immutable_revisions ON public.bullion_transactions;
CREATE TRIGGER trg_bullion_transactions_immutable_revisions
  AFTER INSERT OR UPDATE OR DELETE ON public.bullion_transactions
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_record_ledger_transaction_revision();

-- ============================================================================
-- 4. RECONCILIATION ISSUE METADATA & APPEND-ONLY AUDIT EVENTS
-- ============================================================================
ALTER TABLE public.reconciliation_issues
  ADD COLUMN IF NOT EXISTS confidence_score numeric(4, 3) NULL
    CHECK (confidence_score IS NULL OR (confidence_score >= 0 AND confidence_score <= 1)),
  ADD COLUMN IF NOT EXISTS suggested_correction jsonb NULL,
  ADD COLUMN IF NOT EXISTS source_document text NULL;

CREATE TABLE IF NOT EXISTS public.reconciliation_issue_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL,
  issue_id uuid NOT NULL,
  event_type text NOT NULL
    CHECK (event_type IN ('DETECTED', 'REOPENED', 'APPROVED', 'RESOLVED', 'DISMISSED', 'NOTE_ADDED')),
  previous_status text NULL,
  new_status text NULL,
  actor_role text NOT NULL DEFAULT 'system',
  note text NULL,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_reconciliation_issue_events_user_issue
  ON public.reconciliation_issue_events (user_id, issue_id, created_at DESC);

ALTER TABLE public.reconciliation_issue_events ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.reconciliation_issue_events FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.reconciliation_issue_events TO authenticated;
GRANT ALL ON TABLE public.reconciliation_issue_events TO service_role;

DROP POLICY IF EXISTS "Users can view own reconciliation issue events" ON public.reconciliation_issue_events;
CREATE POLICY "Users can view own reconciliation issue events"
  ON public.reconciliation_issue_events
  FOR SELECT
  TO authenticated
  USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

DROP TRIGGER IF EXISTS trg_immutable_reconciliation_issue_events ON public.reconciliation_issue_events;
CREATE TRIGGER trg_immutable_reconciliation_issue_events
  BEFORE UPDATE OR DELETE ON public.reconciliation_issue_events
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_block_append_only_audit_mutation();

-- ============================================================================
-- 5. EXTEND GDPR FULL ACCOUNT ERASURE FOR LEDGER, SECURITY & RECON AUDIT TABLES
-- ============================================================================
CREATE OR REPLACE FUNCTION public.fn_purge_user_revisions_for_account_deletion(p_user_id text)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_role text := public.fn_get_caller_role();
  v_deleted integer := 0;
  v_extra integer := 0;
BEGIN
  IF p_user_id IS NULL OR trim(p_user_id) = '' OR p_user_id = 'default_user' THEN
    RAISE EXCEPTION 'Invalid p_user_id for account revision erasure.' USING ERRCODE = '22023';
  END IF;
  IF v_caller_role <> 'service_role' THEN
    RAISE EXCEPTION 'fn_purge_user_revisions_for_account_deletion requires service_role' USING ERRCODE = '42501';
  END IF;

  PERFORM set_config('arthax.allow_account_delete_revisions', 'on', true);

  IF to_regclass('public.transaction_revisions') IS NOT NULL THEN
    DELETE FROM public.transaction_revisions WHERE user_id = p_user_id;
    GET DIAGNOSTICS v_deleted = ROW_COUNT;
  END IF;

  IF to_regclass('public.reconciliation_issue_events') IS NOT NULL THEN
    DELETE FROM public.reconciliation_issue_events WHERE user_id = p_user_id;
    GET DIAGNOSTICS v_extra = ROW_COUNT;
    v_deleted := v_deleted + v_extra;
  END IF;

  IF to_regclass('public.ledger_postings') IS NOT NULL THEN
    DELETE FROM public.ledger_postings WHERE user_id = p_user_id;
    GET DIAGNOSTICS v_extra = ROW_COUNT;
    v_deleted := v_deleted + v_extra;
  END IF;

  IF to_regclass('public.ledger_journals') IS NOT NULL THEN
    DELETE FROM public.ledger_journals WHERE user_id = p_user_id;
    GET DIAGNOSTICS v_extra = ROW_COUNT;
    v_deleted := v_deleted + v_extra;
  END IF;

  IF to_regclass('public.ledger_accounts') IS NOT NULL THEN
    DELETE FROM public.ledger_accounts WHERE user_id = p_user_id;
  END IF;

  IF to_regclass('public.security_events') IS NOT NULL THEN
    DELETE FROM public.security_events WHERE user_id = p_user_id;
    GET DIAGNOSTICS v_extra = ROW_COUNT;
    v_deleted := v_deleted + v_extra;
  END IF;

  PERFORM set_config('arthax.allow_account_delete_revisions', 'off', true);

  IF to_regclass('public.workspace_wipe_operations') IS NOT NULL THEN
    DELETE FROM public.workspace_wipe_operations WHERE user_id = p_user_id;
  END IF;

  RETURN v_deleted;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_purge_user_revisions_for_account_deletion(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_purge_user_revisions_for_account_deletion(text) TO service_role;

COMMIT;
