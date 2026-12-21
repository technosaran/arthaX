# ArthaX — Architecture & Technology Evaluation Review

**Date:** 2026-12-20  
**Target Operating Profile:** Single primary user / ~10 concurrent users, free/low-cost cloud tiers, mobile web + Expo mobile parity, zero payment/trade-execution surfaces.

---

## 1. Current System Topology (Modular Monolith)

| Layer | Technology | Hosting / Cost Profile | Canonical Responsibility |
|---|---|---|---|
| **Web Frontend & BFF API** | Next.js 16.5 (App Router, React 19, TypeScript) | Vercel Hobby/Pro (`bom1`), default `.vercel.app` domain | UI, auth/session middleware (`proxy.ts`), 78 `/api/**` route handlers, Zod validation, Rate Limiting, SSE/MCP |
| **Canonical Data Store & Auth** | Supabase PostgreSQL + Auth + Storage | Supabase Free Tier (Staging `vpqsjvnfiilxxqpnfbqb`, Prod `fvpfzbuoizzjwgekuhot`) | 50 `public.*` tables across 75 SQL migrations, strict RLS, atomic `SECURITY DEFINER` RPCs, private `financial-vault` bucket, `job_outbox` |
| **Quantitative Calculation Engine** | Python 3.12 FastAPI (`calculation_engine/`) | Render Free Tier (`singapore`, Docker) | Heavy PDF/XLSX statement parsing, CAS ingestion, XIRR/FIFO lots, F&O tax & charges, Indian CG tax, Monte Carlo goals, `ReconciliationEngine` |
| **TypeScript Fallback & Shared Engine** | TypeScript (`src/lib/engine/`, `src/utils/money.ts`) | Bundled with Next.js | Edge/Render-cold-start resilience, deterministic NL What-If modeling, cashflow & tax estimation |
| **Coordination & Cache** | Upstash Redis | Upstash Free Tier | Distributed cron/rate-limit/idempotency keys, versioned per-user response caches, MCP token revocation timestamps, deletion checkpoints |
| **Mobile App** | Expo / React Native (`mobile/`) | Local / EAS | Companion dashboard, offline integer-paise AFCE calculation core, Web API client |
| **AI Assistant** | Google Gemini + deterministic RAG (`src/utils/gemini.ts`, `financialRag.ts`) | Free / PAYG API quota | Natural-language Q&A & narration classification strictly grounded by deterministic DB & calculation engine outputs |

**Verdict on Topology:** Retain the modular monolith architecture (Next.js + FastAPI + Supabase + Upstash Redis). Introducing Kubernetes, Kafka, MongoDB, Elasticsearch, or standalone microservices would add operational fragility and cost with zero benefit at ~10 concurrent users.

---

## 2. Technology Evaluation Matrix

| Technology | Problem Solved | Integration Effort | Operational Complexity | Free-Tier Limits & Cost | Security Implications | Decision |
|---|---|---|---|---|---|---|
| **Sentry** (`@sentry/nextjs` v11.27 + Python `sentry-sdk`) | Production exception & performance monitoring across Web + FastAPI | **Already installed** | Very Low | 5,000 errors / 10M perf spans/mo free (₹0) | Requires `sendDefaultPii: false`, `beforeSend`, and `beforeSendTransaction` scrubbing so tokens/narrations/balances never leave host | **KEEP & HARDEN** (add `beforeSendTransaction` + `sendDefaultPii: false`) |
| **OpenTelemetry** (`@opentelemetry/*`) | Vendor-neutral distributed traces across Next.js -> FastAPI -> Supabase | Medium–High (instrumentation + collector/backend) | High (requires OTLP SaaS or hosted collector) | Free tiers exist (Grafana/Honeycomb), but adds bundle weight & egress latency | Span attributes often capture SQL/URLs with PII unless scrubbed carefully | **DEFER / DO NOT INSTALL NOW** (Sentry traces + structured `requestId` correlation cover current debugging needs cleanly) |
| **Supabase Queues (`pgmq`)** | Extension-based durable message queue inside Postgres | Low–Medium (new migration + worker adapter) | Low | Included in Supabase Free | Extension management & role grants must work under PGlite & hosted Supabase | **DO NOT MIGRATE NOW** — Existing `public.job_outbox` + `FOR UPDATE SKIP LOCKED` + `fn_recover_stale_outbox_jobs` + exponential backoff + `DEAD_LETTER` already implements durable queuing with per-user concurrency windows and zero extension dependencies |
| **pgTAP** | In-DB TAP unit testing for RLS & PL/pgSQL functions | Medium (extension unavailable on some WASM PGlite builds by default) | Low–Medium | Free open source | None | **USE PGlite SQL HARNESS NOW / EVALUATE LATER** — Existing PGlite multi-tenant & full-migration replay suites (`migrationReplay202612.test.ts`, `multiTenantRlsComprehensive.test.ts`, `postgresMigrationsAndDbBehavior.test.ts`) test all 75 migrations deterministically in CI |
| **Supabase Native Security (RLS, JWKS `getClaims()`, Private Buckets)** | Row isolation, JWT verification without remote Auth roundtrips, signed file access | **Already installed** | Zero extra ops | Free; **exception:** HaveIBeenPwned leaked-password check requires Supabase Pro ($25/mo) | Strong tenant boundary; document leaked-password limitation in `KNOWN_LIMITATIONS.md` | **KEEP & ENFORCE** via `verifyStagingIsolation.ts` across all 49 user tables |
