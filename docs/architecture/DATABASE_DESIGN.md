# ArthaX — PostgreSQL Database Architecture & Schema Design

**Updated:** 2026-12-18  
**Engine:** Supabase PostgreSQL 17 (`69` migrations `20261111000000`–`20261218000002`, synchronized across Production `fvpfzbuoizzjwgekuhot` & Staging `vpqsjvnfiilxxqpnfbqb`)

---

## 1. Entity Relationship Topology

```mermaid
erDiagram
    AUTH_USERS ||--o{ ACCOUNTS : owns
    AUTH_USERS ||--o| USER_SETTINGS : configures
    ACCOUNTS ||--o{ EXPENSES : debits
    ACCOUNTS ||--o{ INCOME : credits
    ACCOUNTS ||--o{ TRANSFERS : moves
    ACCOUNTS ||--o{ BANK_STATEMENTS : imports
    BANK_STATEMENTS ||--o{ CANONICAL_TRANSACTIONS : extracts
    CANONICAL_TRANSACTIONS ||--o| EXPENSES : synchronizes
    CANONICAL_TRANSACTIONS ||--o| INCOME : synchronizes
    FNO_POSITIONS ||--o{ FNO_EXECUTIONS : aggregates
    INVESTMENT_STATEMENTS ||--o{ STOCK_TRANSACTIONS : imports
    INVESTMENT_STATEMENTS ||--o{ MUTUAL_FUND_TRANSACTIONS : imports
    INVESTMENT_STATEMENTS ||--o{ BOND_TRANSACTIONS : imports
    AUTH_USERS ||--o{ FINANCIAL_AUDIT_LOGS : records
    AUTH_USERS ||--o{ JOB_OUTBOX : queues
    AUTH_USERS ||--o{ IDEMPOTENCY_KEYS : locks
```

---

## 2. Tenant Isolation, Integrity & Indexing Standards (Verified Live)

1. **Row-Level Security:** Every user-owned table enables RLS with `(select auth.uid())::text = user_id` (`(select auth.uid()) = id` on `user_settings`), wrapped in scalar sub-selects (`initplan` optimization) — verified `0` permissive `{public}`/`{anon}` policies and `0` `auth_rls_initplan` warnings on both Production & Staging.
2. **SECURITY DEFINER Privilege Hygiene:** All `17` `authenticated`-callable `SECURITY DEFINER` RPCs enforce `SET search_path = public, pg_temp`, revoke `anon`, validate `v_caller_role = 'service_role' OR auth.uid()::text = p_user_id`, and use `FOR UPDATE` row locking on multi-account updates (`fn_record_transfer_atomic`, `fn_update_expense_atomic`, `fn_update_income_atomic`).
3. **Production/Staging Index Parity (`20261218000002`):** Live diff (`PROD_ONLY: []`) verified across all `42+` core tables, including composite cursor pagination indexes (`expenses(user_id, expense_date DESC, id DESC)`, `income(user_id, received_date DESC, id DESC)`) and all FK covering indexes (`idx_bank_statements_account_id`, `idx_expenses_account_id`, `idx_income_account_id`, `idx_canonical_transactions_account_id`, `idx_bond_transactions_*`, `idx_statement_password_hints_account_id`).
4. **Zero-Scan Index Preservation Policy:** Production's `41` non-unique zero-scan indexes (`pg_stat_user_indexes`) are all FK/cron/worker/audit indexes retained intentionally and never blindly dropped. Partitioning is deferred until table volume justifies range partitioning on `canonical_transactions` or `financial_audit_logs`.
