-- Migration: 20261222000001_audit_remediation_integrity_and_erasure.sql
-- Purpose:
-- 1. Preserve immutable transaction_revisions during workspace wipes while enabling
--    service_role-only GDPR account deletion erasure via fn_purge_user_revisions_for_account_deletion().
-- 2. Expand stock_transactions & mutual_fund_transactions CHECK constraints for full Indian corporate actions.
-- 3. Add missing foreign keys and lookup indexes on refund_income_id, linked_goal_id, linked_loan_account_id,
--    and transaction_revisions.canonical_transaction_id.

BEGIN;

-- 1. Permit revision deletion strictly under service_role transaction-local GUC set by fn_purge_user_revisions_for_account_deletion
CREATE OR REPLACE FUNCTION public.fn_block_transaction_revision_mutation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE'
     AND current_setting('arthax.allow_account_delete_revisions', true) = 'on'
     AND public.fn_get_caller_role() = 'service_role' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'transaction_revisions is strictly append-only and cannot be modified or deleted'
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

REVOKE ALL ON FUNCTION public.fn_block_transaction_revision_mutation() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_block_transaction_revision_mutation() TO service_role;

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

  RETURN v_deleted;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_purge_user_revisions_for_account_deletion(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_purge_user_revisions_for_account_deletion(text) TO service_role;

-- 2. Expand corporate action transaction CHECK constraints cleanly
DO $$
BEGIN
  IF to_regclass('public.stock_transactions') IS NOT NULL THEN
    ALTER TABLE public.stock_transactions DROP CONSTRAINT IF EXISTS chk_stock_tx_type;
    ALTER TABLE public.stock_transactions
      ADD CONSTRAINT chk_stock_tx_type CHECK (
        type IN ('BUY', 'SELL', 'DIVIDEND', 'BONUS', 'SPLIT', 'RIGHTS', 'ALLOTMENT', 'MERGER_IN', 'MERGER_OUT', 'DEMERGER', 'BUYBACK', 'DRIP', 'DIVIDEND_REINVEST')
      );
  END IF;

  IF to_regclass('public.mutual_fund_transactions') IS NOT NULL THEN
    ALTER TABLE public.mutual_fund_transactions DROP CONSTRAINT IF EXISTS chk_mf_tx_type;
    ALTER TABLE public.mutual_fund_transactions
      ADD CONSTRAINT chk_mf_tx_type CHECK (
        type IN ('SIP', 'BUY', 'SELL', 'SWITCH_IN', 'SWITCH_OUT', 'DIVIDEND', 'BONUS', 'SPLIT', 'ALLOTMENT', 'MERGER_IN', 'MERGER_OUT', 'DEMERGER', 'DRIP', 'DIVIDEND_REINVEST')
      );
  END IF;
END $$;

-- 4. Missing Foreign Keys (ON DELETE SET NULL after nullifying orphaned refs) & Lookup Indexes
DO $$
BEGIN
  IF to_regclass('public.transaction_revisions') IS NOT NULL THEN
    EXECUTE 'CREATE INDEX IF NOT EXISTS idx_transaction_revisions_canonical_id ON public.transaction_revisions (canonical_transaction_id) WHERE canonical_transaction_id IS NOT NULL';
  END IF;

  IF to_regclass('public.expenses') IS NOT NULL AND to_regclass('public.income') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'expenses' AND column_name = 'refund_income_id') THEN
    UPDATE public.expenses e
    SET refund_income_id = NULL
    WHERE refund_income_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM public.income i WHERE i.id = e.refund_income_id);

    ALTER TABLE public.expenses DROP CONSTRAINT IF EXISTS fk_expenses_refund_income_id;
    ALTER TABLE public.expenses
      ADD CONSTRAINT fk_expenses_refund_income_id
      FOREIGN KEY (refund_income_id) REFERENCES public.income(id) ON DELETE SET NULL;

    CREATE INDEX IF NOT EXISTS idx_expenses_refund_income_id
      ON public.expenses (refund_income_id) WHERE refund_income_id IS NOT NULL;
  END IF;

  IF to_regclass('public.financial_life_events') IS NOT NULL THEN
    IF to_regclass('public.family_goals') IS NOT NULL THEN
      UPDATE public.financial_life_events fle
      SET linked_goal_id = NULL
      WHERE linked_goal_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM public.family_goals g WHERE g.id = fle.linked_goal_id);

      ALTER TABLE public.financial_life_events DROP CONSTRAINT IF EXISTS fk_financial_life_events_goal;
      ALTER TABLE public.financial_life_events
        ADD CONSTRAINT fk_financial_life_events_goal
        FOREIGN KEY (linked_goal_id) REFERENCES public.family_goals(id) ON DELETE SET NULL;
      CREATE INDEX IF NOT EXISTS idx_financial_life_events_goal_id
        ON public.financial_life_events (linked_goal_id) WHERE linked_goal_id IS NOT NULL;
    END IF;

    IF to_regclass('public.accounts') IS NOT NULL THEN
      UPDATE public.financial_life_events fle
      SET linked_loan_account_id = NULL
      WHERE linked_loan_account_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM public.accounts a WHERE a.id = fle.linked_loan_account_id);

      ALTER TABLE public.financial_life_events DROP CONSTRAINT IF EXISTS fk_financial_life_events_loan_account;
      ALTER TABLE public.financial_life_events
        ADD CONSTRAINT fk_financial_life_events_loan_account
        FOREIGN KEY (linked_loan_account_id) REFERENCES public.accounts(id) ON DELETE SET NULL;
      CREATE INDEX IF NOT EXISTS idx_financial_life_events_loan_id
        ON public.financial_life_events (linked_loan_account_id) WHERE linked_loan_account_id IS NOT NULL;
    END IF;
  END IF;
END $$;

COMMIT;
