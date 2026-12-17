# ArthaX End-to-End & Automated Test Coverage Report

**Audit Date:** 2026-12-17  
**Branch:** `fix/remaining-priorities-20261217`  

---

## 1. Automated Verification Summary (Exact Executed Commands & Outputs)

| Test Suite | Command | Scope Covered | Exact Outcome |
|---|---|---|---|
| **Python Analytics, Ingestion & Invariants** | `npm run test:py` | 40+ unit/integration/regression files incl. Hypothesis (`test_financial_invariants.py`), bank PDF/CSV adapters (`test_all_bank_adapters.py`, `test_bank_ingestion.py`, `test_post_remediation_gaps.py`, `test_remaining_priorities_202612.py`), CAS/broker (`test_cas_cams_adapter.py`, `test_broker_csv_adapter.py`), FastAPI OpenAPI schema contract (`test_api_routes.py`), tax/F&O/portfolio, Python Sentry scrubber | **`401 passed, 0 failed` (`3` warnings, `39.56s`)** |
| **Vitest Full Suite (API, PGlite DB, Parity, UI Logic)** | `npm test` | 134 test files incl. full migration replay from Nov–Dec 2026 (`postgresMigrationsAndDbBehavior.test.ts`, `migrationReplay202612.test.ts`, `forensicAuditRegressions20261217.test.ts`), two-user PGlite RLS (`multiTenantRlsComprehensive.test.ts`), approval-gated `taxRulesAndApi.test.ts`, security hardening, golden parity (`goldenFinancialParity.test.ts`), mobile AFCE (`mobileAfceCore.test.ts`) | **`134 passed` files, `989 passed` tests, `0 failed` (`58.86s`)** |
| **Playwright End-to-End Browser Suite** | `npm run test:e2e` | `playwright.config.ts` + `tests/e2e/core-journeys.spec.ts` (wired into `.github/workflows/ci.yml` `playwright-e2e` job) driving real Chromium against `mock-backend.cjs` + `outbound-fetch-mock.cjs`: unauth blocks, `/login` (with React hydration indicator), `/privacy`, `/terms`, primary login, dashboard consistency, 12 app tabs, expense creation (`201`) + reload persistence in Ledger, `390x844` mobile responsive viewport overflow check (`<= 4px`), 2-user isolation (`User A` vs `User B`), CSV statement upload reconciliation, `SCANNED_PDF_OCR_UNAVAILABLE` handling, and approval-gated Tax Rules UI | **`4 passed` in `2.9m`** *(executed with local mock Supabase/Redis/Python; not against live production)* |
| **Web TypeScript Typecheck** | `npm run typecheck` | `tsc --noEmit` across `src/`, `tests/`, `playwright.config.ts`, `scripts/` | **`0 errors`** |
| **ESLint Check** | `npm run lint` | `eslint` across web & test workspace | **`0 errors`, `489` pre-existing warnings** |
| **Mobile TypeScript & AFCE** | `Push-Location mobile; npx tsc --noEmit; node scripts/verifyAfceEngine.js` | Mobile RN/Expo TS types & 4 standalone AFCE math verifications | **`0 TS errors`, `4/4` AFCE checks passed** |
| **Production Build Gate** | `npm run build` | `next build` (`Next.js 16.5.1 Turbopack`, `withSentryConfig`) | **Compiled in `11.4s`, TypeScript `6.9s`, `74/74` static pages generated (`1094ms`)** |

---

## 2. E2E Fixes Implemented During Validation

1. **Created Missing Playwright Config & Suite** (`playwright.config.ts`, `tests/e2e/core-journeys.spec.ts`):
   - Previously `package.json:14` defined `"test:e2e": "playwright test"` without any config or spec files.
2. **Fixed Upstash Redis `EVAL` Mock Key Extraction** (`tests/e2e/mock-backend.cjs:1026-1031`):
   - Upstash `redis.eval(script, [key], [windowSeconds])` passes `["EVAL", script, numKeys, ...keys, ...args]`; the mock previously read `cmdArgs[2]` (`"1"`) as the rate-limit key, collapsing all endpoints into a single bucket and triggering false `429` rejections during rapid 12-tab browser navigation.
3. **Allowed Localhost Loopback `connect-src` in Dev/E2E CSP** (`src/proxy.ts:47-57`):
   - Strictly gated behind `isDev || process.env.E2E_TEST_MODE === "1"` so headless Chromium tests can talk to `http://127.0.0.1:4199` while production CSP remains unchanged.
4. **Added Comprehensive Multi-Tenant PGlite RLS Suite** (`tests/multiTenantRlsComprehensive.test.ts`):
   - Verified `User B` is blocked from reading, inserting, updating, or deleting `User A` rows across `accounts`, `expenses`, `income`, `budgets`, `stock_holdings`, `mutual_fund_holdings`, `fno_positions`, `family_members`, and `canonical_transactions`.

---

## 3. Remaining Test Coverage Gaps

- **Gap E2E-01 (P1)**: Playwright E2E is now gated in `.github/workflows/ci.yml` (`playwright-e2e` job -> Chromium + `npm run test:e2e`) backed by deterministic mocks (`mock-backend.cjs` + `outbound-fetch-mock.cjs`); live execution against a hosted staging Supabase/OAuth environment remains `unverified` pending dedicated staging project credentials (`scripts/verifyStagingIsolation.ts` added).
- **Gap E2E-02 (P2)**: File upload API + approval-gated Tax Rules UI E2E flows are now covered (`core-journeys.spec.ts` test #4); full drag-and-drop UI upload interaction in `SettingsSection` / `AccountsSection` and React Native component tests (beyond `afceCore` & `tsc`) remain optional UI test expansions.
- **Gap E2E-03 (P3)**: Next.js dev server emitted transient socket `ECONNRESET` warnings in stdout when rapidly navigating across 12 `page.goto("/?tab=...")` reloads mid-stream (did not affect HTTP status or assertions, though real SPA tab clicks are cleaner for in-app navigation coverage).
