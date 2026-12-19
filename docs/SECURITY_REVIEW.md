# ArthaX — Security & Privacy Review

**Updated:** 2026-12-19  
**Detailed Evidence:** [docs/audit/SECURITY_AUDIT.md](./audit/SECURITY_AUDIT.md)

---

## 1. Authentication & Authorization Controls

- **Auth Precedence (`src/utils/auth.ts`):** `getAuthenticatedUser()` enforces Bearer-token-over-cookie precedence (`tests/authPrecedence.test.ts`). Middleware (`src/utils/supabase/middleware.ts`) gates protected App Router routes (`/settings`, etc.) while keeping public legal/metadata routes accessible.
- **API Route Security Matrix (`createApiRoute`):**
  - Every state-mutating BFF route verifies same-origin CSRF headers (`verifyMutationCsrfOrigin`), `application/json` or multipart Content-Type (`validateMutationContentType`), authenticated Supabase user session, fail-closed distributed rate limiting (`rateLimit`), Zod schema validation, and strict `user_id` ownership (`verifyUserAccountOwnership` or `.eq("user_id", userId!)`).
  - Audited all `supabaseAdmin` routes (`AUD-005`): state-mutating non-cron/webhook endpoints enforce auth + rate limits; `GET`-only OAuth callbacks/init routes validate cryptographically signed/single-use `oauth_nonces`; cron routes strictly verify `CRON_SECRET` in constant time (`never` trusting unauthenticated `x-vercel-cron` headers); webhooks verify Telegram secret headers / Meta HMAC signatures.
- **Service-to-Service Delegation (`Next.js -> Python AFCE`):** Requires `X-Internal-Service-Key` AND per-user HMAC-SHA256 `X-Service-Delegation-Token` signed with `SERVICE_DELEGATION_SECRET` (`calculation_engine/api/auth.py` disables `development_bypass` in production).

---

## 2. Encryption, Secrets & Privacy

- **Credentials at Rest (`src/utils/crypto.ts`):**
  - AES-256-GCM versioned `enc:v1:...` envelopes with HKDF domain separation across Binance secrets, Gmail OAuth tokens, Zerodha API/access tokens, and statement password hints.
  - Read-only production scan (`scripts/verifyEncryptionKeyLineage.ts`) verified `12/12` live encrypted fields on `enc_v1_primary` (`totalUnreadable: 0`).
- **Client Bundle & Build Security (`next.config.ts`, `src/proxy.ts`):**
  - `poweredByHeader: false`, `productionBrowserSourceMaps: false`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, strict CSP (`unsafe-eval` excluded in production).
  - Secret scanner in `.github/workflows/ci.yml` (`security-and-supply-chain`) confirms zero tracked private keys or API tokens.
- **Observability & Export Hygiene:**
  - `StructuredLogger` (`src/utils/logger.ts`) redacts tokens/secrets/PANs via `scrubSensitiveString` and `formatUnknownError()` (`tests/developerObservability.test.ts`), never emitting `[object Object]` or double-bracket artifacts.
  - CSV exports (`csvExport.ts`, `/api/v1/workspace/export`) neutralize `=`, `+`, `-`, `@`, `\t`, `\r` formula triggers (CWE-1236) and never expose full raw statements in error payloads.

---

## 3. Supply Chain & Vulnerability Status

- `npm audit --omit=dev`: **0 vulnerabilities** (`exit 0`).
- `pip-audit` runs in `.github/workflows/ci.yml` (`security-and-supply-chain`).
- PGlite & Staging RLS isolation verified (`0` cross-tenant reads/writes/deletes).
- **Platform Setting (`AUD-008` / `R-05`):** Supabase Auth `auth_leaked_password_protection` (HaveIBeenPwned) requires a Supabase Pro plan and remains disabled on the free Supabase tier.
