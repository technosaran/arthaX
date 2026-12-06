-- ============================================================================
-- Migration: 20261206000000_fix_handle_new_user_trigger.sql
-- Description:
--   Fixes public.handle_new_user() broken by 20261202000000_audit_remediation_rls_rpcs_and_schema.sql,
--   which referenced non-existent columns (currency, tax_regime) on public.user_settings
--   and omitted the NOT NULL column `name`, causing all new Supabase user signups
--   to fail with HTTP 500 ("Database error saving new user").
--   Also restores the expected default Cash in Hand account type ('Liquid Cash').
-- ============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_display_name text;
BEGIN
  v_display_name := COALESCE(
    NULLIF(TRIM(NEW.raw_user_meta_data->>'full_name'), ''),
    NULLIF(TRIM(NEW.raw_user_meta_data->>'name'), ''),
    NULLIF(split_part(COALESCE(NEW.email, ''), '@', 1), ''),
    'User'
  );

  INSERT INTO public.user_settings (id, name, theme)
  VALUES (NEW.id::text, v_display_name, 'dark')
  ON CONFLICT (id) DO NOTHING;

  IF NOT EXISTS (
    SELECT 1
    FROM public.accounts
    WHERE user_id = NEW.id::text
      AND lower(name) = 'cash in hand'
  ) THEN
    INSERT INTO public.accounts (user_id, name, type, balance, currency, classification, last_four)
    VALUES (NEW.id::text, 'Cash in Hand', 'Liquid Cash', 0.00, 'INR', 'asset', 'CASH');
  END IF;

  RETURN NEW;
END;
$fn$;

REVOKE ALL ON FUNCTION public.handle_new_user() FROM PUBLIC, anon;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();

COMMIT;
