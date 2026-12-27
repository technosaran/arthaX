# ArthaX Disaster Recovery & Business Continuity Plan

## 1. Objectives & RTO / RPO Targets
- **Recovery Point Objective (RPO)**: <= 24 Hours (Automated nightly authenticated-encrypted `supabase db dump` via `.github/workflows/supabase_backup.yml` at 02:00 AM IST, pre-upload integrity and isolated restore verification, 30-day artifact retention; Supabase Free plan does not include automated PITR/WAL backups).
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

#### Cryptographic Backup Standard (AES-256-GCM)
- **Protection**: Nightly PostgreSQL logical dumps (`roles` + `schema` + `data`) produced by `.github/workflows/supabase_backup.yml` using `supabase db dump --linked` and encrypted via `scripts/backupCrypto.mjs` with **AES-256-GCM** authenticated encryption (`ARTHAXBK` version 2 envelope):
  - **Key Derivation**: `scrypt` (`N = 32768`, `r = 8`, `p = 1`, random 256-bit salt) followed by `HKDF-SHA256` domain separation (`info = "arthax-backup-aes-256-gcm-v2"`) to derive a 256-bit encryption key from `BACKUP_ENCRYPTION_PASSPHRASE`.
  - **AEAD Binding**: Fresh random 96-bit (`12`-byte) IV/nonce per backup, 128-bit (`16`-byte) GCM authentication tag, and versioned JSON header bound together with the magic/length prefix as GCM Additional Authenticated Data (AAD). Any bit flip, truncation, or header tampering is rejected prior to emitting decrypted output.
  - **Why AES-256-GCM replaced `openssl enc -aes-256-cbc`**: Unauthenticated AES-CBC offers no ciphertext authenticity against tampering or silent corruption (even with an adjacent `.sha256` file, which can be recomputed by an attacker modifying storage artifacts), and OpenSSL's `enc` CLI does not support AEAD modes.

#### Key Management & Secret Hygiene
- `BACKUP_ENCRYPTION_PASSPHRASE` is stored strictly in GitHub Actions `production-backup` (unattended nightly) and `production` environment secrets (`>= 16` non-whitespace characters, non-placeholder, high entropy).
- **Never** pass `BACKUP_ENCRYPTION_PASSPHRASE` on CLI flags, commit it to git, or print it in workflow logs. `scripts/backupCrypto.mjs` reads it strictly from `process.env.BACKUP_ENCRYPTION_PASSPHRASE`.
- **Never** upload unencrypted `.sql` or `.sql.gz` artifacts (`actions/upload-artifact` accepts only `backups/*.sql.gz.enc` and `backups/*.sha256`).
- **Passphrase Rotation**: When rotating `BACKUP_ENCRYPTION_PASSPHRASE` in GitHub Actions `production-backup` / `production` environment secrets, retain the previous passphrase securely in your enterprise secret vault for at least 30 days so existing retention artifacts created prior to rotation remain recoverable until they expire.
- **Local Decryption Hygiene**: Always decrypt inside a `chmod 0700` temporary directory and securely erase (`shred -u` or `rm -f`) decrypted `.sql.gz` and `.sql` files immediately after restoration.

#### Automated Pre-Upload Verification & CI Restore Drill
Before any nightly backup artifact is uploaded by `.github/workflows/supabase_backup.yml`, the workflow enforces:
1. **Dump & Archive Validation**: Verifies non-empty `roles`, `schema`, and `data` dumps, validates critical DDL markers (`CREATE TABLE`, `ENABLE ROW LEVEL SECURITY`, `CREATE POLICY`, `CREATE FUNCTION`), and validates `gzip -t`.
2. **Pre-Upload AEAD Verification**: Computes SHA-256 on the `.sql.gz.enc` file and runs `node scripts/backupCrypto.mjs verify` to validate the SHA-256 checksum, 128-bit GCM auth tag, AAD-bound header, gzip stream decompression, and exact plaintext SHA-256 parity before leaving the staging step.
3. **Isolated Ephemeral Postgres 17 Restore Drill (`scripts/verifyBackupRestore.sh`)**: Spins up an isolated `postgres:17-alpine` service container (`ephemeral-restore-db`), decrypts the `.sql.gz.enc` artifact into a `0700` temp directory, restores roles, Supabase compatibility stubs, schema (`ON_ERROR_STOP=1`), and data (`session_replication_role=replica` + `request.jwt.claim.role=service_role` to safely handle `canonical_transactions.transfer_counterpart_id` cycles and `trg_guard_mf_provenance`), and executes `scripts/backupVerify.sql` + per-table `COPY` row-count parity checks.
   - Verifies all `57` public application and infrastructure tables exist (`user_settings`, `accounts`, `income`, `expenses`, `budgets`, `family_goals`, `fno_positions`, `stock_holdings`, `mutual_fund_holdings`, `investment_statements`, `real_estate_properties`, `insurance_policies`, `retirement_accounts`, `reconciliation_issues`, `investment_journal_entries`, `financial_life_events`, `financial_document_vault`, `transaction_revisions`, `loans`, `fixed_deposits`, `vehicles`, `in_app_notifications`, `notification_preferences`, `ai_copilot_threads`, `ai_copilot_messages`, `job_outbox`, `idempotency_keys`, etc.) with `BACKUP_VERIFY_STRICT_ALL=1`.
   - Verifies `relrowsecurity = true` and active RLS policies on 100% of `public` tables with zero `anon`/`public`/`USING (true)` policies.
   - Verifies critical `SECURITY DEFINER`, ledger, ingestion, wipe, and auth functions (`fn_ingest_bank_statement_atomic`, `fn_ingest_investment_statement_atomic`, `fn_wipe_user_data`, `handle_new_user`, etc.) exist with `search_path` pinned and `PUBLIC`/`anon` execute revoked.
   - Logs only aggregate counts and pass/fail checks—never PII, user IDs, or financial values.
4. **Pull-Request Smoke Drill**: The `backup-restore-drill-smoke` job exercises full migration replay, synthetic non-PII seeding, `pg_dump`, AES-256-GCM encryption, and `scripts/verifyBackupRestore.sh` against `postgres:17-alpine` on backup PRs using a disposable non-production test passphrase.

#### Manual Restore Runbook (v2 AES-256-GCM Backups)
1. Download the latest verified `supabase-encrypted-backup-<run_id>` artifact (`.sql.gz.enc` + `.sha256`) from GitHub Actions into a restricted `0700` directory.
2. Verify artifact integrity and AEAD authentication (export `BACKUP_ENCRYPTION_PASSPHRASE` in your shell without echoing it):
   ```bash
   umask 077
   read -r -s -p "BACKUP_ENCRYPTION_PASSPHRASE: " BACKUP_ENCRYPTION_PASSPHRASE; export BACKUP_ENCRYPTION_PASSPHRASE; echo
   sha256sum -c arthax_db_backup_<ts>.sql.gz.enc.sha256
   node scripts/backupCrypto.mjs inspect --in arthax_db_backup_<ts>.sql.gz.enc
   node scripts/backupCrypto.mjs verify --in arthax_db_backup_<ts>.sql.gz.enc --sha256 arthax_db_backup_<ts>.sql.gz.enc.sha256 --verify-gzip
   ```
3. **Recommended**: Run an isolated local verification drill against a disposable Postgres 17 container first:
   ```bash
   PGHOST=127.0.0.1 PGPORT=54329 PGUSER=postgres PGPASSWORD=local-drill-pass \
     bash scripts/verifyBackupRestore.sh arthax_db_backup_<ts>.sql.gz.enc arthax_db_backup_<ts>.sql.gz.enc.sha256
   ```
4. Decrypt and unpack for target staging/recovery Postgres restoration:
   ```bash
   WORK_DIR="$(mktemp -d)" && chmod 700 "$WORK_DIR"
   node scripts/backupCrypto.mjs decrypt \
     --in arthax_db_backup_<ts>.sql.gz.enc \
     --sha256 arthax_db_backup_<ts>.sql.gz.enc.sha256 \
     --out "$WORK_DIR/restore.sql.gz" \
     --verify-gzip
   gzip -dc "$WORK_DIR/restore.sql.gz" > "$WORK_DIR/restore.sql"
   ```
5. Restore roles, schema, and data into a clean target Supabase/Postgres 17 instance (using `PGOPTIONS="-c session_replication_role=replica -c request.jwt.claim.role=service_role"` when loading the `DATA` section), run `psql -v ON_ERROR_STOP=1 -f scripts/backupVerify.sql`, and immediately shred/remove `$WORK_DIR`:
   ```bash
   shred -u "$WORK_DIR/restore.sql" "$WORK_DIR/restore.sql.gz" 2>/dev/null || rm -rf "$WORK_DIR"
   rmdir "$WORK_DIR" 2>/dev/null || true
   ```

#### Legacy AES-256-CBC Transition Runbook (Historical Backups Only)
Backups created prior to the AES-256-GCM migration used OpenSSL `Salted__` format (`openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt`).
- **Default Protection**: `scripts/backupCrypto.mjs` and `scripts/verifyBackupRestore.sh` **refuse** legacy unauthenticated CBC payloads by default to prevent silent AEAD downgrade attacks.
- **Explicit Legacy Recovery**: When recovering an artifact from the 30-day transition window whose header inspects as `openssl-salted-legacy` (`isLegacyCbc: true`), verify its `.sha256` checksum first and pass `--allow-legacy-cbc` explicitly:
  ```bash
  sha256sum -c arthax_db_backup_<legacy_ts>.sql.gz.enc.sha256
  node scripts/backupCrypto.mjs decrypt \
    --in arthax_db_backup_<legacy_ts>.sql.gz.enc \
    --sha256 arthax_db_backup_<legacy_ts>.sql.gz.enc.sha256 \
    --out "$WORK_DIR/restore.sql.gz" \
    --verify-gzip \
    --allow-legacy-cbc
  ```
  *(OpenSSL fallback equivalent if Node is unavailable on an offline recovery host: `openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -in arthax_db_backup_<legacy_ts>.sql.gz.enc -pass env:BACKUP_ENCRYPTION_PASSPHRASE | gzip -dc > "$WORK_DIR/restore.sql"`.)*
- Once all 30-day legacy artifacts age out of GitHub Actions retention, remove or archive legacy passphrases if rotated.

### 2.3 Redis Cache Outage or Network Partition
- **Impact**: Transient degradation in rate-limiting resolution speed.
- **Mitigation**: All Redis calls in `src/utils/redis.ts` and `src/utils/rateLimit.ts` are wrapped in try/catch blocks with automatic fallback to graceful degradation and local in-memory counters. The application will never throw a 500 error solely because Redis is unreachable.

### 2.4 Broker Token Revocation or Integration Expiration
- **Impact**: Zerodha Kite or Binance sync fails with 401 Unauthorized.
- **Mitigation**:
  1. The automated cron detects expired access tokens and logs an explicit notification.
  2. The frontend Settings -> Integrations panel prompts the user with a one-click re-authorization flow.
  3. Historical transactions and holdings remain intact and are never wiped due to sync failures.
