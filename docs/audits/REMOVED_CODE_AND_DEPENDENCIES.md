# ArthaX — Removed Code, Consolidations & Dependency Audit

**Date:** 31 December 2026  
**Scope:** Eliminated duplicate financial calculation modules, trimmed TypeScript utilities, and cleaned test/script references.

---

## 1. Deleted Redundant Files (`14` Files + `1` Empty Directory)

| Removed Path | Lines / Role Replaced | Canonical Replacement | Caller Verification |
| --- | --- | --- | --- |
| `src/lib/engine/embeddedEngine.ts` | TS NetWorth, Tax Regimes & fallback hub | `calculation_engine/modules/*` (`networth_engine.py`, `tax_engine.py`, etc.) | Zero imports remaining in `src/`, `mobile/`, `scripts/`, `tests/` |
| `src/lib/engine/fixedIncomeEngine.ts` | TS bond YTM, accrued interest, FD maturity & premature penalty | `calculation_engine/modules/fixed_income_engine.py` | Migrated `/api/v1/fixed-deposits`, `/api/v1/bonds/holdings`, `/api/v1/analytics/tax` |
| `src/lib/engine/forecastAnomalyEngine.ts` | TS cash runway & spend anomaly detection | `calculation_engine/intelligence/forecast_anomaly_engine.py` | Migrated `src/lib/backend/emailAlerts.ts`, `src/mcp/tools/forecast.ts` |
| `src/lib/engine/healthScoreEngine.ts` | TS Financial Health Score engine | `calculation_engine/modules/health_score_engine.py` | Migrated `src/utils/financialRag.ts` |
| `src/lib/engine/wealthForecastEngine.ts` | TS 30/60/90 cashflow & What-If simulator | `calculation_engine/modules/wealth_forecast_engine.py` | Migrated `src/lib/backend/nlWhatIfEngine.ts`, `/api/v1/ai/ask`, `src/utils/financialRag.ts` |
| `src/lib/engine/portfolioInsights.ts` | TS MF overlap matrix & benchmark comparison | `calculation_engine/modules/portfolio_engine.py` (`analyze_mutual_fund_overlap`, `compare_portfolio_against_benchmark`) | Migrated `src/components/MutualFundsSection.tsx` to `/api/v1/calculations/portfolio` |
| `src/lib/engine/fxPolicy.ts` | Moved out of retiring `src/lib/engine/` | `src/utils/fxPolicy.ts` (relocated) | Verified via `tests/fxParity.test.ts` |
| `mobile/src/engine/afceCore.ts` | Duplicate mobile TS networth/cashflow/budget/tax/checksum mirror | Server BFF (`/api/v1/analytics`, `/api/v1/analytics/tax`, `/api/v1/calculations/*`) | Migrated `mobile/src/context/FinancialContext.tsx`, `DashboardScreen.tsx`, `HubScreen.tsx`, `runMobileTests.mjs` |
| `src/utils/fnoCalculations.ts` | F&O facade re-exporting duplicate TS quant/charges engines | `calculation_engine/modules/fno_engine.py` + `src/lib/backend/fnoMapper.ts` | Migrated `/api/v1/fno/positions`, `FnoSection.tsx` |
| `src/utils/fno/charges.ts` | TS Zerodha brokerage & STT charge schedule calculator | `calculation_engine/modules/fno_engine.py` (`calculate_zerodha_charges`, `resolve_contract_or_estimated_fno_charges`) | Zero callers remaining |
| `src/utils/fno/greeks.ts` | TS BSM Greeks, IV bisection/Newton solver & PCR | `calculation_engine/modules/fno_engine.py` (`calculate_option_greeks`, `solve_implied_volatility`) | Zero callers remaining |
| `src/utils/fno/portfolio.ts` | TS F&O portfolio MTM, margin & execution FIFO/WA reconciler | `calculation_engine/modules/fno_engine.py` (`evaluate_fno_portfolio`, `reconcile_position_executions`, `calculate_next_exit_execution_metrics`) | Zero callers remaining |
| `src/utils/fno/strategy.ts` | TS multi-leg payoff & stress matrix analyzer | `calculation_engine/modules/fno_engine.py` (`analyze_strategy`) | Zero callers remaining |
| `src/lib/engine/` (directory) | Obsolete TS engine directory | N/A | Directory removed once empty |

---

## 2. Trimmed / Refactored Modules & New Support Bridges

| File | Action | Summary of Change |
| --- | --- | --- |
| `src/utils/forexCalculations.ts` | **Trimmed** | Removed `calculateForexRealizedPnl`, `resolveCombinedForexRealizedPnl`, `evaluateForexPortfolio`; retained UI types (`ForexQuote`, `ForexPositionRecord`, `EvaluatedForexPosition`, `ForexPortfolioSummary`), `DEFAULT_FOREX_PAIRS`, `normalizeForexPair`, `getForexPipSize`, `resolveRateToInr`, `convertForexAmount` |
| `src/utils/taxRules.ts` | **Trimmed** | Removed 5 unused duplicate TS tax functions (`calculateProgressiveSlabTax`, `calculateSurchargeWithMarginalRelief`, `calculateAdvanceTaxSchedule`, `analyzeTaxGainHarvesting`, `solveRegimeBreakevenDeductions`) plus `SURCHARGE_TIERS` and `ADVANCE_TAX_INSTALLMENTS`; retained Zod schemas, `tax_policy.json` presets, and AY/FY helpers |
| `src/lib/backend/pythonAfceClient.ts` | **Added & Hardened** | Shared authenticated fail-closed HTTP client (`invokePythonAfce`, `unwrapPythonAfceData`); fails closed before network dispatch when production credentials are missing, rejects `success === false` envelopes, and mints fresh single-use `jti` delegation tokens on Vercel failover hops |
| `src/lib/backend/fnoMapper.ts` | **Added** | Zero-math snake_case -> camelCase response mapper (`mapPythonChargesToCamel`, `mapPythonNextExitToCamel`, `mapPythonFnoPortfolioToCamel`) |
| `src/utils/fxPolicy.ts` | **Relocated** | Relocated from `src/lib/engine/fxPolicy.ts` as non-calculation FX staleness config loader synced with `calculation_engine/config/fx_policy.json` |
| `mobile/src/context/FinancialContext.tsx` | **Refactored** | Removed `OFFLINE_AFCE`, `LOCAL_COMPOUND`, live client `budgetPacing` calculation fallback, live runway division (now delegates via `fetchRunwayForecast`), and live statement checksum pass/fail arithmetic (`SERVER_STATEMENT` via `bank_statements.reconciliation_status`); emits explicit `'UNAVAILABLE'` states when server data/AFCE is offline |
| `tests/mobileAfceCore.test.ts` | **Consolidated & Deleted** | Merged unique mobile precision, overdraft, NEFT transfer preservation, partial-refund, and MF provenance assertions into `tests/goldenFinancialParity.test.ts` |
| `scripts/runConcurrencyBenchmark.ts` | **Updated** | Replaced deleted TS calculation engine benchmark calls with pure TS integer-paise money primitive benchmarks (`benchTypeScriptPrimitives`) |

---

## 3. Dependencies Audited
- **`package.json` & `mobile/package.json`:** Audited all runtime and dev dependencies (`npm audit --omit=dev`: `0` vulnerabilities). No external libraries were added, no broken imports remain (`npx tsc --noEmit` & `npx eslint` pass with `0` errors/warnings), and all retained packages (`@modelcontextprotocol/sdk`, `@sentry/nextjs`, `@supabase/*`, `@tanstack/react-query`, `@upstash/redis`, `@vercel/analytics`, `jspdf`, `jspdf-autotable`, `lucide-react`, `next`, `react`, `zod`) are actively imported in production code.
- **Test Consolidation:** All 20+ TypeScript test suites that previously targeted the deleted TS engine implementations were migrated cleanly onto the fast in-process Python ASGI test bridge (`tests/helpers/pythonAfceTestBridge.ts` + `tests/helpers/afce_test_bridge.py`), retaining every unique financial, edge-case, security, and PGlite database regression assertion.
