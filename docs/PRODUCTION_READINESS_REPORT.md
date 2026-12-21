# ArthaX — Production Readiness & Evolution Implementation Report

**Report Date:** 2026-12-21  
**Base Commit Audited & Stabilized:** `fc8584e` (`main` + post-commit stabilization hardening)  
**Scope:** Stabilization & Independent Reference Verification Pass on `fc8584e` across Global Search fail-closed error handling, Missing-Schema (`42P01`) `503 SCHEMA_MIGRATION_PENDING` & Truth Layer `INCOMPLETE` propagation, `Decimal`/Integer-Paise What-If trajectories, FD Periodic Payout vs Cumulative compounding separation, Corporate Action (`DEMERGER` Sec 49(2C), `MERGER_OUT` Sec 47(vii), `SPLIT`, `BONUS`) & Indian Statutory Tax reference verification, Scheduled Cron notification discovery, and `render.yaml` origin cleanup.

---

## 1. Executive Verification Summary (Post-Final-Edit)

All automated checks executed after the final code edit exited with status `0`:

| Verification Check | Command | Observed Result |
|---|---|---|
| **Web TypeScript Typecheck** | `npm run typecheck` (`tsc --noEmit`) | **0 errors** |
| **ESLint Static Analysis** | `npm run lint` (`eslint`) | **0 errors, 0 warnings** |
| **Mobile TypeScript Typecheck** | `cd mobile && npx tsc --noEmit` | **0 errors** |
| **Mobile AFCE Math Verification** | `cd mobile && node scripts/verifyAfceEngine.js` | **4/4 suites passed (100%)** |
| **Vitest (Unit, API, RLS, PGlite Replay, Parity)** | `npm run test` (`vitest run --maxWorkers=2`) | **149 passed (149 files), 1,104 passed (1,104 tests)** |
| **Pytest (AFCE Engines, Parsers, Security, FastAPI)** | `npm run test:py` | **456 passed (456 tests)** |
| **Staging Two-User RLS & Env Isolation** | `npx tsx --env-file=.env.local scripts/verifyStagingIsolation.ts` | **PASS (Verified anon isolation, RPC auth, and 0 cross-user rows across 10 core tables on staging)** |
| **Playwright End-to-End (Mocked Multi-Tenant E2E)** | `npm run test:e2e` | **4/4 Chromium tests passed against mock backend** |
| **Next.js Production Build** | `npm run build` | **Compiled cleanly (all 97 App Router routes & pages)** |
| **Production Dependency Security Audit** | `npm audit --omit=dev` | **0 vulnerabilities** |

> **Note:** Real staging `supabase db push` (GitHub migration workflow `#70`) and production Supabase migrations remain deferred/blocked externally: fresh PGlite migration replay passes locally, while `.github/workflows/supabase_migrations.yml` `deploy-staging` requires `SUPABASE_ACCESS_TOKEN`, `STAGING_SUPABASE_DB_PASSWORD`, and `STAGING_SUPABASE_PROJECT_ID=vpqsjvnfiilxxqpnfbqb` (matching `.github/workflows/supabase_migrations.yml`) configured inside the GitHub Actions `staging` environment. No production migration or production data mutation was executed.

---

## 2. Features Already Present, Improved & Newly Implemented

### A. Completed and Tested
1. **Financial Health Score Engine (`HealthScoreEngine` + TS parity + Dashboard UI)**
   - Files: `calculation_engine/modules/health_score_engine.py`, `src/lib/engine/healthScoreEngine.ts`, `calculation_engine/api/calculation_routes.py` (`POST /calculations/health-score`), `src/components/WealthIntelligencePanel.tsx`.
   - Deterministic 7-component scoring (`savings_rate`, `debt_to_income`, `emergency_fund`, `liquidity`, `diversification`, `expense_stability`, `obligations_utilization`) with explicit `OBSERVED`/`MISSING` completeness tracking and score change explanation.
2. **30 / 60 / 90-Day Cash Flow Forecasting & Wealth/Scenario Simulator (`WealthForecastEngine` + TS parity + Dashboard UI)**
   - Files: `calculation_engine/modules/wealth_forecast_engine.py`, `src/lib/engine/wealthForecastEngine.ts`, `calculation_engine/api/calculation_routes.py` (`POST /calculations/forecast/cashflow`, `/calculations/wealth-forecast`, `/calculations/scenario-simulate`), `src/components/WealthIntelligencePanel.tsx`.
   - Separates `ACTUAL`, `ESTIMATED`, and `PREDICTED` values; computes `best_case`/`base_case`/`adverse_case` nominal & inflation-adjusted trajectories; runs non-mutating what-if simulations (salary %, job loss months, major expense, extra SIP, loan prepayment, market shock).
3. **Fixed Income Analytics (`FixedIncomeEngine` + UI Card)**
   - Files: `calculation_engine/modules/fixed_income_engine.py`, `calculation_engine/api/calculation_routes.py` (`POST /calculations/fixed-income`), `src/components/FixedIncomeAnalyticsCard.tsx` (rendered in `src/components/BondsSection.tsx`).
   - Safeguarded Newton-Raphson/bisection YTM solver, Macaulay/Modified duration, 30/360 & Actual/Actual accrued interest, coupon/maturity calendar, and FD maturity/reinvestment projections.
4. **Wealth Management Expansion (`WealthModulesEngine` + DB + API + `WealthVaultSection` UI)**
   - Files: `supabase/migrations/20261220000001_wealth_expansion_and_reconciliation.sql` (`real_estate_properties`, `insurance_policies`, `retirement_accounts`), `calculation_engine/modules/wealth_modules_engine.py`, `src/app/api/v1/wealth/route.ts`, `calculation_engine/api/calculation_routes.py` (`POST /calculations/wealth-modules`), `src/components/WealthVaultSection.tsx`, `src/components/Sidebar.tsx`, `src/app/HomeClient.tsx`.
   - Enforces non-double-counting for property loans linked to `accounts`, insurance HLV/health adequacy & 60-day renewal/nominee checks, and EPF/PPF/NPS retirement corpus & SWR drawdown modeling.
5. **Centralized Reconciliation Centre (`reconciliation_issues` + API + Dashboard UI)**
   - Files: `supabase/migrations/20261220000001_wealth_expansion_and_reconciliation.sql`, `src/app/api/v1/reconciliation/issues/route.ts`, `src/components/WealthIntelligencePanel.tsx`.
   - Scans statements, missing stock/MF market prices, and potential duplicate expenses; tracks `OPEN`/`APPROVED`/`RESOLVED`/`DISMISSED` states without silent overwrites.
6. **Excel `.xlsx` Reader, Credit Card Statement Adapter, Multi-Broker CSV/XLSX (Zerodha/Groww/Upstox/Angel One) & Web Upload UI**
   - Files: `calculation_engine/bank_ingestion/xlsx_reader.py`, `calculation_engine/bank_ingestion/credit_card_adapter.py`, `calculation_engine/bank_ingestion/parser_registry.py`, `calculation_engine/investment_ingestion/broker_csv_adapter.py`, `calculation_engine/investment_ingestion/parser_registry.py`, `calculation_engine/investment_ingestion/models.py`, `src/lib/backend/uploadValidation.ts`, `src/app/api/v1/statements/upload/route.ts`, `src/app/api/v1/investments/statements/upload/route.ts`, `src/components/StatementUploadModal.tsx`.
7. **AI Financial Assistant Grounding & PII Minimization**
   - Files: `src/utils/financialRag.ts`, `src/app/api/v1/ai/ask/route.ts`.
   - Injects deterministic Health Score, 30/60/90 Cash Flow Forecast, and Automated Insights with `[FACT]`/`[ESTIMATE]`/`[PREDICTION]` tags and masks raw account digits.
8. **Financial Calendar, Recurring Intelligence, Stress Testing, Financial Truth Layer, P2 Wealth Modules & Auditable Account Deletion**
   - `src/app/api/v1/analytics/route.ts`: Unified Real Estate valuation, unlinked property loans, Retirement corpus, and `truthMetadata` provenance + stale valuation warnings into authoritative `AnalyticsSummary` & `net_worth_snapshots`.
   - `src/app/api/v1/investments/journal/route.ts`, `src/app/api/v1/wealth/life-events/route.ts`, `src/app/api/v1/wealth/passive-income/route.ts`, `src/app/api/v1/wealth/documents/route.ts`, `supabase/migrations/20261221000002_financial_truth_journal_life_events_documents.sql`, `src/components/WealthVaultSection.tsx`: Full backend + RLS + private `financial-vault` storage + UI tabs for Investment Decision Journal, Financial Life Events Manager, Confirmed vs Expected Passive Income Tracker, and Document & Estate Nominee Vault.
   - `src/lib/backend/nlWhatIfEngine.ts`, `src/lib/engine/wealthForecastEngine.ts`, `calculation_engine/modules/wealth_forecast_engine.py`, `src/app/api/v1/ai/ask/route.ts`: Deterministic Natural-Language What-If accounting modeling owned asset initial values, transaction costs (8% vehicle RTO / 6% stamp duty), asset depreciation/appreciation (-15% p.a. vehicle / +4% p.a. home), loan principal/liability, monthly EMI, cash/investment liquidation, strict invalid/negative/extreme rejection, and authoritative Supabase baseline queries (removing formatted RAG string parsing).
   - `src/app/api/v1/analytics/route.ts`: Fail-closed Financial Truth Layer tracking `sourceAvailability`, `degradedSources`, `incompleteData`, `reconciliation.netWorthIdentityDelta`, and `freshness`, ensuring missing tables or DB query outages surface `INCOMPLETE` status instead of zero-valued `VERIFIED` assets and skip overwriting `net_worth_snapshots`.
   - `src/app/api/v1/calendar/route.ts` & `src/components/WealthIntelligencePanel.tsx`: Unified Financial Calendar (`CREDIT_CARD_DUE`, `EMI_OR_LOAN`, `SIP_OR_INVESTMENT`, `RECURRING_BILL`, `EXPECTED_INCOME`, `BOND_MATURITY`, `INSURANCE_RENEWAL`, `RETIREMENT_MATURITY`, and statutory Sec 234C/139 `TAX_DEADLINE`) + Recurring Intelligence tab powered by `/api/v1/calculations/analytics/recurring-predict`.
   - `calculation_engine/modules/wealth_forecast_engine.py`, `src/lib/engine/wealthForecastEngine.ts`: Expanded hypothetical stress testing (`interest_rate_delta_pct`, `inflation_delta_pct`, `fx_usd_inr_shock_pct`, `real_estate_shock_pct`) marked explicitly `HYPOTHETICAL_STRESS_TEST_NOT_A_FORECAST`.
   - `src/app/api/v1/workspace/export/route.ts`, `src/app/api/v1/workspace/wipe/route.ts`, `supabase/migrations/20261221000001_wipe_wealth_tables.sql`, `supabase/migrations/20261221000002_financial_truth_journal_life_events_documents.sql`, `src/app/api/v1/user/account/route.ts`, `src/components/SettingsSection.tsx`, `src/lib/backend/routeHandler.ts`: Durable Redis-checkpointed self-service `DELETE /api/v1/user/account` (`DELETE MY ACCOUNT`) with recursive paginated storage object deletion (never skipping real storage errors), verified MCP token revocation & Redis cache purge before Auth deletion, retryable partial-failure recovery, private `financial-vault` `storage.objects` RLS policies, Zod `schema` body validation on `DELETE` routes, and full export/wipe coverage across all newly added tables.
   - `vitest.config.mjs` & `tests/securityHardening202612.test.ts`: Test runtime isolation preventing `VERCEL_ENV=production` leaks into Vitest while preserving all real `envIsolation.ts` production checks.
9. **Security, Consistency & Accessibility Fixes**
   - `src/app/api/webhooks/telegram/route.ts`: Fixed silent 200 drop on Redis outage (now returns HTTP `503` via `checkAndSetIdempotencyStrict`), added `failClosed: true` chat rate limiting, and aligned Telegram portfolio valuation to prefer live `current_price`/`current_rate_per_gram` with `money.ts` precision.
   - `src/app/api/health/route.ts`, `src/app/api/v1/integrations/gmail/callback/route.ts`, `src/app/api/v1/integrations/zerodha/callback/route.ts`: Standardized IP extraction via `getClientIp(req)`.
   - `calculation_engine/api/rate_limit.py`: Hardened `extract_client_ip` on Render to prioritize `x-forwarded-for` public hops over `x-real-ip`.
   - `src/app/api/v1/automation/status/route.ts`, `src/app/api/v1/family/reconcile/route.ts`, `src/app/api/v1/transactions/reclassify/route.ts`: Added `failClosed: true` on POST rate limiting.
   - `src/app/api/v1/jobs/recurring/route.ts`: Exported `GET` + `POST` using shared `verifyCronRequestAuth`.
   - `calculation_engine/modules/portfolio_engine.py`: Included `DRIP`/`DIVIDEND_REINVEST` in `buy_types` and flagged `undated_transactions_count` + `review_required` instead of silently ignoring undated trades.
   - `calculation_engine/modules/risk_allocation_engine.py`: Added `_resolve_holding_sleeve` to classify debt/liquid/gold MFs and ETFs accurately instead of defaulting all MFs/ETFs to equity.
   - `calculation_engine/modules/tax_engine.py`: Used post-setoff capital gains in `special_rate_income_for_87a`.
   - `calculation_engine/bank_ingestion/models.py`: Added `account_holder_name` to `StatementMetadata` (fixing dead lookup in `gmail_service.py:1625`).
   - `mobile/src/engine/afceCore.ts` & `mobile/src/screens/*`: Aligned cashflow exclusions (`family_member_id`, `excluded_from_cashflow`) and added loading/empty states on `AccountsScreen` and `TransactionsScreen`.
   - `src/components/{ExpensesSection,IncomeSection,LedgerSection,TaxSection,SettingsSection}.tsx`: Added keyboard/ARIA accessibility on interactive elements and fixed initial loading/copy issues.
   - `render.yaml` & `scripts/qaFullFlowCheck.ts`: Added `https://arthax.technosaran.me` to `ALLOWED_ORIGINS` and fixed stale `"statements"` -> `"bank_statements"` table name.

10. **Post-`fc8584e` Stabilization & Precision Hardening (`main`)**
    - **Global Search Fail-Closed Error Handling:** `src/app/api/v1/search/route.ts` and `src/components/CommandPalette.tsx` now distinguish `COMPLETE`, `PARTIAL_RESULTS` (`degraded: true`, `failedSources`, `missingSchemaSources`), and `503 DATABASE_UNAVAILABLE` instead of silently returning empty search results on DB outages.
    - **Missing-Schema & Truth Completeness Guards:** `src/app/api/v1/loans/route.ts`, `src/app/api/v1/fixed-deposits/route.ts`, and `src/app/api/v1/vehicles/route.ts` return `503 SCHEMA_MIGRATION_PENDING` on missing-table `42P01` errors; `src/app/api/v1/analytics/route.ts` marks `incompleteData: true`, `dataQualityClassification: "INCOMPLETE"`, and `reconciliation.verified: false` on missing `loans`/`fixed_deposits`/`vehicles` tables; `src/app/api/v1/wealth/passive-income/route.ts`, `src/app/api/v1/wealth/nominees/route.ts`, and `src/app/api/v1/investments/ledger/route.ts` surface `degraded`/`missingSchemaSources`/`failedSources`; and `LoansSection.tsx` / `WealthVaultSection.tsx` render non-silent failure banners.
    - **What-If Exact Monetary Arithmetic:** `calculation_engine/modules/wealth_forecast_engine.py` (`Decimal` quantized `ROUND_HALF_UP`) and `src/lib/engine/wealthForecastEngine.ts` (integer paise `bigint`) eliminate IEEE-754 floating-point drift across trajectories and scenario simulations.
    - **FD Payout vs Cumulative Separation:** `calculation_engine/modules/fixed_income_engine.py`, `src/lib/engine/fixedIncomeEngine.ts`, and `src/app/api/v1/fixed-deposits/route.ts` separate `MONTHLY_PAYOUT`/`QUARTERLY_PAYOUT`/`ANNUAL_PAYOUT` simple periodic distributions from `CUMULATIVE` compounding.
    - **Corporate Actions & Tax Reference Verification:** Fixed `DEMERGER` Sec 49(2C) `remaining_cost` mutation in `calculation_engine/modules/investment_engine.py` and added `DEMERGER` + tax-neutral Sec 47(vii) `MERGER_OUT` parity in `src/lib/engine/portfolioEngine.ts` and `calculation_engine/modules/tax_engine.py`, verified with independent reference cases alongside AY 2025-26/2026-27 tax, surcharge marginal relief, and 15% equity surcharge cap checks.
    - **Scheduled Notifications Reliability:** `src/app/api/v1/automation/cron/route.ts` and `src/app/api/v1/jobs/recurring/route.ts` scan `user_settings`, `notification_preferences`, `loans`, and `fixed_deposits` to generate scheduled notifications via durable jobs rather than relying on UI polling alone; `render.yaml` `ALLOWED_ORIGINS` is scoped cleanly to `https://arthax.vercel.app`.

### B. Free-Tier Architecture & Planned / Deferred Items
- See `docs/FREE_TIER_ARCHITECTURE_PLAN.md` for the full ₹0/month architecture replacing paid RBI Account Aggregators and paid broker feeds with free Gmail OAuth, CAS (CAMS/KFintech/NSDL/CDSL), CSV/XLSX broker exports (Zerodha, Groww, Upstox, Angel One), and public market feeds.
- **Planned / Deferred:** Splitting remaining >1,000-line monolithic React sections (`SettingsSection.tsx`, `FamilySection.tsx`, `BudgetsSection.tsx`), migrating remaining manual `useEffect` fetch sections to `@tanstack/react-query`, adding a standalone test runner inside `mobile/package.json`, and regenerating `src/types/database.types.ts` via `npm run db:types` against linked Supabase.

### D. Blocked by External Dependencies / Manual Configuration
1. **RBI Account Aggregator (AA) Integration:** Requires an RBI-licensed NBFC-AA / FIU or Sahamati TSP partnership (`BLOCKED BY EXTERNAL DEPENDENCY`).
2. **Groww / Upstox / Angel One Live OAuth Sync:** Requires registered partner API apps and secrets (`BLOCKED BY EXTERNAL DEPENDENCY`; CSV/CAS import works).
3. **Production Ops Manual Items (from `docs/PRODUCTION_READINESS_AUDIT_2027.md`):**
   - Apply pending migrations (`supabase/migrations/20261220000001_wealth_expansion_and_reconciliation.sql`, `supabase/migrations/20261221000001_wipe_wealth_tables.sql`, `supabase/migrations/20261221000002_financial_truth_journal_life_events_documents.sql`) via the controlled CI pipeline (`supabase_migrations.yml`) — staging push requires `SUPABASE_ACCESS_TOKEN` and `STAGING_SUPABASE_DB_PASSWORD` in GitHub Actions `staging` environment; production push requires protected `production` approval.
   - Primary domain uses the Vercel-provided domain `https://arthax.vercel.app` (no custom domain dependency required; optional custom domain / Resend DNS verification only if custom email branding is desired).
   - Sync Render `ALLOWED_ORIGINS` (`https://arthax.vercel.app` primary) and secrets (`UPSTASH_REDIS_REST_*`, `SUPABASE_SERVICE_ROLE_KEY`, `SENTRY_DSN`).
   - Supabase leaked-password protection (HaveIBeenPwned) requires Supabase Pro tier.
   - `render.yaml` uses free plan (512 MB RAM); heavy OCR on large multi-page PDFs should be monitored or upgraded if OOM occurs.
