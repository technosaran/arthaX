BEGIN;

ALTER FUNCTION public.auto_confirm_user()
  SET search_path = public, pg_temp;
ALTER FUNCTION public.handle_new_user()
  SET search_path = public, pg_temp;

REVOKE ALL ON FUNCTION public.auto_confirm_user() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.handle_new_user() FROM PUBLIC, anon;

COMMIT;
