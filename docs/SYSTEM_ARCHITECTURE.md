# ArthaX — System Architecture

**Updated:** 2026-12-25  
**Stack:** Next.js `16.5.3` (App Router, TypeScript), React `19`, FastAPI Python `3.12` AFCE, Supabase PostgreSQL (`RLS`), Upstash Redis, Expo React Native (`mobile/`).

---

## 1. High-Level Topology

```mermaid
flowchart LR
  Browser["Next.js App Router UI (src/components/*)"] -->|Authenticated Cookie / Bearer + CSRF| NextAPI["Next.js BFF API Layer (69 route handlers under src/app/api/)"]
  Mobile["Expo React Native App (mobile/)"] -->|Bearer JWT + Offline AFCE Subset| NextAPI
  Browser -.->|Supabase Realtime postgres_changes only| SupaRT["Supabase Realtime"]
  NextAPI -->|createApiRoute: Auth, RateLimit, Zod, Idempotency| Domain["TS Domain & Security Services (src/lib/backend/, src/utils/)"]
  Domain -->|X-Internal-Service-Key + X-Service-Delegation-Token HMAC| PythonAFCE["Python FastAPI AFCE (Render / Vercel api/index.py fallback)"]
  Domain -->|supabaseAdmin + user_id / ATOMIC RPCs| Postgres["Supabase PostgreSQL (RLS + SECURITY DEFINER RPCs)"]
  Domain -->|Cache + Fail-Closed Rate Limiter| Redis["Upstash Redis"]
  Domain -->|Market Quotes, Email/Bot Webhooks| External["Zerodha Kite, Binance, Gmail OAuth, Telegram, WhatsApp, Gemini"]
```

---

## 2. Layer Responsibilities & Boundaries

1. **Presentation Layer (`src/app/`, `src/components/`):**
   - App Router pages: `/`, `/login`, `/privacy`, `/settings`, `/terms`, plus metadata routes (`manifest.ts`, `opengraph-image.tsx`, `twitter-image.tsx`, `robots.ts`, `sitemap.ts`).
   - All `50` component files in `src/components/` read and mutate financial state strictly through authenticated `/api/v1/*` BFF endpoints (`DIRECT_SUPABASE_QUERY_ALLOWLIST` in `tests/architectureBoundaries.test.ts` is **empty (`0`)**).
   - Components in `DIRECT_SUPABASE_COMPONENT_ALLOWLIST` import `@/utils/supabase/client` strictly for auth session lifecycle or Supabase Realtime `postgres_changes` channel subscriptions.
2. **Next.js BFF API Layer (`src/app/api/` — `69` route handlers):**
   - Wrapped uniformly by `createApiRoute` (`src/lib/backend/routeHandler.ts`), enforcing:
     - Origin/CSRF verification (`verifyMutationCsrfOrigin`) and Content-Type checks (`validateMutationContentType`).
     - Bearer-over-cookie auth precedence (`getAuthenticatedUser()`).
     - Fail-closed Redis/memory rate limiting on financial mutations (`rateLimit`).
     - Schema validation via `zod` returning structured `422 VALIDATION_ERROR` payloads.
     - Database-backed idempotency (`claimDatabaseIdempotency`) with Redis fallback.
     - Post-mutation cache invalidation (`invalidateUserCaches`).
   - Includes dedicated BFF routes for core flows: `/api/v1/dashboard`, `/api/v1/accounts`, `/api/v1/transactions`, `/api/v1/transfers`, `/api/v1/budgets`, `/api/v1/goals`, `/api/v1/family`, `/api/v1/user/settings`, `/api/v1/stocks/*`, `/api/v1/mutual-funds/*`, `/api/v1/bonds/*`, `/api/v1/bullion/*`, `/api/v1/crypto/*`, `/api/v1/fno/*`, `/api/v1/analytics/*`, `/api/v1/statements/*`, `/api/v1/investments/*`, `/api/v1/workspace/*`, `/api/v1/mcp/*`.
3. **Python FastAPI AFCE (`calculation_engine/`, `api/index.py`, `python_service/main.py`):**
   - Hosted on Render (`render.yaml` / `Dockerfile` with `tesseract-ocr` for scanned PDF OCR), with `api/index.py` retained as a Vercel Serverless fallback when `PYTHON_BACKEND_URL` is unset.
   - `python_service/main.py` acts as a thin entrypoint re-exporting `api/index.py` (`app`).
   - Next.js bridges via `/api/v1/calculations/[...path]` with HMAC delegation tokens (`X-Service-Delegation-Token`) and `INTERNAL_SERVICE_KEY`.
4. **PostgreSQL & Atomic Ledger (`supabase/migrations/` — `72` migrations):**
   - Enforces Row Level Security across all user tables (`relrowsecurity = true`) and executes multi-table mutations inside atomic `SECURITY DEFINER` RPCs with `SET search_path = public, pg_temp`.
5. **Compiler-AST Dependency Guard (`tests/architectureBoundaries.test.ts`, `test_architecture_boundaries.py`):**
   - Verifies zero circular dependencies across static ESM imports, re-exports, dynamic `import()`, and `require()` in `src/` and Python modules.
6. **Centralized Environment & Project-Ref Isolation (`src/utils/envIsolation.ts`, `calculation_engine/api/env_isolation.py`, `mobile/src/api/envGuard.ts`):**
   - Enforces explicit environment modes (`development`, `test`, `staging`, `production`) via `ARTHAX_ENV` / `NEXT_PUBLIC_ARTHAX_ENV` / `EXPO_PUBLIC_ARTHAX_ENV` and runtime signals.
   - Blocks production Supabase project ref (`fvpfzbuoizzjwgekuhot`) and production app domains in `development`, `test`, and `staging` across Next.js SSR/API/Middleware/Browser, MCP, Python FastAPI, Vitest, Playwright, and Expo mobile.
   - Blocks staging Supabase project ref (`vpqsjvnfiilxxqpnfbqb`) in `production`, prevents `service_role` / `sb_secret_` exposure in `NEXT_PUBLIC_*` / `EXPO_PUBLIC_*`, and verifies JWT `ref` claims match the configured Supabase URL.
