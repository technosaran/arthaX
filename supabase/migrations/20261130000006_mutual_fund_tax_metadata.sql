-- ============================================================================
-- Migration: 20261130000006_mutual_fund_tax_metadata.sql
-- Description: Adds explicit AMFI/RTA tax classification provenance columns to
--              mutual_fund_holdings so unverified or user-declared categories
--              are never mistaken for verified equity classification.
-- ============================================================================

BEGIN;

ALTER TABLE public.mutual_fund_holdings
  ADD COLUMN IF NOT EXISTS classification_source text NOT NULL DEFAULT 'UNVERIFIED'
    CHECK (classification_source IN ('AMFI_VERIFIED', 'RTA_VERIFIED', 'USER_DECLARED', 'UNVERIFIED')),
  ADD COLUMN IF NOT EXISTS source_reference text NULL,
  ADD COLUMN IF NOT EXISTS classification_date date NULL,
  ADD COLUMN IF NOT EXISTS classification_version text NULL,
  ADD COLUMN IF NOT EXISTS equity_allocation_pct numeric(5, 2) NULL
    CHECK (equity_allocation_pct IS NULL OR (equity_allocation_pct >= 0 AND equity_allocation_pct <= 100));

COMMIT;
