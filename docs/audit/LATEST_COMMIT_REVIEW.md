# ArthaX — Production Verification

**Original Audited Production Commit:** `1eb690f0770d86b53914b5d0e894b7077afee99c`
**Current Production Commit:** `ff46d6251f49f21004d4de3a2b258a47db7a2c02`
**Current Deployment:** Ready — [arthax.vercel.app](https://arthax.vercel.app)
**Database Migrations:** `20261130000012`–`20261130000014` applied
**Verdict:** **`DEPLOYED WITH RUNTIME VERIFICATION CONDITIONS`**

> The historical audit details below describe the original `1eb690f` review. The later code and database remediations are now deployed in `ff46d62`; the follow-up verification at the end records the current test, migration, and deployment evidence. Runtime encryption-key lineage, Python-service routing, and statutory tax review remain outstanding.

---

## Executive Summary

Inspection of commit `1eb690f` and the production Supabase project (`<redacted-supabase-project-ref>`) confirmed that prior high-risk remediations—including `20261130000010` and `20261130000011_harden_statement_dedup_in_sql.sql` (SQL SHA-256 `dedup_hash`, fail-closed rate limiting, workspace wipe verification, and outbox worker fixes)—are applied and active in production.

This final verification pass identified and resolved four remaining engineering gaps:
1. **P0 — Statement Ingestion RPC Response Correctness:** `src/app/api/v1/statements/upload/route.ts` previously treated any non-null, non-duplicate RPC response from `fn_ingest_bank_statement_atomic` as handled cleanly and fell through to HTTP `200`, even when `success: false, blocked: true`. Fixed to explicitly inspect `success`, `blocked`, and `duplicate`, returning HTTP `422` (`REVIEW_REQUIRED` / `DISCREPANCY`) without creating accounts or ledger records.
2. **P1 — Production Schema Reconciliation:** Live inspection of `<redacted-supabase-project-ref>` confirmed `public.net_worth_snapshots` and `public.user_classification_rules` were absent. Created additive migration `supabase/migrations/20261130000012_reconcile_schema_and_cleanup_overloads.sql` with RLS, ownership policies, indexes, and updated `src/types/database.types.ts`.
3. **P1 — Obsolete `SECURITY DEFINER` Overload Cleanup:** Live `pg_proc` inspection confirmed unused 7-arg `fn_record_expense_atomic` and 6-arg `fn_record_income_atomic` overloads (referencing removed columns `description`, `merchant`, `source`, `income_date`), `fn_guard_mf_provenance` `anon` execute grant, and missing `pg_temp` in `search_path` on 3-arg balance helpers. Added safe cleanup to `20261130000012` after verifying zero active callers in `src/` and `tests/`.
4. **P1 — Gmail Statement Ingestion Atomicity:** Updated `src/utils/gmail.ts` (`syncUserGmailStatements`) to ingest eligible statements via `fn_ingest_bank_statement_atomic` when the SQL RPC is available, preserving attachment idempotency (`statement_attachment_jobs`), duplicate counting, and production fail-closed behavior while maintaining unit test mock compatibility.

---

## Evidence Classification (Strict Separation)

### 1. Live Database Verification (`<redacted-supabase-project-ref>`, Read-Only SQL via `supabase_mcp` & CLI)
- **Migration History:** Confirmed `20261130000010` and `20261130000011` (`harden_statement_dedup_in_sql`) are **already applied in production** (`npx supabase migration list` & `supabase_migrations.schema_migrations`).
- **`fn_ingest_bank_statement_atomic` Live State:** `prosecdef = true`, `proconfig = ["search_path=public, pg_temp"]`, `anon_exec = false`, `auth_exec = true`, `service_exec = true`, `uses_sql_sha256 = true`.
- **Missing Production Tables Observed:** `list_tables` and `information_schema.columns` confirmed `net_worth_snapshots` and `user_classification_rules` do **not** yet exist on `<redacted-supabase-project-ref>` (reconciled locally in `20261130000012`, not yet pushed).
- **Live `SECURITY DEFINER` Function Audit (`pg_proc`):** Verified `proconfig` (`search_path=public, pg_temp`) and role grants across all `SECURITY DEFINER` functions. Confirmed `fn_record_expense_atomic` (7-arg), `fn_record_income_atomic` (6-arg), `fn_guard_mf_provenance()` (`anon_exec: true`), and 3-arg `decrement_account_balance` / `increment_account_balance` (`search_path=public` without `pg_temp`).
- **Live Encryption Envelope Check:** Non-destructive prefix counts on `<redacted-supabase-project-ref>` confirmed **11 / 11 non-null sensitive credentials** (`zerodha_integrations.api_secret` [3/3], `zerodha_integrations.access_token` [3/3], `binance_integrations.api_secret` [1/1], `gmail_integrations.refresh_token_encrypted` [1/1], `statement_password_hints.encrypted_secret` [3/3]) use `enc:v1:` envelopes (`0` plaintext rows).

### 2. Static Inspection Findings (Source & Callers)
- **P0 (`src/app/api/v1/statements/upload/route.ts`):** Pre-patch code only checked `if (atomicData.duplicate)` inside `if (!atomicErr && atomicData)`, allowing `{ success: false, blocked: true }` to fall through to `apiSuccess(..., 200)`. Also routed `!isImportEligible` uploads through `fn_ingest_bank_statement_atomic` when available so blocked uploads benefit from atomic duplicate checks and fail-closed production semantics.
- **RPC Overload Callers:** `git grep` across `src/` and `tests/` confirmed zero callers invoke 7-arg `fn_record_expense_atomic` or 6-arg `fn_record_income_atomic`; every API route, UI component, and MCP tool calls 8-arg `fn_record_expense_atomic` and 9-arg `fn_record_income_atomic`.
- **Gmail Sequential Writes (`src/utils/gmail.ts`):** `syncUserGmailStatements` previously created accounts, statements, canonical transactions, ledger rows, and balances via separate PostgREST calls; aligned to invoke `fn_ingest_bank_statement_atomic`.

### 3. Automated Test Evidence (Executed Post-Final-Code-Edit)
- `npm run typecheck` (`tsc --noEmit`): **Passed** (`0` errors)
- `npm run lint` (`eslint`): **Passed** (`0` errors, exit `0`)
- `npm test` (Vitest): **Passed** (`83` test files passed, `613` tests passed), including:
  - Live PGlite PostgreSQL tests (`tests/securityRemediationDb.test.ts` — `7/7` passed): auto-account SQL `dedup_hash`, overlapping import deduplication, `REVIEW_REQUIRED` / `DISCREPANCY` SQL blocking without account/ledger creation, `20261130000012` table/RLS/index creation, and overload drop checks.
  - Route & worker tests (`tests/securityRemediation.test.ts` — `17/17` passed): P0 `blocked: true` -> HTTP `422` enforcement, auto-created account RPC payload verification (no placeholder `new:` hashes), Gmail atomic RPC alignment, production missing-RPC `503`, outbox recovery failure propagation, `failClosed` `503` verification, and `ENCRYPTION_LEGACY_KEY` vs rejected `SUPABASE_SERVICE_ROLE_KEY` fallback.
- `npm run test:py` (`pytest`): **Passed** (`174` passed, `1` Starlette deprecation warning)
- `npm run build` (`next build`): **Passed** (`63/63` static pages + dynamic routes compiled cleanly)

### 4. Unverified Assumptions (Cannot Be Proved Without Live Runtime Execution)
- **Live Key Lineage of Existing `enc:v1:` Rows:** SQL prefix checks confirm all 11 live secret values are `enc:v1:` encrypted, but cannot prove without Vercel runtime secrets whether any historical row was encrypted with `SUPABASE_SERVICE_ROLE_KEY` prior to `ENCRYPTION_MASTER_KEY` or requires `ENCRYPTION_LEGACY_KEY`.
- **Finance Act 2026 Gazetted Tax Validation (AY 2027–28):** `BUDGET_2026_NEW_REGIME` is decoupled in code, but statutory correctness for AY 2027–28 requires independent tax counsel verification.
- **Production Python Routing:** Current local API/PDF protections are covered by tests, but the deployed routing and runtime limits still require an authorized staging/production smoke test.

### 5. Follow-Up Workspace Verification (2026-11-30)
- Full Vitest suite: **620 tests passed across 86 files** (`npm test -- --maxWorkers=4`).
- Full Pytest suite: **189 passed**, with one existing Starlette `TestClient` deprecation warning.
- `next build`, `npm run typecheck`, and ESLint on changed security-sensitive TypeScript files passed. Repository-wide ESLint exits successfully with existing warnings.
- Commit `ff46d62` is pushed to `main`; Vercel deployment `<redacted-deployment-id>` reports **Ready**.
- Supabase records migrations `20261130000012`, `20261130000013`, and `20261130000014` as applied.
- Remote `feat/mcp-server` was confirmed merged and removed; remote `main` is the only remaining branch.
- The application and migrations are deployed. Runtime decryption-key lineage, Python-service routing, and statutory review of AY 2027–28 still need authorized verification.

---

## Final Verdict: **`READY WITH CONDITIONS`**

Code fixes and local migrations are verified across all build and test gates; production readiness requires completing the release-gating blockers in [`REMAINING_RISKS.md`](./REMAINING_RISKS.md) (applying pending migration `20261130000012`, verifying live runtime decryption of existing `enc:v1:` rows before removing legacy keys, and deploying the updated application commit).
