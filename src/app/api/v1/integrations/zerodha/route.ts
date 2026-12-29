import { NextRequest, after } from "next/server";
import crypto from "crypto";
import { getAuthenticatedUser } from "@/utils/auth";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { apiUnauthorized, apiError, apiSuccess, safeServerErrorMessage } from "@/utils/apiResponse";
import { rateLimit } from "@/utils/rateLimit";
import { apiRateLimitFailure } from "@/lib/backend/rateLimitResponse";
import { verifyMutationCsrfOrigin, validateMutationContentType } from "@/lib/backend/requestSecurity";
import { createSignedOAuthState } from "@/utils/oauthSecurity";
import {
  getZerodhaIntegration,
  exchangeRequestToken,
  syncAllZerodhaSections,
  type ZerodhaProfile,
} from "@/utils/zerodha";
import {
  getAutoLoginCredentials,
  performZerodhaAutoLogin,
} from "@/utils/zerodhaAutoLogin";
import { encryptSensitiveData } from "@/utils/crypto";
import { logger } from "@/utils/logger";
import { z } from "zod";

const ZERODHA_OAUTH_COOKIE = "ax_zerodha_oauth_state";

async function buildZerodhaOAuthLogin(apiKey: string, userId: string): Promise<{
  loginUrl: string;
  state: string;
}> {
  const nonce = crypto.randomBytes(16).toString("hex");
  const { error } = await supabaseAdmin.from("oauth_state_nonces").insert({
    user_id: userId,
    nonce,
    expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
  });
  if (error) {
    logger.error("Failed to persist one-time Zerodha OAuth nonce", "ZerodhaOAuth", error, { userId });
    throw new Error("Unable to start secure Zerodha authentication. Please try again.");
  }
  const state = createSignedOAuthState({ userId, nonce, expiresInSeconds: 600 });
  const redirectParams = encodeURIComponent(`state=${state}`);
  const loginUrl = `https://kite.zerodha.com/connect/login?api_key=${encodeURIComponent(
    apiKey.trim()
  )}&v=3&redirect_params=${redirectParams}`;
  return { loginUrl, state };
}

function attachZerodhaStateCookie<T extends Response>(response: T, state: string): T {
  const nextRes = response as unknown as import("next/server").NextResponse;
  const isSecure =
    process.env.NODE_ENV === "production" ||
    process.env.VERCEL_ENV === "production" ||
    process.env.VERCEL_ENV === "preview";
  nextRes.cookies?.set?.(ZERODHA_OAUTH_COOKIE, state, {
    httpOnly: true,
    sameSite: "lax",
    secure: isSecure,
    path: "/api/v1/integrations/zerodha",
    maxAge: 600,
  });
  return response;
}

const SaveCredentialsSchema = z.object({
  apiKey: z.string().min(1, "API Key is required").max(100),
  apiSecret: z.string().min(1, "API Secret is required").max(100),
  requestToken: z.string().optional().nullable(),
  accessToken: z.string().optional().nullable(),
});

const ZerodhaActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("init_oauth") }),
  z.object({ action: z.literal("renew") }),
]);

// GET: Strictly read-only Zerodha Integration Status (no DB mutations, auto-login, or OAuth nonce generation)
export async function GET(req: NextRequest) {
  const { user, userId, error: authError } = await getAuthenticatedUser(req);

  if (!user || !userId) {
    return apiUnauthorized(authError || "Unauthorized", req);
  }

  const rl = await rateLimit(`zerodha_get:${userId}`, 60, 60);
  if (!rl.success) {
    return apiError("Too many requests. Please slow down.", "RATE_LIMITED", 429, undefined, req);
  }

  try {
    const status = await getZerodhaIntegration(userId, { allowAutoProvision: false });
    const autoCreds = getAutoLoginCredentials(status.integration, userId);

    return apiSuccess(
      {
        configured: status.configured,
        connected: status.connected,
        isTokenExpired: status.isTokenExpired,
        autoLoginConfigured: Boolean(autoCreds),
        autoLoginUserIdMasked: autoCreds?.userId
          ? `${autoCreds.userId.slice(0, 2)}••••`
          : null,
        apiKeyMasked: status.integration?.api_key
          ? status.integration.api_key.length <= 6
            ? "••••"
            : `${status.integration.api_key.slice(0, 3)}••••${status.integration.api_key.slice(-3)}`
          : null,
        userProfile: status.integration?.user_profile || null,
        lastSyncAt: status.integration?.last_sync_at || null,
        lastSyncStatus: status.integration?.last_sync_status || null,
        lastSyncSummary: status.integration?.last_sync_summary || null,
        lastSyncError: status.integration?.last_sync_error || null,
        loginUrl: null,
      },
      undefined,
      200,
      req
    );
  } catch (err: unknown) {
    logger.error("Failed to get Zerodha status", "ZerodhaIntegration", err);
    return apiError(
      safeServerErrorMessage(err, "Failed to get Zerodha status"),
      "INTERNAL_SERVER_ERROR",
      500,
      undefined,
      req
    );
  }
}

// POST: Execute explicit OAuth/renewal actions or Save Credentials / Exchange Request Token
export async function POST(req: NextRequest) {
  const { user, userId, error: authError } = await getAuthenticatedUser(req);

  if (!user || !userId) {
    return apiUnauthorized(authError || "Unauthorized", req);
  }

  const csrfError = verifyMutationCsrfOrigin(req, userId);
  if (csrfError) {
    return csrfError;
  }

  const { errorResponse: mediaTypeError } = validateMutationContentType(req);
  if (mediaTypeError) {
    return mediaTypeError;
  }

  const rl = await rateLimit(`zerodha_post:${userId}`, 20, 60, { failClosed: true });
  if (!rl.success) {
    return apiRateLimitFailure(rl, "Too many requests. Please slow down.", req);
  }

  try {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return apiError("Malformed JSON request body", "BAD_REQUEST", 400, undefined, req);
    }

    const actionParsed = ZerodhaActionSchema.safeParse(body);
    if (actionParsed.success) {
      const status = await getZerodhaIntegration(userId);
      if (actionParsed.data.action === "init_oauth") {
        if (!status.integration?.api_key) {
          return apiError("Zerodha API key is not configured yet.", "BAD_REQUEST", 400, undefined, req);
        }
        const oauthFlow = await buildZerodhaOAuthLogin(status.integration.api_key, userId);
        const res = apiSuccess({ loginUrl: oauthFlow.loginUrl }, undefined, 200, req);
        return attachZerodhaStateCookie(res, oauthFlow.state);
      }

      // action === "renew": explicit POST-only session renewal
      const autoCreds = getAutoLoginCredentials(status.integration, userId);
      if (!autoCreds) {
        return apiError("Automated Zerodha login is not configured for this account.", "BAD_REQUEST", 400, undefined, req);
      }
      const loginRes = await performZerodhaAutoLogin(autoCreds);
      if (!loginRes.success || !loginRes.accessToken) {
        return apiError(loginRes.error || "Zerodha session renewal failed.", "BAD_REQUEST", 400, undefined, req);
      }
      const { error: renewErr } = await supabaseAdmin
        .from("zerodha_integrations")
        .update({
          access_token: encryptSensitiveData(loginRes.accessToken, "broker-credentials"),
          public_token: encryptSensitiveData(loginRes.publicToken || null, "broker-credentials"),
          request_token: encryptSensitiveData(loginRes.requestToken || null, "broker-credentials"),
          token_generated_at: new Date().toISOString(),
          user_profile: (loginRes.profile as unknown as ZerodhaProfile) || status.integration?.user_profile,
          is_active: true,
          updated_at: new Date().toISOString(),
        })
        .eq("user_id", userId);

      if (renewErr) {
        logger.error("Failed persisting renewed Zerodha session", "ZerodhaAPI", renewErr, { userId });
        return apiError("Failed to persist renewed Zerodha session.", "DATABASE_ERROR", 500, undefined, req);
      }

      const runSync = async () => {
        try {
          await syncAllZerodhaSections(userId);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          logger.warn(`[Zerodha] Background portfolio sync failed after renewal: ${msg}`);
        }
      };
      if (process.env.NODE_ENV === "test" || process.env.VITEST) {
        void runSync();
      } else {
        after(runSync);
      }

      return apiSuccess(
        {
          connected: true,
          isTokenExpired: false,
          userProfile: loginRes.profile || status.integration?.user_profile || null,
          message: "Zerodha session renewed successfully.",
        },
        undefined,
        200,
        req
      );
    }

    const parsed = SaveCredentialsSchema.safeParse(body);

    if (!parsed.success) {
      const issueMsg = parsed.error.issues?.[0]?.message || "Invalid input";
      return apiError(issueMsg, "VALIDATION_ERROR", 400, undefined, req);
    }

    const { apiKey, apiSecret, requestToken, accessToken } = parsed.data;

    let finalAccessToken = accessToken || null;
    let finalProfile = null;
    let finalPublicToken = null;

    // If request_token provided, exchange immediately
    if (requestToken && !accessToken) {
      const exchangeResult = await exchangeRequestToken(apiKey, apiSecret, requestToken);
      if (!exchangeResult.success) {
        return apiError(exchangeResult.error || "Failed to validate request token with Zerodha", "BAD_REQUEST", 400, undefined, req);
      }
      finalAccessToken = exchangeResult.accessToken || null;
      finalProfile = exchangeResult.profile || null;
      finalPublicToken = exchangeResult.publicToken || null;
    }

    const tokenGeneratedAt = finalAccessToken ? new Date().toISOString() : null;

    const { error: dbErr } = await supabaseAdmin
      .from("zerodha_integrations")
      .upsert(
        {
          user_id: userId,
          api_key: apiKey.trim(),
          api_secret: encryptSensitiveData(apiSecret.trim(), "broker-credentials"),
          request_token: encryptSensitiveData(requestToken ? requestToken.trim() : null, "broker-credentials"),
          access_token: encryptSensitiveData(finalAccessToken, "broker-credentials"),
          public_token: encryptSensitiveData(finalPublicToken, "broker-credentials"),
          user_profile: finalProfile,
          token_generated_at: tokenGeneratedAt,
          updated_at: new Date().toISOString(),
          is_active: true,
        },
        { onConflict: "user_id" }
      )
      .select("*")
      .single();

    if (dbErr) {
      logger.error("Failed to save Zerodha credentials", "ZerodhaIntegration", dbErr);
      return apiError(
        safeServerErrorMessage(dbErr, "Failed to save Zerodha credentials"),
        "INTERNAL_SERVER_ERROR",
        500,
        undefined,
        req
      );
    }

    const oauthFlow = await buildZerodhaOAuthLogin(apiKey, userId);

    const res = apiSuccess(
      {
        message: finalAccessToken
          ? "Zerodha credentials saved and authenticated successfully!"
          : "Zerodha credentials saved. Please complete login with Kite.",
        connected: Boolean(finalAccessToken),
        loginUrl: oauthFlow.loginUrl,
      },
      undefined,
      200,
      req
    );
    return attachZerodhaStateCookie(res, oauthFlow.state);
  } catch (err: unknown) {
    logger.error("Failed to save Zerodha credentials", "ZerodhaIntegration", err, { userId });
    return apiError(
      safeServerErrorMessage(err, "Failed to save Zerodha credentials"),
      "INTERNAL_SERVER_ERROR",
      500,
      undefined,
      req
    );
  }
}

// DELETE: Remove Integration
export async function DELETE(req: NextRequest) {
  const { user, userId, error: authError } = await getAuthenticatedUser(req);
  if (!user || !userId) {
    return apiUnauthorized(authError || "Unauthorized", req);
  }

  const csrfError = verifyMutationCsrfOrigin(req, userId);
  if (csrfError) {
    return csrfError;
  }

  const { errorResponse: mediaTypeError } = validateMutationContentType(req);
  if (mediaTypeError) {
    return mediaTypeError;
  }

  const rl = await rateLimit(`api_zerodha_delete:${userId}`, 20, 60, { failClosed: true });
  if (!rl.success) {
    return apiRateLimitFailure(rl, "Too many requests. Please slow down.", req);
  }

  try {
    const { error: delErr } = await supabaseAdmin.from("zerodha_integrations").delete().eq("user_id", userId);
    if (delErr) {
      logger.error("Failed to remove Zerodha integration", "ZerodhaIntegration", delErr, { userId });
      return apiError(
        safeServerErrorMessage(delErr, "Failed to remove Zerodha integration"),
        "DATABASE_ERROR",
        500,
        undefined,
        req
      );
    }
    return apiSuccess({ message: "Zerodha integration removed successfully" }, undefined, 200, req);
  } catch (err: unknown) {
    logger.error("Failed to remove Zerodha integration", "ZerodhaIntegration", err, { userId });
    return apiError(
      safeServerErrorMessage(err, "Failed to remove Zerodha integration"),
      "INTERNAL_SERVER_ERROR",
      500,
      undefined,
      req
    );
  }
}
