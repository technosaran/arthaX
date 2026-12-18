# ArthaX — Financial Calculation Accuracy Report

**Audit Date:** 2026-12-18  
**Authoritative Engine:** Python `calculation_engine/` (`Decimal` arithmetic)  
**Fallback Engine:** TypeScript `src/lib/engine/embeddedEngine.ts` (integer-paise arithmetic) & Mobile `mobile/src/engine/afceCore.ts`

---

## 1. Calculation Contract & Monetary Precision

- **Decimal Core (`calculation_engine/core/precision.py`):**
  - Uses `decimal.Decimal` with `ROUND_HALF_UP`, currency-specific precision (`CURRENCY_PRECISION_MAP`: 2dp INR/USD/EUR/GBP/SGD/AED, 0dp JPY/KRW, 3dp KWD/BHD/OMR), 4dp units (`UNIT_PLACES`), and 4dp rates (`RATE_PLACES`).
  - Strictly rejects `bool`, `NaN`, `Inf`, empty strings, and invalid literals in `to_decimal(..., strict=True)`.
- **Explicit Availability & Status Enhancement (`2026-12-18`):**
  - Added `CalculationStatus` (`VALID`, `MISSING_INPUT`, `INVALID_INPUT`, `ZERO_DENOMINATOR`, `INCOMPLETE_COST_BASIS`, `STALE_MARKET_DATA`, `CALCULATION_ERROR`), `require_decimal()`, `divide_with_status()`, and `percentage_with_status()` (hardened with `localcontext(prec >= 60)` and `InvalidOperation`/`CALCULATION_ERROR` guarding uncovered by Hypothesis).
  - `portfolio_engine.py` (including per-holding `return_percent_defined` / `return_status` and unpriced holding propagation to `STALE_MARKET_DATA` -> `absolute_return_status = STALE_MARKET_DATA`, `absolute_return_percent_defined = None`), `investment_engine.py`, `networth_engine.py`, and TypeScript fallback `embeddedEngine.ts` (`executePortfolioMetricsTS` & `executeNetWorthTS`) emit `calculation_status`, `metric_statuses`, and nullable `*_defined` numeric fields (`None`/`null` when denominators are zero, cost basis is incomplete, or market valuation prices are missing).
  - **End-to-End Frontend & Notification Propagation (`2026-12-18`):**
    - `MutualFundsSection.tsx` displays `Absolute Return` (`absolute_return_percent_defined`), `cagr_inapplicable_reason`, calculation-status warning banners (`INCOMPLETE_COST_BASIS`, `STALE_MARKET_DATA`, `ZERO_DENOMINATOR`), and renders `N/A` when cost basis `<= 0`.
    - `StocksSection.tsx`, `BondsSection.tsx`, `GoldSilverSection.tsx` + `bullionCalculations.ts`, `DashboardSection.tsx` (`savingsRate` when `totalMonthIncome <= 0`), and `src/utils/telegram.ts` (`formatMutualFundsSummary`) render `N/A` on undefined zero-denominator percentages instead of masking them as `0.00%`.

---

## 2. Domain-by-Domain Verification

| Domain | Engine Module | Key Invariants Verified | Status |
|---|---|---|---|
| **Net Worth** | `networth_engine.py` + `embeddedEngine.ts` | `Net Worth = Total Assets - Total Liabilities`; overpaid credit cards (`bal < 0`) treated as liquid surplus; asset overdrafts deduct assets; FX fallback uses shared `resolve_usd_inr_fx` / `resolveUsdInrFxTS` (`UNAVAILABLE` / `STALE_MARKET_DATA` tracked). | **Verified** |
| **Portfolio Returns** | `portfolio_engine.py` + `embeddedEngine.ts` | Separate tracking for `unrealized_pnl`, `realized_pnl` (strict FIFO lot ordering across paid & zero-cost bonus/split shares), `dividends_interest`, `total_charges`, `total_withdrawals`, `absolute_return_percent` / `absolute_return_percent_defined` / `absolute_return_status`, `cagr_percent`, `xirr_percent` (including multi-root sign-flip detection), `twr` (start/end cash-flow timing), `modified_dietz` (exact day-weighted `(D-d_i)/D` formula); verified via hand-calculated unit regressions & Hypothesis invariants. | **Verified** |
| **Investment / FIFO** | `investment_engine.py` | Chronological FIFO lot queue; split/bonus cost-basis adjustment; sells exceeding open lots flagged `INCOMPLETE_COST_BASIS` / `REVIEW_REQUIRED` (no fabricated 100% gains). | **Verified** |
| **Indian Tax Engine** | `tax_engine.py` + `src/utils/taxRules.ts` + `embeddedEngine.ts` | AY `2026-2027` (`BUDGET_2025_NEW_REGIME`: 0-4-8-12-16-20-24L+ slabs, ₹75k std deduction, ₹60k/₹12L Sec 87A rebate excl. special rates) and Sec 111A (20%) / Sec 112A (12.5% > ₹1.25L) / Sec 50AA / Sec 115BBH verified against Finance Act 2025; `compare_regimes()` & `executeTaxRegimesTS()` both enforce combined Total Income (`normal + special_rate_income`) for Sec 87A threshold testing while rebating only normal slab tax; AY `2027-2028` retains explicit simulation disclaimers. | **Verified** (Advisory: requires external statutory sign-off before claiming filing-grade) |
| **F&O Quant & Charges** | `fno_engine.py` + `src/utils/fnoCalculations.ts` + `embeddedEngine.ts` + `api/v1/fno/positions/route.ts` | BSM pricing & Put-Call Parity, hybrid NR/Bisection IV solver with arbitrage bounds, ICAI Sec 44AB turnover, and date-effective Zerodha/statutory charge engine (`PRE_OCT_2024`, `FINANCE_ACT_2_2024`, and `FINANCE_ACT_2026` effective `2026-04-01`: `0.05%` FUT sell, `0.15%` OPT sell/exercise). Broker contract-note actuals strictly take priority (`BROKER_CONTRACT_NOTE`) over estimated statutory fallbacks (`ESTIMATED_STATUTORY_FALLBACK`). | **Verified** |
| **Reconciliation** | `reconciliation_engine.py` | Opening + Income - Expenses +- Transfers == Closing balance conservation; internal transfer pairs matched strictly without creating income/expense. | **Verified** |

---

## 3. Known Limitations & Remaining Risk

- **Tax Statutory Advisory:** AY `2027-2028` (`BUDGET_2026_NEW_REGIME`) remains subject to external tax-counsel sign-off before claiming filing-grade compliance; non-advisory disclaimers are retained (date-effective Finance Act 2026 F&O STT rates & contract-note actual overrides are now implemented in both Python and TypeScript).
- **Contract Versioning & Mobile Parity (`2026-12-18`):** Every calculation envelope now separates independent domain `formula_version` strings (`FNO_QUANT-FA2026-2.1.0`, `IN_TAX-FA2025-2.1.0`, `PORTFOLIO_FIFO_XIRR-2.1.0`, `NETWORTH_FX-2.0.0`, `INVESTMENT_FIFO-2.0.0`) from `engine_version` and keeps `valuation_date` strictly separate from observed `market_data_timestamp` (`None`/`null` unless quote/FX timestamp exists). Online Mobile routes tax calculations to `/api/v1/analytics/tax` while offline fallback uses `IN-ITA-2025-v3` (`offlineSubsetOnly: true`).
- **TypeScript Fallback Parity:** Complex domains (`expenses`, `income`, `reconciliation`, `investments`, `tax`) fail closed (`503`) if Python is unreachable rather than serving TS approximations; fallback-capable routes (`networth`, `portfolio`, `budget`, `tax/regimes`, `fno`, `debt`, `goals`, `portfolio-risk`, `forecast/runway`, `analytics/*`) tag `_engine: "ts_embedded_fallback"`.
