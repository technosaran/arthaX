# ArthaX — Architecture Decision Records & Technology Evaluation

**Updated:** 2026-12-18

---

## ADR-01: Objective Stack & Technology Evaluation Matrix

| Technology | Status | Problem Solved / Purpose | Limitation Today | Infra Cost & Complexity | Security Impact | Final Verdict |
|---|---|---|---|---|---|---|
| **Python FastAPI (`api/index.py` + `python_service`)** | **Keep (Core)** | Authoritative `Decimal` AFCE, bank/CAS parsers, OCR/ML intelligence | Cold start on Vercel Serverless (`~150ms–5s`) | Zero extra cost (Vercel + Render free/low tier); low complexity | HMAC delegation + JWT verification (`auth.py`) | **Retain as Authoritative Financial Core** |
| **Pydantic v2** | **Keep (Core)** | Strict Python API boundary & metadata validation | None | Zero extra cost | Prevents malformed inputs & unbounded base64 PDFs | **Retain** |
| **Hypothesis** | **Keep (Expand)** | Property-based financial invariant testing (`precision`, `portfolio`) | Currently covers subset of modules (`precision`, `invariants`) | Zero runtime cost (dev/CI only) | Surfaces precision/negative-denominator edge cases | **Expand across Tax & F&O invariants** |
| **PostgreSQL + Supabase RLS** | **Keep (Core)** | Primary ACID ledger, tenant isolation, atomic balance RPCs | Free/Pro connection limits & Pro-plan HIBP gate | Low; existing managed DB | Strong RLS + `SECURITY DEFINER` `search_path` controls | **Retain; never add secondary primary DB** |
| **Upstash Redis** | **Keep (Core)** | Sub-second cache-aside for quotes/NAV & fail-closed rate limiting | Requires strict timeout (`<1000ms`) & graceful cache bypass | Serverless per-request low cost | Tenant-scoped keys (`arthax:cache:{userId}:*`) | **Retain** |
| **PostgreSQL Transactional Outbox (`job_outbox`)** | **Keep (Core)** | Durable `SKIP LOCKED` queue with lease recovery & dead-lettering | 300s Vercel cron step budget | Zero extra infra cost | Strict `service_role` claim/complete RPCs | **Retain; replaces separate broker today** |
| **pgTAP** | **Deferred / Alternative** | Native Postgres unit testing in SQL | Repo already validates full 69 migrations + RLS + cross-user RPCs in PGlite (`Vitest`) + live `verifyStagingIsolation.ts` | Low cost, adds CI PG extension dependency | Improves raw Postgres test ergonomics | **Optional enhancement**; keep PGlite + live Staging verifier primary today |
| **OpenTelemetry** | **Proposed (Future)** | Standardized W3C distributed trace propagation (`traceparent`) | Currently covered adequately by `X-Request-Id` + Sentry SDK | Low library overhead, requires OTel collector/sink (Sentry OTLP) | Must scrub PII/financial amounts on span attributes | **Defer full SDK** until multi-worker async hops outgrow `X-Request-Id` + Sentry |
| **Temporal** | **Rejected Now** | Durable long-running workflow orchestration (retries, timers) | Gmail/statement processing already fits idempotent `job_outbox` + cron leases | High operational/hosting cost or Temporal Cloud bill | Additional cluster/auth boundary | **Reconsider only if multi-day broker/Gmail sagas outgrow `job_outbox`** |
| **ClickHouse / Kafka** | **Rejected Now** | High-volume OLAP analytics / distributed event streaming | Current Postgres cursor pagination & analytical queries serve single/family personal finance scale cleanly | Significant cluster cost & ops burden | Additional replication & ACL surface | **Do not adopt** for current personal wealth workload |
