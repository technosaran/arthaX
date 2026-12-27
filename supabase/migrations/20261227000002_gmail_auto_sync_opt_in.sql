-- Phase 8B: Keep automatic Gmail ingestion and scheduled cron processing
-- disabled by default unless explicitly opted in by the user.

DO $$
BEGIN
  IF to_regclass('public.gmail_integrations') IS NOT NULL THEN
    ALTER TABLE public.gmail_integrations
      ADD COLUMN IF NOT EXISTS auto_sync_enabled boolean NOT NULL DEFAULT false;

    CREATE INDEX IF NOT EXISTS idx_gmail_integrations_auto_sync_opt_in
      ON public.gmail_integrations (auto_sync_enabled, sync_status, last_sync_at)
      WHERE auto_sync_enabled = true;
  END IF;
END $$;
