# ArthaX — Feature Gap Analysis (Sections 4–24)

**Audit Basis:** Direct inspection of source code, migrations, tests, and runtime contracts across Web, Next.js API, Python FastAPI, Supabase PostgreSQL, Redis, and Expo Mobile.

---

## Critical P0 Bugs & Broken Wiring Found & Resolved

| ID | Affected File(s) | Verified Defect | Resolution Status | Fix Applied |
|---|---|---|---|---|
| **GAP-B1** | `src/app/api/v1/wealth/passive-income/route.ts` & `src/app/api/v1/analytics/route.ts` | Queries used `stock_transactions.{trade_type, total_amount, trade_date}` and `mutual_fund_transactions.transaction_type` instead of `type`, `amount`, `transaction_date`. | **RESOLVED & TESTED** | Fixed column mapping across both routes and reconciled `bond_transactions` (`COUPON_PAYOUT`), `fixed_deposits`, `declaredIncome`, and `dividendYieldPct`. |
| **GAP-B2** | `src/components/GoalsSection.tsx` | Sent mismatched keys and read `json.data.success_probability_pct` on flat `GoalPlanningResult` (`monte_carlo.probability_of_success_pct`). | **RESOLVED & TESTED** | Aligned payload keys (`current_amount`, `planned_monthly_sip`, `months_remaining`, `expected_return_pct`, `volatility_pct`, `inflation_rate_pct`, `num_simulations`) and wired `priority`, `monthly_sip`, earmarked accounts, and competing-goal allocation. |
| **GAP-B3** | `src/components/WealthVaultSection.tsx` | Duplicate JSX branches for `life_events`, `journal`, `passive_income`, and `documents` tabs rendered twice vertically. | **RESOLVED & TESTED** | Removed duplicated JSX block (`L1325–1638`), refactored cleanly, and added FDs, Vehicles, Vault Search/Versioning, Retirement Scenarios, and Nominee Coverage Matrix. |
| **GAP-B4** | `src/utils/zerodha.ts` | SGB sync defaulted new Demat SGB holdings to `coupon_rate: 7.5` instead of statutory `2.5%` and ignored semi-annual coupon frequency. | **RESOLVED & TESTED** | Set SGB default coupon rate to `2.5%` and `coupon_frequency: "SEMI_ANNUAL"`. |

---

## Functional & Architectural Gaps by Domain

### 1. Credit Cards & Loans (Sections 5 & 6)
- **Severity:** High
- **Gaps Found:**
  - **No `loans` schema/API/UI (`Section 6`):** Existing `debt_engine.py` and `debtEngine.ts` (`/api/v1/calculations/debt`) implement amortisation, lump-sum prepayment impact, FOIR, and multi-debt snowball/avalanche, but have **0 callers** in UI or DB persistence beyond generic `accounts` liability rows.
  - **Incomplete Credit Card Intelligence (`Section 5`):** `accountCreditMeta.ts` only tracks `credit_limit`, `billing_cycle_day`, `payment_due_day`, `reward_points`. No storage or UI exists for APR, minimum due % / floor, annual/late fees, or fee waiver spend thresholds; `analyze_credit_cards` (minimum vs full payoff calculator) is unmounted in UI; utilization >30% / >70% does not fire proactive notifications.

### 2. Fixed Deposits, SGBs & Alternative Assets (Section 8)
- **Severity:** High
- **Gaps Found:**
  - **No `fixed_deposits` persistence/UI:** `calculate_fd_maturity` exists in `fixed_income_engine.py` (`PYTHON_ONLY_POST_ROUTES`), but users cannot manage individual FDs (principal, interest rate, compounding frequency, payout vs cumulative, maturity date, TDS, premature withdrawal penalty scenarios) outside a plain `accounts` cash balance.
  - **No TS fallback for Fixed Income:** `/api/v1/calculations/fixed-income` fails when Python backend is offline; needs clean TS parity module so FD/Bond/YTM/accrued calculations work even in degraded mode.
  - **Vehicles (`Section 8`) & Real Estate Edit:** No `vehicles` tracking (depreciation + linked loan) and no `PATCH` edit route for `real_estate_properties` / `insurance_policies`.

### 3. Insurance & Estate / Nominee Governance (Sections 7 & 22)
- **Severity:** Medium-High
- **Gaps Found:**
  - `WealthVaultSection.tsx` Insurance tab cannot edit policies, omits `MOTOR`/`HOME`/`OTHER` policy types, omits `premium_frequency` & `policy_number_masked` inputs, hardcodes `dependents_count: 2` when calling `wealth-modules`, ignores `upcoming_renewals_60d` and `total_annual_premium`, and lacks multi-year premium forecasting.
  - Nominees exist only on `insurance_policies.nominee_name` and optional `financial_document_vault` docs—bank/investment/retirement/property records lack nominee metadata and there is no consolidated **Beneficiary / Nominee Coverage Summary**.

### 4. Investments, Corporate Actions, Benchmark, Overlap & Passive Income (Sections 9 & 10)
- **Severity:** Medium-High
- **Gaps Found:**
  - **Manual Corporate Actions & Unified Investment Ledger:** DB `CHECK` constraints accept `SPLIT`, `BONUS`, `DEMERGER`, `RIGHTS`, `DIVIDEND`, `DRIP`, etc., and engines process them, but there is no manual Corporate Actions / Trade execution API or UI for Stocks/MFs and no unified cross-asset Investment Ledger route/view.
  - **Analytics Exposure:** `StocksSection.tsx` does not surface XIRR, realized vs unrealized attribution, or drawdown; `MutualFundsSection.tsx` lacks mutual fund overlap analysis and benchmark comparison.
  - **Passive Income:** Needs Declared / Expected / Confirmed status model, FD/SGB interest integration, bond coupon transaction reconciliation (`bond_transactions`), and dividend yield %.

### 5. Tax Management (Section 11)
- **Severity:** Medium
- **Gaps Found:**
  - `/api/v1/analytics/tax` omits dividend income (`stock_transactions`/`mutual_fund_transactions`) and FD/bond coupon interest aggregation.
  - `TaxSection.tsx` Regime Calculator inputs (`80C`, `80D`, `HRA`, `24(b)`, `NPS`) are ephemeral React state—not auto-populated from DB (`retirement_accounts`, `insurance_policies`, `loans`) or saved.
  - No open/closed lot-by-lot **Tax-Lot Inspector** UI and no native multi-sheet `.xlsx` tax/portfolio export.

### 6. Retirement, Goals & Financial Health (Sections 12, 13 & 14)
- **Severity:** Medium
- **Gaps Found:**
  - **Cash Runway (`DashboardSection.tsx:564-566`):** Passes single-month `[monthlyBurnEst]` array instead of multi-month historical arrays, neutering EWMA/Monte Carlo forecasting.
  - **Financial Health (`WealthIntelligencePanel.tsx:239-266`):** Passes only 5 of 13 inputs (`monthly_emi_obligations`, `credit_limit`, `credit_used`, `hhi_score`, `monthly_expense_history`, `upcoming_obligations_30d` omitted), leaving DTI/Credit Utilization incomplete; passive income ratio is missing from `health_score_engine.py` / `healthScoreEngine.ts`.
  - **Retirement & Scenarios (`Section 12`):** `wealth-forecast` (`/api/v1/calculations/wealth-forecast`) is never called by UI; `drawdown_schedule` / `corpus_depletion_age` and `scenario_bands` (`optimistic`/`base`/`pessimistic`) are ignored in UI; no early/delayed retirement age comparison.
  - **Goals (`Section 13`):** No DB/UI `priority`, `monthly_sip`, competing-goal surplus allocator UI, or non-double-counted asset linking.

### 7. Calendar, Notifications & Document Vault (Sections 15 & 16)
- **Severity:** High
- **Gaps Found:**
  - **In-App Notification Center & Durable Preferences:** Completely missing (`notifications` table, DB-backed notification preferences, unread counter + notification drawer in `TopNav.tsx`, overdue/missed CC/EMI/SIP alerts, FD maturity/document expiry/coupon/tax deadline dispatch).
  - **Calendar Completeness:** `/api/v1/calendar/route.ts` omits `financial_document_vault.expiry_date`, `bond_holdings.next_coupon_date`, `fixed_deposits` maturity, and `mutual_fund_holdings.sip_day`.
  - **Document Vault:** Missing full-text search, `tags`, `financial_year` filtering, duplicate `sha256_hash` detection/rejection on upload, version history (`parent_document_id`, `version`), and missing 2 doc types (`INVESTMENT_STATEMENT`, `RECEIPT`) + notes/date/retention inputs in UI.

### 8. Ingestion UX, Integration Health, AI Copilot, Timeline, Family, Global Search & Degraded Mode (Sections 17–24)
- **Severity:** Medium
- **Gaps Found:**
  - **Statement Preview & Rollback UI (`Section 17`):** `StatementUploadModal.tsx` commits immediately without preview step; `DELETE /api/v1/statements?purge_transactions=true` exists in API with no statement-history management UI.
  - **Integration Health Centre (`Section 18`):** `SettingsSection.tsx` does not display `recentJobs` from `/api/v1/automation/status`, separate last-success vs last-failure timestamps, token expiry timestamps, permission scopes, or Zerodha/Binance inline error banners.
  - **AI Copilot (`Section 19`):** No persistent conversation history (`ai_conversations` / `ai_messages`) and UI hides structured `simulation.assumptions` & `simulation.missingInformation`.
  - **Timeline & Wealth History (`Section 20`):** No period-over-period net worth attribution waterfall, snapshot comparison UI, or `transaction_revisions` viewer API/UI.
  - **Family (`Section 21`):** `family_members.role` is hardcoded `"member"`; no Shared vs Individual view toggle or role/household scoping UX.
  - **Global Search & Portability (`Section 23`):** `CommandPalette.tsx` is keyboard-only (not visible in `TopNav`), fans out 4 client requests with incomplete entity coverage (misses MFs, Bonds, Bullion, Crypto, F&O, Vault, Loans, Fixed Deposits, Insurance, Real Estate, Retirement), lacks `/api/v1/search`, lacks `.xlsx` export, and lacks JSON workspace backup validation/restore.
  - **Degraded Mode UX (`Section 24`):** No web/mobile `OfflineBanner` on connectivity loss; `DashboardSection.tsx` hides `truthMetadata.dataQualityClassification` (`STALE`/`INCOMPLETE`) and `staleWarnings`.
