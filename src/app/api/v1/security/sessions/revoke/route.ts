import { cookies } from "next/headers";
import { createServerClient } from "@supabase/ssr";
import { NextRequest } from "next/server";
import { z } from "zod";
import { createApiRoute } from "@/lib/backend/routeHandler";
import {
  clearStepUpCookie,
  evaluateStepUpStatus,
  recordSecurityEvent,
  verifyPasswordCredential,
} from "@/lib/backend/stepUpAuth";
import { apiError, apiSuccess } from "@/utils/apiResponse";
import { isProductionOrPreviewEnv } from "@/utils/crypto";
import { revokeUserMcpTokens } from "@/utils/mcpAuth";
import { supabaseAdmin } from "@/utils/supabase/admin";

const RevokeSessionsSchema = z.object({
  scope: z.enum(["others", "global"]).optional().default("others"),
  revokeMcpTokens: z.boolean().optional().default(false),
  password: z.string().min(1).max(256).optional(),
});

async function resolveAccessToken(req: NextRequest): Promise<string | null> {
  const authHeader = req.headers.get("authorization");
  const bearerMatch = authHeader?.match(/^Bearer\s+(.+)$/i);
  if (bearerMatch?.[1]) {
    return bearerMatch[1].trim();
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseKey =
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!supabaseUrl || !supabaseKey) return null;

  try {
    const cookieStore = await cookies();
    const client = createServerClient(supabaseUrl, supabaseKey, {
      cookies: {
        getAll: () => cookieStore.getAll(),
        setAll: () => {},
      },
    });
    const { data } = await client.auth.getSession();
    return data?.session?.access_token ?? null;
  } catch {
    return null;
  }
}

export const POST = createApiRoute({
  auth: "required",
  rateLimit: { limit: 10, windowSeconds: 900, failClosed: true, keyPrefix: "security_sessions_revoke" },
  maxBodySize: 8 * 1024,
  schema: RevokeSessionsSchema,
  handler: async ({ req, user, userId, authTime, sessionId, aal, body }) => {
    const scope = body?.scope ?? "others";
    const shouldRevokeMcp = Boolean(body?.revokeMcpTokens || scope === "global");

    if (scope === "global") {
      const stepUp = await evaluateStepUpStatus(req, { user, userId, authTime, sessionId, aal });
      if (!stepUp.verified) {
        const passwordOk = body?.password
          ? await verifyPasswordCredential(user?.email, body.password)
          : false;
        if (!passwordOk) {
          return apiError(
            "Step-up verification or password confirmation is required for global session revocation.",
            "STEP_UP_AUTH_REQUIRED",
            403,
            undefined,
            req
          );
        }
      }
    }

    const jwt = await resolveAccessToken(req);
    let sessionRevoked = false;
    const adminSignOut = (
      supabaseAdmin.auth as {
        admin?: {
          signOut?: (jwt: string, scope?: "global" | "local" | "others") => Promise<{ error?: { message?: string } | null }>;
        };
      }
    )?.admin?.signOut;

    if (jwt && typeof adminSignOut === "function") {
      const { error } = await adminSignOut(jwt, scope);
      if (error) {
        return apiError(
          error.message || "Failed to revoke active sessions.",
          "SESSION_REVOKE_FAILED",
          500,
          undefined,
          req
        );
      }
      sessionRevoked = true;
    }

    if (shouldRevokeMcp) {
      await revokeUserMcpTokens(userId!, { strict: isProductionOrPreviewEnv() });
    }

    await recordSecurityEvent({
      userId: userId!,
      eventType: "SESSIONS_REVOKED",
      severity: "HIGH",
      req,
      metadata: { scope, mcpTokensRevoked: shouldRevokeMcp, sessionRevoked },
    });

    const response = apiSuccess(
      {
        revoked: true,
        scope,
        sessionRevoked,
        mcpTokensRevoked: shouldRevokeMcp,
      },
      undefined,
      req
    );
    return scope === "global" ? clearStepUpCookie(response) : response;
  },
});
