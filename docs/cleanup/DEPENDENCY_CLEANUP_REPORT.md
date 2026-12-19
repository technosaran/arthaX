# ArthaX — Dependency & Package Cleanup Report

**Phase:** 6 (Dependency & Package Cleanup)  
**Branch:** `chore/repository-cleanup`  
**Date:** 2026-12-19

---

## 1. Root `package.json` Audit

### Removed Packages
- **None (`0` removed).** Every package in `dependencies` and `devDependencies` is directly imported or required as an explicit peer/build/test dependency.
- Note: We tested removing `vite` (`^8.4.2`) from `devDependencies` because no source file imports it directly; `vitest@5.1.2` requires `vite` as a peer dependency (`Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'vite' imported from vitest/dist/chunks/nativeModuleRunner...`), so `vite` was immediately restored and verified with `npm ci` + `vitest run`.

### Retained Packages (All Verified Used)
- **Production `dependencies` (14):** `@modelcontextprotocol/sdk` (`src/mcp/*`, `/api/v1/mcp`), `@sentry/nextjs` (`next.config.ts`, `instrumentation*.ts`, `sentry.*.config.ts`), `@supabase/ssr` (`auth.ts`, `supabase/client.ts`, `middleware.ts`, `auth/callback`), `@supabase/supabase-js` (server/client DB & tests), `@tanstack/react-query` (`QueryProvider.tsx`, `usePortfolioQueries.ts`, `TaxSection.tsx`), `@upstash/redis` (`src/utils/redis.ts`), `@vercel/analytics` (`src/app/layout.tsx` — also ran `npm ci` locally so `node_modules` matches `package-lock.json`), `jspdf` & `jspdf-autotable` (`src/utils/pdfExport.ts`), `lucide-react` (UI icons), `next` / `react` / `react-dom` (App Router framework), `zod` (request/schema validation).
- **Development `devDependencies` (12):** `@electric-sql/pglite` (13 DB/RLS/migration tests + benchmark script), `@playwright/test` (`playwright.config.ts` + E2E suite), `@tailwindcss/turbopack` (`next.config.ts`), `tailwindcss` (`src/app/globals.css`), `@types/node`, `@types/react`, `@types/react-dom`, `eslint`, `eslint-config-next` (`eslint.config.mjs`), `typescript` (`tsc` + `architectureBoundaries.test.ts`), `vite` (required peer dependency of `vitest@5.1.2` and `@sentry/cloudflare`), `vitest` (`vitest.config.mjs` + 135 test files).
- **Security `overrides` (1 retained):** `dompurify: ^3.5.0` (pins `jspdf -> dompurify@3.5.1`).
- **Audit Status:** `npm audit --omit=dev` → `0 vulnerabilities`.

---

## 2. Python `requirements.txt` Audit (10 Pinned Packages)

All 10 packages in `requirements.txt` were verified imported/required by `api/`, `python_service/`, and `calculation_engine/` — **0 removed**:
- `fastapi==0.168.0`, `pydantic==2.14.4`, `uvicorn==0.56.0` (FastAPI ASGI app & request validation)
- `pyjwt[crypto]==2.15.1` (RS256/HS256 Supabase JWT & JWKS verification in `calculation_engine/api/auth.py`)
- `numpy==2.5.5` (Monte Carlo GBM & runway/forecast calculations in `goal_engine.py`, `forecast_anomaly_engine.py`)
- `pymupdf==2.2` (Bank & CAS PDF decryption and text/layout extraction)
- `python-dotenv==1.2.4` (`api/index.py` local `.env` loading)
- `httpx==0.29.0` (Async/sync HTTP calls in `gemini_pdf_fallback.py` & FastAPI `TestClient`)
- `certifi==2026.11.20` (TLS CA bundle fallback in `api/index.py` & `auth.py`)
- `sentry-sdk==3.1.0` (`calculation_engine/api/sentry_init.py`)

---

## 3. Mobile `mobile/package.json` Audit

- **Preserved intact (`mobile/package.json` + `mobile/package-lock.json`):** All 20 dependencies (`expo`, `react-native`, `@react-navigation/*`, `@supabase/supabase-js`, `expo-*`, `lucide-react-native`, `react-native-svg`, `react-native-screens`, `react-native-safe-area-context`, `react-native-web`, `react-dom`) and 2 devDependencies (`@types/react`, `typescript`) are required by the Expo React Native + web target. `tsc --noEmit` and `scripts/verifyAfceEngine.js` both pass.
