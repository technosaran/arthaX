# ArthaX — Backup & Disaster Recovery Procedure

**Updated:** 2026-12-25  
**Workflows & Scripts:** `.github/workflows/supabase_backup.yml`, `scripts/backupCrypto.mjs`, `scripts/verifyBackupRestore.sh`, `scripts/backupVerify.sql`  
**Full Technical Spec:** [docs/DISASTER_RECOVERY.md](./DISASTER_RECOVERY.md)

---

## 1. Recovery Objectives & Schedule

- **RPO:** `<= 24 hours` (nightly scheduled run at `20:30 UTC` / `02:00 AM IST` via `.github/workflows/supabase_backup.yml`, 30-day encrypted artifact retention).
- **RTO:** `<= 15 minutes` (Vercel / Render rollback); `<= 1 hour` (database restore from verified encrypted dump).

---

## 2. Cryptographic Format & Automated Verification Drill

- **Dump Scope:** Full logical PostgreSQL dump (`roles` + `schema` + `data`) via `supabase db dump --linked`.
- **Encryption (`scripts/backupCrypto.mjs`):** `ARTHAXBK` v2 AEAD envelopes using **AES-256-GCM** with `scrypt` (`N=32768, r=8, p=1`) + `HKDF-SHA256` (`info = "arthax-backup-aes-256-gcm-v2"`), fresh 96-bit nonce, 128-bit auth tag, and AAD-bound header. `BACKUP_ENCRYPTION_PASSPHRASE` for unattended nightly backups is stored in GitHub Actions `production-backup` environment secrets.
- **Zero-Unencrypted-Artifact Rule:** Only `.sql.gz.enc` and `.sha256` files leave the runner (`actions/upload-artifact`).
- **Pre-Upload Restore Verification (`scripts/verifyBackupRestore.sh` + `scripts/backupVerify.sql`):**
  - Every backup run launches an ephemeral `postgres:17-alpine` container (`ephemeral-restore-db`), decrypts into a `0700` temp directory, restores schema (`ON_ERROR_STOP=1`) + data, and verifies:
    - All `57` migration-managed `public` tables via `BACKUP_VERIFY_STRICT_ALL=1` in both the PR smoke drill and `nightly-db-dump` (with 3-attempt transient CLI retry on `supabase link` and `supabase db dump`).
    - **Unattended Nightly Execution (`production-backup` environment):** Scheduled runs (`schedule` cron) target the dedicated `production-backup` GitHub environment (no `required_reviewers` gate) using the `supabase-backup-v2-schedule` concurrency group (`cancel-in-progress: true` so a stuck run cannot deadlock future nights). **Human Action Required (BLOCKED externally):** Provision `SUPABASE_ACCESS_TOKEN`, `SUPABASE_DB_PASSWORD`, and `BACKUP_ENCRYPTION_PASSPHRASE` alongside `SUPABASE_PROJECT_ID` in `production-backup`, cancel any legacy stalled `schedule` runs (`51209661803`, `51693625700`), and execute a live `workflow_dispatch` on `production-backup` to confirm encrypted artifact creation and isolated restore.
    - **Missed-Schedule & Retention Monitoring (`scripts/checkBackupHealth.mjs`):** Executed daily in `.github/workflows/production_smoke_check.yml` (`actions: read`) to detect >26h since the last successful backup, stalled `waiting`/`pending`/`queued` runs, and missing/expired `supabase-encrypted-backup-*` artifacts. Failed backup runs emit `::error::` annotations and optional webhook/Telegram alerts (`BACKUP_ALERT_WEBHOOK_URL`, `TELEGRAM_BOT_TOKEN` + `BACKUP_ALERT_TELEGRAM_CHAT_ID`).
    - `relrowsecurity = true` on `100%` of `public` tables with `0` `anon`/`public`/`true` policies.
    - All `SECURITY DEFINER` RPCs retain pinned `search_path` and strict execute privileges.
    - Exact per-table `COPY` row-count parity (`RESTORE_VERIFY_OK tables=42 policies=139 secdef_functions=37 total_rows=4866` on pre-Dec-2026 schema in CI run `50229108602`).

---

## 3. Manual Recovery Summary

1. Download verified `supabase-encrypted-backup-<run_id>` (`.sql.gz.enc` + `.sha256`) into a `chmod 0700` working directory.
2. Verify checksum and AEAD tag:
   ```bash
   sha256sum -c arthax_db_backup_<ts>.sql.gz.enc.sha256
   node scripts/backupCrypto.mjs verify --in arthax_db_backup_<ts>.sql.gz.enc --sha256 arthax_db_backup_<ts>.sql.gz.enc.sha256 --verify-gzip
   ```
3. Perform an isolated verification restore against a disposable local/staging `postgres:17-alpine` instance using `bash scripts/verifyBackupRestore.sh ...` before restoring into a target recovery database.
4. Immediately delete decrypted plaintext `.sql.gz`/`.sql` files after restoration completes.
