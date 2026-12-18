-- Migration: 20261218000004_harden_revision_locking_and_canonical_guard.sql
-- Purpose: Serialize transaction revision sequence allocation using a transaction-scoped
-- 64-bit PostgreSQL advisory lock (`pg_advisory_xact_lock`) to eliminate concurrent
-- MAX(revision_number) + 1 collisions under concurrent READ COMMITTED transactions.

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

  -- Serialize concurrent revision-number allocation for the same entity until COMMIT/ROLLBACK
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
