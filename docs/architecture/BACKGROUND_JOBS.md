# ArthaX — Background Jobs, Outbox & Cron Architecture

**Updated:** 2026-12-18  
**Core Tables:** `public.job_outbox`, `public.idempotency_keys`, `public.cron_execution_locks`, `public.statement_attachment_jobs`, `public.recurring_rules`

---

## 1. Durable Transactional Outbox Lifecycle (Implemented)

```mermaid
stateDiagram-v2
    [*] --> QUEUED: fn_enqueue_outbox_jobs(dedup_key)
    QUEUED --> PROCESSING: fn_claim_outbox_jobs (FOR UPDATE SKIP LOCKED + lease_until)
    PROCESSING --> COMPLETED: fn_complete_outbox_job(result)
    PROCESSING --> QUEUED: fn_recover_stale_outbox_jobs (lease expired & attempts < max)
    PROCESSING --> RETRY_DELAYED: fn_fail_outbox_job(retry_delay_seconds)
    RETRY_DELAYED --> PROCESSING: Scheduled retry due
    PROCESSING --> DEAD_LETTER: max_attempts exceeded (default 5)
```

---

## 2. Execution & Recovery Mechanics

- **Cron Mutual Exclusion (`cronExecution.ts`, `20261217000002`):** Every cron entrypoint (`/api/v1/jobs/outbox`, `/api/v1/automation/cron`, `/api/v1/integrations/gmail/cron`, `/api/v1/integrations/zerodha/cron`) acquires a lease in `cron_execution_locks` via `claimCronExecution()` before executing, preventing overlapping scheduled ticks. All cron routes verify `CRON_SECRET` via `constantTimeCompare` (never trusting spoofable `x-vercel-cron` headers alone).
- **Per-User Ordering + Bounded Cross-User Concurrency (`outboxWorker.ts`):**
  - `fn_recover_stale_outbox_jobs(staleThresholdSeconds=300)` re-queues stalled `PROCESSING` jobs cleanly (propagating failures to `status: "failed"` rather than masking).
  - `fn_claim_outbox_jobs(batchSize<=50, maxPerUser=2, leaseSeconds=260)` claims work safely under `SKIP LOCKED`.
  - `OUTBOX_CONCURRENCY = 6` runs up to 6 users concurrently while executing each user's jobs sequentially inside a `240s` wave budget (`MAX_BATCH_MS = 240_000` within Vercel `maxDuration = 300`).
- **Implemented Handlers:** `GMAIL_SYNC` (respects `429 retryAfterSeconds + 5s` and `passwordRequired` backoff), `PORTFOLIO_SYNC` (`syncAllZerodhaSections`), `RECONCILIATION` (`fn_reconcile_internal_transfers`), plus unimplemented job types failing explicitly rather than silently completing as no-ops (`AUD-06`).
- **Table Pruning (`20261207120000`):** `fn_prune_operational_tables(retention)` periodically cleans expired `idempotency_keys` and completed `job_outbox` records (`scalabilityHardening.test.ts` verified).
- **Technology Decision:** PostgreSQL transactional outbox meets current batch throughput (`1,629.5 ops/s` local PGlite atomic enqueue/update benchmark). Temporal / RabbitMQ / Kafka are **not justified today** and introduce unnecessary operational cost.
