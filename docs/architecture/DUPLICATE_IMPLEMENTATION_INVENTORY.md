# ArthaX — Duplicate Implementation Inventory (Final Post-Consolidation State)

**Base Snapshot:** `fe393114` -> **Consolidated:** 31 December 2026  
**Machine-Readable Manifest:** [`docs/audits/DUPLICATE_IMPLEMENTATION_INVENTORY.json`](../audits/DUPLICATE_IMPLEMENTATION_INVENTORY.json)

## Architectural Outcome
- **Python AFCE (`calculation_engine/`)**: Single canonical source of truth for financial calculations, tax rules, FX portfolio/realized P&L (`ForexEngine`), F&O Greeks/IV/charges/turnover/execution reconciliation (`FnoQuantEngine`), fixed-income YTM & FD math (`FixedIncomeEngine`), forecasting (`WealthForecastEngine`), anomaly detection (`forecast_anomaly_engine.py`), and bank/CAS ingestion.
- **TypeScript (`src/`, `mobile/src/`)**: UI presentation, Zod schema validation, transport/BFF orchestration, pure JSON mappers (`fnoMapper.ts`), JSON config loaders (`fxPolicy.ts`, `taxRules.ts`), and `ROUND_HALF_UP` integer-paise money formatting helpers (`money.ts`, `currency.ts`).
- **PostgreSQL (`supabase/migrations/`)**: 100% RLS isolation, immutable double-entry ledger triggers, `service_role`-gated atomic mutations with DB-level financial invariants.

---

## Final Status Table

| ID | Domain | Paths | Classification | Canonical Owner | Resolution Executed | Status |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `DUP-001` | Embedded TS Engine Hub | `src/lib/engine/embeddedEngine.ts` | `TRUE_DUPLICATE_CONSOLIDATE` | `calculation_engine/modules/*` | Removed `executeEmbeddedFallback`; migrated `TaxSection`, `emailAlerts`, `mcp/tools/*`; **deleted file** | `COMPLETED` |
| `DUP-002` | Fixed Income (Bonds & FDs) | `src/lib/engine/fixedIncomeEngine.ts` | `TRUE_DUPLICATE_CONSOLIDATE` | `calculation_engine/modules/fixed_income_engine.py` | Added batch `fd_calculations` & `days_accrued`; migrated `fixed-deposits`, `bonds/holdings`, `analytics/tax`; **deleted file** | `COMPLETED` |
| `DUP-003` | Cash Runway & Anomalies | `src/lib/engine/forecastAnomalyEngine.ts` | `TRUE_DUPLICATE_CONSOLIDATE` | `calculation_engine/intelligence/forecast_anomaly_engine.py` | Migrated `emailAlerts` & `mcp/tools/forecast` onto Python API; **deleted file** | `COMPLETED` |
| `DUP-004` | Health Score | `src/lib/engine/healthScoreEngine.ts` | `TRUE_DUPLICATE_CONSOLIDATE` | `calculation_engine/modules/health_score_engine.py` | Migrated `financialRag.ts` onto Python `/calculations/health-score`; **deleted file** | `COMPLETED` |
| `DUP-005` | Wealth Forecast & What-If | `src/lib/engine/wealthForecastEngine.ts` | `TRUE_DUPLICATE_CONSOLIDATE` | `calculation_engine/modules/wealth_forecast_engine.py` | Migrated `nlWhatIfEngine` (async fail-closed) & `financialRag.ts` to `/calculations/scenario-simulate` & `/forecast/cashflow`; **deleted file** | `COMPLETED` |
| `DUP-006` | MF Overlap & Benchmarks | `src/lib/engine/portfolioInsights.ts` | `PARTIAL_DUPLICATE_BRIDGE` | `calculation_engine/modules/portfolio_engine.py` | Added `analyze_mutual_fund_overlap` & `compare_portfolio_against_benchmark` to Python `/calculations/portfolio`; migrated `MutualFundsSection.tsx`; **deleted file & retired `src/lib/engine/`** | `COMPLETED` |
| `DUP-007` | Mobile AFCE Engine Mirror | `mobile/src/engine/afceCore.ts`, `FinancialContext.tsx` | `TRUE_DUPLICATE_CONSOLIDATE` | Server BFF (`/api/v1/analytics`, `/api/v1/analytics/tax`, `/api/v1/calculations/*`) | Expanded Web BFF with `internalTransfersTotal` & `budgetPacing`; removed `OFFLINE_AFCE` & `LOCAL_COMPOUND`; **deleted `mobile/src/engine/afceCore.ts`** | `COMPLETED` |
| `DUP-008` | Forex Desk Calculations | `src/utils/forexCalculations.ts` | `TRUE_DUPLICATE_CONSOLIDATE` | `calculation_engine/modules/forex_engine.py` | Fixed OPEN partial-exit P&L omission; created Python `ForexEngine` + `/calculations/forex`; delegated `forex/positions` GET/POST; trimmed TS file strictly to UI types, `normalizeForexPair`, `getForexPipSize`, `convertForexAmount` | `COMPLETED` |
| `DUP-009` | F&O Greeks, Charges & Portfolio | `src/utils/fnoCalculations.ts`, `src/utils/fno/{charges,greeks,portfolio,strategy}.ts` | `TRUE_DUPLICATE_CONSOLIDATE` | `calculation_engine/modules/fno_engine.py` | Added `calculate_next_exit_execution_metrics` in Python; migrated `fno/positions` & `FnoSection.tsx` via pure `fnoMapper.ts`; **deleted all 5 TS calculation files** (kept `src/utils/fno/types.ts`) | `COMPLETED` |
| `DUP-010` | Tax Route Direct Slab/FIFO | `src/app/api/v1/analytics/tax/route.ts`, `src/utils/taxRules.ts` | `PARTIAL_DUPLICATE_BRIDGE` | `calculation_engine/modules/tax_engine.py` | Migrated FD annual interest estimate in `tax/route.ts` to Python `FixedIncomeEngine`; retained `taxRules.ts` strictly for JSON policy & Zod presets shared with `tax_policy.json` | `COMPLETED` |
| `DUP-011` | Cross-Language Parity Tests | `tests/crossLanguageEngineParity.test.ts`, `mobileAfceCore.test.ts`, etc. | `TEST_OVERLAP` | `tests/helpers/pythonAfceTestBridge.ts` + Python `pytest` | Migrated 20+ Vitest files onto in-process Python AFCE ASGI bridge; preserved unique regression, boundary & PGlite tests; added explicit fail-closed `503` assertions | `COMPLETED` |
| `KEEP-001` | Integer-Paise Display & Money | `src/utils/money.ts`, `mobile/src/engine/money.ts`, `mobile/src/engine/currency.ts` | `LEGITIMATE_PLATFORM_CODE` | Shared `ROUND_HALF_UP` spec | Retained for client formatting, strict input validation & serialization | `RETAINED` |
| `KEEP-002` | Shared FX Policy Config Loader | `src/utils/fxPolicy.ts` (relocated from `src/lib/engine/fxPolicy.ts`) | `LEGITIMATE_PLATFORM_CODE` | `calculation_engine/config/fx_policy.json` | Relocated to `src/utils/fxPolicy.ts`; verified by `tests/fxParity.test.ts` | `RETAINED` |
| `KEEP-003` | Forex Atomic DB RPCs | `supabase/migrations/20261231000001..000002` | `LEGITIMATE_PLATFORM_CODE` | PostgreSQL / Supabase | Restricted to `service_role` only with DB P&L mathematical invariants (`ERRCODE 42501` for non-service-role) | `RETAINED` |
