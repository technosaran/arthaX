# ArthaX — Canonical Ledger & Provenance Design

**Updated:** 2026-12-18  
**Architecture Status:** Hybrid Atomic Ledger (`canonical_transactions` + `expenses`/`income`/`transfers` + `financial_audit_logs`)

---

## 1. Ledger Layer Separation (Actual Implementation)

ArthaX separates statement provenance from user-facing ledger tables without forcing artificial double-entry rows onto equity/MF lots:
1. **Raw Imported Artifact:** `bank_statements` (`file_hash`, `bank_name`, `opening_balance`, `closing_balance`, `reconciliation_tier`, `import_eligible`, `statement_source`). Raw uploaded PDFs are streamed/parsed without unsafe disk persistence; `investment_statements` retains parsed JSON payloads for approval-gated investment imports (`approve/route.ts`).
2. **Normalized Source & Provenance Ledger:** `canonical_transactions` stores per-row extracted narration (`original_narration`, `normalized_narration`), channel, RRN/reference, direction confidence, balance after transaction, deterministic `dedup_hash`, and `user_overridden` flag.
3. **Domain Accounting Entries:** Non-transfer items synchronize idempotently via [canonicalLedgerSync.ts](file:///c:/Users/saran/Desktop/arthaX/src/utils/canonicalLedgerSync.ts) into `expenses` and `income` (linked via partial unique index `canonical_transaction_id`), while matched self-transfers populate `transfers` without creating spurious income/expense totals.
4. **Immutable Mutation Audit Log:** `financial_audit_logs` (`20261127000000_database_idempotency_outbox_and_provenance.sql`) records atomic RPC delta transitions (`delta_amount`, `old_state`, `new_state`, `action`) on `fn_record_*_atomic`, `fn_update_*_atomic`, and `fn_delete_*_atomic`.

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
    Manual -->|"Appends Before/After JSONB"| AuditLog[("financial_audit_logs")]
```

---

## 3. Accounting Invariants & Identified Gaps

- **Enforced Invariants (Implemented):**
  - **Balance Conservation:** `fn_record_expense_atomic`, `fn_update_expense_atomic`, `fn_delete_expense_atomic`, `fn_record_income_atomic`, `fn_delete_income_atomic`, and `fn_record_transfer_atomic` adjust `accounts.balance` atomically in the same PostgreSQL transaction (`FOR UPDATE` row ordering prevents AB-BA deadlocks).
  - **Refund & Reclassification Safety:** User manual corrections (`user_overridden = true`) survive automatic re-classification runs (`/api/v1/transactions/reclassify`).
  - **Duplicate Prevention:** Server-side SQL SHA-256 `dedup_hash` (`20261130000011`) + partial unique indexes + same-period balance conflict guard (`20261130000013`) prevent duplicate statement ingestion.
- **Explicit Audit Finding & Target Enhancement (Partially Implemented -> Proposed Incremental):**
  - Direct user edits via `fn_update_expense_atomic` mutate `expenses` row amount/category in place while logging `old_state`/`new_state` in `financial_audit_logs`. For immutable GL-style reporting, `reversal` / `adjustment` rows are supported logically via `financial_audit_logs` + `exclude_from_cashflow` / `refund_amount` semantics; introducing a dedicated immutable `transaction_revisions` view/table if regulatory audit exports are added in P3 is straightforward without breaking current tables.
