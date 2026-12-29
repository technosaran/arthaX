# ArthaX — Performance & Scalability Report

**Updated:** 2026-12-29  
**Measurement Environment:** Node.js `v24.16.0`, Python `3.12.10` (`numpy 2.5.5`, `pyarrow 24.0.0`), PGlite WASM (`@electric-sql/pglite`), Next.js `16.5.3` Turbopack, Vitest `v5.1.2`.

---

## 1. Baseline vs. Post-Implementation Verification Timings

| Gate | Baseline (Phase 1) | Post-Implementation (Phase 9–10) | Notes |
| --- | ---: | ---: | --- |
| `npm run typecheck` | `6.12s` (`0` errors) | `5.00s` (`0` errors) | Includes new security, ledger, intelligence, and hook modules |
| `npm run lint` | `31.69s` (`0` errors) | `67.03s` (`0` errors, `0` warnings) | Clean across all source and test files |
| `npm test` (Vitest) | `71.17s` (`161` files / `1,166` tests) | `111.71s` (`165` files / `1,191` tests) | Added 81-migration PGlite replay + Phase 2 security/engine/FE suites |
| `npm run test:py` (Pytest) | `24.14s` (`497` passed) | `54.07s` (`501` passed) | Includes `test_phase2_engines.py` |
| `npm run build` (`next build`) | `68.12s` (`97` entries) | `58.05s` (`101` entries) | Turbopack production build `14.8%` faster despite 4 new routes |
| `npm run test:e2e` (Playwright) | Not run in Phase 1 | `138.27s` (`5/5` passed) | `core-journeys.spec.ts` (4) + `security-headers.spec.ts` (1) |
| `mobile/` Typecheck + Tests + AFCE | `5.35s` tsc + `0.06s` AFCE | `8.90s` tsc + `1.34s` mobile test + `0.93s` AFCE | Added automated 4-group mobile test suite |

---

## 2. Python AFCE & CSV Ingestion Benchmarks (`scripts/benchmarkCalculations.py`)

Measured with `time.perf_counter()` and `tracemalloc`:

| Workload | Scale | Elapsed (ms) | Peak Traced Memory (KB) | Notes |
| --- | --- | ---: | ---: | --- |
| `NetWorthEngine` | `1,000` holdings | `18.65` | `14.1` | Exact `Decimal` aggregation |
| `NetWorthEngine` | `10,000` holdings | `154.28` | `10.8` | Linear O(N) scaling |
| `PortfolioEngine` | `1,000` txs | `348.45` | `1,587.0` | FIFO lot matching + XIRR + concentration |
| `PortfolioEngine` | `10,000` txs | `1,792.07` | `9,581.5` | Bounded `< 10 MB` RAM at 10k rows |
| `TaxEngine` FIFO | `1,000` trades | `135.34` | `738.5` | Date-aware Sec 111A/112A/50AA lots |
| `TaxEngine` FIFO | `10,000` trades | `1,012.14` | `7,479.2` | Bounded `< 8 MB` RAM |
| `RiskAllocationEngine` | `1,000` holdings | `42.63` | `676.4` | HHI, sleeves, Sharpe/Sortino/VaR |
| `RiskAllocationEngine` | `10,000` holdings | `375.91` | `6,877.7` | Sub-400ms at 10k positions |
| `CSV_DictReader_Parse` | `1,000` rows | `6.62` | `753.2` | Pure stdlib streaming parser |
| `CSV_DictReader_Parse` | `10,000` rows | `61.18` | `7,505.1` | Sub-65ms for 10k rows |
| `GoalPlanningEngine` Monte Carlo | `2,000` GBM paths | `48.15` | `9,057.0` | Vectorized via `numpy 2.5.5` |

*Conclusion:* Python calculation and CSV parsing latency is well within interactive and serverless budgets without Polars/DuckDB/Rust dependencies.

---

## 3. Concurrency & Throughput Benchmarks (`scripts/runConcurrencyBenchmark.ts --skip-live`)

| Target | Concurrency Tier | Succeeded / Failed | Wall (ms) | Throughput (ops/s) | p50 (ms) | p95 (ms) | Notes |
| --- | ---: | --- | ---: | ---: | ---: | ---: | --- |
| `ts_embedded_engines` | `10` | `10 / 0` | `12.90` | `775.1` | `0.57` | `6.95` | NetWorth + Portfolio + Tax + F&O |
| `ts_embedded_engines` | `100` | `100 / 0` | `25.76` | `3,882.5` | `0.22` | `0.53` | Zero invariant drift |
| `ts_embedded_engines` | `1,000` | `1,000 / 0` | `124.89` | `8,007.4` | `0.09` | `0.24` | Sub-millisecond p95 |
| `postgres_pglite_atomic_rpc` | `10` | `10 / 0` | `22.65` | `441.4` | `17.48` | `20.21` | `outboxRows=5`, balance conserved |
| `postgres_pglite_atomic_rpc` | `100` | `100 / 0` | `97.82` | `1,022.2` | `75.88` | `95.00` | `outboxRows=50`, balance conserved |
| `postgres_pglite_atomic_rpc` | `1,000` | `1,000 / 0` | `756.27` | `1,322.3` | `549.19` | `738.08` | `outboxRows=500`, balance conserved |
| `python_fastapi_asgi` | `10` | `10 / 0` | `280.07` | `35.7` | `233.39` | `279.78` | `10x 200 OK` |
| `python_fastapi_asgi` | `100` | `50 / 50` | `524.48` | `190.7` | `443.72` | `485.28` | `50x 200 OK`, `50x 503` (load-shedding) |
| `python_fastapi_asgi` | `1,000` | `278 / 722` | `3,317.71` | `301.4` | `2,208.15` | `3,147.94` | `278x 200`, `650x 503`, `72x 429` |

*Note on Python ASGI 100/1,000 tiers:* `calculation_engine/api/concurrency.py` intentionally sheds excess concurrent compute bursts (`max_concurrent_requests=16`, `queue_wait_seconds=0.25s`) with HTTP `503 ENGINE_OVERLOADED` to prevent OOM; Next.js gracefully routes fallback-capable calculations to `ts_embedded_engines` (`8,007.4 ops/s`).

---

## 4. Frontend & Database Performance Optimizations Implemented

1. **Code Splitting & Bundle Hygiene:** `WealthIntelligencePanel.tsx` (`1,159` lines) converted to `next/dynamic` inside `DashboardSection.tsx`, joining the 17 dynamically loaded section bundles in `HomeClient.tsx` and dynamic `jspdf`/`jspdf-autotable` imports in `src/utils/pdfExport.ts`.
2. **Request Deduplication:** Shared TanStack Query keys (`analyticsQueryKey`, `runwayQueryKey`, `useAnalyticsQuery`) in `src/hooks/usePortfolioQueries.ts` eliminate duplicate `/api/v1/analytics` and `/api/v1/calculations/forecast/runway` requests on Dashboard mount.
3. **Pagination Replacing Eager 5,000-Row Fetch:** `ExpensesSection.tsx`, `IncomeSection.tsx`, and `LedgerSection.tsx` migrated from `fetchAllTransactionsByType()`/`fetchAllTransfers()` to cursor-paginated `fetchTransactionsPage()`/`fetchTransfersPage()` (`limit: 100` + Load more).
4. **Rerender Isolation (`React.memo`):** Wrapped heavy row items (`ExpenseRowItem`, `IncomeRowItem`, `LedgerMobileRow`, `LedgerDesktopRow`) and chart components (`InteractiveLineChart`, `InteractiveDonutChart`) with `React.memo`.
5. **Leading-Column FK Indexes:** Added `idx_ledger_accounts_linked_fk`, `idx_ledger_journals_reverses_fk`, and `idx_ledger_postings_account_fk` in `20261229000002` alongside existing RLS `(select auth.uid())` initplan optimizations.
