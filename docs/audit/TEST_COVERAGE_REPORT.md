# ArthaX — Test Coverage & Verification Report

**Report Date:** 2026-12-21  
**Branch:** `fix/final-remediation-prod-verification`

---

## 1. Post-Final-Edit Executed Suites (2026-12-21)

| Suite | Command | Observed Result |
|---|---|---|
| **Web TypeScript Typecheck** | `npm run typecheck` | **0 errors** |
| **ESLint** | `npm run lint` | **0 errors, 0 warnings** |
| **Vitest (Unit, API, PGlite DB, RLS, Cross-Language Parity)** | `npm test` (`vitest run --maxWorkers=2`) | **152 files passed, 1,122 tests passed, 0 failed** (`85.15s`) |
| **Python AFCE & Ingestion Pytest** | `npm run test:py` | **467 passed, 0 failed** (`33.10s`) |
| **Mobile TypeScript & AFCE** | `cd mobile && npx tsc --noEmit && node scripts/verifyAfceEngine.js` | **0 TS errors, 4/4 AFCE suites passed** |
| **Playwright E2E (Mocked Multi-Tenant Chromium)** | `npm run test:e2e` | **4 passed, 0 failed** (`2.3m`) |
| **Next.js Production Build** | `npm run build` | **Compiled cleanly (`10.7s`, `97/97` pages/routes)** |
| **Production Dependency Audit** | `npm audit --omit=dev` | **0 vulnerabilities** |

## 2. New Regression Coverage Added (2026-12-21)

1. **`tests/auditRemediation20261221.test.ts`**:
   - Tests real `mcpAuth.ts` + `redis.ts` strict revocation failure modes (`NOPERM` write error + cooldown enforcement, `ECONNREFUSED`, `setCachedDataStrict` timeout, silent write drop caught by read-back check, and token invalidation after Redis recovery) wired through `DELETE /api/v1/user/account`.
   - Tests `VERIFICATION_TABLES` parity against `20261223000001_master_feature_expansion.sql` (`fn_wipe_user_data`) including all 7 Dec-2026 tables (`loans`, `fixed_deposits`, `vehicles`, `in_app_notifications`, `notification_preferences`, `ai_copilot_threads`, `ai_copilot_messages`) and verifies `POST /api/v1/workspace/wipe` returns HTTP `500` when residual rows remain.
   - Tests Python `NetWorthEngine` <-> TypeScript `executeNetWorthTS` 1:1 parity when mutual-fund NAVs/avg_nav or bond prices are zero/missing (proving `invested_amount` is never substituted for market value and `unavailable_holdings_count` / `MISSING_INPUT` are surfaced).
   - Verifies all 14 Dec-2026 tables are present in `src/types/database.types.ts`.
2. **`calculation_engine/testing/unit_tests/test_networth_engine.py`**:
   - Added `test_mutual_fund_and_bond_missing_price_marks_unavailable_never_substitutes_invested` asserting `unavailable_holdings_count == 2`, `calculation_status == "MISSING_INPUT"`, and zero `invested_amount` substitution.
3. **`tests/supabasePoolAndTenantCache.test.ts`**:
   - Covers bounded `supabaseAdmin` request pool (`maxConcurrent`, `maxQueued`, `queueTimeoutMs`, `AbortSignal` cleanup, idempotent GET-only retries) and single-RTT `MGET` `{ __v, __data }` tenant cache consistency across instances.

## 3. Suites Not Re-Run Locally Against Live Staging

- **Live Staging Isolation (`scripts/verifyStagingIsolation.ts`)**: Passed on `9d29e1f` against `vpqsjvnfiilxxqpnfbqb`; not re-executed in this turn (staging schema verified read-only via `supabase_mcp`).
