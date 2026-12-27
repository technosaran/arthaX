# ArthaX Security Model

> **Authoritative Security Reference** — Synchronized with [docs/architecture/SECURITY_MODEL.md](./architecture/SECURITY_MODEL.md) and [docs/PRODUCTION_READINESS.md](./PRODUCTION_READINESS.md).

## 1. Identity, Authentication & Tenant Isolation

- **Web & API Authentication:** Supabase Auth (`@supabase/ssr` / JWT cookies and Bearer sessions) validates user identity on every authenticated Next.js route (`src/utils/auth.ts`). `SUPABASE_SERVICE_ROLE_KEY` is strictly server-only (`src/utils/supabase/admin.ts`) and never exposed to browser bundles or client components.
- **Database Boundary (RLS & `SECURITY DEFINER` RPCs):** PostgreSQL Row-Level Security (RLS) is enforced on all user-owned financial and operational tables (`auth.uid() = user_id` or household-membership scoped policies). `SECURITY DEFINER` RPCs set `search_path = public, pg_temp`, revoke `ANON`/`PUBLIC` execute privileges where appropriate, and validate `auth.uid()`.
- **MCP & Origin Controls:** `src/lib/backend/mcpRouteAuth.ts` and `src/app/api/v1/mcp/route.ts` restrict browser origins to allowlisted domains (`https://arthax.vercel.app`, `https://arthax.technosaran.me`, and local dev origins) and require valid user/MCP token authentication without reflecting internal `userId` values in unauthenticated/status metadata.

## 2. Python Engine Delegation & Replay Protection

- **Short-Lived Signed Delegation JWTs:** Next.js mints HMAC-SHA256 delegation JWTs to invoke the FastAPI Python AFCE service (`calculation_engine/api/auth.py`).
- **Strict Claims Validation:** `calculation_engine/api/auth.py` validates `exp`, `iss`, `aud`, `scope`, and required `jti` claims (converting PyJWT `MissingRequiredClaimError` into explicit `ValueError` rejections).
- **Distributed One-Time `jti` Consumption (Fail-Closed in Production):**
  - When `ARTHAX_ENV=production` (or non-dev/test environments), single-use `jti` consumption requires Upstash Redis (`UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN`).
  - If Redis is unconfigured, unreachable, or times out, delegation authentication **fails closed** (`503` / auth rejection) instead of falling back to process-local memory.
  - Process-local replay caches are permitted strictly when explicitly running in development/test mode.

## 3. Distributed Rate Limiting

- **Python FastAPI (`calculation_engine/api/rate_limit.py`):** Security-sensitive and compute-heavy routes enforce Redis-backed sliding-window rate limits in production with no silent local fallback when Redis credentials are absent or failing.
- **Next.js APIs (`src/utils/rateLimit.ts`, `src/lib/backend/requestSecurity.ts`):** Per-route rate limiting and distributed Redis idempotency locks (`checkAndSetIdempotency` / `releaseIdempotency`) guard sensitive sync and mutation endpoints (including Binance and Zerodha sync routes).
- **Client Identity & Proxy Hygiene:** Forwarding headers (`X-Forwarded-For`, etc.) are sanitized and normalized; malformed client identifiers cannot bypass rate-limit keys.

## 4. API Route Security & HTTP Hardening

- **Read-Only `GET` Enforcement:** All `GET` handlers are strictly read-only (`telegram/link`, `reconciliation/issues`, `notifications`, `transfers`, `analytics`, `analytics/tax`, `integrations/zerodha`). Snapshot persistence (`POST /api/v1/analytics`), reconciliation refreshes (`POST /api/v1/reconciliation/issues`), notification syncs (`POST /api/v1/notifications`), and auto-provisioning require explicit state-changing `POST` requests.
- **Mutation & CSRF Protections (`src/lib/backend/requestSecurity.ts`):** Mutating routes validate `Origin` / `Referer` / CSRF tokens and reject mutations with `content-length > 0` missing an appropriate `Content-Type` header (`415 Unsupported Media Type`), while allowing intentional zero-body `POST` requests.
- **Cross-Tenant Cache Isolation (`src/app/api/cache/route.ts`):** `DELETE /api/cache` returns `403 Forbidden` if any requested cache key belongs to another tenant rather than silently filtering keys.
- **Family Role Authorization (`src/app/api/webhooks/telegram/route.ts`):** Telegram `/setbudget` commands reject `isFamilyMemberChat` callers and bound maximum budget targets (`<= 10_000_000`).
- **CSP & Security Headers (`next.config.ts`, `src/proxy.ts`):** Strict nonced CSP on UI pages and `default-src 'none'; frame-ancestors 'none'; base-uri 'none'` on `/api/*`.

## 5. Integration Credentials & Automation Consent

- **Field-Level Encryption (`ENCRYPTION_MASTER_KEY`):** Broker, Gmail OAuth, and Telegram tokens are encrypted at rest (`enc_v1_primary`) with explicit key-lineage verification (`scripts/verifyEncryptionKeyLineage.ts`).
- **Gmail OAuth & Opt-In Background Sync:**
  - `src/app/api/v1/integrations/gmail/callback/route.ts` fails closed if the authenticated user session is absent or mismatches the OAuth state user ID (`!currentAuth.userId || currentAuth.userId !== userId`).
  - Migration `20261227000002_gmail_auto_sync_opt_in.sql` defaults `gmail_integrations.auto_sync_enabled` to `false`. Cron workers (`gmail/cron`, `automation/cron`) and client background syncs (`src/utils/autoSyncClient.ts`) process only users with explicit opt-in (`auto_sync_enabled === true`). Email alerts (`DEFAULT_EMAIL_ALERT_PREFERENCES.enabled`) likewise default to `false`.

## 6. Workspace Wipe, Retention & Audit Trail

- **Step-Up & Durable Staged Wipe (`POST /api/v1/workspace/wipe`):** Requires authenticated identity, CSRF/content-type validation, recent authentication / step-up confirmation, and persists staged execution state in `workspace_wipe_operations` (migration `20261227000001_durable_workspace_wipe_and_retention.sql`).
- **Idempotent 6-Stage Execution & Reconciliation:** Handles storage cleanup, integration/MCP token revocation, database RPC deletion (`fn_wipe_user_data`), Redis cache invalidation, remaining-record verification, and structured completion reporting while preserving legally/financially required audit and transaction-revision logs per retention policy.
- **No Raw Secrets in Logs:** `logger.*` utilities replace raw `console.*` calls on sensitive routes, and provider error bodies (`sanitizePythonHttpErrorText`) are sanitized before reaching clients or logs.
