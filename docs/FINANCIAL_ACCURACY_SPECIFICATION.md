# ArthaX — Financial Accuracy Specification

**Last Updated:** 2026-12-20  
**Methodology Version:** `AFCE-v2.0`

---

## 1. Monetary Representation & Precision Policy
- **Python Canonical Core (`calculation_engine/core/precision.py`):** Uses `decimal.Decimal` (`ROUND_HALF_UP`) for ledger sums, FIFO lots, Indian tax slabs, surcharge marginal relief, and F&O statutory charges.
- **TypeScript Web & Mobile Core (`src/utils/money.ts`, `mobile/src/engine/money.ts`):** Uses `BigInt` scaled paise (1/100 INR) arithmetic (`roundMoney`, `addMoney`, `subMoney`, `mulMoney`, `divMoney`, `percentMoney`, `applyPercentageMoney`) with symmetric half-away-from-zero (`ROUND_HALF_UP`) rounding and strict IEEE-754 `Number.isSafeInteger` overflow failure (`InvalidMoneyError`).
- **Percentage Sign & Clamping Contract:**
  - `percentMoney(part, total, { clamp })`: computes `(part / total) * 100`. Financial KPIs (`savingsRatePercent`, budget utilization, ROI/P&L) pass `{ clamp: false }` so negative savings or >100% budget overruns are preserved faithfully.
  - `applyPercentageMoney(amount, percent)`: computes `amount * (percent / 100)` symmetrically on both Web and Mobile.

---

## 2. Net Worth & Cashflow Identity Contract
$$\text{Net Worth}_{\text{INR}} = (\text{Liquid Cash} + \text{Investments}_{\text{INR}} + \text{Real Estate Valuation} + \text{Retirement Corpus}) - (\text{Account Liabilities} + \text{Unlinked Property Loans})$$
- **Strict USD Currency Separation:** Crypto holdings (`crypto_holdings`) are reported in `usdPortfolio.cryptoUsd` and never mixed with unverified FX guesses into INR Net Worth in `/api/v1/analytics`.
- **Internal Transfer & Loan Anti-Double-Counting:**
  - Internal account transfers (`transfer_id` / `transaction_type = 'transfer'`) are excluded from genuine monthly income and expenses (`computeMonthlyCashflowTotals`).
  - Real estate mortgages linked via `real_estate_properties.linked_loan_account_id` are excluded from `unlinkedPropertyLoans` so liability balances in `accounts` are never double-counted.
  - Negative credit card/loan balances (overpayments) count toward liquid surplus rather than negative liabilities.

---

## 3. Natural-Language What-If & Wealth Forecast Modeling
- **Files:** `calculation_engine/modules/wealth_forecast_engine.py`, `src/lib/engine/wealthForecastEngine.ts`, `src/lib/backend/nlWhatIfEngine.ts`, `src/app/api/v1/ai/ask/route.ts`.
- **Purchase Accounting Rules:**
  - **Home / Property:** Asset added at purchase cost (+4% p.a. illustrative appreciation), 6% stamp duty/registration modeled as upfront sunk cash outflow, financed balance modeled as amortized loan liability (`8.5%`, 180 months default).
  - **Vehicle:** Asset added at purchase cost (-15% p.a. illustrative depreciation), 8% RTO/registration/insurance modeled as upfront sunk outflow, financed balance modeled as amortized loan liability (`9.5%`, 60 months default).
  - **Pure Consumption Expense:** Zero retained asset value.
- **Month-by-Month Trajectory (`_project_what_if_trajectory` / `projectWhatIfTrajectoryTS`):**
  - Disposable income (`monthly_income - monthly_expense - ongoing_added_emi + prepayment_freed_emi`) is evaluated monthly.
  - Planned SIPs consume available disposable cashflow first; salary changes (`salary_change_pct`) increase/decrease disposable cashflow and SIP funding capacity directly.
  - When `EMI > disposable income` (negative monthly cashflow), the deficit drains `liquid_cash`, then liquidates `market_assets`, and any remaining shortfall accumulates in `cumulative_cashflow_deficit` alongside `cashflow_exhaustion_month`—never clamped silently to zero.
- **Sensitivity & Scenario Bands:** Every simulation outputs `scenario_bands` (`optimistic`, `base`, `pessimistic`) and `sensitivity_matrix` (`return_rate` at `-2% / 0% / +2%` and `loan_rate` at `-1% / 0% / +2%`), classified `HYPOTHETICAL_STRESS_TEST_NOT_A_FORECAST`.
- **Authoritative Inputs:** `/api/v1/ai/ask` fetches structured balances, monthly cashflows, SIP amounts, and loan balances directly from Supabase tables and refuses personalized simulation (`INSUFFICIENT_BASELINE_DATA`) when account records are unavailable.

---

## 4. Investment FIFO, Corporate Actions, F&O & Tax Assumptions
- **Corporate Actions (`20261222000001`, `investment_engine.py`, `analytics/tax/route.ts`):** DB constraints and FIFO engines support `BUY`, `SELL`, `DIVIDEND`, `BONUS`, `SPLIT`, `RIGHTS`, `ALLOTMENT`, `MERGER_IN`, `MERGER_OUT` (tax-neutral Sec 47(vii)), `DEMERGER` (Sec 49(2C) `cost_split_ratio` carry-over), `BUYBACK`, `DRIP`, and `DIVIDEND_REINVEST`.
- **Tax Estimation (`tax_engine.py`, `analytics/tax/route.ts`):** Capital gains subtract fetched transaction charges/brokerage/taxes per lot, flag unmatched sells (`INCOMPLETE_COST_BASIS`) and undated trades (`MISSING_OR_INVALID_TRANSACTION_DATE_REVIEW_REQUIRED`), compute 4% Health & Education Cess (`healthEducationCess` / `totalEstimatedTaxWithCess`), and pass equity 111A/112A special-rate breakdown into surcharge marginal relief (`15%` HNI cap). Estimates carry explicit non-advisory statutory disclaimers (`TaxSection.tsx`).
- **F&O Execution & Strategy (`fno/portfolio.ts`, `fno/strategy.ts`):** Exit executions preserve caller-supplied `executed_at` timestamps; multi-leg payoff analysis exposes gross (`maxProfit`/`maxLoss`) and charge-adjusted (`netMaxProfit`/`netMaxLoss`) metrics.
