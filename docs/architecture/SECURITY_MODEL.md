# ArthaX — Security Model & Zero-Trust Boundaries

**Updated:** 2026-12-27  
**Authoritative Root Security Spec:** [docs/SECURITY_MODEL.md](../SECURITY_MODEL.md)  
**Verification Evidence:** [SECURITY_AUDIT.md](../audit/SECURITY_AUDIT.md), [securityRemediation.test.ts](file:///c:/Users/saran/Desktop/arthaX/tests/securityRemediation.test.ts), [securityHardening202612.test.ts](file:///c:/Users/saran/Desktop/arthaX/tests/securityHardening202612.test.ts), `calculation_engine/testing/test_security_hardening_202612.py`

---

## 1. Authentication & Authorization Flow

```mermaid
sequenceDiagram
    autonumber
    actor Caller as Browser / Mobile / Bot
    participant Proxy as src/proxy.ts (CSP Nonce)
    participant Auth as getAuthenticatedUser()
    participant Guard as CSRF + RateLimit + Idempotency
    participant Bridge as Python Service Caller
    participant PyAuth as FastAPI auth.py (JWT / HMAC Delegation)
    participant DB as Supabase PostgreSQL (RLS + SECURITY DEFINER)

    Caller->>Proxy: HTTPS Request + Bearer JWT or Cookie
    Proxy->>Auth: Verify Bearer-first precedence (invalid Bearer never falls back to cookie)
    Auth->>Guard: User-scoped Fail-Closed Redis Rate Limit + Origin/Content-Type Check
    alt Python Calculation Needed
        Guard->>Bridge: Sign X-Service-Delegation-Token (HMAC + user_id + TTL<=300s) + X-Internal-Service-Key
        Bridge->>PyAuth: Verify HMAC Delegation & Bind user_id strictly
    end
    Guard->>DB: Execute RLS-enforced SQL / Caller-Bound SECURITY DEFINER RPC (auth.uid() = p_user_id)
```

---

## 2. Defense-in-Depth Controls (Implemented & Verified)

1. **Tenant Isolation & Database Hardening:** Zero permissive `{public}`/`{anon}` RLS policies on Production (`fvpfzbuoizzjwgekuhot`) & Staging (`vpqsjvnfiilxxqpnfbqb`). All `17` `authenticated`-callable `SECURITY DEFINER` RPCs enforce `SET search_path = public, pg_temp`, deny `anon`, and validate `v_caller_role = 'service_role' OR auth.uid()::text = p_user_id`.
2. **Encryption at Rest & Verified Key Lineage (`src/utils/crypto.ts`):** AES-256-GCM versioned envelopes (`enc:v1:...`) with HKDF domain separation (`binance-credentials`, `gmail-tokens`, `statement-passwords`, `broker-credentials`). Live Production inspection (`verifyEncryptionKeyLineage.ts`) verified **12/12** encrypted credential rows on `enc_v1_primary` (`totalNeedsRotation=0`, `legacyKeySafeToRetire=true`).
3. **OAuth & Webhook Security:** Signed HMAC state + timing-safe compare (`constantTimeCompare`) + single-use DB `oauth_state_nonces` + PKCE verifiers for Gmail & Zerodha OAuth (`tests/zerodhaOAuthReplay.test.ts`), webhook secret/signature checks on Telegram & WhatsApp.
4. **CSP, Supply Chain & Backups:** Per-request cryptographic CSP nonces in `src/proxy.ts` (`productionBrowserSourceMaps: false`, `poweredByHeader: false`), `0` npm production vulnerabilities (`npm audit --omit=dev`), and encrypted nightly PostgreSQL backups (`AES-256-GCM` `ARTHAXBK` v2) verified via isolated PG 17 restoration (`supabase_backup.yml`, fail-closed `production-backup` schedule pending owner secret provisioning).
5. **Mobile Secret Storage (`mobile/src/api/supabase.ts`):** Chunked hardware-backed `expo-secure-store` adapter with legacy `AsyncStorage` migration and JS-runtime fallback, plus 15s request abort timeouts (`mobile/src/api/webApiClientCore.ts`).
6. **2026-12-27 API & Python Security Hardening:** Fail-closed Redis JTI replay protection (`calculation_engine/api/auth.py`) and distributed rate limiting (`calculation_engine/api/rate_limit.py`), read-only `GET` guarantees across all 7 audited routes, `DELETE /api/cache` 403 tenant isolation, `content-length > 0` `Content-Type` validation (`415`), durable 6-stage `workspace_wipe_operations` with step-up confirmation, Gmail OAuth fail-closed session binding + `auto_sync_enabled` opt-in (`default false`), and Telegram `/setbudget` family restriction.
