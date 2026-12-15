-- ============================================================================
-- Migration: 20261215000000_performance_rls_initplan_and_indexes.sql
-- Description:
--   1. Wrap auth.uid() in (select auth.uid()) across all remaining RLS policies
--      flagged by Supabase Performance Advisor (auth_rls_initplan) while
--      preserving exact TO authenticated / NOT NULL / account ownership checks.
--   2. Add composite hot-path indexes for statement_attachment_jobs,
--      canonical_transactions (user_overridden training examples), expenses,
--      income, automation_jobs, and budgets.
--   3. Drop duplicate and redundant single-column indexes safely replaced by
--      existing or new composite/unique indexes with the same leading column.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. RLS INITPLAN OPTIMIZATION ((select auth.uid()) FOR ALL 15 FLAGGED TABLES)
-- ----------------------------------------------------------------------------

-- 1a. recurring_rules (preserve cross-tenant account ownership checks)
DO $$
BEGIN
  IF to_regclass('public.recurring_rules') IS NOT NULL THEN
    DROP POLICY IF EXISTS "Users can view own recurring rules" ON public.recurring_rules;
    DROP POLICY IF EXISTS "Users can insert own recurring rules" ON public.recurring_rules;
    DROP POLICY IF EXISTS "Users can update own recurring rules" ON public.recurring_rules;
    DROP POLICY IF EXISTS "Users can delete own recurring rules" ON public.recurring_rules;

    CREATE POLICY "Users can view own recurring rules" ON public.recurring_rules
      FOR SELECT TO authenticated
      USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);

    CREATE POLICY "Users can insert own recurring rules" ON public.recurring_rules
      FOR INSERT TO authenticated
      WITH CHECK (
        (select auth.uid()) IS NOT NULL
        AND (select auth.uid())::text = user_id
        AND (
          from_account_id IS NULL
          OR EXISTS (
            SELECT 1 FROM public.accounts a
            WHERE a.id = recurring_rules.from_account_id
              AND a.user_id = (select auth.uid())::text
          )
        )
        AND (
          to_account_id IS NULL
          OR EXISTS (
            SELECT 1 FROM public.accounts a
            WHERE a.id = recurring_rules.to_account_id
              AND a.user_id = (select auth.uid())::text
          )
        )
      );

    CREATE POLICY "Users can update own recurring rules" ON public.recurring_rules
      FOR UPDATE TO authenticated
      USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id)
      WITH CHECK (
        (select auth.uid()) IS NOT NULL
        AND (select auth.uid())::text = user_id
        AND (
          from_account_id IS NULL
          OR EXISTS (
            SELECT 1 FROM public.accounts a
            WHERE a.id = recurring_rules.from_account_id
              AND a.user_id = (select auth.uid())::text
          )
        )
        AND (
          to_account_id IS NULL
          OR EXISTS (
            SELECT 1 FROM public.accounts a
            WHERE a.id = recurring_rules.to_account_id
              AND a.user_id = (select auth.uid())::text
          )
        )
      );

    CREATE POLICY "Users can delete own recurring rules" ON public.recurring_rules
      FOR DELETE TO authenticated
      USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id);
  END IF;
END $$;

-- 1b. bank_statements (INSERT/UPDATE; SELECT already uses (select auth.uid()))
DO $$
BEGIN
  IF to_regclass('public.bank_statements') IS NOT NULL THEN
    DROP POLICY IF EXISTS "Users can insert own bank statements" ON public.bank_statements;
    CREATE POLICY "Users can insert own bank statements" ON public.bank_statements
      FOR INSERT TO authenticated
      WITH CHECK (
        (select auth.uid()) IS NOT NULL
        AND (select auth.uid())::text = user_id
        AND (
          account_id IS NULL
          OR EXISTS (
            SELECT 1 FROM public.accounts a
            WHERE a.id = bank_statements.account_id
              AND a.user_id = (select auth.uid())::text
          )
        )
      );

    DROP POLICY IF EXISTS "Users can update own bank statements" ON public.bank_statements;
    CREATE POLICY "Users can update own bank statements" ON public.bank_statements
      FOR UPDATE TO authenticated
      USING ((select auth.uid()) IS NOT NULL AND (select auth.uid())::text = user_id)
      WITH CHECK (
        (select auth.uid()) IS NOT NULL
        AND (select auth.uid())::text = user_id
        AND (
          account_id IS NULL
          OR EXISTS (
            SELECT 1 FROM public.accounts a
            WHERE a.id = bank_statements.account_id
              AND a.user_id = (select auth.uid())::text
          )
        )
      );
  END IF;
END $$;

-- 1c. binance_integrations
DO $$
BEGIN
  IF to_regclass('public.binance_integrations') IS NOT NULL THEN
    DROP POLICY IF EXISTS "Users can view own binance integration" ON public.binance_integrations;
    CREATE POLICY "Users can view own binance integration" ON public.binance_integrations
      FOR SELECT TO authenticated USING ((select auth.uid())::text = user_id);

    DROP POLICY IF EXISTS "Users can insert own binance integration" ON public.binance_integrations;
    CREATE POLICY "Users can insert own binance integration" ON public.binance_integrations
      FOR INSERT TO authenticated WITH CHECK ((select auth.uid())::text = user_id);

    DROP POLICY IF EXISTS "Users can update own binance integration" ON public.binance_integrations;
    CREATE POLICY "Users can update own binance integration" ON public.binance_integrations
      FOR UPDATE TO authenticated
      USING ((select auth.uid())::text = user_id)
      WITH CHECK ((select auth.uid())::text = user_id);

    DROP POLICY IF EXISTS "Users can delete own binance integration" ON public.binance_integrations;
    CREATE POLICY "Users can delete own binance integration" ON public.binance_integrations
      FOR DELETE TO authenticated USING ((select auth.uid())::text = user_id);
  END IF;
END $$;

-- 1d. bond_holdings
DO $$
BEGIN
  IF to_regclass('public.bond_holdings') IS NOT NULL THEN
    DROP POLICY IF EXISTS "Users can view own bond holdings" ON public.bond_holdings;
    CREATE POLICY "Users can view own bond holdings" ON public.bond_holdings
      FOR SELECT TO authenticated USING ((select auth.uid())::text = user_id);

    DROP POLICY IF EXISTS "Users can insert own bond holdings" ON public.bond_holdings;
    CREATE POLICY "Users can insert own bond holdings" ON public.bond_holdings
      FOR INSERT TO authenticated WITH CHECK ((select auth.uid())::text = user_id);

    DROP POLICY IF EXISTS "Users can update own bond holdings" ON public.bond_holdings;
    CREATE POLICY "Users can update own bond holdings" ON public.bond_holdings
      FOR UPDATE TO authenticated
      USING ((select auth.uid())::text = user_id)
      WITH CHECK ((select auth.uid())::text = user_id);

    DROP POLICY IF EXISTS "Users can delete own bond holdings" ON public.bond_holdings;
    CREATE POLICY "Users can delete own bond holdings" ON public.bond_holdings
      FOR DELETE TO authenticated USING ((select auth.uid())::text = user_id);
  END IF;
END $$;

-- 1e. bond_transactions
DO $$
BEGIN
  IF to_regclass('public.bond_transactions') IS NOT NULL THEN
    DROP POLICY IF EXISTS "Users can view own bond transactions" ON public.bond_transactions;
    CREATE POLICY "Users can view own bond transactions" ON public.bond_transactions
      FOR SELECT TO authenticated USING ((select auth.uid())::text = user_id);

    DROP POLICY IF EXISTS "Users can insert own bond transactions" ON public.bond_transactions;
    CREATE POLICY "Users can insert own bond transactions" ON public.bond_transactions
      FOR INSERT TO authenticated WITH CHECK ((select auth.uid())::text = user_id);

    DROP POLICY IF EXISTS "Users can update own bond transactions" ON public.bond_transactions;
    CREATE POLICY "Users can update own bond transactions" ON public.bond_transactions
      FOR UPDATE TO authenticated
      USING ((select auth.uid())::text = user_id)
      WITH CHECK ((select auth.uid())::text = user_id);

    DROP POLICY IF EXISTS "Users can delete own bond transactions" ON public.bond_transactions;
    CREATE POLICY "Users can delete own bond transactions" ON public.bond_transactions
      FOR DELETE TO authenticated USING ((select auth.uid())::text = user_id);
  END IF;
END $$;

-- 1f. crypto_holdings
DO $$
BEGIN
  IF to_regclass('public.crypto_holdings') IS NOT NULL THEN
    DROP POLICY IF EXISTS "Users can view own crypto holdings" ON public.crypto_holdings;
    CREATE POLICY "Users can view own crypto holdings" ON public.crypto_holdings
      FOR SELECT TO authenticated USING ((select auth.uid())::text = user_id);

    DROP POLICY IF EXISTS "Users can insert own crypto holdings" ON public.crypto_holdings;
    CREATE POLICY "Users can insert own crypto holdings" ON public.crypto_holdings
      FOR INSERT TO authenticated WITH CHECK ((select auth.uid())::text = user_id);

    DROP POLICY IF EXISTS "Users can update own crypto holdings" ON public.crypto_holdings;
    CREATE POLICY "Users can update own crypto holdings" ON public.crypto_holdings
      FOR UPDATE TO authenticated
      USING ((select auth.uid())::text = user_id)
      WITH CHECK ((select auth.uid())::text = user_id);

    DROP POLICY IF EXISTS "Users can delete own crypto holdings" ON public.crypto_holdings;
    CREATE POLICY "Users can delete own crypto holdings" ON public.crypto_holdings
      FOR DELETE TO authenticated USING ((select auth.uid())::text = user_id);
  END IF;
END $$;

-- 1g. crypto_trades
DO $$
BEGIN
  IF to_regclass('public.crypto_trades') IS NOT NULL THEN
    DROP POLICY IF EXISTS "Users can view own crypto trades" ON public.crypto_trades;
    CREATE POLICY "Users can view own crypto trades" ON public.crypto_trades
      FOR SELECT TO authenticated USING ((select auth.uid())::text = user_id);

    DROP POLICY IF EXISTS "Users can insert own crypto trades" ON public.crypto_trades;
    CREATE POLICY "Users can insert own crypto trades" ON public.crypto_trades
      FOR INSERT TO authenticated WITH CHECK ((select auth.uid())::text = user_id);

    DROP POLICY IF EXISTS "Users can update own crypto trades" ON public.crypto_trades;
    CREATE POLICY "Users can update own crypto trades" ON public.crypto_trades
      FOR UPDATE TO authenticated
      USING ((select auth.uid())::text = user_id)
      WITH CHECK ((select auth.uid())::text = user_id);

    DROP POLICY IF EXISTS "Users can delete own crypto trades" ON public.crypto_trades;
    CREATE POLICY "Users can delete own crypto trades" ON public.crypto_trades
      FOR DELETE TO authenticated USING ((select auth.uid())::text = user_id);
  END IF;
END $$;

-- 1h. investment_statements
DO $$
BEGIN
  IF to_regclass('public.investment_statements') IS NOT NULL THEN
    DROP POLICY IF EXISTS "Users can view own investment statements" ON public.investment_statements;
    CREATE POLICY "Users can view own investment statements" ON public.investment_statements
      FOR SELECT TO authenticated USING ((select auth.uid())::text = user_id);

    DROP POLICY IF EXISTS "Users can insert own investment statements" ON public.investment_statements;
    CREATE POLICY "Users can insert own investment statements" ON public.investment_statements
      FOR INSERT TO authenticated WITH CHECK ((select auth.uid())::text = user_id);

    DROP POLICY IF EXISTS "Users can update own investment statements" ON public.investment_statements;
    CREATE POLICY "Users can update own investment statements" ON public.investment_statements
      FOR UPDATE TO authenticated
      USING ((select auth.uid())::text = user_id)
      WITH CHECK ((select auth.uid())::text = user_id);

    DROP POLICY IF EXISTS "Users can delete own investment statements" ON public.investment_statements;
    CREATE POLICY "Users can delete own investment statements" ON public.investment_statements
      FOR DELETE TO authenticated USING ((select auth.uid())::text = user_id);
  END IF;
END $$;

-- 1i. net_worth_snapshots
DO $$
BEGIN
  IF to_regclass('public.net_worth_snapshots') IS NOT NULL THEN
    DROP POLICY IF EXISTS "Users can view own net worth snapshots" ON public.net_worth_snapshots;
    CREATE POLICY "Users can view own net worth snapshots" ON public.net_worth_snapshots
      FOR SELECT TO authenticated USING ((select auth.uid())::text = user_id);

    DROP POLICY IF EXISTS "Users can insert own net worth snapshots" ON public.net_worth_snapshots;
    CREATE POLICY "Users can insert own net worth snapshots" ON public.net_worth_snapshots
      FOR INSERT TO authenticated WITH CHECK ((select auth.uid())::text = user_id);

    DROP POLICY IF EXISTS "Users can update own net worth snapshots" ON public.net_worth_snapshots;
    CREATE POLICY "Users can update own net worth snapshots" ON public.net_worth_snapshots
      FOR UPDATE TO authenticated
      USING ((select auth.uid())::text = user_id)
      WITH CHECK ((select auth.uid())::text = user_id);

    DROP POLICY IF EXISTS "Users can delete own net worth snapshots" ON public.net_worth_snapshots;
    CREATE POLICY "Users can delete own net worth snapshots" ON public.net_worth_snapshots
      FOR DELETE TO authenticated USING ((select auth.uid())::text = user_id);
  END IF;
END $$;

-- 1j. user_classification_rules
DO $$
BEGIN
  IF to_regclass('public.user_classification_rules') IS NOT NULL THEN
    DROP POLICY IF EXISTS "Users can view own classification rules" ON public.user_classification_rules;
    CREATE POLICY "Users can view own classification rules" ON public.user_classification_rules
      FOR SELECT TO authenticated USING ((select auth.uid())::text = user_id);

    DROP POLICY IF EXISTS "Users can insert own classification rules" ON public.user_classification_rules;
    CREATE POLICY "Users can insert own classification rules" ON public.user_classification_rules
      FOR INSERT TO authenticated WITH CHECK ((select auth.uid())::text = user_id);

    DROP POLICY IF EXISTS "Users can update own classification rules" ON public.user_classification_rules;
    CREATE POLICY "Users can update own classification rules" ON public.user_classification_rules
      FOR UPDATE TO authenticated
      USING ((select auth.uid())::text = user_id)
      WITH CHECK ((select auth.uid())::text = user_id);

    DROP POLICY IF EXISTS "Users can delete own classification rules" ON public.user_classification_rules;
    CREATE POLICY "Users can delete own classification rules" ON public.user_classification_rules
      FOR DELETE TO authenticated USING ((select auth.uid())::text = user_id);
  END IF;
END $$;

-- 1k. Read-only user-scoped audit/infra tables
DO $$
BEGIN
  IF to_regclass('public.calculation_audit_logs') IS NOT NULL THEN
    DROP POLICY IF EXISTS "Users can view own calculation audit logs" ON public.calculation_audit_logs;
    CREATE POLICY "Users can view own calculation audit logs" ON public.calculation_audit_logs
      FOR SELECT TO authenticated USING ((select auth.uid())::text = user_id);
  END IF;

  IF to_regclass('public.idempotency_keys') IS NOT NULL THEN
    DROP POLICY IF EXISTS "Users can view own idempotency records" ON public.idempotency_keys;
    CREATE POLICY "Users can view own idempotency records" ON public.idempotency_keys
      FOR SELECT TO authenticated USING ((select auth.uid())::text = user_id);
  END IF;

  IF to_regclass('public.job_outbox') IS NOT NULL THEN
    DROP POLICY IF EXISTS "Users can view own outbox jobs" ON public.job_outbox;
    CREATE POLICY "Users can view own outbox jobs" ON public.job_outbox
      FOR SELECT TO authenticated USING ((select auth.uid())::text = user_id);
  END IF;

  IF to_regclass('public.oauth_state_nonces') IS NOT NULL THEN
    DROP POLICY IF EXISTS "Users can view own oauth nonces" ON public.oauth_state_nonces;
    CREATE POLICY "Users can view own oauth nonces" ON public.oauth_state_nonces
      FOR SELECT TO authenticated USING ((select auth.uid())::text = user_id);
  END IF;

  IF to_regclass('public.recurring_rule_executions') IS NOT NULL THEN
    DROP POLICY IF EXISTS "Users can view own recurring rule executions" ON public.recurring_rule_executions;
    CREATE POLICY "Users can view own recurring rule executions" ON public.recurring_rule_executions
      FOR SELECT TO authenticated USING ((select auth.uid())::text = user_id);
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 2. HOT-PATH COMPOSITE INDEXES (FROM pg_stat_statements & API AUDIT)
-- ----------------------------------------------------------------------------

DO $$
BEGIN
  IF to_regclass('public.statement_attachment_jobs') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_statement_att_user_updated
      ON public.statement_attachment_jobs(user_id, updated_at DESC);
  END IF;

  IF to_regclass('public.canonical_transactions') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_canonical_tx_user_overridden_updated
      ON public.canonical_transactions(user_id, updated_at DESC)
      WHERE user_overridden = true;
  END IF;

  IF to_regclass('public.expenses') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_expenses_user_date_id
      ON public.expenses(user_id, expense_date DESC, id DESC);
  END IF;

  IF to_regclass('public.income') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_income_user_date_id
      ON public.income(user_id, received_date DESC, id DESC);
  END IF;

  IF to_regclass('public.automation_jobs') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_automation_jobs_user_type_created
      ON public.automation_jobs(user_id, job_type, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_automation_jobs_user_created
      ON public.automation_jobs(user_id, created_at DESC);
  END IF;

  IF to_regclass('public.budgets') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_budgets_user_month_year
      ON public.budgets(user_id, month_year);
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 3. DROP DUPLICATE & REDUNDANT INDEXES (EXACT OR PREFIX-COVERED)
-- ----------------------------------------------------------------------------

DROP INDEX IF EXISTS public.idx_mutual_fund_holdings_account_id;
DROP INDEX IF EXISTS public.idx_statement_att_jobs_statement_id;
DROP INDEX IF EXISTS public.idx_accounts_user_id;
DROP INDEX IF EXISTS public.idx_binance_integrations_user;
DROP INDEX IF EXISTS public.idx_zerodha_integrations_user;
DROP INDEX IF EXISTS public.idx_budgets_user_id;
DROP INDEX IF EXISTS public.idx_crypto_holdings_user;
DROP INDEX IF EXISTS public.idx_mf_holdings_user;
DROP INDEX IF EXISTS public.idx_mf_holdings_user_scheme_folio;
DROP INDEX IF EXISTS public.idx_stock_holdings_user;
DROP INDEX IF EXISTS public.idx_bond_holdings_user;
DROP INDEX IF EXISTS public.idx_bond_transactions_user;
DROP INDEX IF EXISTS public.idx_family_vault_user_id;
DROP INDEX IF EXISTS public.idx_family_goals_user_id;
DROP INDEX IF EXISTS public.idx_family_members_user_id;
DROP INDEX IF EXISTS public.idx_family_resp_user_id;
DROP INDEX IF EXISTS public.idx_expenses_user_id;
DROP INDEX IF EXISTS public.idx_income_user_id;

COMMIT;
