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
  - `portfolio_engine.py` (including per-holding `return_percent_defined` / `return_status`), `investment_engine.py`, `networth_engine.py`, and TypeScript fallback `embeddedEngine.ts` (`executePortfolioMetricsTS` & `executeNetWorthTS`) emit `calculation_status`, `metric_statuses`, and nullable `*_defined` numeric fields (`None`/`null` when denominators are zero or cost basis is incomplete).
  - **End-to-End Frontend & Notification Propagation (`2026-12-18`):**
    - `MutualFundsSection.tsx` displays `Absolute Return` (`absolute_return_percent_defined`), `cagr_inapplicable_reason`, calculation-status warning banners (`INCOMPLETE_COST_BASIS`, `STALE_MARKET_DATA`, `ZERO_DENOMINATOR`), and renders `N/A` when cost basis `<= 0`.
    - `StocksSection.tsx`, `BondsSection.tsx`, `GoldSilverSection.tsx` + `bullionCalculations.ts`, `DashboardSection.tsx` (`savingsRate` when `totalMonthIncome <= 0`), and `src/utils/telegram.ts` (`formatMutualFundsSummary`) render `N/A` on undefined zero-denominator percentages instead of masking them as `0.00%`.

---

## 2. Domain-by-Domain Verification

| Domain | Engine Module | Key Invariants Verified | Status |
|---|---|---|---|
| **Net Worth** | `networth_engine.py` + `embeddedEngine.ts` | `Net Worth = Total Assets - Total Liabilities`; overpaid credit cards (`bal < 0`) treated as liquid surplus; asset overdrafts deduct assets; FX fallback uses shared `resolve_usd_inr_fx` / `resolveUsdInrFxTS` (`UNAVAILABLE` / `STALE_MARKET_DATA` tracked). | **Verified** |
| **Portfolio Returns** | `portfolio_engine.py` + `embeddedEngine.ts` | Separate tracking for `unrealized_pnl`, `realized_pnl` (FIFO), `dividends_interest`, `total_charges`, `total_withdrawals`, `absolute_return_percent` / `absolute_return_percent_defined` / `absolute_return_status`, `cagr_percent`, `xirr_percent`, `twr`, `modified_dietz`; verified across partial FIFO sales, zero-cost-basis bonus shares, and sell-exceeding-lots cases. | **Verified** |
| **Investment / FIFO** | `investment_engine.py` | Chronological FIFO lot queue; split/bonus cost-basis adjustment; sells exceeding open lots flagged `INCOMPLETE_COST_BASIS` / `REVIEW_REQUIRED` (no fabricated 100% gains). | **Verified** |
| **Indian Tax Engine** | `tax_engine.py` + `src/utils/taxRules.ts` | AY `2026-2027` (`BUDGET_2025_NEW_REGIME`: 0-4-8-12-16-20-24L+ slabs, ₹75k std deduction, ₹60k/₹12L Sec 87A rebate excl. special rates) and Sec 111A (20%) / Sec 112A (12.5% > ₹1.25L) / Sec 50AA / Sec 115BBH verified against Finance Act 2025; AY `2027-2028` (`BUDGET_2026_NEW_REGIME`) retains explicit simulation disclaimers. | **Verified** (Advisory: requires external statutory sign-off before claiming filing-grade) |
| **F&O Quant & Charges** | `fno_engine.py` + `src/utils/fnoCalculations.ts` | BSM pricing & Put-Call Parity, hybrid NR/Bisection IV solver with arbitrage bounds, Zerodha charges parity, ICAI Sec 44AB turnover. **Statutory Note:** Theoretical charge estimator uses `0.02%` FUT / `0.125%` OPT STT; Finance Act 2026 raised F&O STT to `0.05%` FUT / `0.15%` OPT effective April 1, 2026 when contract-note exact STT is not supplied. | **Verified** (Theoretical STT schedule flagged in `R-04`) |
| **Reconciliation** | `reconciliation_engine.py` | Opening + Income - Expenses +- Transfers == Closing balance conservation; internal transfer pairs matched strictly without creating income/expense. | **Verified** |

---

## 3. Known Limitations & Remaining Risk

- **Tax & F&O Statutory Advisory (`R-04`):** AY `2027-2028` (`BUDGET_2026_NEW_REGIME`) remains subject to external tax-counsel sign-off, and theoretical F&O charge estimation should be superseded by contract-note actuals or updated for Finance Act 2026 (`0.05%` FUT / `0.15%` OPT STT effective 2026-04-01) when broker sync overrides are absent; non-advisory disclaimers are retained.
- **TypeScript Fallback Parity:** Complex domains (`expenses`, `income`, `reconciliation`, `investments`, `tax`) fail closed (`503`) if Python is unreachable rather than serving TS approximations; fallback-capable routes (`networth`, `portfolio`, `budget`, `tax/regimes`, `fno`, `debt`, `goals`, `portfolio-risk`, `forecast/runway`, `analytics/*`) tag `_engine: "ts_embedded_fallback"`.
