# ArthaX Deployment & Operations Guide

## 1. Hosting Architecture (Hybrid Vercel + Render)
- **Web & Next.js API Tier**: Hosted on [Vercel](https://arthax.vercel.app) (`bom1` / Mumbai). Handles SSR, auth, Next.js API routes, webhooks, Resend email alerts, MCP HTTP endpoint (`/api/v1/mcp`), and cron scheduling.
- **Python Calculation, PDF & OCR Engine (Render)**: Offloaded to Render via [`Dockerfile`](file:///c:/Users/saran/Desktop/arthaX/Dockerfile) and [`render.yaml`](file:///c:/Users/saran/Desktop/arthaX/render.yaml) (`arthax-python-engine` in `singapore`).
  - Solves Vercel's `3.2MB` serverless statement upload cap (unlocking the full `10MB` limit in `/api/v1/statements/upload` and `/api/v1/investments/statements/upload`), includes system `tesseract-ocr` + `tesseract-ocr-eng` for scanned PDFs, and avoids Python serverless cold-start/bundle limits.
  - Set `PYTHON_BACKEND_URL=https://<your-render-service>.onrender.com` in Vercel environment variables so Next.js routes all `/api/py/*` calls to Render (while keeping `api/index.py` on Vercel as a fallback when `PYTHON_BACKEND_URL` is unset).
  - **Keep-Alive**: `vercel.json` schedules `render-keepalive` (`*/10 * * * *` → `/api/v1/jobs/keepalive`) to ping Render's `/api/py/health` every 10 minutes with a 45s wake timeout so free-tier instances stay warm (with `.github/workflows/render_keepalive.yml` available as a manual/optional backup).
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

Ensure the following production secrets are configured in Vercel and GitHub Actions secrets:

### Supabase & Auth:
- `NEXT_PUBLIC_SUPABASE_URL`: Production Supabase Project URL (`https://<project-ref>.supabase.co`).
- `NEXT_PUBLIC_SUPABASE_ANON_KEY`: Client-safe anonymous key.
- `SUPABASE_SERVICE_ROLE_KEY`: Privileged server-side key.
- `SUPABASE_JWT_SECRET`: Secret used to cryptographically verify user JWT signatures.

### Cryptography & Security:
- `ENCRYPTION_MASTER_KEY`: 32-byte secret used for AES-256-GCM encryption of broker and bot tokens.
- `CRON_SECRET`: High-entropy bearer secret for triggering scheduled sync jobs.
- `UPSTASH_REDIS_REST_URL` & `UPSTASH_REDIS_REST_TOKEN`: Upstash Redis credentials.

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
