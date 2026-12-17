# Data Ingestion, Statement Reconciliation & Classification Audit

**Scope:** Bank PDF/CSV/Excel adapters (`calculation_engine/bank_ingestion/*`), Gmail Sync (`gmail_service.py`, `src/utils/gmail.ts`), Investment Statement adapters (`cas_cams_adapter.py`, `broker_csv_adapter.py`), UPI & Merchant Classification (`classifier.py`, `upi_parser.py`, `src/utils/{expenseParser,statementEnricher}.ts`), Transfer Matching (`transfer_matcher.py`, `src/utils/transfers.ts`), and Atomic Ingestion RPCs (`supabase/migrations/*`).

---

## 1. Bank Statement Ingestion Audit

### Confirmed Parser & Validation Deficiencies Remediated
1. **SBI Adapter (`calculation_engine/bank_ingestion/sbi_adapter.py`)**:
   - Extracted explicit opening and closing balances in table and vertical PDF modes so reconciliation validates statement metadata directly instead of relying solely on inferred chain ends.
   - Expanded vertical footer stop keywords to prevent footer disclaimers from polling into trailing narrations.
   - Removed a false `bal == amt` `dir_conf=1.0` shortcut that falsely marked ambiguous row-0 directions as high confidence.
2. **Base Adapter Reconciliation Gate (`calculation_engine/bank_ingestion/base_adapter.py`)**:
   - Prevented `UNVERIFIED` row-0 guesses with confidence `< 0.95` from upgrading a statement to `RUNNING_BALANCE_CHAIN` / `VALIDATED`. Statements lacking verified opening/closing balances or chain continuity stay flagged for manual review (`REVIEW_REQUIRED` / `DISCREPANCY`).
3. **Generic PDF, CSV Decoding & Indian Bank Adapters (`generic_pdf_adapter.py`, `generic_csv_adapter.py`, `indian_bank_adapter.py`)**:
   - Replaced silent `errors="replace"` CSV decoding in `GenericCsvBankAdapter` with strict `utf-8-sig` -> BOM-guarded `utf-16` -> `cp1252` fallback (`_decode_csv_bytes`) and NUL-byte rejection (`CSV_ENCODING_ERROR`), always preserving exact original bytes (`original_bytes_b64`) in `raw_metadata` across both successes and failures (`_build_empty_failure`), while flagging `U+FFFD` / control-character narrations (`corrupted_narration`, `requires_review=True`) across running-balance confirmation.
   - Tracked `has_leading_date` properly and accepted 2-token wrapped lines (`len(tokens) < 2`) cleanly; added `SALARY`, `DIVIDEND`, `INTEREST`, and `REFUND` credit direction cues in `_finalize_generic_tx`.
   - Preserved `amt_dir_marker` when `len(numeric_tokens) == 1` in Indian Bank PDFs so trailing balance `CR` labels never overwrite a transaction amount's own `DR`/`CR` marker.
4. **Explicit Reported Zero vs Missing Totals (`models.py`, `statement_validator.py`, `base_adapter.py`)**:
   - Changed `StatementMetadata.total_credits`/`total_debits` defaults from `Decimal("0.00")` to `None` alongside synced `reported_total_credits`/`reported_total_debits`, removed falsy `or Decimal("0.00")` coercion in `finalize_statement_parse`, and enforced transaction-sum checks in `validate_statement_math` whenever reported totals are not `None` (including explicit `Decimal("0.00")`).
5. **Atomic Bank Ingestion & Re-Ingestion (`supabase/migrations/20261217000004_forensic_audit_remediations.sql`)**:
   - Updated both `fn_ingest_bank_statement_atomic` and `fn_ingest_bank_statement_atomic_pre_period_guard` so `REFUND` credit entries never insert phantom entries into `public.income`, and previously `DISCREPANCY` / `REVIEW_REQUIRED` statements can be atomically re-ingested when re-parsed with an upgraded parser or a `RECONCILED` payload.

### Source Provenance Preserved
Imported bank transactions retain `original_narration`, `normalized_narration`, `transaction_reference`, `parser_name`, `parser_version`, `extraction_confidence`, `validation_status`, `reconciliation_status`, and statement period metadata.

---

## 2. Investment Statement Ingestion Audit

1. **CAS/CAMS Classification Order (`calculation_engine/investment_ingestion/cas_cams_adapter.py`)**:
   - Fixed `_classify_mf_tx` to check `redemption`, `redeem`, `swp`, `withdrawal`, `reversal`, and negative units/amounts **before** `systematic`/`sip` keywords so `"Systematic Withdrawal Plan (SWP) Redemption"` is never misclassified as an inflow/SIP purchase.
2. **Broker CSV Parsing & Switches (`calculation_engine/investment_ingestion/broker_csv_adapter.py`)**:
   - Added missing `import re` and fixed `_parse_iso_or_cas_date` trailing time trimming so space-separated month dates like `"20 Jan 2025"` parse properly.
   - Mapped Groww and generic CSV `"Switch Out"` -> `"SWITCH_OUT"` and `"Switch In"` -> `"SWITCH_IN"` consistently, and added support for underscored column names (`scheme_name`, `stock_name`, `folio_number`, `execution_date`, `order_type`).
3. **PAN Verification & Quarantine Approval (`investments/statements/upload/route.ts`, `20261217000004`)**:
   - Upload route checks PAN match whenever `isCasSource || Boolean(parsedResult?.pan_masked)` (covering Zerodha/CAMS/NSDL/CDSL PDFs).
   - Updated `fn_ingest_investment_statement_atomic` and `fn_approve_quarantined_investment_statement` so stale `QUARANTINED` statements can be safely re-ingested/resolved and status transitions persist cleanly.

---

## 3. UPI Parsing, Classification & Gmail Dedup Audit

1. **UPI Slash Handling & Narration Semantics (`upi_parser.py`, `classifier.py`)**:
   - Preserved `"M/S"` merchant honorifics across `/` tokenization in `parse_upi_narration`.
   - Placed compound category cues (`HOTEL STAY`, `BAR AND RESTAURANT`, `OFFICE RENT`, `PET CARE`/`PET SHOP`, `BOOK STORE`) before broad heuristics in `classifier.py` and gated Step 12 heuristic rules behind `direction == "DEBIT"` so credits are not misclassified as spend.
2. **TypeScript Word-Boundary Anchoring & P2P Guard (`expenseParser.ts`, `statementEnricher.ts`)**:
   - Anchored all alphanumeric single-word keywords in `COMPILED_CATEGORY_RULES` with `\b...\b`, eliminating false positives such as `"Giftson"` -> Gifts or `"Represented"` -> Rent.
   - Prevented `resolveDeterministicLocalEnrichment` from running `inferExpenseCategory` on explicit P2P inputs lacking strong merchant signals, keeping ambiguous person-to-person transfers flagged for review rather than guessed as merchant expenses.
3. **Multi-Merchant Gmail Dedup & Sync State (`canonicalLedgerSync.ts`, `gmail.ts`, `gmail_service.py`)**:
   - Added `hasConflictingMerchantSignals` checks in unlinked expense/Gmail alert deduplication so distinct same-day, same-amount merchants (e.g., Uber ₹500 vs Swiggy ₹500) are not collapsed, while single-sided alerts without merchant metadata still deduplicate safely.
   - Keyed `priorJobStates` by normalized filename + `attachmentId` and persisted `pySkippedPanMismatch` alongside Python `attachment_id` and `email_metadata`.

---

## 4. Internal Transfer Matching Audit

- **Synchronized Reference Conflict Guard**: `evaluate_transfer_evidence` (`calculation_engine/intelligence/transfer_matcher.py`), `evaluateTransferEvidence` (`src/utils/transfers.ts`), and `public.fn_reconcile_internal_transfers` (`supabase/migrations/20261217000004_forensic_audit_remediations.sql`) now immediately reject candidate debit/credit transfer pairs whenever both carry normalized >=6-character `transaction_reference` strings that differ.
- **Verification**: Covered by `test_transfer_matcher_rejects_mismatched_references`, `tests/transfersReconciliation.test.ts` (9 passed), `tests/canonicalLedgerSync.test.ts` (4 passed), `tests/forensicAuditRegressions20261217.test.ts`, and `test_golden_statements.py` (21 passed).
