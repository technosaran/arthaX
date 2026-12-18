# ArthaX — Target Architecture & System Design

**Updated:** 2026-12-18  
**Architecture Version:** 2.6.0  
**Status:** Active Production Standard (Synchronized with `main`)

---

## 1. System Topology & Technology Stack

ArthaX preserves a focused, proven fintech stack without unnecessary language or database proliferation:
- **Web Frontend & API Layer:** Next.js 16.5.1 (App Router, Turbopack), React 19.3.1, TypeScript 6, Tailwind CSS 4.3.5, React Query 5, Zod 4.
- **Authoritative Calculation & Ingestion Engine:** Python 3.12 FastAPI (`api/index.py` on Vercel Serverless; `python_service/main.py` / `Dockerfile` with Tesseract OCR on Render) using `decimal.Decimal` arithmetic.
- **Mobile Client:** Expo / React Native (`mobile/`) sharing deterministic AFCE integer-paise invariants (`mobile/src/engine/afceCore.ts`).
- **Database & Tenant Isolation:** Supabase PostgreSQL 17 with Row-Level Security (`(select auth.uid())::text = user_id`), atomic `SECURITY DEFINER` RPCs (`SET search_path = public, pg_temp`), transactional `job_outbox`, `idempotency_keys`, and `cron_execution_locks`.
- **Caching & Observability:** Upstash Redis (cache-aside + fail-closed rate limiting), Sentry (`@sentry/nextjs` + privacy-scrubbed Python `sentry-sdk`), GitHub Actions CI/CD, encrypted nightly backups (`AES-256-GCM` `ARTHAXBK` v2).

```mermaid
flowchart TD
    subgraph ClientLayer["Client Layer"]
        WebUI["Next.js 16 + React 19 Web App"]
        MobileApp["Expo / React Native Client"]
    end

    subgraph APILayer["Next.js API & Security Layer (Vercel)"]
        NextAPI["App Router API Routes (/api/v1/*)"]
        AuthGuard["Auth + CSRF + Fail-Closed Rate Limit"]
        IdemGuard["DB Idempotency Keys & Cron Locks"]
        CryptoSvc["AES-256-GCM (enc:v1:*) & OAuth Nonces"]
        TSFallback["TS Embedded Fallback (non-authoritative subsets)"]
    end

    subgraph ComputeEngine["Authoritative Python Engine (FastAPI)"]
        FastAPI["/api/py/* Calculation & Ingestion API"]
        MathEngines["AFCE Modules (Precision, NetWorth, Portfolio, Investment, Tax, F&O, Reconciliation)"]
        BankParsers["Bank Statement Registry (6 Banks + Generic PDF/CSV + Multi-Factor Scorer + Gemini Fallback)"]
        InvParsers["Investment Parsers (CAMS/KFintech CAS, NSDL/CDSL, Broker CSV)"]
    end

    subgraph StorageLayer["PostgreSQL (Supabase) & Redis"]
        SupabaseDB[("PostgreSQL 17 + Strict RLS + Atomic RPCs")]
        OutboxTable[("Transactional Job Outbox")]
        RedisCache[("Upstash Redis")]
    end

    WebUI --> NextAPI
    MobileApp --> NextAPI
    NextAPI --> AuthGuard
    AuthGuard --> IdemGuard
    AuthGuard --> CryptoSvc
    AuthGuard --> FastAPI
    AuthGuard --> TSFallback
    AuthGuard --> RedisCache
    AuthGuard --> SupabaseDB
    NextAPI --> OutboxTable
    FastAPI --> MathEngines
    FastAPI --> BankParsers
    FastAPI --> InvParsers
```

---

## 2. Authoritative Calculation & Ingestion Boundaries

1. **Python AFCE as Canonical Source of Truth:**
   - Complex financial domains (`expenses`, `income`, `reconciliation`, `investments`, `tax`, statement parsing, CAS ingestion) fail closed (`503`) if the Python service is unavailable.
   - Fallback-capable routes (`networth`, `portfolio`, `budget`, `tax/regimes`, `fno`, `debt`, `goals`, `portfolio-risk`, `forecast/runway`, `analytics/*`) tag `_engine: "ts_embedded_fallback"` when served by `embeddedEngine.ts`.
   - `CalculationStatus` (`VALID`, `MISSING_INPUT`, `INVALID_INPUT`, `ZERO_DENOMINATOR`, `INCOMPLETE_COST_BASIS`, `STALE_MARKET_DATA`, `CALCULATION_ERROR`) explicitly distinguishes unavailable/undefined values from `0.00`.

2. **Database Integrity & Disaster Recovery:**
   - All user-owned tables enforce `(select auth.uid())::text = user_id` (`id` on `user_settings`) with zero permissive `PUBLIC` or `anon` policies.
   - All balance-mutating operations run inside atomic `SECURITY DEFINER` RPCs (`fn_record_*_atomic`, `fn_delete_*_atomic`, `fn_ingest_bank_statement_atomic`, `fn_square_off_fno_position_atomic`, `fn_record_fno_execution_atomic`) with row locking (`FOR UPDATE`), `SET search_path = public, pg_temp`, and explicit `auth.uid()` / `service_role` authorization.
   - Nightly backups (`supabase_backup.yml`) dump roles, schema, and data, encrypt with `AES-256-GCM` (`ARTHAXBK` v2), and run an isolated PostgreSQL 17 restore verification (`scripts/verifyBackupRestore.sh` + `scripts/backupVerify.sql`) prior to artifact upload.
