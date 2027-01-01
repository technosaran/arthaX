import { describe, it, expect, afterEach } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { execFileSync, spawnSync } from "node:child_process";
import { PGlite } from "@electric-sql/pglite";
import {
  BACKUP_MAGIC,
  LEGACY_OPENSSL_MAGIC,
  BACKUP_FORMAT_VERSION,
  DEFAULT_LEGACY_PBKDF2_ITERATIONS,
  validatePassphrase,
  isWeakOrPlaceholderPassphrase,
  isLegacyOpenSslCbcPayload,
  inspectBackupBuffer,
  encryptBackupBuffer,
  decryptBackupBuffer,
  decryptBackupWithMetadata,
  encryptBackupFile,
  decryptBackupFile,
  verifyBackupFile,
  verifySha256File,
} from "../scripts/backupCrypto.mjs";
import { evaluateBackupHealth } from "../scripts/checkBackupHealth.mjs";

const TEST_PASSPHRASE = "ArthaX-Test-Backup-Passphrase-2026-Strong!";
const ALT_PASSPHRASE = "ArthaX-Wrong-Backup-Passphrase-9999-Alt!";

function createLegacyOpenSslCbcBuffer(
  plaintext: Buffer,
  passphrase: string,
  iterations: number = DEFAULT_LEGACY_PBKDF2_ITERATIONS
): Buffer {
  const salt = crypto.randomBytes(8);
  const derived = crypto.pbkdf2Sync(Buffer.from(passphrase, "utf8"), salt, iterations, 48, "sha256");
  const key = derived.subarray(0, 32);
  const iv = derived.subarray(32, 48);
  const cipher = crypto.createCipheriv("aes-256-cbc", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([LEGACY_OPENSSL_MAGIC, salt, ciphertext]);
}

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "arthax-backup-test-"));
}

async function createMigratedPgliteDb(): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(`
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF;
    END $$;

    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
        CREATE PUBLICATION supabase_realtime;
      END IF;
    END $$;

    CREATE SCHEMA IF NOT EXISTS auth;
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
  `);

  const migrationsDir = path.join(process.cwd(), "supabase/migrations");
  const migrationFiles = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();

  for (const file of migrationFiles) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
    await db.exec(sql);
  }
  return db;
}

describe("Backup Security, Authenticated Encryption & Recovery Verification", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("1. AES-256-GCM Authenticated Encryption & Envelope Integrity", () => {
    it("encrypts and decrypts compressed SQL dump buffers with versioned ARTHAXBK header, 96-bit IV, and 128-bit auth tag", () => {
      const rawSql = Buffer.from(
        "-- ARTHAX_BACKUP_SECTION: SCHEMA\nCREATE TABLE public.accounts (id uuid PRIMARY KEY);\n",
        "utf8"
      );
      const gzPayload = zlib.gzipSync(rawSql);

      const encA = encryptBackupBuffer(gzPayload, TEST_PASSPHRASE);
      const encB = encryptBackupBuffer(gzPayload, TEST_PASSPHRASE);

      expect(encA.subarray(0, BACKUP_MAGIC.length).equals(BACKUP_MAGIC)).toBe(true);
      expect(encA.equals(encB)).toBe(false); // Fresh random salt & 96-bit IV per run

      const metaA = inspectBackupBuffer(encA);
      const metaB = inspectBackupBuffer(encB);
      expect(metaA.format).toBe("arthax-backup");
      expect(metaA.version).toBe(BACKUP_FORMAT_VERSION);
      expect(metaA.cipher).toBe("aes-256-gcm");
      expect(metaA.kdf).toBe("scrypt-hkdf-sha256");
      expect(metaA.authenticated).toBe(true);
      expect(metaA.isLegacyCbc).toBe(false);
      expect(metaA.tagLength).toBe(16);
      expect(metaA.iv).toHaveLength(24); // 12 bytes (96-bit) hex
      expect(metaA.salt).toHaveLength(64); // 32 bytes (256-bit) hex
      expect(metaA.iv).not.toBe(metaB.iv);
      expect(metaA.salt).not.toBe(metaB.salt);

      const { plaintext, metadata } = decryptBackupWithMetadata(encA, TEST_PASSPHRASE, {
        verifyGzip: true,
      });
      expect(plaintext.equals(gzPayload)).toBe(true);
      expect(zlib.gunzipSync(plaintext).equals(rawSql)).toBe(true);
      expect(metadata.cipher).toBe("aes-256-gcm");
      expect(metadata.authenticated).toBe(true);
    });

    it("supports streaming file encryption, SHA-256 verification, in-memory verification, and CLI round-trip without leaking secrets", async () => {
      const dir = makeTempDir();
      tempDirs.push(dir);

      const sqlText = "-- ARTHAX_BACKUP_SECTION: DATA\nSELECT 'SUPER_SECRET_FINANCIAL_ROW_424242';\n";
      const gzPath = path.join(dir, "backup.sql.gz");
      const encPath = path.join(dir, "backup.sql.gz.enc");
      const shaPath = path.join(dir, "backup.sql.gz.enc.sha256");
      const decPath = path.join(dir, "restored.sql.gz");

      fs.writeFileSync(gzPath, zlib.gzipSync(Buffer.from(sqlText, "utf8")));

      const encRes = await encryptBackupFile(gzPath, encPath, TEST_PASSPHRASE, {
        sha256Path: shaPath,
      });
      expect(encRes.bytesOut).toBeGreaterThan(encRes.bytesIn);
      expect(fs.existsSync(shaPath)).toBe(true);
      await expect(verifySha256File(encPath, shaPath)).resolves.toBe(encRes.sha256);

      const verifyRes = await verifyBackupFile(encPath, TEST_PASSPHRASE, {
        sha256Path: shaPath,
        verifyGzip: true,
      });
      expect(verifyRes.verified).toBe(true);
      expect(verifyRes.compressedBytes).toBe(fs.statSync(gzPath).size);
      expect(verifyRes.decompressedBytes).toBe(Buffer.byteLength(sqlText, "utf8"));

      const decRes = await decryptBackupFile(encPath, decPath, TEST_PASSPHRASE, {
        sha256Path: shaPath,
        verifyGzip: true,
      });
      expect(decRes.sha256Verified).toBe(true);
      expect(zlib.gunzipSync(fs.readFileSync(decPath)).toString("utf8")).toBe(sqlText);

      // CLI end-to-end verification (passphrase strictly via env, never echoed)
      const cliEncPath = path.join(dir, "cli.sql.gz.enc");
      const cliShaPath = path.join(dir, "cli.sql.gz.enc.sha256");
      const cliDecPath = path.join(dir, "cli_restored.sql.gz");
      const cliEnv = {
        ...process.env,
        BACKUP_ENCRYPTION_PASSPHRASE: TEST_PASSPHRASE,
      };

      const cliOut1 = execFileSync(
        process.execPath,
        ["scripts/backupCrypto.mjs", "encrypt", "--in", gzPath, "--out", cliEncPath, "--sha256", cliShaPath],
        { env: cliEnv, encoding: "utf8" }
      );
      const cliOut2 = execFileSync(
        process.execPath,
        [
          "scripts/backupCrypto.mjs",
          "verify",
          "--in",
          cliEncPath,
          "--sha256",
          cliShaPath,
          "--verify-gzip",
          "--compare-with",
          gzPath,
        ],
        { env: cliEnv, encoding: "utf8" }
      );
      const cliOut3 = execFileSync(
        process.execPath,
        [
          "scripts/backupCrypto.mjs",
          "decrypt",
          "--in",
          cliEncPath,
          "--sha256",
          cliShaPath,
          "--out",
          cliDecPath,
          "--verify-gzip",
        ],
        { env: cliEnv, encoding: "utf8" }
      );

      for (const output of [cliOut1, cliOut2, cliOut3]) {
        expect(output).not.toContain(TEST_PASSPHRASE);
        expect(output).not.toContain("SUPER_SECRET_FINANCIAL_ROW_424242");
      }
      expect(fs.readFileSync(cliDecPath).equals(fs.readFileSync(gzPath))).toBe(true);
    });
  });

  describe("2. Tamper, Ciphertext Modification, Wrong Passphrase & Corrupt Payload Rejection", () => {
    it("rejects ciphertext bit-flip, auth tag tampering, IV tampering, header AAD tampering, truncation, and trailing bytes", async () => {
      const payload = zlib.gzipSync(Buffer.from("CREATE TABLE public.test_tbl (id int);", "utf8"));
      const encrypted = encryptBackupBuffer(payload, TEST_PASSPHRASE);
      const headerLen = encrypted.readUInt32BE(BACKUP_MAGIC.length);
      const headerEnd = BACKUP_MAGIC.length + 4 + headerLen;

      // 1. Flip 1 bit in ciphertext
      const tamperedCipher = Buffer.from(encrypted);
      tamperedCipher[headerEnd] ^= 0x01;
      expect(() => decryptBackupBuffer(tamperedCipher, TEST_PASSPHRASE)).toThrow(/authentication or decryption failed/i);

      // 2. Flip 1 bit in trailing 16-byte GCM auth tag
      const tamperedTag = Buffer.from(encrypted);
      tamperedTag[tamperedTag.length - 1] ^= 0x80;
      expect(() => decryptBackupBuffer(tamperedTag, TEST_PASSPHRASE)).toThrow(/authentication or decryption failed/i);

      // 3. Modify JSON header metadata (same byte length, AAD-bound)
      const headerJson = encrypted.subarray(BACKUP_MAGIC.length + 4, headerEnd).toString("utf8");
      const modifiedHeaderJson = headerJson.replace('"gzip"', '"GZIP"');
      expect(modifiedHeaderJson.length).toBe(headerJson.length);
      const tamperedHeader = Buffer.from(encrypted);
      Buffer.from(modifiedHeaderJson, "utf8").copy(tamperedHeader, BACKUP_MAGIC.length + 4);
      expect(() => decryptBackupBuffer(tamperedHeader, TEST_PASSPHRASE)).toThrow(/authentication or decryption failed/i);

      // 4. Truncate 1 byte
      expect(() => decryptBackupBuffer(encrypted.subarray(0, encrypted.length - 1), TEST_PASSPHRASE)).toThrow();

      // 5. Append 1 byte
      expect(() =>
        decryptBackupBuffer(Buffer.concat([encrypted, Buffer.from([0xff])]), TEST_PASSPHRASE)
      ).toThrow();

      // 6. File decryption never writes partial output on tamper failure
      const dir = makeTempDir();
      tempDirs.push(dir);
      const badFile = path.join(dir, "tampered.sql.gz.enc");
      const outFile = path.join(dir, "should_not_exist.sql.gz");
      fs.writeFileSync(badFile, tamperedCipher);
      await expect(decryptBackupFile(badFile, outFile, TEST_PASSPHRASE)).rejects.toThrow(
        /authentication or decryption failed/i
      );
      expect(fs.existsSync(outFile)).toBe(false);
    });

    it("rejects wrong passphrase cleanly on buffer and file operations", async () => {
      const payload = zlib.gzipSync(Buffer.from("SELECT 1;", "utf8"));
      const encrypted = encryptBackupBuffer(payload, TEST_PASSPHRASE);

      expect(() => decryptBackupBuffer(encrypted, ALT_PASSPHRASE)).toThrow(/authentication or decryption failed/i);
      expect(() => decryptBackupBuffer(encrypted, "")).toThrow(/cannot be empty/i);

      const dir = makeTempDir();
      tempDirs.push(dir);
      const encPath = path.join(dir, "wrong_pass.sql.gz.enc");
      const decPath = path.join(dir, "should_not_exist.sql.gz");
      fs.writeFileSync(encPath, encrypted);

      await expect(decryptBackupFile(encPath, decPath, ALT_PASSPHRASE)).rejects.toThrow(
        /authentication or decryption failed/i
      );
      await expect(verifyBackupFile(encPath, ALT_PASSPHRASE)).rejects.toThrow(
        /authentication or decryption failed/i
      );
      expect(fs.existsSync(decPath)).toBe(false);
    });

    it("rejects empty payloads, weak/placeholder passphrases, corrupt headers, and non-gzip payloads", async () => {
      expect(() => encryptBackupBuffer(Buffer.alloc(0), TEST_PASSPHRASE)).toThrow(/empty/i);
      expect(() => decryptBackupBuffer(Buffer.alloc(0), TEST_PASSPHRASE)).toThrow(/empty/i);
      expect(() => inspectBackupBuffer(Buffer.alloc(0))).toThrow(/empty/i);
      expect(() => inspectBackupBuffer(Buffer.from("NOT_ARTHAX_MAGIC_0123456789012345"))).toThrow(
        /magic header/i
      );

      // Corrupt JSON header inside valid ARTHAXBK prefix
      const badJson = Buffer.from("{bad-json", "utf8");
      const badEnvelope = Buffer.alloc(BACKUP_MAGIC.length + 4 + badJson.length + 1 + 16);
      BACKUP_MAGIC.copy(badEnvelope, 0);
      badEnvelope.writeUInt32BE(badJson.length, BACKUP_MAGIC.length);
      badJson.copy(badEnvelope, BACKUP_MAGIC.length + 4);
      expect(() => inspectBackupBuffer(badEnvelope)).toThrow(/invalid JSON/i);

      // Header length exceeds MAX_HEADER_BYTES
      const hugeLen = Buffer.alloc(64);
      BACKUP_MAGIC.copy(hugeLen, 0);
      hugeLen.writeUInt32BE(999999, BACKUP_MAGIC.length);
      expect(() => inspectBackupBuffer(hugeLen)).toThrow(/header length/i);

      // Weak and placeholder passphrases
      for (const badPass of [
        "",
        "short-15-chars!",
        "                ",
        "aaaaaaaaaaaaaaaa",
        "changeme-placeholder-1234",
        "replace_with_backup_secret",
        "your-backup-passphrase-here",
      ]) {
        expect(isWeakOrPlaceholderPassphrase(badPass)).toBe(true);
        expect(() => validatePassphrase(badPass)).toThrow();
        expect(() => encryptBackupBuffer(Buffer.from("data"), badPass)).toThrow();
      }

      // Corrupt gzip payload rejected when verifyGzip: true
      const nonGzipEncrypted = encryptBackupBuffer(Buffer.from("plain-not-gzip-bytes"), TEST_PASSPHRASE);
      expect(() =>
        decryptBackupBuffer(nonGzipEncrypted, TEST_PASSPHRASE, { verifyGzip: true })
      ).toThrow(/failed gzip integrity check/i);

      // SHA-256 mismatch rejected
      const dir = makeTempDir();
      tempDirs.push(dir);
      const gzPath = path.join(dir, "ok.sql.gz");
      const encPath = path.join(dir, "ok.sql.gz.enc");
      const badShaPath = path.join(dir, "bad.sha256");
      fs.writeFileSync(gzPath, zlib.gzipSync(Buffer.from("SELECT 1;", "utf8")));
      await encryptBackupFile(gzPath, encPath, TEST_PASSPHRASE);
      fs.writeFileSync(badShaPath, `${"0".repeat(64)}  ok.sql.gz.enc\n`);
      await expect(verifyBackupFile(encPath, TEST_PASSPHRASE, { sha256Path: badShaPath })).rejects.toThrow(
        /SHA-256 checksum mismatch/i
      );
    });
  });

  describe("3. Legacy OpenSSL AES-256-CBC Backward Compatibility & Anti-Downgrade", () => {
    it("refuses legacy Salted__ CBC backups by default and decrypts only with explicit opt-in", async () => {
      const rawSql = Buffer.from("-- legacy dump\nSELECT 42;\n", "utf8");
      const gzPayload = zlib.gzipSync(rawSql);
      const legacyBuf = createLegacyOpenSslCbcBuffer(gzPayload, TEST_PASSPHRASE);

      expect(isLegacyOpenSslCbcPayload(legacyBuf)).toBe(true);
      expect(inspectBackupBuffer(legacyBuf).isLegacyCbc).toBe(true);
      expect(inspectBackupBuffer(legacyBuf).authenticated).toBe(false);

      // Refused by default to prevent AEAD downgrade
      expect(() => decryptBackupBuffer(legacyBuf, TEST_PASSPHRASE)).toThrow(
        /Refusing unauthenticated legacy AES-256-CBC backup by default/i
      );

      // Allowed with explicit opt-in
      const { plaintext, metadata } = decryptBackupWithMetadata(legacyBuf, TEST_PASSPHRASE, {
        allowLegacyCbc: true,
        verifyGzip: true,
      });
      expect(plaintext.equals(gzPayload)).toBe(true);
      expect(metadata.isLegacyCbc).toBe(true);
      expect(metadata.cipher).toBe("aes-256-cbc");

      // Wrong passphrase fails cleanly
      expect(() =>
        decryptBackupBuffer(legacyBuf, ALT_PASSPHRASE, { allowLegacyCbc: true })
      ).toThrow(/Legacy AES-256-CBC decryption failed/i);

      // File API & verify API anti-downgrade check
      const dir = makeTempDir();
      tempDirs.push(dir);
      const legacyFile = path.join(dir, "legacy.sql.gz.enc");
      const decOut = path.join(dir, "legacy_dec.sql.gz");
      fs.writeFileSync(legacyFile, legacyBuf);

      await expect(verifyBackupFile(legacyFile, TEST_PASSPHRASE)).rejects.toThrow(
        /rejects legacy unauthenticated CBC/i
      );
      await expect(decryptBackupFile(legacyFile, decOut, TEST_PASSPHRASE)).rejects.toThrow(
        /Refusing unauthenticated legacy AES-256-CBC/i
      );
      expect(fs.existsSync(decOut)).toBe(false);

      const legacyRes = await decryptBackupFile(legacyFile, decOut, TEST_PASSPHRASE, {
        allowLegacyCbc: true,
        verifyGzip: true,
      });
      expect(legacyRes.metadata.isLegacyCbc).toBe(true);
      expect(zlib.gunzipSync(fs.readFileSync(decOut)).equals(rawSql)).toBe(true);
    });

    it("interoperates with OpenSSL CLI Salted__ PBKDF2 legacy format when OpenSSL binary is available", () => {
      const opensslCandidates = ["openssl", "C:\\Program Files\\Git\\usr\\bin\\openssl.exe"];
      const opensslExe = opensslCandidates.find(
        (cmd) => spawnSync(cmd, ["version"], { stdio: "ignore" }).status === 0
      );
      if (!opensslExe) return;

      const dir = makeTempDir();
      tempDirs.push(dir);
      const gzPath = path.join(dir, "legacy_cli.sql.gz");
      const encPath = path.join(dir, "legacy_cli.sql.gz.enc");
      const rawSql = Buffer.from("-- openssl compat check\nSELECT 123;\n", "utf8");
      fs.writeFileSync(gzPath, zlib.gzipSync(rawSql));

      execFileSync(
        opensslExe,
        [
          "enc",
          "-aes-256-cbc",
          "-pbkdf2",
          "-iter",
          "200000",
          "-salt",
          "-in",
          gzPath,
          "-out",
          encPath,
          "-pass",
          "env:BACKUP_ENCRYPTION_PASSPHRASE",
        ],
        {
          env: { ...process.env, BACKUP_ENCRYPTION_PASSPHRASE: TEST_PASSPHRASE },
        }
      );

      const encBuf = fs.readFileSync(encPath);
      expect(() => decryptBackupBuffer(encBuf, TEST_PASSPHRASE)).toThrow(/Refusing unauthenticated legacy/i);
      const recovered = decryptBackupBuffer(encBuf, TEST_PASSPHRASE, {
        allowLegacyCbc: true,
        verifyGzip: true,
      });
      expect(zlib.gunzipSync(recovered).equals(rawSql)).toBe(true);
    });
  });

  describe("4. Workflow, Restore Script & Recovery Docs Security Invariants", () => {
    it("enforces AES-256-GCM, pre-upload verification, isolated restore drill, and secret hygiene in supabase_backup.yml", () => {
      const workflowPath = path.join(process.cwd(), ".github/workflows/supabase_backup.yml");
      const yml = fs.readFileSync(workflowPath, "utf8");

      // Validate YAML parses cleanly if PyYAML is available in Python runtime
      const pyCheck = spawnSync(
        "python",
        ["-c", "import yaml, sys; data = yaml.safe_load(open(sys.argv[1], encoding='utf-8')); assert 'jobs' in data", workflowPath],
        { encoding: "utf8" }
      );
      if (pyCheck.status === 0 || (pyCheck.stderr && !pyCheck.stderr.includes("No module named"))) {
        expect(pyCheck.status).toBe(0);
      }

      expect(yml).not.toContain("openssl enc -aes-256-cbc");
      expect(yml).toContain("scripts/backupCrypto.mjs validate-passphrase");
      expect(yml).toContain("scripts/backupCrypto.mjs encrypt");
      expect(yml).toContain("scripts/backupCrypto.mjs verify");
      expect(yml).toContain("scripts/verifyBackupRestore.sh");
      expect(yml).toContain('BACKUP_VERIFY_STRICT_ALL: "1"');
      expect(yml).toContain("retry_dump");
      expect(yml).toContain("supabase-backup-v2-");
      expect(yml).toContain("postgres:17-alpine");
      expect(yml).toContain("gzip -t");
      expect(yml).toContain("sha256sum -c");

      // Restore drill & verification MUST execute BEFORE artifact upload
      const verifyIdx = yml.indexOf("scripts/verifyBackupRestore.sh");
      const uploadIdx = yml.indexOf("actions/upload-artifact@");
      expect(verifyIdx).toBeGreaterThan(-1);
      expect(uploadIdx).toBeGreaterThan(verifyIdx);

      // Must never upload production backups as Actions artifacts on a public repository
      expect(yml).toContain("github.event.repository.private == true");
      expect(yml).toContain("BACKUP_S3_BUCKET");

      // Artifacts upload strictly encrypted blobs & checksums, never plaintext .sql/.sql.gz
      const uploadBlock = yml.slice(uploadIdx);
      expect(uploadBlock).toContain("backups/*.sql.gz.enc");
      expect(uploadBlock).toContain("backups/*.sha256");
      expect(uploadBlock).not.toMatch(/backups\/\*\.sql(?:\s|$)/);

      // Never print passphrases, DB passwords, or access tokens
      expect(yml).not.toMatch(/echo\s+["']?.*\$\{?(?:BACKUP_ENCRYPTION_PASSPHRASE|SUPABASE_DB_PASSWORD|SUPABASE_ACCESS_TOKEN)/i);
      expect(yml).not.toMatch(/--pass(?:phrase)?[=\s]+\$BACKUP_ENCRYPTION_PASSPHRASE/i);
      expect(yml).not.toContain("set -x");
    });

    it("hardens scripts/verifyBackupRestore.sh with LF line endings, 0700 cleanup, strict ON_ERROR_STOP, and zero-PII parity", () => {
      const scriptPath = path.join(process.cwd(), "scripts/verifyBackupRestore.sh");
      const sh = fs.readFileSync(scriptPath, "utf8");

      expect(sh).not.toContain("\r\n"); // Must remain LF for Linux bash runners
      expect(sh).toContain("set -euo pipefail");
      expect(sh).not.toMatch(/^\s*set\s+-x\b/m);
      expect(sh).toContain("chmod 700");
      expect(sh).toContain("trap cleanup EXIT");
      expect(sh).toContain("ON_ERROR_STOP=1");
      expect(sh).toContain("session_replication_role=replica");
      expect(sh).toContain("request.jwt.claim.role=service_role");
      expect(sh).toContain("backupVerify.sql");
      expect(sh).toContain("pg_available_extensions");
      expect(sh).toContain("CREATE SCHEMA IF NOT EXISTS extensions;");
      expect(sh).toContain("DATA_SANITIZED");
      expect(sh).toContain("platformSchemas");
      expect(sh).not.toContain("--allow-legacy-cbc");

      // Also ensure native pg_dump in supabase_backup.yml does not pass invalid --use-copy flag
      const yml = fs.readFileSync(path.join(process.cwd(), ".github/workflows/supabase_backup.yml"), "utf8");
      expect(yml).not.toMatch(/\bpg_dump\b[^\n]*--use-copy/);
      expect(yml).toContain("original_narration, normalized_narration");
    });

    it("documents AES-256-GCM recovery, key management, legacy CBC transition, and restore drills in docs/DISASTER_RECOVERY.md", () => {
      const drDoc = fs.readFileSync(path.join(process.cwd(), "docs/DISASTER_RECOVERY.md"), "utf8");
      expect(drDoc).toContain("AES-256-GCM");
      expect(drDoc).toContain("scripts/backupCrypto.mjs");
      expect(drDoc).toContain("scripts/verifyBackupRestore.sh");
      expect(drDoc).toContain("scripts/backupVerify.sql");
      expect(drDoc).toContain("--allow-legacy-cbc");
      expect(drDoc).toContain("BACKUP_ENCRYPTION_PASSPHRASE");
      expect(drDoc).toContain("postgres:17-alpine");
    });

    it("detects missed schedules, stalled queues, failed runs, and expired retention artifacts in checkBackupHealth", () => {
      const now = new Date("2026-12-27T12:00:00Z");
      const healthy = evaluateBackupHealth({
        now,
        runs: [
          {
            id: 1001,
            event: "schedule",
            status: "completed",
            conclusion: "success",
            updated_at: "2026-12-27T02:10:00Z",
          },
        ],
        artifacts: [
          {
            name: "supabase-encrypted-backup-1001",
            expired: false,
            size_in_bytes: 81920,
            created_at: "2026-12-27T02:10:00Z",
            expires_at: "2027-01-26T02:10:00Z",
          },
        ],
      });
      expect(healthy.healthy).toBe(true);
      expect(healthy.issues).toHaveLength(0);
      expect(healthy.warnings).toHaveLength(0);
      expect(healthy.activeArtifactCount).toBe(1);

      const unhealthy = evaluateBackupHealth({
        now,
        runs: [
          {
            id: 900,
            event: "schedule",
            status: "completed",
            conclusion: "success",
            updated_at: "2026-12-25T02:10:00Z",
          },
          {
            id: 901,
            event: "schedule",
            status: "completed",
            conclusion: "failure",
            updated_at: "2026-12-26T02:10:00Z",
          },
          {
            id: 902,
            event: "schedule",
            status: "pending",
            conclusion: null,
            updated_at: "2026-12-27T02:10:00Z",
          },
        ],
        artifacts: [
          {
            name: "supabase-encrypted-backup-900",
            expired: true,
            size_in_bytes: 81920,
            created_at: "2026-12-25T02:10:00Z",
            expires_at: "2026-12-26T02:10:00Z",
          },
        ],
      });
      expect(unhealthy.healthy).toBe(false);
      const codes = unhealthy.issues.map((i: { code: string }) => i.code);
      expect(codes).toContain("STALLED_BACKUP_QUEUE");
      expect(codes).toContain("MISSED_BACKUP_SCHEDULE");
      expect(codes).toContain("LATEST_BACKUP_FAILED");
      expect(codes).toContain("BACKUP_RETENTION_ARTIFACT_MISSING");
    });
  });

  describe("5. Live PGlite Execution of Restore Verification SQL (scripts/backupVerify.sql)", () => {
    it("verifies all critical tables, 100% RLS coverage, SECURITY DEFINER functions, and integrity against full migration replay, and fails loudly if RLS is disabled", async () => {
      const verifySql = fs.readFileSync(path.join(process.cwd(), "scripts/backupVerify.sql"), "utf8");
      const db = await createMigratedPgliteDb();

      try {
        // Seed representative rows including service_role MF provenance & self-referential canonical pair
        const userId = "11111111-1111-4111-8111-111111111111";
        await db.exec("BEGIN; SET LOCAL request.jwt.claim.role = 'service_role';");
        await db.query(`INSERT INTO public.user_settings (id, name, theme) VALUES ($1, 'Verify User', 'dark')`, [
          userId,
        ]);
        const accA = (
          await db.query<{ id: string }>(
            `INSERT INTO public.accounts (user_id, name, type, balance, classification, last_four)
             VALUES ($1, 'Primary Bank', 'Savings', 5000, 'asset', '1111') RETURNING id`,
            [userId]
          )
        ).rows[0].id;
        const accB = (
          await db.query<{ id: string }>(
            `INSERT INTO public.accounts (user_id, name, type, balance, classification, last_four)
             VALUES ($1, 'Reserve Bank', 'Savings', 8000, 'asset', '2222') RETURNING id`,
            [userId]
          )
        ).rows[0].id;
        await db.query(
          `INSERT INTO public.mutual_fund_holdings
           (user_id, scheme_code, scheme_name, category, units, avg_nav, invested_amount, current_nav, classification_source, verified_by)
           VALUES ($1, '120716', 'Verify Nifty 50', 'Equity', 10, 100, 1000, 110, 'AMFI_VERIFIED', 'AMFI')`,
          [userId]
        );
        await db.query(
          `INSERT INTO public.transfers (user_id, from_account_id, to_account_id, amount) VALUES ($1, $2, $3, 500)`,
          [userId, accA, accB]
        );
        await db.query(
          `INSERT INTO public.canonical_transactions
           (id, user_id, account_id, direction, amount, transaction_date, original_narration, normalized_narration, category, dedup_hash)
           VALUES
             ('cccccccc-cccc-4ccc-8ccc-ccccccccccc1', $1, $2, 'DEBIT', 100.00, CURRENT_DATE, 'Transfer Out', 'transfer out', 'Transfer', 'smoke-hash-1'),
             ('cccccccc-cccc-4ccc-8ccc-ccccccccccc2', $1, $3, 'CREDIT', 100.00, CURRENT_DATE, 'Transfer In', 'transfer in', 'Transfer', 'smoke-hash-2')`,
          [userId, accA, accB]
        );
        await db.query(
          `UPDATE public.canonical_transactions SET transfer_counterpart_id = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2' WHERE id = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1'`
        );
        await db.query(
          `UPDATE public.canonical_transactions SET transfer_counterpart_id = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1' WHERE id = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2'`
        );
        await db.exec("COMMIT;");

        // Positive check: full verification SQL passes
        await expect(db.exec(verifySql)).resolves.toBeDefined();

        // Negative check 1: disabling RLS on any table fails restore verification loudly
        await db.exec("ALTER TABLE public.accounts DISABLE ROW LEVEL SECURITY;");
        await expect(db.exec(verifySql)).rejects.toThrow(/RLS disabled on public tables:.*accounts/i);
        await db.exec("ALTER TABLE public.accounts ENABLE ROW LEVEL SECURITY;");

        // Negative check 2: dropping a critical SECURITY DEFINER function fails verification loudly
        await db.exec("DROP FUNCTION public.fn_wipe_user_data(text);");
        await expect(db.exec(verifySql)).rejects.toThrow(/missing critical functions:.*fn_wipe_user_data/i);

        // Negative check 3: dropping an expansion table in strict mode fails; partial batch fails even in pre-migration mode
        await db.exec("DROP TABLE public.fixed_deposits CASCADE;");
        await expect(db.exec(verifySql)).rejects.toThrow(/missing critical public tables:.*fixed_deposits/i);
        await expect(
          db.exec(`BEGIN; SET LOCAL arthax.verify_strict_all = '0'; ${verifySql} COMMIT;`)
        ).rejects.toThrow(/partial migration batch 20261223_expansion missing tables:.*fixed_deposits/i);
      } finally {
        await db.close();
      }
    }, 60000);
  });
});
