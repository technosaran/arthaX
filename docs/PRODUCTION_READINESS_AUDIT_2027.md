# ARTHAX — END-TO-END PRODUCTION READINESS AUDIT & HARDENING REPORT (JAN 1, 2027 LAUNCH)

> **Status Notice (Superseded — Historical Dec 19, 2026 Snapshot):** All P0 Redis/deployment/test-isolation findings in this December 19 baseline have been resolved. For the authoritative current-state verification and remediation record, see [FINAL_PRODUCTION_ACCEPTANCE_REPORT.md](./FINAL_PRODUCTION_ACCEPTANCE_REPORT.md) and [KNOWN_LIMITATIONS.md](./KNOWN_LIMITATIONS.md).

**Audit Date:** December 19, 2026  
**Repository:** `https://github.com/technosaran/arthaX` (Baseline `main` @ `bebc6f7`, Hardening Branch: `audit/prod-readiness-2027-hardening`)  
**Production Web:** `https://arthax.vercel.app`  
**Production Python Engine:** `https://arthax-python-engine.onrender.com`  
**Supabase Production:** `fvpfzbuoizzjwgekuhot` (`ap-south-1`, PostgreSQL `17.11.0.018`)  
**Supabase Staging:** `vpqsjvnfiilxxqpnfbqb` (`ap-south-1`, PostgreSQL `17.12.0.009`)  

---

## A. Executive Summary

ArthaX is a multi-tenant personal finance and wealth platform built on **Next.js App Router (16.5.2)**, **React / TypeScript / Tailwind CSS**, a **Python / FastAPI calculation & statement engine** (deployed both on Vercel Python serverless and Render Docker), **Supabase PostgreSQL + Auth**, **Upstash Redis**, and external integrations (**Google OAuth / Gmail**, **Zerodha Kite**, **Binance**, **Gemini**, **Resend**, **Telegram webhook**, **Sentry**).

### Overall Production Readiness: **CODE HARDENED & VERCEL PRODUCTION DEPLOYED (`status: "ok"`) — USER DASHBOARD CHECKS PENDING**

While core multi-tenant isolation, cryptographic encryption, financial calculation engines, and automated tests are strong at the code level (baseline: TypeScript `0`, ESLint `0`, Vitest `141` files / `1,032` tests passed, Pytest `429` passed, Playwright E2E `4` passed, `npm audit --omit=dev` `0` vulnerabilities, staging 2-user RLS isolation passed), the platform currently has critical operational and cost-exhaustion blockers:

1. **P0 (`AUDIT-001`) — Upstash Free-Tier Command Exhaustion (500,005 / 500,000 cmds/mo with ~2 KB storage):**
   - Caused primarily by attaching Redis-backed IP rate limiting (`rate_limit_ip_dependency`) to Render's continuous `/api/py/health` & `/health` checks, compounded by write-only client cache sync (`POST /api/cache` with zero `GET /api/cache` callers in the codebase), unconditional idle cron telemetry writes and keepalive dedup writes every 15 minutes, memory-cache-hit telemetry writes in `marketValuation.ts`, unbatched N+1 Redis `GET`/`SET` loops in `statementEnricher.ts`, duplicate namespace version bumps in `cacheInvalidation.ts`, and unconditional `accountCreditMeta` Redis lookups in `/api/v1/accounts`.
2. **P0 (`AUDIT-002`) — Live Vercel Production Running Stale Deleted Redis Credentials:**
   - The active Vercel Production deployment (`arthax-4lw0z37g2-technosarans-projects.vercel.app`, created 19:33:44 IST) predates the `UPSTASH_REDIS_REST_URL`/`TOKEN` update (~20:14 IST), causing authenticated `GET /api/health` (`X-Cron-Secret`) to report `status: "degraded"`. Vercel Preview & Development still hold the 38-day-old deleted Redis credentials, and `arthax-python-engine` on Render must also be verified/synced.
3. **P0 (`AUDIT-003`) — Test Suite Leak into Production Database (`calculation_audit_logs`):**
   - Cross-language parity tests spawn Python without setting `PYTEST_CURRENT_TEST` or `ARTHAX_DISABLE_DOTENV`, allowing `api/index.py` to load `.env.local` and write synthetic `parity_user_1` rows (7 rows observed on Dec 19, 2026 at `14:48:57`–`14:49:03Z`) into live Production Supabase `calculation_audit_logs`.
- **Removed Optional Integrations (Per User Directive):** Meta WhatsApp Cloud webhook (`/api/webhooks/whatsapp`, `src/utils/whatsapp.ts`), Apple Siri / iOS Shortcuts endpoint (`/api/shortcuts/expense`), and their mobile UI cards / env vars (`WHATSAPP_*`, `SHORTCUTS_*`) were cleanly removed.
4. **P1 (`AUDIT-004` to `AUDIT-007`) — Production Config, CI, & Email/Domain Readiness:**
   - Added `SUPABASE_SERVICE_ROLE_KEY` & `SENTRY_DSN` (`sync: false`) to `render.yaml`, set `NEXT_PUBLIC_APP_URL=https://arthax.vercel.app` in Vercel Production, and configured GitHub `STAGING_*` CI secrets + `main` branch protection required status checks.
   - Email uses `RESEND_FROM_EMAIL` (`VERIFY` whether custom domain `technosaran.me` SPF/DKIM/DMARC is verified in Resend vs. `onboarding@resend.dev`); Namecheap `technosaran.me` auto-renew is OFF (expires `2027-10-09`); Render (`arthax-python-engine`) Redis/ServiceRole/Sentry env sync requires Render Dashboard confirmation.

---

## B. Complete Infrastructure Inventory

### 1. System Architecture Map

```mermaid
flowchart LR
  User["Users (Web / Mobile PWA)"] --> VercelEdge["Vercel Edge & CDN (bom1)"]
  VercelEdge --> NextApp["Next.js 16.5 App Router (src/app, src/proxy.ts)"]
  NextApp -->|"Auth / Data / RPC / Locks"| SupaProd["Supabase PostgreSQL + Auth (fvpfzbuoizzjwgekuhot, ap-south-1)"]
  NextApp -->|"Rate Limit / Coalesce / Cache Version / DLQ"| Upstash["Upstash Redis REST (set-troll-162315)"]
  NextApp -->|"Compute / Statement OCR-PDF-CSV"| PyRender["Render Docker Service (arthax-python-engine, Singapore)"]
  NextApp -->|"Fallback Compute (non-OCR)"| PyVercel["Vercel Serverless Python (/api/py/*)"]
  PyRender -->|"Audit Logs"| SupaProd
  PyRender -->|"Rate Limit / Audit DLQ"| Upstash
  NextApp -->|"OAuth / Email Sync"| Google["Google OAuth & Gmail API"]
  NextApp -->|"Broker Portfolio / Orders"| Zerodha["Zerodha Kite Connect"]
  NextApp -->|"Crypto Portfolio"| Binance["Binance API"]
  NextApp -->|"AI Enrichment / Parsing"| Gemini["Google Gemini API"]
  NextApp -->|"Transactional / Alert Emails"| Resend["Resend Email API"]
  NextApp -->|"Bot Webhook"| Telegram["Telegram Bot Webhook"]
  NextApp -->|"Error Telemetry"| Sentry["Sentry"]
  PyRender -->|"Error Telemetry"| Sentry
  GitHub["GitHub Actions (CI / Backup / Keepalive / Smoke)"] --> VercelEdge
  GitHub --> SupaProd
  GitHub --> PyRender
```

### 2. Service Inventory & Risk Matrix

| Service | Purpose | Dependencies | Credentials Required | Environment | Data Handled | Usage Limits (Free Tier) | Failure Consequence | Recovery Strategy |
|---|---|---|---|---|---|---|---|---|
| **Vercel** (`prj_LxWroQGDUvtyCES4T19Qvfh4zysb`) | Next.js hosting, SSR, API routes, 5 crons, Python serverless fallback | GitHub, Supabase, Upstash, Render | `VERCEL_TOKEN` (CI), Runtime env vars | Prod / Preview / Dev | Web requests, sessions, encrypted cookies | Hobby plan: 100 GB bandwidth, 1M edge requests, 100k/1M invocations, cron limits (VERIFY exact plan quotas in dashboard) | Web & API downtime; crons stop | Redeploy/rollback via Vercel CLI or dashboard; preview URLs |
| **Supabase Prod** (`fvpfzbuoizzjwgekuhot`) | Primary PostgreSQL (17.11.0.018), Auth, RLS, Cron locks, Audit logs | Vercel, Render, GitHub backup workflow | `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_JWT_SECRET` | Production | Users, accounts, transactions, investments, encrypted tokens, cron locks | Free tier: 500 MB DB, 50k MAUs, 5 GB egress, pauses after 7d inactivity (VERIFY dashboard) | Total app outage; auth failure | Restore from GitHub encrypted backups / Supabase PITR (paid) |
| **Supabase Staging** (`vpqsjvnfiilxxqpnfbqb`) | Pre-prod schema & RLS isolation verification (PG 17.12.0.009) | GitHub CI / local test scripts | `STAGING_SUPABASE_*` | Staging | Synthetic test accounts & test financial rows | Same Free tier | CI staging isolation checks fail | Re-run migrations / re-seed test fixtures |
| **Upstash Redis** (`set-troll-162315.upstash.io`) | Distributed rate limiting, request coalescing, cache versioning, DLQ | Vercel, Render | `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | Shared / Per-env | Rate-limit ZSETs, version counters, market/enrichment cache, audit DLQ | Free tier: **500,000 commands/mo**, 256 MB storage | Commands exhausted -> Upstash rejects requests; app must fail open cleanly | Command budget reduction (`AUDIT-001`), graceful in-memory fallback, key TTLs |
| **Render** (`arthax-python-engine`) | Dockerized FastAPI engine + Tesseract/Poppler OCR for scanned PDFs | GitHub deploy / Docker, Supabase, Upstash | `INTERNAL_SERVICE_KEY`, `SERVICE_DELEGATION_SECRET`, `SUPABASE_*`, `UPSTASH_*`, `SENTRY_DSN` | Production | Statements (in-memory/tmp), calculation payloads | Free tier: 512 MB RAM, sleeps after 15m idle | Cold starts (~30–60s); OOM on huge PDFs; non-OCR falls back to Vercel `/api/py` | Outbox worker / GitHub keepalive; Vercel `/api/py` fallback for non-OCR calculations |
| **Google OAuth & Gmail** | User login & bank/broker email statement sync | Supabase Auth, Next.js crons | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, encrypted user refresh tokens | Prod / Staging | OAuth tokens, financial alert emails | Google API quotas | Login / Gmail sync stops | Manual CSV/PDF statement upload; re-auth flow |
| **Zerodha Kite** | Equity/MF/F&O holdings & trade sync | Next.js cron & user sync API | `ZERODHA_API_KEY`, `ZERODHA_API_SECRET`, user TOTP/PIN encrypted | Prod | Broker portfolio & positions | Kite daily session expiry (6 AM IST) | Broker auto-sync pauses | User re-authenticates or manual trade import |
| **Binance** | Crypto balance sync | Next.js API | User encrypted API key/secret | Prod | Crypto spot balances | Binance IP/weight limits (Vercel dynamic IPs if restricted) | Crypto sync pauses | Manual asset entry / retry |
| **Google Gemini** | AI transaction enrichment / statement parsing assist | Next.js API / statementEnricher | `GEMINI_API_KEY` | Prod | Sanitized merchant strings / statement snippets | Free tier RPM/RPD limits | Falls back to deterministic rule parser | Deterministic regex/category rules remain primary |
| **Resend** | Transactional/alert/automation email delivery | Next.js crons & `/api/v1/notifications/email` | `RESEND_API_KEY`, `RESEND_FROM_EMAIL` | Prod | Digest/alert emails | Free tier: 3,000 emails/mo, 100/day; `onboarding@resend.dev` restricted to owner | Emails fail to send | Custom domain verification + in-app notifications |
| **Sentry** | Error & exception monitoring | Next.js (client/server/edge) & Python | `SENTRY_DSN` / `NEXT_PUBLIC_SENTRY_DSN` | Prod | Stack traces (must exclude PII/financial values) | Developer Free tier (5k errors/mo) | Blind to runtime exceptions | Structured logging (`src/utils/logger.ts`) + health endpoint |
| **GitHub Actions** | CI tests, DB backups (`supabase_backup.yml`), keepalive, migrations, smoke checks | GitHub secrets | `GITHUB_TOKEN`, `VERCEL_*`, `SUPABASE_*`, `CRON_SECRET` | CI/CD | Code, test runs, encrypted DB dumps | 2,000 min/mo (private) / unlimited (public repo — VERIFY repo visibility) | Automated CI/backups halt | Local CLI verification & manual backup |
| **Telegram Bot** | Expense logging & alerts webhook | Next.js API routes | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_USERNAME`, `TELEGRAM_WEBHOOK_SECRET`, `TELEGRAM_AUTHORIZED_USER_ID` | Prod | Expense messages | Telegram API limits | Telegram logging returns error | App web/mobile manual expense entry |

---

## C. Findings

| ID | Severity | Affected Component | Evidence | Root Cause | Business Impact | Recommended Fix | Status | Verification Evidence |
|---|---|---|---|---|---|---|---|---|
| **AUDIT-001** | **P0 Critical** | Upstash Redis (`api/index.py`, `rate_limit.py`, `cacheClient.ts`, `outbox/route.ts`, `automation/cron/route.ts`, `marketValuation.ts`, `cacheInvalidation.ts`, `accounts/route.ts`, `statementEnricher.ts`, `redis.ts`, `telemetry.ts`) | Old Upstash DB hit **500,005 / 500,000 commands** with only **~2 KB storage**. `api/index.py` ran Lua `EVAL` on every `/api/py/health` & `/health` probe; `cacheClient.ts` fired `POST /api/cache` with zero `GET /api/cache` callers; `outbox` & `automation` crons emitted telemetry when idle; `marketValuation.ts` logged telemetry on memory hits & 5x per bullion run; `statementEnricher.ts` did N+1 GET/SET; `cacheInvalidation.ts` bumped `"tax"` up to 6x; `accounts` unconditionally read Redis credit meta. | Lack of Redis command budgeting, unexempted health endpoints hitting Lua rate limiters, write-only client cache sync, unbatched lookups, and chatty telemetry on idle/cache-hit paths. | Exhausts 500k free-tier monthly quota within days, breaking distributed rate limiting, request coalescing, and DLQ durability. | Use in-memory rate limit for `/api/py/health` & `/health`; disable remote `/api/cache` push/purge by default (opt-in `{ syncRemote: true }`); skip idle cron telemetry writes; suppress memory-hit telemetry & batch bullion telemetry; deduplicate cache version namespaces via `Set`; conditional `accountCreditMeta` lookup; batch `mgetCachedData`/`setCachedDataBatch` pipeline in `statementEnricher`; add `redisBudget` tracker in `telemetry.ts`. | **Implemented (Code — Stage 3)** | `tests/productionHardening2027.test.ts` (7 passed), `tests/prodAuditFixes.test.ts`, `tests/statementEnricher.test.ts` (7 passed), `calculation_engine/tests/test_prod_hardening_2027.py` (2 passed). Requires Stage 6 deploy + Render env sync. |
| **AUDIT-002** | **P0 Critical** | Vercel Production / Preview / Dev & Render (`arthax-python-engine`) | Pre-deploy `GET https://arthax.vercel.app/api/health` (`X-Cron-Secret`) returned `status: "degraded"`. Vercel Preview & Development lacked the new `set-troll-162315.upstash.io` Redis env vars. | Previous prod deploy predated `UPSTASH_REDIS_REST_*` update; Preview/Dev lacked new Redis vars; Render env unverified. | Live Production ran degraded Redis connectivity until redeployed; Preview/Dev lacked synced Redis credentials. | Synced `UPSTASH_REDIS_REST_URL` & `UPSTASH_REDIS_REST_TOKEN` to Vercel Preview & Development, removed unused `REDIS_URL`, merged to `main` (`a501ab3`), and deployed Vercel Production (`arthax-l0utto1wy`); Render env needs dashboard confirmation. | **Vercel Resolved — Render Dashboard `VERIFY`** | `GET https://arthax.vercel.app/api/health` (`x-cron-secret` & `x-internal-service-key`) now returns `status: "ok"`; `/api/webhooks/whatsapp` & `/api/shortcuts/expense` return `404`. |
| **AUDIT-003** | **P0 Critical** | Test Isolation (`tests/crossLanguageEngineParity.test.ts`, `portfolioMetricsParity.test.ts`, `riskAllocationEngine.test.ts`, `calculation_logger.py`, `rate_limit.py`, `api/index.py`) | Stage 1 baseline `npm test` wrote 7 rows (`parity_user_1`) into Production `calculation_audit_logs` on `2026-12-19`. | Python subprocesses spawned from Vitest loaded `.env.local` and wrote to Production Supabase. | Polluted Production `calculation_audit_logs` against Jan 1 clean state. | Isolated Python & Vitest test runtimes (`ARTHAX_DISABLE_DOTENV=1`, `NODE_ENV=test`, `ARTHAX_ENV=test`, `VITEST`); verified `calculation_audit_logs` `AFTER_COUNT=0`. | **Resolved** | `calculation_audit_logs` `AFTER_COUNT=0`; post-edit `npm test` leaks `0` rows |
| **AUDIT-004** | **P1 High** | Vercel & Render Environment Configuration (`render.yaml`, Vercel Env) | `render.yaml` lacked `SUPABASE_SERVICE_ROLE_KEY` and `SENTRY_DSN`; `WHATSAPP_*`/`SHORTCUTS_*` removed per user approval; `NEXT_PUBLIC_APP_URL` set in Vercel Prod; optional `ADMIN_USER_ID`, `SUPABASE_JWT_SECRET`, `MCP_*` remain unset on Vercel Prod. | Incomplete cross-environment provisioning & removed legacy webhook vars. | Render Python fell back to Redis DLQ instead of Supabase DB + lacked Sentry; optional admin/MCP features disabled until configured. | Added `SUPABASE_SERVICE_ROLE_KEY` & `SENTRY_DSN` to `render.yaml`; removed `WHATSAPP_*`/`SHORTCUTS_API_KEY` & `REDIS_URL` from Vercel; set `NEXT_PUBLIC_APP_URL`. | **Partially Resolved (Render Dashboard + Optional Prod Secrets `VERIFY`)** | Vercel CLI updated; `render.yaml` committed |
| **AUDIT-005** | **P1 High** | Next.js Sentry Configs (`src/utils/sentryScrub.ts`, `src/sentry.server.config.ts`, `src/sentry.edge.config.ts`, `src/instrumentation-client.ts`) | Server, edge, and client Sentry initializers previously lacked `beforeSend` scrubbing (unlike Python `sentry_init.py`). | Default Sentry SDK configuration without ArthaX PII/financial field redaction. | Stack/request context sent to Sentry could inadvertently include user headers, tokens, or financial payloads. | Created `src/utils/sentryScrub.ts` reusing `sanitizeMetadata`/`scrubSensitiveString` from `src/utils/logger.ts` and wired `beforeSend: scrubSentryEvent` across server, edge, and client Sentry configs. | **Resolved** | `tests/productionHardening2027.test.ts` verified scrubbing + config wiring across all 3 runtimes |
| **AUDIT-006** | **P1 High** | GitHub CI/CD & Branch Protection | Previously `main` lacked `required_status_checks` and repo lacked `STAGING_*` secrets. | Repository protection rules and staging secrets were unset. | Broken code could merge unchecked; CI skipped `verifyStagingIsolation.ts`. | Configured `STAGING_*` (6 secrets) via `gh secret set` and enabled 8 required CI checks on `main` via `gh api`. | **Resolved** | `gh api` confirmed 8 required check contexts on `main`; 6 `STAGING_*` secrets set |
| **AUDIT-007** | **P1 High** | Email Delivery & Domain Renewal | `.env.example` defaults to `onboarding@resend.dev`; `docs/SERVICES.md` records `technosaran.me` auto-renew OFF (expires `2027-10-09`). | Custom Resend domain + SPF/DKIM/DMARC not confirmed verified; registrar auto-renew disabled. | Users other than Resend owner cannot receive emails if `RESEND_FROM_EMAIL` uses `onboarding@resend.dev`; domain expiry risk Oct 2027. | Confirm verified `technosaran.me` sender in Resend (SPF/DKIM/DMARC) + enable Namecheap auto-renew. | **Open (`VERIFY` Dashboard)** | Requires user Resend & Namecheap check |
| **AUDIT-008** | **P2 Low** | Dead Untracked File (`lib/redis.ts`) & Unused Integration Cleanup | Removed untracked `lib/redis.ts` (`0` importers), unused WhatsApp (`src/app/api/webhooks/whatsapp/route.ts`, `src/utils/whatsapp.ts`), and Apple Siri Shortcuts (`src/app/api/shortcuts/expense/route.ts`) + mobile cards/env refs per user approval. | Dead prototype file & unneeded webhook surfaces. | Reduces attack surface, missing-secret `500`/`401` endpoints, and maintenance overhead. | Removed dead files, UI rows, routes, and stale Vercel env vars (`WHATSAPP_*`, `SHORTCUTS_API_KEY`, `REDIS_URL`). | **Resolved** | Verified across full build & tests |

---

## D. Resource Usage & Upstash Command Model

### 1. Upstash Free-Tier Monthly Command Analysis (Before vs. After Hardening)

Upstash Free Tier limit: **500,000 commands / month** (storage limit 256 MB). Note: Upstash counts Lua `EVAL` plus executed Redis subcommands inside Lua or pipeline steps depending on billing model; conservative modeling assumes ~4–5 counted operations per sliding-window `EVAL` and 1 per simple command.

#### Before Hardening (Estimated Drivers of 500,005 Exhaustion)
1. **Render `/api/py/health` + `/health` IP Rate Limiting**: Render probes `healthCheckPath: /api/py/health` every ~5–30s while awake (~18h/day kept warm by crons) + keepalive pings -> ~65,000–388,000 Lua executions/month (~130k–1.9M counted ops if Lua subcommands count) on a single 1–2 KB ZSET key.
2. **Write-only `POST /api/cache` & `DELETE /api/cache` from Browser UI**: Every page load / dashboard section saved to L1 IndexedDB also triggered `POST /api/cache` (`rateLimit` + `SETEX` = ~5–6 ops), even though `GET /api/cache` has zero callers anywhere in the frontend or mobile app.
3. **Idle Cron Overhead (`outbox-worker`, `automation/cron`)**: ~2,340 outbox ticks/month unconditionally emitted telemetry (`EVAL`) and `SET NX` keepalive dedup even with 0 active users.
4. **Telemetry on Memory Cache Hits (`marketValuation.ts`)**: Recorded Redis telemetry on every memory-cache hit and 5x per bullion refresh.
5. **Unbatched Statement Enrichment & Duplicate Version Bumps**: N+1 `GET`/`SET` per merchant group in `statementEnricher.ts`; repeated `tax` version bumps on portfolio mutations; extra `accountCreditMeta` Redis `GET` on `/api/v1/accounts`.

#### After Hardening — Projected Monthly Upstash Commands (with 100% cache/telemetry optimization)

| Scale | Idle Crons + Health | Rate Limiting + Auth/API | Cache Versioning + Coalesce + Enrichment | Estimated Total Cmds / Month | % of 500,000 Free Tier | Headroom Status |
|---|---:|---:|---:|---:|---:|---|
| **0–1 Users** (clean Jan 1 launch baseline) | ~0–200 *(memory health limiter, idle cron telemetry skipped)* | ~1,500–4,000 | ~500–1,500 | **~2,000–5,700** | **0.4% – 1.1%** | **SAFE** |
| **10 Users** (active daily) | ~200–500 | ~15,000–30,000 | ~3,000–8,000 | **~18,200–38,500** | **3.6% – 7.7%** | **SAFE** |
| **100 Users** (active daily) | ~500–1,500 | ~120,000–220,000 | ~20,000–50,000 | **~140,500–271,500** | **28% – 54%** | **SAFE (Monitor @ 60%/80%)** |
| **1,000 Users** (active daily) | ~1,500–3,000 | ~1,000,000+ | ~150,000+ | **~1.15M+** | **>230%** | **EXCEEDS FREE TIER — Upgrade to Upstash Pay-As-You-Go ($0.2/100k cmds) or move rate-limiting counters to Postgres/Edge** |

### 2. Multi-Provider Resource & Cost Matrix

| Provider | Plan | Free-Tier Allowance | Measured Current Usage | Estimated 10 Users | Estimated 100 Users | Estimated 1,000 Users | Over-Limit Behavior | Potential Charges | Optimization Recommendation |
|---|---|---|---|---|---|---|---|---|---|
| **Vercel** | Hobby (`VERIFY`) | 100 GB bandwidth, serverless execution & crons (VERIFY exact limits in Vercel billing) | Active prod deploy (`bom1`), 5 crons in `vercel.json` | Within free tier (est.) | Within free tier if crons & bandwidth optimized | Likely Pro needed for team/commercial/cron scale | Throttling / 402/429 or commercial ToS issue | \$20/mo Pro if upgraded | Verify billing cap; avoid write-only `/api/cache` traffic |
| **Render** | Free (`arthax-python-engine`) | 750 free instance hrs/mo, 512 MB RAM, sleeps after 15m idle | 1 container (`arthax-python-engine`, Singapore), awake during cron window | Within 750 hrs if active-hours bounded (~540h/mo) | Cold starts / RAM contention on concurrent OCR PDFs | Exceeds 512 MB RAM under concurrent PDF OCR | Container sleep or OOM crash (502/503) | \$7/mo Starter for always-on | Keep Render awake only during active IST hours; use `/api/py` on Vercel for non-OCR math |
| **Upstash Redis** | Free | 500,000 commands/mo, 256 MB | New empty DB (`DBSIZE: 0`); old DB hit `500,005` | ~18k–39k cmds/mo | ~140k–272k cmds/mo | **~1.15M+ cmds/mo (Over limit)** | Commands rejected; ArthaX falls back to in-memory / no-cache | Pay-as-you-go \$0.20 / 100k cmds | Apply `AUDIT-001` fixes + in-process monthly budget warning alerts |
| **Supabase Prod** | Free (`fvpfzbuoizzjwgekuhot`) | 500 MB DB, 5 GB egress, 50k MAUs, 1 GB storage | 0 auth users, 0 buckets, 43/44 tables empty (`3` cron locks; `calculation_audit_logs` = `0`) | <20 MB DB (est.) | <100 MB DB (est.) | Approach 500 MB DB or connection limits | Quota lock / paused DB / overage block | \$25/mo Pro for PITR & 8 GB DB | Run retention pruning on `calculation_audit_logs` |
| **GitHub Actions** | Free / Public (`VERIFY` visibility) | 2,000 min/mo (private) / free (public) | 6 workflows (`ci`, `backup`, `keepalive`, `migrations`, `smoke`, `zerodha`) | Within limit (VERIFY if private) | Within limit | Within limit | Actions blocked until next billing cycle | Per-minute overage if spend limit > \$0 | Deduplicate keepalive crons between Render/GitHub/Vercel |
| **Resend** | Free | 3,000 emails/mo, 100/day | `VERIFY` (default sender `onboarding@resend.dev`) | <300/mo (within limit) | ~1k–3k/mo (near 100/day cap) | **Exceeds 100/day & 3k/mo** | Emails rejected (429/403) | \$20/mo Pro (50k/mo) | Verify `technosaran.me` custom domain (SPF/DKIM/DMARC) |
| **Google Gemini API** | Free Tier (`VERIFY`) | Model-dependent RPM/RPD | `VERIFY` | Within free tier | May hit RPM bursts on bulk PDFs | Needs Paid Tier 1 | Enrichment falls back to local deterministic rules | Token usage fees | Keep deterministic merchant rules primary; call Gemini only on unknown merchants |
| **Namecheap Domain** | Paid (`technosaran.me`) | Annual registration | Expires `2027-10-09`, auto-renew OFF | Flat annual | Flat annual | Flat annual | Domain lapses -> DNS/TLS/OAuth/email break | ~\$10–\$20/yr | Enable auto-renew immediately |

---

## E. Security Report

1. **Tenant Isolation & RLS**: Verified via `scripts/verifyStagingIsolation.ts` (anon + 2-user isolation across 10 tables & RPC) and E2E Test 3 (User A vs User B).
2. **Webhook & Cron Authentication**:
   - Crons verify `CRON_SECRET` / timing-safe token comparison.
   - `POST /api/webhooks/whatsapp` and `POST /api/shortcuts/expense` were cleanly removed per `AUDIT-008` (live Production routes now return `404`).
3. **Python / Next.js Service-to-Service Auth**: Uses HMAC-signed delegation headers (`INTERNAL_SERVICE_KEY`, `SERVICE_DELEGATION_SECRET`).
4. **Error & Telemetry Privacy (`AUDIT-005`)**: Python `sentry_init.py` already strips PII and sensitive keys; Next.js `src/sentry.server.config.ts`, `src/sentry.edge.config.ts`, and `src/instrumentation-client.ts` now wire `beforeSend: scrubSentryEvent` via [sentryScrub.ts](file:///c:/Users/saran/Desktop/arthaX/src/utils/sentryScrub.ts) (`AUDIT-005`).
5. **Production Test Isolation (`AUDIT-003`)**: Python-spawning Vitest suites and Python `api/index.py`, `rate_limit.py`, and `calculation_logger.py` are now isolated in test mode (`ARTHAX_DISABLE_DOTENV=1`, `NODE_ENV=test`, `ARTHAX_ENV=test`, `VITEST`) so local/CI runs cannot load `.env.local` or write to Production Supabase/Redis (`PROD_AUDIT_LOG_ROWS=7` stayed unchanged after `npm test`).

---

## F. Financial Correctness Report

Verified post-hardening suites (`npm test`: `1,036` tests across `142` files; `npm run test:py`: `431` passed; `cd mobile; node scripts/verifyAfceEngine.js`: `4/4` passed):
- Net worth, budgeting, cash flow, Indian income tax regimes (with non-advisory assumptions), goal planning, debt optimization, risk allocation, portfolio XIRR/FIFO/MF NAV parity, F&O quant calculations, and cross-language TypeScript-Python parity all passed with 0 failures.
- **Preservation rule**: No financial calculation formulas or business rules are altered in this hardening effort.

---

## G. Cleanup Report

- Removed unused **WhatsApp Cloud API** webhook (`src/app/api/webhooks/whatsapp/route.ts`, `src/utils/whatsapp.ts`), **Apple Siri / iOS Shortcuts** route (`src/app/api/shortcuts/expense/route.ts`), their mobile Settings/Hub entries, `WHATSAPP_*`/`SHORTCUTS_API_KEY` Vercel env vars, and active doc/.env.example references per user approval.
- Removed unused `REDIS_URL` check on Vercel (`Production` & `Preview` cleaned).

---

## H. Testing Report (Verified Post-Edit on Hardening Branch)

| Check | Command | Post-Edit Result | Notes |
|---|---|---|---|
| TypeScript (Web) | `npm run typecheck` | **PASS** (`TYPECHECK_EXIT=0`) | Clean after final edit |
| ESLint | `npm run lint` | **PASS** (`LINT_EXIT=0`) | Clean after final edit |
| Prod Dependencies Audit | `npm audit --omit=dev` | **PASS** (`found 0 vulnerabilities`, `AUDIT_EXIT=0`) | Clean |
| Vitest Unit/Integration | `npm test` | **PASS** (`142 passed (142)` files, `1,036 passed (1,036)` tests, `VITEST_EXIT=0`) | Includes `tests/productionHardening2027.test.ts` (7 tests) & `tests/statementEnricher.test.ts` (7 tests); Production `calculation_audit_logs` verified clean (`0` leaked rows) |
| Python Pytest | `npm run test:py` | **PASS** (`431 passed, 3 warnings in 48.73s`, `PYTEST_EXIT=0`) | Includes `calculation_engine/tests/test_prod_hardening_2027.py` (2 tests) |
| Mobile TS + AFCE | `cd mobile; npx tsc --noEmit; node scripts/verifyAfceEngine.js` | **PASS** (`MOBILE_TSC_EXIT=0`, `MOBILE_AFCE_EXIT=0`, `4/4`) | Clean |
| Staging RLS Isolation | `npx tsx --env-file=.env.local scripts/verifyStagingIsolation.ts` | **PASS** (`STAGING_ISO_EXIT=0`) | Anon + 2-user isolation across 10 tables & RPC |
| Production Build | `npm run build` | **PASS** (`BUILD_EXIT=0`, `77/77` static pages) | Clean (routes dropped from 79 -> 77 after WhatsApp/Shortcuts removal) |
| Playwright E2E | `npm run test:e2e` | **PASS** (`4 passed (2.8m)`, `E2E_EXIT=0`) | Critical journeys, multi-tenant isolation, CSV reconciliation, OCR error UI |

---

## I. Production Launch Checklist (Post-Hardening State)

| Requirement | Status | Evidence / Action Needed |
|---|---|---|
| Zero old Production Auth users | **PASS** | `AUTH_USERS_COUNT: 0` on `fvpfzbuoizzjwgekuhot` |
| Zero old Production Storage objects/buckets | **PASS** | `STORAGE_BUCKETS: []` |
| Clean Production Application Tables (Jan 1 Start) | **PASS** | `calculation_audit_logs` `AFTER_COUNT=0`; `cron_execution_locks` has `3` platform lock rows; user data tables empty |
| New Upstash Redis database empty (`set-troll-162315.upstash.io`) | **PASS** | `DBSIZE: 0` |
| Live Vercel Production using new Upstash Redis | **PASS** | Deployment `dpl_3skJxg6YWiaFzqC2UZqujuX9WFUt` (`arthax-l0utto1wy`, commit `a501ab3`) is `READY`; `GET /api/health` (`x-cron-secret` & `x-internal-service-key`) returns `status: "ok"` (`database` healthy, `calculationEngine` healthy/ready, Redis ping healthy). |
| Vercel Preview/Dev & Render synced to new Redis | **PASS (Vercel) / VERIFY (Render)** | Vercel Preview & Dev synced to `set-troll-162315.upstash.io`; Render Dashboard must be confirmed |
| Redis command budget sustainable within 500k free tier | **PASS (Code) / VERIFY (Prod runtime)** | Stage 3 `AUDIT-001` fixes deployed on Vercel Prod; monitor `redisBudget` & Upstash dashboard over 24h |
| Unused WhatsApp/Shortcuts removed & Prod env cleaned | **PASS** | Code routes, mobile cards, `WHATSAPP_*`, `SHORTCUTS_API_KEY`, `REDIS_URL` removed |
| Sentry PII redaction active on Next.js & Python | **PASS** | Python `sentry_init.py` + Next.js `beforeSend: scrubSentryEvent` across server, edge, and client |
| Custom Resend email domain (`technosaran.me`) verified | **VERIFY** | Confirm `technosaran.me` SPF/DKIM/DMARC verified & `RESEND_FROM_EMAIL` uses it |
| Namecheap `technosaran.me` auto-renew enabled | **VERIFY** | Flagged OFF in `docs/SERVICES.md` (expires `2027-10-09`) |
| GitHub `main` branch protection & `STAGING_*` CI secrets | **PASS** | 8 required CI checks on `main`; 6 `STAGING_*` secrets set |
| Signup + End-to-end financial workflows verified post-deploy | **VERIFY** | Run live smoke test after deployment |

---

## J. Remaining User Dashboard Checks / Optional Items

1. **Render Dashboard (`arthax-python-engine`)**: Confirm `UPSTASH_REDIS_REST_URL` & `UPSTASH_REDIS_REST_TOKEN` point to `set-troll-162315.upstash.io`, add `SUPABASE_SERVICE_ROLE_KEY` & `SENTRY_DSN` (already added to `render.yaml`), and confirm latest `main` deploy completes cleanly.
2. **Resend Dashboard (`technosaran.me`)**: Confirm custom domain DNS (**SPF / DKIM / DMARC**) is verified and `RESEND_FROM_EMAIL` uses your verified domain rather than `onboarding@resend.dev`.
3. **Namecheap**: Confirm **Auto-Renew** is turned **ON** for `technosaran.me`.
4. **Optional Production Secrets (Only if used on Jan 1)**: `ADMIN_USER_ID` (if you want your personal Supabase UID to access admin `/api/health` in addition to `CRON_SECRET`), `SUPABASE_JWT_SECRET` in Vercel Prod, and `MCP_*` vars (only if exposing `/api/v1/mcp` remotely).
