import { NextRequest } from "next/server";
import { hasExplicitAuthTokenHeader } from "@/lib/backend/requestSecurity";
import { getAuthenticatedUser } from "@/utils/auth";
import { constantTimeCompare, isPlaceholderSecret, isProductionOrPreviewEnv } from "@/utils/crypto";
import { verifyPersonalMcpTokenAsync } from "@/utils/mcpAuth";

const BASE_CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "Authorization, Content-Type, x-mcp-client, x-api-key, api-key, x-mcp-key, x-token, x-user-id, accept",
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
  Vary: "Origin",
};

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isAllowedMcpOrigin(origin: string): boolean {
  const normalized = origin.trim().replace(/\/+$/, "").toLowerCase();
  if (!normalized) return false;

  const configured = (process.env.MCP_ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, "").toLowerCase())
    .filter(Boolean);
  const envOrigins = [
    process.env.NEXT_PUBLIC_APP_URL,
    process.env.APP_ORIGIN,
    "https://arthax.vercel.app",
    "https://arthax.technosaran.me",
    ...configured,
  ]
    .filter((v): v is string => Boolean(v))
    .map((v) => v.trim().replace(/\/+$/, "").toLowerCase());

  if (envOrigins.includes(normalized)) return true;

  const isProduction =
    process.env.NODE_ENV === "production" || process.env.VERCEL_ENV === "production";
  if (isProduction) {
    return false;
  }

  try {
    const parsed = new URL(normalized);
    if (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") {
      return parsed.protocol === "http:" || parsed.protocol === "https:";
    }
  } catch {
    return false;
  }
  return false;
}

export function getCorsHeaders(req?: NextRequest): Record<string, string> {
  const origin = req?.headers.get("origin");
  if (!origin) {
    // Non-browser MCP desktop/CLI clients do not send an Origin header
    return {
      ...BASE_CORS_HEADERS,
      "Access-Control-Allow-Origin": "*",
    };
  }
  if (isAllowedMcpOrigin(origin)) {
    return {
      ...BASE_CORS_HEADERS,
      "Access-Control-Allow-Origin": origin,
      Vary: "Origin",
    };
  }
  return {
    ...BASE_CORS_HEADERS,
    Vary: "Origin",
  };
}

function extractHeaderToken(req: NextRequest): string {
  const authHeader = req.headers.get("authorization") || "";
  const apiKeyHeader =
    req.headers.get("x-api-key") ||
    req.headers.get("api-key") ||
    req.headers.get("x-mcp-key") ||
    req.headers.get("x-token") ||
    "";

  let raw = (apiKeyHeader || authHeader).trim();
  while (raw.toLowerCase().startsWith("bearer ")) {
    raw = raw.slice(7).trim();
  }
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    raw = raw.slice(1, -1).trim();
  }
  return raw;
}

/**
 * Authenticates remote MCP HTTP callers via signed personal token, configured key, or verified JWT.
 */
export type McpAuthMethod =
  | "mcp_token"
  | "admin_key"
  | "service_key"
  | "bearer_jwt"
  | "cookie_session";

export async function resolveMcpUser(
  req?: NextRequest
): Promise<{ userId: string | null; error: string | null; authMethod?: McpAuthMethod }> {
  if (!req) {
    return { userId: null, error: "No request provided" };
  }

  const raw = extractHeaderToken(req);

  // 1. Signed Personal MCP Bearer Token (ax_mcp_...) with Redis revocation check
  if (raw.startsWith("ax_mcp_")) {
    const verified = await verifyPersonalMcpTokenAsync(raw);
    if (verified) {
      return { userId: verified.sub, error: null, authMethod: "mcp_token" };
    }
    return {
      userId: null,
      error: "Unauthorized: Personal MCP token is invalid or expired. Generate a fresh token in Settings > Integrations.",
    };
  }

  // 2. Explicitly Configured Server-Side API Keys (never hardcoded in source)
  const isProd = isProductionOrPreviewEnv();
  const adminKey = process.env.ADMIN_API_KEY?.trim();
  if (raw && adminKey && (!isProd || !isPlaceholderSecret(adminKey)) && constantTimeCompare(raw, adminKey)) {
    const requestedUserId = req.headers.get("x-user-id")?.trim();
    if (requestedUserId) {
      if (!UUID_REGEX.test(requestedUserId)) {
        return { userId: null, error: "Unauthorized: Invalid x-user-id format." };
      }
      const allowedAdminUsers = new Set(
        (process.env.MCP_ADMIN_ALLOWED_USER_IDS || "")
          .split(",")
          .map((id) => id.trim())
          .filter((id) => UUID_REGEX.test(id))
      );
      if (allowedAdminUsers.has(requestedUserId)) {
        return { userId: requestedUserId, error: null, authMethod: "admin_key" };
      }
      return { userId: null, error: "Unauthorized: This user is not enabled for administrative MCP access." };
    }
  }

  const serviceKeys = [
    process.env.MCP_API_KEY,
    process.env.ARTHAX_MCP_KEY,
  ]
    .map((k) => k?.trim())
    .filter((k): k is string => Boolean(k && k.length > 0 && (!isProd || !isPlaceholderSecret(k))));

  const ownerUserId =
    process.env.TELEGRAM_AUTHORIZED_USER_ID ||
    process.env.ZERODHA_AUTHORIZED_USER_ID?.split(",")[0]?.trim() ||
    null;

  if (raw && serviceKeys.some((key) => constantTimeCompare(raw, key))) {
    if (!ownerUserId) {
      return {
        userId: null,
        error: "Server configuration error: Authorized owner user ID is not configured for service key access.",
      };
    }
    return { userId: ownerUserId, error: null, authMethod: "service_key" };
  }

  // 3. Verified Supabase Auth JWT or HTTP-only Session Cookies (disallowed on untrusted browser origins)
  const originHeader = req.headers.get("origin");
  if (!originHeader || isAllowedMcpOrigin(originHeader)) {
    try {
      const auth = await getAuthenticatedUser(req);
      if (auth.userId && !auth.error) {
        const authMethod: McpAuthMethod =
          hasExplicitAuthTokenHeader(req) || Boolean(raw) ? "bearer_jwt" : "cookie_session";
        return { userId: auth.userId, error: null, authMethod };
      }
    } catch {
      // Fall through to unified unauthorized error
    }
  }

  return {
    userId: null,
    error:
      "Unauthorized: Missing or invalid API token. Copy your personal MCP configuration from Settings > Integrations.",
  };
}
