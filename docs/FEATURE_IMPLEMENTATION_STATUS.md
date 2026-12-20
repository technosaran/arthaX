# ArthaX — Feature Implementation Status Matrix

**Audit Baseline:** 2026-12-20  
**Allowed Statuses:** `ALREADY IMPLEMENTED` | `NEEDS IMPROVEMENT` | `PARTIALLY IMPLEMENTED` | `MISSING` | `BLOCKED BY EXTERNAL DEPENDENCY` | `NOT RECOMMENDED`

---

## Phase 1 — Financial Intelligence

| Feature | Status | Evidence / File Paths | Gaps / Notes |
|---|---|---|---|
| **Core Net Worth & Asset/Liability Aggregation** | `NEEDS IMPROVEMENT` | `calculation_engine/modules/networth_engine.py`, `src/lib/engine/embeddedEngine.ts`, `src/app/api/v1/analytics/route.ts`, `src/mcp/tools/netWorth.ts`, `src/app/api/webhooks/telegram/route.ts` | Core engine works, but 4 codepaths disagree on USD crypto inclusion and Telegram uses cost basis instead of live quotes. |
| **Financial Health Score (7-Factor Explainable)** | `ALREADY IMPLEMENTED` | `calculation_engine/modules/health_score_engine.py`, `src/lib/engine/healthScoreEngine.ts`, `src/components/WealthIntelligencePanel.tsx` | Deterministic 7-component scoring with `OBSERVED`/`MISSING` completeness tracking and drivers. |
| **Monthly Burn & Cash Runway** | `ALREADY IMPLEMENTED` | `calculation_engine/intelligence/forecast_anomaly_engine.py`, `src/lib/engine/forecastAnomalyEngine.ts`, `src/components/DashboardSection.tsx` | Holt damped-trend + EWMA + 500-path MC implemented and tested. |
| **30 / 60 / 90-Day Cash Flow Forecasting** | `ALREADY IMPLEMENTED` | `calculation_engine/modules/wealth_forecast_engine.py`, `src/lib/engine/wealthForecastEngine.ts`, `src/components/WealthIntelligencePanel.tsx` | Separates `ACTUAL`, `ESTIMATED`, and `PREDICTED` values across 30/60/90 horizons. |
| **Wealth Forecasting (Best/Base/Adverse, Inflation-Adjusted)** | `ALREADY IMPLEMENTED` | `calculation_engine/modules/wealth_forecast_engine.py`, `src/lib/engine/wealthForecastEngine.ts` | Multi-horizon nominal & inflation-adjusted trajectories + retirement SWR corpus model. |
| **Non-Mutating Scenario Simulator & Stress Testing** | `ALREADY IMPLEMENTED` | `wealth_forecast_engine.py`, `wealthForecastEngine.ts`, `src/components/WealthIntelligencePanel.tsx` | Simulates salary, job loss, expenses, SIP, prepayment, equity shock, interest rate, inflation, FX & real estate shocks (strictly non-mutating & marked hypothetical). |

---

## Phase 2 — Advanced Investment Management

| Feature | Status | Evidence / File Paths | Gaps / Notes |
|---|---|---|---|
| **Stocks, MF, Bullion, Crypto, Bonds, F&O Modules** | `ALREADY IMPLEMENTED` | `src/components/{Stocks,MutualFunds,GoldSilver,Crypto,Bonds,Fno}Section.tsx`, `src/app/api/v1/{stocks,mutual-funds,bullion,crypto,bonds,fno}/*` | All wired to Supabase + live quote/NAV/market APIs. |
| **FIFO Cost Basis, Realised/Unrealised P&L, XIRR, TWR** | `NEEDS IMPROVEMENT` | `calculation_engine/modules/investment_engine.py`, `portfolio_engine.py`, `tax_engine.py` | `PortfolioEngine` silently skips undated trades and omits `DRIP`/`DIVIDEND_REINVEST` in `buy_types`; `TaxEngine` split lot cost divides `buy_price / ratio`. |
| **Concentration (HHI), Sharpe, Sortino, VaR, CVaR, Rebalancing** | `NEEDS IMPROVEMENT` | `calculation_engine/modules/risk_allocation_engine.py`, `src/lib/engine/riskAllocationEngine.ts` | Strong quant engine, but maps `"etf"` / `"mutual_fund"` / `"mf"` blindly to `"equity"` sleeve regardless of debt/gold subtype. |
| **Corporate Actions (Split, Bonus, Rights, Merger, Demerger)** | `PARTIALLY IMPLEMENTED` | `investment_engine.py`, `tax_engine.py`, `cas_depository_adapter.py` | `SPLIT`/`BONUS`/`RIGHTS`/`MERGER_IN`/`MERGER_OUT` exist; `DEMERGER` cost-ratio allocation and UI audit visibility need completion. |
| **Dividend Management & Yield Forecasting** | `PARTIALLY IMPLEMENTED` | `portfolio_engine.py`, `tax_engine.py` | Aggregates historical `DIVIDEND` cashflows, but lacks `DECLARED` vs `EXPECTED` vs `RECEIVED` status separation, dividend yield, and upcoming payment schedule. |
| **Fixed-Income Analytics (YTM, Accrued Interest, Maturity Calendar)** | `ALREADY IMPLEMENTED` | `calculation_engine/modules/fixed_income_engine.py`, `src/components/FixedIncomeAnalyticsCard.tsx`, `src/components/BondsSection.tsx` | Computes YTM, Macaulay/Modified duration, accrued interest, and upcoming coupon/maturity schedule. |
| **Automated Real-Money Trade Execution** | `NOT RECOMMENDED` | Explicitly prohibited by product & safety requirements | Platform remains strictly non-custodial / read & suggest only. |

---

## Phase 3 — Automated Financial Data Ingestion

| Feature | Status | Evidence / File Paths | Gaps / Notes |
|---|---|---|---|
| **Gmail OAuth & Automated Statement Sync** | `NEEDS IMPROVEMENT` | `src/utils/gmail.ts`, `src/app/api/v1/integrations/gmail/*`, `calculation_engine/bank_ingestion/gmail_service.py` | Strong OAuth + PKCE + checkpointing; `gmail_service.py:1625` references missing `account_holder_name` on `StatementMetadata`. |
| **Bank PDF / Password-Protected PDF / OCR / CSV Ingestion** | `ALREADY IMPLEMENTED` | `calculation_engine/bank_ingestion/{parser_registry,pdf_decryptor,sbi_adapter,hdfc_adapter,icici_adapter,axis_adapter,kotak_adapter,indian_bank_adapter,generic_pdf_adapter,generic_csv_adapter,gemini_pdf_fallback}.py` | Multi-adapter scoring, 25-attempt bounded decryption, Tesseract OCR + Gemini fallback, statement fingerprinting. |
| **Web Manual Statement Upload UI** | `ALREADY IMPLEMENTED` | `src/components/StatementUploadModal.tsx`, `src/app/api/v1/statements/upload/route.ts`, `src/app/api/v1/investments/statements/upload/route.ts` | Supports CSV, XLSX, PDF, optional PDF password, and both bank and broker/CAS uploads. |
| **Excel (`.xlsx`) Statement Processing** | `ALREADY IMPLEMENTED` | `calculation_engine/bank_ingestion/xlsx_reader.py`, `calculation_engine/investment_ingestion/broker_csv_adapter.py` | Lightweight pure-Python ZIP/XML `.xlsx` parser without heavy paid dependencies. |
| **Dedicated Credit Card Statement Parser** | `ALREADY IMPLEMENTED` | `calculation_engine/bank_ingestion/credit_card_adapter.py`, `parser_registry.py` | Dedicated parser adapter integrated into scoring registry. |
| **CAS Ingestion (CAMS, KFintech, NSDL, CDSL)** | `ALREADY IMPLEMENTED` | `calculation_engine/investment_ingestion/{cas_cams_adapter,cas_depository_adapter}.py`, `tests/gmailCasPasswordDetection.test.ts` | Supports CAMS/KFintech/MFCentral & NSDL/CDSL e-CAS with ISIN validation and quarantine approval. |
| **Zerodha Kite Integration** | `NEEDS IMPROVEMENT` | `src/utils/zerodha*.ts`, `src/app/api/v1/integrations/zerodha/*`, `zerodha_pdf_adapter.py` | Functional OAuth + TOTP auto-login + sync; `zerodha.ts:89` allows `default_user` in non-prod and `GET` handler triggers mutations. |
| **Groww / Upstox / Angel One Integrations** | `PARTIALLY IMPLEMENTED` | `broker_csv_adapter.py` supports Groww, Upstox & Angel One CSV + `.xlsx` exports | Zero-cost CSV/XLSX/CAS ingestion works; live OAuth APIs require partner app approvals (`BLOCKED BY EXTERNAL DEPENDENCY`). |
| **RBI Account Aggregator (AA) Direct Pull** | `BLOCKED BY EXTERNAL DEPENDENCY` | Not implemented; no credential scraping allowed | Requires RBI-licensed NBFC-AA / FIU / Sahamati TSP partnership and sandbox/prod keys. |
| **Bank Password Scraping** | `NOT RECOMMENDED` | Explicitly prohibited | Never scrape user bank credentials. |

---

## Phase 4 — AI Financial Intelligence

| Feature | Status | Evidence / File Paths | Gaps / Notes |
|---|---|---|---|
| **Gemini + Deterministic RAG Financial Assistant & NL What-If** | `ALREADY IMPLEMENTED` | `src/app/api/v1/ai/ask/route.ts`, `src/lib/backend/nlWhatIfEngine.ts`, `src/utils/financialRag.ts`, `src/utils/gemini.ts` | Tenant-scoped RAG + deterministic What-If scenario executor (e.g. car/home down-payment + loan modeling, market shocks) feeding verified simulation numbers. |
| **Hybrid Transaction Classifier & ML Fallback** | `ALREADY IMPLEMENTED` | `calculation_engine/intelligence/{classifier,ml_classifier,entity_database,upi_parser}.py` | Deterministic rules + Naive Bayes / TF-IDF cosine prototype with abstention. |
| **Spending Anomalies & Recurring Creep Detection** | `ALREADY IMPLEMENTED` | `calculation_engine/intelligence/{forecast_anomaly_engine,recurring_predictor}.py` | MAD/IQR spikes, velocity bursts, price creep, cadence prediction. |
| **MCP Server (Stdio & Remote HTTP)** | `ALREADY IMPLEMENTED` | `src/mcp/{server,httpServer,config,tools/*}.ts`, `src/app/api/v1/mcp/*` | 10 user-scoped tools with Zod + rate limit + HMAC/Bearer auth. |

---

## Phase 5 — Wealth Management Expansion

| Feature | Status | Evidence / File Paths | Gaps / Notes |
|---|---|---|---|
| **Real Estate / Property Module** | `ALREADY IMPLEMENTED` | `20261220000001_*`, `wealth_modules_engine.py`, `/api/v1/wealth`, `WealthVaultSection.tsx` | Full CRUD, rental yield, equity & linked-loan double-count prevention. |
| **Insurance Policy Management & Adequacy** | `ALREADY IMPLEMENTED` | `20261220000001_*`, `wealth_modules_engine.py`, `/api/v1/wealth`, `WealthVaultSection.tsx` | Term/life/health CRUD, HLV adequacy gap, 60-day renewal & nominee audit. |
| **Retirement Planning (EPF/PPF/NPS, Corpus & SWR)** | `ALREADY IMPLEMENTED` | `20261220000001_*`, `wealth_modules_engine.py`, `/api/v1/wealth`, `WealthVaultSection.tsx` | EPF/PPF/NPS tracking, corpus projection & shortfall SIP calculation. |
| **Liability & Debt Management** | `ALREADY IMPLEMENTED` | `calculation_engine/modules/debt_engine.py`, `src/lib/engine/debtEngine.ts`, `src/utils/creditCardMetrics.ts`, `AccountsSection.tsx` | Amortization, Avalanche/Snowball, prepay vs invest, CC trap, FOIR. |
| **Investment Decision Journal** | `ALREADY IMPLEMENTED` | `20261221000002_*`, `/api/v1/investments/journal`, `WealthVaultSection.tsx` | Thesis, expected vs matched return comparison, exit conditions, & review status. |
| **Financial Life Events Manager** | `ALREADY IMPLEMENTED` | `20261221000002_*`, `/api/v1/wealth/life-events`, `WealthVaultSection.tsx` | Tracks Education/Marriage/Home/Vehicle milestones with down-payment & loan gap analysis. |
| **Passive Income Tracker** | `ALREADY IMPLEMENTED` | `/api/v1/wealth/passive-income`, `WealthVaultSection.tsx` | Separates `CONFIRMED_RECEIVED` dividends/interest/rental receipts vs `EXPECTED_ESTIMATED` coupon & rental run-rates. |
| **Financial Document Vault & Estate Nominees** | `ALREADY IMPLEMENTED` | `20261221000002_*`, `/api/v1/wealth/documents`, `WealthVaultSection.tsx` | Private `financial-vault` bucket (`public = false`), magic-byte + SHA-256 verification, short-lived signed URLs, & nominee metadata. |

---

## Phase 6 — Reconciliation & Data Quality

| Feature | Status | Evidence / File Paths | Gaps / Notes |
|---|---|---|---|
| **Forensic Reconciliation Engine (9 Checks)** | `ALREADY IMPLEMENTED` | `calculation_engine/modules/reconciliation_engine.py`, `tests/balanceReconciliation.test.ts` | Checks duplicates, ledger/canonical parity, transfers, balance flow, Benford, lot parity. |
| **Statement Quarantine & Approval Queue** | `ALREADY IMPLEMENTED` | `src/app/api/v1/investments/statements/[id]/approve/route.ts`, `EmailStatementStatusBanner.tsx` | Works for Gmail-ingested investment statements. |
| **Centralized Reconciliation Centre (Persistence + Resolution UI)** | `ALREADY IMPLEMENTED` | `supabase/migrations/20261220000001_wealth_expansion_and_reconciliation.sql`, `src/app/api/v1/reconciliation/issues/route.ts`, `src/components/WealthIntelligencePanel.tsx` | Persistent issue queue with severity, suggested resolution, user approval/dismissal, and audit history. |
| **Centralized Financial Calendar & Recurring UI** | `ALREADY IMPLEMENTED` | `src/app/api/v1/calendar/route.ts`, `src/components/WealthIntelligencePanel.tsx` | Aggregates credit card dues, EMIs, SIPs, bills, bond maturities, insurance renewals, and Sec 234C tax dates + recurring commitment predictor. |
| **Data Export, Workspace Wipe & Account Deletion** | `ALREADY IMPLEMENTED` | `src/app/api/v1/workspace/{export,wipe}/route.ts`, `src/app/api/v1/user/account/route.ts`, `20261221000002_*`, `src/components/SettingsSection.tsx` | Stage-tracked atomic deletion failing closed on partial errors, storage cleanup, and complete wealth/journal/vault export & wipe coverage. |
| **Immutable Transaction Audit Trail** | `ALREADY IMPLEMENTED` | `supabase/migrations/20261218000003_immutable_transaction_revisions.sql`, `20261218000004_*` | Append-only `transaction_revisions` serialized with advisory locks. |

---

## Phase 7 — Automation, Notifications & Monitoring

| Feature | Status | Evidence / File Paths | Gaps / Notes |
|---|---|---|---|
| **Cron Execution Locks, Outbox & Retries** | `NEEDS IMPROVEMENT` | `vercel.json`, `src/utils/{cronExecution,outboxWorker,recurringJobs}.ts`, `src/app/api/v1/jobs/recurring/route.ts` | Outbox & automation crons are hardened; `jobs/recurring` lacks `GET`, cron lock, and Vercel schedule. |
| **Telegram & Email Alerts (Resend)** | `NEEDS IMPROVEMENT` | `src/app/api/webhooks/telegram/route.ts`, `src/utils/resendMailer.ts`, `src/lib/backend/emailAlerts.ts` | Telegram webhook drops updates on Redis outage (`checkAndSetIdempotency` vs `Strict`); Resend domain verification is external. |
| **Sentry & Structured Telemetry** | `ALREADY IMPLEMENTED` | `src/sentry.*.config.ts`, `src/utils/sentryScrub.ts`, `calculation_engine/api/sentry_init.py`, `calculation_engine/audit/calculation_logger.py` | PII scrubbing + 3-tier Postgres/Redis-DLQ/JSONL audit logging. |

---

## Phase 8 & 9 — Security, Database, UX & Mobile

| Feature | Status | Evidence / File Paths | Gaps / Notes |
|---|---|---|---|
| **Supabase Schema, RLS & Security Definer Hardening** | `NEEDS IMPROVEMENT` | `supabase/migrations/*` (72 migrations, 43 tables, 140 policies, 39 secdef RPCs) | Runtime schema is hardened; `src/types/database.types.ts`, `supabase_schema.sql`, `backupVerify.sql`, and `qaFullFlowCheck.ts` have drifted. |
| **API Auth, CSRF, Encryption & Env Isolation** | `NEEDS IMPROVEMENT` | `src/lib/backend/routeHandler.ts`, `src/utils/crypto.ts`, `calculation_engine/api/auth.py` | Strong overall; needs `jti` replay cache, `getClientIp` unification, `failClosed` on remaining mutations. |
| **Web UI Accessibility & Component Modularity** | `NEEDS IMPROVEMENT` | `src/components/*.tsx` | 18 components >1,000 lines; clickable `span`/`h3`/`tr`/`div` lack keyboard/ARIA attributes; 15 sections bypass TanStack Query. |
| **Expo Mobile App & Offline Engine** | `NEEDS IMPROVEMENT` | `mobile/src/**`, `mobile/src/engine/afceCore.ts` | Works offline & online; cashflow/budget/investment-account parity gaps vs Web, missing loading/empty states, and no `mobile/package.json` test script. |
