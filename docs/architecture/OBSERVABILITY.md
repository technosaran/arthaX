# ArthaX — Observability, SRE & Failure Recovery Runbooks

**Updated:** 2026-12-18  
**Telemetry Stack:** Structured Privacy-Scrubbed Logger ([logger.ts](file:///c:/Users/saran/Desktop/arthaX/src/utils/logger.ts)), Operational Telemetry Collector ([telemetry.ts](file:///c:/Users/saran/Desktop/arthaX/src/utils/telemetry.ts)), Sentry (`@sentry/nextjs` + [sentry_init.py](file:///c:/Users/saran/Desktop/arthaX/calculation_engine/api/sentry_init.py)), Correlation IDs (`X-Request-Id` & worker `correlationId`), Calculation Audit Trail ([calculation_logger.py](file:///c:/Users/saran/Desktop/arthaX/calculation_engine/audit/calculation_logger.py))

---

## 1. Failure & Degraded-Mode Recovery Flow

```mermaid
flowchart TD
    Req["Incoming API Request + X-Request-Id"] --> HealthCheck{"Dependency Healthy?"}
    HealthCheck -->|"Python Down & Fallback-Capable"| TSFallback["Serve ts_embedded_fallback (authoritative_engine tagged) + WARN log"]
    HealthCheck -->|"Python Down & Core Financial/Parser Route"| FailClosed503["Return HTTP 503 SERVICE_UNAVAILABLE (Never Fake Data)"]
    HealthCheck -->|"Redis Timeout (>1000ms) / Unavailable"| CacheBypass["Market Cache Bypass OR Rate-Limit Fail-Closed on Mutations"]
    HealthCheck -->|"Outbox Job Failure"| DeadLetter["fn_fail_outbox_job (Exponential Backoff -> DEAD_LETTER after max attempts)"]
    HealthCheck -->|"DB Disaster / Corruption"| RestoreDrill["Decrypt ARTHAXBK v2 Backup -> verifyBackupRestore.sh / Controlled Point-in-Time Restore"]
```

---

## 2. Telemetry & Privacy Controls (Implemented)

- **Correlation Propagation:** `extractRequestId()` (`src/utils/apiResponse.ts`) forwards `X-Request-Id` / `x-correlation-id` into Python FastAPI, where `_preauth_ip_rate_limit_middleware` (`api/index.py`) echoes/assigns `X-Request-Id` on every response (including `429`). Background `processOutboxBatch()` binds `correlationId` across batch execution and failure logs.
- **Operational Telemetry (`src/utils/telemetry.ts`, `src/lib/backend/durableTelemetry.ts` & Admin `/api/health`):** Zero-dependency leaf collector tracks per-isolate worker batch latency/outcomes (`batchesTotal`, `claimedTotal`, `completedTotal`, `failedTotal`, `recoveredTotal`, `recentBatches`), statement parser outcomes/latency (`reconciled`, `quarantined`, `failed`, `successRatePercent`), calculation fallback/error rates (`pythonOk`, `tsFallback`, `pythonError4xx`, `failed503`), market-data provider latency & freshness (`live`, `cached`, `stale`, `unavailable`, `freshRatePercent`), and durable delivery health (`durableDelivery`: `attempted`, `succeeded`, `failed`, `dropped`, `lastFailureReason`, `lastFailureAt`). `durableTelemetry.ts` executes atomic Redis Lua `EVAL` (falling back to `pipeline()`/`multi()` or strict sequential `HINCRBY -> HSET -> EXPIRE`) against Upstash Redis hash `arthax:ops_telemetry:v1` with guaranteed 30-day rolling TTL (`2592000s`), Next.js `after()` lifecycle retention for HTTP handlers, bounded 1000ms timeouts, and `flushDurableTelemetry()` for workers/tests.
- **Health-Check Dependency Policy (`src/app/api/health/route.ts`):** Explicitly separates **critical** services (`database`, `calculationEngine`) from **optional** services (`redis`, `telegram`, `geminiAi`). Public `/api/health` returns minimal unauthenticated liveness (`200 ok`) without external fan-out; authenticated callers fail closed (`HTTP 503`, `success: false`, `status: "unhealthy" | "degraded"`) if `database` or `calculationEngine` is unhealthy/unreachable/unconfigured, return `HTTP 200`, `status: "degraded"` when an optional dependency (`redis`) fails while critical services are healthy, and preserve strict redaction (never exposing URLs, credentials, or stack traces).
- **PII Scrubbing:** `logger.ts`, `telemetry.ts` (aggregate counters only; zero user IDs, amounts, or narrations), and `sentry_init.py` strip passwords, tokens, bearer strings, JWTs, PANs (`[A-Z]{5}[0-9]{4}[A-Z]`), raw narrations, statement bytes (`content_base64`), and balances (`send_default_pii=False`).
- **OpenTelemetry Status (Evaluated / Deferred):** Standalone OpenTelemetry collectors remain deferred; lightweight in-process + Redis durable telemetry + request/job correlation IDs + Sentry cover operational visibility without collector hosting costs.

---

## 3. Concise Operational Runbooks

| Incident Scenario | Immediate Detection | Recovery Actions |
|---|---|---|
| **Database Outage / Connection Exhaustion** | `/api/health` degrades; PostgreSQL timeouts in Vercel logs | Check Supabase dashboard & connection pooler metrics; pause non-essential crons; rely on fail-closed `503` without corrupting balances. |
| **Python / Render Service Outage** | `GET /api/v1/calculations/health` reports `fallback_active: true`; Render keepalive warns | Fallback-capable routes serve `ts_embedded_fallback`; check Vercel `/api/py/health` vs `RENDER_BACKEND_URL` env & Render logs; `render_keepalive.yml` probes cold containers. |
| **Redis / Upstash Outage** | `RedisCache` warn logs; mutation routes fail-closed (`503`) | Restore Upstash connectivity / rotate `UPSTASH_REDIS_REST_TOKEN`; quote caches bypass cleanly to upstream fetchers while write rate limits fail safe. |
| **Parser / OCR Failures** | `SCANNED_PDF_OCR_UNAVAILABLE` or `DISCREPANCY` status increase | Inspect `ocr_page_confidences` and `reconciliation_tier`; verify Render Tesseract service health for image PDFs; add anonymized layout case to `test_golden_statements.py`. |
| **Broker / Market-Data API Failures** | `zerodha` `last_sync_status=FAILED` or `isStale=true` | Check Kite daily 6:00 AM IST session reset (`isTokenValidToday`) & TOTP secrets; verify Yahoo/AMFI rate limits (`coalesceInFlight` prevents stampedes). |
| **Backup Restore Verification / DR** | `Nightly Supabase Database Backup` failure alert | Run `scripts/verifyBackupRestore.sh` against an isolated Docker Postgres 17 instance using `ENCRYPTION_MASTER_KEY` / backup key; never run destructive restores against Production. |
| **Encryption-Key Rotation** | Rotating `ENCRYPTION_MASTER_KEY` | Set new `ENCRYPTION_MASTER_KEY` and old key in `ENCRYPTION_MASTER_KEY_PREVIOUS`; run `npx tsx --env-file=.env.local scripts/verifyEncryptionKeyLineage.ts` then `--rotate --confirm-write`; confirm `totalNeedsRotation === 0` before retiring old key. |
