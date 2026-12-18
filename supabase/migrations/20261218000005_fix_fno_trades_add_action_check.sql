-- Migration: 20261218000005_fix_fno_trades_add_action_check.sql
-- Purpose: Align `public.fno_trades.fno_trades_action_check` with `fn_record_fno_execution_atomic`
-- by permitting `'ADD'` alongside `'ENTRY'`, `'PARTIAL_EXIT'`, `'EXIT'`, and `'ROLLOVER'`.

ALTER TABLE public.fno_trades
  DROP CONSTRAINT IF EXISTS fno_trades_action_check;

ALTER TABLE public.fno_trades
  ADD CONSTRAINT fno_trades_action_check
  CHECK (action IN ('ENTRY', 'ADD', 'PARTIAL_EXIT', 'EXIT', 'ROLLOVER'));
