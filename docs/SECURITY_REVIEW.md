# ArthaX — Security & Privacy Review

**Updated:** 2026-12-20  
**Detailed Evidence:** [docs/COMPREHENSIVE_ENGINEERING_AUDIT.md](./COMPREHENSIVE_ENGINEERING_AUDIT.md) & [docs/audit/SECURITY_AUDIT.md](./audit/SECURITY_AUDIT.md)

---

## 1. Authentication & Authorization Controls

- **Auth Precedence (`src/utils/auth.ts`):** `getAuthenticatedUser()` enforces Bearer-token-over-cookie precedence (`tests/authPrecedence.test.ts`). Middleware (`src/utils/supabase/middleware.ts`) gates protected App Router routes (`/settings`, etc.) using local JWKS `getClaims()` while keeping public legal/metadata routes accessible.
- **API Route Security Matrix (`createApiRoute`):**
  - Every state-mutating BFF route verifies same-origin CSRF headers (`verifyMutationCsrfOrigin`), `application/json` or multipart Content-Type (`validateMutationContentType`), authenticated Supabase user session, fail-closed distributed rate limiting (`rateLimit`), Zod schema validation, and strict `user_id` ownership (`verifyUserAccountOwnership` or `.eq("user_id", userId!)`).
  - Cron routes strictly verify `CRON_SECRET` in constant time (`verifyCronRequestAuth`, including `GET`/`POST` `/api/v1/jobs/recurring` with `claimCronExecution`), and webhooks verify Telegram secret headers / Meta HMAC signatures.
  - **Document Vault Hardening (`src/app/api/v1/wealth/documents/route.ts`):** Enforces MIME-to-extension parity, magic-byte/UTF-8 signature checks, 10 MB ceiling, private storage (`financial-vault`, `public = false`), short-lived signed URLs (60s), and schema validation BEFORE storage upload (rolling back uploaded objects on DB error).
  - **Read-Only Broker Enforcement:** `POST /api/v1/crypto/binance/connect` queries `/sapi/v1/account/apiRestrictions` (`fetchBinanceApiRestrictions`) and rejects API keys with Spot/Margin Trading, Futures, Withdrawals, or Internal Transfers enabled.
- **Service-to-Service Delegation (`Next.js -> Python AFCE`):** Requires `X-Internal-Service-Key` AND per-user HMAC-SHA256 `X-Service-Delegation-Token` signed with `SERVICE_DELEGATION_SECRET` (`calculation_engine/api/auth.py` disables `development_bypass` in production).

---

## 2. Encryption, Privacy & Complete Erasure

- **Credentials at Rest (`src/utils/crypto.ts`):** AES-256-GCM versioned `enc:v1:...` envelopes with HKDF domain separation across Binance secrets, Gmail OAuth tokens, Zerodha API/access tokens, and statement password hints.
- **Client Bundle & Build Security (`next.config.ts`, `src/proxy.ts`):** `poweredByHeader: false`, `productionBrowserSourceMaps: false`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, per-request CSP nonces (`unsafe-eval` excluded in production).
- **Observability Hygiene (`src/utils/logger.ts`, `src/sentry.*.config.ts`, `src/utils/financialRag.ts`):**
  - `StructuredLogger` redacts tokens, secrets, PANs, Aadhaar numbers (UUID-safe lookaround), emails, OAuth URL codes/tokens, `narration`, `opening_balance`/`closing_balance`, `ifsc`, and `content_base64`.
  - All Next.js Sentry initializers enforce `beforeSend: scrubSentryEvent` AND `beforeSendTransaction: scrubSentryEvent`.
  - `financialRag.ts` masks PAN and raw 6–16 digit account numbers before constructing LLM prompt context.
- **GDPR Erasure & Workspace Wipe (`src/app/api/v1/user/account/route.ts`, `workspace/wipe/route.ts`, `storageCleanup.ts`):**
  - **Account Deletion (`DELETE /api/v1/user/account`):** Stage-tracked, Redis-checkpointed erasure running best-effort Google OAuth revocation, `fn_wipe_user_data`, recursive paginated `financial-vault` storage purge (failing closed on real storage errors), `fn_purge_user_revisions_for_account_deletion` (purging `transaction_revisions` strictly as `service_role`), MCP token revocation, Redis email-alert & credit-card metadata scrubbing, and Supabase Auth identity deletion.
  - **Workspace Wipe (`POST|DELETE /api/v1/workspace/wipe`):** Purges `financial-vault` objects, revokes Google OAuth grants, resets data atomically via `fn_wipe_user_data` while intentionally preserving the append-only `transaction_revisions` `DELETION_REVERSAL` audit trail.
  - **Data Export (`GET /api/v1/workspace/export`):** Covers accounts, budgets, user settings, family tables, transactions, all asset holdings & trade histories, Wealth Vault modules (with short-lived signed document download URLs), reconciliation issues, sanitized integration metadata, revision logs, and `truncated_entities` indicators.

---

## 3. Supply Chain & Known Plan-Gated Limits

- `npm audit --omit=dev`: **0 vulnerabilities** (`exit 0`).
- PGlite full-schema migration replay (75+ migrations) & cross-tenant RLS isolation verified (`0` cross-tenant reads/writes/deletes, including `storage.objects` private folder policies).
- **Platform Setting (`KL-02` / `R-05`):** Supabase Auth `auth_leaked_password_protection` (HaveIBeenPwned) requires a Supabase Pro plan and remains disabled on the free Supabase tier.
