# ArthaX — Financial Calculation Engine Specification

**Updated:** 2026-12-19  
**Shared Tax Policy Config:** `calculation_engine/config/tax_policy.json`  
**Authoritative Python Modules:** `calculation_engine/modules/` (`Decimal` `ROUND_HALF_UP`)  
**TypeScript Fallback & Web Engine:** `src/lib/engine/` + `src/utils/` (integer-paise helpers in `src/utils/money.ts`)  
**Mobile Offline Engine:** `mobile/src/engine/afceCore.ts` + `mobile/src/engine/money.ts`

---

## 1. Monetary Precision & Rounding Policy

- **Python (`calculation_engine/core/precision.py`):**
  - Uses `decimal.Decimal` with `ROUND_HALF_UP` quantization (`0.005 -> 0.01`, `-0.005 -> -0.01`).
  - Currency decimal precision (`CURRENCY_PRECISION_MAP`): 2 decimals (`INR`, `USD`, `EUR`, `GBP`, `SGD`, `AED`), 0 decimals (`JPY`, `KRW`), 3 decimals (`KWD`, `BHD`, `OMR`).
  - Intermediate calculations operate under `localcontext(prec >= 60)`; unit quantities preserve 4 decimals (`UNIT_PLACES`) and rates preserve 4 decimals (`RATE_PLACES`).
  - `to_decimal(..., strict=True)` rejects `bool`, `NaN`, `Inf`, and invalid literals.
- **TypeScript & Mobile (`src/utils/money.ts`, `mobile/src/engine/money.ts`):**
  - Converts inputs to integer minor units (`toCents` / paise with symmetric half-up tie-breaking) before `addMoney`, `subMoney`, `mulMoney`, `divMoney`, `sumMoney`, and `percentMoney`, avoiding IEEE-754 binary float drift (`0.1 + 0.2 === 0.3`).
- **Undefined Metrics (`CalculationStatus`):**
  - Engines propagate explicit status codes (`VALID`, `MISSING_INPUT`, `INVALID_INPUT`, `ZERO_DENOMINATOR`, `INCOMPLETE_COST_BASIS`, `STALE_MARKET_DATA`, `CALCULATION_ERROR`) and nullable `*_defined` numeric outputs (`None`/`null`) so zero-denominator or unpriced holdings render `N/A` in UI (`StocksSection`, `MutualFundsSection`, `BondsSection`, `GoldSilverSection`, `DashboardSection`) rather than fabricated `0.00%`.

---

## 2. Authoritative Calculation Ownership Matrix

| Domain | Primary / Authoritative Owner | TypeScript / Mobile Role | Cross-Language Parity / Tests |
|---|---|---|---|
| **Expenses / Income / Reconciliation** | Python `expense_engine.py`, `income_engine.py`, `reconciliation_engine.py` | TS calls `/api/py/*`; fail-closed `503` on engine-route bridge if Python unavailable | `test_expense_engine.py`, `test_income_engine.py`, `test_reconciliation_engine.py` |
| **Investment FIFO Lots** | Python `investment_engine.py` | Fail-closed `503` on `/api/v1/calculations/investments`; SQL ledger guard | `test_investment_engine.py`, `test_investment_cost_basis_integrity.py` |
| **Net Worth & Liquid Balances** | Python `networth_engine.py` + TS `embeddedEngine.ts` + `summarizeAccountBalances` | Dashboard & fallback execute deterministic integer-paise summary (excluding `INVESTMENT` wallets from liquid cash so holdings are not double-counted; overpaid credit cards treated as liquid surplus) | `tests/crossLanguageEngineParity.test.ts`, `tests/goldenFinancialParity.test.ts`, `tests/jan2027RolloverAndReconciliation.test.ts` |
| **Portfolio Valuation, XIRR, TWR, Modified Dietz** | Python `portfolio_engine.py` | TS `portfolioEngine.ts` fallback + live market enrichment (`/api/v1/analytics`) | `test_portfolio_engine.py`, `tests/portfolioMetricsParity.test.ts`, `tests/crossLanguageEngineParity.test.ts` |
| **Indian Income & Capital Gains Tax** | Shared `calculation_engine/config/tax_policy.json` consumed by Python `tax_engine.py` & TS `src/utils/taxRules.ts` | TS serves `/api/v1/analytics/tax` (FIFO equity/MF/bonds/bullion/crypto CG & Sec 87A); mobile online calls `/api/v1/analytics/tax`, offline uses `afceCore.ts` (`IN-ITA-2025-v3`) | `tests/taxRulesAndApi.test.ts`, `test_tax_engine.py`, `tests/crossLanguageEngineParity.test.ts` |
| **F&O Greeks, BSM, Charges, Turnover** | Shared modular TS `src/utils/fno/*` (`types`, `charges`, `greeks`, `portfolio`, `strategy`) + Python `fno_engine.py` | Interactive payoff/Greeks run locally in TS; server positions & Finance Act 2026 date-effective STT run in `/api/v1/fno/positions` & Python AFCE (broker contract-note actuals override statutory estimates) | `tests/fno.test.ts`, `tests/fnoQuantEngine.test.ts`, `tests/fnoCorrectnessRemediation.test.ts`, `test_fno_engine.py`, `tests/crossLanguageEngineParity.test.ts` |
| **Budgets & Pacing** | Python `budget_engine.py` (`amount ?? monthly_limit`) + TS `budgetUtils.ts` & `embeddedEngine.ts` | Browser filters & pacing (`calculateBudgetPace`, `prepareBudgetRollover`); mutations validated via `/api/v1/budgets` | `tests/budgets.test.ts`, `tests/budgetsAndGoalsApi.test.ts`, `tests/crossLanguageEngineParity.test.ts` |
| **Debt, Goals, Risk Allocation, Runway, Anomalies** | Python `debt_engine.py`, `goal_engine.py`, `risk_allocation_engine.py`, `forecast_anomaly_engine.py` | TS `embeddedEngine.ts` & `forecastAnomalyEngine.ts` serve fallback / local projections | `tests/debtEngine.test.ts`, `tests/goalEngine.test.ts`, `tests/riskAllocationEngine.test.ts`, `tests/crossLanguageEngineParity.test.ts` |

---

## 3. Versioning & Non-Conflation Guarantees

- Every Python calculation envelope separates domain `formula_version` (e.g. `FNO_QUANT-FA2026-2.1.0`, `IN_TAX-FA2025-2.1.0`, `PORTFOLIO_FIFO_XIRR-2.1.0`, `NETWORTH_FX-2.0.0`, `INVESTMENT_FIFO-2.0.0`) from `engine_version` (`calculation_engine/modules/base_calculator.py`).
- `valuation_date` is strictly separated from `market_data_timestamp` (`None`/`null` whenever live quote/FX timestamps are unavailable).
- Missing market prices are **never** fabricated as `0` gains; unpriced holdings degrade status flags cleanly to `STALE_MARKET_DATA` or cost-basis indicators.
