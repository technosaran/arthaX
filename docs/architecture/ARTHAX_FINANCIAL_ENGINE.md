# ArthaX — Financial Accounting, Calculation & Intelligence Engine

**Updated:** 2026-12-29  
**Primary Modules:** `calculation_engine/modules/*`, `calculation_engine/core/*`, `src/lib/engine/*`, `src/lib/backend/{ledgerJournal,reconciliationScanner,nlWhatIfEngine}.ts`, `src/utils/{money,taxRules,transfers,fnoCalculations,gemini}.ts`

---

## 1. Double-Entry Immutable Accounting Core

### 1.1 Schema & Invariants (`20261229000002_double_entry_ledger_security_and_recon_audit.sql`)
- **`ledger_accounts`**: Per-user Chart of Accounts auto-provisioned by `src/lib/backend/ledgerJournal.ts` (`1000_CASH`, `2000_LIABILITY`, `3000_EQUITY`, `4000_INCOME`, `5000_EXPENSE`, plus linked `ASSET:*` and `LIAB:*` accounts mapped to `accounts.id`).
- **`ledger_journals`**: Records `entry_type` (`ORIGINAL` | `REVERSAL` | `ADJUSTMENT`), `reverses_journal_id`, `source_table`, `source_id`, `idempotency_key`, `entry_date`, and `currency`.
- **`ledger_postings`**: Stores integer `amount_paise BIGINT > 0`, `direction` (`DEBIT` | `CREDIT`), `currency`, and `fx_rate`.
- **Database Enforcement**:
  - `fn_enforce_balanced_ledger_journal` (`DEFERRABLE INITIALLY DEFERRED` constraint trigger) rejects any committed journal where `SUM(DEBIT) != SUM(CREDIT)` or posting count `< 2`.
  - `fn_block_append_only_audit_mutation` (`BEFORE UPDATE OR DELETE`) prevents in-place tampering on `ledger_journals`, `ledger_postings`, `reconciliation_issue_events`, and `security_events`.
  - `fn_post_ledger_journal(...)` `SECURITY DEFINER` RPC atomically posts balanced journals with `auth.uid()` / `service_role` authorization and idempotency guards.
- **Immutability & Revision Lineage**:
  - `transaction_revisions` triggers now capture immutable before/after JSONB snapshots across `expenses`, `income`, `transfers`, `stock_transactions`, `mutual_fund_transactions`, `bond_transactions`, and `bullion_transactions`.
  - `POST /api/v1/transactions`, `PATCH`/`DELETE /api/v1/transactions`, `POST`/`DELETE /api/v1/transfers`, and MCP write tools (`src/mcp/tools/recordAction.ts`) emit balanced `ORIGINAL` and compensating `REVERSAL`/`ADJUSTMENT` journals and gracefully report `SCHEMA_NOT_APPLIED` if a deployment environment has not yet applied migration `20261229000002`.
  - `GET /api/v1/ledger/journals` exposes journals, trial balance (`totalDebitsInr`, `totalCreditsInr`, `isBalanced`), and postings to `LedgerSection.tsx`.

---

## 2. Arithmetic Precision, FX & Rounding Policy

| Runtime | Representation | Rounding Policy | Source |
| --- | --- | --- | --- |
| **Python AFCE** | `decimal.Decimal` (`to_decimal(..., strict=True)`) | `ROUND_HALF_UP` (`0.01` currency, `0.0001` units/rates, `1e-8` crypto) | `calculation_engine/core/precision.py` |
| **TypeScript BFF & Fallback** | `BigInt` scaled paise (`toCents`, `addMoney`, `subMoney`, `mulMoney`, `divMoney`) | Exact half-up paise with 16-digit BigInt ratio scaling (`wealthForecastEngine.ts`) | `src/utils/money.ts`, `src/lib/engine/wealthForecastEngine.ts` |
| **Mobile Companion** | `BigInt` integer paise (`toCents`/`fromCents`) | Exact half-up paise (`1.005 -> 1.01`, `-1.005 -> -1.01`) | `mobile/src/engine/money.ts`, `mobile/src/engine/afceCore.ts` |

- **Currency Conversion & Staleness (`fx_policy.py`, `src/lib/engine/fxPolicy.ts`)**: Never converts INR and USD crypto silently without an explicit FX input; marks missing or `>24h` rates as `UNAVAILABLE` / `fx_is_stale: true`.
- **Calculation Provenance (`BaseCalculator` & `/api/v1/calculations/[...path]`)**: Every calculation output embeds a normalized `provenance` payload: `calculation_id`, `formula_version`, `authoritative_engine`, `currency`, `rounding_policy`, `calculated_at`, `source_timestamp`, `inputs`, and `explanation`, persisted asynchronously via `calculation_logger.py`.

---

## 3. Reconciliation Engine & Centre

- **Scanner (`src/lib/backend/reconciliationScanner.ts`)** & **Route (`src/app/api/v1/reconciliation/issues/route.ts`)**:
  - Executes multi-domain parity checks: bank statement continuity (`opening + credits - debits = closing`), canonical ledger vs source `expenses`/`income` flow parity, stock/MF/bond unit parity against holding ledgers, dividend/coupon vs bank credit matching, and transfer pair verification.
  - Populates `confidence_score` (`NUMERIC(4,3)`), `difference_amount`, `source_document`, and `suggested_correction` without auto-applying uncertain mutations.
  - Manual `APPROVE` / `RESOLVE` / `DISMISS` actions via `POST`/`PATCH` append immutable audit rows to `reconciliation_issue_events` and render in `ReconciliationCentreTab.tsx` and mobile `HubScreen.tsx`.

---

## 4. Corporate Actions, Asset-Class & Tax Modeling

- **Corporate Actions (`src/app/api/v1/investments/transactions/route.ts`, `tax_engine.py`, `investment_engine.py`)**:
  - Supports `BUY`, `SELL`, `BONUS`, `SPLIT`, `RIGHTS`, `DIVIDEND_REINVEST`, `MERGER_IN`, `MERGER_OUT`, and `DEMERGER` (`costSplitRatio` proportional cost-basis allocation).
  - Enforces `isBeforeLaunchCutoff`, `money.ts` BigInt math, `executeOptimisticHoldingWrite`, and compensating `rollbackTransactionRow` on partial failure.
- **Bullion (`networth_engine.py`, `bullionCalculations.ts`)**: Honors `purity_percentage`, `fine_rate_per_gram`, and `rate_is_24k` across `bullion_purity_summary` and Wealth Vault sleeves (`real_estate`, `retirement_accounts`, `fixed_deposits`, `vehicles`, `loans`).
- **Bonds & Fixed Income (`src/app/api/v1/bonds/holdings/route.ts`, `fixed_income_engine.py`)**: Attaches 30/360 and Actual/Actual `accrued_interest`, `days_accrued`, `ytm_computed`, `macaulay_duration_years`, `modified_duration_years`, and `totalAccruedInterest` directly on holdings responses.
- **F&O (`fno_engine.py`, `src/utils/fnoCalculations.ts`)**: Black-Scholes-Merton Greeks, hybrid Newton-Raphson/bisection IV solver, Zerodha charges, ICAI Sec 44AB turnover threshold checks, `notional_exposure`, and clearly labeled `estimated_margin_advisory` (`ESTIMATED_EXCHANGE_SPAN_EXPOSURE_NOT_BROKER_REPORTED`, never faking broker margin).
- **Indian Tax Engine (`tax_engine.py`, `tax_policy.json`, `src/utils/taxRules.ts`, `src/utils/taxAutoUpdater.ts`)**: Versioned presets for `AY 2024-25` through `AY 2027-28` (`LATEST_STATUTORY_AY`), strict FIFO lot matching (quarantining missing cost-basis sells as `INCOMPLETE_COST_BASIS`), Section 111A/112A/115BBH/50AA/234C/87A marginal relief, and `*.gov.in`/`*.nic.in`-restricted approval-gated rule updates (`AY 2027-28` remains `PENDING_EXTERNAL_CA_REVIEW` / advisory).

---

## 5. Forecasting, Risk Analytics & AI Assistant Safeguards

- **1/3/5/10-Year Wealth Forecasting (`wealth_forecast_engine.py`, `wealthForecastEngine.ts`, `WealthForecastTab.tsx`)**: Computes `milestone_horizons` (`1y`, `3y`, `5y`, `10y`) across base/best/adverse nominal & inflation-adjusted real wealth alongside Monte Carlo percentile bands (`p10`–`p90`) and explicit `assumptions_vs_historical` disclosures.
- **30/60/90 Cashflow & Shortage Alerts (`forecast_anomaly_engine.py`, `src/app/api/v1/calculations/[...path]/route.ts`)**: Models Holt damped-trend burn, income volatility, and dispatches deduplicated shortage warnings into `in_app_notifications`.
- **Portfolio Risk Analytics (`risk_allocation_engine.py`, `riskAllocationEngine.ts`, `PortfolioRiskTab.tsx`)**: Computes holding HHI, Effective N, `sector_concentration` (`sector_hhi`, `unspecified_weight_pct`), Sharpe, Sortino, Max Drawdown, Historical VaR/CVaR (95%), tax-aware/inflow-only rebalancing, MF overlap with constituent-holdings disclosure, and static benchmark `source_disclosure`.
- **AI Financial Assistant (`src/app/api/v1/ai/ask/route.ts`, `src/utils/gemini.ts`, `src/lib/backend/nlWhatIfEngine.ts`)**:
  - `fetchAuthoritativeWhatIfBaseline` values stocks and bullion using live quotes/rates (falling back to cost only if unpriced).
  - Scrubs PII/identifiers before LLM prompt dispatch, enforces SEBI non-advisory & stock-tip refusal policy, returns a structured `disclaimer` field, and surfaces `unparsedClauses` warnings when natural-language what-if clauses cannot be deterministically modeled.
