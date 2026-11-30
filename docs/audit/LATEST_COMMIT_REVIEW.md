# ArthaX — Latest Commit Verification & Engineering Review

**Reviewed Commit:** `6fe97c9aff64c5eee9a9a8264de44255d59dee96` (`fix: multi-tenant ownership, atomic ingestion/wipe, fail-closed limits, IST boundaries`)  
**Follow-Up Pass:** Local workspace remediation (not auto-deployed per release safety constraints)  
**Verdict:** **READY WITH CONDITIONS**

---

## Executive Summary

Commit `6fe97c9` resolved major multi-tenant and operational security gaps (account ownership validation on statement uploads and holdings, centralized PostgreSQL `fn_wipe_user_data`, single-transaction `fn_ingest_bank_statement_atomic`, fail-closed rate limiting support, isolated `ENCRYPTION_LEGACY_KEY` decryption, IST fiscal boundaries, and Zerodha OAuth CSRF state binding).

Focused verification of `6fe97c9` against the codebase and live Supabase schema (`fvpfzbuoizzjwgekuhot`) surfaced **6 remaining engineering gaps**, all of which were fixed and verified locally in this pass:

1. **High — New-account transaction deduplication mismatch** in `src/app/api/v1/statements/upload/route.ts` & `fn_ingest_bank_statement_atomic`
2. **High — Non-atomic production ingestion fallback** when `fn_ingest_bank_statement_atomic` was unavailable
3. **Medium — Outbox recovery failure masked as `success: true`** in `src/utils/outboxWorker.ts`
4. **Medium — Speculative no-op outbox job handlers** (`NETWORTH_SNAPSHOT`, `CASHFLOW_FORECAST`, `STATEMENT_PARSE`) marking jobs completed without work
5. **Medium — Opt-in `failClosed` omission on remaining sensitive financial write & integration routes**
6. **Medium — Incomplete post-wipe table verification & unguarded optional table queries** in `src/app/api/v1/workspace/wipe/route.ts`

Live read-only inspection of production Supabase (`fvpfzbuoizzjwgekuhot`) confirmed migration `20261130000010` is present in `supabase_migrations.schema_migrations` with `SECURITY DEFINER`, `search_path=public, pg_temp`, and revoked `anon` privileges across all audited RPCs. Follow-up migration `20261130000011_harden_statement_dedup_in_sql.sql` and the TypeScript fixes in this pass await controlled rollout (`npx supabase db push` before Vercel deploy).

---

## Detailed Findings & Verification (`6fe97c9` -> Current Workspace)

### Finding 1 — New-Account Transaction Deduplication (Fixed)
- **Severity:** High
- **Affected Files:** `src/app/api/v1/statements/upload/route.ts`, `supabase/migrations/20261130000011_harden_statement_dedup_in_sql.sql`
- **Root Cause:** When `targetAccountId` was `null` (auto-created account flow), `upload/route.ts` precomputed `dedup_hash` using placeholder string `new:${fileHash.slice(0, 12)}`. `fn_ingest_bank_statement_atomic` then created the account with a real UUID (`v_target_account_id`) while storing the placeholder-seeded hashes. Any subsequent overlapping statement targeting that newly created account computed hashes with the real account UUID, causing duplicate `canonical_transactions` and duplicate `expenses`/`income` ledger rows.
- **Implemented Fix:** Removed placeholder hashing from the RPC payload in `upload/route.ts` and moved canonical `dedup_hash` computation inside `fn_ingest_bank_statement_atomic` (`encode(sha256(convert_to(v_dedup_raw, 'UTF8')), 'hex')`) *after* `v_target_account_id` is resolved or created, using canonicalized numeric strings (`regexp_replace`) matching JS and Gmail sync hashing rules. Also added row-locked matching on `(user_id, last_four, lower(name))` for concurrent first-time uploads.
- **Test Evidence:** Live PGlite execution in `tests/securityRemediationDb.test.ts` confirms an auto-created account statement followed by an overlapping statement deduplicates overlapping rows (`imported_count = 1`, `duplicate_count = 2`, total expenses/income unchanged) and preserves April closing balances when an older March statement is imported afterwards.

### Finding 2 — Unsafe Non-Atomic Production Fallback (Fixed)
- **Severity:** High
- **Affected File:** `src/app/api/v1/statements/upload/route.ts`
- **Root Cause:** When `fn_ingest_bank_statement_atomic` returned a missing-RPC error (`PGRST202`/`42883`), `upload/route.ts` fell back to multi-step sequential writes even when `NODE_ENV === "production"` or `VERCEL_ENV === "production"`.
- **Implemented Fix:** Production runtimes now fail closed with HTTP `503 SERVICE_UNAVAILABLE` if `supabaseAdmin.rpc` is unavailable or returns a missing-RPC error, preventing partial writes across `accounts`, `bank_statements`, `canonical_transactions`, and `expenses`/`income`. Legacy fallback remains isolated strictly to non-production dev/test environments.
- **Test Evidence:** `tests/securityRemediation.test.ts` (`9. Production fail-closed ingestion`) asserts `POST /api/v1/statements/upload` under `NODE_ENV="production"` returns `503` with zero `insert` calls when the atomic RPC is missing.

### Finding 3 — Outbox Recovery Errors Masked as Success (Fixed)
- **Severity:** Medium
- **Affected File:** `src/utils/outboxWorker.ts`
- **Root Cause:** `processOutboxBatch()` recorded errors from `fn_recover_stale_outbox_jobs` in `errors[]`, but computed `success: failed === 0 && claimError === null` and `status: "completed"` when `failed === 0`.
- **Implemented Fix:** Introduced explicit `recoveryFailed` tracking so any `fn_recover_stale_outbox_jobs` error sets `success: false` and degrades `status` to `"failed"` (if `completed === 0`) or `"partial"` (if `completed > 0`).
- **Test Evidence:** `tests/securityRemediation.test.ts` (`8. Transactional job_outbox worker`) asserts `success === false` and `status === "failed"` when `fn_recover_stale_outbox_jobs` fails.

### Finding 4 — Speculative Outbox Job Types Marking Completion Without Work (Fixed)
- **Severity:** Medium
- **Affected File:** `src/utils/outboxWorker.ts`
- **Root Cause:** `NETWORTH_SNAPSHOT`, `CASHFLOW_FORECAST`, and `STATEMENT_PARSE` returned `{ acknowledged: true }` and called `fn_complete_outbox_job` despite having no execution implementation or producer in `src/`.
- **Implemented Fix:** Removed the speculative no-op `case` arms so only implemented actionable job types (`GMAIL_SYNC`, `PORTFOLIO_SYNC`, `RECONCILIATION`) mark completion; unimplemented or unknown job types throw cleanly and transition through `fn_fail_outbox_job` (exponential backoff -> `DEAD_LETTER`).
- **Test Evidence:** `tests/securityRemediation.test.ts` verifies `NETWORTH_SNAPSHOT` triggers `fn_fail_outbox_job` and never calls `fn_complete_outbox_job`.

### Finding 5 — Rate-Limit Enforcement Opt-In on Sensitive Financial Write Endpoints (Fixed)
- **Severity:** Medium
- **Affected Files:** `src/lib/backend/rateLimitResponse.ts` and sensitive mutation routes under `src/app/api/v1/`
- **Root Cause:** Several financial mutation and broker/integration endpoints (`bonds/holdings`, `bullion/holdings`, `stocks/holdings`, `mutual-funds/holdings`, `fno/positions`, `bonds/transactions`, `bullion/transactions`, `transactions/rules`, `analytics/tax`, `analytics/tax/rules`, `user/bank-passwords` DELETE, `integrations/gmail`, `integrations/gmail/sync`, `integrations/zerodha`, `integrations/zerodha/sync`, `integrations/telegram/link`, `crypto/binance/*`, `calculations/[...path]` POST) lacked `failClosed: true` or mapped `fail_closed` to `429` instead of `503`.
- **Implemented Fix:** Audited all v1 mutation routes, added `failClosed: true` across sensitive financial and integration mutations, and standardized `503 SERVICE_UNAVAILABLE` responses via `apiRateLimitFailure()`.
- **Test Evidence:** `tests/securityRemediation.test.ts` verifies `POST /api/v1/bullion/transactions` returns HTTP `503` on `backend: "fail_closed"`.

### Finding 6 — Workspace Wipe Verification & Live Schema Coverage (Fixed)
- **Severity:** Medium
- **Affected Files:** `src/app/api/v1/workspace/wipe/route.ts`
- **Root Cause:** Live inspection of Supabase project `fvpfzbuoizzjwgekuhot` showed 36 active `user_id`-scoped tables (plus `user_settings`), whereas `wipe/route.ts` checked only 12 tables and treated missing optional tables (`net_worth_snapshots`, `user_classification_rules` — not present on live `fvpfzbuoizzjwgekuhot`) as fatal `verificationErrors`.
- **Implemented Fix:** Expanded `VERIFICATION_TABLES` to all 36 active user-owned tables plus `user_classification_rules` and `net_worth_snapshots`, added `accounts` (Cash-in-Hand = 0 invariant) and `user_settings` (Telegram/override reset) checks, and handled Postgres/PostgREST missing-relation codes (`42P01`/`PGRST205`) cleanly as `skippedOptionalTables`.
- **Test Evidence:** Live PGlite tests verify cross-user isolation and complete deletion across tables; `tests/securityRemediation.test.ts` verifies full 37-table wipe verification with graceful optional-table skipping.

---

## Live Supabase (`fvpfzbuoizzjwgekuhot`) Verification Snapshot

Verified via read-only `supabase_mcp` queries on `fvpfzbuoizzjwgekuhot`:
- `supabase_migrations.schema_migrations`: includes `20261130000010` (`remediate_wipe_hints_and_ownership`). (`20261130000011` is newly added locally and must be pushed via `supabase db push`.)
- `pg_proc` audit: `fn_wipe_user_data`, `fn_ingest_bank_statement_atomic`, `fn_square_off_fno_position_atomic`, `fn_delete_transfer_atomic`, `fn_claim_outbox_jobs`, `fn_recover_stale_outbox_jobs`, `fn_record_transfer_atomic`, and current `fn_record_expense_atomic` / `fn_record_income_atomic` all have `prosecdef = true`, `search_path=public, pg_temp`, and `anon_exec = false`.

---

## Validation Command Results (Run After Final Code Edit)

| Check | Command | Result | Scope |
| --- | --- | --- | --- |
| TypeScript | `npm run typecheck` | **Passed** (`0` errors) | Full TS codebase |
| ESLint | `npm run lint` | **Passed** (`0` errors, exit `0`) | Full JS/TS codebase |
| Vitest + PGlite | `npm test` | **Passed** (`83` files, `608` tests) | Unit + route + live PostgreSQL (PGlite) tests |
| Python Calculation Suite | `npm run test:py` | **Passed** (`174` tests passed, `1` warning) | Parsing, FIFO, tax, portfolio, API routes |
| Production Build | `npm run build` | **Passed** (`next build`, `63/63` static pages) | Full Next.js production bundle & routes |

---

## Final Verdict: **READY WITH CONDITIONS**

All high/medium code, SQL, deduplication, outbox, rate-limit, and verification findings are fixed and verified locally. Production promotion requires satisfying the operational conditions listed in [`REMAINING_RISKS.md`](./REMAINING_RISKS.md) (principally applying `20261130000011` before deploying updated code).
