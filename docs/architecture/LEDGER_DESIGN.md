# ArthaX — Canonical Ledger & Provenance Design

**Updated:** 2026-12-18  
**Architecture Status:** Hybrid Atomic Ledger (`canonical_transactions` + `expenses`/`income`/`transfers` + append-only `transaction_revisions` + `financial_audit_logs`)

---

## 1. Ledger Layer Separation (Actual Implementation)

ArthaX separates statement provenance from user-facing ledger tables without forcing artificial double-entry rows onto equity/MF lots:
1. **Raw Imported Artifact:** `bank_statements` (`file_hash`, `bank_name`, `opening_balance`, `closing_balance`, `reconciliation_tier`, `import_eligible`, `statement_source`). Raw uploaded PDFs are streamed/parsed without unsafe disk persistence; `investment_statements` retains parsed JSON payloads for approval-gated investment imports (`approve/route.ts`).
2. **Normalized Source & Provenance Ledger:** `canonical_transactions` stores per-row extracted narration (`original_narration`, `normalized_narration`), channel, RRN/reference, direction confidence, balance after transaction, deterministic `dedup_hash`, and `user_overridden` flag.
3. **Domain Accounting Entries:** Non-transfer items synchronize idempotently via [canonicalLedgerSync.ts](file:///c:/Users/saran/Desktop/arthaX/src/utils/canonicalLedgerSync.ts) into `expenses` and `income` (linked via partial unique index `canonical_transaction_id`), while matched self-transfers populate `transfers` without creating spurious income/expense totals.
4. **Immutable Transaction Revision Events (`transaction_revisions`, `20261218000003` + `20261218000004`):** Additive append-only revision ledger triggered on `expenses` and `income` (`ORIGINAL_RECORDED`, `USER_ADJUSTMENT`, `RECLASSIFICATION`, `DELETION_REVERSAL`), capturing `previous_amount`, `new_amount`, `delta_amount`, and full before/after JSONB snapshots. Serialized against concurrent `READ COMMITTED` sequence races via `pg_advisory_xact_lock(hashtext('txrev:' || v_entity_type), hashtext(v_entity_id::text))` (`20261218000004`), protected by RLS (`SELECT` only for `(select auth.uid())::text = user_id`), and locked via `BEFORE UPDATE OR DELETE` trigger `fn_block_transaction_revision_mutation()`.
5. **Canonical Source Immutability Guard (`fn_guard_canonical_source_immutability`, `20261218000003`):** `BEFORE UPDATE` trigger on `canonical_transactions` blocks silent mutation of imported source fields (`amount`, `direction`, `transaction_date`, `original_narration`, `statement_id`, `dedup_hash`) while continuing to allow non-destructive enrichment/classification edits (`category`, `user_overridden`, `is_transfer`). Opt-in break-glass overrides require `SET LOCAL arthax.allow_source_repair = '1'`.
6. **Immutable Mutation Audit Log:** `financial_audit_logs` (`20261127000000_database_idempotency_outbox_and_provenance.sql`) records atomic RPC delta transitions (`delta_amount`, `old_state`, `new_state`, `action`) on `fn_record_*_atomic`, `fn_update_*_atomic`, and `fn_delete_*_atomic`.

---

## 2. Transaction & Mutation Lifecycle Diagram

```mermaid
flowchart LR
    Source["Bank PDF / CSV or Manual Entry"] -->|"fn_ingest_bank_statement_atomic"| Canon[("canonical_transactions (dedup_hash unique)")]
    Canon -->|"is_transfer = false"| LedgerSync["canonicalLedgerSync.ts"]
    Canon -->|"is_transfer = true"| Transfers[("transfers + fn_reconcile_internal_transfers")]
    LedgerSync -->|"Partial Unique Index"| ExpInc[("expenses & income (canonical_transaction_id)")]
    Manual["Manual Edit / Reversal / Delete (/api/v1/transactions)"] -->|"Row-Locked RPC (FOR UPDATE)"| ExpInc
    ExpInc -->|"Atomic Delta Trigger/RPC"| Accounts[("accounts.balance")]
    ExpInc -->|"AFTER INSERT/UPDATE/DELETE Trigger"| TxRevisions[("transaction_revisions (Append-Only)")]
    Canon -->|"BEFORE UPDATE Guard"| SourceLock["Immutable Source Fields"]
    Manual -->|"Appends Before/After JSONB"| AuditLog[("financial_audit_logs")]
```

---

## 3. Accounting Invariants & Identified Gaps

- **Enforced Invariants (Implemented):**
  - **Balance Conservation:** `fn_record_expense_atomic`, `fn_update_expense_atomic`, `fn_delete_expense_atomic`, `fn_record_income_atomic`, `fn_delete_income_atomic`, and `fn_record_transfer_atomic` adjust `accounts.balance` atomically in the same PostgreSQL transaction (`FOR UPDATE` row ordering prevents AB-BA deadlocks).
  - **Refund & Reclassification Safety:** User manual corrections (`user_overridden = true`) survive automatic re-classification runs (`/api/v1/transactions/reclassify`).
  - **Duplicate Prevention:** Server-side SQL SHA-256 `dedup_hash` (`20261130000011`) + partial unique indexes + same-period balance conflict guard (`20261130000013`) prevent duplicate statement ingestion.
- **Immutable Source & Append-Only Revision Guarantees (Implemented in `20261218000003`):**
  - Imported `canonical_transactions` source fields (`amount`, `direction`, `transaction_date`, `original_narration`, `statement_id`, `dedup_hash`) are trigger-locked against silent `UPDATE` mutations (`ERCODE 42501`), isolating bank-imported ground truth from category/transfer enrichment.
  - Every `expenses`/`income` insert, adjustment, reclassification, or deletion emits an immutable `transaction_revisions` event row while keeping existing user workflows fast and non-breaking. Direct `UPDATE`/`DELETE` attempts against `transaction_revisions` fail unconditionally at both RLS and trigger levels.
