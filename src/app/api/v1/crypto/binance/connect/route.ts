import { NextRequest } from "next/server";
import { getAuthenticatedUser } from "@/utils/auth";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { apiUnauthorized, apiError, apiSuccess, safeServerErrorMessage } from "@/utils/apiResponse";
import { rateLimit } from "@/utils/rateLimit";
import { apiRateLimitFailure } from "@/lib/backend/rateLimitResponse";
import { verifyMutationCsrfOrigin, validateMutationContentType } from "@/lib/backend/requestSecurity";
import { fetchBinanceApiRestrictions, fetchBinanceSpotAccount } from "@/utils/binance";
import { encryptSensitiveData } from "@/utils/crypto";
import { z } from "zod";

const MAX_BINANCE_CONNECT_BODY_BYTES = 16 * 1024;

const ConnectSchema = z.object({
  apiKey: z.string().min(10, "Valid Binance API Key is required").max(128),
  apiSecret: z.string().min(10, "Valid Binance API Secret is required").max(128),
});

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

  const rl = await rateLimit(`crypto:binance:connect:${userId}`, 10, 60, { failClosed: true });
  if (!rl.success) {
    return apiRateLimitFailure(rl, "Too many connection attempts. Please slow down.", req);
  }

  try {
    const contentLengthHeader = req.headers.get("content-length");
    if (contentLengthHeader) {
      const declaredBytes = Number(contentLengthHeader);
      if (Number.isFinite(declaredBytes) && declaredBytes > MAX_BINANCE_CONNECT_BODY_BYTES) {
        return apiError("Request body too large.", "PAYLOAD_TOO_LARGE", 413, undefined, req);
      }
    }
    let body: unknown;
    try {
      const rawText = await req.text();
      if (Buffer.byteLength(rawText, "utf8") > MAX_BINANCE_CONNECT_BODY_BYTES) {
        return apiError("Request body too large.", "PAYLOAD_TOO_LARGE", 413, undefined, req);
      }
      body = JSON.parse(rawText);
    } catch {
      return apiError("Malformed JSON request body", "BAD_REQUEST", 400, undefined, req);
    }
    const parsed = ConnectSchema.safeParse(body);

    if (!parsed.success) {
      return apiError(parsed.error.issues[0]?.message || "Invalid input", "VALIDATION_ERROR", 400, undefined, req);
    }

    const { apiKey, apiSecret } = parsed.data;

    // 1. Verify credentials against Binance API and enforce read-only key restriction
    const testRes = await fetchBinanceSpotAccount(apiKey, apiSecret);
    if (!testRes.success || !testRes.data) {
      return apiError(
        testRes.error || "Failed to authenticate with Binance. Check your API Key and Secret.",
        "BINANCE_AUTH_FAILED",
        400,
        undefined,
        req
      );
    }

    const permsRes = await fetchBinanceApiRestrictions(apiKey, apiSecret);
    if (!permsRes.success || !permsRes.data) {
      return apiError(
        permsRes.error ||
          "Unable to verify Binance API key read-only restrictions. Enable 'Enable Reading' on your Binance key and retry.",
        "BINANCE_PERMISSIONS_CHECK_FAILED",
        400,
        undefined,
        req
      );
    }
    const p = permsRes.data;
    if (p.enableSpotAndMarginTrading || p.enableWithdrawals || p.enableFutures || p.enableInternalTransfer) {
      return apiError(
        "Read-only Binance API key required. Please disable Spot/Margin Trading, Futures, Withdrawals, and Internal Transfers before connecting.",
        "READ_ONLY_KEY_REQUIRED",
        400,
        undefined,
        req
      );
    }

    // 2. Encrypt API Secret using AES-256-GCM
    const encryptedSecret = encryptSensitiveData(apiSecret, "binance-credentials");
    if (!encryptedSecret) {
      return apiError("Internal encryption failure", "ENCRYPTION_ERROR", 500, undefined, req);
    }

    // 3. Upsert credentials into database
    const { error: dbError } = await supabaseAdmin
      .from("binance_integrations")
      .upsert(
        {
          user_id: userId,
          api_key: apiKey,
          api_secret: encryptedSecret,
          is_active: true,
          auto_sync: true,
          sync_error: null,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "user_id" }
      );

    if (dbError) {
      return apiError(
        safeServerErrorMessage(dbError, "Failed to save integration."),
        "DATABASE_ERROR",
        500,
        undefined,
        req
      );
    }

    return apiSuccess(
      {
        connected: true,
        accountType: testRes.data.accountType || "SPOT",
        permissions: testRes.data.permissions || ["SPOT"],
        message: "Binance successfully connected and verified.",
      },
      undefined,
      200,
      req
    );
  } catch (err) {
    return apiError(
      safeServerErrorMessage(err, "Internal server error connecting Binance"),
      "SERVER_ERROR",
      500,
      undefined,
      req
    );
  }
}
