# ArthaX — Complete Dead-Code & Duplication Inventory

**Phase:** 2 (Dead-Code Investigation)  
**Branch Status:** Executed on `chore/repository-cleanup`, merged to `main` (`b982ba9`)  
**Verification Method:** Full TypeScript Compiler AST export/reference scan (`1,226` exports across `src/`), `tsc --noEmit --noUnusedLocals --noUnusedParameters`, Python AST import/symbol scan (`113` `.py` files), `pyflakes`, mobile import graph scan (`37` files), `scripts/` + `public/` + `.github/workflows/` reference tracing, and `tests/` `fs.readFileSync` invariant checks.

---

## Classification Legend

- **A:** Confirmed unused — safe to remove after regression verification.
- **B:** Duplicated — consolidate into a single authoritative implementation.
- **C:** Used indirectly (Next.js App Router conventions, cron, webhooks, MCP, scripts, dynamic imports, tests) — **Retain**.
- **D:** Development / test-only — **Retain** (unless specifically testing removed dead stubs).
- **E:** Historical or migration-related (`supabase/migrations/`, `supabase_schema.sql`, `docs/audit/archive/`) — **Retain**.
- **F:** Uncertain — **Do not delete**.

---

## 1. Category A — Confirmed Unused Candidates

| Path / Symbol | Kind | Evidence & References Checked | Reason | Action |
|---|---|---|---|---|
| `src/utils/cronExecution.ts` (`RECOMMENDED_MONTHLY_EXECUTION_BUDGET`) | Unused exported constant | AST scan + repo-wide search across `src/`, `tests/`, `scripts/`, `mobile/` = `0` external refs, `1` definition hit | Unused constant left behind alongside `VERCEL_HOBBY_MONTHLY_EXECUTION_LIMIT` | Remove constant |
| Unused `React` default imports in 10 TSX files (`src/app/privacy/page.tsx`, `src/app/terms/page.tsx`, `src/components/charts/InteractiveLineChart.tsx`, `CryptoSection.tsx`, `DashboardSection.tsx`, `EmailAlertsCard.tsx`, `Logo.tsx`, `PublicChrome.tsx`, `PublicLandingView.tsx`, `pwa/PwaInstallPrompt.tsx`) | Unused imports | `tsc --noEmit --noUnusedLocals` (`TS6133`) with `"jsx": "react-jsx"` | Unnecessary default `React` import in React 19 automatic JSX transform | Remove unused `React` imports |
| `src/utils/binance.ts` (`getDemoMarketTickers`, `getDemoDepth`, `getDemoKlines`, `getDemoRecentTrades`, `getDemoSpotAccount`) | Dead empty stub generators | Repo-wide search: `0` callers in `src/`, `mobile/`, `scripts/`. Only referenced by `tests/binanceMarket.test.ts:78-95` asserting they return empty `{}` / `[]` | Remnant of old demo/mock mode after fake-data removal ("EMPTY FALLBACK GENERATORS") | Remove stubs + obsolete stub-only test block (keep real `parseMarketDepth` & `calculateCryptoSwap` tests) |
| `api/index.py:38` (`import numpy as np`) | Unused import | `pyflakes` + repo search: `np` never referenced in `api/index.py`; only `NUMPY_AVAILABLE` boolean is reported in `/api/py/health` | Imports heavy `numpy` eagerly just to check availability | Replace with `importlib.util.find_spec("numpy") is not None` |
| `calculation_engine/intelligence/ml_classifier.py:25` (`import numpy as np  # noqa: F401`) | Unused import | `pyflakes` + file search: `np` never referenced anywhere in `ml_classifier.py`; only `_NUMPY_AVAILABLE` is set | Unused eager `numpy` import | Replace with `importlib.util.find_spec("numpy") is not None` |
| Unused Python imports (`calculation_routes.py:726` `Decimal`; `gemini_pdf_fallback.py:15` `date`; `generic_csv_adapter.py:7,13` `base64`, `Tuple`; `income_engine.py:7` `date`; `investment_engine.py:15` `safe_divide`) | Unused imports | `pyflakes` across `api/`, `python_service/`, `calculation_engine/` | Dead imports | Remove unused imports |
| Unused Python local assignments (`calculation_routes.py:860` `user_id = ...`; `tax_engine.py:2284` `new_cfg`; `sbi_adapter.py:234` `as e`; `axis/hdfc/icici/kotak_adapter.py` `reported_opening`, `closing_balance`, `header_line`) | Dead local variables | `pyflakes` across `calculation_engine/` | Assigned values never read (preserve side-effecting function calls like `resolve_user_id(...)`) | Clean up dead local bindings while preserving all validation/parsing side effects |
| `package.json` `devDependencies.vite` | Peer devDependency (originally investigated as candidate, retained) | `npm ls vite` shows `vitest@5.1.2` declares `vite` as a runtime peer dependency; removing `vite` failed `vitest` startup with `ERR_MODULE_NOT_FOUND: Cannot find package 'vite'` | No direct repo import, but required by Vitest runner | **Retained (`Category C/D`)** — `0` packages removed (matches [DEPENDENCY_CLEANUP_REPORT.md](./DEPENDENCY_CLEANUP_REPORT.md)) |
| Unnecessary `export` modifiers on internal-only TS symbols (51 value symbols across `GoalsSection.tsx`, `goalEngine.ts`, `riskAllocationEngine.ts`, `chartColors.ts`, `cronExecution.ts`, `gmail.ts`, `mfMetadataVerifier.ts`, `statementEnricher.ts`, `transactionSemantics.ts`, `zerodha.ts`, etc.) | Over-exported internals | TS AST scan: `0` external refs in `src/`, `tests/`, `scripts/`, `mobile/`; `>=2` internal refs | Tightens module surface without deleting logic | Unexport confirmed internal-only helpers where safe (retain framework/CLI exports) |

*Note on latent bug discovered during dead-code `pyflakes` scan:*  
`calculation_engine/modules/portfolio_engine.py` lines `461, 494, 508, 539, 545` catch `(InvalidFinancialDataError, OutOfRangeFinancialValueError, ArithmeticError)` without importing `InvalidFinancialDataError` or `OutOfRangeFinancialValueError`. We will import both from `..core.exceptions` so those error handlers never raise `NameError`.

---

## 2. Category B — Duplicated Implementations (Consolidation Targets)

| Target | Duplicate Locations | Authoritative Target | Action |
|---|---|---|---|
| Surcharge + Marginal Relief formula | `src/lib/engine/embeddedEngine.ts:415-461` (`computeSurchargeWithMarginalRelief`) vs `src/utils/taxRules.ts:507` (`calculateSurchargeWithMarginalRelief`) | `src/utils/taxRules.ts` (`calculateSurchargeWithMarginalRelief`) | Replace local duplicate in `embeddedEngine.ts` with `calculateSurchargeWithMarginalRelief` |
| Supabase missing-column / missing-relation error checks (`42703`, `PGRST204`, `42P01`, `PGRST205`) | `src/lib/backend/accountCreditMeta.ts`, `src/app/api/v1/analytics/tax/rules/route.ts`, `src/app/api/v1/fno/positions/route.ts`, `src/app/api/v1/workspace/export/route.ts`, `src/app/api/v1/workspace/wipe/route.ts`, `src/lib/backend/familyAutoCreate.ts`, `src/components/FamilySection.tsx` | Shared helper (`src/utils/supabaseErrors.ts` or `src/lib/backend/supabaseErrors.ts` + `FamilySection` reuse) | Extract `isMissingColumnError`, `isMissingRelationError`, `isMissingRelationOrColumnError` into one shared helper |
| Python statement-parse HTTP transport + 502/503/504 retry + `ensurePythonServiceOnline` wake fallback | `src/app/api/v1/statements/upload/route.ts` (`178-225`) and `src/app/api/v1/investments/statements/upload/route.ts` (`105-150`) | `src/utils/pythonService.ts` (`callPythonStatementEndpoint`) | Consolidate shared header construction, gateway retry, and wake recovery into `src/utils/pythonService.ts` |
| Oversized UI export/download handlers inside `SettingsSection.tsx` | `src/components/SettingsSection.tsx` lines `2026-2560` (JSON, 6 CSV exports, 6 PDF exports) | Cohesive helper module (`src/utils/workspaceExportClient.ts`) | Extract client workspace export orchestration out of `SettingsSection.tsx` |
| Oversized `fnoCalculations.ts` (`2,699` lines) | Single monolithic file mixing Zerodha charges/STT, BSM Greeks/IV, strategy payoff/stress, ICAI 44AB, and execution FIFO | Cohesive sub-modules under `src/utils/fno/` with `src/utils/fnoCalculations.ts` preserving all exports | Split by cohesive domain without changing exports or math |

---

## 3. Category C — Used Indirectly (Retained)

- **Next.js App Router & Observability Entrypoints:** `src/app/manifest.ts`, `robots.ts`, `sitemap.ts`, `twitter-image.tsx`, `opengraph-image.tsx`, `global-error.tsx`, `not-found.tsx`, `instrumentation.ts`, `instrumentation-client.ts` (`onRouterTransitionStart`), `sentry.edge.config.ts`, `sentry.server.config.ts`, `src/proxy.ts`.
- **Python Entrypoints:** `api/index.py` (Vercel Serverless + Render Docker CMD) and `python_service/main.py` (local `dev:py` / `dev:all` runner).
- **MCP Server (`src/mcp/*`):** 14 files wired via `npm run mcp`, `npm run mcp:http`, and `/api/v1/mcp`.
- **Operations & Security Scripts (`scripts/*`):** `backupCrypto.mjs`, `backupVerify.sql`, `verifyBackupRestore.sh`, `verifyStagingIsolation.ts`, `zerodhaAutoSync.ts`, `qaFullFlowCheck.ts`, `runPython.mjs`, `verifyEncryptionKeyLineage.ts`, `verifyAll17SecurityDefinerRpcs.ts`, `runConcurrencyBenchmark.ts`, `runStagingLoadTest.ts`.
- **Public Assets (`public/*`):** All 9 files verified referenced by `manifest.ts`, `layout.tsx`, `sw.js`, `offline.html`, or Google verification.
- **Mobile App (`mobile/src/*`):** All 37 `.ts`/`.tsx` files verified referenced; independent `mobile/package.json` and `mobile/package-lock.json` preserved.
- **All 68 Next.js API routes & 20 Python routes:** Retained (cron routes in `vercel.json`, webhook routes `/api/webhooks/telegram*` & `/api/webhooks/whatsapp`, `/api/shortcuts/expense`, and Python `/api/py/*` endpoints verified via callers, tests, or scheduled jobs).

---

## 4. Category D, E, F — Retained

- **Category D (Test-only / Parity):** `tests/*`, `calculation_engine/testing/*`, `reset*ForTests()` helpers, and TS parity functions in `src/utils/taxRules.ts` (`calculateAdvanceTaxSchedule`, `analyzeTaxGainHarvesting`, `solveRegimeBreakevenDeductions`) and `src/lib/engine/*` (verified against Python via parity test suites).
- **Category E (Historical / Migrations / Audit):** All 72 `supabase/migrations/*.sql` files, `supabase_schema.sql` (read by `tests/cryptoSchema.test.ts` and `tests/securityAuditSuite.test.ts`), and `docs/audit/archive/*`.
- **Category F (Uncertain — Do Not Delete):** `calculateCryptoSwap` in `src/utils/binance.ts` (tested in `tests/binanceMarket.test.ts`; retain rather than deleting without product confirmation).
