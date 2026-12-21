import crypto from "crypto";
import { constantTimeCompare, isPlaceholderSecret, isProductionOrPreviewEnv } from "./crypto";
import { getSafeRedisStrictBridge } from "@/lib/backend/redisStrictBridge";
import { safeGetCachedDataStrict } from "./coalesce";

const MCP_TOKEN_PREFIX = "ax_mcp_";
const DEFAULT_MCP_TOKEN_TTL_SECONDS = 365 * 24 * 60 * 60;
const MCP_REVOCATION_TTL_SECONDS = 366 * 24 * 60 * 60;

export interface PersonalMcpTokenPayload {
  sub: string;
  iat: number;
  iatMs?: number;
  exp: number;
  jti?: string;
  scope: "mcp";
}

function getMcpSigningKey(): Buffer {
  const isProd = isProductionOrPreviewEnv();
  const dedicated = process.env.MCP_TOKEN_SECRET?.trim();
  if (dedicated) {
    if (isProd && isPlaceholderSecret(dedicated)) {
      throw new Error(
        "[MCP Security] MCP_TOKEN_SECRET is set to a placeholder/example value in production."
      );
    }
    return Buffer.from(
      crypto.hkdfSync(
        "sha256",
        Buffer.from(dedicated),
        Buffer.from("arthax-mcp-token-salt"),
        Buffer.from("personal-mcp-bearer-v1"),
        32
      )
    );
  }

  const fallbackMaster =
    process.env.ENCRYPTION_MASTER_KEY?.trim() ||
    process.env.OAUTH_STATE_SECRET?.trim();
  if (fallbackMaster) {
    if (isProd && isPlaceholderSecret(fallbackMaster)) {
      throw new Error(
        "[MCP Security] Fallback MCP signing secret is set to a placeholder/example value in production."
      );
    }
    return Buffer.from(
      crypto.hkdfSync(
        "sha256",
        Buffer.from(fallbackMaster),
        Buffer.from("arthax-mcp-token-salt"),
        Buffer.from("personal-mcp-bearer-v1"),
        32
      )
    );
  }

  if (isProd) {
    throw new Error(
      "[MCP Security] MCP_TOKEN_SECRET (or ENCRYPTION_MASTER_KEY) must be configured in production."
    );
  }

  return Buffer.from(
    crypto.hkdfSync(
      "sha256",
      Buffer.from("dev-testing-mcp-token-secret-32-chars!"),
      Buffer.from("arthax-mcp-token-salt"),
      Buffer.from("personal-mcp-bearer-v1"),
      32
    )
  );
}

/**
 * Mints an HMAC-SHA256 signed personal MCP bearer token bound strictly to one userId.
 */
export function createPersonalMcpToken(
  userId: string,
  ttlSeconds: number = DEFAULT_MCP_TOKEN_TTL_SECONDS
): string {
  const cleanUserId = userId?.trim();
  if (!cleanUserId) {
    throw new Error("[MCP Security] userId is required to mint an MCP token.");
  }

  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const payload: PersonalMcpTokenPayload = {
    sub: cleanUserId,
    iat: nowSec,
    iatMs: nowMs,
    exp: nowSec + Math.max(60, ttlSeconds),
    jti: crypto.randomBytes(12).toString("hex"),
    scope: "mcp",
  };

  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const key = getMcpSigningKey();
  const sig = crypto.createHmac("sha256", key).update(payloadB64).digest("base64url");
  return `${MCP_TOKEN_PREFIX}${payloadB64}.${sig}`;
}

/**
 * Verifies signature, format, scope, and expiration of a personal MCP bearer token.
 */
export function verifyPersonalMcpToken(token: string): PersonalMcpTokenPayload | null {
  if (!token || typeof token !== "string" || !token.startsWith(MCP_TOKEN_PREFIX)) {
    return null;
  }

  const body = token.slice(MCP_TOKEN_PREFIX.length);
  const dotIdx = body.indexOf(".");
  if (dotIdx <= 0 || dotIdx === body.length - 1) {
    return null;
  }

  const payloadB64 = body.slice(0, dotIdx);
  const sig = body.slice(dotIdx + 1);

  try {
    const key = getMcpSigningKey();
    const expectedSig = crypto.createHmac("sha256", key).update(payloadB64).digest("base64url");
    if (!constantTimeCompare(sig, expectedSig)) {
      return null;
    }

    const decoded = JSON.parse(
      Buffer.from(payloadB64, "base64url").toString("utf8")
    ) as Partial<PersonalMcpTokenPayload>;

    if (
      !decoded ||
      typeof decoded.sub !== "string" ||
      !decoded.sub.trim() ||
      decoded.scope !== "mcp" ||
      typeof decoded.exp !== "number"
    ) {
      return null;
    }

    if (Math.floor(Date.now() / 1000) > decoded.exp) {
      return null;
    }

    return decoded as PersonalMcpTokenPayload;
  } catch {
    return null;
  }
}

/**
 * Revokes all personal MCP tokens issued for a user prior to the current timestamp.
 * Uses fail-closed Redis write + read-back verification whenever Redis is configured
 * or running in production/preview, refusing to report success on failed/unverified writes.
 */
export async function revokeUserMcpTokens(
  userId: string,
  options?: { strict?: boolean }
): Promise<number> {
  const cleanUserId = userId?.trim();
  if (!cleanUserId) {
    throw new Error("[MCP Security] userId is required to revoke MCP tokens.");
  }
  const revKey = `arthax:mcp:revoked_before:${cleanUserId}`;
  const revokedBefore = Date.now() / 1000;
  const isProd = isProductionOrPreviewEnv();
  const bridge = getSafeRedisStrictBridge();

  const hasRedisClient = Boolean(bridge.redisClient);
  const configured = bridge.configured || hasRedisClient;
  const mustEnforceStrict = Boolean(options?.strict || isProd || configured);

  if (bridge.setCachedDataStrict) {
    if (!mustEnforceStrict && !hasRedisClient) {
      // Unconfigured non-prod/test environment with no Redis client: nothing to persist remotely
      return revokedBefore;
    }
    await bridge.setCachedDataStrict(revKey, revokedBefore, MCP_REVOCATION_TTL_SECONDS);
  } else if (bridge.setCachedData) {
    if (mustEnforceStrict && !hasRedisClient && !bridge.configured && !bridge.setCachedData) {
      throw new Error("[MCP Security] Redis client unavailable for fail-closed MCP token revocation.");
    }
    await bridge.setCachedData(revKey, revokedBefore, MCP_REVOCATION_TTL_SECONDS);
  } else {
    if (mustEnforceStrict) {
      throw new Error("[MCP Security] Redis write helper unavailable for MCP token revocation.");
    }
    return revokedBefore;
  }

  // Verify the revocation cutoff was actually persisted before reporting success
  const verifyRes = await safeGetCachedDataStrict<number | string>(revKey);
  if (verifyRes.status !== "hit") {
    if (mustEnforceStrict || Boolean(bridge.setCachedData)) {
      throw new Error("[MCP Security] Failed to verify MCP token revocation persistence in Redis.");
    }
    return revokedBefore;
  }

  const persistedCutoff = typeof verifyRes.data === "number" ? verifyRes.data : Number(verifyRes.data);
  if (!Number.isFinite(persistedCutoff) || persistedCutoff < revokedBefore) {
    throw new Error("[MCP Security] Persisted MCP revocation timestamp failed verification check.");
  }

  return revokedBefore;
}

/**
 * Verifies a personal MCP token and checks Redis revocation cutoff for that user.
 */
export async function verifyPersonalMcpTokenAsync(token: string): Promise<PersonalMcpTokenPayload | null> {
  const payload = verifyPersonalMcpToken(token);
  if (!payload) return null;

  const isProd =
    process.env.NODE_ENV === "production" ||
    process.env.VERCEL_ENV === "production" ||
    process.env.VERCEL_ENV === "preview";

  try {
    const revRes = await safeGetCachedDataStrict<number>(`arthax:mcp:revoked_before:${payload.sub}`);
    if (revRes.status === "unavailable") {
      // Fail closed in production/preview when Redis is unavailable so revoked tokens aren't accepted
      if (isProd || revRes.configured) {
        return null;
      }
    } else if (revRes.status === "hit") {
      const revokedBefore = revRes.data;
      if (typeof revokedBefore === "number" && Number.isFinite(revokedBefore)) {
        const cutoffSec = revokedBefore > 1e12 ? revokedBefore / 1000 : revokedBefore;
        const issuedSec = typeof payload.iatMs === "number" ? payload.iatMs / 1000 : payload.iat;
        if (Number.isInteger(cutoffSec)) {
          if (payload.iat <= cutoffSec && (typeof payload.iatMs !== "number" || issuedSec <= cutoffSec)) {
            return null;
          }
        } else if (issuedSec <= cutoffSec) {
          return null;
        }
      }
    }
  } catch {
    if (isProd) {
      return null;
    }
  }

  return payload;
}
