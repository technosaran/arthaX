-- ============================================================================
-- Migration: 20261130000001_calculation_audit_logs.sql
-- Description: Append-only persistent PostgreSQL audit log table for AFCE
--              calculation executions across serverless cold starts.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS public.calculation_audit_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  calculation_id text NOT NULL UNIQUE,
  user_id text NOT NULL,
  calculation_type text NOT NULL,
  version text NOT NULL,
  status text NOT NULL CHECK (status IN ('SUCCESS', 'FAILED')),
  error text NULL,
  execution_time_ms numeric(12, 3) NOT NULL DEFAULT 0,
  result_summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_calc_audit_user_created
  ON public.calculation_audit_logs(user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_calc_audit_type_status
  ON public.calculation_audit_logs(calculation_type, status, created_at DESC);

ALTER TABLE public.calculation_audit_logs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own calculation audit logs" ON public.calculation_audit_logs;
CREATE POLICY "Users can view own calculation audit logs"
  ON public.calculation_audit_logs
  FOR SELECT TO authenticated
  USING (auth.uid()::text = user_id);

-- Append-only enforcement: disallow direct updates or deletes by regular users
REVOKE UPDATE, DELETE ON public.calculation_audit_logs FROM authenticated, anon;

COMMIT;
