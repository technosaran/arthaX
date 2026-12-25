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
- **Encryption (`scripts/backupCrypto.mjs`):** `ARTHAXBK` v2 AEAD envelopes using **AES-256-GCM** with `scrypt` (`N=32768, r=8, p=1`) + `HKDF-SHA256` (`info = "arthax-backup-aes-256-gcm-v2"`), fresh 96-bit nonce, 128-bit auth tag, and AAD-bound header. `BACKUP_ENCRYPTION_PASSPHRASE` is stored strictly in GitHub Actions `production` environment secrets.
- **Zero-Unencrypted-Artifact Rule:** Only `.sql.gz.enc` and `.sha256` files leave the runner (`actions/upload-artifact`).
- **Pre-Upload Restore Verification (`scripts/verifyBackupRestore.sh` + `scripts/backupVerify.sql`):**
  - Every backup run launches an ephemeral `postgres:17-alpine` container (`ephemeral-restore-db`), decrypts into a `0700` temp directory, restores schema (`ON_ERROR_STOP=1`) + data, and verifies:
    - Core public tables exist by default and all `59` migration-managed `public` tables are verified when `BACKUP_VERIFY_STRICT_ALL=1` (e.g., smoke drill `supabase_backup.yml` Run `#11` job `backup-restore-drill-smoke` on `e2e6a71` passed in 31s; historical prod dump drill `50229108602` verified `42/42` pre-Dec-2026 tables).
    - **Unattended Nightly Execution (`production-backup` environment):** Scheduled runs (`schedule` cron) target the dedicated `production-backup` GitHub environment (verified `id: 32110521143` with `protection_rules: []` — no `required_reviewers` gate) so nightly dumps never stall waiting for manual approval. Provision all four secrets (`SUPABASE_ACCESS_TOKEN`, `SUPABASE_PROJECT_ID`, `SUPABASE_DB_PASSWORD`, and `BACKUP_ENCRYPTION_PASSPHRASE`) in `production-backup` (as of `2026-12-25`, only `SUPABASE_PROJECT_ID` is configured in `production-backup`, while `SUPABASE_ACCESS_TOKEN`, `SUPABASE_DB_PASSWORD`, and `BACKUP_ENCRYPTION_PASSPHRASE` remain only in `production`; scheduled run `51693625700` is also queued behind `51209661803` in `supabase-nightly-backup-schedule` until cleared). Failed runs emit explicit `::error::` workflow annotations for alerting.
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
