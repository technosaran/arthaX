# ArthaX — Feature Implementation Roadmap (Master Plan)

**Guiding Architecture Principles:**
1. **Zero Duplicate Engines:** Extend `debtEngine.ts` / `debt_engine.py`, `fixed_income_engine.py`, `health_score_engine.py` / `healthScoreEngine.ts`, `wealthForecastEngine.ts` / `wealth_forecast_engine.py`, `portfolioEngine.ts` / `portfolio_engine.py`, and existing API namespaces instead of creating parallel engines.
2. **Free & Low-Cost Stack Only:** Supabase PostgreSQL + Storage + Auth + RLS, Upstash Redis, Next.js App Router, Python FastAPI, zero paid dependencies, pure OOXML/Node `zlib` `.xlsx` builder.
3. **Incremental Forward Migrations:** All DB additions in additive timestamped migrations with strict `auth.uid()::text = user_id` RLS, FKs, indexes, and matching updates in `fn_wipe_user_data`, `fn_purge_user_revisions_for_account_deletion`, `/api/v1/workspace/export`, `scripts/backupVerify.sql`, and `scripts/verifyStagingIsolation.ts`.
4. **Test-Verified Delivery:** Every phase adds automated tests (`vitest`, `pytest`, PGlite migration replay + RLS, Playwright E2E) and closes with full suite + production build validation.

---

## Phase 1: Repository Feature Discovery & Documentation (`COMPLETE`)
- Full codebase audit across Sections 4–24.
- Deliverables: `docs/COMPLETE_FEATURE_INVENTORY.md`, `docs/FEATURE_GAP_ANALYSIS.md`, `docs/FEATURE_IMPLEMENTATION_ROADMAP.md`.

## Phase 2–7 Implementation Status (`COMPLETE`)
- All P0 defect fixes (`GAP-B1` through `GAP-B4`), additive migration `20261223000001_master_feature_expansion.sql`, 1:1 `fixedIncomeEngine.ts` parity, zero-dependency `xlsxExport.ts`, new APIs (`loans`, `fixed-deposits`, `vehicles`, `notifications`, `search`, `wealth/nominees`, `investments/transactions`, `investments/ledger`, `analytics/timeline`, `transactions/revisions`, `ai/history`, `settings/assumptions`), and corresponding Web UI modules have been implemented and verified after the final edit (`typecheck`: 0 errors, `lint`: 0 errors/0 warnings, `vitest`: 149 files / 1,096 tests passed, `pytest`: 452 tests passed, `mobile`: `tsc` 0 errors & `verifyAfceEngine.js` 4/4, `verifyStagingIsolation.ts`: PASS, `next build`: clean, `playwright`: 4/4, `npm audit --omit=dev`: 0 vulnerabilities).
- **Broken Defect Remediations:**
  - Fix `src/app/api/v1/wealth/passive-income/route.ts` column names (`type`, `amount`, `transaction_date`), reconcile `bond_transactions` (`COUPON_PAYOUT`), support `declared` dividends, dividend yield %, and FD interest.
  - Fix `src/components/GoalsSection.tsx` Monte Carlo payload contract and response field extraction; expose `priority`, `monthly_sip`, linked assets (non-double-counted), and competing-goal surplus allocation.
  - Fix `src/components/WealthVaultSection.tsx` duplicated tab JSX blocks (L870–1183 / L1325–1638) cleanly.
  - Fix `src/utils/zerodha.ts` SGB default coupon rate (`2.5%` instead of `7.5%`).
- **Additive Database Migration (`supabase/migrations/20261223000001_master_feature_expansion.sql`):**
  - `public.loans` (home, vehicle, personal, education, business, custom; principal, outstanding, APR, rate type, tenure, EMI, start/maturity dates, lender, `linked_account_id`, status).
  - `public.fixed_deposits` (bank, principal, interest rate, compounding frequency, payout method, start/maturity dates, TDS deducted, premature penalty %, auto-renew, status).
  - `public.vehicles` (name, vehicle type, purchase cost, current estimated value, purchase date, depreciation rate %, linked loan/insurance).
  - `public.credit_card_profiles` (or extended `accounts` columns: `apr_pct`, `min_due_pct`, `min_due_floor`, `annual_fee`, `late_fee`, `fee_waiver_spend`, `reward_point_value_inr`, `utilization_alert_threshold_pct`, linked one-to-one with `accounts`).
  - `public.in_app_notifications` & `public.notification_preferences` (durable DB notification center, read/dismissed timestamps, idempotent `dedup_key`, preferences persisted in Postgres rather than Redis-only).
  - `public.ai_copilot_threads` & `public.ai_copilot_messages` (persistent grounded AI conversation history per user).
  - Additive columns on existing tables:
    - `financial_document_vault`: `tags text[]`, `financial_year text`, `version integer DEFAULT 1`, `parent_document_id uuid`, `linked_entity_type text`, `linked_entity_id text`, `extracted_text text`, plus duplicate detection helper index on `(user_id, sha256_hash)`.
    - `family_goals`: `priority text DEFAULT 'MEDIUM'`, `monthly_sip numeric DEFAULT 0`, `linked_asset_ids text[]` (for explicit non-double-counted earmarking).
    - `accounts`, `insurance_policies`, `retirement_accounts`, `real_estate_properties`, `stock_holdings`, `mutual_fund_holdings`, `bond_holdings`, `fixed_deposits`: `nominee_name text`, `nominee_relation text`, `nominee_share_pct numeric` (where absent) so beneficiary coverage spans all wealth categories.
  - Update `fn_wipe_user_data`, `api/v1/workspace/export`, `scripts/backupVerify.sql`, and `scripts/verifyStagingIsolation.ts`.

## Phase 3: Banking, Credit Cards, Loans, Insurance, Fixed Income & Passive Income
- **Loans API & UI (`/api/v1/loans/**`, `LoansSection.tsx` + Sidebar nav `"loans"`):** Full CRUD, live amortisation schedule (`debtEngine.ts` / `debt_engine.py`), prepayment/EMI-change/rate-change interactive scenarios, interest vs principal chart, linked real estate/vehicle support.
- **Credit Card Intelligence:** Upgrade `AccountsSection.tsx` + `accountCreditMeta.ts` + `creditCardMetrics.ts` + `emailAlerts.ts` for APR/fees/MAD settings, interactive **Minimum vs Full Payment & Debt Payoff Comparison** powered by `/api/v1/calculations/debt`, and utilization threshold alerts (`>30%` / `>70%`).
- **Fixed Deposits, SGB, Vehicles & Insurance Upgrades:**
  - `/api/v1/fixed-deposits/**`, `/api/v1/vehicles/**`, `PATCH /api/v1/wealth` for editing real estate & insurance policies.
  - TypeScript parity `src/lib/engine/fixedIncomeEngine.ts` so FD maturity, YTM, accrued interest, and premature withdrawal estimates work seamlessly even if Python is sleeping.
  - FD & Vehicles panels in `WealthVaultSection.tsx` + manual Add Bond trigger in `BondsSection.tsx`.
  - Insurance tab fixes: real `dependents_count` from `family_members`, total non-property debt, `total_annual_premium`, `upcoming_renewals_60d`, `policy_number_masked`, `premium_frequency`, all 7 policy types, and linked Vault document picker.
- **Cash Runway History Fix:** Feed multi-month historical income/expense arrays from `/api/v1/analytics` into `/api/v1/calculations/forecast/runway` inside `DashboardSection.tsx`.

## Phase 4: Investments, Tax, Retirement, Goals & Financial Health
- **Investments (`Section 9`):**
  - `/api/v1/investments/transactions` & `/api/v1/investments/corporate-actions` (recording manual BUY/SELL/DIVIDEND/SPLIT/BONUS/RIGHTS/DEMERGER cleanly into `stock_transactions` & `mutual_fund_transactions` with atomic holding cost/qty updates).
  - `/api/v1/investments/ledger` unified cross-asset ledger route + UI view (`Stocks`, `MF`, `Bonds`, `Bullion`, `Crypto`, `F&O`).
  - Portfolio Intelligence upgrades: Equity & Total Portfolio XIRR, Mutual Fund Overlap & Diversification Matrix (`MutualFundsSection.tsx`), Benchmark comparison (Nifty 50 / broad index baseline vs portfolio CAGR/XIRR), and Max Drawdown / Sharpe / VaR surface when valuation history exists.
- **Tax (`Section 11`):**
  - Aggregate dividend income + FD/bond/SGB interest into `/api/v1/analytics/tax` and display Dividend/Interest Tax Summary in `TaxSection.tsx`.
  - Auto-prefill 80C/80D/80CCD(1B)/(2)/24(b) from `retirement_accounts`, `insurance_policies`, and `loans`; persist regime assumptions in `user_settings`.
  - Add open/closed **Tax-Lot Inspector** table (buy date, days to LTCG, lot STCG/LTCG preview) and native multi-sheet `.xlsx` tax workbook export (`src/utils/xlsxExport.ts`).
- **Retirement & Financial Health (`Sections 12 & 14`):**
  - Retirement early/standard/delayed comparison + drawdown schedule chart (`corpus_depletion_age`) + Optimistic/Base/Pessimistic bands from `wealth-forecast`.
  - Add `passive_income_ratio` to `health_score_engine.py` & `healthScoreEngine.ts` (parity-tested), pass all 13 inputs (real EMIs from `loans`, credit limits/utilization from `accounts`, HHI, expense history) from `WealthIntelligencePanel.tsx`, and surface transparent formula methodology + missing-data links.

## Phase 5: Calendar, In-App Notifications & Document Vault
- **Calendar & Notifications (`Section 15`):**
  - Expand `/api/v1/calendar/route.ts` to emit FD maturities, Document Vault expiry dates, Bond coupon dates, and MF SIP days.
  - Add `/api/v1/notifications/route.ts` (`GET`, `PATCH` mark-read/dismiss, `PUT` preferences) + dispatch logic inside `automation/cron/route.ts` & `emailAlerts.ts` (overdue CC/EMI/SIP missed-payment alerts, upcoming renewals, FD maturities, document expiry, utilization breach) backed by durable `dedup_key`.
  - Add Notification Bell + Drawer in `TopNav.tsx`.
- **Document Vault (`Section 16`):**
  - Add search, tags, FY filter, version history (`POST` new version linking `parent_document_id`), duplicate SHA-256 warning/block, entity link selector, and all 8 document types in `WealthVaultSection.tsx` & `/api/v1/wealth/documents`.

## Phase 6: Ingestion UX, Integration Health, AI Copilot, Timeline, Family, Estate, Global Search & Degraded Mode
- **Ingestion & Integration Health (`Sections 17 & 18`):**
  - Statement History & Rollback UI (list imported `bank_statements` & `investment_statements`, preview confirmation flow in `StatementUploadModal.tsx`, atomic rollback calling `DELETE /api/v1/statements?purge_transactions=true`).
  - Unified **Integration Health Centre** inside `SettingsSection.tsx` rendering `recentJobs`, per-connector scopes/permissions, token expiry/health, last success vs failure timestamps, and inline sync errors.
- **AI Copilot (`Section 19`):**
  - Persist threads/messages in `ai_copilot_threads`/`ai_copilot_messages` via `/api/v1/ai/history` and render `assumptions` + `missingInformation` cards in `WealthIntelligencePanel.tsx`.
- **Timeline, Family & Estate (`Sections 20, 21, 22`):**
  - Period Wealth Explanation & Milestone Timeline (`/api/v1/analytics/timeline` returning period net worth delta attribution, `net_worth_snapshots` diff, `financial_life_events`, and `/api/v1/transactions/revisions` history viewer).
  - Family Role selector & Individual vs Household overview toggle in `FamilySection.tsx` (preserving strict single-tenant RLS safety).
  - Consolidated **Estate & Nominee Coverage Matrix** tab/section summarizing nominee coverage across bank accounts, investments, insurance, FDs, real estate, and linked Vault documents.
- **Global Search, Portability & Degraded Mode (`Sections 23 & 24`):**
  - Unified `GET /api/v1/search` spanning all asset/liability/transaction/vault/goal/family/loan/FD/policy entities, visible Search button in `TopNav.tsx`, and upgraded `CommandPalette.tsx`.
  - Workspace `.xlsx` workbook export + JSON backup validation/dry-run restore inspector.
  - Web `OfflineBanner.tsx` (`navigator.onLine` listener), mobile network/degraded banner + retry helper, and `DashboardSection.tsx` surfacing `truthMetadata.dataQualityClassification` & `staleWarnings`.

## Phase 7: Automated Verification & Documentation Closure
- Unit, financial parity (`pytest` + `vitest`), PGlite migration replay + two-user RLS isolation, API ownership tests, and Playwright E2E flows across all newly added modules.
- Update technical docs (`COMPLETE_FEATURE_INVENTORY.md`, `FEATURE_IMPLEMENTATION_STATUS.md`, `PRODUCTION_READINESS_REPORT.md`, `KNOWN_LIMITATIONS.md`).
- Full check suite (`typecheck`, `lint`, `mobile tsc` + `verifyAfceEngine`, `vitest`, `pytest`, `verifyStagingIsolation`, `next build`, `playwright`, `npm audit --omit=dev`).
