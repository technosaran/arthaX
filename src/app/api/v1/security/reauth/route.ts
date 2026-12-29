import { z } from "zod";
import { createApiRoute } from "@/lib/backend/routeHandler";
import {
  hasRecentSessionAuth,
  issueStepUpCookieValue,
  recordSecurityEvent,
  resolveAuthoritativeLastSignInAt,
  setStepUpCookie,
  STEP_UP_TTL_SECONDS,
  verifyPasswordCredential,
} from "@/lib/backend/stepUpAuth";
import { apiError, apiSuccess } from "@/utils/apiResponse";

const ReauthSchema = z.object({
  method: z.enum(["password", "recent_session", "aal2"]).optional().default("password"),
  password: z.string().min(1).max(256).optional(),
});

export const POST = createApiRoute({
  auth: "required",
  rateLimit: { limit: 10, windowSeconds: 900, failClosed: true, keyPrefix: "security_reauth" },
  maxBodySize: 8 * 1024,
  schema: ReauthSchema,
  handler: async ({ req, user, userId, authTime, sessionId, aal, body }) => {
    const resolvedSessionId = sessionId ?? null;
    const resolvedAal = aal;
    const requestedMethod = body?.method ?? "password";
    let verifiedMethod: string | null = null;

    if (body?.password) {
      const ok = await verifyPasswordCredential(user?.email, body.password);
      if (!ok) {
        await recordSecurityEvent({
          userId: userId!,
          eventType: "STEP_UP_FAILED",
          severity: "MEDIUM",
          req,
          metadata: { method: "password" },
        });
        return apiError("Invalid password confirmation.", "INVALID_STEP_UP_PASSWORD", 403, undefined, req);
      }
      verifiedMethod = "password";
    } else if (requestedMethod === "aal2") {
      if (resolvedAal === "aal2") {
        verifiedMethod = "aal2";
      }
    } else if (requestedMethod === "recent_session") {
      const lastSignInAt = await resolveAuthoritativeLastSignInAt(userId, user);
      if (hasRecentSessionAuth(authTime, lastSignInAt)) {
        verifiedMethod = resolvedAal === "aal2" ? "aal2" : "recent_session";
      }
    }

    if (!verifiedMethod) {
      await recordSecurityEvent({
        userId: userId!,
        eventType: "STEP_UP_FAILED",
        severity: "LOW",
        req,
        metadata: { method: body?.method || "none" },
      });
      return apiError(
        "Password confirmation or fresh MFA sign-in is required for step-up verification.",
        "STEP_UP_AUTH_REQUIRED",
        403,
        undefined,
        req
      );
    }

    const issued = issueStepUpCookieValue({
      userId: userId!,
      sessionId: resolvedSessionId,
      method: verifiedMethod,
    });

    await recordSecurityEvent({
      userId: userId!,
      eventType: "STEP_UP_VERIFIED",
      severity: "INFO",
      req,
      metadata: { method: verifiedMethod },
    });

    const response = apiSuccess(
      {
        stepUpVerified: true,
        method: verifiedMethod,
        expiresAt: issued.expiresAt,
        ttlSeconds: STEP_UP_TTL_SECONDS,
      },
      undefined,
      req
    );
    return setStepUpCookie(response, issued.value);
  },
});
