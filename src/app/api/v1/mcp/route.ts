/**
 * arthaX Remote Model Context Protocol (MCP) HTTP Endpoint
 * Allows autonomous agents (Muse, Claude, Cursor, Antigravity) to securely query
 * and interact with arthaX over standard HTTP JSON-RPC without database credentials.
 * Authentication is enforced via signed personal MCP tokens, verified Supabase JWTs,
 * or explicitly configured server-side MCP_API_KEY secrets.
 */

import { NextRequest, NextResponse } from "next/server";
import { createMcpServer } from "@/mcp/server";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { rateLimit } from "@/utils/rateLimit";
import { getClientIp } from "@/lib/backend/requestIp";
import { getCorsHeaders, resolveMcpUser } from "@/lib/backend/mcpRouteAuth";
import { verifyMutationCsrfOrigin } from "@/lib/backend/requestSecurity";
import { safeServerErrorMessage } from "@/utils/apiResponse";

const MAX_MCP_BODY_BYTES = 1024 * 1024;
const MAX_MCP_BATCH_SIZE = 20;
export const maxDuration = 60;

export async function OPTIONS(): Promise<NextResponse>;
export async function OPTIONS(req: NextRequest): Promise<NextResponse>;
export async function OPTIONS(req?: NextRequest): Promise<NextResponse> {
  return new NextResponse(null, {
    status: 204,
    headers: getCorsHeaders(req),
  });
}

export async function GET(): Promise<NextResponse>;
export async function GET(req: NextRequest): Promise<NextResponse>;
export async function GET(req?: NextRequest): Promise<NextResponse> {
  const corsHeaders = getCorsHeaders(req);
  if (req) {
    const clientIp = getClientIp(req);
    const ipRl = await rateLimit(`mcp_get_ip:${clientIp}`, 120, 60, { failClosed: true });
    if (!ipRl.success) {
      return NextResponse.json(
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32005, message: "Rate limit exceeded. Please wait before retrying." },
        },
        { status: 429, headers: corsHeaders }
      );
    }
  }

  let authStatus = false;

  if (req) {
    const auth = await resolveMcpUser(req);
    if (auth.userId) {
      authStatus = true;
    }
  }

  return NextResponse.json(
    {
      status: "online",
      name: "arthaX",
      version: "1.0.0",
      protocol: "model-context-protocol",
      endpoint: "/api/v1/mcp",
      authentication: "Authorization: Bearer <personal-mcp-token-or-jwt>",
      authenticated: authStatus,
      description: "Remote HTTP MCP server for arthaX sovereign wealth and portfolio intelligence",
    },
    {
      headers: corsHeaders,
    }
  );
}

export async function POST(req: NextRequest) {
  const corsHeaders = getCorsHeaders(req);
  const clientIp = getClientIp(req);
  const ipRl = await rateLimit(`mcp_ip:${clientIp}`, 120, 60, { failClosed: true });
  if (!ipRl.success) {
    return NextResponse.json(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32005, message: "Rate limit exceeded. Please wait before retrying." },
      },
      { status: ipRl.backend === "fail_closed" ? 503 : 429, headers: corsHeaders }
    );
  }

  const rawContentType = (req.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (rawContentType !== "application/json" && !rawContentType.endsWith("+json")) {
    return NextResponse.json(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request: Content-Type must be application/json" },
      },
      { status: 415, headers: corsHeaders }
    );
  }

  // 1. Authenticate user strictly from signed personal MCP token, configured key, or verified JWT
  const auth = await resolveMcpUser(req);
  if (!auth.userId || auth.error) {
    return NextResponse.json(
      {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32000,
          message:
            auth.error ||
            "Unauthorized: Missing or invalid API token. Copy your personal MCP configuration from arthaX Settings > Integrations.",
        },
      },
      {
        status: 401,
        headers: corsHeaders,
      }
    );
  }

  if (auth.authMethod === "cookie_session") {
    const csrfError = verifyMutationCsrfOrigin(req, auth.userId);
    if (csrfError) {
      return NextResponse.json(
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32003, message: "Cross-origin cookie-authenticated MCP request rejected." },
        },
        { status: 403, headers: corsHeaders }
      );
    }
  }

  const userRl = await rateLimit(`mcp_user:${auth.userId}`, 60, 60, { failClosed: true });
  if (!userRl.success) {
    return NextResponse.json(
      {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32005,
          message: "User rate limit exceeded. Please wait before retrying.",
        },
      },
      { status: userRl.backend === "fail_closed" ? 503 : 429, headers: corsHeaders }
    );
  }

  // 2. Parse JSON-RPC payload
  let body: unknown;
  try {
    const declaredLength = Number(req.headers.get("content-length") || 0);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_MCP_BODY_BYTES) {
      return NextResponse.json(
        { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request body exceeds the 1 MiB limit." } },
        { status: 413, headers: corsHeaders }
      );
    }

    const reader = req.body?.getReader();
    if (!reader) {
      throw new Error("Missing request body");
    }
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_MCP_BODY_BYTES) {
        await reader.cancel();
        return NextResponse.json(
          { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request body exceeds the 1 MiB limit." } },
          { status: 413, headers: corsHeaders }
        );
      }
      chunks.push(value);
    }
    const bodyBytes = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      bodyBytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    body = JSON.parse(new TextDecoder().decode(bodyBytes));
  } catch {
    return NextResponse.json(
      {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32700,
          message: "Parse error: Invalid JSON in request body",
        },
      },
      {
        status: 400,
        headers: corsHeaders,
      }
    );
  }

  const isBatch = Array.isArray(body);
  if (
    (!isBatch && (typeof body !== "object" || body === null)) ||
    (isBatch && (body as unknown[]).length === 0)
  ) {
    return NextResponse.json(
      {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32600,
          message: "Invalid Request: Expected JSON-RPC object or non-empty array",
        },
      },
      { status: 400, headers: corsHeaders }
    );
  }
  if (isBatch && (body as unknown[]).length > MAX_MCP_BATCH_SIZE) {
    return NextResponse.json(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: `JSON-RPC batch exceeds the ${MAX_MCP_BATCH_SIZE}-request limit.` },
      },
      { status: 413, headers: corsHeaders }
    );
  }

  const isTestEnv = process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
  const supabaseUrl =
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    process.env.SUPABASE_URL ||
    (isTestEnv ? "https://example.supabase.co" : "");
  const supabaseKey =
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_SERVICE_KEY ||
    process.env.SUPABASE_SECRET_KEY ||
    (isTestEnv
      ? process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
        process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
        "test-dummy-service-role-key"
      : "");

  if (!supabaseUrl || !supabaseKey) {
    return NextResponse.json(
      {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32603,
          message: "MCP server configuration unavailable.",
        },
      },
      { status: 500, headers: corsHeaders }
    );
  }

  // 3. Initialize scoped McpServer for this user
  let server: ReturnType<typeof createMcpServer> | null = null;
  let clientTransport: InMemoryTransport | null = null;
  const pendingResponses = new Map<
    string | number,
    { resolve: (value: unknown) => void; timer: ReturnType<typeof setTimeout> }
  >();

  try {
    server = createMcpServer({
      supabaseUrl,
      supabaseKey,
      userId: auth.userId,
    });

    const [linkedClientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    clientTransport = linkedClientTransport;
    await server.connect(serverTransport);

    // Single multiplexed dispatcher so concurrent JSON-RPC batch calls match their exact IDs
    clientTransport.onmessage = (responseMsg: unknown) => {
      if (responseMsg && typeof responseMsg === "object" && "id" in responseMsg) {
        const msgId = (responseMsg as { id?: string | number | null }).id;
        if (msgId !== undefined && msgId !== null) {
          const entry = pendingResponses.get(msgId);
          if (entry) {
            clearTimeout(entry.timer);
            pendingResponses.delete(msgId);
            entry.resolve(responseMsg);
          }
        }
      }
    };

    const executeCall = (rpcMsg: unknown): Promise<unknown> => {
      if (!rpcMsg || typeof rpcMsg !== "object" || Array.isArray(rpcMsg)) {
        return Promise.resolve({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Invalid Request" },
        });
      }

      const msgObj = rpcMsg as Record<string, unknown>;
      const msgId = msgObj.id;

      if (msgId === undefined || msgId === null) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return clientTransport!.send(msgObj as any).then(() => null);
      }

      if (typeof msgId !== "string" && typeof msgId !== "number") {
        return Promise.resolve({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Invalid JSON-RPC id" },
        });
      }

      if (pendingResponses.has(msgId)) {
        return Promise.resolve({
          jsonrpc: "2.0",
          id: msgId,
          error: { code: -32600, message: "Duplicate JSON-RPC id in batch" },
        });
      }

      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          pendingResponses.delete(msgId);
          resolve({
            jsonrpc: "2.0",
            id: msgId,
            error: {
              code: -32603,
              message: "Internal error: MCP request timed out after 15 seconds",
            },
          });
        }, 15000);

        pendingResponses.set(msgId, { resolve, timer });

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        clientTransport!.send(msgObj as any).catch((err: unknown) => {
          clearTimeout(timer);
          pendingResponses.delete(msgId);
          const errMsg = safeServerErrorMessage(err, "Failed to process MCP request");
          resolve({
            jsonrpc: "2.0",
            id: msgId,
            error: {
              code: -32603,
              message: errMsg,
            },
          });
        });
      });
    };

    if (isBatch) {
      const responses = await Promise.all((body as unknown[]).map(executeCall));
      return NextResponse.json(responses.filter(Boolean), { headers: corsHeaders });
    }

    const response = await executeCall(body);
    if (!response) {
      return new NextResponse(null, { status: 204, headers: corsHeaders });
    }

    return NextResponse.json(response, { headers: corsHeaders });
  } catch (err: unknown) {
    return NextResponse.json(
      {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32603,
          message: safeServerErrorMessage(err, "Failed to initialize or execute MCP request"),
        },
      },
      { status: 500, headers: corsHeaders }
    );
  } finally {
    for (const entry of pendingResponses.values()) {
      clearTimeout(entry.timer);
    }
    pendingResponses.clear();
    await clientTransport?.close().catch(() => {});
    await server?.close().catch(() => {});
  }
}
