# ArthaX — Financial Engine Source of Truth

**Updated:** 2026-12-31  
**Authoritative Engine:** Python AFCE (`calculation_engine/` + `api/index.py`)  
**Engine Provenance:** `python_fastapi_afce` (`17` registered modules in `/api/py/calculations/health`)

---

## 1. Domain-by-Domain Authority Matrix

| Financial Domain | Authoritative Python Module | Endpoint(s) | Web & Mobile Consumers |
| --- | --- | --- | --- |
| **Net Worth & FX Separation** | `calculation_engine/modules/networth_engine.py` (`NetWorthEngine`) | `POST /api/py/calculations/networth` | `src/mcp/tools/netWorth.ts`, `/api/v1/calculations/networth`, Mobile `/api/v1/analytics` BFF |
| **Income & Cashflow Analysis** | `calculation_engine/modules/income_engine.py` (`IncomeEngine`) | `POST /api/py/calculations/income` | `/api/v1/calculations/income`, `src/utils/financialRag.ts` |
| **Expense Classification & Reversals** | `calculation_engine/modules/expense_engine.py` (`ExpenseEngine`) | `POST /api/py/calculations/expenses` | `/api/v1/calculations/expenses` |
| **Budget Pacing & Merging** | `calculation_engine/modules/budget_engine.py` (`BudgetEngine`) | `POST /api/py/calculations/budget` | `/api/v1/analytics`, `/api/v1/calculations/budget` |
| **Portfolio XIRR/TWR/Overlap/Benchmark** | `calculation_engine/modules/portfolio_engine.py` (`PortfolioEngine`) | `POST /api/py/calculations/portfolio` | `src/components/MutualFundsSection.tsx`, `/api/v1/calculations/portfolio` |
| **Investment Tax Lots & Cost Basis** | `calculation_engine/modules/investment_engine.py` (`InvestmentEngine`) | `POST /api/py/calculations/investments` | `/api/v1/calculations/investments` |
| **Indian Tax Regimes & Harvesting** | `calculation_engine/modules/tax_engine.py` (`TaxEngine`), `tax_rules_policy.py`, `tax_classification.py` | `POST /api/py/calculations/tax`, `POST /api/py/calculations/tax/regimes` | `src/components/TaxSection.tsx`, `/api/v1/analytics/tax` |
| **Fixed Income (Bonds & FD)** | `calculation_engine/modules/fixed_income_engine.py` (`FixedIncomeEngine`) | `POST /api/py/calculations/fixed-income` | `/api/v1/fixed-deposits`, `/api/v1/bonds/holdings`, `/api/v1/analytics/tax` |
| **Forex Desk Valuation & Partial-Exit P&L** | `calculation_engine/modules/forex_engine.py` (`ForexEngine`) | `POST /api/py/calculations/forex` | `/api/v1/forex/positions` (`GET` & `POST`) |
| **F&O Greeks, Charges, ICAI & Execution Recon** | `calculation_engine/modules/fno_engine.py` (`FnoQuantEngine`) | `POST /api/py/calculations/fno` | `/api/v1/fno/positions` (`GET`, `POST`, `PUT`, `DELETE`) via `src/lib/backend/fnoMapper.ts`, `src/components/FnoSection.tsx` |
| **Portfolio Risk & Correlation** | `calculation_engine/modules/risk_allocation_engine.py` (`RiskAllocationEngine`) | `POST /api/py/calculations/portfolio-risk` | `/api/v1/calculations/portfolio-risk` |
| **Debt Payoff & FOIR** | `calculation_engine/modules/debt_optimization_engine.py` (`DebtOptimizationEngine`) | `POST /api/py/calculations/debt` | `/api/v1/calculations/debt` |
| **Goal Planning & Glide Path** | `calculation_engine/modules/goal_planning_engine.py` (`GoalPlanningEngine`) | `POST /api/py/calculations/goals` | `/api/v1/calculations/goals` |
| **Financial Health Score** | `calculation_engine/modules/health_score_engine.py` (`HealthScoreEngine`) | `POST /api/py/calculations/health-score` | `src/utils/financialRag.ts`, `/api/v1/calculations/health-score` |
| **Wealth Forecast, 30/60/90d & What-If** | `calculation_engine/modules/wealth_forecast_engine.py` (`WealthForecastEngine`) | `POST /api/py/calculations/wealth-forecast`, `/forecast/cashflow`, `/scenario-simulate` | `src/lib/backend/nlWhatIfEngine.ts`, `src/utils/financialRag.ts`, Mobile `FinancialContext` |
| **Reconciliation & Checksums** | `calculation_engine/modules/reconciliation_engine.py` (`ReconciliationEngine`) | `POST /api/py/calculations/reconciliation` | `/api/v1/reconciliation/*`, `/api/v1/calculations/reconciliation` |
| **Liquidity Runway & Anomaly Detection** | `calculation_engine/intelligence/forecast_anomaly_engine.py` | `POST /api/py/forecast/runway`, `POST /api/py/analytics/anomalies` | `src/mcp/tools/forecast.ts`, `src/lib/backend/emailAlerts.ts`, `/api/v1/calculations/*` |

---

## 2. Permitted TypeScript Utilities (Non-Duplicate Helpers)

TypeScript retains **strictly non-authoritative** presentation, validation, and transport modules:
- `src/utils/money.ts`, `mobile/src/engine/money.ts`, `mobile/src/engine/currency.ts` — BigInt `ROUND_HALF_UP` fixed-point input validation, arithmetic primitives, and `₹` / currency display formatting.
- `src/utils/fxPolicy.ts` — shared JSON loader for `calculation_engine/config/fx_policy.json` (used for quote staleness metadata in `marketValuation.ts`).
- `src/utils/taxRules.ts` — shared JSON policy & Zod override loader (`tax_policy.json`), UI preset badges (`STATUTORY_TAX_PRESETS`), and surcharge/breakeven metadata helpers.
- `src/utils/forexCalculations.ts` — trimmed strictly to `DEFAULT_FOREX_PAIRS`, TypeScript interfaces, `normalizeForexPair`, `getForexPipSize`, `resolveRateToInr`, and `convertForexAmount` for request validation & UI preview formatting.
- `src/utils/fno/types.ts` + `src/lib/backend/fnoMapper.ts` — static TypeScript contracts and pure snake_case -> camelCase JSON mappers (`0` financial formulas).
