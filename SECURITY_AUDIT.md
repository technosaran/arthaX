# Security, Authorization & Database Integrity Audit

**Scope:** Supabase PostgreSQL schema & RLS policies, PL/pgSQL RPC functions, Next.js API routes & webhooks, FastAPI service auth & rate limiting, PDF/CSV ingestion security, Redis caching, and secrets hygiene.

---

## 1. Security Posture Summary

| Area | Control Evaluated | Current Status |
|---|---|---|
| Row-Level Security (RLS) | All user-owned tables in `public.*` scoped to `auth.uid() = user_id` (plus `family_members` shared view policies) | **Verified** via migration replay & `sqlFunctionSecurity.test.ts` |
| Service-Role Key Isolation | `SUPABASE_SERVICE_ROLE_KEY` restricted strictly to server routes/scripts; never exposed via `NEXT_PUBLIC_*` | **Verified** |
| Python Service Authentication | JWT verification + `resolve_authorized_user_id` via `calculation_engine/api/auth.py` | **Verified** (`test_auth_isolation.py`, `test_security_hardening_202612.py`) |
| PDF Decryption & Malware/DOS Bounds | PDF magic-byte check, password leak prevention, max upload size & page limits | **Verified** (`test_pdf_security_hardening.py`, `tests/pdfPasswordSecurity.test.ts`) |
| Cache Isolation & Invalidation | User-scoped Redis keys and mutation/sync invalidation | **Verified & Remediated** (`SettingsSection.tsx`, `taxAutoUpdater.ts`) |

---

## 2. Security & Database Findings

### SEC-01 (High): `fn_claim_outbox_jobs` Unbounded Batch/Lease Parameters Could Exhaust Worker Capacity
- **File Path & Function:** `supabase/migrations/20261217000004_forensic_audit_remediations.sql` (`public.fn_claim_outbox_jobs`)
- **Root Cause:** Without strict lower/upper clamping inside PostgreSQL on lease duration, batch limit, and per-user caps, callers could request unbounded job claims or tiny leases causing immediate re-claim races.
- **Impact:** Worker starvation or duplicate outbox dispatch under load spikes.
- **Recommended Fix:** Clamp lease seconds (`LEAST(GREATEST(COALESCE(p_lease_seconds, 120), 30), 900)`), batch limit, and per-user claim count inside `fn_claim_outbox_jobs`.
- **Implemented Status:** Fixed in `supabase/migrations/20261217000004_forensic_audit_remediations.sql`.
- **Regression Test:** PGlite migration replay (`tests/forensicAuditRegressions20261217.test.ts` & `tests/migrationReplay202612.test.ts`).

### SEC-02 (High): Investment PDF PAN Mismatch Guard Bypassed on Non-CAS Sources
- **File Path & Function:** `src/app/api/v1/investments/statements/upload/route.ts` (`POST`)
- **Root Cause:** PAN mismatch blocking only checked `isCasSource`, allowing broker PDFs (e.g., `ZERODHA_*`) that parsed a masked PAN (`parsedResult.pan_masked`) to bypass user PAN verification.
- **Reproduction:** Upload a third-party `ZERODHA_*` holding/trade statement containing a non-matching masked PAN when user profile has a registered PAN.
- **Security Impact:** Cross-person/family portfolio statement mixing inside the user's holdings ledger without quarantine.
- **Recommended Fix:** Enforce PAN check whenever `isCasSource || Boolean(parsedResult?.pan_masked)`.
- **Implemented Status:** Fixed.
- **Regression Test:** Verified by route handler code review and TypeScript/build checks.

### SEC-03 (Medium): Read-Only GET Proxy Blocked by Mutation CSRF Origin Guard
- **File Path & Function:** `src/app/api/v1/calculations/[...path]/route.ts` (`GET`)
- **Root Cause:** `verifyMutationCsrfOrigin` was invoked inside the `GET` handler even though CSRF origin enforcement is intended for state-changing mutations (`POST`/`PUT`/`PATCH`/`DELETE`), breaking legitimate cross-context authenticated health/calculation `GET` calls without `Origin` headers.
- **Implemented Status:** Fixed (`verifyMutationCsrfOrigin` removed from `GET` while preserved on `POST`).

### SEC-04 (High): WhatsApp Webhook Retained Idempotency Lock on Invalid Payloads
- **File Path & Function:** `src/app/api/webhooks/whatsapp/route.ts` (`POST`)
- **Root Cause:** Once the webhook idempotency key (`claimedKey`) was claimed, malformed transfer/income/expense messages or exceptions left the lock set, silently dropping retries with identical message IDs or blocking error handling.
- **Security / Reliability Impact:** Silent message drops and unrecoverable webhook parse errors.
- **Recommended Fix:** Guard webhook execution in `try/catch` and explicitly release `claimedKey` on invalid input branches or transient errors so retries succeed cleanly.
- **Implemented Status:** Fixed.

### SEC-05 (High): Telegram Webhook Reported Fake Budget Update Success on DB Failure
- **File Path & Function:** `src/app/api/webhooks/telegram/route.ts` (`POST`, `/setbudget` command)
- **Root Cause:** Database update/insert errors on `budgets` were not checked before replying to Telegram that the budget was saved.
- **Recommended Fix:** Check Supabase `error` on update/insert, return `500` / error notification if DB persistence fails.
- **Implemented Status:** Fixed.

### SEC-06 (Medium): Binance Sync Left Stale Per-User Financial Cache Active & `taxAutoUpdater` Cache Key Mismatch
- **File Path & Function:** `src/components/SettingsSection.tsx` (`handleSyncBinance`), `src/utils/taxAutoUpdater.ts` (`checkAndAutoUpdateTaxRules`)
- **Root Cause:** Binance sync updated holdings without calling `invalidateAllFinancialCache(user.id)`; `checkAndAutoUpdateTaxRules` keyed Redis cache with raw `ay` rather than normalized assessment year expected by `getCachedAutoTaxRecord`.
- **Implemented Status:** Fixed.

### SEC-07 (Medium): Missing Foreign-Key Indexes Causing Slow Delete/Join Scans on Financial Tables
- **File Path & Function:** `supabase/migrations/20261217000004_forensic_audit_remediations.sql`
- **Root Cause:** Foreign keys on `bullion_holdings(account_id)`, `bond_holdings(demat_account_id)`, `bond_transactions(demat_account_id)`, `recurring_rules(from_account_id)`, and `recurring_rules(to_account_id)` lacked supporting indexes, degrading `ON DELETE` cascade/set-null checks and user queries.
- **Implemented Status:** Fixed with 5 `CREATE INDEX IF NOT EXISTS` statements verified under PGlite.

---

## 3. Database Security Verification Checklist
- **Service-role protection**: Audited `.env*` handling and `src/` — no `SUPABASE_SERVICE_ROLE_KEY` leaks into client bundles.
- **RLS policies**: Verified intact; zero RLS policies were disabled or relaxed.
- **SQL injection**: All dynamic inputs in PL/pgSQL RPCs use typed parameters (`uuid`, `text`, `numeric`, `jsonb`) without string-concatenated `EXECUTE` statements.
- **Concurrent F&O execution replay**: `src/app/api/v1/fno/positions/route.ts` handles PostgreSQL `23505` unique-constraint conflicts idempotently (`200`) rather than failing concurrent submissions with `500`.
