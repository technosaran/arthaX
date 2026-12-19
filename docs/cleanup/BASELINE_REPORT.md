# ArthaX Repository Cleanup — Baseline Report

**Generated:** 2026-12-19  
**Repository:** `technosaran/arthaX`  
**Base Branch:** `main`  
**Base Commit SHA:** `eb235f457e79ce8538d7bf4912bccc8c98adb76c` (`Merge pull request #18 from technosaran/vercel/install-vercel-web-analytics-zgejao`)  
**Cleanup Branch:** `chore/repository-cleanup`  
**Working Tree Status at Baseline:** Clean (0 uncommitted changes)

---

## 1. Repository Inventory

### File Counts by Source Directory (excluding `node_modules`, `.next`, `__pycache__`, `.git`)

| Directory | Total Files | `.ts` / `.tsx` | `.py` | `.sql` | `.md` |
|---|---:|---:|---:|---:|---:|
| `src/` | 263 | 256 | 0 | 0 | 0 |
| `calculation_engine/` | 112 | 0 | 111 | 0 | 0 |
| `api/` | 1 | 0 | 1 | 0 | 0 |
| `python_service/` | 1 | 0 | 1 | 0 | 0 |
| `mobile/src/` | 37 | 37 | 0 | 0 | 0 |
| `tests/` | 139 | 136 | 0 | 0 | 0 |
| `scripts/` | 11 | 7 | 0 | 1 | 0 |
| `supabase/migrations/` | 72 | 0 | 0 | 72 | 0 |
| `docs/` | 48 | 0 | 0 | 0 | 48 |

Also present at root / config:
- `supabase_schema.sql` (1,456 lines)
- `public/` (9 assets: icons, `offline.html`, `offline.js`, `sw.js`, Google verification HTML)
- `.github/workflows/` (6 workflow files: `ci.yml`, `production_smoke_check.yml`, `render_keepalive.yml`, `supabase_backup.yml`, `supabase_migrations.yml`, `zerodha_auto_sync.yml`)

---

## 2. Existing Architecture Summary

- **Web Frontend & BFF (`src/`):** Next.js 16.5.1 (React 19.3.1, Turbopack, Tailwind CSS v4) with App Router pages (`/`, `/login`, `/privacy`, `/settings`, `/terms`), 68 Next.js API route handlers under `src/app/api/`, and an embedded TypeScript calculation engine (`src/lib/engine/`, `src/utils/fnoCalculations.ts`, `src/utils/taxRules.ts`).
- **Python Financial & Ingestion Service (`api/index.py`, `python_service/main.py`, `calculation_engine/`):** Canonical FastAPI app in `api/index.py` (Vercel Serverless fallback via `vercel.json` `/api/py/(.*)` rewrite, and Render Docker container `uvicorn api.index:app` via `Dockerfile`) plus thin local uvicorn runner `python_service/main.py`. Exposes 20 unique route paths (6 in `api/index.py` mounted with both `/api/py/*` and `/*` aliases, plus 20 routes in `calculation_engine/api/calculation_routes.py`).
- **Mobile Application (`mobile/`):** Independent Expo React Native app (`expo ~58.1.3`, `react-native 0.88.1`) with its own `package.json`, `package-lock.json`, and `mobile/src/engine/afceCore.ts` + `mobile/src/api/financialServiceCore.ts`.
- **Database (`supabase/`):** 72 SQL migrations + 43 distinct `CREATE [OR REPLACE] FUNCTION public.*` definitions across migrations, Supabase Auth/RLS, outbox/idempotency/cron-lock tables, and `supabase_schema.sql` snapshot.
- **MCP Server (`src/mcp/`):** 14 TypeScript files providing stdio (`npm run mcp`) and HTTP (`npm run mcp:http`, `/api/v1/mcp`) Model Context Protocol tools/prompts/resources.

---

## 3. Baseline Test, Lint, Typecheck & Build Results

| Check | Command | Result | Details |
|---|---|---|---|
| TypeScript Typecheck | `npm run typecheck` | **FAIL (exit 1)** | `src/app/layout.tsx(12,27): error TS2307: Cannot find module '@vercel/analytics/next' or its corresponding type declarations.` (`node_modules/@vercel/analytics` missing locally after PR #18 merge). |
| ESLint | `npm run lint` | **PASS (exit 0)** | 0 errors, 0 warnings. |
| Next.js Production Build | `npm run build` | **FAIL (exit 1)** | Turbopack error: `Module not found: Can't resolve '@vercel/analytics/next'` in `src/app/layout.tsx:12:1`. |
| Vitest Suite | `npm run test` | **FAIL (exit 1)** | **134 passed, 1 failed (135 files)**; **1000 passed, 1 failed (1001 tests)** in `112.77s`. Failure: `tests/multiTenantRlsComprehensive.test.ts` (`TestTimeoutError: Test timed out in 5000ms` under `--maxWorkers=2` contention). When run standalone (`npx vitest run tests/multiTenantRlsComprehensive.test.ts`), it **PASSES** in `3398ms`. |
| Python Pytest Suite | `npm run test:py` | **PASS (exit 0)** | **429 passed, 3 warnings** in `91.46s`. |
| Mobile Typecheck & AFCE | `cd mobile && npx tsc --noEmit && node scripts/verifyAfceEngine.js` | **PASS (exit 0)** | `tsc --noEmit` clean; all 4 AFCE verification checks passed. |

---

## 4. Top Largest Code Files (Lines)

| Lines | Size (KB) | Path |
|---:|---:|---|
| 4,460 | 215.1 | `src/components/SettingsSection.tsx` |
| 3,045 | 129.4 | `src/utils/gmail.ts` |
| 2,699 | 101.4 | `src/utils/fnoCalculations.ts` |
| 2,646 | 107.7 | `src/lib/engine/embeddedEngine.ts` |
| 2,363 | 127.7 | `calculation_engine/modules/tax_engine.py` |
| 2,195 | 97.3 | `src/components/FamilySection.tsx` |
| 2,134 | 99.0 | `src/components/BudgetsSection.tsx` |
| 2,042 | 91.3 | `src/components/ExpensesSection.tsx` |
| 2,032 | 96.6 | `calculation_engine/modules/fno_engine.py` |
| 1,896 | 84.5 | `src/components/DashboardSection.tsx` |
| 1,878 | 84.5 | `src/app/api/webhooks/telegram/route.ts` |
| 1,853 | 84.6 | `src/components/MutualFundsSection.tsx` |
| 1,849 | 88.0 | `src/components/BondsSection.tsx` |
| 1,809 | 52.1 | `src/types/database.types.ts` |
| 1,772 | 76.3 | `src/components/AccountsSection.tsx` |
| 1,730 | 75.7 | `src/components/GoldSilverSection.tsx` |
| 1,643 | 77.6 | `src/components/TaxSection.tsx` |
| 1,616 | 80.4 | `calculation_engine/bank_ingestion/gmail_service.py` |
| 1,526 | 68.3 | `src/components/StocksSection.tsx` |
| 1,448 | 64.5 | `src/components/GoalsSection.tsx` |

*(Additional 1,000+ line files: `src/utils/statementEnricher.ts` [1,410], `src/components/IncomeSection.tsx` [1,377], `src/components/FnoSection.tsx` [1,374], `src/app/api/v1/analytics/tax/route.ts` [1,356], `mobile/src/api/financialServiceCore.ts` [1,356], `src/components/LedgerSection.tsx` [1,291], `src/components/BankLogo.tsx` [1,274], `src/utils/telegram.ts` [1,212], `mobile/src/engine/afceCore.ts` [1,194], `calculation_engine/modules/portfolio_engine.py` [1,178], `src/components/CryptoSection.tsx` [1,155], `src/lib/engine/debtEngine.ts` [1,149], `tests/gmailCheckpointReliability.test.ts` [1,148], `calculation_engine/bank_ingestion/base_adapter.py` [1,146], `src/utils/zerodha.ts` [1,134], `src/components/AppleWalletCard.tsx` [1,104], `calculation_engine/modules/investment_engine.py` [1,097], `calculation_engine/audit/calculation_logger.py` [1,064], `src/utils/binance.ts` [1,060], `src/utils/taxRules.ts` [1,040].)*

---

## 5. Dependency Inventory

- **Root `package.json`:**
  - `dependencies` (14): `@modelcontextprotocol/sdk`, `@sentry/nextjs`, `@supabase/ssr`, `@supabase/supabase-js`, `@tanstack/react-query`, `@upstash/redis`, `@vercel/analytics` *(unmet in local `node_modules`)*, `jspdf`, `jspdf-autotable`, `lucide-react`, `next`, `react`, `react-dom`, `zod`.
  - `devDependencies` (12): `@electric-sql/pglite`, `@playwright/test`, `@tailwindcss/turbopack`, `@types/node`, `@types/react`, `@types/react-dom`, `eslint`, `eslint-config-next`, `tailwindcss`, `typescript`, `vite`, `vitest`.
  - `overrides` (1): `dompurify`.
  - Installed `node_modules` top/scoped directory count: `1,063`.
- **Mobile `mobile/package.json`:**
  - `dependencies` (20): Expo 58, React 19.3.0, React Native 0.88.1, React Navigation 7, `@supabase/supabase-js`, `lucide-react-native`, etc.
  - `devDependencies` (2): `@types/react`, `typescript`.
  - Installed `mobile/node_modules` top/scoped directory count: `887`.
- **Python `requirements.txt` (10 pinned packages):**
  - `fastapi==0.168.0`, `pydantic==2.14.4`, `pyjwt[crypto]==2.15.1`, `numpy==2.5.5`, `pymupdf==2.2`, `uvicorn==0.56.0`, `python-dotenv==1.2.4`, `httpx==0.29.0`, `certifi==2026.11.20`, `sentry-sdk==3.1.0`.

---

## 6. Service & Runtime Entry Points

- **Next.js App Router Pages (5):** `/`, `/login`, `/privacy`, `/settings`, `/terms`
- **Next.js API Routes (68):**
  - Core/Health/Cache/Shortcuts: `/api/cache`, `/api/health`, `/api/shortcuts/expense`
  - Webhooks (3): `/api/webhooks/telegram`, `/api/webhooks/telegram/setup`, `/api/webhooks/whatsapp`
  - V1 Domain APIs (62): accounts, ai/ask, analytics (`tax`, `tax/rules`), automation (`cron`, `status`), bonds, bullion, `calculations/[...path]`, crypto/binance, family/reconcile, fno/positions, integrations (`gmail/*`, `telegram/link`, `zerodha/*`), investments/statements, jobs (`keepalive`, `outbox`, `recurring`), mcp (`mcp`, `mcp/token`), merchants, mutual-funds, notifications/email, recurring, statements, stocks, transactions (`reclassify`, `rules`), transfers, user (`bank-passwords`, `identity`), workspace (`export`, `wipe`).
- **Scheduled Jobs (`vercel.json` & `.github/workflows/`):**
  - Vercel Crons (5): `daily-automation` (`/api/v1/automation/cron`), `zerodha-post-market-sync` (`/api/v1/integrations/zerodha/cron`), `outbox-worker` (`/api/v1/jobs/outbox`), `outbox-worker-overnight` (`/api/v1/jobs/outbox?keepalive=0`), `gmail-periodic-sync` (`/api/v1/integrations/gmail/cron`).
  - GitHub Workflows (6): `ci.yml`, `production_smoke_check.yml`, `render_keepalive.yml`, `supabase_backup.yml`, `supabase_migrations.yml`, `zerodha_auto_sync.yml`.
- **Python FastAPI Service (`api/index.py` & `calculation_engine/api/calculation_routes.py`):**
  - Health, runway forecast, categorization, anomaly detection, recurring prediction, tax analytics, 13 `/calculations/*` endpoints + health/validation/history, `/statements/parse`, `/transactions/classify`, `/investments/parse-statement`, `/statements/gmail/sync`.
- **MCP Server:** `src/mcp/server.ts` (stdio), `src/mcp/httpServer.ts` (standalone HTTP), `src/app/api/v1/mcp/route.ts` (Next.js route).
