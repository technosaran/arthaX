# ArthaX — End-to-End Data Flow Specifications

**Updated:** 2026-12-18  
**Architecture Version:** 3.0.0

---

## 1. Bank Statement Ingestion & Reconciliation Flow (Implemented)

```mermaid
sequenceDiagram
    autonumber
    actor User as Authenticated User
    participant Web as Next.js (/api/v1/statements/upload)
    participant Idem as fn_claim_idempotency_key (DB)
    participant Py as Python FastAPI (/statements/parse)
    participant DB as PostgreSQL (fn_ingest_bank_statement_atomic)
    participant Ledger as canonicalLedgerSync.ts
    participant Cache as Upstash Redis

    User->>Web: Upload PDF/CSV + Password Hint
    Web->>Idem: Claim SHA-256 Request Idempotency Key
    Idem-->>Web: Lock Acquired
    Web->>Py: POST bytes + X-Request-Id + Delegation Token
    Py->>Py: Multi-adapter parse + _score_candidate()
    Py->>Py: validate_statement_math (Opening + Credits - Debits == Closing)
    Py-->>Web: StatementParseResult (import_eligible, tier, transactions)
    Web->>DB: Execute fn_ingest_bank_statement_atomic (Row-Locked + Dedup Hash)
    DB-->>Web: Inserted Canonical IDs + Quarantined Status
    Web->>Ledger: Sync non-transfer items into expenses / income
    Web->>Cache: Invalidate ACCOUNTS, EXPENSES, INCOME, LEDGER, ANALYTICS
    Web-->>User: Ingestion Summary (X-Request-Id preserved)
```

---

## 2. Authoritative Calculation & Fallback Flow (Implemented)

```mermaid
sequenceDiagram
    autonumber
    actor Caller as Web UI / Mobile / API Consumer
    participant BFF as Next.js Calculation Bridge (/api/v1/calculations/[...path])
    participant Py as Python FastAPI AFCE (/api/py/calculations/*)
    participant TS as Embedded TS Engine (embeddedEngine.ts)

    Caller->>BFF: POST inputs + Bearer JWT
    BFF->>Py: Forward payload + HMAC Service Delegation Token + X-Request-Id
    alt Python AFCE Healthy (HTTP 200)
        Py-->>BFF: Result + CalculationMetadata (contract_version=2.0.0, CalculationStatus)
        BFF-->>Caller: Authoritative Response (authoritative_engine="python_afce")
    else Python 4xx Validation Error
        Py-->>BFF: HTTP 401/403/422
        BFF-->>Caller: Propagate 4xx cleanly (Never masked by fallback)
    else Python 5xx/Unreachable & Route in PYTHON_ONLY_POST_ROUTES
        BFF-->>Caller: Fail Closed HTTP 503 SERVICE_UNAVAILABLE
    else Python 5xx/Unreachable & Route Supports Fallback
        BFF->>TS: Execute TS fallback (integer-paise)
        TS-->>BFF: Fallback result + CalculationStatus
        BFF-->>Caller: Tagged Response (_engine="ts_embedded_fallback", contract_version=2.0.0)
    end
```

---

## 3. Google OAuth & Transactional Outbox Sync Flow (Implemented)

```mermaid
sequenceDiagram
    autonumber
    participant Cron as Vercel Cron / Automation Trigger
    participant Lock as cron_execution_locks (DB)
    participant Claim as fn_claim_outbox_jobs (SKIP LOCKED)
    participant Worker as outboxWorker.ts (Concur=6 users, Seq per user)
    participant Ext as Gmail / Zerodha APIs

    Cron->>Lock: claimCronExecution(outbox-worker, lease=300s)
    Lock-->>Cron: Lease Claimed
    Cron->>Claim: Claim batch (maxPerUser=2)
    Claim-->>Cron: Queued / Expired-Lease Jobs
    Worker->>Ext: Execute GMAIL_SYNC / PORTFOLIO_SYNC / RECONCILIATION
    alt Success
        Worker->>Claim: fn_complete_outbox_job(jobId, summary)
    else Recoverable Error
        Worker->>Claim: fn_fail_outbox_job(jobId, err, exponential/custom delay)
    end
```
