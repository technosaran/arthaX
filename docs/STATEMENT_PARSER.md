# ArthaX — Statement Ingestion & Transaction Classification

**Updated:** 2026-12-19  
**Backend Python Ingestion:** `calculation_engine/bank_ingestion/`, `calculation_engine/investment_ingestion/`, `calculation_engine/intelligence/`  
**Next.js Bridge & Routes:** `src/lib/backend/pythonStatementBridge.ts`, `src/app/api/v1/statements/*`, `src/app/api/v1/investments/statements/*`

---

## 1. Supported Formats & Adapters

- **Bank Statement Parsers (`calculation_engine/bank_ingestion/`):**
  - Bank-specific CSV/PDF adapters: **SBI** (`sbi_adapter.py`), **HDFC** (`hdfc_adapter.py`), **ICICI** (`icici_adapter.py`), **Axis** (`axis_adapter.py`), **Kotak** (`kotak_adapter.py`), **Indian Bank** (`indian_bank_adapter.py`).
  - Generic fallbacks: `generic_csv_adapter.py` (supports `,`/`;` delimiters and UTF-8/CP1252) and `generic_pdf_adapter.py` (header-weighted bank scoring to prevent counterparty IFSC codes from hijacking bank detection; newest-first normalization; Tesseract OCR + bounded Gemini fallback).
  - Password decryption: AES-256 PDF unlocking (`pdf_decryptor.py`) driven by user-configured hints (`statement_password_hints` encrypted via `enc:v1` AES-256-GCM) with prompt feedback when locked or incorrect.
- **Investment / Broker Parsers (`calculation_engine/investment_ingestion/`):**
  - **CAMS / KFintech CAS PDFs** (`cas_cams_adapter.py`, including Equity/Liquid `SWITCH_OUT` -> `SWITCH_IN` cost-basis carryover).
  - **NSDL / CDSL Depository CAS** (`cas_depository_adapter.py`).
  - **Broker CSVs & Zerodha Tax/Tradebooks** (`broker_csv_adapter.py`, `zerodha_pdf_adapter.py`).
  - Enforces ISO-6166 ISIN check-digit validation, masked PAN extraction, strict Indian decimal parsing, negative-quantity rejection, and CSV formula sanitization.

---

## 2. Candidate Scoring, Classification & Duplicate Protection

- **Multi-Factor Candidate Selection (`parser_registry.py`):** `_score_candidate()` ranks candidate parsers by reconciliation status & discrepancy magnitude (`+1000` reconciled vs penalties), header bank match (`+80`), direction/narration/balance completeness, period coverage, intra-statement duplicate penalty (`-40`), OCR confidence, and count tie-breaker.
- **Transaction Classification (`upi_parser.py`, `classifier.py`, `transfer_matcher.py`):**
  - Distinguishes personal income, personal expenses, P2M UPI merchants, bank fees/taxes, ATM withdrawals, refunds/reversals (not misbooked as salary/income), credit-card bills, EMIs/SIPs, family transfers (`familyMatcher.ts`), and own-account internal transfers (`match_internal_transfers`).
  - Emits confidence scores and `classification_reason`; supports user rules (`POST /api/v1/transactions/rules`) and reclassification (`/api/v1/transactions/reclassify`) preserved via canonical ledger lineage.
- **Deterministic Deduplication:** Computes `dedup_hash` in SQL (`fn_ingest_bank_statement_atomic`) anchored to the resolved account UUID and transaction fingerprint (date, direction, amount, normalized narration/reference, occurrence index so legitimate identical same-day transactions are retained).

---

## 3. Reconciliation Import Gate & Upload Security

- **Checksum Balance Gate (`statement_validator.py`):** Verifies `Opening Balance + Total Credits - Total Debits == Closing Balance` within `0.01` INR tolerance. Unreconciled or missing-opening-balance files quarantine cleanly as `REVIEW_REQUIRED` or `DISCREPANCY` without touching `accounts`, `expenses`, `income`, or `ledger_entries`.
- **Upload Security:**
  - Enforces authenticated user session, fail-closed rate limiting, MIME/extension & magic-byte validation (`uploadValidation.ts`), safe filename/path handling (no unsanitized filesystem writes), temporary buffer cleanup, `3.2MB` Vercel Serverless payload ceiling (Render `10MB` JSON transport ceiling), and user-scoped storage/tables (`bank_statements`).
  - Scanned PDFs on runtimes lacking Tesseract return explicit `422 SCANNED_PDF_OCR_UNAVAILABLE` guidance (`core-journeys.spec.ts` E2E verified).
- **Regression Coverage:** `61+` dedicated parser tests in `test_golden_statements.py`, `test_all_bank_adapters.py`, `test_bank_adapters_hardened.py`, `test_cas_cams_adapter.py`, `test_cas_depository_adapter.py`, `test_broker_csv_adapter.py`, and `test_pdf_security_hardening.py`.
