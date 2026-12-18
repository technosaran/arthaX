# ArthaX — Production 43 Zero-Scan Index Performance Review

**Audit Date:** 2026-12-18  
**Target Environment:** Production (`fvpfzbuoizzjwgekuhot`), verified against live `pg_stat_user_indexes` (`idx_scan = 0` & `NOT indisprimary`) and `pg_constraint` (`contype = 'f'`) at `72/72` applied migrations (`20261218000005`).  
**Total Footprint of All 43 Non-Unique Zero-Scan Indexes:** `1,474,560` bytes (`~1.41 MB`).  
**Recommendation Summary:** **Retain 39**, **Investigate 4** (observe over extended production window; **0** immediate `DROP INDEX` migrations recommended due to minimal write footprint, FK cascade safety, and short stats-collection window after recent schema deployments).

---

## Key Observations

1. **7 Indexes Directly Back Foreign Keys:** Dropping `idx_bond_transactions_statement_id`, `idx_fno_executions_position_exec`, `idx_fno_trades_position_id`, `idx_mf_transactions_statement_id`, `idx_stock_transactions_statement_id`, `idx_transfers_canonical_tx`, or `idx_transfers_source_statement` would re-introduce `unindexed_foreign_keys` warnings and risk sequential table scans on `ON DELETE CASCADE` / `ON DELETE SET NULL`.
2. **Negligible Size Across 37 of 43 Indexes:** `37` out of `43` flagged indexes are literally `1–2` PostgreSQL pages (`8,192` or `16,384` bytes), reflecting newly deployed tables (`transaction_revisions`), low-write admin/auth tables (`oauth_state_nonces`, `idempotency_keys`), or sparse optional workflows (`recurring_rules`, `bullion_holdings`, `bond_holdings`).
3. **Largest Two Indexes (`851,968` bytes = `58%` of Total):** `idx_calc_audit_type_status` (`442,368` B) and `idx_calc_audit_user_created` (`409,600` B) sit on `calculation_audit_logs`, which appends one row per Python calculation call and is queried primarily during admin forensic investigation (`GET /api/v1/calculations/history`). Monitor over 30+ days before dropping either composite.

---

## Complete 43-Index Classification Matrix

| # | Table | Index Name | Size (B) | Definition / Scope | Associated Query Pattern / FK Role | Decision |
|---|---|---|---:|---|---|---|
| 1 | `calculation_audit_logs` | `idx_calc_audit_type_status` | 442,368 | `(calculation_type, status, created_at DESC)` | Admin failure/status filtering across calculation logs | **Investigate** |
| 2 | `calculation_audit_logs` | `idx_calc_audit_user_created` | 409,600 | `(user_id, created_at DESC)` | `GET /api/v1/calculations/history` user audit feed | **Retain** |
| 3 | `canonical_transactions` | `idx_canonical_tx_user_ref` | 106,496 | `(user_id, transaction_reference) WHERE transaction_reference IS NOT NULL` | UTR/RRN statement dedup & reconciliation lookup | **Retain** |
| 4 | `automation_jobs` | `idx_automation_jobs_user_type_created` | 49,152 | `(user_id, job_type, created_at DESC)` | Cron & dashboard job-history filtering | **Retain** |
| 5 | `canonical_transactions` | `idx_canonical_tx_category` | 40,960 | `(user_id, category)` | Category-scoped re-classification / spending drilldown | **Investigate** |
| 6 | `statement_attachment_jobs` | `idx_statement_att_file_hash` | 40,960 | `(user_id, file_hash)` | Gmail attachment dedup before download/parse | **Retain** |
| 7 | `accounts` | `idx_accounts_user_created` | 16,384 | `(user_id, created_at DESC)` | Ordered account list lookup | **Investigate** |
| 8 | `bond_holdings` | `idx_bond_holdings_isin` | 16,384 | `(isin)` | ISIN bond valuation / CAS merge lookup | **Retain** |
| 9 | `budgets` | `idx_budgets_user_created` | 16,384 | `(user_id, created_at DESC)` | Chronological budget history fallback | **Investigate** |
| 10 | `budgets` | `idx_budgets_user_month_year` | 16,384 | `(user_id, month_year)` | Month-wide budget query without category filter | **Retain** |
| 11 | `bullion_holdings` | `idx_bullion_holdings_metal` | 16,384 | `(metal)` | Metal-type price sync & exposure filter | **Retain** |
| 12 | `bullion_holdings` | `idx_bullion_holdings_storage` | 16,384 | `(storage_location)` | Physical vs digital bullion breakdown | **Retain** |
| 13 | `canonical_transactions` | `idx_canonical_tx_user_account` | 16,384 | `(user_id, account_id)` | Account-scoped statement transaction listing & FK cascade | **Retain** |
| 14 | `crypto_holdings` | `idx_crypto_holdings_asset` | 16,384 | `(asset)` | Symbol price sync across crypto holdings | **Retain** |
| 15 | `family_members` | `idx_family_members_telegram_chat_id` | 16,384 | `(telegram_chat_id)` | Telegram webhook inbound sender resolution | **Retain** |
| 16 | `financial_audit_logs` | `idx_audit_user_created` | 16,384 | `(user_id, created_at DESC)` | User financial audit history | **Retain** |
| 17 | `idempotency_keys` | `idx_idempotency_locked_until` | 16,384 | `(locked_until)` | Expired lease cleanup / lock sweep | **Retain** |
| 18 | `idempotency_keys` | `idx_idempotency_user_status` | 16,384 | `(user_id, status)` | Per-user active/completed idempotency query | **Retain** |
| 19 | `mutual_fund_holdings` | `idx_mf_holdings_category` | 16,384 | `(category)` | Equity/Debt/Gold asset-class allocation & LTCG rules | **Retain** |
| 20 | `oauth_state_nonces` | `idx_oauth_nonces_user` | 16,384 | `(user_id)` | OAuth state cleanup / wipe per user | **Retain** |
| 21 | `recurring_rule_executions` | `idx_recurring_rule_executions_user` | 16,384 | `(user_id, scheduled_date DESC)` | Recurring execution log per user | **Retain** |
| 22 | `transfers` | `idx_transfers_canonical_tx` | 16,384 | `(canonical_transfer_id)` | Supports FK `transfers_canonical_transfer_id_fkey` | **Retain (FK)** |
| 23 | `user_settings` | `idx_user_settings_telegram_chat_id` | 16,384 | `(telegram_chat_id)` | Telegram bot message authentication lookup | **Retain** |
| 24 | `user_settings` | `idx_user_settings_telegram_link_token` | 16,384 | `(telegram_link_token)` | Telegram `/start <token>` account linking | **Retain** |
| 25 | `bond_transactions` | `idx_bond_transactions_statement_id` | 8,192 | `(statement_id) WHERE statement_id IS NOT NULL` | Supports FK `bond_transactions_statement_id_fkey` | **Retain (FK)** |
| 26 | `crypto_trades` | `idx_crypto_trades_user_sym` | 8,192 | `(user_id, symbol)` | FIFO tax/holding reconstruction per crypto symbol | **Retain** |
| 27 | `expenses` | `idx_expenses_user_excluded` | 8,192 | `(user_id, excluded_from_cashflow) WHERE excluded_from_cashflow = true` | Cashflow exclusion filter (`transfer_out` / refund guards) | **Retain** |
| 28 | `fno_executions` | `idx_fno_executions_position_exec` | 8,192 | `(position_id, executed_at, created_at)` | Supports FK `fno_executions_position_id_fkey` + FIFO order | **Retain (FK)** |
| 29 | `fno_executions` | `idx_fno_executions_user_date` | 8,192 | `(user_id, executed_at DESC)` | F&O execution history timeline | **Retain** |
| 30 | `fno_positions` | `idx_fno_positions_expiry` | 8,192 | `(expiry_date)` | Contract expiry sweep / open-position expiry filter | **Retain** |
| 31 | `fno_positions` | `idx_fno_positions_symbol` | 8,192 | `(symbol)` | Underlying symbol aggregation & Sec 44AB grouping | **Retain** |
| 32 | `fno_trades` | `idx_fno_trades_position_id` | 8,192 | `(position_id)` | Supports FK `fno_trades_position_id_fkey` | **Retain (FK)** |
| 33 | `investment_statements` | `idx_investment_statements_user_status` | 8,192 | `(user_id, import_status, created_at DESC)` | Quarantined vs approved investment statement queue | **Retain** |
| 34 | `job_outbox` | `idx_job_outbox_stale_null_vis` | 8,192 | `(updated_at) WHERE status='PROCESSING' AND visibility_timeout IS NULL` | Partial recovery index for `fn_recover_stale_outbox_jobs` | **Retain** |
| 35 | `mutual_fund_holdings` | `idx_mf_holdings_user_isin` | 8,192 | `(user_id, isin) WHERE isin IS NOT NULL` | CAS/AMFI NAV reconciliation per ISIN | **Retain** |
| 36 | `mutual_fund_transactions` | `idx_mf_transactions_statement_id` | 8,192 | `(statement_id) WHERE statement_id IS NOT NULL` | Supports FK `mutual_fund_transactions_statement_id_fkey` | **Retain (FK)** |
| 37 | `recurring_rules` | `idx_recurring_rules_due_active` | 8,192 | `(next_run_date, user_id) WHERE is_active = true` | Cron due-rule scheduler scan | **Retain** |
| 38 | `recurring_rules` | `idx_recurring_rules_user_next` | 8,192 | `(user_id, next_run_date)` | User upcoming recurring cashflow schedule | **Retain** |
| 39 | `stock_holdings` | `idx_stock_holdings_user_isin` | 8,192 | `(user_id, isin) WHERE isin IS NOT NULL` | Broker/depository ISIN merge & corporate-action lookup | **Retain** |
| 40 | `stock_transactions` | `idx_stock_transactions_statement_id` | 8,192 | `(statement_id) WHERE statement_id IS NOT NULL` | Supports FK `stock_transactions_statement_id_fkey` | **Retain (FK)** |
| 41 | `transaction_revisions` | `idx_transaction_revisions_user_created` | 8,192 | `(user_id, created_at DESC)` | Newly deployed (`20261218000003`) revision timeline | **Retain** |
| 42 | `transaction_revisions` | `idx_transaction_revisions_user_entity` | 8,192 | `(user_id, entity_type, entity_id, revision_number DESC)` | Per-transaction immutable revision audit trail | **Retain** |
| 43 | `transfers` | `idx_transfers_source_statement` | 8,192 | `(source_statement_id) WHERE source_statement_id IS NOT NULL` | Supports FK `transfers_source_statement_id_fkey` | **Retain (FK)** |
