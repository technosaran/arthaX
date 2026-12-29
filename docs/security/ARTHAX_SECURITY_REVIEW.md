# ArthaX — Security Architecture & Remediation Review

**Updated:** 2026-12-29  
**Verified By:** Static security gates, `tests/securityPhase2.test.ts`, `tests/migrationReplayAndRls.test.ts`, `tests/securityRemediation*.test.ts`, `tests/auditRemediation20261229.test.ts`, `calculation_engine/testing/test_security_hardening_202612.py`, and Playwright `tests/e2e/security-headers.spec.ts`.

---

## 1. Authentication, Step-Up Verification & MFA

### 1.1 Step-Up Authentication (`src/utils/auth.ts`, `src/lib/backend/stepUpAuth.ts`, `src/app/api/v1/security/reauth/route.ts`)
- **Fixed Critical Bypass:** Removed the `claims.iat` fallback from `extractAuthTimeSeconds()` in `src/utils/auth.ts`, preventing refreshed JWTs from impersonating fresh logins, and preserved `last_sign_in_at`, `sessionId`, and `aal` on `AuthResult`.
- **Signed Step-Up Cookie (`arthax_stepup`):** `POST /api/v1/security/reauth` verifies either a password (`verifyPasswordCredential`), an elevated Supabase `aal2` MFA session (`method: "aal2"` strictly requires `aal === "aal2"` or password, with no `recent_session` fallback), or a freshly authenticated session (`last_sign_in_at` within 15 minutes), and issues an HMAC-SHA256 `HttpOnly` cookie bound to `user_id` + `session_id` (forwarded on `ApiContext` by `createApiRoute` in `src/lib/backend/{types,routeHandler}.ts`) with a `600s` (10-minute) TTL.
- **Destructive Actions Protected:** Both `DELETE /api/v1/user/account` and `POST /api/v1/workspace/wipe` require valid `sessionId`-bound step-up freshness; `SettingsSection.tsx` prompts via `StepUpReauthModal.tsx` on `403 STEP_UP_AUTH_REQUIRED` / `RECENT_AUTH_REQUIRED` and clears the cookie on completion (`clearStepUpCookie`).

### 1.2 Security Centre, MFA & Session Management (`src/components/settings/SettingsSecurityCentreTab.tsx`, `src/hooks/useSecurityMfa.ts`)
- **MFA TOTP:** Supports enrolling TOTP authenticator factors, QR rendering, verification (`challengeAndVerify` elevating to `aal2`), and unenrolling factors via `src/hooks/useSecurityMfa.ts` (isolated from components to uphold `tests/architectureBoundaries.test.ts`).
- **WebAuthn / Passkeys (Server-Side Gap):** Neither Supabase Auth configuration nor arthaX API routes implement server-side WebAuthn passkey registration/assertion endpoints. `SettingsSecurityCentreTab.tsx` performs honest client-side capability detection (`PublicKeyCredential` + `isUserVerifyingPlatformAuthenticatorAvailable`) and displays enrolled factor counts with `webauthn` enrollment intentionally disabled (no fake UI buttons).
- **Session & Token Revocation (`POST /api/v1/security/sessions/revoke`):** Supports `scope: "others"` (sign out all other devices) and `scope: "global"` (requires step-up verification; revokes all sessions, personal `ax_mcp_` tokens if requested, and clears `arthax_stepup`).
- **Security Event Timeline (`security_events`, `GET /api/v1/security/status`):** Append-only DB table (`BEFORE UPDATE OR DELETE` immutability trigger, `fn_record_security_event` `service_role`-only RPC) tracks step-up reauth, session revocations, wipe attempts, and account deletions.

---

## 2. Database Row-Level Security & Migration Verification

- **Scope:** `81` forward SQL migrations under `supabase/migrations/` (including `20261229000001_harden_telegram_linking_and_atomic_rpcs.sql` and `20261229000002_double_entry_ledger_security_and_recon_audit.sql`).
- **Verified in Real PostgreSQL `17.12` (`postgres:17-alpine` Docker) & PGlite (`tests/migrationReplayAndRls.test.ts`, `tests/backupSecurityAndRecovery.test.ts`):**
  - Clean 81-migration replay with `0` SQL errors (`13.73s` on PG 17.12 Docker with standalone Supabase auth/role/publication shims).
  - `100%` of `public` tables have `relrowsecurity = true` (`63` tables, `194` policies, `45` `SECURITY DEFINER` functions verified by `scripts/backupVerify.sql` after ACL-preserving `pg_dump` restore).
  - Cross-user `SELECT`/`INSERT`/`UPDATE`/`DELETE` attempts under `SET LOCAL ROLE authenticated` (non-superuser) fail/return 0 rows across `security_events`, `ledger_accounts`, `ledger_journals`, `ledger_postings`, and `reconciliation_issue_events`.
  - Append-only immutability triggers block `8/8` `UPDATE`/`DELETE` attempts on `ledger_journals`, `ledger_postings`, `security_events`, and `reconciliation_issue_events`; `5` concurrent `fn_post_ledger_journal` calls with identical `idempotency_key` deduplicate cleanly to 1 row.
  - `fn_purge_user_revisions_for_account_deletion` cleanly purges all append-only user rows in FK-safe order during GDPR account deletion.

---

## 3. API, Transport, CSRF, Rate-Limiting & Upload Hardening

| Control | Implementation | Files |
| --- | --- | --- |
| **CSRF & Content-Type** | Cookie-authenticated mutations fail closed if `Origin`, `Referer`, and `Sec-Fetch-Site` are all absent; `validateMutationContentType` enforced on `DELETE /api/cache`, `DELETE /api/v1/integrations/zerodha`, and `POST /api/v1/mcp` (`cookie_session`). | `src/lib/backend/requestSecurity.ts`, `src/lib/backend/mcpRouteAuth.ts`, `src/app/api/v1/mcp/route.ts`, `src/app/api/cache/route.ts` |
| **Distributed Rate Limiting** | `failClosed: true` enforced on sensitive/auth/setup routes (`gmail/callback`, `api/cache`, `telegram/setup`, `transactions/revisions`, `investments/statements`) and all production FastAPI routes. | `src/utils/rateLimit.ts`, `calculation_engine/api/rate_limit.py` |
| **Client IP Hygiene** | Right-to-left proxy-skipping XFF extraction with `node:net` `isIP` / Python `ipaddress` validation (preserving `x-vercel-forwarded-for` / `x-real-ip` precedence). | `src/lib/backend/requestIp.ts`, `calculation_engine/api/rate_limit.py` |
| **Security Headers & CSP** | Per-request nonced CSP on UI pages; `default-src 'none'; frame-ancestors 'none'; base-uri 'none'` on `/api/*`; HSTS, COOP, CORP, `X-Frame-Options: DENY`. | `src/proxy.ts`, `next.config.ts` |
| **Upload & Zip-Bomb Defense** | `wealth/documents/route.ts` validates PDF/PNG/JPEG/CSV magic bytes, `.xlsx` ZIP EOCD/CD OOXML structure + entry count (`<=256`) + uncompressed size (`<=35 MiB`) + ratio (`<=100`), XML XXE, and `linked_entity_id` owner checks; `src/lib/backend/uploadValidation.ts` (`statements/upload`, `investments/statements/upload`) enforces filenames, MIME/extensions, `%PDF-` / CSV encoding, and 3.2 MiB / 10 MiB caps while checking 4-byte `PK\x03\x04` on `.xlsx` (full OOXML/zip-bomb checks run in Python `xlsx_reader.py`). | `src/app/api/v1/wealth/documents/route.ts`, `src/lib/backend/uploadValidation.ts`, `calculation_engine/bank_ingestion/{xlsx_reader,pdf_decryptor}.py` |
| **Input Validation** | `isValidUuid` checks on `transactions/revisions`; Base32 validation on `zerodha/auto-login` `totpSecret`; `16 KiB`/`32 KiB` body caps on Binance connect, account deletion, and wipe routes; streaming body cap in `api/index.py`. | `src/app/api/v1/transactions/revisions/route.ts`, `src/app/api/v1/integrations/zerodha/auto-login/route.ts`, `api/index.py` |

---

## 4. External Integrations & Mobile Security

- **Telegram (`20261229000001`, `src/app/api/webhooks/telegram/route.ts`, `src/app/api/v1/integrations/telegram/link/route.ts`)**: Single-use SHA-256 hashed 15-min link tokens (`telegram_link_token_hash`), trigger blocking direct `authenticated` writes, non-leaking `GET`, atomic consumption, and strict blocking of `isFamilyMemberChat` on `/unlink`, `/balance`, `/portfolio`, `/stocks`, `/mf`, `/bullion`, `/status`, `/ai`/`/ask`, income recording, and bank-account expenses.
- **Gmail (`20261227000002`, `src/app/api/v1/integrations/gmail/*`)**: PKCE + HMAC state + DB nonce consumption, `gmail.readonly` scope, fail-closed callback session match, `POST`-body token revocation, and `auto_sync_enabled` defaulting to `false`.
- **Zerodha & Binance (`src/app/api/v1/{integrations/zerodha,crypto/binance}/*`)**: AES-256-GCM encrypted credentials (`ENCRYPTION_MASTER_KEY`), Redis idempotency locks on sync routes, and sanitized error responses.
- **Mobile (`mobile/src/api/{supabase,envGuard,webApiClientCore}.ts`)**: Hardware-backed `expo-secure-store` (fail-closed outside test runtime), `envGuard` blocking `service_role` keys and staging/prod cross-contamination, HTTPS enforcement, and 15-second `AbortController` timeouts.
