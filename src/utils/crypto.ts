import crypto from "crypto";

/**
 * Enterprise Financial Data Authenticated Encryption Service
 * Compliant with PCI-DSS & FinTech Security Standards
 * Algorithm: AES-256-GCM (Authenticated Encryption with Associated Data)
 */

const ENCRYPTION_VERSION = "v1";
const IV_LENGTH = 12; // 96-bit IV recommended for AES-GCM
const AUTH_TAG_LENGTH = 16; // 128-bit authentication tag

const KNOWN_PLACEHOLDER_SECRETS = new Set([
  "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff",
  "00112233445566778899aabbccddeeff",
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "test-master-encryption-key-32-chars-long!",
  "dev-testing-oauth-state-secret-32-chars-long!",
  "changeme",
  "change-me",
  "change_me",
  "placeholder",
  "secret",
  "default",
  "default-secret",
  "test-secret",
  "dummy",
  "example",
]);

export function isProductionOrPreviewEnv(): boolean {
  if (
    process.env.NODE_ENV === "production" ||
    process.env.VERCEL_ENV === "production" ||
    process.env.VERCEL_ENV === "preview"
  ) {
    return true;
  }
  const explicit = (
    process.env.ARTHAX_ENV ||
    process.env.NEXT_PUBLIC_ARTHAX_ENV ||
    ""
  )
    .trim()
    .toLowerCase();
  return explicit === "production" || explicit === "staging";
}

/**
 * Detects known placeholder, template, or zero-entropy secret values
 * that must never be accepted in production or preview environments.
 */
export function isPlaceholderSecret(value: string | null | undefined): boolean {
  if (!value || typeof value !== "string") return true;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return true;
  if (KNOWN_PLACEHOLDER_SECRETS.has(normalized)) return true;
  if (
    normalized.startsWith("replace_with_") ||
    normalized.startsWith("replace-with-") ||
    normalized.startsWith("your-") ||
    normalized.startsWith("your_") ||
    normalized.startsWith("placeholder") ||
    normalized.startsWith("example-") ||
    normalized.startsWith("example_") ||
    normalized.startsWith("dummy-") ||
    normalized.startsWith("dummy_") ||
    normalized.includes("changeme") ||
    normalized.includes("change-me") ||
    normalized.includes("change_me")
  ) {
    return true;
  }
  if (/^(.)\1+$/.test(normalized)) return true;
  return false;
}

/**
 * Derives a deterministic 256-bit AES encryption key using HKDF (RFC 5869)
 * from the dedicated environment master key with domain separation.
 * In production, strictly requires ENCRYPTION_MASTER_KEY and fails closed.
 * Never uses database administrative credentials (e.g. Supabase service role key)
 * as an implicit encryption key.
 */
function getDerivedKey(
  salt: string = "arthax-credential-salt",
  info: string = "broker-credentials",
  customSecret?: string
): Buffer {
  if (customSecret && customSecret.trim().length > 0) {
    return Buffer.from(
      crypto.hkdfSync(
        "sha256",
        Buffer.from(customSecret.trim()),
        Buffer.from(salt),
        Buffer.from(`arthax-key-derivation:${info}`),
        32
      )
    );
  }

  const isProd = isProductionOrPreviewEnv();
  const masterSecret = process.env.ENCRYPTION_MASTER_KEY;

  if (!masterSecret || !masterSecret.trim()) {
    if (isProd) {
      throw new Error(
        "[Crypto Security] ENCRYPTION_MASTER_KEY is not configured in production environment. Failing closed to protect financial secrets and credential isolation. Database service keys are never used as encryption keys."
      );
    }
    // Development and testing fallback key only (never coupled to SUPABASE_SERVICE_ROLE_KEY)
    const devSecret = "test-master-encryption-key-32-chars-long!";
    return Buffer.from(
      crypto.hkdfSync(
        "sha256",
        Buffer.from(devSecret),
        Buffer.from(salt),
        Buffer.from(`arthax-key-derivation:${info}`),
        32
      )
    );
  }

  if (isProd && isPlaceholderSecret(masterSecret)) {
    throw new Error(
      "[Crypto Security] ENCRYPTION_MASTER_KEY is set to a placeholder/example value in production environment. Failing closed to protect financial secrets."
    );
  }

  return Buffer.from(
    crypto.hkdfSync(
      "sha256",
      Buffer.from(masterSecret.trim()),
      Buffer.from(salt),
      Buffer.from(`arthax-key-derivation:${info}`),
      32
    )
  );
}

/**
 * Encrypts sensitive financial text (broker API secrets, passwords, tokens)
 * using AES-256-GCM authenticated encryption.
 * Output format: enc:v1:<iv-hex>:<tag-hex>:<ciphertext-hex>
 */
export function encryptSensitiveData(
  plaintext: string | null | undefined,
  context: string = "broker-credentials"
): string | null {
  if (plaintext === null || plaintext === undefined || plaintext === "") {
    return null;
  }

  // Idempotency: if already encrypted with our envelope, do not re-encrypt
  if (typeof plaintext === "string" && plaintext.startsWith("enc:v1:")) {
    return plaintext;
  }

  try {
    const key = getDerivedKey("arthax-credential-salt", context);
    const iv = crypto.randomBytes(IV_LENGTH);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv, { authTagLength: AUTH_TAG_LENGTH });

    let ciphertext = cipher.update(plaintext, "utf8", "hex");
    ciphertext += cipher.final("hex");
    const authTag = cipher.getAuthTag().toString("hex");

    return `enc:${ENCRYPTION_VERSION}:${iv.toString("hex")}:${authTag}:${ciphertext}`;
  } catch (err) {
    throw new Error(`[Crypto Security] Encryption failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export interface DecryptOptions {
  allowPlaintextFallback?: boolean;
}

/**
 * Decrypts AES-256-GCM ciphertext created by encryptSensitiveData.
 * Validates the 128-bit authentication tag.
 * Rejects unencrypted plaintext in production to prevent silent security degradation,
 * unless explicitly invoked with allowPlaintextFallback: true during a controlled migration job.
 */
export function decryptSensitiveData(
  ciphertext: string | null | undefined,
  context: string = "broker-credentials",
  options?: DecryptOptions
): string | null {
  if (ciphertext === null || ciphertext === undefined || ciphertext === "") {
    return null;
  }

  const isProd = isProductionOrPreviewEnv();

  // Check for unencrypted legacy records
  if (!ciphertext.startsWith("enc:v1:")) {
    if (isProd && !options?.allowPlaintextFallback) {
      console.error(
        `[Crypto Security Alert] Plaintext credential detected in production where encrypted envelope was expected (context=${context}). Refusing silent plaintext return.`
      );
      throw new Error(
        `[Crypto Security] Plaintext fallback is forbidden in production for financial credentials (context=${context}). Record must be migrated to an encrypted envelope.`
      );
    }
    return ciphertext;
  }

  try {
    const parts = ciphertext.split(":");
    if (parts.length !== 5 || parts[0] !== "enc" || parts[1] !== "v1") {
      throw new Error("Invalid envelope format");
    }

    const iv = Buffer.from(parts[2], "hex");
    const authTag = Buffer.from(parts[3], "hex");
    const encryptedHex = parts[4];

    if (iv.length !== IV_LENGTH || authTag.length !== AUTH_TAG_LENGTH) {
      throw new Error("Invalid IV or authentication tag length");
    }

    let key: Buffer;
    try {
      key = getDerivedKey("arthax-credential-salt", context);
    } catch (keyErr) {
      // Never fall back to SUPABASE_SERVICE_ROLE_KEY in production when ENCRYPTION_MASTER_KEY is missing
      if (!isProd) {
        const legacyServiceSecret = process.env.SUPABASE_SERVICE_ROLE_KEY;
        if (legacyServiceSecret && legacyServiceSecret.trim()) {
          const legacyKey = getDerivedKey("arthax-credential-salt", context, legacyServiceSecret.trim());
          const legacyDecipher = crypto.createDecipheriv("aes-256-gcm", legacyKey, iv, { authTagLength: AUTH_TAG_LENGTH });
          legacyDecipher.setAuthTag(authTag);
          let decrypted = legacyDecipher.update(encryptedHex, "hex", "utf8");
          decrypted += legacyDecipher.final("utf8");
          return decrypted;
        }
      }
      throw keyErr;
    }

    try {
      const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv, { authTagLength: AUTH_TAG_LENGTH });
      decipher.setAuthTag(authTag);
      let decrypted = decipher.update(encryptedHex, "hex", "utf8");
      decrypted += decipher.final("utf8");
      return decrypted;
    } catch (primaryErr) {
      // 1. Key Rotation Support: Attempt decryption with previous master key if present
      const previousKeySecret = process.env.ENCRYPTION_MASTER_KEY_PREVIOUS;
      if (previousKeySecret && previousKeySecret.trim() && (!isProd || !isPlaceholderSecret(previousKeySecret))) {
        try {
          const prevKey = getDerivedKey("arthax-credential-salt", context, previousKeySecret.trim());
          const prevDecipher = crypto.createDecipheriv("aes-256-gcm", prevKey, iv, { authTagLength: AUTH_TAG_LENGTH });
          prevDecipher.setAuthTag(authTag);
          let decrypted = prevDecipher.update(encryptedHex, "hex", "utf8");
          decrypted += prevDecipher.final("utf8");
          return decrypted;
        } catch {}
      }

      // 2. Explicit Legacy Migration Key Fallback (separate from DB admin keys)
      const legacyMigrationSecret = process.env.ENCRYPTION_LEGACY_KEY;
      if (legacyMigrationSecret && legacyMigrationSecret.trim() && (!isProd || !isPlaceholderSecret(legacyMigrationSecret))) {
        try {
          const legacyMigKey = getDerivedKey("arthax-credential-salt", context, legacyMigrationSecret.trim());
          const legacyMigDecipher = crypto.createDecipheriv("aes-256-gcm", legacyMigKey, iv, { authTagLength: AUTH_TAG_LENGTH });
          legacyMigDecipher.setAuthTag(authTag);
          let decrypted = legacyMigDecipher.update(encryptedHex, "hex", "utf8");
          decrypted += legacyMigDecipher.final("utf8");
          return decrypted;
        } catch {}
      }

      // 3. Development/Test-only legacy fallback (never allowed in production)
      if (!isProd) {
        const legacyServiceSecret = process.env.SUPABASE_SERVICE_ROLE_KEY;
        if (legacyServiceSecret && legacyServiceSecret.trim()) {
          try {
            const legacyKey = getDerivedKey("arthax-credential-salt", context, legacyServiceSecret.trim());
            const legacyDecipher = crypto.createDecipheriv("aes-256-gcm", legacyKey, iv, { authTagLength: AUTH_TAG_LENGTH });
            legacyDecipher.setAuthTag(authTag);
            let decrypted = legacyDecipher.update(encryptedHex, "hex", "utf8");
            decrypted += legacyDecipher.final("utf8");
            return decrypted;
          } catch {}
        }

        try {
          const devKey = getDerivedKey("arthax-credential-salt", context, "test-master-encryption-key-32-chars-long!");
          const devDecipher = crypto.createDecipheriv("aes-256-gcm", devKey, iv, { authTagLength: AUTH_TAG_LENGTH });
          devDecipher.setAuthTag(authTag);
          let decrypted = devDecipher.update(encryptedHex, "hex", "utf8");
          decrypted += devDecipher.final("utf8");
          return decrypted;
        } catch {}
      }

      throw primaryErr;
    }
  } catch (err) {
    throw new Error(
      `[Crypto Security] Decryption authentication verification failed: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
}

/**
 * Explicit migration utility for legacy unencrypted credentials.
 * Encrypts unencrypted plaintext into a versioned AES-256-GCM envelope,
 * performs an immediate round-trip decryption verification,
 * and emits a structured audit log (without exposing secrets).
 */
export function migrateLegacyPlaintextToEncrypted(
  rawCredential: string | null | undefined,
  context: string = "broker-credentials"
): { status: "empty" | "already_encrypted" | "migrated"; value: string | null } {
  if (!rawCredential) {
    return { status: "empty", value: null };
  }

  if (rawCredential.startsWith("enc:v1:")) {
    return { status: "already_encrypted", value: rawCredential };
  }

  const encrypted = encryptSensitiveData(rawCredential, context);
  if (!encrypted) {
    throw new Error(`[Crypto Migration] Failed to encrypt legacy credential for context=${context}`);
  }

  // Immediate round-trip verification check
  const verified = decryptSensitiveData(encrypted, context, { allowPlaintextFallback: false });
  if (verified !== rawCredential) {
    throw new Error(
      `[Crypto Migration] Round-trip verification failed during legacy credential migration for context=${context}`
    );
  }

  console.info(`[Crypto Audit] Successfully migrated legacy credential to encrypted envelope for context=${context}`);
  return { status: "migrated", value: encrypted };
}

/**
 * Re-encrypts an existing ciphertext under the active ENCRYPTION_MASTER_KEY.
 * Used during zero-downtime key rotation campaigns.
 */
export function rotateEncryptionKey(
  ciphertext: string | null | undefined,
  context: string = "broker-credentials"
): string | null {
  if (!ciphertext) return null;
  const plaintext = decryptSensitiveData(ciphertext, context);
  if (!plaintext) return null;
  return encryptSensitiveData(plaintext, context);
}

export type EncryptionKeyLineageSource =
  | "empty"
  | "plaintext"
  | "enc_v1_primary"
  | "enc_v1_previous"
  | "enc_v1_legacy"
  | "enc_v1_dev_fallback"
  | "enc_v1_unreadable";

export interface EncryptionLineageResult {
  format: "empty" | "plaintext" | "enc_v1";
  keySource: EncryptionKeyLineageSource;
  needsRotation: boolean;
}

/**
 * Inspects which key slot decrypts an encrypted envelope WITHOUT returning or logging plaintext.
 * Helps audit ENCRYPTION_LEGACY_KEY / ENCRYPTION_MASTER_KEY_PREVIOUS before retirement.
 */
export function inspectEncryptionLineage(
  ciphertext: string | null | undefined,
  context: string = "broker-credentials"
): EncryptionLineageResult {
  if (ciphertext === null || ciphertext === undefined || ciphertext === "") {
    return { format: "empty", keySource: "empty", needsRotation: false };
  }
  if (!ciphertext.startsWith("enc:v1:")) {
    return { format: "plaintext", keySource: "plaintext", needsRotation: true };
  }

  const parts = ciphertext.split(":");
  if (parts.length !== 5 || parts[0] !== "enc" || parts[1] !== "v1") {
    return { format: "enc_v1", keySource: "enc_v1_unreadable", needsRotation: false };
  }
  const iv = Buffer.from(parts[2], "hex");
  const authTag = Buffer.from(parts[3], "hex");
  const encryptedHex = parts[4];
  if (iv.length !== IV_LENGTH || authTag.length !== AUTH_TAG_LENGTH) {
    return { format: "enc_v1", keySource: "enc_v1_unreadable", needsRotation: false };
  }

  const tryDecryptWithKey = (keyBuf: Buffer): boolean => {
    try {
      const decipher = crypto.createDecipheriv("aes-256-gcm", keyBuf, iv, { authTagLength: AUTH_TAG_LENGTH });
      decipher.setAuthTag(authTag);
      decipher.update(encryptedHex, "hex", "utf8");
      decipher.final("utf8");
      return true;
    } catch {
      return false;
    }
  };

  try {
    const primaryKey = getDerivedKey("arthax-credential-salt", context);
    if (tryDecryptWithKey(primaryKey)) {
      return { format: "enc_v1", keySource: "enc_v1_primary", needsRotation: false };
    }
  } catch {
    // Master key missing or invalid; continue checking configured secondary keys safely
  }

  const isProd = isProductionOrPreviewEnv();
  const prevSecret = process.env.ENCRYPTION_MASTER_KEY_PREVIOUS;
  if (prevSecret && prevSecret.trim() && (!isProd || !isPlaceholderSecret(prevSecret))) {
    const prevKey = getDerivedKey("arthax-credential-salt", context, prevSecret.trim());
    if (tryDecryptWithKey(prevKey)) {
      return { format: "enc_v1", keySource: "enc_v1_previous", needsRotation: true };
    }
  }

  const legacySecret = process.env.ENCRYPTION_LEGACY_KEY;
  if (legacySecret && legacySecret.trim() && (!isProd || !isPlaceholderSecret(legacySecret))) {
    const legKey = getDerivedKey("arthax-credential-salt", context, legacySecret.trim());
    if (tryDecryptWithKey(legKey)) {
      return { format: "enc_v1", keySource: "enc_v1_legacy", needsRotation: true };
    }
  }

  if (!isProd) {
    const devKey = getDerivedKey("arthax-credential-salt", context, "test-master-encryption-key-32-chars-long!");
    if (tryDecryptWithKey(devKey)) {
      return { format: "enc_v1", keySource: "enc_v1_dev_fallback", needsRotation: true };
    }
  }

  return { format: "enc_v1", keySource: "enc_v1_unreadable", needsRotation: false };
}

/**
 * Forces fresh encryption under the active ENCRYPTION_MASTER_KEY (even for existing enc:v1: rows)
 * and verifies immediate decryption with only the primary key material.
 */
export function reEncryptToPrimaryMasterKey(
  rawOrCiphertext: string | null | undefined,
  context: string = "broker-credentials"
): { rotated: boolean; previousSource: EncryptionKeyLineageSource; value: string | null } {
  const lineage = inspectEncryptionLineage(rawOrCiphertext, context);
  if (lineage.keySource === "empty") {
    return { rotated: false, previousSource: "empty", value: null };
  }
  if (!lineage.needsRotation) {
    return { rotated: false, previousSource: lineage.keySource, value: rawOrCiphertext ?? null };
  }

  const plaintext = decryptSensitiveData(rawOrCiphertext, context, { allowPlaintextFallback: true });
  if (!plaintext) {
    return { rotated: false, previousSource: lineage.keySource, value: null };
  }

  // Encrypt fresh envelope directly using active ENCRYPTION_MASTER_KEY (bypass idempotency check)
  const key = getDerivedKey("arthax-credential-salt", context);
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv, { authTagLength: AUTH_TAG_LENGTH });
  let ciphertext = cipher.update(plaintext, "utf8", "hex");
  ciphertext += cipher.final("hex");
  const authTag = cipher.getAuthTag().toString("hex");
  const freshEnvelope = `enc:${ENCRYPTION_VERSION}:${iv.toString("hex")}:${authTag}:${ciphertext}`;

  const postLineage = inspectEncryptionLineage(freshEnvelope, context);
  if (postLineage.keySource !== "enc_v1_primary") {
    throw new Error(`[Crypto Rotation] Post-rotation primary key verification failed (${postLineage.keySource})`);
  }
  return { rotated: true, previousSource: lineage.keySource, value: freshEnvelope };
}

/**
 * Masks an API key for safe UI rendering and client response.
 * Example: 'abcdef123456789' -> 'abc•••••789'
 */
export function maskApiKey(apiKey: string | null | undefined): string | null {
  if (!apiKey || typeof apiKey !== "string") return null;
  const clean = apiKey.trim();
  if (clean.length <= 6) return "••••••";
  return `${clean.slice(0, 3)}•••••${clean.slice(-3)}`;
}

/**
 * Constant-time string comparison preventing timing attacks.
 * Pre-hashes with SHA-256 to guarantee fixed 32-byte buffers and prevent length-leakage.
 */
export function constantTimeCompare(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const hashA = crypto.createHash("sha256").update(a).digest();
  const hashB = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

/**
 * Mints a short-lived (default 120s, capped at 300s), signed HS256 per-user
 * delegation assertion token for server-to-server calls to the Python calculation
 * engine, preventing arbitrary X-User-Id impersonation if an internal header leaks.
 * Never call from browser/client code.
 */
export function createServiceDelegationToken(
  userId: string,
  ttlSecondsOrUnused?: number | string,
  maybeTtlSeconds: number = 120
): string {
  const cleanUserId = (userId || "").trim();
  // Strictly require distinct SERVICE_DELEGATION_SECRET; never fall back to INTERNAL_SERVICE_KEY.
  const baseSecret = (process.env.SERVICE_DELEGATION_SECRET || "").trim();
  const ttlSeconds = typeof ttlSecondsOrUnused === "number" ? ttlSecondsOrUnused : maybeTtlSeconds;
  if (!cleanUserId || !baseSecret) {
    return "";
  }
  if (isProductionOrPreviewEnv() && isPlaceholderSecret(baseSecret)) {
    return "";
  }

  const signingKey = crypto
    .createHmac("sha256", baseSecret)
    .update("arthax-service-delegation-v1")
    .digest();

  const now = Math.floor(Date.now() / 1000);
  const boundedTtl = Math.min(Math.max(10, Math.floor(ttlSeconds)), 300);

  const b64url = (obj: Record<string, unknown>) =>
    Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");

  const headerB64 = b64url({ alg: "HS256", typ: "JWT" });
  const payloadB64 = b64url({
    sub: cleanUserId,
    iss: "arthax-nextjs",
    aud: "arthax-calc-engine",
    scope: "service:tenant_act",
    iat: now,
    exp: now + boundedTtl,
    jti: crypto.randomBytes(12).toString("hex"),
  });

  const sig = crypto
    .createHmac("sha256", signingKey)
    .update(`${headerB64}.${payloadB64}`)
    .digest("base64url");

  return `${headerB64}.${payloadB64}.${sig}`;
}
