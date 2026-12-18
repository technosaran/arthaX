# ArthaX — Statement & Investment Parser Accuracy Report

**Audit Date:** 2026-12-18  
**Scope:** Bank Adapters (SBI, HDFC, ICICI, Axis, Kotak, Indian Bank, Generic PDF, Generic CSV), PDF Decryptor, OCR/Gemini Fallback, UPI/Bank Transfer Classifier, and Investment/CAS Parsers (`CamsCasAdapter`, `CasDepositoryAdapter`, `BrokerCsvAdapter`).

---

## 1. Ingestion Architecture & Enhancements

1. **Mathematical Reconciliation Import Gate (`statement_validator.py`, `models.py`):**
   - Every bank statement parse must satisfy `Opening Balance + Total Credits - Total Debits == Closing Balance` within `0.01` INR tolerance (and non-zero positive finite transactions inside statement period) before `import_eligible = True` and `status = 'RECONCILED'` / `'VALIDATED_CHAIN'`.
   - Discrepancies or missing opening balances quarantine cleanly as `REVIEW_REQUIRED` or `DISCREPANCY` without touching `accounts`, `expenses`, or `income` in SQL (`fn_ingest_bank_statement_atomic`).

2. **Multi-Factor Candidate Selection (`parser_registry.py` — Fixed 2026-12-18):**
   - Replaced raw transaction-count selection (`len(cand.transactions)`) with `_score_candidate()`, ranking candidates by:
     1. Mathematical reconciliation & discrepancy magnitude (`+1000` if reconciled; `-min(500, discrepancy) - 50 * ambiguous_rows` otherwise)
     2. Bank identification alignment (`+80` match with detected PDF bank / `bank_hint`; `+20` dedicated adapter)
     3. Transaction completeness (`direction_confidence`, narration completeness, balance/reference coverage)
     4. Period date coverage
     5. Duplicate-row penalty (`-40` per intra-statement duplicate fingerprint)
     6. OCR confidence (when scanned)
     7. Transaction count (`* 0.05`, tie-breaker only)

3. **Page-Level OCR Diagnostics (`base_adapter.py`, `generic_pdf_adapter.py` — Enhanced 2026-12-18):**
   - `extract_pdf_text_with_ocr_fallback` now records `ocr_page_confidences` (`page`, `method`, `chars`, `lines`, `confidence`) into `raw_metadata`, preserving per-page extraction quality and explicitly reporting `SCANNED_PDF_OCR_UNAVAILABLE` on serverless runtimes without Tesseract.

4. **UPI & Narration Classification (`upi_parser.py`, `classifier.py`):**
   - Multi-layer waterfall classifies refunds/reversals (not booked as income), bank fees/taxes, ATM cash withdrawals, salary/interest/dividend credits, self/internal transfers, credit-card bills, EMIs, SIPs, known merchants, and UPI P2M/P2P with explainable `classification_reason` and `confidence` scores.

5. **Investment & CAS Parsers (`cas_cams_adapter.py`, `cas_depository_adapter.py`, `broker_csv_adapter.py`):**
   - Enforce ISO-6166 ISIN check-digit validation, masked PAN extraction (`extract_masked_pan_from_text`), strict Indian decimal parsing, negative-quantity rejection, CSV formula sanitization, occurrence-indexed `dedup_hash` assignment, and `SWITCH_OUT` -> `SWITCH_IN` folio/ISIN cost-basis propagation into `PortfolioEngine`.

6. **Header-Weighted Bank Identification & Footer Termination Hardening (`generic_pdf_adapter.py`, `sbi_adapter.py` — Fixed 2026-12-18):**
   - Replaced first-match full-text bank substring matching in `detect_bank_name_from_text()` with header-first (`header_block` 120-point strong-brand weighting vs 15-point counterparty IFSC body match) scoring so counterparty IFSCs in NEFT/IMPS narrations (e.g., `NEFT CR-HDFC0000123` on a Kotak statement) never hijack the issuing bank adapter.
   - Added explicit statement-footer and repeated-header boundary handling (`CLOSING BALANCE`, `STATE BANK OF INDIA`, `TXN DATE`, `PAGE `, `STATEMENT SUMMARY`) in `sbi_adapter.py`'s `_parse_pdf()` continuation loop so page-2 headers and footer balance summaries never truncate trailing transactions.

---

## 2. Golden Statement Test Corpus Coverage

Verified in `calculation_engine/testing/unit_tests/test_golden_statements.py` and companion adapter/intelligence suites (`61/61` tests passing across `test_golden_statements.py`, `test_cas_cams_adapter.py`, `test_all_bank_adapters.py`, and `test_bank_adapters_hardened.py`):
- All 6 major Indian banks (SBI, HDFC, ICICI, Axis, Kotak, Indian Bank) across CSV and multi-page PDF formats (including Kotak multi-page wrapped narrations with `(Cr)/(Dr)` & counterparty `HDFC0` IFSC, Indian Bank lakh-comma formatting `1,25,000.00`, and SBI 2-page statements with repeated headers and internal self-transfers)
- Generic PSU/private bank PDFs (PNB, BoB, Canara, Union, Federal) with newest-first ordering and AES-256 PDF password decryption (both wrong-password failure rejection and valid-password unlock)
- Semicolon-delimited and CP1252-encoded CSV files
- Multi-channel IMPS, NEFT, RTGS, POS card, ATM withdrawal, consolidated bank charges, and refund/reversal classification checks
- Same-day identical-amount transactions with distinct reference numbers (preserving legitimate entries without false collapse)
- Malformed/truncated binary stream quarantine (guaranteeing `import_eligible = False`)
- Contradictory narration vs running-balance resolution and missing-opening-balance quarantine
- Noisy high-count vs clean low-discrepancy candidate-selection regression
- Page-level extraction confidence diagnostics (`ocr_page_confidences`)
- CAMS/KFintech CAS (including Equity/Liquid `SWITCH_OUT`/`SWITCH_IN` + stamp duty cost-basis reconciliation), NSDL/CDSL Depository CAS, and Zerodha/Groww Broker CSV ingestion

### Remaining Limitation
- Repository tests use synthetic and anonymized fixture statements (zero real customer PII committed per security policy). Accuracy against 100+ real-world bank/CAS PDF layouts from live user exports should be continuously expanded via anonymized regression fixtures as edge layouts appear.
