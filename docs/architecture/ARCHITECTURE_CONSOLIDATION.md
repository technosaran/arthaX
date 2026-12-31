# ArthaX — Architecture Consolidation Summary

**Base Commit:** `fe393114` -> **Consolidated Push:** `229d9b87` -> **Post-Consolidation Hardening:** 31 December 2026  
**Target State:** Single-Authority Financial Engine Consolidation (Python AFCE + Next.js/Mobile BFF + PostgreSQL/Supabase)

---

## 1. Before vs. After Architecture

### Before Consolidation (`fe393114`)
- Financial math lived in **three overlapping TypeScript/Python layers**:
  1. `calculation_engine/` (Python FastAPI AFCE)
  2. `src/lib/engine/*` (`embeddedEngine.ts`, `fixedIncomeEngine.ts`, `forecastAnomalyEngine.ts`, `healthScoreEngine.ts`, `wealthForecastEngine.ts`, `portfolioInsights.ts`), `src/utils/fnoCalculations.ts` + `src/utils/fno/{charges,greeks,portfolio,strategy}.ts`, and `src/utils/forexCalculations.ts`
  3. `mobile/src/engine/afceCore.ts` + `FinancialContext.tsx` (`LOCAL_COMPOUND` / `OFFLINE_AFCE` fallbacks)
- `/api/v1/calculations/[...path]/route.ts` silently fell back to TS engines (`executeEmbeddedFallback`) when Python was unavailable, masking drift.
- Forex desk had two high-severity accounting/security issues: omitted `realized_pnl` on `OPEN` partially-exited positions, and `fn_create_forex_position_atomic` / `fn_square_off_forex_position_atomic` trusted client-supplied P&L and allowed `authenticated` execution.

### After Consolidation
```mermaid
flowchart TB
    Web["Next.js Web UI & React Hooks<br/>(Formatting, Forms, Explicit Unavailable States)"]
    Mobile["Expo React Native Mobile App<br/>(UI Formatting, SecureStore, Live/Unavailable/Demo State)"]
    BFF["Next.js App Router API / BFF + MCP Tools<br/>(Zod Validation, Auth/RLS, Fail-Closed 503 Bridge)"]
    Python["Python AFCE (calculation_engine/ & api/index.py)<br/>Single Authoritative Engine (17 Registered Modules)"]
    PG[("Supabase PostgreSQL + Redis<br/>(100% RLS, Double-Entry Ledger, service_role Atomic RPCs)")]

    Web --> BFF
    Mobile --> BFF
    BFF -->|"invokePythonAfce / Delegation HMAC Token (503 Fail-Closed)"| Python
    BFF --> PG
```

---

## 2. Responsibility Boundaries

| Layer | Owns | Explicitly Does NOT Own |
| --- | --- | --- |
| **Python AFCE (`calculation_engine/`)** | Net Worth, Tax Regimes & Capital Gains FIFO/Harvesting, Fixed Income (YTM, Accrued Interest, FD Maturity/Premature), Portfolio XIRR/TWR/Overlap/Benchmark, Risk Allocation, Debt Optimization, Goal Planning, F&O BSM Greeks/IV/Charges/ICAI Turnover/Execution Reconciliation, Forex Portfolio Valuation & Realized P&L (`ForexEngine`), Wealth Stress/What-If, Cashflow Runway & Anomaly Detection, Statement Parsers | HTTP session cookies, React rendering, DB schema migrations |
| **TypeScript Web & Mobile (`src/`, `mobile/src/`)** | Next.js / Expo React UI, Zod input validation, Auth & CSRF guards, API BFF routes, integer-paise display/formatting helpers (`src/utils/money.ts`, `mobile/src/engine/money.ts`, `mobile/src/engine/currency.ts`), pure JSON key mapping (`src/lib/backend/fnoMapper.ts`), pure pair normalization/UI preview formatting (`src/utils/forexCalculations.ts`), JSON tax/FX policy loaders (`src/utils/taxRules.ts`, `src/utils/fxPolicy.ts`) | Duplicate financial formulas, silent TS calculation fallbacks during Python outage |
| **PostgreSQL (`supabase/migrations/`)** | Row-Level Security across all user tables, immutable double-entry ledger triggers, `service_role`-restricted atomic RPCs (`fn_create_forex_position_atomic`, `fn_square_off_forex_position_atomic`, `fn_record_fno_execution_atomic`, etc.), DB-side P&L invariants, FK indexes, idempotency keys | Client-facing tax/valuation estimation |

---

## 3. Fail-Closed Availability & UX Guarantees

1. **Zero Silent Fallback Calculations:** `/api/v1/calculations/[...path]/route.ts` removes `executeEmbeddedFallback`; all calculation routes fail closed with HTTP `503 SERVICE_UNAVAILABLE` when Python AFCE is unreachable, and `/api/v1/calculations/health` emits `fallback_active: false` and `_engine: "unavailable"`. `/api/v1/analytics/tax` emits `fdEstimatedAnnualInterest: null` and `fdInterestStatus: "UNAVAILABLE"` when active FDs exist and Python FixedIncomeEngine is unavailable (never silent `0`).
2. **Route & Backend Enforcement:** `/api/v1/fixed-deposits`, `/api/v1/bonds/holdings`, `/api/v1/forex/positions`, `/api/v1/fno/positions`, `nlWhatIfEngine.ts`, `emailAlerts.ts`, `financialRag.ts`, and MCP tools (`netWorth.ts`, `forecast.ts`) invoke Python AFCE via `src/lib/backend/pythonAfceClient.ts` (which fails closed before network dispatch if production credentials are missing and mints a fresh single-use `jti` delegation token on Vercel failover hops).
3. **UI & Mobile State Preservation:** `TaxSection.tsx`, `MutualFundsSection.tsx`, `FnoSection.tsx`, and `mobile/src/context/FinancialContext.tsx` preserve user inputs and show explicit `"SERVICE_UNAVAILABLE"` / `"UNAVAILABLE"` states (covering `netWorthSource`, `budgetPacing.status`, `projectedRunwayDays` via `fetchRunwayForecast`, `forecastSource`, and `reconciliation.source`) instead of computing shadow numbers locally.
