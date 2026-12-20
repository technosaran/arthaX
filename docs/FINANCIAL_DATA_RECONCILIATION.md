# ArthaX — Financial Data Reconciliation Architecture

**Updated:** 2026-12-20

---

## 1. Multi-Layer Reconciliation Design

ArthaX enforces financial accuracy at ingestion, ledger sync, calculation, and user-review layers — **never silently overwriting user records**.

### Layer 1: Statement Ingestion Validation
- **Bank Deposits (`statement_validator.py`):** Verifies `opening_balance + total_credits - total_debits == closing_balance` (within ₹1.00 tolerance), chronological running balances, and footer totals (distinguishing `None` from explicit `0.00`).
- **Credit Card Liability (`credit_card_adapter.py`):** Verifies `previous_balance + purchases_debits - payments_credits == total_amount_due`.
- **Multi-Adapter Candidate Scoring (`parser_registry.py`):** Scores candidate parses by reconciliation status, bank alignment, completeness, date coverage, duplicate penalty, and OCR confidence.
- **Statuses:** `RECONCILED`, `VALIDATED_CHAIN`, `REVIEW_REQUIRED`, `DISCREPANCY`, `FAILED`. Statements with unmatched balance equations or ambiguous rows are blocked/quarantined rather than silently committed.

### Layer 2: Investment & Quarantine Verification
- **CAS & Broker Ingestion (`supabase/migrations/20261206120000_investment_ingestion_reconciliation.sql`, `20261206140000_*`):**
  - Evaluates PAN ownership (`MATCHED`, `MISMATCH` -> `SKIPPED_PAN_MISMATCH`, `UNVERIFIED` -> `REVIEW_REQUIRED`).
  - Quarantined statements require explicit user approval via `POST /api/v1/investments/statements/[id]/approve` (`EmailStatementStatusBanner.tsx`).
- **Portfolio & FIFO Integrity (`portfolio_engine.py`, `investment_engine.py`, `tax_engine.py`):**
  - Unmatched sells and undated capital transactions flag `realized_pnl_incomplete = true` and `review_required = true`.
  - Corporate actions (`SPLIT`, `BONUS`, `RIGHTS`, `MERGER_IN`, `MERGER_OUT`, `DIVIDEND`, `DRIP`/`DIVIDEND_REINVEST`) preserve lot chronology and cost basis.

### Layer 3: Forensic Reconciliation Engine (`calculation_engine/modules/reconciliation_engine.py`)
Runs 9 deterministic cross-ledger checks:
1. Duplicate transaction IDs
2. Canonical vs ledger parity
3. Internal transfer leg pairing (`transfer_matcher.py`)
4. Account balance flow variance
5. Net worth asset/liability identity
6. Double-entry conservation
7. Cross-statement period continuity
8. Benford's Law first-digit anomaly screen
9. Investment lot-sum vs holding quantity parity

### Layer 4: Centralized Reconciliation Centre (`reconciliation_issues`)
- **Database (`supabase/migrations/20261220000001_wealth_expansion_and_reconciliation.sql`):**
  - Table `public.reconciliation_issues` with strict `(select auth.uid())::text = user_id` RLS and deduplicated `(user_id, issue_fingerprint)` constraint.
- **API (`src/app/api/v1/reconciliation/issues/route.ts`):**
  - `GET`: Scans `bank_statements`, `investment_statements`, `stock_holdings` (missing market prices), `mutual_fund_holdings` (missing NAV), and `expenses` (potential duplicates) and upserts open issues without altering underlying records.
  - `POST`: Records explicit user `APPROVE`, `RESOLVE`, or `DISMISS` decisions with optional `resolutionNote` and `resolved_at` timestamp.
- **UI (`src/components/WealthIntelligencePanel.tsx`):** Integrated "Reconciliation Centre" tab in Dashboard allowing one-click re-scan, inspection of severity/affected records/suggested resolution, and explicit resolution or dismissal.
- **Immutable Audit Trail (`transaction_revisions`):** Append-only ledger revision history serialized via advisory locks (`20261218000003` & `20261218000004`).
