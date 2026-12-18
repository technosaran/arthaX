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
- **Operational Telemetry (`src/utils/telemetry.ts`, `src/lib/backend/durableTelemetry.ts` & Admin `/api/health`):** Zero-dependency leaf collector tracks per-isolate worker batch latency/outcomes (`batchesTotal`, `claimedTotal`, `completedTotal`, `failedTotal`, `recoveredTotal`, `recentBatches`), statement parser outcomes/latency (`reconciled`, `quarantined`, `failed`, `successRatePercent`), calculation fallback/error rates (`pythonOk`, `tsFallback`, `pythonError4xx`, `failed503`), and market-data provider latency & freshness (`live`, `cached`, `stale`, `unavailable`, `freshRatePercent`). `durableTelemetry.ts` additionally persists cross-instance global counters in Upstash Redis hash `arthax:ops_telemetry:v1` (30-day rolling TTL, 1s bounded timeout). Admin `/api/health` (`X-Admin-Key`) also reports `durableTelemetry` and sampled `job_outbox` queue depth (`queued`, `processing`, `deadLetter`), while `public`, `cron`, and `internal_service` callers remain strictly redacted.
- **PII Scrubbing:** `logger.ts`, `telemetry.ts` (aggregate counters only; zero user IDs, amounts, or narrations), and `sentry_init.py` strip passwords, tokens, bearer strings, JWTs, PANs (`[A-Z]{5}[0-9]{4}[A-Z]`), raw narrations, statement bytes (`content_base64`), and balances (`send_default_pii=False`).
- **OpenTelemetry Status (Evaluated / Deferred):** Standalone OpenTelemetry collectors remain deferred; lightweight in-process telemetry + request/job correlation IDs + Sentry cover operational visibility without collector hosting costs.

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
