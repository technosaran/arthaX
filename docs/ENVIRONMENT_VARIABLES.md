# ArthaX Environment Variables & Secrets Reference

All environment variables used across Next.js, FastAPI, database migrations, and CI workflows are documented below with their security scope and sensitivity.

## 1. Public Variables (Client-Safe)

| Variable Name | Required | Default / Format | Description |
| :--- | :--- | :--- | :--- |
| `NEXT_PUBLIC_SUPABASE_URL` | Yes | `https://<project-ref>.supabase.co` | Supabase Project URL |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Yes | `eyJhbGciOi...` | Supabase Anonymous Client Key (governed by RLS) |
| `NEXT_PUBLIC_APP_URL` | No | `https://arthax.vercel.app` | Base URL for absolute redirect callbacks |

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
| `BACKUP_ENCRYPTION_PASSPHRASE` | CI Only | AES-256-CBC PBKDF2 passphrase for `.github/workflows/supabase_backup.yml` | Stored in GitHub `production` environment secrets |
| `GEMINI_API_KEY` | Optional | Google Gemini API key for multimodal PDF statement fallback | Configured on Render/Vercel Python runtime |

---

## 3. External Integrations (Encrypted / Server-Side)

| Variable Name | Required | Purpose |
| :--- | :--- | :--- |
| `ZERODHA_API_KEY` | Optional | Zerodha Kite Connect API Key |
| `ZERODHA_API_SECRET` | Optional | Zerodha Kite Connect API Secret |
| `ZERODHA_AUTHORIZED_USER_ID` | Optional | Supabase User UUID permitted to run automated portfolio sync |
| `TELEGRAM_BOT_TOKEN` | Optional | Telegram Bot Father API token for financial assistant |
| `WHATSAPP_PHONE_NUMBER_ID` | Optional | Meta Cloud API Phone Number ID for WhatsApp logging |
| `WHATSAPP_ACCESS_TOKEN` | Optional | Meta Graph API access token |
| `WHATSAPP_APP_SECRET` | Optional | Secret used to verify incoming webhook HMAC-SHA256 signatures |
| `WHATSAPP_VERIFY_TOKEN` | Optional | Challenge verification token for Meta webhook subscription |
| `SENTRY_DSN` | Optional | Sentry telemetry and error tracking DSN |
