# ArthaX — Production & Repository Verification Review

**Audit Date:** 2026-12-18  
**Verified Commits:** `83fd054a` -> `1c20c49` -> `c61bb70` -> `e091d2f` -> current working remediation release (`main`)  
**Production URL:** [arthax.vercel.app](https://arthax.vercel.app) (`GET /api/health` and `GET /api/py/health` verified `200 OK`; `Production Smoke Check` run `50228143109` **PASSED**)  
**Database Migration Count:** `69` local migrations (`20261111000000`–`20261218000002`); all `69` applied on Staging (`vpqsjvnfiilxxqpnfbqb`), `68` applied on Production (`fvpfzbuoizzjwgekuhot`) with `20261218000002` idempotent FK index parity queued for CI deploy.  
**Verdict:** **`PRODUCTION & STAGING SECURITY RECONCILED; F&O DATE-EFFECTIVE STT, KEY-LINEAGE AUDIT, SEC 87A PARITY, GOLDEN PARSER HARDENING & 10/100/1000 BENCHMARKS VERIFIED`**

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
5. **Full Post-Edit Gate Results:**
   - `npm run lint`: `0` errors, `0` warnings
   - `npm run typecheck`: `0` errors
   - `npm run build`: `0` errors (`74/74` pages)
   - `npm test`: `134` files, `993` tests passed
   - `npm run test:py`: `419` passed
   - `npm run test:e2e`: `4` passed (`1.9m`)
   - Mobile `tsc --noEmit` & `verifyAfceEngine.js`: `0` errors, `4/4` checks passed
   - `npm audit --omit=dev`: `0` vulnerabilities

For detailed issue tracking, see [MASTER_AUDIT_REPORT.md](./MASTER_AUDIT_REPORT.md), [CONFIRMED_ISSUES.md](./CONFIRMED_ISSUES.md), and [REMEDIATION_LOG.md](./REMEDIATION_LOG.md).
