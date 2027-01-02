# arthaX Services Registry

Single registry of external services, project names, and environment variable
**names** for arthaX. Names only — never put secret values in this file, in
`.env.example`, or in any committed doc.

Brand casing rule: display name is **arthaX** (user-facing text, titles, UI).
Infrastructure slugs are lowercase `arthax-...` / `arthax...` (repo, domains,
service names, package name `arthax`). Do not rename live projects or live env
vars to match casing; casing is a writing rule, not a rename instruction.

## Registry

| Service | Purpose | Project / resource name | Env var names (names only) | Where the secret lives | Prod / staging notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Supabase (prod) | Postgres, Auth, RLS, Realtime, Storage | `arthaX`, ap-south-1 | `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` (canonical), `NEXT_PUBLIC_SUPABASE_ANON_KEY` (deprecated alias), `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_JWT_SECRET`; GitHub-only: `SUPABASE_ACCESS_TOKEN`, `SUPABASE_DB_PASSWORD`, `SUPABASE_PROJECT_ID` | Vercel env (app), GitHub secrets (migrations/backup workflows), Windows `.env.local` (local dev) | Production. `supabase/migrations/` (77 migrations) is the schema source of truth; root `supabase_schema.sql` is a legacy consolidated snapshot still read by tests. Local CLI config: `supabase/config.toml`, `project_id = "arthaX"`. |
| Supabase (staging) | Isolated test database/auth for E2E and QA | `arthaX-staging`, ap-south-1, free | `STAGING_SUPABASE_URL`, `STAGING_SUPABASE_ANON_KEY`, `STAGING_USER_A_EMAIL`, `STAGING_USER_A_PASSWORD`, `STAGING_USER_B_EMAIL`, `STAGING_USER_B_PASSWORD`, `CONFIRM_DISTINCT_STAGING_PROJECT` | GitHub secrets (CI: `ci.yml` references the six `STAGING_*` names), Windows `.env.local` (local staging runs) | Staging only. Dedicated project, never production values. See the staging warning in `.env.example`. |
| Vercel | Next.js web app, API routes, cron schedules, Python serverless (`/api/py`) | `arthax.technosaran.me`, region `bom1` (from `vercel.json`) | Most app vars from `.env.example`, incl. `NEXT_PUBLIC_APP_URL`, `ENCRYPTION_MASTER_KEY`, `ADMIN_API_KEY`, `ADMIN_USER_ID`, `CRON_SECRET`, `OAUTH_STATE_SECRET`, `OAUTH_ALLOWED_ORIGINS`, `MCP_API_KEY`, `MCP_TOKEN_SECRET`, `MCP_ALLOWED_ORIGINS`, `MCP_ADMIN_ALLOWED_USER_IDS`, `VERCEL_AUTOMATION_BYPASS_SECRET` | Vercel project env vars; mirrored names (not values) in `.env.example`; local copies in Windows `.env.local` | Production. `vercel.json` rewrites `/api/py/(.*)` to `api/index.py` and defines the cron schedules. Dashboard env state was not re-verified in Batch 1; treat this row as the expected home, and verify names in the dashboard before any rename. |
| GitHub | Source, CI, scheduled workflows | `technosaran/arthaX`, 5 workflows: `ci.yml`, `production_smoke_check.yml`, `supabase_backup.yml`, `supabase_migrations.yml`, `zerodha_auto_sync.yml` | Secret/var names referenced by workflows: `STAGING_SUPABASE_URL`, `STAGING_SUPABASE_ANON_KEY`, `STAGING_USER_A_EMAIL`, `STAGING_USER_A_PASSWORD`, `STAGING_USER_B_EMAIL`, `STAGING_USER_B_PASSWORD`, `CRON_SECRET`, `BACKUP_ENCRYPTION_PASSPHRASE`, `SUPABASE_ACCESS_TOKEN`, `SUPABASE_DB_PASSWORD`, `SUPABASE_PROJECT_ID`, `ENCRYPTION_MASTER_KEY`, `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `ZERODHA_API_KEY`, `ZERODHA_API_SECRET`, `ZERODHA_AUTHORIZED_USER_ID`, `ZERODHA_PASSWORD`, `ZERODHA_TOTP_SECRET`, `ZERODHA_USER_ID` | GitHub Actions secrets/variables | CI uses staging Supabase names; backup/migration/Zerodha workflows use production names. Never point a staging job at production secrets. |
| Google Cloud | OAuth + Gmail statement ingestion | Project `arthax-514610`; OAuth brand verified, `gmail.readonly` sensitive-scope review pending | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `OAUTH_STATE_SECRET`, `OAUTH_ALLOWED_ORIGINS` | Vercel env, Windows `.env.local`; client created in Google Cloud Console | Production. Redirect URI is under `/api/v1/integrations/gmail/callback` on the app domain. Do not rename the live project or client. |
| Gemini | AI parsing / PDF fallback, insights | Google AI (Gemini API) | `GEMINI_API_KEY`, `GEMINI_MODEL` | Vercel env, Windows `.env.local` | Production. |
| Zerodha Kite | Broker portfolio sync (automated login + holdings) | Kite Connect app | `ZERODHA_API_KEY`, `ZERODHA_API_SECRET`, `ZERODHA_USER_ID`, `ZERODHA_PASSWORD`, `ZERODHA_TOTP_SECRET`, `ZERODHA_AUTHORIZED_USER_ID` | Vercel env, GitHub secrets (`zerodha_auto_sync.yml`), Windows `.env.local` | Production only. `ZERODHA_AUTHORIZED_USER_ID` is the owner restriction for automated sync; it may hold a comma-separated list in cron code. Never use production broker credentials in staging. |
| Upstash Redis | Distributed rate limiting, idempotency, caching | Upstash Redis (REST) | `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | Vercel env, Windows `.env.local` | Production. Shared by the Next.js app and the Python engine. |
| Sentry | Error tracking / observability | Sentry project (org/project names via env) | `NEXT_PUBLIC_SENTRY_DSN`, `SENTRY_DSN`, `SENTRY_ORG`, `SENTRY_PROJECT` | Vercel env, Windows `.env.local` | Production. DSNs are identifiers, but still keep values out of committed docs. |
| Resend | Transactional email alerts and digest | Resend | `RESEND_API_KEY`, `RESEND_FROM_EMAIL` | Vercel env, Windows `.env.local` | Production. |
| Telegram | Bot webhook for conversational logging/queries | Telegram bot | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_USERNAME`, `TELEGRAM_WEBHOOK_SECRET`, `TELEGRAM_AUTHORIZED_USER_ID` | Vercel env, Windows `.env.local` | Production. `TELEGRAM_AUTHORIZED_USER_ID` binds the bot to the owner account. |
| logos.dev | Brand/asset logos | logos.dev | `NEXT_PUBLIC_LOGOS_DEV_API_KEY` | Vercel env, Windows `.env.local` | Production, optional. Public (`NEXT_PUBLIC_`) key by design. |
| Namecheap | Domain registrar / DNS | `technosaran.me`, auto-renew OFF, expires 9 Oct 2027 | (none in repo) | Namecheap account only; no repo secret | Production domain. Auto-renew is OFF — renew manually before 9 Oct 2027 or the domain (and `arthax.technosaran.me`) lapses. |
| Expo mobile | React Native mobile app in `mobile/` | Expo app (`mobile/app.json`, `mobile/eas.json`) | `EXPO_PUBLIC_SUPABASE_URL`, `EXPO_PUBLIC_SUPABASE_ANON_KEY`, `EXPO_PUBLIC_API_URL` | `mobile/.env` / EAS env (names mirrored in root `.env.example` section 15) | Production backend by default (`EXPO_PUBLIC_API_URL` falls back to the Vercel origin in code). Mobile still uses the `ANON_KEY` naming; see canonical-names note below. |
| MCP server (internal) | Model Context Protocol tools over the arthaX account | `src/mcp/`, HTTP route `/api/v1/mcp` | `MCP_API_KEY` (canonical static bearer), `ARTHAX_MCP_KEY` (deprecated alias), `MCP_TOKEN_SECRET` (distinct: personal-token signing), `ARTHAX_USER_ID`, `MCP_ADMIN_ALLOWED_USER_IDS`, `MCP_ALLOWED_ORIGINS`, `MCP_HOST`, `MCP_PORT` | Vercel env (route), MCP client config + Windows `.env.local` (local stdio/HTTP server) | Production. See canonical-names section — the three key names are not all the same thing. |

## Canonical env names vs deprecated aliases

Decided from code usage in Batch 1 (tracked-file counts, word matches).
Batch 1 is docs-only: no live env var is renamed in Vercel or
GitHub, and no code fallback is removed yet.

Batch 2 status (verified by grep over `src/`, no code change needed):
every `src/` reader already resolves the canonical name first with the
deprecated alias as fallback — `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
NEXT_PUBLIC_SUPABASE_ANON_KEY` (7 readers) and `MCP_API_KEY || ARTHAX_MCP_KEY`
(`src/mcp/httpServer.ts`; `src/lib/backend/mcpRouteAuth.ts` accepts either,
canonical listed first). `MCP_TOKEN_SECRET` remains distinct and untouched.
Fallbacks stay until the canonical names are confirmed set in Vercel,
GitHub, and local env; only then remove the alias reads.
(The external Python backend URL vars were removed entirely: production
Python runs on Vercel at `/api/py`, local dev uses `127.0.0.1:8000`.)
The `src/utils/crypto.ts` -> `src/utils/encryption.ts` rename was NOT done
in Batch 2: the file is AES-256-GCM encryption, but importers include
`scripts/zerodhaAutoSync.ts` (outside `src/`/`tests/`) and files under
active parallel edit, so it waits for a clean tree.

| Canonical name | Deprecated alias / related names | Evidence and decision |
| :--- | :--- | :--- |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | `NEXT_PUBLIC_SUPABASE_ANON_KEY` (deprecated alias, fallback only) | Publishable is Supabase's current naming for the public key. Code already prefers it: every `src/` reader resolves `PUBLISHABLE \|\| ANON` (`src/utils/supabase/client.ts`, `middleware.ts`, `admin.ts`, `src/utils/auth.ts`, `src/mcp/config.ts`, auth callback, MCP route). Tracked files: ANON 16 (incl. docs, tests, `ci.yml`), PUBLISHABLE 10. Canonical = PUBLISHABLE despite the higher legacy count, because precedence and vendor naming already point that way. Batch 2 plan: confirm PUBLISHABLE is set in Vercel, CI, and local env first; keep the ANON fallback for one release; then remove ANON reads and update docs/tests/CI. Mobile `EXPO_PUBLIC_SUPABASE_ANON_KEY` is a separate Expo-scoped name and stays until a mobile-specific change adds a publishable variant. |
| `MCP_API_KEY` | `ARTHAX_MCP_KEY` (deprecated alias, same purpose) | Both are the static bearer key for the MCP HTTP server/route: `src/mcp/httpServer.ts` resolves `MCP_API_KEY \|\| ARTHAX_MCP_KEY`, and `src/lib/backend/mcpRouteAuth.ts` accepts either. Tracked files: MCP_API_KEY 7, ARTHAX_MCP_KEY 3. Canonical = MCP_API_KEY. Batch 2 plan: confirm MCP_API_KEY is set wherever the MCP route/server runs, then drop the alias. |
| `MCP_TOKEN_SECRET` (keep, distinct) | — do not merge with the two names above | Different purpose: HMAC signing secret for personal `ax_mcp_` bearer tokens in `src/utils/mcpAuth.ts` (HKDF-derived signing key; falls back to `ENCRYPTION_MASTER_KEY`, then `OAUTH_STATE_SECRET`). Rotating or removing it invalidates issued personal tokens. Keep it dedicated and separate from `MCP_API_KEY`. |
| Authorized-user vars (keep distinct) | `ADMIN_USER_ID`, `ZERODHA_AUTHORIZED_USER_ID`, `TELEGRAM_AUTHORIZED_USER_ID`, `ARTHAX_USER_ID`, `MCP_ADMIN_ALLOWED_USER_IDS` | These are per-integration owner bindings, not aliases of one another: `ADMIN_USER_ID` gates admin routes (Next.js and Python `calculation_engine/api/auth.py`); `ZERODHA_AUTHORIZED_USER_ID` restricts automated broker sync to the owner; `TELEGRAM_AUTHORIZED_USER_ID` binds the Telegram webhook to the owner account; `ARTHAX_USER_ID` is the account identity in MCP client config (shown to the user in Settings > Integrations); `MCP_ADMIN_ALLOWED_USER_IDS` is the allowlist for admin `X-User-Id` overrides. Caution: `mcpRouteAuth.ts` falls back `TELEGRAM \|\| ZERODHA` (first entry) to resolve the MCP user when no explicit identity is present — set each var explicitly instead of relying on that chain. |
| Origins vars (keep distinct) | `ALLOWED_ORIGINS`, `OAUTH_ALLOWED_ORIGINS`, `MCP_ALLOWED_ORIGINS` | Different scopes, not aliases: `ALLOWED_ORIGINS` is the Python FastAPI CORS allowlist (`api/index.py`); `OAUTH_ALLOWED_ORIGINS` extends the OAuth redirect/origin allowlist (`src/utils/oauthSecurity.ts`, on top of app/Vercel origins); `MCP_ALLOWED_ORIGINS` is the MCP HTTP/route CORS allowlist (`src/mcp/httpServer.ts`, `src/lib/backend/mcpRouteAuth.ts`). Setting one does not configure the others. |

## Python entrypoints

| Path | What it is | Referenced by |
| :--- | :--- | :--- |
| `api/index.py` | The canonical FastAPI application (`app`): analytics, tax engine, OCR/statement parsing routes under `/api/py/*`, CORS via `ALLOWED_ORIGINS`, JWT/internal-key auth. | `vercel.json` (rewrite `/api/py/(.*)` → `/api/index.py`, function `maxDuration` 60) in production; local dev via `python_service/main.py`. |
| `python_service/main.py` | Local/container runner only: re-exports `app` from `api.index`, resolves host/port/reload (`PYTHON_SERVICE_HOST`, `PYTHON_SERVICE_PORT`, `PYTHON_SERVICE_RELOAD`), and runs startup env-alignment checks. Not a second implementation. | Local dev only (`dev:py` script). |
| `calculation_engine/` | The library the FastAPI app imports: `modules/` (budget, tax, portfolio, F&O, goals, … engines), `bank_ingestion/` and `investment_ingestion/` parsers, `intelligence/`, `core/`, `api/` (auth, rate limit, routes, Sentry init), `audit/`, and `testing/`. | Imported by `api/index.py` on Vercel and locally. |

In short: one FastAPI app (`api/index.py`), one thin runner
(`python_service/main.py`), one engine library (`calculation_engine/`).
Production traffic goes Next.js → Vercel `/api/py` (`api/index.py`);
local dev traffic goes to the local runner on `127.0.0.1:8000`.

## Staging rules

- Staging uses the dedicated `arthaX-staging` Supabase project only.
  Never put production Supabase, Zerodha, or other production values into
  `STAGING_*` variables, in GitHub secrets or in Windows `.env.local`.
- `CONFIRM_DISTINCT_STAGING_PROJECT` is the explicit confirmation flag that
  the staging project is distinct from production; staging tooling should
  refuse to run against production-looking configuration without it.
- Test users A and B (`STAGING_USER_A_*`, `STAGING_USER_B_*`) exist only in
  the staging project, for tenant-isolation E2E checks in CI.
