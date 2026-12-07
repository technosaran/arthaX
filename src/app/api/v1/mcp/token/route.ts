import { createApiRoute } from "@/lib/backend/routeHandler";
import { createPersonalMcpToken, revokeUserMcpTokens } from "@/utils/mcpAuth";
import { apiSuccess } from "@/utils/apiResponse";

const DEFAULT_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days (bounded short-lived personal credential)
const parsedEnvTtl = Number(process.env.MCP_TOKEN_TTL_SECONDS);
const TOKEN_TTL_SECONDS =
  Number.isFinite(parsedEnvTtl) && parsedEnvTtl >= 3600 && parsedEnvTtl <= 90 * 24 * 60 * 60
    ? Math.floor(parsedEnvTtl)
    : DEFAULT_TOKEN_TTL_SECONDS;

async function issueTokenResponse(userId: string, req: Parameters<typeof apiSuccess>[3]) {
  const token = createPersonalMcpToken(userId, TOKEN_TTL_SECONDS);
  return apiSuccess(
    {
      token,
      tokenType: "Bearer",
      expiresInSeconds: TOKEN_TTL_SECONDS,
      endpoint: "/api/v1/mcp",
    },
    undefined,
    200,
    req
  );
}

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60 },
  handler: async ({ req }) =>
    apiSuccess(
      {
        configured: true,
        tokenType: "Bearer",
        expiresInSeconds: TOKEN_TTL_SECONDS,
        endpoint: "/api/v1/mcp",
      },
      undefined,
      200,
      req
    ),
});

export const POST = createApiRoute({
  auth: "required",
  rateLimit: { limit: 10, windowSeconds: 60, failClosed: true },
  handler: async ({ userId, req }) => issueTokenResponse(userId!, req),
});

export const DELETE = createApiRoute({
  auth: "required",
  rateLimit: { limit: 10, windowSeconds: 60, failClosed: true },
  handler: async ({ userId, req }) => {
    const revokedAt = await revokeUserMcpTokens(userId!);
    return apiSuccess(
      {
        revoked: true,
        revokedBeforeEpoch: revokedAt,
        message: "All previously issued personal MCP tokens have been revoked.",
      },
      undefined,
      200,
      req
    );
  },
});
