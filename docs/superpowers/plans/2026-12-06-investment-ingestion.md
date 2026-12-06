# Hybrid Investment Ingestion & Reconciliation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a 100% free hybrid investment ingestion system for Stocks, Mutual Funds, and Bonds combining CAMS/KFintech CAS PDFs, NSDL/CDSL e-CAS PDFs, Broker CSVs, Gmail auto-sync, and ISIN+demat reconciliation with live Zerodha API sync.

**Architecture:** Mirror `calculation_engine/bank_ingestion/` with a new pure-`pymupdf` + stdlib `csv` module `calculation_engine/investment_ingestion/` exposed via FastAPI (`/api/py/investments/parse-statement`) and hooked into Gmail discovery (`gmail_service.py`). Persist parsed statements, holdings, and deduped transactions atomically through a `service_role` Postgres RPC (`fn_ingest_investment_statement_atomic`) keyed by `(isin, demat_account)` / `(scheme_code, folio_number)`, enriched via free AMFI/Yahoo/bond directory feeds and surfaced through upload modals in Stocks, Mutual Funds, and Bonds.

**Tech Stack:** Python 3.12 (`pymupdf>=1.24.0`, `pydantic>=2.10.0`, `fastapi`, stdlib `csv`/`hashlib`/`decimal`), Next.js 16 App Router, TypeScript, Supabase Postgres (RLS + `SECURITY DEFINER` RPCs), Vitest, Pytest.

**Spec:** `docs/superpowers/specs/2026-12-06-investment-ingestion-design.md`

## Global Constraints

- **100% Free Stack:** Zero paid APIs or commercial services; only `pymupdf>=1.24.0` (already in `requirements.txt`), Python stdlib, free AMFI (`api.mfapi.in`), free `stockQuote.ts` / `bondDirectory.ts`, existing Gmail OAuth, and optional Zerodha API.
- **No Serverless Bloat:** Do not add `pdfminer.six`, `pandas`, or `scipy` to `requirements.txt`.
- **Upload & PDF Bounds:** `MAX_PDF_PAGES = 250` (`pdf_decryptor.py`); 3.2 MB Vercel direct proxy cap / 10 MB direct Python cap.
- **Security & Provenance:** Strict `user_id` RLS, zero plaintext PAN/password logging, `service_role`-only execution for signed `RTA_VERIFIED` MF provenance (`trg_guard_mf_provenance`).
- **Idempotency:** SHA-256 `file_hash` on `investment_statements` and deterministic `dedup_hash` on all investment transaction tables.

## Review Focus

- **Overlapping monthly CAS PDFs with identical same-day SIP/trades:** Deterministic `dedup_hash` with intra-file occurrence index prevents duplicate transaction rows across consecutive monthly imports.
- **Same ISIN held in two demat accounts (Zerodha + Groww):** `demat_account` included in unique constraints and Zerodha cleanup scoped to `source = 'zerodha_api'` so Zerodha sync never overwrites or deletes Groww/CAS rows.
- **Password-locked NSDL/CDSL/CAMS PDFs:** Reuses `pdf_decryptor` with PAN/DOB/user hints and surfaces `PASSWORD_REQUIRED` / `PASSWORD_INCORRECT` with CAS-specific `format_hint` for `StatementPasswordModal`.
- **Family member's CAS PDF arriving in shared Gmail inbox:** Gmail auto-sync checks `pan_masked` against the user's saved PAN and skips mismatched-PAN files (`SKIPPED_PAN_MISMATCH`).
- **Corporate actions (`BONUS`, `SPLIT`, `DIVIDEND`) & `0`-qty exited holdings:** DB `CHECK` constraints permit `quantity >= 0` and corporate action types; FIFO engine treats `BONUS` as 0-cost lot, `SPLIT` as ratio adjustment, and `DIVIDEND` as non-inventory income/XIRR.

---

### Task 1: Investment Ingestion Models & Registry Scaffolding

**Files:**
- Create: `calculation_engine/investment_ingestion/__init__.py`
- Create: `calculation_engine/investment_ingestion/models.py`
- Create: `calculation_engine/investment_ingestion/parser_registry.py`
- Test: `calculation_engine/testing/unit_tests/test_investment_ingestion_models.py`

**Interfaces:**
- Consumes: `calculation_engine.bank_ingestion.pdf_decryptor` (`compute_file_hash`, `open_pdf_document`, `prioritize_passwords_by_hint`, `PasswordRequiredError`, `PasswordIncorrectError`, `CorruptedPdfError`, `UnsupportedEncryptionError`)
- Produces: `ParsedInvestmentHolding`, `ParsedInvestmentTransaction`, `InvestmentStatementParseResult`, `investment_parser_registry.parse_statement(...)`

- [ ] **Step 1: Write failing tests for canonical models, `dedup_hash` determinism, and encrypted PDF error propagation**
  - `test_investment_parse_result_models`: validates `STOCK`, `MUTUAL_FUND`, and `BOND` holding/transaction serialization and `Decimal`/float bounds.
  - `test_password_required_surfaces_cas_format_hint`: passes an encrypted PDF bytes fixture with no password and asserts `error_code == "PASSWORD_REQUIRED"` and CAS `format_hint`.
- [ ] **Step 2: Run pytest to verify failure**
  - Run: `python -m pytest calculation_engine/testing/unit_tests/test_investment_ingestion_models.py -v`
  - Expected: `ModuleNotFoundError` for `calculation_engine.investment_ingestion`.
- [ ] **Step 3: Implement `models.py`, `__init__.py`, and `parser_registry.py`**
  - Define Pydantic models (`AssetClass`, `StatementSource`, `ParsedInvestmentHolding`, `ParsedInvestmentTransaction`, `InvestmentStatementParseResult`) and `InvestmentParserRegistry` mirroring `bank_ingestion/parser_registry.py` with base adapter interface (`BaseInvestmentAdapter`).
- [ ] **Step 4: Run pytest to verify pass**
  - Run: `python -m pytest calculation_engine/testing/unit_tests/test_investment_ingestion_models.py -v`
  - Expected: PASS.

---

### Task 2: CAMS / KFintech / MFCentral CAS PDF Adapter

**Files:**
- Create: `calculation_engine/investment_ingestion/cas_cams_adapter.py`
- Modify: `calculation_engine/investment_ingestion/parser_registry.py` (register `CamsCasAdapter`)
- Test: `calculation_engine/testing/unit_tests/test_cas_cams_adapter.py`

**Interfaces:**
- Consumes: `BaseInvestmentAdapter`, `ParsedInvestmentHolding`, `ParsedInvestmentTransaction`, `InvestmentStatementParseResult`
- Produces: `CamsCasAdapter.can_parse(text, filename) -> bool`, `CamsCasAdapter.parse(...) -> InvestmentStatementParseResult`

- [ ] **Step 1: Write failing unit tests with synthetic CAMS/KFintech CAS text/PDF fixtures**
  - `test_cams_cas_extracts_folios_isin_holdings_and_transactions`: covers multi-folio MF statement with `SIP`, `BUY`, `SELL`, `SWITCH_IN`, `SWITCH_OUT`, `Stamp Duty`, `DIVIDEND`, masked PAN (`ABCDE1234F` -> `ABCDE****F` or extracted PAN), and closing unit/cost/market value.
  - `test_cams_cas_same_day_duplicate_sips_preserve_distinct_occurrence_hashes`: verifies two identical-amount SIPs on the same date get distinct intra-file occurrence indexes.
- [ ] **Step 2: Run pytest to verify failure**
  - Run: `python -m pytest calculation_engine/testing/unit_tests/test_cas_cams_adapter.py -v`
  - Expected: FAIL.
- [ ] **Step 3: Implement `CamsCasAdapter` in `cas_cams_adapter.py` and register in `parser_registry.py`**
  - Extract period dates, masked PAN, folio headers, scheme name + ISIN (`INF[A-Z0-9]{9}`), transaction rows, stamp duty attachment, and closing summary; normalize Indian number formatting.
- [ ] **Step 4: Run pytest to verify pass**
  - Run: `python -m pytest calculation_engine/testing/unit_tests/test_cas_cams_adapter.py -v`
  - Expected: PASS.

---

### Task 3: NSDL / CDSL e-CAS Depository PDF Adapter

**Files:**
- Create: `calculation_engine/investment_ingestion/cas_depository_adapter.py`
- Modify: `calculation_engine/investment_ingestion/parser_registry.py` (register `DepositoryCasAdapter`)
- Test: `calculation_engine/testing/unit_tests/test_cas_depository_adapter.py`

**Interfaces:**
- Consumes: `BaseInvestmentAdapter`, `models.py`
- Produces: `DepositoryCasAdapter.can_parse(text, filename) -> bool`, `DepositoryCasAdapter.parse(...) -> InvestmentStatementParseResult`

- [ ] **Step 1: Write failing unit tests with synthetic NSDL & CDSL e-CAS PDF fixtures**
  - `test_nsdl_ecas_extracts_demat_stocks_mfs_and_bonds`: verifies DP ID + Client ID (`demat_account`), multi-broker isolation (two demat accounts holding the same ISIN), `INE...` equity, `INF...` demat MF, `IN00...`/NCD/SGB bonds, and zero-balance exited holdings.
  - `test_cdsl_ecas_extracts_corporate_actions_bonus_split_dividend`: verifies `BONUS`, `SPLIT` (with `split_ratio`), and `DIVIDEND` transaction extraction.
- [ ] **Step 2: Run pytest to verify failure**
  - Run: `python -m pytest calculation_engine/testing/unit_tests/test_cas_depository_adapter.py -v`
  - Expected: FAIL.
- [ ] **Step 3: Implement `DepositoryCasAdapter` in `cas_depository_adapter.py` and register in `parser_registry.py`**
  - Detect NSDL/CDSL headers, parse DP/Client ID sections, classify ISINs/sections into `STOCK`, `MUTUAL_FUND`, or `BOND`, and extract holdings + demat transactions/corporate actions.
- [ ] **Step 4: Run pytest to verify pass**
  - Run: `python -m pytest calculation_engine/testing/unit_tests/test_cas_depository_adapter.py -v`
  - Expected: PASS.

---

### Task 4: Broker CSV Adapter & FastAPI Endpoint

**Files:**
- Create: `calculation_engine/investment_ingestion/broker_csv_adapter.py`
- Modify: `calculation_engine/investment_ingestion/parser_registry.py` (register `BrokerCsvAdapter`)
- Modify: `calculation_engine/api/calculation_routes.py` (add `/investments/parse-statement` route)
- Modify: `api/index.py` (verify route mounted under `/api/py/investments/parse-statement`)
- Test: `calculation_engine/testing/unit_tests/test_broker_csv_adapter.py`

**Interfaces:**
- Consumes: `investment_parser_registry`
- Produces: `POST /api/py/investments/parse-statement` accepting `{ file_base64, file_name, passwords?, source_hint? }` -> `InvestmentStatementParseResult`

- [ ] **Step 1: Write failing tests for Zerodha holdings CSV, Zerodha tradebook CSV, Groww CSV, Generic Investment CSV, and FastAPI endpoint auth**
  - `test_zerodha_holdings_and_tradebook_csv`
  - `test_groww_and_generic_investment_csv`
  - `test_fastapi_parse_investment_statement_endpoint`
- [ ] **Step 2: Run pytest to verify failure**
  - Run: `python -m pytest calculation_engine/testing/unit_tests/test_broker_csv_adapter.py -v`
  - Expected: FAIL.
- [ ] **Step 3: Implement `BrokerCsvAdapter` and FastAPI endpoint**
  - Header-signature detection with stdlib `csv.DictReader`; sanitize CSV formula-injection prefixes and validate numeric fields. Mount protected FastAPI endpoint using `verify_auth_dependency`.
- [ ] **Step 4: Run pytest to verify pass**
  - Run: `python -m pytest calculation_engine/testing/unit_tests/test_broker_csv_adapter.py -v`
  - Expected: PASS.

---

### Task 5: Database Migration & Atomic Reconciliation RPC

**Files:**
- Create: `supabase/migrations/20261206120000_investment_ingestion_reconciliation.sql`
- Test: `tests/investmentIngestionSchema.test.ts` (or PGlite SQL verification test matching existing repo tests)

**Interfaces:**
- Produces:
  - Table `public.investment_statements`
  - Columns `gmail_integrations.last_cas_sync_at`, `demat_account`, `isin`, `source`, `dedup_hash`, `statement_id`, `last_synced_at`, `last_statement_date`, `amount`, `split_ratio`
  - Updated unique constraints `(user_id, symbol, exchange, demat_account)` on `stock_holdings` and `(user_id, isin, demat_account)` on `bond_holdings`
  - Expanded `CHECK` constraints on `stock_transactions` and `mutual_fund_transactions`
  - RPC `public.fn_ingest_investment_statement_atomic(...)` (`service_role` guarded)
  - Updated `fn_wipe_user_data` to clear `investment_statements`

- [ ] **Step 1: Write failing PGlite/SQL verification tests for schema constraints, `dedup_hash` idempotency, multi-demat isolation, `RTA_VERIFIED` provenance, and `zerodha_api` freshness guard**
- [ ] **Step 2: Run vitest to verify failure**
  - Run: `npx vitest run tests/investmentIngestionSchema.test.ts`
  - Expected: FAIL.
- [ ] **Step 3: Write migration `20261206120000_investment_ingestion_reconciliation.sql`**
  - Implement all schema updates, RLS policies, indexes, `fn_ingest_investment_statement_atomic`, and `fn_wipe_user_data` cleanup cleanly.
- [ ] **Step 4: Run vitest to verify pass**
  - Run: `npx vitest run tests/investmentIngestionSchema.test.ts`
  - Expected: PASS.

---

### Task 6: Corporate Actions (`BONUS`, `SPLIT`, `DIVIDEND`) in FIFO Tax Engine

**Files:**
- Modify: `src/app/api/v1/analytics/tax/route.ts`
- Modify: `calculation_engine/modules/tax_engine.py`
- Test: `tests/taxCorporateActions.test.ts`
- Test: `calculation_engine/testing/unit_tests/test_tax_engine.py`

**Interfaces:**
- Consumes: `stock_transactions` (`type`, `quantity`, `price`, `amount`, `split_ratio`), `mutual_fund_transactions`
- Produces: Accurate FIFO lots after `BONUS` (0-cost lot) and `SPLIT` (ratio scaling) without `UNMATCHED_SELL_INSUFFICIENT_FIFO_INVENTORY`, while ignoring `DIVIDEND` in share inventory.

- [ ] **Step 1: Write failing tests for `BONUS`, `SPLIT`, and `DIVIDEND` FIFO calculations in both TypeScript and Python tax tests**
- [ ] **Step 2: Run tests to verify failure**
- [ ] **Step 3: Update `processFifoRealized` in `tax/route.ts` and `tax_engine.py` to handle `BONUS`, `SPLIT`, and `DIVIDEND`**
- [ ] **Step 4: Run tests to verify pass**

---

### Task 7: Zerodha Multi-Demat Isolation & ISIN Persistence

**Files:**
- Modify: `src/utils/zerodha.ts`
- Test: `tests/zerodhaReconciliation.test.ts`

**Interfaces:**
- Consumes: `stock_holdings`, `bond_holdings`, `mutual_fund_holdings` updated schema (`demat_account`, `isin`, `source`, `last_synced_at`)
- Produces: Zerodha sync upserts scoped to `demat_account = 'ZERODHA'` and `source = 'zerodha_api'`, persisting `isin` and scoping cleanup strictly to Zerodha-sourced holdings.

- [ ] **Step 1: Write failing test verifying Zerodha sync persists `isin` + `demat_account = 'ZERODHA'` and never deletes Groww/CAS/manual holdings**
- [ ] **Step 2: Run vitest to verify failure**
- [ ] **Step 3: Update `src/utils/zerodha.ts`**
- [ ] **Step 4: Run vitest to verify pass**

---

### Task 8: Gmail CAS Auto-Sync & Family PAN Guard

**Files:**
- Modify: `calculation_engine/bank_ingestion/gmail_service.py`
- Modify: `src/utils/gmail.ts`
- Test: `calculation_engine/testing/unit_tests/test_gmail_cas_ingestion.py`

**Interfaces:**
- Consumes: `investment_parser_registry`, `gmail_integrations.last_cas_sync_at`, `statement_password_hints`, `fn_ingest_investment_statement_atomic`
- Produces: Automated discovery of CAMS/KFintech/NSDL/CDSL CAS emails (365-day initial backfill when `last_cas_sync_at IS NULL`), PAN-mismatch guard (`SKIPPED_PAN_MISMATCH`), and `passwordRequiredStatements` prompting with CAS hints.

- [ ] **Step 1: Write failing tests for CAS email discovery query, `BANK_STATEMENT` vs `INVESTMENT_CAS` routing, 365-day initial backfill, and `SKIPPED_PAN_MISMATCH` family guard**
- [ ] **Step 2: Run pytest to verify failure**
- [ ] **Step 3: Implement Gmail CAS discovery, routing, and PAN guard in `gmail_service.py` and `src/utils/gmail.ts`**
- [ ] **Step 4: Run pytest to verify pass**

---

### Task 9: Next.js Investment Statement Upload API & Free Enrichment

**Files:**
- Create: `src/app/api/v1/investments/statements/upload/route.ts`
- Modify: `src/utils/mutualFundMetadata.ts` (add free `api.mfapi.in` scheme/ISIN resolver helper with in-memory/Redis caching)
- Test: `tests/investmentUploadRoute.test.ts`

**Interfaces:**
- Consumes: `/api/py/investments/parse-statement`, `fetchUserPasswordCandidates`, `mutualFundMetadata.ts`, `bondDirectory.ts`, `stockQuote.ts`, `fn_ingest_investment_statement_atomic`, `invalidateUserCaches`
- Produces: `POST /api/v1/investments/statements/upload` returning structured counts (`holdingsAdded`, `holdingsUpdated`, `transactionsImported`, `duplicatesSkipped`, `sourceType`, or `422 PASSWORD_REQUIRED`)

- [ ] **Step 1: Write failing tests for upload validation, password-required `422` response, free AMFI/Bond enrichment, and atomic RPC invocation**
- [ ] **Step 2: Run vitest to verify failure**
- [ ] **Step 3: Implement `src/app/api/v1/investments/statements/upload/route.ts` and free enrichment helpers**
- [ ] **Step 4: Run vitest to verify pass**

---

### Task 10: Frontend Upload Modal, Exited Holdings Filter & End-to-End Verification

**Files:**
- Create: `src/components/InvestmentStatementUploadModal.tsx`
- Modify: `src/components/StocksSection.tsx`
- Modify: `src/components/MutualFundsSection.tsx`
- Modify: `src/components/BondsSection.tsx`
- Modify: `src/components/SettingsSection.tsx`

**Interfaces:**
- Consumes: `POST /api/v1/investments/statements/upload`, `StatementPasswordModal`
- Produces: "Import Statement / CSV" buttons across Stocks, Mutual Funds, and Bonds; "Show Exited (0 qty)" toggle; updated Gmail sync card copy mentioning CAS + PAN decryption.

- [ ] **Step 1: Create `InvestmentStatementUploadModal.tsx` with PDF/CSV drag-and-drop, password prompt handling, and import summary**
- [ ] **Step 2: Wire modal + "Exited (0 qty)" toggle into `StocksSection.tsx`, `MutualFundsSection.tsx`, and `BondsSection.tsx`, and update Gmail CAS copy in `SettingsSection.tsx`**
- [ ] **Step 3: Run full verification suite**
  - Run: `python -m pytest -q`
  - Run: `npm test`
  - Run: `npm run typecheck`
  - Run: `npm run build`
  - Expected: All tests, typecheck, and Next.js production build pass with zero errors.
