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
| **Indian Tax Comparator & Breakeven** | Python `tax_engine.py` | Yes (`ts_embedded_fallback`) | Online routes to `/api/v1/analytics/tax`; offline subset `IN-ITA-2025-v3` (`offlineSubsetOnly: true`) | Parity verified across Sec 87A incl. special-rate CG & Sec 112A ₹1.25L (`tests/taxAdvancedUpgrades.test.ts`, `tests/mobileAfceCore.test.ts`, `tests/mobileWebApiClient.test.ts`) |
| **Tax Harvesting & Capital Gains (Full Ledger)** | Python `tax_engine.py` (`/api/v1/calculations/tax`, `/api/py/analytics/tax`); TypeScript `taxRules.ts` + `mfMetadataVerifier.ts` (`/api/v1/analytics/tax`) | **No on `/api/v1/calculations/tax` (Fail Closed 503)**; `/api/v1/analytics/tax` runs directly in TS | Read-only from `/api/v1/analytics/tax` | Parity verified (`taxRulesAndApi.test.ts`, `taxCorporateActions.test.ts`, `test_tax_engine.py`) |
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
- `engine_version`: Python service runtime/engine implementation version (`"1.0.0"`)
- `formula_version`: Independent financial formula version per domain (`FNO_QUANT-FA2026-2.1.0`, `IN_TAX-FA2025-2.1.0`, `PORTFOLIO_FIFO_XIRR-2.1.0`, `NETWORTH_FX-2.0.0`, `INVESTMENT_FIFO-2.0.0`), decoupled from engine API release version
- `input_schema_version` / `output_schema_version`: `"1.0.0"`
- `calculation_timestamp`: UTC ISO-8601 execution timestamp
- `valuation_date`: Explicit asset valuation date when supplied (`None`/`null` otherwise)
- `market_data_timestamp`: Observed market quote / FX timestamp only (`None`/`null` when only `valuation_date` is supplied; never conflates `valuation_date` with live price observation time)

---

## 4. Mobile & Web Parity Governance (Implemented)

- **Authoritative Online Tax Routing:** `mobile/src/api/webApiClientCore.ts` (`fetchAuthoritativeTaxAnalysis`, `fetchAuthoritativeCalculation`) routes online mobile tax computations through `/api/v1/analytics/tax` and `/api/v1/calculations/*` via `FinancialContext.tsx`, tagging `authoritativeSource: "python_afce"` and `offlineSubsetOnly: false`.
- **Offline Subset Guardrail:** When offline or in demo mode, `mobile/src/engine/afceCore.ts` runs its audited integer-paise offline subset (`INDIAN_TAX_RULE_VERSION = "IN-ITA-2025-v3"` with FY 2025-26 Sec 112A `₹1,25,000` exemption / `12.5%` LTCG & `20%` STCG parity) and explicitly flags `offlineSubsetOnly: true`.
- **SQL Boundary:** Verified `0` XIRR/tax/Greeks formulas duplicated inside SQL migrations; SQL RPCs handle exclusively ACID account/ledger state transitions.
