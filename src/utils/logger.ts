type LogLevel = "debug" | "info" | "warn" | "error";

interface LogPayload {
  message: string;
  level?: LogLevel;
  context?: string;
  metadata?: Record<string, unknown>;
  error?: Error | unknown;
}

const SENSITIVE_KEYS = new Set([
  "password",
  "passwords",
  "password_candidates",
  "bank_password",
  "token",
  "secret",
  "api_key",
  "apikey",
  "api_secret",
  "apisecret",
  "authorization",
  "auth",
  "bearer",
  "access_token",
  "refresh_token",
  "service_role",
  "service_key",
  "cookie",
  "cookies",
  "totp",
  "totp_secret",
  "totpsecret",
  "totp_code",
  "twofa_value",
  "pin",
  "cvv",
  "pan",
  "saved_pan",
  "aadhaar",
  "dob",
  "phone",
  "mobile",
  "email",
  "email_address",
  "account_number",
  "bank_account",
  "session_token",
  "request_token",
  "public_token",
  "kite_secret",
  "private_key",
  "encryption_key",
  "master_key",
  "client_secret",
  "code_verifier",
  "passphrase",
  "signature",
  "auth_tag",
  "checksum",
  "narration",
  "original_narration",
  "normalized_narration",
  "opening_balance",
  "closing_balance",
  "ifsc",
  "content_base64",
  "upi_vpa",
  "upi_id",
]);

function isSensitiveKeyName(key: string): boolean {
  const lowKey = key.toLowerCase();
  if (SENSITIVE_KEYS.has(lowKey)) return true;
  return (
    lowKey.includes("token") ||
    lowKey.includes("secret") ||
    lowKey.includes("password") ||
    lowKey.includes("credential") ||
    lowKey.includes("key") ||
    lowKey.includes("cookie") ||
    lowKey.includes("bearer") ||
    lowKey.includes("passphrase") ||
    lowKey.includes("signature") ||
    lowKey === "pan" ||
    lowKey.endsWith("_pan") ||
    lowKey.startsWith("pan_") ||
    lowKey.endsWith("_auth")
  );
}

/**
 * Redacts sensitive fields (passwords, tokens, keys, PII) from structured logs
 * with circular-reference protection.
 */
export function sanitizeMetadata(obj: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (obj === null || obj === undefined) return obj;
  if (typeof obj === "string") return scrubSensitiveString(obj);
  if (typeof obj === "bigint") return obj.toString();
  if (typeof obj !== "object") return obj;
  if (depth > 6) return "[TRUNCATED]";

  if (seen.has(obj)) return "[Circular]";
  seen.add(obj);

  if (Array.isArray(obj)) {
    return obj.map((item) => sanitizeMetadata(item, depth + 1, seen));
  }

  if (obj instanceof Error) {
    return scrubSensitiveString(obj.stack || obj.message);
  }

  const sanitized: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(obj as Record<string, unknown>)) {
    if (isSensitiveKeyName(key)) {
      sanitized[key] = "[REDACTED]";
    } else {
      sanitized[key] = sanitizeMetadata(val, depth + 1, seen);
    }
  }
  return sanitized;
}

/**
 * Scrub sensitive secrets, tokens, JWTs, PANs, and passwords from raw log strings.
 */
export function scrubSensitiveString(text: string): string {
  if (!text || typeof text !== "string") return text;
  return text
    .replace(/Bearer\s+[A-Za-z0-9_\-\.]+/gi, "Bearer [REDACTED]")
    .replace(/\btoken\s+[A-Za-z0-9_-]{4,}:[A-Za-z0-9_-]{4,}/gi, "token [REDACTED]")
    .replace(/\beyJ[a-zA-Z0-9_\-]{8,}\.[a-zA-Z0-9_\-]{8,}\.[a-zA-Z0-9_\-]+\b/g, "[REDACTED_JWT]")
    .replace(/\/bot\d+:[A-Za-z0-9_-]{20,}\//g, "/bot[REDACTED]/")
    .replace(/\b[A-Z]{5}\d{4}[A-Z]\b/g, "[REDACTED_PAN]")
    .replace(/(?<![0-9a-fA-F-])([2-9]\d{3}[\s-]?\d{4}[\s-]?\d{4})(?![0-9a-fA-F-])/g, "[REDACTED_AADHAAR]")
    .replace(/([?&](?:code|request_token|access_token|refresh_token|state)=)([^&\s]+)/gi, "$1[REDACTED]")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[REDACTED_EMAIL]")
    .replace(
      /(["']?(?:password|api_?key|api_?secret|client_?secret|code_?verifier|secret|totp(?:_secret)?|twofa_value|token|access_token|refresh_token|signature|checksum)["']?\s*[:=]\s*["']?)(?!\[REDACTED(?:_[A-Z]+)?\])([^"'\s,;}\]]+)/gi,
      "$1[REDACTED]"
    );
}

function formatUnknownError(err: unknown): string {
  if (err instanceof Error) {
    const body = err.stack || err.message;
    return err.name && body && !body.startsWith(err.name) ? `${err.name}: ${body}` : body || err.name;
  }
  if (err && typeof err === "object") {
    try {
      return JSON.stringify(sanitizeMetadata(err));
    } catch {
      return "[Unserializable Error Object]";
    }
  }
  return String(err);
}

class StructuredLogger {
  private format(payload: LogPayload): string {
    const timestamp = new Date().toISOString();
    const level = payload.level || "info";
    const context = payload.context ? `[${payload.context}]` : "[App]";
    const cleanMessage = scrubSensitiveString(payload.message);
    let meta = "";
    if (payload.metadata) {
      try {
        meta = JSON.stringify(sanitizeMetadata(payload.metadata));
      } catch {
        meta = "[Unserializable Metadata]";
      }
    }
    const rawError =
      payload.error !== undefined && payload.error !== null
        ? ` Error: ${formatUnknownError(payload.error)}`
        : "";
    const cleanError = scrubSensitiveString(rawError);

    return `${timestamp} ${level.toUpperCase()} ${context} ${cleanMessage}${meta ? ` Meta: ${meta}` : ""}${cleanError}`;
  }

  debug(message: string, context?: string, metadata?: Record<string, unknown>) {
    if (process.env.NODE_ENV !== "production") {
      console.debug(this.format({ message, level: "debug", context, metadata }));
    }
  }

  info(message: string, context?: string, metadata?: Record<string, unknown>) {
    console.info(this.format({ message, level: "info", context, metadata }));
  }

  warn(message: string, context?: string, metadata?: Record<string, unknown>, error?: unknown) {
    console.warn(this.format({ message, level: "warn", context, metadata, error }));
  }

  error(message: string, context?: string, error?: unknown, metadata?: Record<string, unknown>) {
    console.error(this.format({ message, level: "error", context, metadata, error }));
  }
}

export const logger = new StructuredLogger();
