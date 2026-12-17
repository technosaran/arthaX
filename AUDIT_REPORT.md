# ArthaX Forensic Codebase Audit Report

**Repository:** `https://github.com/technosaran/arthaX`  
**Production URL:** `https://arthax.vercel.app`  
**Audited Baseline Commit:** `d7a759d` (`main`, only branch present locally and on `origin`)  
**Audit Date:** 2026-12-17  

---

## 1. Executive Summary

ArthaX is a multi-tier personal finance and investment management platform spanning a Next.js 16.5.1 web application (`src/`), a FastAPI + Decimal Python calculation/ingestion microservice (`api/index.py`, `python_service/main.py`, `calculation_engine/`), a React Native/Expo mobile client (`mobile/`), and a Supabase PostgreSQL ledger backed by RLS and transactional PL/pgSQL RPCs (`supabase/migrations/`).

This forensic audit traced calculations, ingestion pipelines, API handlers, database RPCs, webhooks, web UI components, and mobile state end-to-end. A total of **34+ confirmed P0/P1 defects** were identified and remediated across financial calculation precision, ISO 4217 currency validation, corporate action & FIFO cost-basis safety, bank/investment PDF & CSV parsing, transaction classification, transfer reference matching, database atomic RPCs, API/webhook correctness, web UI state/export consistency, and mobile state/balance parity.

---

## 2. Architecture & Dependency Map

```
  [Web UI: src/components/*]        [Mobile App: mobile/src/*]        [Webhooks: Telegram / WhatsApp / MCP]
             |                                   |                                      |
             v                                   v                                      v
  [Next.js 16.5.1 Route Handlers: src/app/api/**]  --->  [Redis Cache / Outbox / Cron]
             |                                 \
             | (authenticated internal proxy)   \ (serverless / local fallback)
             v                                   v
  [Python FastAPI Service: api/index.py | python_service/main.py]    [TS Embedded Engine: src/lib/engine/embeddedEngine.ts]
             |
             +---> [Core Precision & Validators: calculation_engine/core/{precision,validators,fx_policy}.py]
             +---> [Engines: calculation_engine/modules/{networth,reconciliation,budget,expense,income,portfolio,investment,tax,fno}_engine.py]
             +---> [Bank Ingestion: calculation_engine/bank_ingestion/*]
             +---> [Investment Ingestion: calculation_engine/investment_ingestion/*]
             +---> [Intelligence: calculation_engine/intelligence/{classifier,upi_parser,transfer_matcher}.py]
             |
             v
  [Supabase PostgreSQL: supabase/migrations/*]
     - RLS policies scoped via auth.uid() / auth.role()
     - Atomic RPCs: fn_ingest_bank_statement_atomic, fn_ingest_investment_statement_atomic,
       fn_delete_account_atomic, fn_reconcile_internal_transfers, fn_claim_outbox_jobs
```

### Duplicated Logic & Consistency Observations
- **Money math** is implemented independently in `calculation_engine/core/precision.py` (`Decimal`), `src/utils/money.ts` (`BigInt` paise), and `mobile/src/engine/money.ts` (`BigInt`/fixed paise), with golden cross-platform parity enforced in `tests/goldenFinancialParity.test.ts`.
- **Fallback TypeScript engine** (`src/lib/engine/embeddedEngine.ts`) duplicates core Python engines (`calculation_engine/modules/*`) for environments where the Python service is unreachable; parity drift in same-day transaction sorting, overpaid liabilities, and negative asset quantities was eliminated during this audit.
- **Mobile AFCE engine** (`mobile/src/engine/afceCore.ts`) and `mobile/src/api/financialServiceCore.ts` diverged from Python/Web on overpaid credit card balance signs and synthetic F&O margin assumptions; both were aligned and guarded.

---

## 3. Verification Matrix Summary (Post-Final-Edit)

| Suite | Command | Result |
|---|---|---|
| Python Analytics, Ingestion & Invariants | `npm run test:py` | **390 passed**, 0 failed (3 warnings, 29.48s) |
| Web / API / PGlite DB / Parity Vitest Suite | `npm test` | **133 files passed, 987 tests passed**, 0 failed (81.72s) |
| Forensic Regression Suite (TS + PGlite) | `npx vitest run tests/forensicAuditRegressions20261217.test.ts` | **6 passed**, 0 failed |
| Golden Parity Suite | `npx vitest run tests/goldenFinancialParity.test.ts` | **3 passed**, 0 failed |
| Web TypeScript Check | `npm run typecheck` | **0 errors** |
| Repository ESLint | `npm run lint` | **0 errors** (489 warnings) |
| Mobile TypeScript + AFCE Script | `npx tsc --noEmit` & `node scripts/verifyAfceEngine.js` | **0 TS errors**, **4/4 AFCE checks passed** |
| Next.js Production Build | `npm run build` | **Compiled cleanly**, 74/74 static pages generated |

---

## 4. Consolidated Findings Overview by Domain & Severity

| ID Range | Domain | Critical | High | Medium | Low | Detailed Companion Report |
|---|---|---|---|---|---|---|
| `CALC-01` .. `CALC-11` | Financial Calculations, Precision & F&O | 3 | 6 | 2 | 0 | [FINANCIAL_CALCULATION_AUDIT.md](./FINANCIAL_CALCULATION_AUDIT.md) |
| `ING-01` .. `ING-11` | Bank & Investment Ingestion, Classification & Transfers | 2 | 6 | 3 | 0 | [DATA_INGESTION_AUDIT.md](./DATA_INGESTION_AUDIT.md) |
| `DB-01` .. `DB-06`, `SEC-01` .. `SEC-07` | Database Integrity, RPCs, APIs, Webhooks & Security | 2 | 7 | 4 | 0 | [SECURITY_AUDIT.md](./SECURITY_AUDIT.md) |
| `UI-01` .. `UI-11` | Web & Mobile UI State, Exports & Accounting Labels | 0 | 5 | 6 | 0 | [CONFIRMED_BUGS.md](./CONFIRMED_BUGS.md) |

All confirmed bugs with file/function references, root causes, reproduction scenarios, implemented remediations, and regression tests are cataloged in [CONFIRMED_BUGS.md](./CONFIRMED_BUGS.md) and [FIX_LOG.md](./FIX_LOG.md).

---

## 5. Remaining Risks & Non-Code Operational Follow-Ups

1. **Supabase Schema Deployment**: New additive migration `supabase/migrations/20261217000004_forensic_audit_remediations.sql` has been verified in full PGlite replay (`tests/forensicAuditRegressions20261217.test.ts`), and must be applied to the live Supabase instance via the CI/CD migration workflow (`supabase_migrations.yml`).
2. **Pre-existing ESLint Warnings (`489` warnings)**: Predominantly `@typescript-eslint/no-explicit-any` and `react-hooks/set-state-in-effect` warnings in existing test mocks and UI files. None cause runtime errors or test failures, and they remain tracked as P2 cleanup.
3. **Playwright E2E Suite (`npm run test:e2e`)**: Not executed against live production credentials during this offline workspace audit; verified via unit, API integration, PGlite migration replay, mobile AFCE script, typecheck, lint, and production Next.js build instead.
4. **Live Market & Broker Dependencies**: Zerodha Kite, Gmail OAuth, and external AMFI/stock quote feeds depend on runtime user tokens and upstream availability.
