# ArthaX — Master Product Roadmap

**Date:** 2026-12-20  
**Target Architecture:** Next.js App Router + React/TS + Supabase (PostgreSQL + RLS + Auth) + Upstash Redis + Python FastAPI Calculation Engine + Gemini AI + Expo React Native Mobile App.  
**Priority Order:** Financial Accuracy > Automation Reliability > Security > User Value > Performance > Visual Polish.

---

## Architectural Ownership Rules

| Capability | Authoritative Owner | Secondary / Fallback | Rationale |
|---|---|---|---|
| **Heavy Financial Math (FIFO CG, Tax, XIRR/TWR, Risk/VaR, Monte Carlo, Forecasting, Health Score, Fixed Income)** | Python FastAPI (`calculation_engine/modules/`) | TypeScript (`src/lib/engine/`) for edge/offline & resilient fallback | Single source of truth for precision (`Decimal`), parity-tested via `golden_financial_fixtures.json`. |
| **Offline Mobile Summaries & Ledger Cashflow** | Mobile Engine (`mobile/src/engine/afceCore.ts`) | Web API (`/api/v1/analytics/tax`, `/api/v1/dashboard`) when online | Offline resilience with strict parity to TS/Python rules. |
| **Ingestion & Parsing (PDF/OCR/CSV/XLSX/CAS)** | Python (`calculation_engine/bank_ingestion/` & `investment_ingestion/`) | None (fail-closed if OCR unavailable) | PyMuPDF, Tesseract OCR, and multi-adapter reconciliation belong in Python. |
| **Transactional Ledger, Auth, RLS, Idempotency, Outbox** | Supabase PostgreSQL (`supabase/migrations/`) + Next.js (`src/app/api/v1/`) | N/A | Atomic `SECURITY DEFINER` RPCs + strict `(select auth.uid())` RLS. |
| **AI Assistant & Insights** | Deterministic Engines (facts/numbers) + Gemini (`src/utils/gemini.ts` & `financialRag.ts`) | Deterministic RAG fallback | LLM explains and summarizes verified metrics; never invents balances or tax rates. |

---

## Execution Phases

### Phase 0 — Security, Reliability & Calculation Parity (Immediate)
- **0.1** Fix Telegram webhook Redis-outage idempotency bug (`checkAndSetIdempotencyStrict` -> HTTP 503 instead of silent 200 drop) and fail-closed chat rate limit.
- **0.2** Add `jti` replay protection to Python service delegation tokens; tighten `development_bypass` admin privilege and `zerodha.ts` `default_user` handling.
- **0.3** Standardize client IP extraction (`getClientIp` across Next.js routes; harden `extract_client_ip` in Python).
- **0.4** Harden `/api/v1/jobs/recurring` (`GET` + `POST`, `verifyCronRequestAuth`, `claimCronExecution`) and add `failClosed: true` on remaining mutation routes.
- **0.5** Fix cross-engine calculation bugs: `PortfolioEngine` undated trade flagging & `DRIP`/`DIVIDEND_REINVEST` handling, `RiskAllocationEngine` debt/gold ETF/MF sleeve classification, `TaxEngine` post-setoff 87A & surcharge consistency, `gmail_service.py` `StatementMetadata.account_holder_name`, and mobile `afceCore.ts` cashflow parity.

### Phase 1 — Financial Intelligence (High Priority)
- **1.1 Deterministic Financial Health Score (`health_score_engine.py` + `healthScoreEngine.ts` + API + Dashboard):**
  - 7 transparent components: Savings Rate, Debt-to-Income (FOIR), Emergency Runway, Liquidity, Diversification (HHI), Expense Stability, Credit/Obligations.
  - Explainable score drivers, completeness status, and zero fabricated metrics.
- **1.2 30 / 60 / 90-Day Cash Flow Forecasting:**
  - Incorporate starting liquid cash (`ACTUAL`), recurring income/expenses/EMIs/SIPs/CC bills (`ESTIMATED`), and variable discretionary burn (`PREDICTED`).
  - Surface projected cash balances and early shortfall alerts.
- **1.3 Wealth Forecasting & Non-Mutating Scenario Simulator:**
  - Deterministic net worth & inflation-adjusted projections (`best_case`, `base_case`, `adverse_case`), retirement corpus estimation, and interactive what-if simulations (salary +/-, job loss, major expense, extra SIP, loan prepayment, market shock).

### Phase 2 — Advanced Investment Management
- **2.1 Fixed-Income Analytics (`fixed_income_engine.py` + API):**
  - YTM solver, Accrued Interest (30/360 & Actual/Actual), coupon & FD maturity calendar, principal repayment & reinvestment projections.
- **2.2 Corporate Actions & Dividend Management:**
  - Full `SPLIT`, `BONUS`, `RIGHTS`, `MERGER_IN`/`MERGER_OUT`, `DEMERGER` support in FIFO engines.
  - Dividend lifecycle (`DECLARED`, `EXPECTED`, `RECEIVED`), yield calculation, and upcoming dividend tracker.
- **2.3 Portfolio Intelligence & Rebalancing:**
  - Benchmark comparison, sector/holding concentration, suggested non-executing rebalancing orders (`risk_allocation_engine.py`).

### Phase 3 — Automated Financial Data Ingestion
- **3.1 Excel (`.xlsx`) & Credit Card Statement Adapters:**
  - Zero-dependency stdlib `.xlsx` reader (`xlsx_reader.py`) + dedicated `credit_card_adapter.py` (TAD/MAD/due-date/billing-cycle math).
- **3.2 Web Statement Upload UI:**
  - Connect orphaned `/api/v1/statements/upload` and `/api/v1/investments/statements/upload` routes to an accessible UI flow with confidence/review-required/import-history visibility.
- **3.3 Broker & CAS Expansion:**
  - Maintain official Zerodha Kite, Groww CSV, CAMS/KFintech/NSDL/CDSL CAS adapters; document Upstox/Angel One official API prerequisites and RBI Account Aggregator TSP partnership roadmap (no credential scraping).

### Phase 4 — AI Financial Intelligence
- **4.1 Grounded Financial Assistant & Automated Insights:**
  - Inject deterministic Health Score, 30/60/90 Cash Flow Forecast, Obligations, and Anomaly/Concentration/Budget-overrun insights into `financialRag.ts`.
  - Enforce PII redaction before Gemini calls, structured provenance (`FACT` / `ESTIMATE` / `PREDICTION` / `RECOMMENDATION`), and zero unconfirmed financial mutations.

### Phase 5 — Wealth Management Expansion
- **5.1 Database & Engines for Real Estate, Insurance & Retirement:**
  - New RLS-protected tables: `real_estate_properties`, `insurance_policies`, `retirement_accounts` (EPF/PPF/NPS).
  - Deterministic property return/rental yield, insurance adequacy (HLV/health cover), and retirement corpus/SWR depletion engines integrated into net worth without double-counting loans or assets.

### Phase 6 — Centralized Reconciliation & Data Quality
- **6.1 Reconciliation Centre (`reconciliation_issues` table + API + UI):**
  - Persist and surface duplicate transactions, balance drift, unmatched transfers, investment lot/holding mismatches, missing market prices, and stale data with severity, affected records, suggested fixes, and explicit user approval/dismiss audit trail.

### Phase 7 — Automation, Notifications & Monitoring
- **7.1 Reliable Scheduled Pipelines:**
  - Idempotent cron locks, outbox retries with exponential backoff, dead-letter tracking, per-user isolation, and upcoming EMI/SIP/bill/bond-maturity alerts via Resend/Telegram.

### Phase 8 & 9 — Production Security, UX Modularization & Mobile Parity
- **8.1** Regenerate `src/types/database.types.ts`, update `scripts/backupVerify.sql` & `scripts/qaFullFlowCheck.ts`, fix `render.yaml` `ALLOWED_ORIGINS`.
- **9.1** Fix keyboard/ARIA accessibility on interactive elements, extract modular subcomponents from oversized sections, and add loading/empty states + mobile test coverage.
