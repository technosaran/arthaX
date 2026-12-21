#!/usr/bin/env bash
# ============================================================================
# ArthaX Automated Backup Decryption, Ephemeral Restore & Integrity Verifier
#
# Usage:
#   BACKUP_ENCRYPTION_PASSPHRASE=... PGHOST=127.0.0.1 PGPORT=54329 \
#   PGUSER=postgres PGPASSWORD=... bash scripts/verifyBackupRestore.sh <enc_file>
#
# Security guarantees:
#   - Never uses `set -x` or echoes passphrases, DB credentials, or row values.
#   - Decrypts strictly inside a chmod 0700 temp directory wiped on EXIT.
#   - Refuses unauthenticated legacy CBC backups (requires AES-256-GCM).
#   - Enforces ON_ERROR_STOP=1 for stubs, schema, data, and verification SQL.
# ============================================================================

set -euo pipefail

ENC_FILE="${1:-}"
SHA256_FILE="${2:-}"

if [ -z "$ENC_FILE" ]; then
  echo "::error::Usage: verifyBackupRestore.sh <encrypted_backup.sql.gz.enc> [sha256_file]" >&2
  exit 1
fi

if [ ! -s "$ENC_FILE" ]; then
  echo "::error::Encrypted backup file is missing or empty: $ENC_FILE" >&2
  exit 1
fi

if [ -z "${BACKUP_ENCRYPTION_PASSPHRASE:-}" ]; then
  echo "::error::BACKUP_ENCRYPTION_PASSPHRASE must be set in environment for restore verification." >&2
  exit 1
fi

if [ -z "$SHA256_FILE" ] && [ -f "${ENC_FILE}.sha256" ]; then
  SHA256_FILE="${ENC_FILE}.sha256"
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
CRYPTO_SCRIPT="$REPO_ROOT/scripts/backupCrypto.mjs"
VERIFY_SQL="$REPO_ROOT/scripts/backupVerify.sql"

if [ ! -f "$CRYPTO_SCRIPT" ] || [ ! -f "$VERIFY_SQL" ]; then
  echo "::error::Missing required backup verification scripts under $REPO_ROOT/scripts/" >&2
  exit 1
fi

PGHOST="${PGHOST:-127.0.0.1}"
PGPORT="${PGPORT:-5432}"
PGUSER="${PGUSER:-postgres}"
TARGET_DB="${PGDATABASE:-arthax_restore_drill}"
export PGHOST PGPORT PGUSER
if [ -n "${PGPASSWORD:-}" ]; then
  export PGPASSWORD
fi

# Strictly validate that ephemeral restore drill never targets production or remote Supabase
node "$REPO_ROOT/scripts/validateRestoreTarget.mjs" --target-env ephemeral --host "$PGHOST"

WORK_DIR="$(mktemp -d)"
chmod 700 "$WORK_DIR"

cleanup() {
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

echo "1. Verifying AEAD ciphertext, SHA-256 checksum, and gzip integrity..."
if [ -n "$SHA256_FILE" ] && [ -f "$SHA256_FILE" ]; then
  node "$CRYPTO_SCRIPT" verify --in "$ENC_FILE" --sha256 "$SHA256_FILE" --verify-gzip
else
  node "$CRYPTO_SCRIPT" verify --in "$ENC_FILE" --verify-gzip
fi

DECRYPTED_GZ="$WORK_DIR/backup.sql.gz"
RESTORE_SQL="$WORK_DIR/restore.sql"

node "$CRYPTO_SCRIPT" decrypt --in "$ENC_FILE" --out "$DECRYPTED_GZ" --verify-gzip >/dev/null
gzip -t "$DECRYPTED_GZ"
gzip -dc "$DECRYPTED_GZ" > "$RESTORE_SQL"

if [ ! -s "$RESTORE_SQL" ]; then
  echo "::error::Decompressed restore SQL file is empty." >&2
  exit 1
fi

ROLES_SQL="$WORK_DIR/roles.sql"
SCHEMA_SQL="$WORK_DIR/schema.sql"
DATA_SQL="$WORK_DIR/data.sql"

if grep -q "^-- ARTHAX_BACKUP_SECTION: SCHEMA$" "$RESTORE_SQL"; then
  awk -v roles="$ROLES_SQL" -v schema="$SCHEMA_SQL" -v data="$DATA_SQL" '
    /^-- ARTHAX_BACKUP_SECTION: ROLES$/  { section="roles";  next }
    /^-- ARTHAX_BACKUP_SECTION: SCHEMA$/ { section="schema"; next }
    /^-- ARTHAX_BACKUP_SECTION: DATA$/   { section="data";   next }
    {
      if (section == "roles")  print > roles;
      else if (section == "schema") print > schema;
      else if (section == "data")   print > data;
    }
  ' "$RESTORE_SQL"
else
  : > "$ROLES_SQL"
  cp "$RESTORE_SQL" "$SCHEMA_SQL"
  : > "$DATA_SQL"
fi

if [ ! -s "$SCHEMA_SQL" ]; then
  echo "::error::Extracted schema dump section is empty." >&2
  exit 1
fi

if ! grep -qi "CREATE TABLE" "$SCHEMA_SQL"; then
  echo "::error::Schema dump does not contain CREATE TABLE statements." >&2
  exit 1
fi
if ! grep -qi "ENABLE ROW LEVEL SECURITY" "$SCHEMA_SQL"; then
  echo "::error::Schema dump does not contain ENABLE ROW LEVEL SECURITY statements." >&2
  exit 1
fi
if ! grep -qi "CREATE POLICY" "$SCHEMA_SQL"; then
  echo "::error::Schema dump does not contain CREATE POLICY statements." >&2
  exit 1
fi
if ! grep -qi "CREATE.*FUNCTION" "$SCHEMA_SQL"; then
  echo "::error::Schema dump does not contain CREATE FUNCTION statements." >&2
  exit 1
fi

echo "2. Preparing isolated ephemeral Postgres database ($TARGET_DB)..."
for attempt in $(seq 1 20); do
  if psql -d postgres -tAc "SELECT 1" >/dev/null 2>&1; then
    break
  fi
  if [ "$attempt" -eq 20 ]; then
    echo "::error::Ephemeral Postgres instance at ${PGHOST}:${PGPORT} did not become ready." >&2
    exit 1
  fi
  sleep 1
done

psql -v ON_ERROR_STOP=1 -d postgres -c "DROP DATABASE IF EXISTS \"$TARGET_DB\";" >/dev/null
psql -v ON_ERROR_STOP=1 -d postgres -c "CREATE DATABASE \"$TARGET_DB\";" >/dev/null

STUBS_SQL="$WORK_DIR/supabase_stubs.sql"
cat > "$STUBS_SQL" <<'EOSQL'
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticator') THEN CREATE ROLE authenticator NOINHERIT NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_admin') THEN CREATE ROLE supabase_admin SUPERUSER; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_auth_admin') THEN CREATE ROLE supabase_auth_admin NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_storage_admin') THEN CREATE ROLE supabase_storage_admin NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_realtime_admin') THEN CREATE ROLE supabase_realtime_admin NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_read_only_user') THEN CREATE ROLE supabase_read_only_user NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_etl_admin') THEN CREATE ROLE supabase_etl_admin NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dashboard_user') THEN CREATE ROLE dashboard_user NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pgbouncer') THEN CREATE ROLE pgbouncer NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pgsodium_keyiduser') THEN CREATE ROLE pgsodium_keyiduser NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pgsodium_keyholder') THEN CREATE ROLE pgsodium_keyholder NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pgsodium_keymaker') THEN CREATE ROLE pgsodium_keymaker NOLOGIN; END IF;
END $$;

CREATE SCHEMA IF NOT EXISTS auth;
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE SCHEMA IF NOT EXISTS graphql;
CREATE SCHEMA IF NOT EXISTS vault;
CREATE TABLE IF NOT EXISTS auth.users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text,
  raw_user_meta_data jsonb DEFAULT '{}'::jsonb,
  email_confirmed_at timestamptz,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
$$;
CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$
  SELECT coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), '');
$$;
CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb);
$$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    CREATE PUBLICATION supabase_realtime;
  END IF;
END $$;
EOSQL

echo "3. Restoring roles, compatibility stubs, schema, and data into isolated DB..."
psql -v ON_ERROR_STOP=1 -d "$TARGET_DB" -f "$STUBS_SQL" >/dev/null

if [ -s "$ROLES_SQL" ]; then
  FILTERED_ROLES="$WORK_DIR/roles_filtered.sql"
  grep -viE '^[[:space:]]*(CREATE|ALTER|DROP)[[:space:]]+ROLE[[:space:]]+"?(postgres|rdsadmin)"?([[:space:];]|$)' "$ROLES_SQL" > "$FILTERED_ROLES" || true
  if [ -s "$FILTERED_ROLES" ]; then
    # Managed Supabase role dumps may contain duplicate role DDL for pre-seeded platform roles
    psql -v ON_ERROR_STOP=0 -d "$TARGET_DB" -f "$FILTERED_ROLES" >/dev/null 2>&1 || true
  fi
fi

AVAIL_EXTS="$(psql -v ON_ERROR_STOP=1 -d "$TARGET_DB" -tAc "SELECT name FROM pg_available_extensions;" | tr '\n' ',')"
SCHEMA_SANITIZED="$WORK_DIR/schema_sanitized.sql"
node - "$SCHEMA_SQL" "$SCHEMA_SANITIZED" "$AVAIL_EXTS" <<'EONODE'
const fs = require("node:fs");
const [inPath, outPath, availCsv] = process.argv.slice(2);
const available = new Set(availCsv.split(",").map((s) => s.trim()).filter(Boolean));
const lines = fs.readFileSync(inPath, "utf8").split(/\r?\n/);
const out = [];
for (const line of lines) {
  const createExt = /^\s*CREATE\s+EXTENSION\s+(?:IF\s+NOT\s+EXISTS\s+)?"?([a-zA-Z0-9_-]+)"?/i.exec(line);
  if (createExt && !available.has(createExt[1])) {
    out.push(`-- [restore-drill skipped unavailable extension] ${line}`);
    continue;
  }
  const commentExt = /^\s*COMMENT\s+ON\s+EXTENSION\s+"?([a-zA-Z0-9_-]+)"?/i.exec(line);
  if (commentExt && !available.has(commentExt[1])) {
    out.push(`-- [restore-drill skipped unavailable extension comment] ${line}`);
    continue;
  }
  const createSchema = /^(\s*CREATE\s+SCHEMA\s+)(?!IF\s+NOT\s+EXISTS\s+)("?(?:public|auth|extensions|graphql|vault)"?.*?;)\s*$/i.exec(line);
  if (createSchema) {
    out.push(`${createSchema[1]}IF NOT EXISTS ${createSchema[2]}`);
    continue;
  }
  out.push(line);
}
fs.writeFileSync(outPath, out.join("\n") + "\n", "utf8");
EONODE

psql -v ON_ERROR_STOP=1 -d "$TARGET_DB" -f "$SCHEMA_SANITIZED" >/dev/null

if [ -s "$DATA_SQL" ]; then
  DATA_SANITIZED="$WORK_DIR/data_sanitized.sql"
  node - "$DATA_SQL" "$DATA_SANITIZED" <<'EONODE_DATA'
const fs = require("node:fs");
const [inPath, outPath] = process.argv.slice(2);
const platformSchemas = new Set([
  "auth",
  "storage",
  "realtime",
  "supabase_functions",
  "supabase_migrations",
  "extensions",
  "vault",
  "graphql",
  "graphql_public",
  "cron",
  "net",
  "pgmq",
  "pgsodium",
  "pgsodium_masks",
  "pgtle",
  "etl",
  "dbdev",
  "pgbouncer",
  "_realtime",
  "_analytics",
  "_supavisor",
]);

const lines = fs.readFileSync(inPath, "utf8").split(/\r?\n/);
const out = [];
let skippingCopy = false;
let skippedPlatformStreams = 0;

for (const line of lines) {
  if (skippingCopy) {
    if (line === "\\.") {
      skippingCopy = false;
    }
    continue;
  }

  const copyMatch = /^\s*COPY\s+(?:"?([a-zA-Z0-9_]+)"?\.)?"?([a-zA-Z0-9_]+)"?\b.*FROM\s+stdin;\s*$/i.exec(line);
  if (copyMatch) {
    const schema = (copyMatch[1] || "public").toLowerCase();
    if (schema !== "public" && platformSchemas.has(schema)) {
      skippingCopy = true;
      skippedPlatformStreams += 1;
      out.push(`-- [restore-drill skipped managed platform schema COPY stream: ${schema}]`);
      continue;
    }
  }

  const setvalMatch = /^\s*SELECT\s+pg_catalog\.setval\(\s*'([^']+)'/i.exec(line);
  if (setvalMatch) {
    const seqParts = setvalMatch[1].replace(/"/g, "").split(".");
    if (seqParts.length >= 2 && platformSchemas.has(seqParts[0].toLowerCase())) {
      out.push(`-- [restore-drill skipped managed platform sequence setval: ${seqParts[0].toLowerCase()}]`);
      continue;
    }
  }

  out.push(line);
}

fs.writeFileSync(outPath, out.join("\n") + "\n", "utf8");
if (skippedPlatformStreams > 0) {
  console.log(`Skipped ${skippedPlatformStreams} managed platform schema COPY stream(s) during ephemeral restore drill.`);
}
EONODE_DATA

  # session_replication_role=replica avoids COPY cycle failures on self-referential FKs
  # (e.g. canonical_transactions.transfer_counterpart_id); FK integrity is re-verified in backupVerify.sql.
  PGOPTIONS="-c session_replication_role=replica -c request.jwt.claim.role=service_role" \
    psql -v ON_ERROR_STOP=1 -d "$TARGET_DB" -f "$DATA_SANITIZED" >/dev/null
fi

echo "4. Executing schema, RLS, SECURITY DEFINER, and integrity verification queries..."
VERIFY_STRICT_FLAG="${BACKUP_VERIFY_STRICT_ALL:-1}"
PGOPTIONS="-c arthax.verify_strict_all=${VERIFY_STRICT_FLAG}" psql -v ON_ERROR_STOP=1 -d "$TARGET_DB" -f "$VERIFY_SQL"

EXPECTED_COUNTS="$WORK_DIR/expected_copy_counts.tsv"
if [ -s "$DATA_SQL" ]; then
  awk '
    /^COPY (public\.|"public"\.)?"?[a-zA-Z0-9_]+"? / {
      tbl = $2
      gsub(/"/, "", tbl)
      sub(/^public\./, "", tbl)
      if (tbl ~ /\./) {
        in_copy = 0
        next
      }
      if (!(tbl in counts)) { order[++n] = tbl; counts[tbl] = 0 }
      in_copy = 1
      next
    }
    in_copy && /^\\\.$/ { in_copy = 0; next }
    in_copy { counts[tbl]++ }
    END {
      for (i = 1; i <= n; i++) {
        t = order[i]
        printf "%s\t%d\n", t, counts[t]
      }
    }
  ' "$DATA_SQL" > "$EXPECTED_COUNTS"

  if [ -s "$EXPECTED_COUNTS" ]; then
    PARITY_TABLES=0
    while IFS=$'\t' read -r tbl expected; do
      [ -z "$tbl" ] && continue
      if [[ ! "$tbl" =~ ^[a-zA-Z0-9_]+$ ]]; then
        echo "::error::Unexpected table identifier in COPY stream: $tbl" >&2
        exit 1
      fi
      actual="$(psql -v ON_ERROR_STOP=1 -d "$TARGET_DB" -tAc "SELECT count(*) FROM public.\"$tbl\";")"
      if [ "$actual" != "$expected" ]; then
        echo "::error::Row-count parity mismatch after restore on public.$tbl (expected=$expected actual=$actual)" >&2
        exit 1
      fi
      PARITY_TABLES=$((PARITY_TABLES + 1))
    done < "$EXPECTED_COUNTS"
    echo "Verified exact zero-PII row-count parity across $PARITY_TABLES COPY table(s)."
  fi
fi

echo "5. Dropping temporary verification database..."
psql -v ON_ERROR_STOP=1 -d postgres -c "DROP DATABASE IF EXISTS \"$TARGET_DB\";" >/dev/null
echo "Backup decryption, isolated restore, and security verification passed."
