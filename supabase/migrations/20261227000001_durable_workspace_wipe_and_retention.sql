-- Migration: 20261227000001_durable_workspace_wipe_and_retention.sql
-- Purpose:
-- 1. Persist durable, stage-tracked workspace wipe operations (`workspace_wipe_operations`)
--    for safe retries, reconciliation of partial wipes, and auditable completion reports.
-- 2. Preserve `workspace_wipe_operations` and `transaction_revisions` across workspace wipes,
--    while purging them on full GDPR account deletion via `fn_purge_user_revisions_for_account_deletion`.

BEGIN;

CREATE TABLE IF NOT EXISTS public.workspace_wipe_operations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL,
  idempotency_key text NOT NULL,
  status text NOT NULL CHECK (status IN ('IN_PROGRESS', 'RECONCILING', 'COMPLETED', 'FAILED')),
  stages jsonb NOT NULL DEFAULT '{}'::jsonb,
  verification_report jsonb NOT NULL DEFAULT '{}'::jsonb,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
  updated_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
  completed_at timestamptz,
  CONSTRAINT uq_workspace_wipe_ops_user_idem UNIQUE (user_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_workspace_wipe_ops_user_created
  ON public.workspace_wipe_operations (user_id, created_at DESC);

ALTER TABLE public.workspace_wipe_operations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own workspace wipe operations" ON public.workspace_wipe_operations;
CREATE POLICY "Users can view own workspace wipe operations"
  ON public.workspace_wipe_operations
  FOR SELECT
  TO authenticated
  USING ((select auth.uid())::text = user_id);

REVOKE ALL ON TABLE public.workspace_wipe_operations FROM PUBLIC, anon;
GRANT SELECT ON TABLE public.workspace_wipe_operations TO authenticated;
GRANT ALL ON TABLE public.workspace_wipe_operations TO service_role;

CREATE OR REPLACE FUNCTION public.fn_purge_user_revisions_for_account_deletion(p_user_id text)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_role text := public.fn_get_caller_role();
  v_deleted integer := 0;
BEGIN
  IF p_user_id IS NULL OR trim(p_user_id) = '' OR p_user_id = 'default_user' THEN
    RAISE EXCEPTION 'Invalid p_user_id for account revision erasure.' USING ERRCODE = '22023';
  END IF;
  IF v_caller_role <> 'service_role' THEN
    RAISE EXCEPTION 'fn_purge_user_revisions_for_account_deletion requires service_role' USING ERRCODE = '42501';
  END IF;

  IF to_regclass('public.transaction_revisions') IS NOT NULL THEN
    PERFORM set_config('arthax.allow_account_delete_revisions', 'on', true);
    DELETE FROM public.transaction_revisions WHERE user_id = p_user_id;
    GET DIAGNOSTICS v_deleted = ROW_COUNT;
    PERFORM set_config('arthax.allow_account_delete_revisions', 'off', true);
  END IF;

  IF to_regclass('public.workspace_wipe_operations') IS NOT NULL THEN
    DELETE FROM public.workspace_wipe_operations WHERE user_id = p_user_id;
  END IF;

  RETURN v_deleted;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_purge_user_revisions_for_account_deletion(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_purge_user_revisions_for_account_deletion(text) TO service_role;

COMMIT;
