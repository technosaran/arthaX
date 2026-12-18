# ArthaX — API Design & Contract Specifications

**Updated:** 2026-12-18  
**Surface:** `66` Next.js App Router route handlers (`/api/v1/*`, `/api/health`, `/api/cache`, `/api/shortcuts/*`, `/api/webhooks/*`) + Python FastAPI (`api/index.py` & `calculation_engine/api/calculation_routes.py`)

---

## 1. Unified Request/Response Envelope (Implemented)

Every Next.js endpoint orchestrated through [routeHandler.ts](file:///c:/Users/saran/Desktop/arthaX/src/lib/backend/routeHandler.ts) and [apiResponse.ts](file:///c:/Users/saran/Desktop/arthaX/src/utils/apiResponse.ts) returns structured JSON with correlation headers (`X-Request-Id` & `Cache-Control: no-store`):
- **Success Envelope:** `{ success: true, data: T, ...topLevelCompatFields, meta?: { page, limit, total }, requestId, timestamp }` (preserves top-level keys alongside modern `data` for backward compatibility with legacy web & Expo mobile clients).
- **Error Envelope & Categories:** Standardized `ApiErrorCode` mapping (`UNAUTHORIZED` [401], `FORBIDDEN` [403], `VALIDATION_ERROR` [400/422], `NOT_FOUND` [404], `CONFLICT` [409], `RATE_LIMITED` [429], `BAD_REQUEST` [400], `INTERNAL_SERVER_ERROR` [500], `SERVICE_UNAVAILABLE` [503]).
- **Validation Boundaries:** TypeScript routes validate request payloads with **Zod** (`DEFAULT_BODY_MAX_BYTES = 2MB`); Python FastAPI endpoints validate inputs with **Pydantic v2** (`ConfigDict(extra="allow")` where structured extras pass through, bounded string/array limits `MAX 14MB base64`, `max_length=25` passwords).

---

## 2. Calculation Bridge Contract (`/api/v1/calculations/[...path]`)

- **Versioned Fields (`contract_version: "2.0.0"`):** `authoritative_engine` (`"python_afce"` | `"ts_embedded_fallback"`), `calculation_version`, `formula_version`, `calculation_timestamp`, optional `market_data_timestamp`.
- **Fail-Closed Policy:** Core authoritative routes (`expenses`, `income`, `reconciliation`, `investments`, `tax`, statement/CAS parsing) strictly fail closed (`503 SERVICE_UNAVAILABLE`) when Python is unreachable rather than returning client-side approximations.
- **4xx Transparency:** Python 401/403/422 responses are propagated directly to callers and never masked by fallback engines.

---

## 3. Caching & Selective CQRS Strategy (Implemented)

- **Command/Query Separation:** Writes execute strictly through PostgreSQL ACID RPCs (`accounts`, `expenses`, `income`, `transfers`, `fno_positions`) followed by `invalidateUserCaches(userId, targets)` in [cacheInvalidation.ts](file:///c:/Users/saran/Desktop/arthaX/src/lib/backend/cacheInvalidation.ts), bumping per-user cache version tokens (`tax`, `accounts`, `automation`) and purging user-scoped Redis keys (`arthax:cache:{userId}:{resource}`).
- **Query Read-Side:** Cursor pagination (`YYYY-MM-DD|uuid` in `/api/v1/transactions`) and Redis cache-aside with strict `<1000ms` timeout (`getCachedDataStrict`) serve hot reads while PostgreSQL remains the sole system of record. Materialized views remain **Proposed** only if aggregate dashboard query latency warrants pre-computation at higher scale.
