# ArthaX Environment Variables & Secrets Reference

All environment variables used across Next.js, FastAPI, database migrations, and CI workflows are documented below with their security scope and sensitivity.

## 1. Environment Modes & Public Variables (Client-Safe)

| Variable Name | Required | Default / Format | Description |
| :--- | :--- | :--- | :--- |
| `ARTHAX_ENV` | Recommended (Prod required) | `development \| test \| staging \| production` | Explicit environment mode validated at startup across Next.js and Python |
| `NEXT_PUBLIC_ARTHAX_ENV` | Recommended | `development \| test \| staging \| production` | Client-side environment mode (must match `ARTHAX_ENV` when both are set) |
| `EXPO_PUBLIC_ARTHAX_ENV` | Recommended (Mobile) | `development \| test \| staging \| production` | Mobile environment mode validated in `mobile/src/api/envGuard.ts` |
| `NEXT_PUBLIC_SUPABASE_URL` | Yes | Staging (`https://vpqsjvnfiilxxqpnfbqb.supabase.co`) in dev; Prod (`https://fvpfzbuoizzjwgekuhot.supabase.co`) in prod | Supabase Project URL (validated against `ARTHAX_ENV`) |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | Yes (canonical) | `sb_publishable_...` | Canonical Supabase client-safe public key (`NEXT_PUBLIC_SUPABASE_ANON_KEY` supported as fallback) |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Fallback | `eyJhbGciOi...` | Deprecated alias for public client key (never set to a `service_role` or `sb_secret_` key) |
| `NEXT_PUBLIC_APP_URL` | No | `http://localhost:3000` (dev) / `https://arthax.vercel.app` (prod) | Base URL for absolute redirect callbacks (prod domain rejected in dev) |

---

## 2. Server-Only Secrets (Never Expose to Frontend)

| Variable Name | Required | Purpose | Security Notes |
| :--- | :--- | :--- | :--- |
| `SUPABASE_SERVICE_ROLE_KEY` | Yes | Server-side database admin operations & fallback decryption | Highly privileged; bypasses RLS; keep confidential |
| `SUPABASE_JWT_SECRET` | Yes | Cryptographic signature verification of user JWT tokens | Required for FastAPI token decoding |
| `ENCRYPTION_MASTER_KEY` | Yes | Master AES-256-GCM encryption key for broker & bot secrets | Minimum 32 characters; rotating requires re-encrypting credentials |
| `INTERNAL_SERVICE_KEY` | Yes | Authenticates Next.js server-to-server requests to Python `/api/py/*` | Must match across Vercel and Render; never expose to clients |
| `SERVICE_DELEGATION_SECRET` | Yes | Signs short-lived HS256 per-user `X-Service-Delegation-Token` assertions | Must be distinct from `INTERNAL_SERVICE_KEY` (no fallback) |
| `CRON_SECRET` | Yes | Bearer token authenticating Vercel Cron and scheduled syncs | High entropy secret compared with constant-time equality |
| `UPSTASH_REDIS_REST_URL` | Yes | Upstash Redis REST endpoint URL | Required for distributed rate-limiting and user caching |
| `UPSTASH_REDIS_REST_TOKEN` | Yes | Upstash Redis authentication token | Keep confidential |
| `PYTHON_BACKEND_URL` | Recommended | External Render Python/OCR engine origin | Routes `/api/py/*` calls to Render with Tesseract OCR |
| `VERCEL_AUTOMATION_BYPASS_SECRET` | Optional | Vercel Deployment Protection bypass header for server-to-server calls | Required if Deployment Protection is enabled on preview/prod |
| `BACKUP_ENCRYPTION_PASSPHRASE` | CI Only | AES-256-GCM AEAD passphrase for `.github/workflows/supabase_backup.yml` | Stored in GitHub `production` environment secrets |
| `GEMINI_API_KEY` | Optional | Google Gemini API key for multimodal PDF statement fallback | Configured on Render/Vercel Python runtime |

---

## 2b. Staging & Isolation Verification Variables (Server / CI Only)

Never expose `STAGING_*` variables to browser bundles (`NEXT_PUBLIC_*`) and never populate them with production credentials.

| Variable Name | Purpose |
| :--- | :--- |
| `STAGING_SUPABASE_URL` | Dedicated staging URL (`https://vpqsjvnfiilxxqpnfbqb.supabase.co`) |
| `STAGING_SUPABASE_ANON_KEY` | Staging anon/publishable key (must carry staging `ref` or `sb_publishable_` prefix) |
| `STAGING_USER_A_EMAIL`, `STAGING_USER_A_PASSWORD` | Dedicated synthetic test Tenant A credentials in staging |
| `STAGING_USER_B_EMAIL`, `STAGING_USER_B_PASSWORD` | Dedicated synthetic test Tenant B credentials in staging |
| `CONFIRM_DISTINCT_STAGING_PROJECT` | Explicit `YES` confirmation when staging tooling inspects active config |
| `STAGING_SUPABASE_PROJECT_ID`, `STAGING_SUPABASE_DB_PASSWORD` | GitHub `staging` environment secrets for `.github/workflows/supabase_migrations.yml` |

---

## 3. External Integrations (Encrypted / Server-Side)

| Variable Name | Required | Purpose |
| :--- | :--- | :--- |
| `ZERODHA_API_KEY` | Optional | Zerodha Kite Connect API Key |
| `ZERODHA_API_SECRET` | Optional | Zerodha Kite Connect API Secret |
| `ZERODHA_AUTHORIZED_USER_ID` | Optional | Supabase User UUID permitted to run automated portfolio sync |
| `TELEGRAM_BOT_TOKEN` | Optional | Telegram Bot Father API token for financial assistant |
| `SENTRY_DSN` | Optional | Sentry telemetry and error tracking DSN |
