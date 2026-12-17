-- ============================================================================
-- Migration: 20261217000003_cron_execution_locks_rls_policy.sql
-- Description:
--   Add an explicit service_role-only RLS policy on public.cron_execution_locks
--   so every public table with RLS enabled has a strict non-permissive policy
--   (satisfying backupVerify.sql and Supabase linter checks) while keeping zero
--   anon/authenticated access.
-- ============================================================================

BEGIN;

DO $$
BEGIN
  IF to_regclass('public.cron_execution_locks') IS NOT NULL THEN
    ALTER TABLE public.cron_execution_locks ENABLE ROW LEVEL SECURITY;

    DROP POLICY IF EXISTS "Service role manages cron execution locks" ON public.cron_execution_locks;
    CREATE POLICY "Service role manages cron execution locks" ON public.cron_execution_locks
      FOR ALL TO service_role
      USING ((select auth.role()) = 'service_role')
      WITH CHECK ((select auth.role()) = 'service_role');
  END IF;
END $$;

COMMIT;
