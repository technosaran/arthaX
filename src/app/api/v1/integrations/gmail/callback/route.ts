import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { encryptSensitiveData, constantTimeCompare } from "@/utils/crypto";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { getAuthenticatedUser } from "@/utils/auth";
import { getTrustedOrigin, verifySignedOAuthState } from "@/utils/oauthSecurity";
import { rateLimit } from "@/utils/rateLimit";
import { safeServerErrorMessage } from "@/utils/apiResponse";
import { logger } from "@/utils/logger";
import { getClientIp } from "@/lib/backend/requestIp";

export async function GET(req: NextRequest) {
  let baseOrigin: string;
  try {
    baseOrigin = getTrustedOrigin(req);
  } catch {
    return NextResponse.json({ success: false, error: "Untrusted request origin." }, { status: 400 });
  }
  const clientIp = getClientIp(req);
  const rl = await rateLimit(`gmail_oauth_cb:${clientIp}`, 30, 60, { failClosed: true });
  if (!rl.success) {
    if (rl.backend === "fail_closed") {
      return NextResponse.json(
        { success: false, error: "Distributed rate limiting is temporarily unavailable. Please try again shortly." },
        { status: 503 }
      );
    }
    return NextResponse.redirect(
      `${baseOrigin}/?tab=settings&error=${encodeURIComponent("Too many OAuth callback requests. Please wait a minute.")}`
    );
  }
  const { searchParams } = new URL(req.url);

  const code = searchParams.get("code");
  const state = searchParams.get("state");
  const error = searchParams.get("error");
  const errorDescription = searchParams.get("error_description");

  // Helper response builder that ensures cleanup of temporary OAuth cookies
  const buildRedirectResponse = (url: string) => {
    const res = NextResponse.redirect(url);
    res.cookies.delete("arthax_oauth_verifier");
    res.cookies.delete("arthax_oauth_nonce");
    return res;
  };

  // 1. Surface direct Google error if present
  if (error) {
    logger.error("Google OAuth error in callback", "GmailOAuthCallback", undefined, { error, errorDescription });
    let friendlyMessage = errorDescription || error;
    if (error === "access_denied") {
      friendlyMessage = "Google authorization was cancelled. Please authorize statement read permissions to connect Gmail.";
    }
    return buildRedirectResponse(
      `${baseOrigin}/?tab=settings&error=${encodeURIComponent(friendlyMessage)}`
    );
  }

  if (!code || !state) {
    return buildRedirectResponse(
      `${baseOrigin}/?tab=settings&error=${encodeURIComponent("Missing authorization code or state from Google")}`
    );
  }

  // 2. Validate cryptographic signature, expiration, and format using shared utility
  let userId: string;
  let nonce: string;

  try {
    const verified = verifySignedOAuthState(state);
    userId = verified.userId;
    nonce = verified.nonce;
  } catch (stateErr: unknown) {
    const msg = stateErr instanceof Error ? stateErr.message : "Invalid OAuth state";
    logger.error("OAuth state verification failed", "GmailOAuthCallback", stateErr);
    return buildRedirectResponse(`${baseOrigin}/?tab=settings&error=${encodeURIComponent(msg)}`);
  }

  // 2b. Fail-closed Session Binding: require active authenticated session matching OAuth state userId
  const currentAuth = await getAuthenticatedUser(req);
  if (!currentAuth.userId || currentAuth.userId !== userId) {
    logger.error("OAuth callback session missing or mismatched", "GmailOAuthCallback", undefined, {
      expectedUserId: userId,
      actualUserId: currentAuth.userId || null,
    });
    return buildRedirectResponse(
      `${baseOrigin}/?tab=settings&error=${encodeURIComponent("Security Alert: User session mismatch. Re-authentication required.")}`
    );
  }

  // 2c. Enforce one-time state consumption & CSRF Nonce Cookie (Fail Closed)
  const cookieNonce = req.cookies.get("arthax_oauth_nonce")?.value;
  if (!cookieNonce) {
    logger.error("Missing CSRF nonce cookie on Gmail callback", "GmailOAuthCallback");
    return buildRedirectResponse(
      `${baseOrigin}/?tab=settings&error=${encodeURIComponent("Security Alert: Missing CSRF nonce cookie. Connection aborted.")}`
    );
  }
  if (!constantTimeCompare(cookieNonce, nonce)) {
    logger.error("CSRF nonce cookie mismatch on Gmail callback", "GmailOAuthCallback");
    return buildRedirectResponse(
      `${baseOrigin}/?tab=settings&error=${encodeURIComponent("CSRF state nonce mismatch between cookie and state payload.")}`
    );
  }

  // 2d. Atomic Server-Side Nonce Consumption (Fail Closed)
  try {
    const { data: consumed, error: nonceRpcErr } = await supabaseAdmin.rpc("fn_consume_oauth_nonce", {
      p_user_id: userId,
      p_nonce: nonce,
    });

    if (nonceRpcErr) {
      logger.error("Nonce consumption RPC error", "GmailOAuthCallback", nonceRpcErr);
      return buildRedirectResponse(
        `${baseOrigin}/?tab=settings&error=${encodeURIComponent("Database error during security verification: nonce validation failed")}`
      );
    }

    if (consumed !== true) {
      logger.error("OAuth nonce already consumed or expired", "GmailOAuthCallback");
      return buildRedirectResponse(
        `${baseOrigin}/?tab=settings&error=${encodeURIComponent("OAuth state has already been used or has expired. Please initiate a new connection.")}`
      );
    }
  } catch (rpcErr: unknown) {
    const msg = rpcErr instanceof Error ? rpcErr.message : "Security verification failed";
    logger.error("Nonce consumption exception", "GmailOAuthCallback", rpcErr);
    return buildRedirectResponse(`${baseOrigin}/?tab=settings&error=${encodeURIComponent(msg)}`);
  }

  // 3. Exchange code for Google OAuth tokens using PKCE verifier (Fail Closed on missing verifier)
  const clientId = process.env.GOOGLE_CLIENT_ID || process.env.GMAIL_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET || process.env.GMAIL_CLIENT_SECRET;
  const redirectUri = `${baseOrigin}/api/v1/integrations/gmail/callback`;
  const codeVerifier = req.cookies.get("arthax_oauth_verifier")?.value;

  if (!codeVerifier) {
    logger.error("Missing PKCE code verifier cookie", "GmailOAuthCallback");
    return buildRedirectResponse(
      `${baseOrigin}/?tab=settings&error=${encodeURIComponent("Security Alert: Missing PKCE code verifier cookie. Connection aborted.")}`
    );
  }

  if (!clientId || !clientSecret) {
    logger.error("GOOGLE_CLIENT_ID or GOOGLE_CLIENT_SECRET missing on server", "GmailOAuthCallback");
    return buildRedirectResponse(
      `${baseOrigin}/?tab=settings&error=${encodeURIComponent("Server Google OAuth credentials missing")}`
    );
  }

  try {
    const tokenRequestBody: Record<string, string> = {
      client_id: clientId,
      client_secret: clientSecret,
      code,
      grant_type: "authorization_code",
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
    };

    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(tokenRequestBody),
      signal: AbortSignal.timeout(10_000),
    });

    if (!tokenRes.ok) {
      const errText = await tokenRes.text().catch(() => "");
      logger.error("Google token exchange failed", "GmailOAuthCallback", undefined, {
        status: tokenRes.status,
        detail: errText.slice(0, 300),
      });
      return buildRedirectResponse(
        `${baseOrigin}/?tab=settings&error=${encodeURIComponent(`Google token exchange failed (${tokenRes.status})`)}`
      );
    }

    const tokenData = await tokenRes.json().catch(() => ({}));
    const accessToken = tokenData?.access_token;
    const refreshToken = tokenData?.refresh_token;
    const expiresIn = tokenData?.expires_in || 3600;

    if (!accessToken) {
      return buildRedirectResponse(
        `${baseOrigin}/?tab=settings&error=${encodeURIComponent("No access token returned by Google")}`
      );
    }

    // 4. Retrieve connected user's primary email address
    let emailAddress = "";
    try {
      const userinfoRes = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(8_000),
      });
      if (userinfoRes.ok) {
        const userInfo = await userinfoRes.json().catch(() => ({}));
        emailAddress = userInfo?.email || "";
      }
    } catch (uErr) {
      logger.warn("Could not fetch Gmail userinfo email", "GmailOAuthCallback", undefined, uErr);
    }

    // 5. Encrypt tokens at rest using dedicated master key
    const encAccess = encryptSensitiveData(accessToken, "gmail-tokens");
    const encRefresh = refreshToken ? encryptSensitiveData(refreshToken, "gmail-tokens") : null;
    const tokenExpiry = new Date(Date.now() + (expiresIn - 60) * 1000).toISOString();

    const dbPayload: Record<string, unknown> = {
      user_id: userId,
      access_token_encrypted: encAccess,
      token_expiry: tokenExpiry,
      sync_status: "ACTIVE",
      error_details: null,
      updated_at: new Date().toISOString(),
    };

    if (emailAddress) {
      dbPayload.email_address = emailAddress.toLowerCase();
    }
    if (encRefresh) {
      dbPayload.refresh_token_encrypted = encRefresh;
    }

    const { error: upsertErr } = await supabaseAdmin
      .from("gmail_integrations")
      .upsert(dbPayload, { onConflict: "user_id" });

    if (upsertErr) {
      logger.error("Database upsert failed during Gmail OAuth callback", "GmailOAuthCallback", upsertErr);
      return buildRedirectResponse(
        `${baseOrigin}/?tab=settings&error=${encodeURIComponent("Database error saving Google integration tokens")}`
      );
    }

    await invalidateUserCaches(userId, ["ACCOUNTS", "PORTFOLIO", "LEDGER"]);

    return buildRedirectResponse(`${baseOrigin}/?tab=settings&connected=gmail`);
  } catch (err: unknown) {
    logger.error("Exception during Gmail OAuth callback token processing", "GmailOAuthCallback", err);
    const msg = safeServerErrorMessage(err, "Unexpected failure during Google authentication");
    return buildRedirectResponse(`${baseOrigin}/?tab=settings&error=${encodeURIComponent(msg)}`);
  }
}
