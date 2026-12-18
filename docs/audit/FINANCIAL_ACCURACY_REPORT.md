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
  - Added `CalculationStatus` (`VALID`, `MISSING_INPUT`, `INVALID_INPUT`, `ZERO_DENOMINATOR`, `INCOMPLETE_COST_BASIS`, `STALE_MARKET_DATA`, `CALCULATION_ERROR`), `require_decimal()`, `divide_with_status()`, and `percentage_with_status()`.
  - `portfolio_engine.py`, `investment_engine.py`, and `networth_engine.py` now emit top-level `calculation_status`, per-metric `metric_statuses`, and nullable `*_defined` numeric fields (`absolute_return_percent_defined`, `total_return_percent_defined`, `unrealized_return_percent_defined`, `realized_return_percent_defined`, `profit_factor_defined`) that return `None` when denominators are zero or cost basis is incomplete.

---

## 2. Domain-by-Domain Verification

| Domain | Engine Module | Key Invariants Verified | Status |
|---|---|---|---|
| **Net Worth** | `networth_engine.py` + `embeddedEngine.ts` | `Net Worth = Total Assets - Total Liabilities`; overpaid credit cards (`bal < 0`) treated as liquid surplus; asset overdrafts deduct assets; FX fallback uses shared `resolve_usd_inr_fx` / `resolveUsdInrFxTS` (`UNAVAILABLE` / `STALE_MARKET_DATA` tracked). | **Verified** |
| **Portfolio Returns** | `portfolio_engine.py` | Separate tracking for `unrealized_pnl`, `realized_pnl` (FIFO), `dividends_interest`, `total_charges`, `total_withdrawals`, `absolute_return_percent`, `cagr_percent` (disabled on irregular cashflows), `xirr_percent` (Newton-Raphson + multi-root scan + bisection fallback), `twr`, and `modified_dietz`. | **Verified** |
| **Investment / FIFO** | `investment_engine.py` | Chronological FIFO lot queue; split/bonus cost-basis adjustment; sells exceeding open lots flagged `INCOMPLETE_COST_BASIS` / `REVIEW_REQUIRED` (no fabricated 100% gains). | **Verified** |
| **Indian Tax Engine** | `tax_engine.py` + `src/utils/taxRules.ts` | Versioned AY `2024-2025` through `2027-2028` (`BUDGET_2026_NEW_REGIME`), Sec 50AA date-aware debt/hybrid MF rules, Sec 115BBH VDA 30% + 4% cess with zero loss offset, Sec 87A rebate + marginal relief. | **Verified** (Advisory: requires external statutory sign-off before claiming filing-grade) |
| **F&O Quant & Charges** | `fno_engine.py` + `src/utils/fnoCalculations.ts` | BSM pricing & Put-Call Parity, hybrid NR/Bisection IV solver with arbitrage bounds, Zerodha charges parity (brokerage, STT, NSE exchange, SEBI, stamp duty, 18% GST), ICAI Sec 44AB turnover. | **Verified** |
| **Reconciliation** | `reconciliation_engine.py` | Opening + Income - Expenses +- Transfers == Closing balance conservation; internal transfer pairs matched strictly without creating income/expense. | **Verified** |

---

## 3. Known Limitations & Remaining Risk

- **Tax Statutory Advisory (`R-04`):** AY `2027-2028` (`BUDGET_2026_NEW_REGIME`) and F&O STT/exchange rate tables are simulation parameters until independently signed off against final gazetted notifications; non-advisory disclaimers are retained.
- **TypeScript Fallback Parity:** Complex domains (`expenses`, `income`, `reconciliation`, `investments`, `tax`) fail closed (`503`) if Python is unreachable rather than serving TS approximations; fallback-capable routes (`networth`, `portfolio`, `budget`, `tax/regimes`, `fno`, `debt`, `goals`, `portfolio-risk`, `forecast/runway`, `analytics/*`) tag `_engine: "ts_embedded_fallback"`.
