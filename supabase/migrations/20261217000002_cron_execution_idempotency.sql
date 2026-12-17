-- ============================================================================
-- Migration: 20261217000002_cron_execution_idempotency.sql
-- Description:
--   1. Add public.cron_execution_locks table for durable per-slot cron
--      idempotency, overlap prevention, lease expiration recovery, and audit.
--   2. Restrict table strictly to service_role (RLS enabled, zero anon/auth access).
--   3. Add SECURITY DEFINER RPCs:
--      - fn_claim_cron_execution
--      - fn_finish_cron_execution
--      - fn_prune_cron_execution_locks
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. CRON EXECUTION LOCKS & SLOT HISTORY TABLE
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.cron_execution_locks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_name text NOT NULL,
  schedule_slot text NOT NULL,
  dedup_key text NOT NULL UNIQUE,
  run_id text NOT NULL,
  status text NOT NULL DEFAULT 'RUNNING' CHECK (status IN ('RUNNING', 'COMPLETED', 'FAILED', 'SKIPPED')),
  lease_expires_at timestamptz NOT NULL,
  started_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
  completed_at timestamptz,
  attempt_count integer NOT NULL DEFAULT 1 CHECK (attempt_count >= 1),
  summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
  updated_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_cron_exec_locks_job_status
  ON public.cron_execution_locks(job_name, status, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_cron_exec_locks_running_lease
  ON public.cron_execution_locks(lease_expires_at)
  WHERE status = 'RUNNING';

ALTER TABLE public.cron_execution_locks ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.cron_execution_locks FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.cron_execution_locks TO service_role;

-- ----------------------------------------------------------------------------
-- 2. CLAIM CRON EXECUTION SLOT (OVERLAP + SLOT DEDUP + STALE LEASE RECOVERY)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_claim_cron_execution(
  p_job_name text,
  p_schedule_slot text,
  p_dedup_key text,
  p_run_id text,
  p_lease_seconds integer DEFAULT 300,
  p_allow_overlap boolean DEFAULT false,
  p_force boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_role text := public.fn_get_caller_role();
  v_job_name text := NULLIF(trim(coalesce(p_job_name, '')), '');
  v_slot text := NULLIF(trim(coalesce(p_schedule_slot, '')), '');
  v_dedup_key text := NULLIF(trim(coalesce(p_dedup_key, '')), '');
  v_run_id text := NULLIF(trim(coalesce(p_run_id, '')), '');
  v_now timestamptz := timezone('utc'::text, now());
  v_lease_secs integer := GREATEST(10, LEAST(900, coalesce(p_lease_seconds, 300)));
  v_lease_until timestamptz := v_now + make_interval(secs => v_lease_secs);
  v_active record;
  v_existing record;
BEGIN
  IF v_caller_role <> 'service_role' THEN
    RAISE EXCEPTION 'Unauthorized: fn_claim_cron_execution requires service_role.'
      USING ERRCODE = '42501';
  END IF;

  IF v_job_name IS NULL OR v_slot IS NULL OR v_dedup_key IS NULL OR v_run_id IS NULL THEN
    RAISE EXCEPTION 'Invalid arguments: p_job_name, p_schedule_slot, p_dedup_key, and p_run_id are required.'
      USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('cron_exec:' || v_job_name, 0));

  -- Automatically recover stale crashed RUNNING leases for this job
  UPDATE public.cron_execution_locks
  SET status = 'FAILED',
      completed_at = v_now,
      error_message = coalesce(error_message, 'Execution lease expired before completion (recovered)'),
      updated_at = v_now
  WHERE job_name = v_job_name
    AND status = 'RUNNING'
    AND lease_expires_at <= v_now;

  -- Prevent overlapping execution across different schedule slots for the same job
  IF NOT coalesce(p_allow_overlap, false) THEN
    SELECT run_id, schedule_slot, lease_expires_at
    INTO v_active
    FROM public.cron_execution_locks
    WHERE job_name = v_job_name
      AND dedup_key <> v_dedup_key
      AND status = 'RUNNING'
      AND lease_expires_at > v_now
    ORDER BY started_at DESC
    LIMIT 1;

    IF FOUND THEN
      RETURN jsonb_build_object(
        'action', 'SKIPPED_OVERLAP',
        'claimed', false,
        'reason', 'Overlapping cron execution is already active',
        'active_run_id', v_active.run_id,
        'active_slot', v_active.schedule_slot,
        'lease_expires_at', v_active.lease_expires_at
      );
    END IF;
  END IF;

  -- Check existing slot record by dedup_key
  SELECT *
  INTO v_existing
  FROM public.cron_execution_locks
  WHERE dedup_key = v_dedup_key
  FOR UPDATE;

  IF FOUND THEN
    IF v_existing.status = 'RUNNING' AND v_existing.lease_expires_at > v_now THEN
      RETURN jsonb_build_object(
        'action', 'IN_FLIGHT',
        'claimed', false,
        'reason', 'Cron execution already active in current slot',
        'run_id', v_existing.run_id,
        'lease_expires_at', v_existing.lease_expires_at
      );
    END IF;

    IF v_existing.status = 'COMPLETED' AND NOT coalesce(p_force, false) THEN
      RETURN jsonb_build_object(
        'action', 'ALREADY_COMPLETED',
        'claimed', false,
        'reason', 'Cron execution already completed in current slot',
        'run_id', v_existing.run_id,
        'completed_at', v_existing.completed_at,
        'summary', v_existing.summary
      );
    END IF;

    UPDATE public.cron_execution_locks
    SET schedule_slot = v_slot,
        run_id = v_run_id,
        status = 'RUNNING',
        lease_expires_at = v_lease_until,
        started_at = v_now,
        completed_at = NULL,
        error_message = NULL,
        attempt_count = v_existing.attempt_count + 1,
        updated_at = v_now
    WHERE id = v_existing.id;

    RETURN jsonb_build_object(
      'action', 'RECLAIMED',
      'claimed', true,
      'run_id', v_run_id,
      'attempt_count', v_existing.attempt_count + 1
    );
  END IF;

  INSERT INTO public.cron_execution_locks (
    job_name,
    schedule_slot,
    dedup_key,
    run_id,
    status,
    lease_expires_at,
    started_at,
    created_at,
    updated_at
  )
  VALUES (
    v_job_name,
    v_slot,
    v_dedup_key,
    v_run_id,
    'RUNNING',
    v_lease_until,
    v_now,
    v_now,
    v_now
  );

  RETURN jsonb_build_object(
    'action', 'CLAIMED',
    'claimed', true,
    'run_id', v_run_id,
    'attempt_count', 1
  );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_claim_cron_execution(text, text, text, text, integer, boolean, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_claim_cron_execution(text, text, text, text, integer, boolean, boolean) TO service_role;

-- ----------------------------------------------------------------------------
-- 3. COMPLETE / FAIL / SKIP CRON EXECUTION SLOT (RUN_ID FENCING)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_finish_cron_execution(
  p_dedup_key text,
  p_run_id text,
  p_status text,
  p_summary jsonb DEFAULT '{}'::jsonb,
  p_error_message text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_role text := public.fn_get_caller_role();
  v_dedup_key text := NULLIF(trim(coalesce(p_dedup_key, '')), '');
  v_run_id text := NULLIF(trim(coalesce(p_run_id, '')), '');
  v_norm_status text := upper(trim(coalesce(p_status, '')));
  v_now timestamptz := timezone('utc'::text, now());
  v_updated integer := 0;
BEGIN
  IF v_caller_role <> 'service_role' THEN
    RAISE EXCEPTION 'Unauthorized: fn_finish_cron_execution requires service_role.'
      USING ERRCODE = '42501';
  END IF;

  IF v_dedup_key IS NULL OR v_run_id IS NULL THEN
    RAISE EXCEPTION 'Invalid arguments: p_dedup_key and p_run_id are required.'
      USING ERRCODE = '22023';
  END IF;

  IF v_norm_status NOT IN ('COMPLETED', 'FAILED', 'SKIPPED') THEN
    RAISE EXCEPTION 'Invalid cron execution status: %. Expected COMPLETED, FAILED, or SKIPPED.', p_status
      USING ERRCODE = '22023';
  END IF;

  UPDATE public.cron_execution_locks
  SET status = v_norm_status,
      completed_at = v_now,
      summary = coalesce(p_summary, '{}'::jsonb),
      error_message = CASE
        WHEN p_error_message IS NULL THEN NULL
        ELSE left(p_error_message, 1000)
      END,
      updated_at = v_now
  WHERE dedup_key = v_dedup_key
    AND run_id = v_run_id;

  GET DIAGNOSTICS v_updated = ROW_COUNT;

  RETURN jsonb_build_object(
    'updated', v_updated > 0,
    'status', v_norm_status
  );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_finish_cron_execution(text, text, text, jsonb, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_finish_cron_execution(text, text, text, jsonb, text) TO service_role;

-- ----------------------------------------------------------------------------
-- 4. BOUNDED RETENTION PRUNING FOR OLD CRON EXECUTION RECORDS
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_prune_cron_execution_locks(
  p_retention_days integer DEFAULT 30,
  p_batch_limit integer DEFAULT 1000
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_role text := public.fn_get_caller_role();
  v_now timestamptz := timezone('utc'::text, now());
  v_days integer := GREATEST(1, LEAST(365, coalesce(p_retention_days, 30)));
  v_lim integer := GREATEST(50, LEAST(5000, coalesce(p_batch_limit, 1000)));
  v_deleted integer := 0;
BEGIN
  IF v_caller_role <> 'service_role' THEN
    RAISE EXCEPTION 'Unauthorized: fn_prune_cron_execution_locks requires service_role.'
      USING ERRCODE = '42501';
  END IF;

  WITH doomed AS (
    SELECT id
    FROM public.cron_execution_locks
    WHERE status IN ('COMPLETED', 'FAILED', 'SKIPPED')
      AND updated_at < (v_now - make_interval(days => v_days))
    LIMIT v_lim
  )
  DELETE FROM public.cron_execution_locks c
  USING doomed d
  WHERE c.id = d.id;

  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_prune_cron_execution_locks(integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_prune_cron_execution_locks(integer, integer) TO service_role;

COMMIT;
