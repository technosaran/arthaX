# ArthaX — Feature Implementation Status Matrix

**Audit & Verification Date:** 2026-12-21  
**Allowed Statuses:** `ALREADY IMPLEMENTED` | `NEEDS IMPROVEMENT` | `PARTIALLY IMPLEMENTED` | `MISSING` | `BLOCKED BY EXTERNAL DEPENDENCY` | `NOT RECOMMENDED`

---

## Phase 1 — Financial Intelligence

| Feature | Status | Evidence / File Paths | Gaps / Notes |
|---|---|---|---|
| **Core Net Worth & Asset/Liability Aggregation** | `ALREADY IMPLEMENTED` | `calculation_engine/modules/networth_engine.py`, `src/lib/engine/embeddedEngine.ts`, `src/app/api/v1/analytics/route.ts`, `src/mcp/tools/netWorth.ts`, `src/app/api/webhooks/telegram/route.ts` | Independent holding-vs-ledger parity checks, snapshot drift tracking, strict USD crypto separation, and stale/incomplete Truth Layer propagation verified. |
| **Financial Health Score (7-Factor Explainable)** | `ALREADY IMPLEMENTED` | `calculation_engine/modules/health_score_engine.py`, `src/lib/engine/healthScoreEngine.ts`, `src/components/WealthIntelligencePanel.tsx` | Deterministic 7-component scoring with `OBSERVED`/`MISSING` completeness tracking and drivers. |
| **Monthly Burn & Cash Runway** | `ALREADY IMPLEMENTED` | `calculation_engine/intelligence/forecast_anomaly_engine.py`, `src/lib/engine/forecastAnomalyEngine.ts`, `src/components/DashboardSection.tsx` | Holt damped-trend + EWMA + 500-path MC implemented and tested. |
| **30 / 60 / 90-Day Cash Flow Forecasting** | `ALREADY IMPLEMENTED` | `calculation_engine/modules/wealth_forecast_engine.py`, `src/lib/engine/wealthForecastEngine.ts`, `src/components/WealthIntelligencePanel.tsx` | Separates `ACTUAL`, `ESTIMATED`, and `PREDICTED` values across 30/60/90 horizons. |
| **Wealth Forecasting (Best/Base/Adverse, Inflation-Adjusted)** | `ALREADY IMPLEMENTED` | `calculation_engine/modules/wealth_forecast_engine.py`, `src/lib/engine/wealthForecastEngine.ts` | Multi-horizon nominal & inflation-adjusted trajectories + retirement SWR corpus model. |
| **Non-Mutating Scenario Simulator & Stress Testing** | `ALREADY IMPLEMENTED` | `wealth_forecast_engine.py`, `wealthForecastEngine.ts`, `nlWhatIfEngine.ts`, `WealthIntelligencePanel.tsx` | Models asset acquisition, EMI deficit burn, salary SIP coupling, `scenario_bands`, and `sensitivity_matrix` using authoritative Supabase data. |

---

## Phase 2 — Advanced Investment Management

| Feature | Status | Evidence / File Paths | Gaps / Notes |
|---|---|---|---|
| **Stocks, MF, Bullion, Crypto, Bonds, F&O Modules** | `ALREADY IMPLEMENTED` | `src/components/{Stocks,MutualFunds,GoldSilver,Crypto,Bonds,Fno}Section.tsx`, `src/app/api/v1/{stocks,mutual-funds,bullion,crypto,bonds,fno}/*` | All wired to Supabase + live quote/NAV/market APIs. |
| **FIFO Cost Basis, Realised/Unrealised P&L, XIRR, TWR** | `ALREADY IMPLEMENTED` | `calculation_engine/modules/investment_engine.py`, `src/lib/engine/portfolioEngine.ts`, `src/app/api/v1/analytics/tax/route.ts` | Flags undated transactions, includes `DRIP`/`DIVIDEND_REINVEST`, fetches lot charges, and applies Sec 112A/111A/cess rules. |
| **Concentration (HHI), Sharpe, Sortino, VaR, CVaR, Rebalancing** | `ALREADY IMPLEMENTED` | `calculation_engine/modules/risk_allocation_engine.py`, `src/lib/engine/riskAllocationEngine.ts`, `src/components/StocksSection.tsx` | Classifies Debt/Liquid MFs & Gold ETFs accurately and surfaces portfolio HHI diagnostics in the Allocation UI. |
| **Corporate Actions (Split, Bonus, Rights, Merger, Demerger)** | `ALREADY IMPLEMENTED` | `supabase/migrations/20261222000001_*.sql`, `investment_engine.py`, `portfolioEngine.ts`, `analytics/tax/route.ts` | DB CHECK constraints and FIFO engines support splits, bonuses, rights, tax-neutral `MERGER_OUT`/`MERGER_IN`, and Sec 49(2C) `DEMERGER` cost splits. |
| **Dividend Management & Yield Forecasting** | `ALREADY IMPLEMENTED` | `src/app/api/v1/wealth/passive-income/route.ts`, `src/components/WealthVaultSection.tsx` | Separates `CONFIRMED_RECEIVED` vs `DECLARED_UPCOMING` dividends, reconciles `bond_transactions` coupons + FD interest, and computes `dividendYieldPct`. |
| **Fixed-Income Analytics (YTM, Accrued Interest, FD Maturity, Maturity Calendar)** | `ALREADY IMPLEMENTED` | `calculation_engine/modules/fixed_income_engine.py`, `src/lib/engine/fixedIncomeEngine.ts`, `src/app/api/v1/fixed-deposits/route.ts`, `src/components/FixedIncomeAnalyticsCard.tsx`, `src/components/BondsSection.tsx`, `WealthVaultSection.tsx` | Full Python & TS parity for YTM, duration, accrued interest, FD maturity/premature withdrawal calculator, and manual Add Bond button. |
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
| **Liability, Loans & Credit Card Intelligence** | `ALREADY IMPLEMENTED` | `public.loans` (`20261223000001`), `/api/v1/loans`, `LoansSection.tsx`, `debt_engine.py`, `debtEngine.ts`, `creditCardMetrics.ts`, `AccountsSection.tsx` | Full Loan CRUD, amortisation/prepayment simulator, APR/min-due/fee tracking, and interactive Min vs Full CC Payoff calculator. |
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
| **Centralized Financial Calendar, In-App Notifications & Preferences** | `ALREADY IMPLEMENTED` | `in_app_notifications`, `notification_preferences`, `/api/v1/calendar/route.ts`, `/api/v1/notifications/route.ts`, `TopNav.tsx`, `SettingsSection.tsx` | Covers CC dues, EMIs, SIPs, FD maturities, bond coupons, insurance renewals, document expiries, Sec 234C tax dates, and configurable in-app alerts. |
| **Data Export, Workspace Wipe & Account Deletion** | `ALREADY IMPLEMENTED` | `src/app/api/v1/workspace/{export,wipe}/route.ts`, `src/app/api/v1/user/account/route.ts`, `20261221000002_*`, `src/components/SettingsSection.tsx` | Stage-tracked atomic deletion failing closed on partial errors, storage cleanup, and complete wealth/journal/vault export & wipe coverage. |
| **Immutable Transaction Audit Trail** | `ALREADY IMPLEMENTED` | `supabase/migrations/20261218000003_immutable_transaction_revisions.sql`, `20261218000004_*` | Append-only `transaction_revisions` serialized with advisory locks. |

---

## Phase 7 — Automation, Notifications & Monitoring

| Feature | Status | Evidence / File Paths | Gaps / Notes |
|---|---|---|---|
| **Cron Execution Locks, Outbox & Retries** | `ALREADY IMPLEMENTED` | `vercel.json`, `src/utils/{cronExecution,outboxWorker,recurringJobs}.ts`, `src/app/api/v1/jobs/recurring/route.ts` | All scheduled and recurring routes use constant-time `CRON_SECRET`, `claimCronExecution` locks, and transactional `job_outbox` retries. |
| **Telegram & Email Alerts (Resend)** | `ALREADY IMPLEMENTED` | `src/app/api/webhooks/telegram/route.ts`, `src/utils/resendMailer.ts`, `src/lib/backend/emailAlerts.ts` | Telegram webhook enforces `checkAndSetIdempotencyStrict` (`503` on Redis outage) + fail-closed rate limits; alert lists are purged on user deletion/wipe. |
| **Sentry & Structured Telemetry** | `ALREADY IMPLEMENTED` | `src/sentry.*.config.ts`, `src/utils/sentryScrub.ts`, `calculation_engine/api/sentry_init.py`, `src/utils/logger.ts` | `beforeSend` + `beforeSendTransaction` scrubbing, logger PAN/Aadhaar/email/OAuth/narration redaction, and 3-tier audit logging. |

---

## Phase 8 & 9 — Security, Database, UX & Mobile

| Feature | Status | Evidence / File Paths | Gaps / Notes |
|---|---|---|---|
| **Supabase Schema, RLS & Security Definer Hardening** | `ALREADY IMPLEMENTED` | `supabase/migrations/*` (`20261223000001_master_feature_expansion.sql` added `loans`, `fixed_deposits`, `vehicles`, `in_app_notifications`, `notification_preferences`, `ai_copilot_threads`, `ai_copilot_messages`), `scripts/backupVerify.sql` | 100% PGlite migration replay pass, strict authenticated-only RLS across all tables including all 7 new tables, `fn_wipe_user_data` coverage verified. |
| **API Auth, CSRF, Encryption & Env Isolation** | `ALREADY IMPLEMENTED` | `src/lib/backend/routeHandler.ts`, `src/utils/crypto.ts`, `src/utils/envIsolation.ts`, `src/app/api/v1/crypto/binance/connect/route.ts` | Full CSRF/Content-Type/rate-limit enforcement, read-only Binance `/apiRestrictions` verification, Vault upload pre-validation & SHA-256 duplicate guard. |
| **Web UI Feature Wiring, Search, `.xlsx` Export & Degraded Mode** | `ALREADY IMPLEMENTED` | `WealthIntelligencePanel.tsx`, `TaxSection.tsx`, `GoalsSection.tsx`, `LoansSection.tsx`, `StocksSection.tsx`, `MutualFundsSection.tsx`, `CommandPalette.tsx`, `OfflineBanner.tsx`, `src/utils/xlsxExport.ts` | Persistent AI threads, Tax dividends/lots/`.xlsx`, Goal priority/allocator, Mutual Fund overlap/benchmark, 17-entity search, and `OfflineBanner`. |
| **Expo Mobile App & Offline Engine** | `NEEDS IMPROVEMENT` | `mobile/src/**`, `mobile/src/engine/afceCore.ts`, `mobile/src/engine/money.ts` | Integer-paise math & `applyPercentageMoney`/`percentMoney` aligned with Web; Hub renders AI citations & simulation; offline crypto FX & Vault parity documented in `KNOWN_LIMITATIONS.md`. |
