# ArthaX — Observability, Error Tracking & Logging Guide

**Last Updated:** 2026-12-20

---

## 1. Cost-Free Telemetry Stack
| Component | Implementation | Free-Tier Configuration | PII & Secret Controls |
|---|---|---|---|
| **Structured Console Logging** | `src/utils/logger.ts` (`logger.{info,warn,error,debug}`) | Vercel / Render stdout collection | `SENSITIVE_KEYS` redacts passwords, tokens, API keys, `narration`, `opening_balance`, `closing_balance`, `ifsc`, `upi_vpa`, `content_base64`. `scrubSensitiveString()` scrubs Bearer tokens, JWTs, Telegram bot tokens, PANs, Aadhaar (with hex/UUID lookaround), emails, and OAuth `code=`/`request_token=` URL params |
| **Error & Trace Monitoring (Next.js)** | `src/sentry.{server,edge}.config.ts`, `src/instrumentation-client.ts`, `src/utils/sentryScrub.ts` | Sentry Developer Free Tier (`tracesSampleRate: 0.1` prod; Session Replay on error only with `maskAllText: true`, `maskAllInputs: true`, `blockAllMedia: true`) | Enforces both `beforeSend: scrubSentryEvent` AND `beforeSendTransaction: scrubSentryEvent` to strip `authorization`, `cookie`, `x-cron-secret`, `user.{email,ip_address,username,phone}`, PANs, JWTs, and URL query tokens |
| **Error Monitoring (FastAPI Python)** | `calculation_engine/api/sentry_init.py` | Sentry Python SDK (`send_default_pii=False`, `max_request_body_size="never"`, `traces_sample_rate` capped `<= 0.2`) | Explicit header, body, and user PII stripping before event transmission |
| **Service Health & Readiness** | `/api/health`, `/api/v1/calculations/health` | Polled by `production_smoke_check.yml` & `render_keepalive.yml` | Returns status, dependency flags, and degraded states without leaking connection strings or credentials |
| **OpenTelemetry Evaluation** | Not installed (`DEFERRED`) | Avoided at current ~10-user scale to prevent extra collector ops cost and bundle weight | `requestId` correlation (`extractRequestId`) + Sentry transactions provide end-to-end debugging across BFF routes and FastAPI |

---

## 2. Audit Trails
- **`financial_audit_logs` & `calculation_audit_logs`**: Tracks sensitive user mutations, calculation runs, and automated actions with Redis-backed DLQ fallback (`calculation_engine/audit/calculation_logger.py`).
- **`transaction_revisions` (`20261218000003` + `20261218000004` + `20261222000001`)**: Strictly append-only database triggers (`pg_advisory_xact_lock` serialized) capturing `ORIGINAL_RECORDED`, `USER_ADJUSTMENT`, `RECLASSIFICATION`, and `DELETION_REVERSAL` events on `expenses` and `income`. Preserved on workspace wipes; removable exclusively by `service_role` during verified GDPR full account deletion (`fn_purge_user_revisions_for_account_deletion`).
