# ArthaX — Financial Correctness Report

**Report Date:** 2026-12-21  
**Authoritative Calculation Engine:** Python `calculation_engine/` (`decimal.Decimal` with `ROUND_HALF_UP`)  
**Fallback / Edge Engine:** TypeScript `src/lib/engine/` (integer-paise `bigint`/`money.ts`) & Mobile `mobile/src/engine/afceCore.ts`

---

## 1. Monetary Precision & Valuation Policy

1. **Arithmetic Precision:**
   - Python core (`calculation_engine/core/precision.py`) enforces `Decimal` with `ROUND_HALF_UP`, rejecting `bool`, `NaN`, `Inf`, and invalid literals in strict parsing.
   - Fixed-income, debt, wealth, goal, and portfolio engines (`fixed_income_engine.py`, `debt_engine.py`, `wealth_forecast_engine.py`, `wealth_modules_engine.py`, `goal_engine.py`, `portfolio_engine.py`) were hardened to keep internal compounding, bisection solvers, and CAGR/TWR/XIRR boundaries in pure `Decimal`.
   - TypeScript (`src/utils/money.ts`, `src/lib/engine/wealthForecastEngine.ts`, `src/lib/engine/fixedIncomeEngine.ts`) uses integer-paise arithmetic and `ROUND_HALF_UP` parity (`tests/goldenFinancialParity.test.ts`).

2. **Standardized Missing-Price & Valuation Policy (`NetWorthEngine` <-> `executeNetWorthTS` <-> `/api/v1/analytics` <-> Telegram):**
   - **Live Quote Preferred:** Market valuation uses `current_price` / `current_nav` / `current_rate_per_gram` / `current_price_usd` when `> 0`.
   - **Disclosed Cost-Basis Fallback:** When live quote is unavailable (`<= 0`) and explicit unit cost basis (`avg_buy_price` / `avg_nav` / `face_value` / `avg_buy_price_usd`) or bullion `total_buy_price` is available, valuation falls back to cost basis, increments `unpriced_holdings_count`, sets `pricing_fidelity = "PARTIAL_FALLBACK"`, and sets `calculation_status = "STALE_MARKET_DATA"` with explicit warning messages.
   - **No Undisclosed `invested_amount` Market Substitution:** When both live market NAV/price AND unit cost basis are missing/zero (`<= 0`) for an active holding (`units > 0` / `qty > 0`), **neither Python nor TypeScript substitutes `invested_amount` as market valuation**. Instead:
     - Holding contributes `0.00` to market valuation,
     - `unavailable_holdings_count` and `unavailable_details` increment,
     - `calculation_status` and `metric_statuses.holdings_valuation` are set to `"MISSING_INPUT"`,
     - `valuation_warnings` explicitly reports the excluded holdings as `UNAVAILABLE`.
   - **FX Policy (`fx_policy.json`):** Hardcoded USD/INR fallback is disabled (`allow_hardcoded_fallback: false`). Missing/stale FX marks `fx_available: false` / `is_stale: true`, keeping USD crypto strictly separated from INR Net Worth totals.

---

## 2. Verified Engine Coverage

- **Pytest (`npm run test:py`):** `467 passed (467 tests)` covering Net Worth, Portfolio FIFO/XIRR/TWR/Dietz, Corporate Actions (`SPLIT`, `BONUS`, `RIGHTS`, `MERGER_IN/OUT`, `DEMERGER`, `DRIP`), Tax Engine (AY 2025-26/2026-27/2027-28, Sec 87A + special-rate gains, surcharge marginal relief), F&O date-effective NSE/SEBI charges, Fixed Income FD/Bond YTM & premature withdrawal, Goal Planning, Wealth Modules, Reconciliation, and Bank/Investment statement parsers.
- **Vitest Parity (`npm test`):** `tests/crossLanguageEngineParity.test.ts`, `tests/goldenFinancialParity.test.ts`, `tests/portfolioMetricsParity.test.ts`, `tests/fxParity.test.ts`, `tests/statutoryAndOutageResilience.test.ts`, and `tests/auditRemediation20261221.test.ts` (`152` files / `1,122` tests passed).
- **Mobile AFCE (`mobile/scripts/verifyAfceEngine.js`):** `4/4` suites passed.

---

## 3. Known Financial Disclaimers & Remaining Scope

- **Tax Advisory Disclaimer:** AY `2027-2028` (`BUDGET_2026_NEW_REGIME`) retains non-advisory simulation disclaimers pending independent tax-counsel sign-off against final gazetted rules.
- **Ingestion Coverage:** Bank & investment parsers validate opening/closing balances and debit/credit totals (`statement_validator.py`) before atomic DB ingestion; discrepancies quarantine to `REVIEW_REQUIRED`/`DISCREPANCY` (`422`) rather than importing silently.
