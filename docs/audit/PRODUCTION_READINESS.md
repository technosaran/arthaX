# ArthaX — Production Readiness Report

**Audit Date:** 2026-12-18  
**Verified Commits:** `1c20c49` -> `c61bb70` -> `e091d2f` -> `6030bd7` -> `f26eefa` -> current remediation release (`main`)  
**Production URL:** `https://arthax.vercel.app`

---

## 1. Readiness Verdict: Production Verified (Security, CI, Migrations, Backup Restore & Smoke Checks Passing)

### Verified Passing Gates
- **ESLint (`npm run lint`):** `0` errors, `0` warnings.
- **TypeScript (`npm run typecheck`):** `0` errors.
- **Next.js Production Build (`npm run build`):** `0` errors (`74/74` static pages generated).
- **Vitest (`npm test`):** `135` files passed, `999` tests passed, `0` failed (includes `architectureBoundaries.test.ts` Compiler-AST cycle gate, `developerObservability.test.ts` in-process + Redis durable telemetry & redaction checks, `mobileAfceCore.test.ts` / `mobileWebApiClient.test.ts` tax routing parity, `migrationReplay202612.test.ts` 72-migration PGlite replay with `20261218000003`–`20261218000005`, F&O date-effective & contract-note override tests, Sec 87A special-rate parity, encryption-key rotation regression, and backup verification).
- **Pytest (`npm run test:py`):** `427` passed, `0` failed (includes `test_end_to_end_financial_audit_corpus.py` closed-form FIFO/NetWorth/BSM/STT/Sec87A/HDFC PDF regressions, `test_architecture_boundaries.py` AST import+re-export cycle gate, independent `FORMULA_VERSION` & `market_data_timestamp` separation, `CalculationStatus` + Hypothesis invariants, 6 bank adapters + CAMS CAS Switch reconciliation).
- **Playwright E2E (`npm run test:e2e`):** `4` passed, `0` failed (`3.0m`) in Chromium against `tests/e2e/mock-backend.cjs`.
- **Controlled Concurrency & Hosted Staging Load (`runConcurrencyBenchmark.ts`, `runStagingLoadTest.ts`):** Local `10 / 100 / 1,000` waves passed `100%` across TS embedded engines (`13,439 ops/s` at 1,000), PGlite atomic RPCs (`1,629.5 ops/s` at 1,000), and FastAPI ASGI (`229.5 req/s` at 1,000); bounded live health bursts (`10` & `50` GETs) returned `200 OK`; live authenticated two-tenant Staging load (`10 / 25 / 50` concurrent workers, `340` ops) passed at `74.06 ops/s` peak with `0` errors and `0` cross-tenant leaks.
- **Encryption-Key Lineage (`scripts/verifyEncryptionKeyLineage.ts`):** Read-only scan of live Production confirmed `12/12` non-null secret fields on `enc_v1_primary` (`totalNeedsRotation=0`, `totalUnreadable=0`, `legacyKeySafeToRetire=true`).
- **Mobile (`mobile/`):** `npx tsc --noEmit` (`0` errors) and `node scripts/verifyAfceEngine.js` (`4/4` checks passed).
- **Supply Chain (`npm audit --omit=dev`):** `0` vulnerabilities.
- **GitHub Actions CI / CD (`1c20c49` / `c61bb70`):**
  - `CI / Production Quality Gate` run `50227831147` (`1c20c49`): **8/8 jobs PASSED**.
  - `Deploy Supabase Migrations` run `50227831205` (`1c20c49`): **PASSED** (PGlite check + Production `supabase db push` applied `20261218000001`).
  - `Production Smoke Check` run `50228143109` (`1c20c49`): **PASSED** (`25s`).
  - `Nightly Supabase Database Backup` run `50229108602` (`c61bb70`): **PASSED** (`Encrypted Supabase DB Dump & Restore Verification` `154914638315` -> `RESTORE_VERIFY_OK tables=42 policies=139 secdef_functions=37 total_rows=4866`, 42/42 table parity; `Backup Crypto & Ephemeral Restore Smoke Drill` `154914638563`).
- **Live Production Health & DB Verification (2026-12-18):**
  - `GET https://arthax.vercel.app/api/health` -> `200 OK` (`{"success":true,"status":"ok","version":"2.0.0"}`)
  - `GET https://arthax.vercel.app/api/py/health` -> `200 OK` (`{"status":"healthy","ready":true,"engine_provenance":"python_fastapi_afce","numpy_accelerated":true,"auth_enabled":true}`)
  - Production Supabase (`fvpfzbuoizzjwgekuhot`): `20261218000001` recorded in `schema_migrations`, `0` `{public}`/`{anon}`/`true` permissive policies (`bullion_*` anon policies dropped), `0` `auth_rls_initplan` warnings (`fno_executions` fixed; `18` total advisors matching Staging).
- **Live Staging Verification (2026-12-18):**
  - Applied `supabase/migrations/20261218000001`–`20261218000005` to `arthaX-staging` (`vpqsjvnfiilxxqpnfbqb`, `72/72` migrations).
  - `npx tsx --env-file=.env.local scripts/verifyStagingIsolation.ts` -> **PASS** (`0` cross-user or `anon` rows across 10 tables).
  - `npx tsx scripts/verifyAll17SecurityDefinerRpcs.ts` -> **PASS** (`17/17` RPCs strictly rejected `anon` `42501`, cross-user spoof on real seeded User B records, and `"default_user"`/`"   "` `22023`; `16/16` operational RPCs passed positive self-scoped execution; 6-way concurrent same-expense update race succeeded with `0` errors & contiguous monotonic revisions `1..8`).
  - `npx tsx scripts/runStagingLoadTest.ts` -> **PASS** (`10 / 25 / 50` concurrency waves, `340` ops, `0` errors, `0` leaks).
  - `supabase db advisors --linked --project-ref vpqsjvnfiilxxqpnfbqb` -> **0** permissive/initplan/mutable-search_path/duplicate-index warnings (`18` advisors matching expected baseline).

---

## 2. Ongoing Advisory & Scheduled Governance Items

1. **Supabase Leaked Password Protection (`auth_leaked_password_protection`):**
   - Disabled in Supabase Auth (Pro-plan feature; intentionally not enabled automatically without Pro-plan approval).
2. **Independent Statutory Tax Sign-Off:**
   - AY `2027-2028` (`BUDGET_2026_NEW_REGIME`) retains non-advisory simulation disclaimers pending external tax-counsel sign-off against gazetted rules (date-effective Finance Act 2026 F&O STT schedules and Sec 87A special-rate CG exclusions are implemented & tested).
3. **Sustained Multi-Tenant Staging Soak Test (Optional Future Hardening):**
   - Local `10 / 100 / 1,000` concurrency and bounded live health bursts (`10` / `50` GETs) passed; dedicated multi-user authenticated Staging soak tests require an explicit Staging rate-limit waiver to avoid hitting production/staging IP limits.
