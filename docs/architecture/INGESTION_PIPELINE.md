# ArthaX — Statement Ingestion & Parser Pipeline

**Updated:** 2026-12-18  
**Scope:** Bank Statements (`SBI`, `HDFC`, `ICICI`, `Axis`, `Kotak`, `Indian Bank`, Generic CSV/PDF) & Investment Statements (`CAMS/KFintech CAS`, `NSDL/CDSL`, `Zerodha/Groww CSV`)

---

## 1. Standardized Multi-Gate Ingestion Pipeline (Implemented)

```mermaid
flowchart TD
    Upload["POST /api/v1/statements/upload or /investments/statements/upload"] --> Validate["uploadValidation.ts (Extension, Magic Bytes, <=10MB, Safe Bounds)"]
    Validate --> Idem["Idempotency Check (SHA-256 File Hash & User Scope)"]
    Idem --> PyGate["Python FastAPI Parser Endpoint"]
    PyGate --> Decrypt["pdf_decryptor.py (AES-256 Password Candidates & Hint Ordering)"]
    Decrypt --> Identify["detect_bank_name_from_text() (Header-Weighted Scoring)"]
    Identify --> Extract["Adapter Parsing (PDF Table + Visual Line + Multi-Page Continuation Guard)"]
    Extract --> Scanned{"Embedded Text < 30 chars?"}
    Scanned -->|Yes| OCR["OCR Engine / Render Tesseract Fallback + ocr_page_confidences"]
    Scanned -->|No| Score
    OCR --> Score["parser_registry._score_candidate() (Math + Bank Match + Completeness - Duplicates)"]
    Score --> MathGate["statement_validator.py (Opening + Credits - Debits == Closing)"]
    MathGate -->|"import_eligible = true"| AtomicSQL["fn_ingest_bank_statement_atomic (RECONCILED / VALIDATED_CHAIN)"]
    MathGate -->|"Discrepancy / Missing Open Bal"| Quarantine["Persist Quarantined Metadata (0 Ledger/Balance Writes)"]
    AtomicSQL --> Classify["intelligence/classifier.py (UPI P2P/P2M, Internal Transfer, Refund, Fee)"]
```

---

## 2. Safeguards & Recent Hardening (2026-12-18)

1. **Counterparty IFSC Hijack Fix (`generic_pdf_adapter.py`):** `detect_bank_name_from_text()` weights first-15 header lines (`+120` strong phrase) above body counterparty IFSC mentions (`+15`), stopping incoming `NEFT CR-HDFC0000123` rows on Kotak/SBI/Axis statements from routing to the wrong bank adapter.
2. **Multi-Page & Closing Footer Termination (`sbi_adapter.py` + sibling adapters):** Continuation loops flush active rows cleanly before `CLOSING BALANCE`, `STATEMENT SUMMARY`, repeated table headers, and `PAGE X OF Y` footers so final page rows are never truncated.
3. **Multi-Factor Candidate Ranking (`parser_registry.py`):** `_score_candidate()` ranks by reconciliation validity (`+1000`), bank alignment (`+80`), completeness & direction confidence, date coverage, duplicate penalty (`-40/dup`), and OCR confidence, demoting raw row count (`* 0.05`) strictly to a final tie-breaker.
4. **Resource Exhaustion Guardrails:** `MAX_CSV_ROWS = 50_000`, `4`-page / `110` DPI cap on `gemini_pdf_fallback.py`, MuPDF C-heap release (`release_pdf_memory()` in `finally`), and explicit `SCANNED_PDF_OCR_UNAVAILABLE` propagation when serverless Vercel lacks Tesseract.
5. **Golden Corpus Verification:** `61/61` tests passing across `test_golden_statements.py`, `test_cas_cams_adapter.py`, `test_all_bank_adapters.py`, and `test_bank_adapters_hardened.py` (covering multi-page Kotak/Indian Bank/SBI PDFs, CAMS CAS `SWITCH_OUT`/`SWITCH_IN` cost basis, same-day distinct RRNs, corrupt PDFs, and wrong passwords).
