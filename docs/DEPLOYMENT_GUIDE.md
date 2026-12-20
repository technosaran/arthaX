# ArthaX Deployment & Operations Guide

## 1. Hosting Architecture (Hybrid Vercel + Render)
- **Web & Next.js API Tier**: Hosted on [Vercel](https://arthax.vercel.app) (`bom1` / Mumbai). Handles SSR, auth, Next.js API routes, webhooks, Resend email alerts, MCP HTTP endpoint (`/api/v1/mcp`), and cron scheduling.
- **Python Calculation, PDF & OCR Engine (Render)**: Offloaded to Render via [`Dockerfile`](file:///c:/Users/saran/Desktop/arthaX/Dockerfile) and [`render.yaml`](file:///c:/Users/saran/Desktop/arthaX/render.yaml) (`arthax-python-engine` in `singapore`).
  - Note on upload limits: Vercel Serverless Functions enforce a ~`4.5MB` request body cap before route handlers run, so web multipart uploads (`/api/v1/statements/upload` and `/api/v1/investments/statements/upload`) are honestly capped at `3.2MB` on Vercel regardless of `PYTHON_BACKEND_URL` (the Render container itself supports up to `10MB` JSON base64 payloads, plus system `tesseract-ocr` + `tesseract-ocr-eng` for scanned PDFs).
  - Set `PYTHON_BACKEND_URL=https://<your-render-service>.onrender.com` in Vercel environment variables so Next.js routes all `/api/py/*` calls to Render (while keeping `api/index.py` on Vercel as a fallback when `PYTHON_BACKEND_URL` is unset).
  - **Keep-Alive**: `vercel.json` schedules `render-keepalive` (`*/15 6-23 * * *` `Asia/Kolkata` → `/api/v1/jobs/keepalive`, ~`558h/month` within Render's `750h/month` free cap) with a 45s wake timeout. Because Vercel Hobby cron jitter can exceed Render's 15-minute idle spin-down, pair this with a free external 10-minute pinger (UptimeRobot / cron-job.org on `/api/py/health`, 06:00–24:00 IST) or enable `.github/workflows/render_keepalive.yml` if needed. Sync & statement upload calls allow up to `90s` with bounded cold-wake retry.
  - **Runtime Version Target**: Node.js `24.x` (CI & Vercel) and Python `3.12.10` (`python:3.12.10-slim-bookworm` in `Dockerfile`).
- **Database**: Managed PostgreSQL on Supabase.
- **Distributed Cache & Rate Limiter**: Serverless Redis on Upstash.
- **Monitoring & Telemetry**: Sentry exception tracking and performance tracing.

---

## 2. Pre-Deployment Verification Checklist

Before deploying any release to staging or production, run the automated quality gates locally or ensure GitHub Actions CI completes:

```bash
# 1. Typecheck TypeScript across entire project
npm run typecheck

# 2. Run ESLint
npm run lint

# 3. Run frontend and API Vitest suite
npm test

# 4. Run Python calculation engine Pytest suite
python -m pytest

# 5. Execute production Next.js build
npm run build
```

---

## 3. Environment Variable Provisioning

### 3.1 Environment Separation & Safe Local Setup
- **Local Development (`ARTHAX_ENV=development`)**: `.env.local` MUST point `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` / `ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, and `SUPABASE_JWT_SECRET` to **Staging** (`https://vpqsjvnfiilxxqpnfbqb.supabase.co`) or local Supabase (`http://127.0.0.1:54321`). `src/utils/envIsolation.ts` and `calculation_engine/api/env_isolation.py` fail closed if local dev/test points to Production (`fvpfzbuoizzjwgekuhot`).
- **Staging Verification**: Run `npx tsx --env-file=.env.local scripts/verifyStagingIsolation.ts` and `npx tsx --env-file=.env.local scripts/verifyAll17SecurityDefinerRpcs.ts` against `vpqsjvnfiilxxqpnfbqb`.
- **Production Deployment Approval**: Production migrations in `.github/workflows/supabase_migrations.yml` require `verify-migrations-pglite` AND `deploy-staging` (`environment: staging`) to pass before awaiting manual approval in the GitHub `production` environment (`fvpfzbuoizzjwgekuhot`).

Ensure the following production secrets are configured in Vercel and GitHub Actions `production` secrets:

### Supabase & Auth:
- `NEXT_PUBLIC_SUPABASE_URL`: Production Supabase Project URL (`https://<project-ref>.supabase.co`).
- `NEXT_PUBLIC_SUPABASE_ANON_KEY`: Client-safe anonymous key.
- `SUPABASE_SERVICE_ROLE_KEY`: Privileged server-side key.
- `SUPABASE_JWT_SECRET`: Secret used to cryptographically verify user JWT signatures.

### Cryptography & Security:
- `ENCRYPTION_MASTER_KEY`: 32-byte secret used for AES-256-GCM encryption of broker and bot tokens.
- `INTERNAL_SERVICE_KEY`: Shared secret authenticating Next.js server-to-server calls to Python `/api/py/*`.
- `SERVICE_DELEGATION_SECRET`: Dedicated HMAC-SHA256 secret for signing per-user delegation JWTs (`X-Service-Delegation-Token`); MUST be distinct from `INTERNAL_SERVICE_KEY`.
- `CRON_SECRET`: High-entropy bearer secret for triggering scheduled sync jobs.
- `UPSTASH_REDIS_REST_URL` & `UPSTASH_REDIS_REST_TOKEN`: Upstash Redis credentials.
- `BACKUP_ENCRYPTION_PASSPHRASE` (GitHub Actions `production` environment): Passphrase used by `.github/workflows/supabase_backup.yml` to encrypt nightly database dumps.

### External Integrations:
- `ZERODHA_API_KEY` & `ZERODHA_API_SECRET`: Kite Connect credentials.
- `ZERODHA_AUTHORIZED_USER_ID`: Supabase user UUID allowed to sync Zerodha.
- `TELEGRAM_BOT_TOKEN`: Token issued by BotFather for Telegram financial assistant.

---

## 4. Rollback & Disaster Mitigation Procedure

### 4.1 Immediate Instant Rollback on Vercel
If an issue is detected post-deployment:
1. Open the Vercel Dashboard for your project.
2. Select the previous stable deployment.
3. Click **Instant Rollback**. Traffic is redirected instantly (< 2 seconds) with zero build delay.

### 4.2 Database Migration Reversion
- If a database migration introduced an unintended constraint or index:
  1. Never drop or reset production tables.
  2. Author a forward-compatible corrective migration in `supabase/migrations/` (avoid `CONCURRENTLY` inside migrations because Supabase executes migration files inside a transaction block; use `DROP INDEX IF EXISTS` or `ALTER TABLE ... DROP CONSTRAINT IF EXISTS`).
  3. Apply migration safely via Supabase CLI or Dashboard SQL editor.
