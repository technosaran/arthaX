import { NextRequest } from "next/server";
import crypto from "crypto";
import { constantTimeCompare } from "./crypto";

const KNOWN_PLACEHOLDER_OAUTH_SECRETS = new Set([
  "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff",
  "00112233445566778899aabbccddeeff",
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "dev-testing-oauth-state-secret-32-chars-long!",
  "test-master-encryption-key-32-chars-long!",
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

function isPlaceholderOAuthSecret(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (!normalized) return true;
  if (KNOWN_PLACEHOLDER_OAUTH_SECRETS.has(normalized)) return true;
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
  return /^(.)\1+$/.test(normalized);
}

/**
 * Enterprise OAuth Security Architecture
 * Enforces dedicated secret isolation, CSRF mitigation, PKCE validation,
 * cryptographic state verification, and session binding.
 */

/**
 * Retrieves the dedicated OAuth state signing secret.
 * In production, strictly requires OAUTH_STATE_SECRET and fails closed.
 * Never uses database administrative credentials (SUPABASE_SERVICE_ROLE_KEY)
 * or general data encryption keys (ENCRYPTION_MASTER_KEY) as implicit signing keys.
 */
export function getOAuthStateSigningSecret(): string {
  const isProd =
    process.env.NODE_ENV === "production" ||
    process.env.VERCEL_ENV === "production" ||
    process.env.VERCEL_ENV === "preview";
  const secret = process.env.OAUTH_STATE_SECRET;
  if (secret && secret.trim().length > 0) {
    if (isProd && isPlaceholderOAuthSecret(secret)) {
      throw new Error(
        "[OAuth Security] OAUTH_STATE_SECRET is set to a placeholder/example value in production environment. Failing closed to prevent unauthorized state manipulation or key confusion."
      );
    }
    return secret.trim();
  }

  if (isProd) {
    throw new Error(
      "[OAuth Security] OAUTH_STATE_SECRET is not configured in production environment. Failing closed to prevent unauthorized state manipulation or key confusion."
    );
  }

  // Explicit test / development secret only
  return "dev-testing-oauth-state-secret-32-chars-long!";
}

export interface OAuthStatePayload {
  userId: string;
  nonce: string;
  exp: number;
}

/**
 * Generates an HMAC-SHA256 signed, base64url-encoded state parameter.
 * Binds the initiating user's ID, a cryptographically random nonce, and expiration.
 */
export function createSignedOAuthState(params: {
  userId: string;
  nonce: string;
  expiresInSeconds?: number;
}): string {
  if (!params.userId || !params.userId.trim()) {
    throw new Error("[OAuth Security] userId is required to create signed OAuth state");
  }
  if (!params.nonce || !params.nonce.trim()) {
    throw new Error("[OAuth Security] nonce is required to create signed OAuth state");
  }

  const signingSecret = getOAuthStateSigningSecret();
  const exp = Date.now() + (params.expiresInSeconds ?? 900) * 1000; // default 15 minutes

  const statePayload = JSON.stringify({
    userId: params.userId.trim(),
    nonce: params.nonce.trim(),
    exp,
  });

  const sig = crypto.createHmac("sha256", signingSecret).update(statePayload).digest("hex");
  return Buffer.from(JSON.stringify({ payload: statePayload, sig })).toString("base64url");
}

/**
 * Verifies the integrity, signature, expiration, and format of an incoming OAuth state parameter.
 * Uses timing-safe constant-time comparison to prevent side-channel timing attacks.
 */
export function verifySignedOAuthState(rawState: string): OAuthStatePayload {
  if (!rawState || typeof rawState !== "string") {
    throw new Error("Missing or invalid OAuth state parameter");
  }

  const signingSecret = getOAuthStateSigningSecret();

  let parsedEnvelope: { payload?: string; sig?: string };
  try {
    const jsonStr = Buffer.from(rawState, "base64url").toString("utf-8");
    parsedEnvelope = JSON.parse(jsonStr);
  } catch {
    throw new Error("Malformed OAuth state encoding");
  }

  if (!parsedEnvelope.payload || !parsedEnvelope.sig) {
    throw new Error("Invalid OAuth state envelope structure");
  }

  const expectedSig = crypto.createHmac("sha256", signingSecret).update(parsedEnvelope.payload).digest("hex");

  // Constant-time comparison with pre-hashed SHA-256 to prevent length leakage & timing attacks
  if (!constantTimeCompare(parsedEnvelope.sig, expectedSig)) {
    throw new Error("Invalid state signature");
  }

  let payload: OAuthStatePayload;
  try {
    payload = JSON.parse(parsedEnvelope.payload);
  } catch {
    throw new Error("Malformed OAuth state payload JSON");
  }

  if (!payload.userId || typeof payload.userId !== "string") {
    throw new Error("Invalid user ID in state");
  }

  if (!payload.nonce || typeof payload.nonce !== "string") {
    throw new Error("Invalid nonce in state");
  }

  if (typeof payload.exp !== "number" || Date.now() > payload.exp) {
    throw new Error("OAuth state expired. Please try connecting again.");
  }

  return payload;
}

/**
 * Derives trusted public origin from request and environment.
 * Prevents host header poisoning and open-redirect vulnerabilities.
 */
export function getTrustedOrigin(req: Request | NextRequest): string {
  const isProd =
    process.env.NODE_ENV === "production" ||
    process.env.VERCEL_ENV === "production" ||
    process.env.VERCEL_ENV === "preview";
  const configuredOrigins = [
    process.env.NEXT_PUBLIC_APP_URL,
    process.env.APP_ORIGIN,
    ...(process.env.VERCEL_URL ? [`https://${process.env.VERCEL_URL.trim()}`] : []),
    ...(process.env.VERCEL_BRANCH_URL ? [`https://${process.env.VERCEL_BRANCH_URL.trim()}`] : []),
    ...(process.env.VERCEL_PROJECT_PRODUCTION_URL
      ? [`https://${process.env.VERCEL_PROJECT_PRODUCTION_URL.trim()}`]
      : []),
    ...(process.env.OAUTH_ALLOWED_ORIGINS || "").split(","),
  ]
    .map((value) => value?.trim())
    .filter((value): value is string => Boolean(value))
    .map((value) => {
      let parsed: URL;
      try {
        parsed = new URL(value);
      } catch {
        throw new Error("[OAuth Security] Configured OAuth origin is not a valid URL");
      }
      if (isProd && parsed.protocol !== "https:") {
        throw new Error("[OAuth Security] Production OAuth origins must use HTTPS");
      }
      return parsed.origin;
    });
  const allowedOrigins = new Set([
    "https://arthax.vercel.app",
    "https://arthax.technosaran.me",
    ...configuredOrigins,
  ]);
  const { origin: requestOrigin, hostname: requestHostname } = new URL(req.url);
  const normalizedRequestOrigin = new URL(requestOrigin).origin;
  if (allowedOrigins.has(normalizedRequestOrigin)) {
    const forwardedHost = req.headers.get("x-forwarded-host")?.trim();
    const rawProto = (req.headers.get("x-forwarded-proto") || "https").toLowerCase();
    if (forwardedHost && /^[a-z0-9.-]+(:\d+)?$/i.test(forwardedHost)) {
      const forwardedProto = !isProd && rawProto === "http" ? "http" : "https";
      try {
        const forwardedOrigin = new URL(`${forwardedProto}://${forwardedHost}`).origin;
        if (allowedOrigins.has(forwardedOrigin)) {
          return forwardedOrigin;
        }
      } catch {
        // Ignore malformed forwarded-host
      }
    }
    return normalizedRequestOrigin;
  }

  const forwardedHost = req.headers.get("x-forwarded-host")?.trim();
  const rawProto = (req.headers.get("x-forwarded-proto") || "https").toLowerCase();
  if (forwardedHost && !forwardedHost.includes(",") && /^[a-z0-9.-]+(:\d+)?$/i.test(forwardedHost)) {
    const forwardedProto = !isProd && rawProto === "http" ? "http" : "https";
    try {
      const forwardedOrigin = new URL(`${forwardedProto}://${forwardedHost}`).origin;
      if (allowedOrigins.has(forwardedOrigin)) {
        return forwardedOrigin;
      }
    } catch {
      // Ignore malformed forwarded-host values and fail closed below in production.
    }
  }

  if (!isProd && (requestHostname === "localhost" || requestHostname === "127.0.0.1")) {
    return normalizedRequestOrigin;
  }
  if (isProd) {
    throw new Error("[OAuth Security] Request host is not an explicitly trusted OAuth origin");
  }
  return configuredOrigins[0] || normalizedRequestOrigin;
}
