# ArthaX — Financial Truth Layer & Reconciliation Specification

**Last Updated:** 2026-12-20

---

## 1. Financial Truth Layer Guarantees (`src/app/api/v1/analytics/route.ts`)
- **No Silent Error-to-Zero Conversion:** Optional and Wealth Vault tables (`real_estate_properties`, `retirement_accounts`, `net_worth_snapshots`, `stock_transactions`, `mutual_fund_transactions`, `reconciliation_issues`) use `fetchOptionalSource()` tracking explicit state: `"AVAILABLE" | "MISSING_TABLE" | "ERROR" | "UNSPECIFIED"`.
- **Quality Classification (`dataQualityClassification`):**
  - `"INCOMPLETE"`: Set whenever any asset/vault source errors or is missing (`degradedSources.length > 0`). Incomplete computations never overwrite `net_worth_snapshots`.
  - `"STALE"`: Set when holdings/accounts breach freshness thresholds (Mutual Funds > 14d, Bonds > 30d, Accounts > 60d, Retirement > 90d, Real Estate > 180d) or when USD crypto holdings exist while FX feed is unavailable/stale (> 24h via timestamped Redis FX metadata in `marketValuation.ts`).
  - `"ESTIMATED"`: Set when fallback pricing/cost-basis estimates are used without hard source outages.
  - `"VERIFIED"`: Emitted only when all sources are healthy, prices/FX are fresh, `holdingsQuantityMismatches === 0`, `openCriticalIssues === 0`, and conservation delta is zero.
- **Independent Cross-Checks (`truthMetadata.reconciliation`):**
  - `stock_ledger_quantity_parity`: Compares `stock_holdings.quantity` against cumulative `stock_transactions` net quantities.
  - `mutual_fund_ledger_unit_parity`: Compares `mutual_fund_holdings.units` against cumulative `mutual_fund_transactions` net units.
  - `open_reconciliation_issues`: Checks open `HIGH`/`CRITICAL` rows in `reconciliation_issues`.
  - `snapshotDriftDelta`: Measures day-over-day change vs latest `net_worth_snapshots` record.

---

## 2. Automated Reconciliation Scanner (`src/lib/backend/reconciliationScanner.ts`)
- **Invocation Points:** `GET /api/v1/reconciliation/issues` (on-demand refresh) and daily `automation/cron` (`syncUserReconciliationIssues`, bounded across active users).
- **Detected Issue Types (9 canonical categories):**
  - `BALANCE_MISMATCH` / `IMPORT_FAILURE`: Unreconciled or failed `bank_statements` (`validation_passed = false`, balance discrepancy).
  - `QUANTITY_DISCREPANCY`: Quarantined `investment_statements` AND live `stock_holdings.quantity` vs `stock_transactions` ledger drift.
  - `MISSING_MARKET_PRICE` / `COST_BASIS_INCOMPLETE`: Per-holding checks for missing `current_price`/`current_nav`, `avg_buy_price`/`invested_amount`.
  - `STALE_DATA`: Mutual funds > 14 days old and bank/asset accounts > 60 days old.
  - `UNMATCHED_TRANSFER`: `transfers` marked `UNMATCHED` or lacking distinct valid `from_account_id`/`to_account_id`.
  - `DUPLICATE_TRANSACTION`: Duplicate `expenses` matched across `(expense_date, amount, normalized_title, account_id)`.
- **Safe Resolution Lifecycle:** Per-record SHA-256 `issue_fingerprint` keys prevent zombie duplicates; previously `OPEN` issues absent from the latest clean scan auto-transition to `RESOLVED`, while user `APPROVE`/`RESOLVE`/`DISMISS` actions update status and audit `resolution_note` without mutating financial balances.
