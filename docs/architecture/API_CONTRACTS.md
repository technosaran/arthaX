# ArthaX — Calculation & Consolidated API Contracts

**Updated:** 2026-12-31  
**Contract Version:** `2.0.0`  
**OpenAPI Specification:** `scripts/openapi.arthax.json` (`node scripts/generateOpenApiSpec.mjs --check`: `92` route files / `92` documented paths / `197` operations)

---

## 1. Unified Calculation Proxy (`GET / POST /api/v1/calculations/[...path]`)

All calculation endpoints require:
1. Authenticated session or Bearer token (`getAuthenticatedUser`) + CSRF Origin validation on `POST` mutations.
2. Sliding-window Redis rate limiting (`calc_get:${userId}` `90/min`, `calc_post:${userId}`).
3. Zod schema validation per allowlisted route (`ALLOWED_CALCULATION_POST_ROUTES` / `ALLOWED_CALCULATION_GET_ROUTES`).
4. Short-lived signed single-use (`jti`) `X-Service-Delegation-Token` (`createServiceDelegationToken(userId)`) + `X-Internal-Service-Key` + `X-Request-Id` correlation header forwarded to Python AFCE (`/api/py/calculations/*`), failing closed with `503 SERVICE_UNAVAILABLE` before network dispatch if production credentials are missing, and minting a fresh `jti` on Vercel failover hops.

### Authoritative Response Envelope
```json
{
  "success": true,
  "contract_version": "2.0.0",
  "authoritative_engine": "python_fastapi_afce",
  "calculation_timestamp": "2026-12-31T15:50:00.000Z",
  "calculation_version": "1.0.0",
  "formula_version": "...",
  "rounding_policy": "ROUND_HALF_UP",
  "currency": "INR",
  "source_timestamp": "...",
  "provenance": {
    "calculation_id": "...",
    "formula_version": "...",
    "authoritative_engine": "python_fastapi_afce"
  }
}
```

### Fail-Closed Outage Contract (`503 SERVICE_UNAVAILABLE`)
When Python AFCE is unreachable or unconfigured, `/api/v1/calculations/*` **never computes a TypeScript fallback**:
- **POST Calculation Routes:** Return HTTP `503` with `{ "success": false, "error": { "code": "SERVICE_UNAVAILABLE", "message": "Financial calculation engine (Python AFCE) is temporarily unavailable. Please retry shortly." } }`.
- **Health Route (`GET /api/v1/calculations/health`):** Emits `fallback_active: false`, `healthy: false`, `ready: false`, `authoritative_engine: "python_fastapi_afce"`, `_engine: "unavailable"`.

---

## 2. Python-Backed Domain API Routes

| Route | Python Endpoint Invoked | Fail-Closed Behavior | Notes |
| --- | --- | --- | --- |
| `POST /api/v1/calculations/forex` | `POST /api/py/calculations/forex` | `503 SERVICE_UNAVAILABLE` | New ForexEngine direct route |
| `GET / POST /api/v1/forex/positions` | `POST /api/py/calculations/forex` | `503 SERVICE_UNAVAILABLE` | Server evaluates MTM, INR conversions, open+closed realized P&L; `POST` square-off calls `fn_square_off_forex_position_atomic` (`service_role` only) |
| `GET / POST / PUT / DELETE /api/v1/fno/positions` | `POST /api/py/calculations/fno` | `503 SERVICE_UNAVAILABLE` | Server evaluates portfolio Greeks/margin, brokerage/STT charges, and `next_exit` execution metrics mapped cleanly by `fnoMapper.ts` |
| `GET / POST / PATCH /api/v1/fixed-deposits` | `POST /api/py/calculations/fixed-income` | `503 SERVICE_UNAVAILABLE` | Batch FD maturity (`CUMULATIVE`, `MONTHLY_PAYOUT`, `QUARTERLY_PAYOUT`, `ANNUAL_PAYOUT`) and premature penalty math |
| `GET /api/v1/analytics/tax` (FD Interest) | `POST /api/py/calculations/fixed-income` | `fdEstimatedAnnualInterest: null`, `fdInterestStatus: "UNAVAILABLE"` | Never silently substitutes `0` when active FDs exist and AFCE is unavailable |
| `POST /api/v1/calculations/forecast/runway` | `POST /api/py/forecast/runway` | `503 SERVICE_UNAVAILABLE` | Mobile (`fetchRunwayForecast`) and MCP (`forecast.ts`) liquidity runway source |
| `GET /api/v1/bonds/holdings` | `POST /api/py/calculations/fixed-income` | `503 SERVICE_UNAVAILABLE` | Accrued interest (`30_360` / `ACTUAL_ACTUAL`), YTM, Macaulay & Modified Duration |
| `GET /api/v1/analytics` | Multi-source + `POST /api/py/calculations/budget` | Degraded telemetry reported cleanly | Unified Web & Mobile BFF including `monthlyCashFlow.internalTransfersTotal`, `monthlyCashFlow.transactionCount`, `budgetPacing` |
| `POST /api/v1/ai/ask` & `nlWhatIfEngine` | `POST /api/py/calculations/scenario-simulate` | Explicit `classification: "SERVICE_UNAVAILABLE"` | Preserves parsed scenario & prompt; refuses fabricated projections |
| `POST /api/v1/integrations/...` / Alerts (`emailAlerts.ts`) | `POST /api/py/analytics/anomalies` | Explicit alert error log & safe skip | Anomaly threshold alerting delegated cleanly to Python |
| MCP Tools (`netWorth.ts`, `forecast.ts`) | `/calculations/networth`, `/forecast/runway` | Explicit MCP tool error | Zero fallback calculation in MCP stdio/HTTP server |

---

## 3. Security & Privacy Contracts
- Web & Mobile clients **never** receive `INTERNAL_SERVICE_KEY`, `SERVICE_DELEGATION_SECRET`, or `SUPABASE_SERVICE_ROLE_KEY`.
- `X-User-Id` passed by authenticated browsers to Next.js is ignored and replaced server-side from verified Supabase JWT (`user.id`).
