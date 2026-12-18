# ArthaX — Financial Core & Single Source of Truth Specification

**Updated:** 2026-12-18  
**Authoritative Engine:** `calculation_engine/` (Python 3.12 `decimal.Decimal` arithmetic)  
**Secondary Fallback / Offline Subsets:** `src/lib/engine/embeddedEngine.ts` (Web TS) and `mobile/src/engine/afceCore.ts` (Mobile React Native)

---

## 1. Calculation Ownership & Parity Governance

| Domain | Canonical Authority | Web Fallback Allowed? | Mobile Strategy | Verified Parity Status |
|---|---|---|---|---|
| **Net Worth** | Python `networth_engine.py` | Yes (`ts_embedded_fallback`) | Offline subset in `afceCore.ts` | Parity verified (`tests/goldenFinancialParity.test.ts`, `fxParity.test.ts`) |
| **Portfolio Metrics (XIRR, CAGR, TWR, Dietz, FIFO)** | Python `portfolio_engine.py` | Yes (`ts_embedded_fallback`) | Prefer server `/api/v1/calculations/portfolio` | Parity verified (`tests/portfolioMetricsParity.test.ts`) |
| **F&O Greeks, IV, Payoff & Date-Effective Charges** | Python `fno_engine.py` | Yes (`ts_embedded_fallback`) | Consume API (`fno/positions`) | Parity verified across `PRE_OCT_2024`, `FINANCE_ACT_2_2024`, `FINANCE_ACT_2026` (`tests/fno.test.ts`, `test_fno_engine.py`) |
| **Indian Tax Comparator & Breakeven** | Python `tax_engine.py` | Yes (`ts_embedded_fallback`) | Tax harvesting subset (`IN-ITA-FA2-2024-v2`) | Parity verified for Sec 87A incl. special-rate CG threshold (`tests/taxAdvancedUpgrades.test.ts`) |
| **Tax Harvesting & Capital Gains (Full Ledger)** | Python `tax_engine.py` | **No (Fail Closed 503)** | Read-only from `/api/v1/analytics/tax` | Strictly Python AFCE authoritative |
| **Expenses, Income, Investments, Reconciliation** | Python AFCE | **No (Fail Closed 503)** | Synced via BFF + Supabase | Strictly Python AFCE authoritative |
| **Debt Optimization, Goals, Risk Allocation, Runway** | Python AFCE | Yes (`ts_embedded_fallback`) | Server API preferred | Parity verified (`debtEngine.test.ts`, `goalEngine.test.ts`, `riskAllocationEngine.test.ts`) |

---

## 2. Precision, Missing Inputs & Explicit `CalculationStatus`

- **Python (`calculation_engine/core/precision.py`):** Uses `Decimal` with `ROUND_HALF_UP`, `localcontext(prec >= 60)` guards on intermediate divisions, currency-specific precision (`CURRENCY_PRECISION_MAP`: 2dp INR/USD/EUR/GBP/SGD/AED, 0dp JPY/KRW, 3dp KWD/BHD/OMR), 4dp units, and 4dp rates. Rejects `NaN`, `Inf`, `bool`, and empty inputs in `to_decimal(..., strict=True)`.
- **Explicit Statuses (Implemented across Python, TS Fallback & Frontend UI):**
  - `VALID`, `MISSING_INPUT`, `INVALID_INPUT`, `ZERO_DENOMINATOR`, `INCOMPLETE_COST_BASIS`, `STALE_MARKET_DATA`, `CALCULATION_ERROR`.
  - Nullable `*_defined` metrics (`absolute_return_percent_defined`, `total_return_percent_defined`, `profit_factor_defined`) allow Web/Mobile UIs and Telegram summaries to render `N/A` rather than misleading `0.00%` whenever denominator or cost basis is absent.

---

## 3. Versioned Calculation Contracts (`v2.0.0`, Implemented)

Every envelope through `BaseCalculator.execute()` (`calculation_engine/core/base_calculator.py`) and `formatEngineResponse()` (`src/app/api/v1/calculations/[...path]/route.ts`) carries non-breaking version & provenance metadata:
- `contract_version`: `"2.0.0"`
- `authoritative_engine`: `"python_afce"` or `"ts_embedded_fallback"`
- `calculation_version` / `formula_version`: engine version string (e.g. `"1.0.0"`)
- `input_schema_version` / `output_schema_version`: `"1.0.0"`
- `calculation_timestamp`: UTC ISO-8601 execution timestamp
- `market_data_timestamp`: valuation date or quote timestamp when provided

---

## 4. Inline Duplication & Remaining Consolidation Roadmap

- **Current Finding:** A small presentation helper in `mobile/src/engine/afceCore.ts` retains `INDIAN_TAX_RULE_VERSION = 'IN-ITA-FA2-2024-v2'` for offline harvesting display, while Web & Python enforce versioned AY presets up to `2027-2028`.
- **Target Remediation:** Route mobile advanced analytics directly to `/api/v1/analytics/tax` and `/api/v1/calculations/*` when online, reserving offline mobile math strictly for balance summing & checksum checks.
- **SQL Boundary:** Verified `0` XIRR/tax/Greeks formulas duplicated inside SQL migrations; SQL RPCs handle exclusively ACID account/ledger state transitions.
