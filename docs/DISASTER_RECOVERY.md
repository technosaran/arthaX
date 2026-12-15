# ArthaX Disaster Recovery & Business Continuity Plan

## 1. Objectives & RTO / RPO Targets
- **Recovery Point Objective (RPO)**: <= 24 Hours (Automated nightly encrypted `supabase db dump` via `.github/workflows/supabase_backup.yml` at 02:00 AM IST, 30-day artifact retention; Supabase Free plan does not include automated PITR/WAL backups).
- **Recovery Time Objective (RTO)**: <= 15 Minutes for web/API tier; <= 1 Hour for database restore from encrypted dump artifact.

---

## 2. Failure Scenarios & Recovery Runbooks

### 2.1 Complete Vercel Outage or Region Disruption
- **Detection**: Sentry health alert or synthetic ping failure.
- **Action**:
  1. Inspect status of secondary Vercel regions (e.g. `sin1` / Singapore).
  2. If primary region `bom1` is degraded, update `vercel.json` regions to `["sin1"]` or failover to Cloudflare Pages / Railway mirror.
  3. Deploy via git push or manual trigger.

### 2.2 Database Corruption or Unintended Record Deletion
- **Protection**: Nightly encrypted PostgreSQL logical dumps (`roles` + `schema` + `data`) produced by `.github/workflows/supabase_backup.yml` using `supabase db dump --linked` and encrypted with AES-256-CBC + PBKDF2 (200,000 iterations) via `BACKUP_ENCRYPTION_PASSPHRASE`.
- **Action (Restore Runbook)**:
  1. Download the latest `supabase-encrypted-backup-<run_id>` artifact (`.sql.gz.enc` + `.sha256`) from GitHub Actions.
  2. Verify integrity: `sha256sum -c arthax_db_backup_*.sql.gz.enc.sha256`.
  3. Decrypt and decompress into an isolated staging/recovery database:
     `openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -in arthax_db_backup_<ts>.sql.gz.enc -pass env:BACKUP_ENCRYPTION_PASSPHRASE | gunzip > restore.sql`
  4. Apply `restore.sql` to a clean target Postgres/Supabase project, verify row counts and RLS policies, then shred `restore.sql` immediately.
  5. **Monthly Restore Drill**: Once per month, decrypt the latest backup artifact and replay into a disposable local Postgres/PGlite or staging DB to verify end-to-end recoverability.

### 2.3 Redis Cache Outage or Network Partition
- **Impact**: Transient degradation in rate-limiting resolution speed.
- **Mitigation**: All Redis calls in `src/utils/redis.ts` and `src/utils/rateLimit.ts` are wrapped in try/catch blocks with automatic fallback to graceful degradation and local in-memory counters. The application will never throw a 500 error solely because Redis is unreachable.

### 2.4 Broker Token Revocation or Integration Expiration
- **Impact**: Zerodha Kite or Binance sync fails with 401 Unauthorized.
- **Mitigation**:
  1. The automated cron detects expired access tokens and logs an explicit notification.
  2. The frontend Settings -> Integrations panel prompts the user with a one-click re-authorization flow.
  3. Historical transactions and holdings remain intact and are never wiped due to sync failures.
