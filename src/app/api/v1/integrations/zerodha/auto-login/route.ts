import { NextRequest } from "next/server";
import { getAuthenticatedUser } from "@/utils/auth";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { apiUnauthorized, apiError, apiSuccess, safeServerErrorMessage } from "@/utils/apiResponse";
import { rateLimit } from "@/utils/rateLimit";
import { apiRateLimitFailure } from "@/lib/backend/rateLimitResponse";
import { verifyMutationCsrfOrigin, validateMutationContentType } from "@/lib/backend/requestSecurity";
import { getZerodhaIntegration, syncAllZerodhaSections } from "@/utils/zerodha";
import {
  base32Decode,
  performZerodhaAutoLogin,
  getAutoLoginCredentials,
  ZerodhaAutoLoginParams,
} from "@/utils/zerodhaAutoLogin";
import { encryptSensitiveData } from "@/utils/crypto";
import { z } from "zod";

const AutoLoginSchema = z.object({
  userId: z.string().max(128).optional(),
  password: z.string().max(128).optional(),
  totpSecret: z.string().max(128).optional(),
  apiKey: z.string().max(128).optional(),
  apiSecret: z.string().max(128).optional(),
});

// POST: Execute headless automated TOTP login and sync portfolio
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

  // Rate limit: 5 auto-login attempts per 10 minutes to protect against account lockout
  const rl = await rateLimit(`zerodha_autologin:${userId}`, 5, 600, { failClosed: true });
  if (!rl.success) {
    return apiRateLimitFailure(
      rl,
      "Too many login attempts. Please wait 10 minutes to protect your Zerodha account.",
      req
    );
  }

  try {
    const contentLengthHeader = Number(req.headers.get("content-length") || "0");
    if (Number.isFinite(contentLengthHeader) && contentLengthHeader > 64 * 1024) {
      return apiError("Request payload too large", "PAYLOAD_TOO_LARGE", 413, undefined, req);
    }
    const rawBody = await req.text().catch(() => "");
    if (Buffer.byteLength(rawBody, "utf8") > 64 * 1024) {
      return apiError("Request payload too large", "PAYLOAD_TOO_LARGE", 413, undefined, req);
    }
    let body: unknown = {};
    if (rawBody.trim()) {
      try {
        body = JSON.parse(rawBody);
      } catch {
        return apiError("Malformed JSON request body", "BAD_REQUEST", 400, undefined, req);
      }
    }
    const parsed = AutoLoginSchema.safeParse(body);
    if (!parsed.success) {
      return apiError(
        parsed.error.issues[0]?.message || "Invalid auto-login parameters.",
        "VALIDATION_ERROR",
        400,
        undefined,
        req
      );
    }

    const status = await getZerodhaIntegration(userId);
    const envCreds = getAutoLoginCredentials(status.integration, userId);

    const provided = parsed.data;
    const finalCreds: ZerodhaAutoLoginParams = {
      userId: (provided.userId || envCreds?.userId || "").trim(),
      password: (provided.password || envCreds?.password || "").trim(),
      totpSecret: (provided.totpSecret || envCreds?.totpSecret || "").trim(),
      apiKey: (provided.apiKey || envCreds?.apiKey || status.integration?.api_key || "").trim(),
      apiSecret: (provided.apiSecret || envCreds?.apiSecret || status.integration?.api_secret || "").trim(),
    };

    if (!finalCreds.userId || !finalCreds.password || !finalCreds.totpSecret) {
      return apiError(
        "Missing auto-login credentials. Please provide your Zerodha User ID, Password, and TOTP Secret.",
        "BAD_REQUEST",
        400,
        undefined,
        req
      );
    }

    if (!finalCreds.apiKey || !finalCreds.apiSecret) {
      return apiError(
        "Missing Kite API Key or API Secret. Please configure them in Settings first.",
        "BAD_REQUEST",
        400,
        undefined,
        req
      );
    }

    const normalizedTotp = finalCreds.totpSecret.replace(/[\s-]/g, "").toUpperCase();
    const unpaddedTotp = normalizedTotp.replace(/=+$/, "");
    const decodedTotp =
      unpaddedTotp.length >= 16 && /^[A-Z2-7]+$/.test(unpaddedTotp)
        ? base32Decode(normalizedTotp)
        : Buffer.alloc(0);
    if (decodedTotp.length < 10) {
      return apiError(
        "Invalid Zerodha TOTP Secret. Expected a valid Base32 secret (minimum 16 characters).",
        "VALIDATION_ERROR",
        400,
        undefined,
        req
      );
    }

    // Execute headless auto-login
    const loginResult = await performZerodhaAutoLogin(finalCreds);

    if (!loginResult.success || !loginResult.accessToken) {
      return apiError(
        loginResult.error || "Automated Zerodha login failed",
        "BAD_REQUEST",
        400,
        undefined,
        req
      );
    }

    // Persist new access_token to Supabase
    const { error: saveErr } = await supabaseAdmin
      .from("zerodha_integrations")
      .upsert(
        {
          user_id: userId,
          api_key: finalCreds.apiKey,
          api_secret: encryptSensitiveData(finalCreds.apiSecret, "broker-credentials"),
          access_token: encryptSensitiveData(loginResult.accessToken, "broker-credentials"),
          public_token: encryptSensitiveData(loginResult.publicToken || null, "broker-credentials"),
          request_token: encryptSensitiveData(loginResult.requestToken || null, "broker-credentials"),
          token_generated_at: new Date().toISOString(),
          user_profile: loginResult.profile || status.integration?.user_profile || null,
          is_active: true,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "user_id" }
      );

    if (saveErr) {
      return apiError(
        safeServerErrorMessage(saveErr, "Failed to persist Zerodha auto-login session."),
        "DATABASE_ERROR",
        500,
        undefined,
        req
      );
    }

    // Immediately trigger a sync of all 3 portfolio sections
    const syncResult = await syncAllZerodhaSections(userId);

    return apiSuccess(
      {
        message: "Automated Zerodha login and portfolio sync succeeded!",
        profile: loginResult.profile,
        sync: syncResult,
      },
      undefined,
      200,
      req
    );
  } catch (err: unknown) {
    return apiError(
      safeServerErrorMessage(err, "Internal server error during Zerodha auto-login"),
      "INTERNAL_SERVER_ERROR",
      500,
      undefined,
      req
    );
  }
}
