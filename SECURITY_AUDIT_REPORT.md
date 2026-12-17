# ArthaX Security Audit Report

**Audited Codebase Commit:** `ca7ab65` + branch `fix/remaining-priorities-20261217`  

---

## 1. Security Posture Verification Summary

| Control Domain | Verified Evidence |
|---|---|
| **Authentication & Session Handling** | Next.js `createApiRoute` (`src/lib/backend/routeHandler.ts:85`) defaults `auth: "required"`; `src/utils/auth.ts` verifies Supabase JWKS (`ES256`/`RS256`) with `getClaims()`, enforces `role === "authenticated"` & rejects anonymous/placeholder users; live unauthenticated `GET https://arthax.vercel.app/api/v1/accounts` returned `401`. |
| **PostgreSQL RLS & Two-User Isolation** | Verified across all migrations in PGlite via `tests/multiTenantRlsComprehensive.test.ts` (2 separate users `USER_A` & `USER_B` across 9 core tables), `tests/securityAudit20261214.test.ts`, `tests/securityRemediationDb.test.ts`, and `tests/sqlFunctionSecurity.test.ts`. Zero `TO anon USING (true)` policies. |
| **Security Headers & CSP** | Verified live on `https://arthax.vercel.app`: per-request nonce `Content-Security-Policy` (`script-src 'self' 'nonce-...' 'strict-dynamic'`, `object-src 'none'`, `frame-ancestors 'none'`), `Strict-Transport-Security: max-age=63072000; includeSubDomains; preload`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy`. |
| **Rate Limiting & Webhook Signatures** | Upstash Redis Lua `EVAL` + memory fallback (`src/utils/rateLimit.ts`); Telegram verifies `X-Telegram-Bot-Api-Secret-Token` fail-closed in prod; WhatsApp enforces Meta `x-hub-signature-256` HMAC-SHA256 fail-closed in prod; Python FastAPI enforces `_preauth_ip_rate_limit_middleware` & `verify_auth_dependency`. |
| **CORS** | `api/index.py:72-124` restricts `allow_origins` in production to trusted ArthaX origins (`https://arthax.vercel.app`, `NEXT_PUBLIC_APP_URL`, `ALLOWED_ORIGINS`). |
| **Secrets & Dependencies** | `npm audit --omit=dev` -> `0 vulnerabilities`; full `git log --all -p` regex scan (`private_key`, `google_api_key`, `stripe_live_key`, `github_token`, `supabase_pat`, `aws_access_key`) -> `0` matches across history; `.gitignore` ignores `.env*`. |

---

## 2. Security Findings

### Finding SEC-01: Pre-Hydration Login `<form>` Lacked `method="post"` (Password Exposure Risk in GET URL)
- **Severity:** P1
- **Exact File & Line Reference:** `src/app/login/LoginClient.tsx:512`
- **Reproduction Steps:** Open `/login`, fill `email` & `password`, click `button[type="submit"]` prior to React hydration -> browser executes default GET `/login?email=...&password=...` (observed directly in initial Playwright E2E run).
- **Actual Impact:** Cleartext password could enter browser history or server access logs under degraded JS load conditions.
- **Recommended Fix:** Explicitly add `method="post"` on `<form method="post" onSubmit={handleAuthSubmit} ...>` cleanly preventing query-string credential serialization.
- **Test Required to Prove Resolution:** Playwright `tests/e2e/core-journeys.spec.ts` verifying clean Sign In & User B signup without credentials in URL (`npm run test:e2e`: **3/3 passing**).
- **Status:** confirmed (fixed on branch `audit/production-readiness-20261217`).

### Finding SEC-02: Missing SSRF URL Guard on Optional `TAX_RULES_FEED_URL` Fetcher
- **Severity:** P2
- **Exact File & Line Reference:** `src/utils/taxAutoUpdater.ts:66-75` (`fetchFromFeedUrl`)
- **Reproduction Steps:** Configure `TAX_RULES_FEED_URL` with `http://169.254.169.254/...` or internal host or 302 redirect target -> prior `fetch(feedUrl)` followed redirects without scheme/IP validation.
- **Actual Impact:** Misconfigured environment variable or compromised feed URL could probe internal metadata/loopback endpoints (`http:` or RFC1918/link-local IPs).
- **Recommended Fix:** Validate URL via `isSafeExternalHttpsUrl` (requiring `https:`, no credentials, rejecting `localhost`, `127.*`, `10.*`, `192.168.*`, `169.254.*`, `172.16-31.*`, IPv6 ULA/link-local, `.local`/`.internal`, and `redirect: "error"`).
- **Test Required to Prove Resolution:** Unit test in Vitest verifying private/HTTP URLs are blocked and return `null`.
- **Status:** confirmed (fixed on branch `audit/production-readiness-20261217`).

### Finding SEC-03: Static HTML/SVG Response Rule in `next.config.ts` Retained `'unsafe-inline'` Script CSP
- **Severity:** P2
- **Exact File & Line Reference:** `next.config.ts:41-54`, `public/offline.html`, `public/offline.js`
- **Reproduction Steps:** Inspect `headers()` rule matching `/:path*\.(html|svg|webmanifest)` prior to `fix/remaining-priorities-20261217` -> `script-src 'self' 'unsafe-inline'` and inline `<script>` / `onclick` in `public/offline.html`.
- **Actual Impact:** Static `.html` assets served from `public/` previously allowed inline scripts rather than strict CSP.
- **Recommended Fix:** Move offline retry handler JS from `public/offline.html` into external `public/offline.js` (`addEventListener`) and tighten `next.config.ts` `Content-Security-Policy` to `script-src 'self'`.
- **Test Required to Prove Resolution:** Assertions in `tests/securityHardening202612.test.ts` verifying strict `script-src 'self'` (no `'unsafe-inline'`) and zero inline `<script>`/`onclick` attributes in `public/offline.html` (**Implemented & Passing**).
- **Status:** confirmed (fixed on branch `fix/remaining-priorities-20261217`).

### Finding SEC-04: Staging Two-User API Isolation (`unverified`) & Icon CDN Redirect Validation
- **Severity:** P1 (Staging Verification) / P2 (Redirect Guard)
- **Exact File & Line Reference:** `src/app/api/v1/crypto/icon/route.ts:57-62`, `scripts/verifyStagingIsolation.ts`, `tests/multiTenantRlsComprehensive.test.ts`, `tests/e2e/core-journeys.spec.ts`
- **Reproduction Steps:** `crypto/icon` previously fetched allowlisted CoinCap/jsDelivr/TrustWallet/Unavatar URLs with `redirect: "follow"`, updated to `redirect: "error"`. Two-user cross-tenant API & DB tests ran cleanly in PGlite (`multiTenantRlsComprehensive.test.ts`) and Playwright mock-backend, while live hosted Supabase RLS runtime against two live accounts remains `unverified` until staging credentials are provided.
- **Actual Impact:** Non-same-origin upstream HTTP redirects from icon CDNs are now rejected fail-closed (`redirect: "error"`); hosted production Supabase runtime relies on verified migration equality until `scripts/verifyStagingIsolation.ts` is executed against a dedicated staging project.
- **Recommended Fix:** Reject redirects via `redirect: "error"` in `src/app/api/v1/crypto/icon/route.ts` and run `npx tsx scripts/verifyStagingIsolation.ts` against a dedicated non-production staging Supabase project.
- **Test Required to Prove Resolution:** `tests/securityHardening202612.test.ts` confirming `redirect: "error"` on `crypto/icon` (**Implemented & Passing**); live staging run of `scripts/verifyStagingIsolation.ts` (**Unverified pending staging credentials**).
- **Status:** fixed (`redirect: "error"` on `fix/remaining-priorities-20261217`) / unverified live (staging test script added).
