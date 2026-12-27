# ArthaX — System Overview & Deployment Architecture

**Updated:** 2026-12-27  
**Architecture Status:** Hardened Production Modular Monolith (`317` `src/*.ts(x)` files, `136` Python AFCE/API files, `38` Mobile `mobile/src/` files, `79` PostgreSQL migrations)

---

## 1. Current System Architecture (Implemented)

ArthaX is operated as a cohesive modular monolith split cleanly across three runtime planes without unnecessary microservices:
- **Web Frontend & API BFF (Next.js 16.5.3 / React 19 / TypeScript ~6.0.3 on Vercel):** Serves App Router pages (`src/app/error.tsx` root fallback + `SectionErrorBoundary` per tab) and `90` REST route handlers under `/api/*`, handling auth session verification (`getAuthenticatedUser()`), CSRF/content-type/rate-limiting (`createApiRoute()`), PostgreSQL persistence, Upstash Redis cache-aside, operational alert telemetry (`evaluateOperationalAlerts` on admin `GET /api/health`), and opt-in brokerage/Gmail sync orchestration.
- **Authoritative Computation & Ingestion Service (Python 3.12 / FastAPI):** Mounted on Vercel Serverless under `/api/py/*` (`api/index.py` + `calculation_engine/`) and container-packaged via `Dockerfile` / `python_service/main.py` for Render (adding Tesseract OCR support). Executes `decimal.Decimal` calculations and deterministic/OCR bank & CAS statement parsing.
- **Mobile Companion Client (Expo / React Native in `mobile/`):** Shares Supabase auth (via hardware-backed `expo-secure-store` chunked adapter with `AsyncStorage` fallback) and deterministic integer-paise offline math (`mobile/src/engine/afceCore.ts`).
- **System of Record & Durable Queueing (Supabase PostgreSQL 17):** Stores all user-owned financial state with strict Row-Level Security (`(select auth.uid())::text = user_id`), atomic `SECURITY DEFINER` RPCs (`SET search_path = public, pg_temp`), transactional `job_outbox`, `idempotency_keys`, and `cron_execution_locks`.

---

## 2. Deployment & Runtime Topology

```mermaid
flowchart TB
    subgraph EdgeClients["Clients & Webhooks"]
        Web["Next.js Web App (Browser)"]
        Mobile["Expo React Native App"]
        BotHooks["Telegram & WhatsApp Webhooks"]
    end

    subgraph Vercel["Vercel Serverless (arthax.vercel.app)"]
        ProxyCSP["src/proxy.ts (Per-Request CSP Nonce)"]
        NextAPI["90 Next.js Route Handlers (/api/v1/*)"]
        PyVercel["FastAPI Serverless (/api/py/* via api/index.py)"]
    end

    subgraph ExternalCompute["Container & Scheduled Jobs"]
        RenderPy["Render Docker Service (python_service/main.py + Tesseract OCR)"]
        GHActions["GitHub Actions (CI, Migrations, Smoke, AES-256 Backups)"]
    end

    subgraph DataPlane["Managed Data & Cache Plane"]
        SupaProd[("Supabase Prod PostgreSQL 17 (fvpfzbuoizzjwgekuhot)")]
        SupaStage[("Supabase Staging PostgreSQL 17 (vpqsjvnfiilxxqpnfbqb)")]
        Redis[("Upstash Redis (Cache-Aside & Fail-Closed Rate Limits)")]
    end

    subgraph Providers["External APIs"]
        Kite["Zerodha Kite Connect"]
        Gmail["Google Gmail API (OAuth + PKCE)"]
        MarketAPIs["Yahoo Finance / AMFI / CoinCap / Binance"]
    end

    Web --> ProxyCSP --> NextAPI
    Mobile --> NextAPI
    BotHooks --> NextAPI
    NextAPI --> PyVercel
    NextAPI -. "OCR / Long-Running Fallback" .-> RenderPy
    NextAPI --> Redis
    NextAPI --> SupaProd
    NextAPI --> Providers
    GHActions --> SupaStage
    GHActions --> SupaProd
    GHActions --> NextAPI
```

---

## 3. Component Maturity Classification

| Subsystem | Classification | Notes |
|---|---|---|
| Auth, CSRF, OAuth Nonces & AES-256-GCM Credentials | **Implemented** | Fail-closed CSRF/rate-limit, `oauth_state_nonces`, `enc:v1:` HKDF per-domain keys (`12/12` primary). |
| Python AFCE Core (`Decimal`, `CalculationStatus`) | **Implemented** | Explicit `VALID` / `ZERO_DENOMINATOR` / `INCOMPLETE_COST_BASIS` status contracts + contract versioning `v2.0.0`. |
| Bank & Investment Parsers + Reconciliation Gate | **Implemented** | 6 bank adapters + generic PDF/CSV + CAMS/NSDL/Broker + multi-factor `_score_candidate()`. |
| PostgreSQL Atomic RPCs & Transactional Outbox | **Implemented** | Row-locked `FOR UPDATE` mutations, `job_outbox` with `SKIP LOCKED`, `cron_execution_locks`. |
| Direct Browser Supabase Queries in Legacy UI | **Partially Implemented (Tech Debt)** | 20 components import `@/utils/supabase/client` directly; guarded against expansion by `tests/architectureBoundaries.test.ts`. |
| OpenTelemetry Distributed Span Export | **Proposed** | Currently correlated via `X-Request-Id` (`src/utils/logger.ts` + `api/index.py` middleware) and Sentry SDK; full OTel SDK deferred until multi-service tracing need arises. |
