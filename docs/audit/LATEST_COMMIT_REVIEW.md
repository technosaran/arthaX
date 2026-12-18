# ArthaX — Production & Repository Verification Review

**Audit Date:** 2026-12-18  
**Verified Commits:** `83fd054a` -> `1c20c49` -> `c61bb70` -> `e091d2f` -> `6030bd7` -> `f26eefa` -> current remediation release (`main`)  
**Production URL:** [arthax.vercel.app](https://arthax.vercel.app) (`GET /api/health` and `GET /api/py/health` verified `200 OK`; `Production Smoke Check` run `50228143109` / `50275735836` **PASSED**)  
**Database Migration Count:** `72` local migrations (`20261111000000`–`20261218000005`); all `72` applied on Staging (`vpqsjvnfiilxxqpnfbqb`), `70` currently applied on Production (`fvpfzbuoizzjwgekuhot`, including `20261218000003` via run `50276722170`, with `20261218000004` & `20261218000005` queued for CI deploy).  
**Verdict:** **`PRODUCTION & STAGING HARDENED; ADVISORY-LOCKED REVISIONS, DURABLE REDIS TELEMETRY, 17/17 NEGATIVE + 16/16 POSITIVE STAGING RPC MATRIX, FNO_TRADES ADD CONSTRAINT FIX & END-TO-END FINANCIAL/PARSER CORPUS VERIFIED`**

---

## Live Verification Snapshot (2026-12-18)

1. **Staging (`vpqsjvnfiilxxqpnfbqb`):**
   - Before remediation: 19 permissive `{public}` policies, 2 `anon`-executable balance RPCs (`increment_account_balance`, `decrement_account_balance`), 4 atomic RPCs missing `pg_temp`, `handle_new_user` callable by `authenticated`, 108 `auth_rls_initplan` warnings, 27 `multiple_permissive_policies` warnings, and 1 duplicate index (`idx_automation_jobs_created`).
   - After applying `20261218000001_reconcile_staging_prod_security_and_rls.sql`: `0` permissive/anon policies, `0` mutable `search_path` functions, `0` `anon`-executable functions, `0` `auth_rls_initplan` warnings, `0` duplicate policies/indexes, and `verifyStagingIsolation.ts` **PASSED** across 10 tables + `anon` + cross-user RPC probes.
2. **Production (`fvpfzbuoizzjwgekuhot`):**
   - Pre-remediation live catalog query found 8 residual `"Allow anon dev ... bullion ..."` `{anon}` policies on `bullion_holdings` and `bullion_transactions` plus `4` `auth_rls_initplan` warnings on `fno_executions`.
   - `Deploy Supabase Migrations` run `50227831205` applied `20261218000001_reconcile_staging_prod_security_and_rls.sql` cleanly to Production. Post-deploy live catalog verification confirmed `version = 20261218000001` recorded, `0` permissive `{public}`/`{anon}`/`true` policies remaining, and `supabase db advisors` reduced `22 -> 18` (`0` `auth_rls_initplan` warnings).
3. **CI/CD, Smoke Checks & Backups:**
   - `CI / Production Quality Gate` run `50227831147` (`1c20c49`): all `8/8` jobs **PASSED**.
   - `Production Smoke Check` run `50228143109`: fixed lowercase `'production'` match in `.github/workflows/production_smoke_check.yml`; live `smoke-check` executed and **PASSED** (`25s`).
   - `Nightly Supabase Database Backup` run `50229108602` (`c61bb70`): fixed missing `extensions`/`graphql`/`vault` schemas, skipped managed platform schema `COPY`/`setval` streams in ephemeral restore drills, and fixed `canonical_transactions` smoke seed columns; both `Encrypted Supabase DB Dump & Restore Verification` (`154914638315`: `RESTORE_VERIFY_OK tables=42 policies=139 secdef_functions=37 total_rows=4866`, 42/42 table parity) and `Backup Crypto & Ephemeral Restore Smoke Drill` (`154914638563`) **PASSED**.
4. **Follow-Up Financial, Parser, Key-Lineage, Index & Concurrency Hardening (2026-12-18):**
   - **F&O Statutory Charges & Contract Overrides:** Implemented `PRE_OCT_2024`, `FINANCE_ACT_2_2024`, and `FINANCE_ACT_2026` (`0.05%` FUT sell / `0.15%` OPT sell & exercise effective `2026-04-01`) + `BROKER_CONTRACT_NOTE` override priority across `fno_engine.py`, `src/utils/fnoCalculations.ts`, `embeddedEngine.ts`, and `src/app/api/v1/fno/positions/route.ts`.
   - **Encryption-Key Lineage:** Read-only live scan (`scripts/verifyEncryptionKeyLineage.ts`) verified `12/12` Production encrypted credential fields on `enc_v1_primary` (`totalNeedsRotation=0`, `totalUnreadable=0`, `legacyKeySafeToRetire=true`).
   - **Staging FK Index Parity:** Applied `20261218000002_reconcile_staging_fk_indexes.sql` to Staging (`PROD_ONLY: []`, `0` performance advisors).
   - **Tax 87A, Independent Portfolio Math & Statement Parsers:** Enforced `special_rate_income` in Sec 87A Total Income threshold across Python/TS; added header-weighted bank identification (`generic_pdf_adapter.py`) & footer guards (`sbi_adapter.py`), fixing real Kotak NEFT-IFSC hijack and SBI multi-page truncation defects; expanded hand-verified Dietz, TWR, FIFO Bonus+Split, and CAMS CAS Switch tests.
   - **Concurrency Benchmark (`scripts/runConcurrencyBenchmark.ts`):** `10 / 100 / 1,000` local TS (`13,439 ops/s`), PGlite atomic RPC (`1,629.5 ops/s`, `balance+expense=1000000.00`), and Python FastAPI ASGI (`229.5 req/s`) waves passed `100%`, plus bounded `10` & `50` live Production health GET probes (`200 OK`).
5. **Deep Architectural Correctness & Immutable Ledger Remediation (2026-12-18):**
   - **Independent Calculation Contract Versioning (`base_calculator.py` & domain modules, `calculations/[...path]/route.ts`):** Decoupled per-domain `FORMULA_VERSION` constants (`FNO_QUANT-FA2026-2.1.0`, `IN_TAX-FA2025-2.1.0`, `PORTFOLIO_FIFO_XIRR-2.1.0`, `NETWORTH_FX-2.0.0`, `INVESTMENT_FIFO-2.0.0`) from `ENGINE_VERSION` and kept `valuation_date` strictly separate from `market_data_timestamp` (`None`/`null` when only `valuation_date` is supplied).
   - **Compiler-AST & Full Python-AST Cycle Detection (`architectureBoundaries.test.ts`, `test_architecture_boundaries.py`):** Replaced TS regex dependency matching with `ts.createSourceFile` (static `import`, `export ... from`, dynamic `import()`, `require()`) and expanded Python AST scanning to `ast.Import` + `ast.ImportFrom` + package re-exports (`0` cycles, `0` upward layer violations).
   - **Immutable Transaction Revisions & Canonical Source Guard (`20261218000003_immutable_transaction_revisions.sql`):** Applied to Staging (`70/70` migrations, `0` new advisors): append-only `transaction_revisions` + triggers on `expenses`/`income`, `BEFORE UPDATE OR DELETE` block trigger, and `canonical_transactions` source-field immutability guard (`PGlite` 70-migration replay passes).
   - **Mobile Tax Consolidation (`mobile/src/`):** Routed online mobile tax calculation through `/api/v1/analytics/tax` (`fetchAuthoritativeTaxAnalysis`) and updated offline fallback to `IN-ITA-2025-v3` (`offlineSubsetOnly: true`).
   - **Privacy-Safe Operational Telemetry (`src/utils/telemetry.ts`, `outboxWorker.ts`, `marketValuation.ts`, `statements/upload/route.ts`, `calculations/[...path]/route.ts`, `health/route.ts`):** Tracks worker queue depth/latency + `correlationId`, parser success rates, calculation fallbacks/503s, and market-data freshness/provider latency; strictly gated behind `X-Admin-Key` on `/api/health`.
   - **Live 17/17 RPC Authorization & Multi-Tenant Staging Load (`verifyAll17SecurityDefinerRpcs.ts`, `runStagingLoadTest.ts`):** Verified `17/17` RPCs reject `anon`, cross-user spoof, and `default_user` on live Staging, plus `10/25/50` concurrent two-tenant Staging waves (`340` ops, `74.06 ops/s` at 50 concurrency, `0` errors, `0` cross-tenant leaks).
   - **Advisory-Locked Transaction Revisions & `fno_trades` `'ADD'` Constraint Fix (`20261218000004` & `20261218000005`):** Added `pg_advisory_xact_lock` serialization in `fn_record_ledger_transaction_revision()` (proven via 6-way concurrent update race on the same Staging `expense_id`: `0` errors, contiguous revisions `1..8`) and aligned `fno_trades_action_check` with `'ADD'`.
   - **Durable Cross-Instance Telemetry (`src/lib/backend/durableTelemetry.ts`):** Added Upstash Redis hash `arthax:ops_telemetry:v1` aggregation alongside per-isolate metrics behind admin-only `/api/health`.
   - **Hardened 17-RPC Authorization & Positive Matrix (`scripts/verifyAll17SecurityDefinerRpcs.ts`):** Seeded real User A & User B fixtures on live Staging; verified `17/17` strict `42501`/`22023` negative rejections + unchanged User B balances, and `16/16` positive operational RPCs (`fn_wipe_user_data` excluded cleanly); inspected live Production `pg_proc` (`17/17` `SET search_path = public, pg_temp`, `anon_exec = false`, `checks_auth_uid = true`).
   - **End-to-End Closed-Form Financial & Parser Audit (`base_adapter.py`, `test_end_to_end_financial_audit_corpus.py`):** Fixed visual PDF dual-numeric `0.00` placeholder amount extraction (`amt_candidates[2]`) and verified closed-form FIFO+Bonus, Net Worth overdrafts, BSM Put-Call parity, Finance Act 2026 STT vs contract-note override, Sec 87A crossover, and multi-page HDFC PDF reconciliation (`36/36` tests).
6. **Full Post-Edit Gate Results:**
   - `npm run lint`: `0` errors, `0` warnings
   - `npm run typecheck`: `0` errors
   - `npm run build`: `0` errors (`74/74` pages)
   - `npm test`: `135` files, `999` tests passed
   - `npm run test:py`: `427` passed (`3` third-party deprecation warnings)
   - `npm run test:e2e`: `4` passed (`3.0m`)
   - Mobile `tsc --noEmit` & `verifyAfceEngine.js`: `0` errors, `4/4` checks passed
   - `npm audit --omit=dev`: `0` vulnerabilities

For detailed issue tracking, see [MASTER_AUDIT_REPORT.md](./MASTER_AUDIT_REPORT.md), [CONFIRMED_ISSUES.md](./CONFIRMED_ISSUES.md), and [REMEDIATION_LOG.md](./REMEDIATION_LOG.md).
