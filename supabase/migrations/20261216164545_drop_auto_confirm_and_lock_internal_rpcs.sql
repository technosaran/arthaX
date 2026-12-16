-- ============================================================================
-- Migration: 20261216164545_drop_auto_confirm_and_lock_internal_rpcs.sql
-- Description:
--   1. Drop on_auth_user_before_insert trigger and public.auto_confirm_user()
--      so Supabase Auth requires real email verification before confirming accounts.
--   2. Revoke EXECUTE for PUBLIC, anon, and authenticated on internal-only /
--      trigger-only SECURITY DEFINER functions (leaving service_role intact).
-- ============================================================================

BEGIN;

DROP TRIGGER IF EXISTS on_auth_user_before_insert ON auth.users;
DROP FUNCTION IF EXISTS public.auto_confirm_user();

REVOKE ALL ON FUNCTION public.fn_claim_idempotency_key(text, text, text, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_claim_idempotency_key(text, text, text, text, integer) TO service_role;

REVOKE ALL ON FUNCTION public.fn_complete_idempotency_key(text, text, integer, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_complete_idempotency_key(text, text, integer, jsonb) TO service_role;

REVOKE ALL ON FUNCTION public.fn_release_api_idempotency(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_release_api_idempotency(text, text) TO service_role;

REVOKE ALL ON FUNCTION public.fn_consume_oauth_nonce(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_consume_oauth_nonce(text, text) TO service_role;

REVOKE ALL ON FUNCTION public.fn_guard_mf_provenance() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_guard_mf_provenance() TO service_role;

REVOKE ALL ON FUNCTION public.fn_sync_canonical_transaction_to_ledger(text, uuid, uuid, text, numeric, date, text, text, text, boolean, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_sync_canonical_transaction_to_ledger(text, uuid, uuid, text, numeric, date, text, text, text, boolean, uuid) TO service_role;

COMMIT;
