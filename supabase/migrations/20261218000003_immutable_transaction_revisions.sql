-- Migration: 20261218000003_immutable_transaction_revisions.sql
-- Purpose: Introduce additive append-only immutable ledger revision events (`transaction_revisions`)
-- and protect original imported `canonical_transactions` source fields from silent mutation.

CREATE TABLE IF NOT EXISTS public.transaction_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL,
  entity_type text NOT NULL CHECK (entity_type IN ('expense', 'income', 'canonical_transaction')),
  entity_id uuid NOT NULL,
  canonical_transaction_id uuid NULL,
  revision_number integer NOT NULL CHECK (revision_number >= 1),
  event_type text NOT NULL CHECK (
    event_type IN (
      'ORIGINAL_RECORDED',
      'USER_ADJUSTMENT',
      'RECLASSIFICATION',
      'REVERSAL',
      'DELETION_REVERSAL'
    )
  ),
  previous_amount numeric(15, 2) NULL,
  new_amount numeric(15, 2) NULL,
  delta_amount numeric(15, 2) NULL,
  previous_snapshot jsonb NULL,
  new_snapshot jsonb NULL,
  actor_role text NOT NULL DEFAULT 'system',
  created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
  CONSTRAINT uq_transaction_revisions_entity_seq UNIQUE (entity_type, entity_id, revision_number)
);

CREATE INDEX IF NOT EXISTS idx_transaction_revisions_user_entity
  ON public.transaction_revisions (user_id, entity_type, entity_id, revision_number DESC);

CREATE INDEX IF NOT EXISTS idx_transaction_revisions_user_created
  ON public.transaction_revisions (user_id, created_at DESC);

ALTER TABLE public.transaction_revisions ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.transaction_revisions FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.transaction_revisions TO authenticated;
GRANT ALL ON TABLE public.transaction_revisions TO service_role;

DROP POLICY IF EXISTS "Users can view own transaction revisions" ON public.transaction_revisions;
CREATE POLICY "Users can view own transaction revisions"
  ON public.transaction_revisions
  FOR SELECT
  TO authenticated
  USING ((select auth.uid())::text = user_id);

-- Enforce strict append-only immutability on revision history itself
CREATE OR REPLACE FUNCTION public.fn_block_transaction_revision_mutation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'transaction_revisions is strictly append-only and cannot be modified or deleted'
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

REVOKE ALL ON FUNCTION public.fn_block_transaction_revision_mutation() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_block_transaction_revision_mutation() TO service_role;

DROP TRIGGER IF EXISTS trg_immutable_transaction_revisions ON public.transaction_revisions;
CREATE TRIGGER trg_immutable_transaction_revisions
  BEFORE UPDATE OR DELETE ON public.transaction_revisions
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_block_transaction_revision_mutation();

-- Trigger capturing ORIGINAL_RECORDED, USER_ADJUSTMENT, RECLASSIFICATION, and DELETION_REVERSAL events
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
  v_next_rev integer;
  v_actor text;
BEGIN
  v_entity_type := CASE TG_TABLE_NAME
    WHEN 'expenses' THEN 'expense'
    WHEN 'income' THEN 'income'
    ELSE 'canonical_transaction'
  END;

  v_actor := coalesce(nullif(public.fn_get_caller_role(), ''), 'system');

  IF TG_OP = 'INSERT' THEN
    v_entity_id := NEW.id;
    v_user_id := NEW.user_id::text;
    v_canonical_id := NEW.canonical_transaction_id;
    v_event_type := 'ORIGINAL_RECORDED';
    v_prev_amt := NULL;
    v_new_amt := NEW.amount;
    v_delta := NEW.amount;
    v_prev_snap := NULL;
    v_new_snap := to_jsonb(NEW);
  ELSIF TG_OP = 'UPDATE' THEN
    v_entity_id := NEW.id;
    v_user_id := NEW.user_id::text;
    v_canonical_id := NEW.canonical_transaction_id;
    IF OLD.amount IS DISTINCT FROM NEW.amount THEN
      v_event_type := 'USER_ADJUSTMENT';
      v_delta := NEW.amount - OLD.amount;
    ELSE
      v_event_type := 'RECLASSIFICATION';
      v_delta := 0.00;
    END IF;
    v_prev_amt := OLD.amount;
    v_new_amt := NEW.amount;
    v_prev_snap := to_jsonb(OLD);
    v_new_snap := to_jsonb(NEW);
  ELSIF TG_OP = 'DELETE' THEN
    v_entity_id := OLD.id;
    v_user_id := OLD.user_id::text;
    v_canonical_id := OLD.canonical_transaction_id;
    v_event_type := 'DELETION_REVERSAL';
    v_prev_amt := OLD.amount;
    v_new_amt := 0.00;
    v_delta := -OLD.amount;
    v_prev_snap := to_jsonb(OLD);
    v_new_snap := NULL;
  END IF;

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

DROP TRIGGER IF EXISTS trg_expenses_immutable_revisions ON public.expenses;
CREATE TRIGGER trg_expenses_immutable_revisions
  AFTER INSERT OR UPDATE OR DELETE ON public.expenses
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_record_ledger_transaction_revision();

DROP TRIGGER IF EXISTS trg_income_immutable_revisions ON public.income;
CREATE TRIGGER trg_income_immutable_revisions
  AFTER INSERT OR UPDATE OR DELETE ON public.income
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_record_ledger_transaction_revision();

-- Protect immutable source facts on canonical_transactions while permitting category/transfer/override enrichment
CREATE OR REPLACE FUNCTION public.fn_guard_canonical_source_immutability()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF coalesce(current_setting('arthax.allow_source_repair', true), '') = '1' THEN
    RETURN NEW;
  END IF;

  IF NEW.user_id IS DISTINCT FROM OLD.user_id
     OR NEW.statement_id IS DISTINCT FROM OLD.statement_id
     OR NEW.transaction_date IS DISTINCT FROM OLD.transaction_date
     OR NEW.amount IS DISTINCT FROM OLD.amount
     OR NEW.direction IS DISTINCT FROM OLD.direction
     OR NEW.original_narration IS DISTINCT FROM OLD.original_narration
     OR NEW.dedup_hash IS DISTINCT FROM OLD.dedup_hash THEN
    RAISE EXCEPTION 'canonical_transactions immutable source fields (amount, direction, date, narration, statement_id, dedup_hash) cannot be overwritten'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_guard_canonical_source_immutability() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_guard_canonical_source_immutability() TO service_role;

DROP TRIGGER IF EXISTS trg_guard_canonical_source_immutability ON public.canonical_transactions;
CREATE TRIGGER trg_guard_canonical_source_immutability
  BEFORE UPDATE ON public.canonical_transactions
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_guard_canonical_source_immutability();
