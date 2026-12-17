#!/usr/bin/env node
/**
 * ArthaX Authenticated Database Backup Cryptography Service
 *
 * Format v2 (ARTHAXBK):
 *   [8 bytes]   Magic: "ARTHAXBK"
 *   [4 bytes]   Header length (uint32BE, max 16384 bytes)
 *   [N bytes]   UTF-8 JSON header (bound in full with prefix as GCM AAD)
 *   [M bytes]   AES-256-GCM ciphertext (M >= 1)
 *   [16 bytes]  128-bit GCM authentication tag
 *
 * Key Derivation:
 *   Passphrase -> scrypt(N=32768, r=8, p=1, random 256-bit salt)
 *              -> HKDF-SHA256(salt, info="arthax-backup-aes-256-gcm-v2", 32 bytes)
 *
 * Legacy Compatibility:
 *   Supports explicit opt-in decryption (--allow-legacy-cbc / { allowLegacyCbc: true })
 *   for historical OpenSSL "Salted__" AES-256-CBC PBKDF2-SHA256 (200,000 iter) dumps.
 *   Never encrypts with CBC and refuses legacy CBC by default to prevent downgrade.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import zlib from "node:zlib";

export const BACKUP_MAGIC = Buffer.from("ARTHAXBK", "ascii");
export const LEGACY_OPENSSL_MAGIC = Buffer.from("Salted__", "ascii");
export const BACKUP_FORMAT_VERSION = 2;
export const BACKUP_FORMAT_ID = "arthax-backup";
export const BACKUP_CIPHER = "aes-256-gcm";
export const BACKUP_KDF = "scrypt-hkdf-sha256";
export const HKDF_INFO_V2 = "arthax-backup-aes-256-gcm-v2";

export const SALT_LENGTH = 32;
export const IV_LENGTH = 12;
export const AUTH_TAG_LENGTH = 16;
export const KEY_LENGTH = 32;
export const MAX_HEADER_BYTES = 16384;
export const MIN_PASSPHRASE_LENGTH = 16;
export const DEFAULT_LEGACY_PBKDF2_ITERATIONS = 200000;

export const DEFAULT_SCRYPT_PARAMS = Object.freeze({
  N: 32768,
  r: 8,
  p: 1,
  keyLen: KEY_LENGTH,
  hkdfInfo: HKDF_INFO_V2,
});

const WEAK_PASSPHRASE_EXACT = new Set([
  "changeme",
  "change-me",
  "change_me",
  "placeholder",
  "password",
  "passphrase",
  "secret",
  "default",
  "default-secret",
  "test-secret",
  "dummy",
  "example",
  "1234567890123456",
  "0123456789abcdef",
  "0123456789abcdef0123456789abcdef",
  "00112233445566778899aabbccddeeff",
]);

const WEAK_PASSPHRASE_PREFIXES = [
  "replace_with_",
  "replace-with-",
  "your-",
  "your_",
  "placeholder",
  "example-",
  "example_",
  "dummy-",
  "dummy_",
  "changeme",
  "change-me",
  "change_me",
];

function isPowerOfTwo(n) {
  return Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
}

export function isWeakOrPlaceholderPassphrase(passphrase) {
  if (typeof passphrase !== "string") return true;
  const trimmed = passphrase.trim();
  if (trimmed.length < MIN_PASSPHRASE_LENGTH) return true;
  const normalized = trimmed.toLowerCase();
  if (WEAK_PASSPHRASE_EXACT.has(normalized)) return true;
  if (WEAK_PASSPHRASE_PREFIXES.some((prefix) => normalized.startsWith(prefix))) {
    return true;
  }
  if (/^([\s\S])\1+$/.test(trimmed)) return true;
  return false;
}

export function validatePassphrase(passphrase) {
  if (typeof passphrase !== "string" || passphrase.trim().length < MIN_PASSPHRASE_LENGTH) {
    throw new Error(
      `[Backup Crypto] BACKUP_ENCRYPTION_PASSPHRASE must be at least ${MIN_PASSPHRASE_LENGTH} non-whitespace characters.`
    );
  }
  if (isWeakOrPlaceholderPassphrase(passphrase)) {
    throw new Error(
      "[Backup Crypto] BACKUP_ENCRYPTION_PASSPHRASE rejected: weak, repeated-character, or placeholder value is forbidden."
    );
  }
}

function assertDecryptPassphrase(passphrase) {
  if (typeof passphrase !== "string" || passphrase.trim().length === 0) {
    throw new Error("[Backup Crypto] Decryption passphrase is required and cannot be empty.");
  }
}

function validateKdfParams(kdfParams) {
  if (!kdfParams || typeof kdfParams !== "object") {
    throw new Error("[Backup Crypto] Missing KDF parameters in backup header.");
  }
  const { N, r, p, keyLen, hkdfInfo } = kdfParams;
  if (!isPowerOfTwo(N) || N < 16384 || N > 1048576) {
    throw new Error("[Backup Crypto] Invalid scrypt cost parameter N in backup header.");
  }
  if (!Number.isInteger(r) || r < 8 || r > 32) {
    throw new Error("[Backup Crypto] Invalid scrypt block size parameter r in backup header.");
  }
  if (!Number.isInteger(p) || p < 1 || p > 8) {
    throw new Error("[Backup Crypto] Invalid scrypt parallelization parameter p in backup header.");
  }
  if (keyLen !== KEY_LENGTH) {
    throw new Error("[Backup Crypto] Invalid key length in backup header.");
  }
  // Cap KDF working memory at 128 MiB to prevent header-driven memory DoS
  if (128 * N * r * p > 128 * 1024 * 1024) {
    throw new Error("[Backup Crypto] Backup header KDF memory requirement exceeds safe limit.");
  }
  if (typeof hkdfInfo !== "string" || hkdfInfo.length === 0 || hkdfInfo.length > 128) {
    throw new Error("[Backup Crypto] Invalid HKDF domain separation info in backup header.");
  }
}

function deriveKeyScryptHkdf(passphrase, saltBuf, kdfParams) {
  validateKdfParams(kdfParams);
  const { N, r, p, keyLen, hkdfInfo } = kdfParams;
  const maxmem = Math.max(64 * 1024 * 1024, 128 * N * r * p * 2);
  const passphraseBuf = Buffer.from(passphrase, "utf8");
  let scryptIkm = null;
  try {
    scryptIkm = crypto.scryptSync(passphraseBuf, saltBuf, keyLen, { N, r, p, maxmem });
    const derivedArrayBuf = crypto.hkdfSync(
      "sha256",
      scryptIkm,
      saltBuf,
      Buffer.from(hkdfInfo, "utf8"),
      keyLen
    );
    return Buffer.from(derivedArrayBuf);
  } finally {
    passphraseBuf.fill(0);
    if (scryptIkm) scryptIkm.fill(0);
  }
}

function buildHeaderAndAad(options = {}) {
  const salt = crypto.randomBytes(SALT_LENGTH);
  const iv = crypto.randomBytes(IV_LENGTH);
  const kdfParams = {
    N: options.scryptN ?? DEFAULT_SCRYPT_PARAMS.N,
    r: options.scryptR ?? DEFAULT_SCRYPT_PARAMS.r,
    p: options.scryptP ?? DEFAULT_SCRYPT_PARAMS.p,
    keyLen: KEY_LENGTH,
    hkdfInfo: HKDF_INFO_V2,
  };
  validateKdfParams(kdfParams);

  const header = {
    format: BACKUP_FORMAT_ID,
    version: BACKUP_FORMAT_VERSION,
    cipher: BACKUP_CIPHER,
    kdf: BACKUP_KDF,
    kdfParams,
    salt: salt.toString("hex"),
    iv: iv.toString("hex"),
    tagLength: AUTH_TAG_LENGTH,
    compression: options.compression ?? "gzip",
    createdAt: options.createdAt ?? new Date().toISOString(),
  };

  const headerBytes = Buffer.from(JSON.stringify(header), "utf8");
  if (headerBytes.length > MAX_HEADER_BYTES) {
    throw new Error("[Backup Crypto] Serialized header exceeds maximum allowed size.");
  }

  const prefix = Buffer.allocUnsafe(BACKUP_MAGIC.length + 4);
  BACKUP_MAGIC.copy(prefix, 0);
  prefix.writeUInt32BE(headerBytes.length, BACKUP_MAGIC.length);
  const aad = Buffer.concat([prefix, headerBytes]);

  return { header, salt, iv, aad };
}

function parseAndValidateHeaderBytes(headerBytes) {
  let header;
  try {
    header = JSON.parse(headerBytes.toString("utf8"));
  } catch {
    throw new Error("[Backup Crypto] Corrupt backup header: invalid JSON.");
  }

  if (!header || typeof header !== "object") {
    throw new Error("[Backup Crypto] Corrupt backup header: expected object.");
  }
  if (header.format !== BACKUP_FORMAT_ID) {
    throw new Error("[Backup Crypto] Unsupported backup format identifier.");
  }
  if (header.version !== BACKUP_FORMAT_VERSION) {
    throw new Error(`[Backup Crypto] Unsupported backup format version: ${String(header.version)}.`);
  }
  if (header.cipher !== BACKUP_CIPHER) {
    throw new Error(`[Backup Crypto] Unsupported backup cipher: ${String(header.cipher)}.`);
  }
  if (header.kdf !== BACKUP_KDF) {
    throw new Error(`[Backup Crypto] Unsupported backup KDF: ${String(header.kdf)}.`);
  }
  if (header.tagLength !== AUTH_TAG_LENGTH) {
    throw new Error("[Backup Crypto] Invalid authentication tag length in backup header.");
  }
  if (typeof header.salt !== "string" || !/^[0-9a-f]{64}$/i.test(header.salt)) {
    throw new Error("[Backup Crypto] Invalid salt encoding in backup header.");
  }
  if (typeof header.iv !== "string" || !/^[0-9a-f]{24}$/i.test(header.iv)) {
    throw new Error("[Backup Crypto] Invalid IV encoding in backup header.");
  }

  validateKdfParams(header.kdfParams);

  const salt = Buffer.from(header.salt, "hex");
  const iv = Buffer.from(header.iv, "hex");
  if (salt.length !== SALT_LENGTH || iv.length !== IV_LENGTH) {
    throw new Error("[Backup Crypto] Invalid salt or IV byte length in backup header.");
  }

  return { header, salt, iv };
}

export function isLegacyOpenSslCbcPayload(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 32) return false;
  return buf.subarray(0, LEGACY_OPENSSL_MAGIC.length).equals(LEGACY_OPENSSL_MAGIC);
}

export function inspectBackupBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    throw new Error("[Backup Crypto] Backup payload is empty.");
  }
  if (buf.length >= LEGACY_OPENSSL_MAGIC.length && buf.subarray(0, 8).equals(LEGACY_OPENSSL_MAGIC)) {
    if (buf.length < 32 || (buf.length - 16) % 16 !== 0) {
      throw new Error("[Backup Crypto] Corrupt legacy OpenSSL CBC payload length.");
    }
    return {
      format: "openssl-salted-legacy",
      version: 1,
      cipher: "aes-256-cbc",
      kdf: "pbkdf2-sha256",
      isLegacyCbc: true,
      authenticated: false,
    };
  }

  const minHeaderBytes = BACKUP_MAGIC.length + 4 + 2 + 1 + AUTH_TAG_LENGTH;
  if (buf.length < minHeaderBytes) {
    throw new Error("[Backup Crypto] Corrupt or truncated encrypted backup payload.");
  }
  if (!buf.subarray(0, BACKUP_MAGIC.length).equals(BACKUP_MAGIC)) {
    throw new Error("[Backup Crypto] Invalid backup magic header.");
  }

  const headerLen = buf.readUInt32BE(BACKUP_MAGIC.length);
  if (headerLen < 2 || headerLen > MAX_HEADER_BYTES) {
    throw new Error("[Backup Crypto] Invalid backup header length.");
  }
  const headerEnd = BACKUP_MAGIC.length + 4 + headerLen;
  if (buf.length < headerEnd + 1 + AUTH_TAG_LENGTH) {
    throw new Error("[Backup Crypto] Corrupt or truncated encrypted backup payload.");
  }

  const headerBytes = buf.subarray(BACKUP_MAGIC.length + 4, headerEnd);
  const { header, salt, iv } = parseAndValidateHeaderBytes(headerBytes);
  const aad = buf.subarray(0, headerEnd);
  const ciphertext = buf.subarray(headerEnd, buf.length - AUTH_TAG_LENGTH);
  const authTag = buf.subarray(buf.length - AUTH_TAG_LENGTH);

  return {
    ...header,
    isLegacyCbc: false,
    authenticated: true,
    _parsed: { header, salt, iv, aad, ciphertext, authTag, headerEnd },
  };
}

export function encryptBackupBuffer(plaintext, passphrase, options = {}) {
  validatePassphrase(passphrase);
  const plaintextBuf = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext ?? "");
  if (plaintextBuf.length === 0) {
    throw new Error("[Backup Crypto] Cannot encrypt empty backup payload.");
  }

  const { salt, iv, aad, header } = buildHeaderAndAad(options);
  let key = null;
  try {
    key = deriveKeyScryptHkdf(passphrase, salt, header.kdfParams);
    const cipher = crypto.createCipheriv(BACKUP_CIPHER, key, iv, {
      authTagLength: AUTH_TAG_LENGTH,
    });
    cipher.setAAD(aad);
    const encPart1 = cipher.update(plaintextBuf);
    const encPart2 = cipher.final();
    const authTag = cipher.getAuthTag();
    return Buffer.concat([aad, encPart1, encPart2, authTag]);
  } finally {
    if (key) key.fill(0);
  }
}

function decryptLegacyOpenSslCbcBuffer(encryptedBuf, passphrase, options = {}) {
  if (!isLegacyOpenSslCbcPayload(encryptedBuf)) {
    throw new Error("[Backup Crypto] Invalid or truncated legacy OpenSSL CBC payload.");
  }
  const ciphertext = encryptedBuf.subarray(16);
  if (ciphertext.length === 0 || ciphertext.length % 16 !== 0) {
    throw new Error("[Backup Crypto] Corrupt legacy OpenSSL CBC ciphertext block alignment.");
  }

  const iterations = options.legacyPbkdf2Iterations ?? DEFAULT_LEGACY_PBKDF2_ITERATIONS;
  const salt = encryptedBuf.subarray(8, 16);
  const passphraseBuf = Buffer.from(passphrase, "utf8");
  let derived = null;
  try {
    derived = crypto.pbkdf2Sync(passphraseBuf, salt, iterations, 48, "sha256");
    const key = derived.subarray(0, 32);
    const iv = derived.subarray(32, 48);
    const decipher = crypto.createDecipheriv("aes-256-cbc", key, iv);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    if (plaintext.length === 0) {
      throw new Error("[Backup Crypto] Legacy CBC decryption produced an empty payload.");
    }
    if (options.verifyGzip) {
      zlib.gunzipSync(plaintext);
    }
    return {
      plaintext,
      metadata: {
        format: "openssl-salted-legacy",
        version: 1,
        cipher: "aes-256-cbc",
        kdf: "pbkdf2-sha256",
        iterations,
        isLegacyCbc: true,
        authenticated: false,
      },
    };
  } catch (err) {
    throw new Error(
      `[Backup Crypto] Legacy AES-256-CBC decryption failed (wrong passphrase or corrupt payload): ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  } finally {
    passphraseBuf.fill(0);
    if (derived) derived.fill(0);
  }
}

export function decryptBackupWithMetadata(encryptedBuf, passphrase, options = {}) {
  assertDecryptPassphrase(passphrase);
  if (!Buffer.isBuffer(encryptedBuf) || encryptedBuf.length === 0) {
    throw new Error("[Backup Crypto] Encrypted backup payload is empty.");
  }

  const inspected = inspectBackupBuffer(encryptedBuf);
  if (inspected.isLegacyCbc) {
    if (!options.allowLegacyCbc) {
      throw new Error(
        "[Backup Crypto] Refusing unauthenticated legacy AES-256-CBC backup by default to prevent AEAD downgrade. Pass --allow-legacy-cbc (or { allowLegacyCbc: true }) explicitly for historical pre-migration recovery."
      );
    }
    return decryptLegacyOpenSslCbcBuffer(encryptedBuf, passphrase, options);
  }

  const { header, salt, iv, aad, ciphertext, authTag } = inspected._parsed;
  let key = null;
  try {
    key = deriveKeyScryptHkdf(passphrase, salt, header.kdfParams);
    const decipher = crypto.createDecipheriv(BACKUP_CIPHER, key, iv, {
      authTagLength: AUTH_TAG_LENGTH,
    });
    decipher.setAAD(aad);
    decipher.setAuthTag(authTag);

    const decPart1 = decipher.update(ciphertext);
    const decPart2 = decipher.final();
    const plaintext = Buffer.concat([decPart1, decPart2]);

    if (plaintext.length === 0) {
      throw new Error("[Backup Crypto] Decrypted backup payload is empty.");
    }
    if (options.verifyGzip) {
      try {
        zlib.gunzipSync(plaintext);
      } catch (gzipErr) {
        throw new Error(
          `[Backup Crypto] Decrypted payload failed gzip integrity check: ${
            gzipErr instanceof Error ? gzipErr.message : String(gzipErr)
          }`
        );
      }
    }

    const metadata = { ...inspected };
    delete metadata._parsed;
    return { plaintext, metadata };
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("[Backup Crypto]")) {
      throw err;
    }
    throw new Error(
      "[Backup Crypto] AES-256-GCM authentication or decryption failed (wrong passphrase, tampered ciphertext, or tampered header)."
    );
  } finally {
    if (key) key.fill(0);
  }
}

export function decryptBackupBuffer(encryptedBuf, passphrase, options = {}) {
  return decryptBackupWithMetadata(encryptedBuf, passphrase, options).plaintext;
}

export function sha256Buffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export async function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", resolve);
  });
  return hash.digest("hex");
}

export async function verifySha256File(filePath, checksumFilePath) {
  const content = fs.readFileSync(checksumFilePath, "utf8").trim();
  const match = /^([0-9a-f]{64})(?:\s+\*?(.+))?$/i.exec(content);
  if (!match) {
    throw new Error("[Backup Crypto] Invalid SHA-256 checksum file format.");
  }
  const expectedHex = match[1].toLowerCase();
  const actualHex = (await sha256File(filePath)).toLowerCase();
  const expectedBuf = Buffer.from(expectedHex, "hex");
  const actualBuf = Buffer.from(actualHex, "hex");
  if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
    throw new Error("[Backup Crypto] Encrypted backup SHA-256 checksum mismatch.");
  }
  return actualHex;
}

async function verifyGzipFile(filePath) {
  await new Promise((resolve, reject) => {
    const rs = fs.createReadStream(filePath);
    const gunzip = zlib.createGunzip();
    let byteCount = 0;
    gunzip.on("data", (chunk) => {
      byteCount += chunk.length;
    });
    rs.on("error", reject);
    gunzip.on("error", (err) =>
      reject(new Error(`[Backup Crypto] Gzip integrity check failed: ${err.message}`))
    );
    gunzip.on("end", () => {
      if (byteCount === 0) {
        reject(new Error("[Backup Crypto] Gzip stream decompressed to 0 bytes."));
        return;
      }
      resolve();
    });
    rs.pipe(gunzip);
  });
}

function readEnvelopeHeaderFromFile(filePath) {
  const stat = fs.statSync(filePath);
  if (stat.size === 0) {
    throw new Error("[Backup Crypto] Encrypted backup file is empty.");
  }
  const fd = fs.openSync(filePath, "r");
  try {
    const magicBuf = Buffer.alloc(BACKUP_MAGIC.length);
    const magicRead = fs.readSync(fd, magicBuf, 0, magicBuf.length, 0);
    if (magicRead < BACKUP_MAGIC.length) {
      throw new Error("[Backup Crypto] Corrupt or truncated encrypted backup file.");
    }
    if (magicBuf.equals(LEGACY_OPENSSL_MAGIC)) {
      if (stat.size < 32 || (stat.size - 16) % 16 !== 0) {
        throw new Error("[Backup Crypto] Corrupt legacy OpenSSL CBC backup file length.");
      }
      return {
        isLegacyCbc: true,
        fileSize: stat.size,
        metadata: {
          format: "openssl-salted-legacy",
          version: 1,
          cipher: "aes-256-cbc",
          kdf: "pbkdf2-sha256",
          isLegacyCbc: true,
          authenticated: false,
        },
      };
    }

    const prefixLen = BACKUP_MAGIC.length + 4;
    const minBytes = prefixLen + 2 + 1 + AUTH_TAG_LENGTH;
    if (stat.size < minBytes || !magicBuf.equals(BACKUP_MAGIC)) {
      throw new Error("[Backup Crypto] Invalid encrypted backup file header.");
    }

    const lenBuf = Buffer.alloc(4);
    fs.readSync(fd, lenBuf, 0, 4, BACKUP_MAGIC.length);
    const headerLen = lenBuf.readUInt32BE(0);
    if (headerLen < 2 || headerLen > MAX_HEADER_BYTES) {
      throw new Error("[Backup Crypto] Invalid backup header length.");
    }
    const headerEnd = prefixLen + headerLen;
    if (stat.size < headerEnd + 1 + AUTH_TAG_LENGTH) {
      throw new Error("[Backup Crypto] Corrupt or truncated encrypted backup file.");
    }

    const aad = Buffer.alloc(headerEnd);
    fs.readSync(fd, aad, 0, headerEnd, 0);
    const headerBytes = aad.subarray(prefixLen);
    const { header, salt, iv } = parseAndValidateHeaderBytes(headerBytes);

    const authTag = Buffer.alloc(AUTH_TAG_LENGTH);
    fs.readSync(fd, authTag, 0, AUTH_TAG_LENGTH, stat.size - AUTH_TAG_LENGTH);

    return {
      isLegacyCbc: false,
      fileSize: stat.size,
      header,
      salt,
      iv,
      aad,
      authTag,
      ciphertextStart: headerEnd,
      ciphertextEnd: stat.size - AUTH_TAG_LENGTH - 1,
      metadata: {
        ...header,
        isLegacyCbc: false,
        authenticated: true,
      },
    };
  } finally {
    fs.closeSync(fd);
  }
}

export async function inspectBackupFile(filePath) {
  const parsed = readEnvelopeHeaderFromFile(filePath);
  return parsed.metadata;
}

export async function encryptBackupFile(inputPath, outputPath, passphrase, options = {}) {
  validatePassphrase(passphrase);
  const stat = fs.statSync(inputPath);
  if (stat.size === 0) {
    throw new Error("[Backup Crypto] Cannot encrypt empty backup file.");
  }

  const outDir = path.dirname(path.resolve(outputPath));
  fs.mkdirSync(outDir, { recursive: true });
  const tmpOut = path.join(outDir, `.tmp_enc_${process.pid}_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`);

  const { header, salt, iv, aad } = buildHeaderAndAad(options);
  let key = null;
  try {
    key = deriveKeyScryptHkdf(passphrase, salt, header.kdfParams);
    const cipher = crypto.createCipheriv(BACKUP_CIPHER, key, iv, {
      authTagLength: AUTH_TAG_LENGTH,
    });
    cipher.setAAD(aad);

    await new Promise((resolve, reject) => {
      const ws = fs.createWriteStream(tmpOut, { mode: 0o600 });
      const rs = fs.createReadStream(inputPath);
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        rs.destroy();
        ws.destroy();
        reject(err);
      };

      ws.on("error", fail);
      rs.on("error", fail);

      ws.write(aad);
      rs.on("data", (chunk) => {
        const encryptedChunk = cipher.update(chunk);
        if (encryptedChunk.length > 0 && !ws.write(encryptedChunk)) {
          rs.pause();
          ws.once("drain", () => rs.resume());
        }
      });
      rs.on("end", () => {
        try {
          const finalChunk = cipher.final();
          const authTag = cipher.getAuthTag();
          if (finalChunk.length > 0) ws.write(finalChunk);
          ws.write(authTag);
          ws.end(() => {
            if (!settled) {
              settled = true;
              resolve();
            }
          });
        } catch (err) {
          fail(err);
        }
      });
    });

    fs.renameSync(tmpOut, outputPath);
    const sha256 = await sha256File(outputPath);
    if (options.sha256Path) {
      fs.writeFileSync(options.sha256Path, `${sha256}  ${path.basename(outputPath)}\n`, {
        encoding: "utf8",
        mode: 0o644,
      });
    }
    const outStat = fs.statSync(outputPath);
    return {
      outputPath,
      sha256,
      bytesIn: stat.size,
      bytesOut: outStat.size,
      metadata: { ...header, isLegacyCbc: false, authenticated: true },
    };
  } catch (err) {
    fs.rmSync(tmpOut, { force: true });
    throw err;
  } finally {
    if (key) key.fill(0);
  }
}

export async function decryptBackupFile(inputPath, outputPath, passphrase, options = {}) {
  assertDecryptPassphrase(passphrase);
  let sha256Verified = false;
  if (options.sha256Path) {
    await verifySha256File(inputPath, options.sha256Path);
    sha256Verified = true;
  }

  const parsed = readEnvelopeHeaderFromFile(inputPath);
  const outDir = path.dirname(path.resolve(outputPath));
  fs.mkdirSync(outDir, { recursive: true });
  const tmpOut = path.join(outDir, `.tmp_dec_${process.pid}_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`);

  try {
    if (parsed.isLegacyCbc) {
      if (!options.allowLegacyCbc) {
        throw new Error(
          "[Backup Crypto] Refusing unauthenticated legacy AES-256-CBC backup by default to prevent AEAD downgrade. Pass --allow-legacy-cbc (or { allowLegacyCbc: true }) explicitly for historical pre-migration recovery."
        );
      }
      const encBuf = fs.readFileSync(inputPath);
      const { plaintext, metadata } = decryptLegacyOpenSslCbcBuffer(encBuf, passphrase, options);
      fs.writeFileSync(tmpOut, plaintext, { mode: 0o600 });
      fs.renameSync(tmpOut, outputPath);
      return { outputPath, sha256Verified, metadata };
    }

    const { header, salt, iv, aad, authTag, ciphertextStart, ciphertextEnd, metadata } = parsed;
    let key = null;
    try {
      key = deriveKeyScryptHkdf(passphrase, salt, header.kdfParams);
      const decipher = crypto.createDecipheriv(BACKUP_CIPHER, key, iv, {
        authTagLength: AUTH_TAG_LENGTH,
      });
      decipher.setAAD(aad);
      decipher.setAuthTag(authTag);

      let decryptedBytes = 0;
      await new Promise((resolve, reject) => {
        const ws = fs.createWriteStream(tmpOut, { mode: 0o600 });
        const rs = fs.createReadStream(inputPath, {
          start: ciphertextStart,
          end: ciphertextEnd,
        });
        let settled = false;
        const fail = (err) => {
          if (settled) return;
          settled = true;
          rs.destroy();
          ws.destroy();
          reject(err);
        };

        ws.on("error", fail);
        rs.on("error", fail);

        rs.on("data", (chunk) => {
          const decChunk = decipher.update(chunk);
          if (decChunk.length > 0) {
            decryptedBytes += decChunk.length;
            if (!ws.write(decChunk)) {
              rs.pause();
              ws.once("drain", () => rs.resume());
            }
          }
        });
        rs.on("end", () => {
          try {
            const finalChunk = decipher.final();
            if (finalChunk.length > 0) {
              decryptedBytes += finalChunk.length;
              ws.write(finalChunk);
            }
            if (decryptedBytes === 0) {
              throw new Error("[Backup Crypto] Decrypted backup payload is empty.");
            }
            ws.end(() => {
              if (!settled) {
                settled = true;
                resolve();
              }
            });
          } catch (err) {
            if (err instanceof Error && err.message.startsWith("[Backup Crypto]")) {
              fail(err);
              return;
            }
            fail(
              new Error(
                "[Backup Crypto] AES-256-GCM authentication or decryption failed (wrong passphrase, tampered ciphertext, or tampered header)."
              )
            );
          }
        });
      });

      if (options.verifyGzip) {
        await verifyGzipFile(tmpOut);
      }

      fs.renameSync(tmpOut, outputPath);
      return { outputPath, sha256Verified, metadata };
    } finally {
      if (key) key.fill(0);
    }
  } catch (err) {
    fs.rmSync(tmpOut, { force: true });
    throw err;
  }
}

export async function verifyBackupFile(inputPath, passphrase, options = {}) {
  assertDecryptPassphrase(passphrase);
  let encryptedSha256;
  if (options.sha256Path) {
    encryptedSha256 = await verifySha256File(inputPath, options.sha256Path);
  } else {
    encryptedSha256 = await sha256File(inputPath);
  }

  const parsed = readEnvelopeHeaderFromFile(inputPath);
  if (parsed.isLegacyCbc) {
    throw new Error(
      "[Backup Crypto] Verification rejects legacy unauthenticated CBC artifacts; current backups must use AES-256-GCM."
    );
  }

  const { header, salt, iv, aad, authTag, ciphertextStart, ciphertextEnd, metadata } = parsed;
  let key = null;
  try {
    key = deriveKeyScryptHkdf(passphrase, salt, header.kdfParams);
    const decipher = crypto.createDecipheriv(BACKUP_CIPHER, key, iv, {
      authTagLength: AUTH_TAG_LENGTH,
    });
    decipher.setAAD(aad);
    decipher.setAuthTag(authTag);

    const plaintextHash = crypto.createHash("sha256");
    let compressedBytes = 0;
    let decompressedBytes = 0;
    const verifyGzip = options.verifyGzip !== false;
    const gunzip = verifyGzip ? zlib.createGunzip() : null;

    await new Promise((resolve, reject) => {
      const rs = fs.createReadStream(inputPath, {
        start: ciphertextStart,
        end: ciphertextEnd,
      });
      let settled = false;
      let decipherDone = false;
      let gunzipDone = !gunzip;

      const maybeResolve = () => {
        if (!settled && decipherDone && gunzipDone) {
          if (compressedBytes === 0 || (verifyGzip && decompressedBytes === 0)) {
            settled = true;
            reject(new Error("[Backup Crypto] Verified payload is empty."));
            return;
          }
          settled = true;
          resolve();
        }
      };

      const fail = (err) => {
        if (settled) return;
        settled = true;
        rs.destroy();
        if (gunzip) gunzip.destroy();
        reject(err);
      };

      rs.on("error", fail);
      if (gunzip) {
        gunzip.on("data", (chunk) => {
          decompressedBytes += chunk.length;
        });
        gunzip.on("error", (err) =>
          fail(new Error(`[Backup Crypto] Gzip integrity verification failed: ${err.message}`))
        );
        gunzip.on("end", () => {
          gunzipDone = true;
          maybeResolve();
        });
      }

      rs.on("data", (chunk) => {
        const decChunk = decipher.update(chunk);
        if (decChunk.length > 0) {
          compressedBytes += decChunk.length;
          plaintextHash.update(decChunk);
          if (gunzip && !gunzip.write(decChunk)) {
            rs.pause();
            gunzip.once("drain", () => rs.resume());
          }
        }
      });

      rs.on("end", () => {
        try {
          const finalChunk = decipher.final();
          if (finalChunk.length > 0) {
            compressedBytes += finalChunk.length;
            plaintextHash.update(finalChunk);
            if (gunzip) gunzip.write(finalChunk);
          }
          decipherDone = true;
          if (gunzip) {
            gunzip.end();
          } else {
            maybeResolve();
          }
        } catch {
          fail(
            new Error(
              "[Backup Crypto] AES-256-GCM authentication or decryption failed (wrong passphrase, tampered ciphertext, or tampered header)."
            )
          );
        }
      });
    });

    const plaintextSha256 = plaintextHash.digest("hex");
    if (options.expectedPlaintextSha256) {
      const expected = Buffer.from(options.expectedPlaintextSha256.trim().toLowerCase(), "hex");
      const actual = Buffer.from(plaintextSha256, "hex");
      if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
        throw new Error("[Backup Crypto] Decrypted backup SHA-256 mismatch against source archive.");
      }
    }

    return {
      verified: true,
      metadata,
      encryptedSha256,
      plaintextSha256,
      compressedBytes,
      decompressedBytes,
    };
  } finally {
    if (key) key.fill(0);
  }
}

function parseCliArgs(argv) {
  const [command, ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (!token.startsWith("--")) {
      throw new Error(`Unexpected positional argument: ${token}`);
    }
    const key = token.slice(2);
    if (key === "verify-gzip" || key === "allow-legacy-cbc") {
      flags[key] = true;
      continue;
    }
    const next = rest[i + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new Error(`Missing value for --${key}`);
    }
    flags[key] = next;
    i += 1;
  }
  return { command, flags };
}

async function runCli() {
  const { command, flags } = parseCliArgs(process.argv.slice(2));
  const passphrase = process.env.BACKUP_ENCRYPTION_PASSPHRASE ?? "";

  if (command === "validate-passphrase") {
    validatePassphrase(passphrase);
    console.log("BACKUP_ENCRYPTION_PASSPHRASE validated (>= 16 chars, high-entropy non-placeholder).");
    return;
  }

  if (command === "inspect") {
    if (!flags.in) throw new Error("--in is required for inspect");
    const metadata = await inspectBackupFile(flags.in);
    console.log(JSON.stringify(metadata, null, 2));
    return;
  }

  if (command === "encrypt") {
    if (!flags.in || !flags.out) throw new Error("--in and --out are required for encrypt");
    const res = await encryptBackupFile(flags.in, flags.out, passphrase, {
      sha256Path: flags.sha256,
    });
    console.log(
      JSON.stringify({
        status: "encrypted",
        cipher: res.metadata.cipher,
        kdf: res.metadata.kdf,
        version: res.metadata.version,
        bytesIn: res.bytesIn,
        bytesOut: res.bytesOut,
        sha256: res.sha256,
      })
    );
    return;
  }

  if (command === "decrypt") {
    if (!flags.in || !flags.out) throw new Error("--in and --out are required for decrypt");
    const res = await decryptBackupFile(flags.in, flags.out, passphrase, {
      sha256Path: flags.sha256,
      verifyGzip: Boolean(flags["verify-gzip"]),
      allowLegacyCbc: Boolean(flags["allow-legacy-cbc"]),
    });
    console.log(
      JSON.stringify({
        status: "decrypted",
        cipher: res.metadata.cipher,
        version: res.metadata.version,
        sha256Verified: res.sha256Verified,
        isLegacyCbc: res.metadata.isLegacyCbc,
      })
    );
    return;
  }

  if (command === "verify") {
    if (!flags.in) throw new Error("--in is required for verify");
    let expectedPlaintextSha256;
    if (flags["compare-with"]) {
      expectedPlaintextSha256 = await sha256File(flags["compare-with"]);
    }
    const res = await verifyBackupFile(flags.in, passphrase, {
      sha256Path: flags.sha256,
      verifyGzip: flags["verify-gzip"] !== false,
      expectedPlaintextSha256,
    });
    console.log(
      JSON.stringify({
        status: "verified",
        cipher: res.metadata.cipher,
        version: res.metadata.version,
        compressedBytes: res.compressedBytes,
        decompressedBytes: res.decompressedBytes,
        encryptedSha256: res.encryptedSha256,
      })
    );
    return;
  }

  throw new Error(
    `Unknown command '${command ?? ""}'. Expected one of: validate-passphrase, inspect, encrypt, decrypt, verify.`
  );
}

const isDirectExecution =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectExecution) {
  runCli().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
