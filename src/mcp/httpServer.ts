/**
 * arthaX Model Context Protocol (MCP) HTTP / SSE Server
 * Enables remote AI assistants (such as Muse, remote Claude agents, and cloud bots)
 * to securely communicate with the arthaX MCP server over HTTP + Server-Sent Events (SSE).
 */

import http, { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { createMcpServer } from "./server";
import { getMcpConfig, McpConfig } from "./config";
import { constantTimeCompare, maskApiKey } from "../utils/crypto";
import { verifyPersonalMcpTokenAsync } from "../utils/mcpAuth";

// Active sessions map: sessionId -> { transport, userId }
const activeSessions = new Map<string, { transport: SSEServerTransport; userId: string }>();
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_MCP_MESSAGE_BYTES = 256 * 1024;
const MAX_MCP_SESSIONS = 100;
const rateBuckets = new Map<string, { count: number; resetAt: number }>();

function checkLocalRateLimit(key: string, maxRequests = 120, windowMs = 60_000): boolean {
  const now = Date.now();
  if (rateBuckets.size > 1000) {
    for (const [k, v] of rateBuckets.entries()) {
      if (now > v.resetAt) rateBuckets.delete(k);
    }
  }
  const entry = rateBuckets.get(key);
  if (!entry || now > entry.resetAt) {
    rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  entry.count += 1;
  return entry.count <= maxRequests;
}

function isAllowedCorsOrigin(origin: string | undefined): string | null {
  if (!origin) return null;
  const normalized = origin.trim().replace(/\/+$/, "").toLowerCase();
  const configured = (process.env.MCP_ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, "").toLowerCase())
    .filter(Boolean);
  const allowed = new Set<string>([
    "https://arthax.vercel.app",
    "https://arthax.technosaran.me",
    ...(process.env.NEXT_PUBLIC_APP_URL ? [process.env.NEXT_PUBLIC_APP_URL.trim().replace(/\/+$/, "").toLowerCase()] : []),
    ...configured,
  ]);
  if (allowed.has(normalized)) return origin;
  const isProduction =
    process.env.NODE_ENV === "production" || process.env.VERCEL_ENV === "production";
  if (isProduction) {
    return null;
  }
  try {
    const parsed = new URL(normalized);
    if ((parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") && (parsed.protocol === "http:" || parsed.protocol === "https:")) {
      return origin;
    }
  } catch {
    return null;
  }
  return null;
}

function setCorsHeaders(req: IncomingMessage, res: ServerResponse) {
  const allowedOrigin = isAllowedCorsOrigin(req.headers.origin);
  if (allowedOrigin) {
    res.setHeader("Access-Control-Allow-Origin", allowedOrigin);
  }
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-User-Id, X-MCP-Key");
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
}

function sendJsonResponse(req: IncomingMessage, res: ServerResponse, statusCode: number, data: unknown) {
  setCorsHeaders(req, res);
  res.writeHead(statusCode, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data, null, 2));
}

/**
 * Resolves the effective user ID for /sse and /messages, enforcing fail-closed
 * ADMIN_API_KEY + UUID + MCP_ADMIN_ALLOWED_USER_IDS checks on X-User-Id overrides.
 */
function resolveTargetUserId(
  req: IncomingMessage,
  res: ServerResponse,
  authUserId: string,
  isAdminCaller: boolean
): string | null {
  const requestedUser = (req.headers["x-user-id"] as string | undefined)?.trim();
  if (!requestedUser) {
    return authUserId;
  }
  if (!isAdminCaller) {
    sendJsonResponse(req, res, 403, { error: "Forbidden", message: "X-User-Id override requires ADMIN_API_KEY." });
    return null;
  }
  if (!UUID_REGEX.test(requestedUser)) {
    sendJsonResponse(req, res, 400, { error: "Bad Request", message: "Invalid X-User-Id format." });
    return null;
  }
  const normalizedRequested = requestedUser.toLowerCase();
  const allowedAdminTargets = (process.env.MCP_ADMIN_ALLOWED_USER_IDS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => UUID_REGEX.test(s));
  if (allowedAdminTargets.length === 0 || !allowedAdminTargets.includes(normalizedRequested)) {
    sendJsonResponse(req, res, 403, { error: "Forbidden", message: "Target user is not in MCP_ADMIN_ALLOWED_USER_IDS." });
    return null;
  }
  return normalizedRequested;
}

export function startHttpServer(portOverride?: number) {
  const baseConfig: McpConfig = getMcpConfig();
  const port = portOverride !== undefined ? portOverride : parseInt(process.env.MCP_PORT || process.env.PORT || "3005", 10);
  const hostAddr = (process.env.MCP_HOST || "127.0.0.1").trim();
  const secretKey = (
    process.env.MCP_API_KEY ||
    process.env.ARTHAX_MCP_KEY ||
    ""
  ).trim();
  const adminKey = (process.env.ADMIN_API_KEY || "").trim();

  if (!secretKey && !adminKey) {
    throw new Error(
      "[arthaX MCP HTTP] MCP_API_KEY (or ARTHAX_MCP_KEY) must be configured before starting the HTTP/SSE server."
    );
  }

  const server = http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
    setCorsHeaders(req, res);

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const clientIp = req.socket.remoteAddress || "local";
    if (!checkLocalRateLimit(clientIp)) {
      sendJsonResponse(req, res, 429, { error: "Rate limit exceeded" });
      return;
    }

    const rawHost = req.headers.host;
    if (rawHost !== undefined && !/^(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(:\d+)?$/i.test(rawHost.trim())) {
      sendJsonResponse(req, res, 400, { error: "Bad Request", message: "Invalid Host header." });
      return;
    }
    const host = rawHost?.trim() || `localhost:${port}`;
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url || "/", `http://${host}`);
    } catch {
      sendJsonResponse(req, res, 400, { error: "Bad Request", message: "Invalid request URL." });
      return;
    }
    const pathname = parsedUrl.pathname;

    // Health Check Endpoint
    if (pathname === "/" || pathname === "/health") {
      sendJsonResponse(req, res, 200, {
        status: "healthy",
        service: "arthaX Model Context Protocol (MCP) Server",
        transport: "sse",
        version: "1.0.0",
        activeSessions: activeSessions.size,
        endpoints: {
          sse: "/sse",
          messages: "/messages",
        },
      });
      return;
    }

    // Verify Secret Token / API Key or signed Personal MCP Token strictly from headers
    const authHeader = req.headers.authorization;
    const bearerToken = authHeader?.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : null;
    const headerToken = req.headers["x-mcp-key"] as string | undefined;

    const providedToken = (bearerToken || headerToken || "").trim();

    let authUserId: string | null = null;
    let isAdminCaller = false;

    if (providedToken.startsWith("ax_mcp_")) {
      const verified = await verifyPersonalMcpTokenAsync(providedToken);
      if (verified) {
        authUserId = verified.sub;
      }
    } else if (adminKey && providedToken && constantTimeCompare(providedToken, adminKey)) {
      isAdminCaller = true;
      authUserId = baseConfig.userId;
    } else if (secretKey && providedToken && constantTimeCompare(providedToken, secretKey)) {
      authUserId = baseConfig.userId;
    }

    if (!authUserId) {
      sendJsonResponse(req, res, 401, {
        error: "Unauthorized",
        message: "Valid MCP Token required via 'Authorization: Bearer <token>' or 'X-MCP-Key' header.",
      });
      return;
    }

    // SSE Connection Initiation (GET /sse)
    if (pathname === "/sse" && req.method === "GET") {
      try {
        if (activeSessions.size >= MAX_MCP_SESSIONS) {
          sendJsonResponse(req, res, 503, { error: "Service Unavailable", message: "MCP session limit reached." });
          return;
        }
        // Only ADMIN_API_KEY callers may specify an explicit X-User-Id override
        const targetUserId = resolveTargetUserId(req, res, authUserId, isAdminCaller);
        if (!targetUserId) {
          return;
        }

        let userSessionsCount = 0;
        for (const s of activeSessions.values()) {
          if (s.userId === targetUserId) userSessionsCount += 1;
        }
        if (userSessionsCount >= 10) {
          sendJsonResponse(req, res, 429, { error: "Too Many Requests", message: "Per-user MCP session limit reached." });
          return;
        }

        const sessionConfig: McpConfig = {
          ...baseConfig,
          userId: targetUserId,
        };

        const transport = new SSEServerTransport("/messages", res);
        const sessionId = transport.sessionId;
        activeSessions.set(sessionId, { transport, userId: targetUserId });

        transport.onclose = () => {
          activeSessions.delete(sessionId);
          process.stderr.write(`[arthaX MCP HTTP] Session closed: ${sessionId} (Remaining: ${activeSessions.size})\n`);
        };

        process.stderr.write(
          `[arthaX MCP HTTP] New SSE connection established. Session: ${sessionId} | User: ${targetUserId}\n`
        );

        const mcpServer = createMcpServer(sessionConfig);
        await mcpServer.connect(transport);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[arthaX MCP HTTP] SSE connection error: ${message}\n`);
        if (!res.headersSent) {
          sendJsonResponse(req, res, 500, { error: "Failed to establish SSE transport" });
        }
      }
      return;
    }

    // JSON-RPC Message Receiver (POST /messages)
    if (pathname === "/messages" && req.method === "POST") {
      const contentLength = parseInt(String(req.headers["content-length"] || "0"), 10);
      if (Number.isFinite(contentLength) && contentLength > MAX_MCP_MESSAGE_BYTES) {
        sendJsonResponse(req, res, 413, { error: "Payload too large" });
        return;
      }

      // Enforce admin allowlist and session ownership: never permit caller A to invoke tools in caller B's SSE session
      const effectiveCallerUserId = resolveTargetUserId(req, res, authUserId, isAdminCaller);
      if (!effectiveCallerUserId) {
        return;
      }

      const sessionId = parsedUrl.searchParams.get("sessionId");
      if (!sessionId) {
        sendJsonResponse(req, res, 400, {
          error: "Bad Request",
          message: "Missing 'sessionId' query parameter.",
        });
        return;
      }

      const sessionEntry = activeSessions.get(sessionId);
      if (!sessionEntry) {
        sendJsonResponse(req, res, 404, {
          error: "Not Found",
          message: `Active session '${sessionId}' not found or has expired.`,
        });
        return;
      }

      if (sessionEntry.userId !== effectiveCallerUserId) {
        sendJsonResponse(req, res, 403, {
          error: "Forbidden",
          message: "Session belongs to a different user.",
        });
        return;
      }

      // Buffer, size-limit, and parse request body once before handing off to SSEServerTransport
      // so flowing-mode stream listeners and oversized 413 responses never race with getRawBody().
      let parsedBody: unknown;
      try {
        const chunks: Buffer[] = [];
        let receivedBytes = 0;
        let exceeded = false;

        await new Promise<void>((resolve, reject) => {
          req.on("data", (chunk: Buffer | string) => {
            if (exceeded) return;
            const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
            receivedBytes += buf.length;
            if (receivedBytes > MAX_MCP_MESSAGE_BYTES) {
              exceeded = true;
              req.destroy();
              resolve();
              return;
            }
            chunks.push(buf);
          });
          req.on("end", () => resolve());
          req.on("error", (err) => reject(err));
        });

        if (exceeded) {
          if (!res.headersSent) {
            sendJsonResponse(req, res, 413, { error: "Payload too large" });
          }
          return;
        }

        const rawStr = Buffer.concat(chunks).toString("utf8").trim();
        parsedBody = rawStr ? JSON.parse(rawStr) : {};
      } catch {
        if (!res.headersSent) {
          sendJsonResponse(req, res, 400, { error: "Bad Request", message: "Invalid JSON payload." });
        }
        return;
      }

      try {
        await sessionEntry.transport.handlePostMessage(req, res, parsedBody);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[arthaX MCP HTTP] Error handling message for session ${sessionId}: ${message}\n`);
        if (!res.headersSent) {
          sendJsonResponse(req, res, 500, { error: "Internal Server Error" });
        }
      }
      return;
    }

    sendJsonResponse(req, res, 404, {
      error: "Not Found",
      message: `Endpoint '${pathname}' not recognized. Use /sse to initiate an MCP SSE stream.`,
    });
  });

  server.listen(port, hostAddr, () => {
    process.stderr.write("\n=======================================================\n");
    process.stderr.write("   arthaX Model Context Protocol (MCP) HTTP Server     \n");
    process.stderr.write("=======================================================\n");
    process.stderr.write(`  Listening on:     http://${hostAddr}:${port}\n`);
    process.stderr.write(`  SSE Endpoint:     http://${hostAddr}:${port}/sse\n`);
    process.stderr.write(`  Messages URL:     http://${hostAddr}:${port}/messages\n`);
    process.stderr.write(`  Auth Token:       ${maskApiKey(secretKey || adminKey) || "[configured]"}\n`);
    process.stderr.write("=======================================================\n\n");
  });

  return server;
}

// When executed directly via `npx tsx src/mcp/httpServer.ts`
if (
  process.argv[1] &&
  (process.argv[1].endsWith("httpServer.ts") || process.argv[1].endsWith("httpServer.js"))
) {
  startHttpServer();
}
