# Hybrid Investment Ingestion & Reconciliation Design (100% Free Stack)

**Date:** 2026-12-06  
**Status:** Ready for Approval (Builder Check Completed)  
**Scope:** Stocks, Mutual Funds, and Bonds / SGBs / NCDs / G-Secs  

---

## 1. Intent & Why

ArthaX currently handles bank accounts through a full PDF/CSV statement ingestion pipeline (`calculation_engine/bank_ingestion/`) plus Gmail auto-sync, while investments rely on manual CRUD and a single-broker live API integration (`src/utils/zerodha.ts`).

Relying on broker APIs alone has three structural gaps:
1. **No multi-year transaction history:** Kite Connect (`/portfolio/holdings`, `/mf/holdings`, `/portfolio/positions`) only provides today's snapshot and intraday orders—not multi-year buy/sell lots, SIP dates, switches, dividends, or coupon payouts required for accurate XIRR and FIFO STCG/LTCG calculations.
2. **Single-broker lock-in:** Most Indian platforms (Groww, Kuvera, MFCentral SoA, RBI Retail Direct, non-Zerodha demat accounts) do not provide free personal retail APIs.
3. **Zero-cost requirement:** All ingestion, parsing, enrichment, and syncing must remain **100% free (₹0)**—no commercial RBI Account Aggregator (Setu/Finvu/OneMoney), no paid market-data APIs, and no paid PDF/OCR services.

The goal is a **hybrid investment ingestion architecture** where **monthly statement parsers (CAMS/KFintech CAS, NSDL/CDSL e-CAS, and broker CSVs)** and **optional live API sync (Zerodha Kite + free AMFI/Yahoo/NSE feeds)** work together without duplicating holdings or overwriting higher-authority data.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- **100% Free Stack:** Use only open-source Python packages already in the repo (`pymupdf>=1.24.0`, stdlib `csv`/`re`/`decimal`), free public feeds (`api.mfapi.in` / `mutualFundMetadata.ts`, `stockQuote.ts`, `bondDirectory.ts`), user's existing Gmail OAuth, and optional existing Zerodha integration.
- **CAS PDF Parsing (Stocks, Mutual Funds, Bonds):**
  - **CAMS / KFintech / MFCentral CAS PDFs:** Non-demat (SoA) mutual fund folios, holdings, ISINs, and full transaction history (SIP, Purchase, Redemption, Switch In/Out, Stamp Duty, Dividend).
  - **NSDL / CDSL e-CAS PDFs:** Demat equities, demat mutual funds, Sovereign Gold Bonds (SGBs), corporate bonds/NCDs, and G-Secs across all brokers under the user's PAN.
- **Broker CSV Parsing:** Zerodha Console (`holdings.csv`, `tradebook.csv`), Groww (`stocks`/`mf` CSV), and a generic investment CSV fallback for mid-month updates and granular trade charges (brokerage, STT, stamp duty).
- **Automated Monthly Gmail Sync + Manual Upload:** Extend `gmail_service.py` and `src/utils/gmail.ts` to auto-discover monthly CAS emails alongside bank statements using existing `statement_password_hints` (PAN/DOB), plus add manual upload modals in Stocks, Mutual Funds, and Bonds.
- **ISIN + Demat Reconciliation:** Merge live Zerodha API snapshots with CAS/CSV holdings and historical transactions cleanly per demat/folio, preserving user-curated bond fields and live API quantities without duplicate rows or cross-broker clobbering.

### Non-Goals
- Commercial RBI Account Aggregator (AA) integration.
- Automated headless-browser scraping of broker portals using user login credentials.
- Scanned/image-only PDF OCR (Indian CAS statements and broker exports are digital text PDFs or CSVs).
- F&O tax P&L / daily contract note PDF parsing in v1 (live F&O positions remain handled by Zerodha API / manual entry).
- Multi-currency foreign stock statements (US brokers like Vested/INDmoney US) in v1—focus is Indian ISIN (`IN...`) equities, MFs, and bonds.

### Anti-Goals
- **Duplicate or clobbered holdings:** Never let Zerodha live API overwrite or delete Groww/ICICI/manual holdings of the same stock/bond ISIN.
- **Stale snapshot clobbering:** Never overwrite fresh live Zerodha quantities or user-edited bond metadata (`coupon_rate`, `maturity_date`, `platform`) with older monthly CAS closing balances.
- **Family inbox pollution:** Never silently auto-import another family member's CAS PDF from a shared Gmail inbox when PAN does not match the user's saved PAN.
- **Serverless bundle bloat:** Avoid adding heavy dependencies (`pdfminer.six`, `pandas`, `scipy`) to `requirements.txt` that risk exceeding Vercel Python Lambda size limits (`api/index.py`).

---

## 3. Constraints

- **Runtime & Deployment:** Python FastAPI service (`api/index.py`, `vercel.json`: `maxDuration: 60`, `memory: 1024`) + Next.js App Router API routes (`src/app/api/v1/*`) + Supabase Postgres.
- **Payload Limits:** 3.2 MB payload cap on direct Vercel serverless proxy, 10 MB cap on standalone Python backend; `MAX_PDF_PAGES = 250` bounded in `pdf_decryptor.py`.
- **Security & Privacy:** Strict `user_id` RLS (`auth.uid()::text = user_id`), `SECURITY DEFINER` RPCs enforcing `fn_get_caller_role()` / `auth.uid()`, zero plaintext password or PAN logging, encrypted `statement_password_hints` only.
- **Idempotency:** SHA-256 `file_hash` deduplication on statement files + deterministic `dedup_hash` on parsed investment transactions so overlapping monthly CAS PDFs never double-count trades or SIPs.

---

## 4. Approaches Considered

1. **Approach A — Unified `calculation_engine/investment_ingestion/` + Gmail Auto-Sync + Per-Demat ISIN Reconciliation (Picked)**
   - Pure `pymupdf` CAS adapters + stdlib `csv` broker adapters mirroring `calculation_engine/bank_ingestion/`.
   - Extends Gmail ingestion and adds manual upload endpoints + UI modals.
   - Reconciles per `(demat_account / folio)` + `ISIN` via an atomic `service_role` Postgres RPC.
   - *Why picked:* 100% free, zero extra heavy dependencies, reuses existing decryption/Gmail/Supabase architecture, and solves multi-broker isolation plus historical XIRR/FIFO tax tracking.

2. **Approach B — Manual Upload Only (No Gmail Auto-Sync, Minimal Reconciliation)**
   - Rejected because users already have Gmail OAuth connected in ArthaX and expect monthly CAS emails to auto-ingest alongside bank statements.

3. **Approach C — RBI Account Aggregator (AA) JSON Feeds**
   - Rejected because commercial TSPs (Setu/Finvu/OneMoney) charge per-user/per-pull fees and require FIU registration, violating the ₹0 requirement.

---

## 5. Key Design Decisions (Settled Calls)

> The user delegated product/architecture calls to us. These 5 decisions resolve all schema and integration ambiguities identified during the builder review:

1. **Per-Demat / Per-Broker Holding Rows + UI Totals *(Our Call)*:**
   - Store **separate holding rows per demat/broker** (`demat_account` column included in unique keys on `stock_holdings` and `bond_holdings`, and existing `(user_id, scheme_code, folio_number)` on `mutual_fund_holdings`).
   - Zerodha API sync uses `demat_account = 'ZERODHA'` and `source = 'zerodha_api'`, while NSDL/CDSL CAS rows use `'<DP_ID>-<CLIENT_ID>'` (or broker label mapped to `'ZERODHA'` when matching the user's Zerodha DP/Client ID). This guarantees Zerodha live sync never overwrites or deletes Groww/other-broker shares of the same ISIN, while UI summary cards aggregate totals across all rows.
2. **Server-Signed MF Provenance (`RTA_VERIFIED`) via `service_role` *(Our Call)*:**
   - `fn_ingest_investment_statement_atomic` is invoked via `supabaseAdmin` (`service_role`), satisfying `trg_guard_mf_provenance` (`20261130000008`).
   - CAS-imported MF holdings that resolve against free AMFI metadata (`api.mfapi.in/mf/{code}` + `mutualFundMetadata.ts`) are stamped `classification_source = 'RTA_VERIFIED'`, `verified_by = 'CAS_INGESTION'`, `verified_at = now()`, with `provenance_record` JSON. If a fund is `HYBRID_MF` and `equity_allocation_pct` is unavailable, `equity_allocation_pct` stays `NULL` so `analytics/tax` preserves `REVIEW_REQUIRED` safely instead of guessing.
3. **Exited (`quantity = 0`) Holdings & Transaction-Only CSVs *(Our Call)*:**
   - Keep `0`-quantity holdings in `stock_holdings`, `mutual_fund_holdings`, and `bond_holdings` (never delete on CAS/CSV zero-balance) so `holding_id` foreign keys on `*_transactions` remain intact for XIRR and realized FIFO tax calculations. UI tables default to hiding `0`-qty rows behind an "Exited / Sold" toggle.
   - For transaction-only uploads (`tradebook.csv`), insert deduped rows into `*_transactions` and link to matching `(user_id, isin, demat_account)` holdings; only create/reconstruct a holding from trades if no `zerodha_api` or `cas_statement` holding exists yet for that ISIN + demat.
4. **Corporate Actions (`DIVIDEND`, `BONUS`, `SPLIT`) in DB & FIFO *(Our Call)*:**
   - Expand `CHECK` constraints on `stock_transactions` (`BUY`, `SELL`, `DIVIDEND`, `BONUS`, `SPLIT`; `quantity >= 0`) and `mutual_fund_transactions` (`SIP`, `BUY`, `SELL`, `SWITCH_IN`, `SWITCH_OUT`, `DIVIDEND`, `BONUS`; `units >= 0`), adding `amount` and `split_ratio` columns where missing.
   - In the FIFO engine (`tax/route.ts` and `tax_engine.py`): `DIVIDEND` is recorded for income/XIRR and ignored by FIFO inventory; `BONUS` inserts a `0`-cost lot on `tx_date`; `SPLIT` scales remaining open FIFO lot quantities by `split_ratio` and divides per-unit cost by `split_ratio` while preserving original acquisition dates.
5. **12-Month Gmail CAS Backfill + Family PAN Guard *(Our Call)*:**
   - Track CAS discovery separately via `gmail_integrations.last_cas_sync_at` (`timestamptz NULL`). When `NULL` (first CAS sync), backfill the past **365 days** (bounded `maxMessages = 50`) for CAS emails, then sync incrementally from `last_cas_sync_at - 1 day`.
   - During **Gmail auto-sync**, if the user has a saved PAN in `statement_password_hints` and the parsed CAS `pan_masked` does not match, skip auto-ingestion and record `SKIPPED_PAN_MISMATCH` in job metadata so a spouse/parent's CAS in the same inbox does not pollute the user's portfolio. Manual uploads permit any file with a mismatch notice.

---

## 6. System Architecture & Component Design

### 6.1 Python Package: `calculation_engine/investment_ingestion/`
Mirrors `calculation_engine/bank_ingestion/` and reuses `pdf_decryptor.py`:

- **`models.py`**
  - `AssetClass`: `"STOCK" | "MUTUAL_FUND" | "BOND"`
  - `StatementSource`: `"CAMS_CAS" | "KFINTECH_CAS" | "NSDL_CAS" | "CDSL_CAS" | "ZERODHA_CSV" | "GROWW_CSV" | "GENERIC_INVESTMENT_CSV"`
  - `ParsedInvestmentHolding`: `asset_class`, `isin`, `name`, `quantity`, `avg_cost`, `invested_amount`, `current_price`, `current_value`, `as_of_date`, `broker_or_rta`, `demat_account`, `folio_number`, `symbol`, `exchange`, `scheme_code`, `fund_house`, `plan_type`, `dividend_option`, `bond_type`, `face_value`, `maturity_date`, `coupon_rate`
  - `ParsedInvestmentTransaction`: `asset_class`, `isin`, `symbol_or_scheme`, `demat_account`, `folio_number`, `tx_date`, `tx_type`, `units`, `price_or_nav`, `amount`, `charges`, `split_ratio`, `notes`, `dedup_hash`
  - `InvestmentStatementParseResult`: `parsing_success`, `source_type`, `file_name`, `file_hash`, `statement_date`, `period_start`, `period_end`, `pan_masked`, `holdings`, `transactions`, `errors`, `error_code`, `detected_source`
- **`cas_cams_adapter.py`**: Pure `pymupdf` parser for CAMS / KFintech / MFCentral SoA CAS PDFs (extracts folio, ISIN `INF...`, AMC, scheme name, units, closing value/NAV, cost value, and full transaction rows including SIP, Switch, Stamp Duty, Dividend).
- **`cas_depository_adapter.py`**: Pure `pymupdf` parser for NSDL / CDSL e-CAS PDFs (DP ID + Client ID sections, demat equities `INE...`, demat MFs `INF...`, and demat bonds/SGBs/NCDs/G-Secs + demat transactions & corporate actions).
- **`broker_csv_adapter.py`**: Header-signature-detected stdlib `csv` parser for Zerodha Console (`holdings.csv`, `tradebook.csv`), Groww (`stocks`/`mf` CSV), and Generic Investment CSV.
- **`parser_registry.py`**: Format auto-detection, bounded decryption via `bank_ingestion.pdf_decryptor` (with CAS-specific `format_hint` on `PasswordRequiredError`/`PasswordIncorrectError`), exposed on FastAPI `POST /api/py/investments/parse-statement` (protected by `verify_auth_dependency`).

### 6.2 Gmail Auto-Sync Integration
- Extend `calculation_engine/bank_ingestion/gmail_service.py` and `src/utils/gmail.ts`:
  - Add CAS discovery query terms (`"Consolidated Account Statement"`, `"e-CAS"`, `camsonline`, `kfintech`, `nsdl-cas`, `cdslstatement`, `mfcentral`) using `gmail_integrations.last_cas_sync_at` (365-day initial backfill when `NULL`).
  - Classify attachments into `BANK_STATEMENT` vs `INVESTMENT_CAS` while skipping `NON_STATEMENT_KEYWORDS`.
  - Apply the **Family PAN Guard** before ingesting auto-discovered CAS PDFs.
  - Surface password-locked CAS attachments through the existing `passwordRequiredStatements` flow so `StatementPasswordModal` prompts once and saves encrypted hints.

### 6.3 Database Schema & Reconciliation (`supabase/migrations/`)
1. **New table `public.investment_statements`** (with `UNIQUE (user_id, file_hash)`, strict RLS, and inclusion in `fn_wipe_user_data`).
2. **New column on `gmail_integrations`**: `last_cas_sync_at timestamptz NULL`.
3. **Additive columns & updated constraints on existing tables:**
   - `stock_holdings`: add `isin text`, `source text NOT NULL DEFAULT 'manual'`, `demat_account text NOT NULL DEFAULT 'DEFAULT'`, `last_synced_at timestamptz`, `last_statement_date date`; replace `uq_user_symbol_exchange` with `UNIQUE (user_id, symbol, exchange, demat_account)` + index `(user_id, isin) WHERE isin IS NOT NULL`.
   - `stock_transactions`: expand `type CHECK` to `('BUY', 'SELL', 'DIVIDEND', 'BONUS', 'SPLIT')`, `quantity >= 0`, add `amount numeric(15, 2) DEFAULT 0`, `split_ratio numeric(12, 6) NULL`, `isin text`, `demat_account text`, `source text NOT NULL DEFAULT 'manual'`, `dedup_hash text`, `statement_id uuid`; unique `(user_id, dedup_hash) WHERE dedup_hash IS NOT NULL`.
   - `mutual_fund_holdings`: add `source text NOT NULL DEFAULT 'manual'`, `last_synced_at timestamptz`, `last_statement_date date`.
   - `mutual_fund_transactions`: expand `type CHECK` to `('SIP', 'BUY', 'SELL', 'SWITCH_IN', 'SWITCH_OUT', 'DIVIDEND', 'BONUS')`, `units >= 0`, add `isin text`, `folio_number text`, `source text NOT NULL DEFAULT 'manual'`, `dedup_hash text`, `statement_id uuid`; unique `(user_id, dedup_hash) WHERE dedup_hash IS NOT NULL`.
   - `bond_holdings`: add `source text NOT NULL DEFAULT 'manual'`, `last_synced_at timestamptz`, `last_statement_date date`; replace `UNIQUE (user_id, isin)` with `UNIQUE (user_id, isin, demat_account)` (adding `demat_account text NOT NULL DEFAULT 'DEFAULT'` if not present).
   - `bond_transactions`: add `isin text`, `demat_account text`, `source text NOT NULL DEFAULT 'manual'`, `dedup_hash text`, `statement_id uuid`; unique `(user_id, dedup_hash) WHERE dedup_hash IS NOT NULL`.
4. **Atomic `service_role` RPC `public.fn_ingest_investment_statement_atomic(...)`:**
   - Enforces `v_caller_role = 'service_role'` (for signed MF provenance) and explicit `p_user_id` ownership checks.
   - Deduplicates file by `(user_id, file_hash)` and transactions by `(user_id, dedup_hash)`.
   - Reconciles holdings by `(user_id, isin, demat_account)` / `(user_id, scheme_code, folio_number)` with freshness precedence: if `source = 'zerodha_api'` and `last_synced_at::date > p_statement_date`, keeps live API `quantity`/`avg_buy_price` and only links missing `isin`/`folio_number` + transactions; otherwise updates snapshot when `p_statement_date >= COALESCE(last_statement_date, '1900-01-01')`, preserving existing curated bond fields.
5. **Update `src/utils/zerodha.ts`:**
   - Persist `isin`, `source = 'zerodha_api'`, `demat_account = 'ZERODHA'`, and `last_synced_at = now()`.
   - Scope upserts and stale-holding cleanup strictly to `demat_account = 'ZERODHA'` / `source = 'zerodha_api'`.

### 6.4 Next.js API, Free Enrichment & Frontend UI
- **`POST /api/v1/investments/statements/upload`**: Auth, rate-limit, size guard (3.2 MB Vercel proxy / 10 MB direct), fetches stored password hints, calls Python `/api/py/investments/parse-statement`, enriches MFs via `api.mfapi.in`/`mutualFundMetadata.ts`, stocks via `stockQuote.ts`, and bonds via `bondDirectory.ts`, executes `fn_ingest_investment_statement_atomic` via `supabaseAdmin`, and invalidates caches.
- **UI**: Add shared `InvestmentStatementUploadModal.tsx` (reusing `StatementPasswordModal`) linked from `StocksSection.tsx`, `MutualFundsSection.tsx`, and `BondsSection.tsx`, plus CAS auto-sync status and PAN hint copy in `SettingsSection.tsx`, and an "Exited / Sold (0 qty)" filter toggle in holdings tables.

---

## 7. Left to the Builder

- Exact regex/coordinate heuristics for page-break wrapping in CAMS, KFintech, NSDL, and CDSL CAS PDFs (tested against sanitized fixtures).
- Free NSE/BSE ISIN-to-symbol lookup cache / Yahoo Finance fallback helper when NSDL/CDSL equity rows omit ticker symbols.
- Exact visual layout of `InvestmentStatementUploadModal.tsx` matching existing `Modal`, `Button`, and `Badge` components in `src/components/ui/`.
