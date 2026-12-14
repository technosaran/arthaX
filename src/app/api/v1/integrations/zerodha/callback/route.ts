import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/utils/auth";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { exchangeRequestToken } from "@/utils/zerodha";
import { encryptSensitiveData, decryptSensitiveData, constantTimeCompare } from "@/utils/crypto";
import { getTrustedOrigin, verifySignedOAuthState } from "@/utils/oauthSecurity";
import { rateLimit } from "@/utils/rateLimit";
import { safeServerErrorMessage } from "@/utils/apiResponse";
import { logger } from "@/utils/logger";

const ZERODHA_OAUTH_COOKIE = "ax_zerodha_oauth_state";

function redirectWithClearedZerodhaCookie(target: URL): NextResponse {
  const res = NextResponse.redirect(target);
  const isSecure =
    process.env.NODE_ENV === "production" ||
    process.env.VERCEL_ENV === "production" ||
    process.env.VERCEL_ENV === "preview";
  res.cookies.set(ZERODHA_OAUTH_COOKIE, "", {
    httpOnly: true,
    sameSite: "lax",
    secure: isSecure,
    path: "/api/v1/integrations/zerodha",
    maxAge: 0,
  });
  return res;
}

export async function GET(req: NextRequest) {
  const url = new URL(req.url);
  const requestToken = url.searchParams.get("request_token");
  const status = url.searchParams.get("status");
  let baseUrl: string;
  try {
    baseUrl = getTrustedOrigin(req);
  } catch {
    return NextResponse.json({ success: false, error: "Untrusted request origin." }, { status: 400 });
  }

  const clientIp =
    req.headers.get("x-real-ip") ||
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    "anonymous";
  const rl = await rateLimit(`zerodha_cb:${clientIp}`, 30, 60, { failClosed: true });
  if (!rl.success) {
    return NextResponse.redirect(
      new URL(
        `/?tab=settings&section=integrations&zerodha_error=${encodeURIComponent("Too many Zerodha callback attempts. Please wait a minute.")}`,
        baseUrl
      )
    );
  }

  if (status !== "success" || !requestToken) {
    const errorMsg = url.searchParams.get("message") || "Authentication was denied or failed";
    logger.warn("Zerodha auth callback failed", "ZerodhaCallback", { error: errorMsg });
    return redirectWithClearedZerodhaCookie(
      new URL(`/?tab=settings&section=integrations&zerodha_error=${encodeURIComponent(errorMsg)}`, baseUrl)
    );
  }

  try {
    const { user, userId } = await getAuthenticatedUser(req);

    if (!user || !userId) {
      // Never leak request_token in URL query parameters to avoid server access log & browser history exposure
      return redirectWithClearedZerodhaCookie(
        new URL(
          `/?tab=settings&section=integrations&zerodha_error=${encodeURIComponent(
            "Session expired during Kite authentication. Please log in to ArthaX and reconnect."
          )}`,
          baseUrl
        )
      );
    }

    // CSRF binding check: require BOTH signed query state and HTTP-only state cookie bound to this user
    const queryState = url.searchParams.get("state")?.trim() || null;
    const cookieState = req.cookies.get(ZERODHA_OAUTH_COOKIE)?.value?.trim() || null;

    if (!queryState || !cookieState) {
      return redirectWithClearedZerodhaCookie(
        new URL(
          `/?tab=settings&section=integrations&zerodha_error=${encodeURIComponent(
            "Missing Zerodha OAuth state or session cookie. Please initiate login again from ArthaX Settings."
          )}`,
          baseUrl
        )
      );
    }

    if (!constantTimeCompare(queryState, cookieState)) {
      logger.warn("[Zerodha Callback] OAuth state query/cookie mismatch detected", "ZerodhaCallback");
      return redirectWithClearedZerodhaCookie(
        new URL(
          `/?tab=settings&section=integrations&zerodha_error=${encodeURIComponent(
            "OAuth state mismatch detected. Please reconnect Zerodha from ArthaX Settings."
          )}`,
          baseUrl
        )
      );
    }

    let statePayload: ReturnType<typeof verifySignedOAuthState>;
    try {
      statePayload = verifySignedOAuthState(queryState);
    } catch {
      return redirectWithClearedZerodhaCookie(
        new URL(
          `/?tab=settings&section=integrations&zerodha_error=${encodeURIComponent(
            "Invalid or expired Zerodha OAuth state. Please reconnect from ArthaX Settings."
          )}`,
          baseUrl
        )
      );
    }

    if (statePayload.userId !== userId) {
      logger.warn("[Zerodha Callback] OAuth state userId mismatch detected", "ZerodhaCallback");
      return redirectWithClearedZerodhaCookie(
        new URL(
          `/?tab=settings&section=integrations&zerodha_error=${encodeURIComponent(
            "Zerodha OAuth state belongs to a different session. Please reconnect."
          )}`,
          baseUrl
        )
      );
    }

    const { data: nonceConsumed, error: nonceError } = await supabaseAdmin.rpc("fn_consume_oauth_nonce", {
      p_user_id: userId,
      p_nonce: statePayload.nonce,
    });
    if (nonceError || nonceConsumed !== true) {
      logger.warn("Zerodha OAuth nonce validation rejected callback", "ZerodhaCallback", {
        userId,
        error: nonceError?.message,
      });
      return redirectWithClearedZerodhaCookie(
        new URL(
          `/?tab=settings&section=integrations&zerodha_error=${encodeURIComponent(
            "Zerodha OAuth state has already been used or expired. Please reconnect."
          )}`,
          baseUrl
        )
      );
    }

    // Lookup user's saved api_key and api_secret
    const { data: record, error: dbErr } = await supabaseAdmin
      .from("zerodha_integrations")
      .select("api_key, api_secret")
      .eq("user_id", userId)
      .maybeSingle();

    if (dbErr || !record || !record.api_key || !record.api_secret) {
      return redirectWithClearedZerodhaCookie(
        new URL(
          `/?tab=settings&section=integrations&zerodha_error=${encodeURIComponent(
            "API Key and Secret not found. Please save them first."
          )}`,
          baseUrl
        )
      );
    }

    // Decrypt api_secret if stored encrypted; never fall back to raw ciphertext
    let apiSecret: string | null = null;
    try {
      apiSecret = decryptSensitiveData(record.api_secret, "broker-credentials");
    } catch {
      apiSecret = null;
    }
    if (!apiSecret || apiSecret.startsWith("enc:v1:")) {
      return redirectWithClearedZerodhaCookie(
        new URL(
          `/?tab=settings&section=integrations&zerodha_error=${encodeURIComponent(
            "Unable to decrypt saved Zerodha API Secret. Please re-save your credentials in Settings."
          )}`,
          baseUrl
        )
      );
    }

    // Exchange request_token for access_token
    const exchange = await exchangeRequestToken(record.api_key, apiSecret, requestToken);

    if (!exchange.success || !exchange.accessToken) {
      return redirectWithClearedZerodhaCookie(
        new URL(
          `/?tab=settings&section=integrations&zerodha_error=${encodeURIComponent(
            exchange.error || "Failed to exchange token with Zerodha"
          )}`,
          baseUrl
        )
      );
    }

    // Save access_token in database with AES-256-GCM authenticated encryption
    const { error: saveErr } = await supabaseAdmin
      .from("zerodha_integrations")
      .update({
        access_token: encryptSensitiveData(exchange.accessToken, "broker-credentials"),
        public_token: encryptSensitiveData(exchange.publicToken || null, "broker-credentials"),
        request_token: encryptSensitiveData(requestToken, "broker-credentials"),
        token_generated_at: new Date().toISOString(),
        user_profile: exchange.profile || null,
        is_active: true,
        updated_at: new Date().toISOString(),
      })
      .eq("user_id", userId);

    if (saveErr) {
      logger.error("[Zerodha Callback] Failed persisting Zerodha access token:", "ZerodhaCallback", saveErr, { userId });
      return redirectWithClearedZerodhaCookie(
        new URL(
          `/?tab=settings&section=integrations&zerodha_error=${encodeURIComponent(
            "Failed to persist Zerodha session. Please try again."
          )}`,
          baseUrl
        )
      );
    }

    return redirectWithClearedZerodhaCookie(
      new URL("/?tab=settings&section=integrations&zerodha_connected=true", baseUrl)
    );
  } catch (err: unknown) {
    logger.error("[Zerodha Callback] Unhandled error:", "ZerodhaCallback", err);
    const msg = safeServerErrorMessage(err, "Unexpected error occurred during Zerodha callback");
    return redirectWithClearedZerodhaCookie(
      new URL(
        `/?tab=settings&section=integrations&zerodha_error=${encodeURIComponent(msg)}`,
        baseUrl
      )
    );
  }
}
