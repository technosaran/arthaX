-- Migration: Split Transactions, Refund Offsets, Cashflow Exclusions, & Credit Card Cycle Metadata
-- Safe idempotent DDL with check constraints.

ALTER TABLE public.accounts
  ADD COLUMN IF NOT EXISTS credit_limit numeric(14, 2),
  ADD COLUMN IF NOT EXISTS billing_cycle_day smallint,
  ADD COLUMN IF NOT EXISTS payment_due_day smallint,
  ADD COLUMN IF NOT EXISTS reward_points integer;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'accounts_billing_cycle_day_chk'
  ) THEN
    ALTER TABLE public.accounts
      ADD CONSTRAINT accounts_billing_cycle_day_chk
      CHECK (billing_cycle_day IS NULL OR (billing_cycle_day >= 1 AND billing_cycle_day <= 31));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'accounts_payment_due_day_chk'
  ) THEN
    ALTER TABLE public.accounts
      ADD CONSTRAINT accounts_payment_due_day_chk
      CHECK (payment_due_day IS NULL OR (payment_due_day >= 1 AND payment_due_day <= 31));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'accounts_credit_limit_chk'
  ) THEN
    ALTER TABLE public.accounts
      ADD CONSTRAINT accounts_credit_limit_chk
      CHECK (credit_limit IS NULL OR credit_limit >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'accounts_reward_points_chk'
  ) THEN
    ALTER TABLE public.accounts
      ADD CONSTRAINT accounts_reward_points_chk
      CHECK (reward_points IS NULL OR reward_points >= 0);
  END IF;
END $$;

ALTER TABLE public.expenses
  ADD COLUMN IF NOT EXISTS excluded_from_cashflow boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS refund_amount numeric(14, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS refund_income_id uuid,
  ADD COLUMN IF NOT EXISTS splits jsonb;

CREATE INDEX IF NOT EXISTS idx_expenses_user_excluded
  ON public.expenses (user_id, excluded_from_cashflow)
  WHERE excluded_from_cashflow = true;
