import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import crypto from "crypto";
import { getAuthenticatedUser } from "@/utils/auth";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { rateLimit } from "@/utils/rateLimit";
import { apiRateLimitFailure } from "@/lib/backend/rateLimitResponse";
import { verifyMutationCsrfOrigin, validateMutationContentType } from "@/lib/backend/requestSecurity";
import { extractRequestId, safeServerErrorMessage } from "@/utils/apiResponse";
import { logger } from "@/utils/logger";

function generateCode(): string {
  // High-entropy 12-character uppercase hex token (48 bits) to thwart link-code brute force
  const random = crypto.randomBytes(6).toString("hex").toUpperCase();
  return `AX-${random}`;
}

export async function GET(req: NextRequest) {
  const requestId = extractRequestId(req);
  const { user, userId, error: authErr } = await getAuthenticatedUser(req);
  if (!user || !userId) {
    return NextResponse.json(
      { success: false, error: authErr || "Unauthorized", requestId },
      { status: 401, headers: { "X-Request-Id": requestId } }
    );
  }

  // Rate limit: 60 requests per minute per user
  const rl = await rateLimit(`tg_link_get:${userId}`, 60, 60);
  if (!rl.success) {
    return NextResponse.json(
      { success: false, error: "Too many requests. Please slow down.", requestId },
      { status: 429, headers: { "X-Request-Id": requestId } }
    );
  }

  try {
    const { data: settings, error: settingsErr } = await supabaseAdmin
      .from("user_settings")
      .select("id, name, telegram_chat_id, telegram_username, telegram_link_token, telegram_linked_at")
      .eq("id", userId)
      .maybeSingle();

    if (settingsErr) {
      logger.error("Failed reading Telegram link status", "TelegramLinkAPI", settingsErr, { userId, requestId });
      return NextResponse.json(
        {
          success: false,
          error: safeServerErrorMessage(settingsErr, "Failed to retrieve telegram link status"),
          requestId,
        },
        { status: 500, headers: { "X-Request-Id": requestId } }
      );
    }

    let linkToken = settings?.telegram_link_token;
    const userName = settings?.name || user.user_metadata?.full_name || user.email?.split("@")[0] || "User";

    // Generate link token if not present and not already linked
    if (!linkToken && !settings?.telegram_chat_id) {
      linkToken = generateCode();
      const { error: upsertErr } = await supabaseAdmin
        .from("user_settings")
        .upsert(
          {
            id: userId,
            name: userName,
            telegram_link_token: linkToken,
            updated_at: new Date().toISOString(),
          },
          { onConflict: "id" }
        );
      if (upsertErr) {
        logger.error("Failed persisting generated Telegram link token", "TelegramLinkAPI", upsertErr, {
          userId,
          requestId,
        });
        return NextResponse.json(
          {
            success: false,
            error: safeServerErrorMessage(upsertErr, "Failed to persist telegram link token"),
            requestId,
          },
          { status: 500, headers: { "X-Request-Id": requestId } }
        );
      }
    }

    const botUsername = process.env.TELEGRAM_BOT_USERNAME || "Artha_X_bot";
    const targetToken = linkToken || "";
    const deepLink = targetToken
      ? `https://telegram.me/${botUsername}?start=${encodeURIComponent(targetToken)}`
      : `https://telegram.me/${botUsername}`;
    const appUri = targetToken
      ? `tg://resolve?domain=${botUsername}&start=${encodeURIComponent(targetToken)}`
      : `tg://resolve?domain=${botUsername}`;
    const webTelegramUrl = targetToken
      ? `https://web.telegram.org/a/#?tgaddr=${encodeURIComponent(`tg://resolve?domain=${botUsername}&start=${targetToken}`)}`
      : `https://web.telegram.org/a/#?tgaddr=${encodeURIComponent(`tg://resolve?domain=${botUsername}`)}`;

    return NextResponse.json(
      {
        success: true,
        is_linked: Boolean(settings?.telegram_chat_id),
        telegram_username: settings?.telegram_username || null,
        telegram_chat_id: settings?.telegram_chat_id || null,
        telegram_linked_at: settings?.telegram_linked_at || null,
        link_token: linkToken || null,
        bot_username: botUsername,
        deep_link: deepLink,
        app_uri: appUri,
        web_telegram_url: webTelegramUrl,
        requestId,
      },
      { headers: { "X-Request-Id": requestId } }
    );
  } catch (err: unknown) {
    logger.error("Error in GET telegram link status", "TelegramLinkAPI", err, { userId, requestId });
    return NextResponse.json(
      {
        success: false,
        error: safeServerErrorMessage(err, "Failed to retrieve telegram link status"),
        requestId,
      },
      { status: 500, headers: { "X-Request-Id": requestId } }
    );
  }
}

export async function POST(req: NextRequest) {
  const requestId = extractRequestId(req);
  const { user, userId, error: authErr } = await getAuthenticatedUser(req);
  if (!user || !userId) {
    return NextResponse.json(
      { success: false, error: authErr || "Unauthorized", requestId },
      { status: 401, headers: { "X-Request-Id": requestId } }
    );
  }

  const csrfError = verifyMutationCsrfOrigin(req, userId);
  if (csrfError) {
    return csrfError;
  }
  const { errorResponse: mediaTypeError } = validateMutationContentType(req);
  if (mediaTypeError) {
    return mediaTypeError;
  }

  // Rate limit token generation/unlink actions: 15 per minute
  const rl = await rateLimit(`tg_link_post:${userId}`, 15, 60, { failClosed: true });
  if (!rl.success) {
    return apiRateLimitFailure(rl, "Rate limit exceeded. Please try again shortly.", req);
  }

  try {
    const contentLengthHeader = Number(req.headers.get("content-length") || "0");
    if (Number.isFinite(contentLengthHeader) && contentLengthHeader > 16 * 1024) {
      return NextResponse.json(
        { success: false, error: "Request payload too large", requestId },
        { status: 413, headers: { "X-Request-Id": requestId } }
      );
    }
    const rawBody = await req.text().catch(() => "");
    if (Buffer.byteLength(rawBody, "utf8") > 16 * 1024) {
      return NextResponse.json(
        { success: false, error: "Request payload too large", requestId },
        { status: 413, headers: { "X-Request-Id": requestId } }
      );
    }
    let parsedRaw: unknown = {};
    if (rawBody.trim()) {
      try {
        parsedRaw = JSON.parse(rawBody);
      } catch {
        return NextResponse.json(
          { success: false, error: "Malformed JSON request body", requestId },
          { status: 400, headers: { "X-Request-Id": requestId } }
        );
      }
    }
    const TelegramLinkPostSchema = z.object({
      action: z.enum(["generate_token", "unlink"]).default("generate_token"),
    }).strict();
    const validatedBody = TelegramLinkPostSchema.safeParse(parsedRaw);
    if (!validatedBody.success) {
      return NextResponse.json(
        { success: false, error: "Invalid action. Expected 'generate_token' or 'unlink'.", requestId },
        { status: 400, headers: { "X-Request-Id": requestId } }
      );
    }
    const action = validatedBody.data.action;
    const botUsername = process.env.TELEGRAM_BOT_USERNAME || "Artha_X_bot";
    const userName = user.user_metadata?.full_name || user.email?.split("@")[0] || "User";

    if (action === "unlink") {
      const freshToken = generateCode();
      const { error: unlinkErr } = await supabaseAdmin
        .from("user_settings")
        .update({
          telegram_chat_id: null,
          telegram_username: null,
          telegram_linked_at: null,
          telegram_link_token: freshToken,
          updated_at: new Date().toISOString(),
        })
        .eq("id", userId);

      if (unlinkErr) {
        logger.error("Failed unlinking Telegram in user_settings", "TelegramLinkAPI", unlinkErr, {
          userId,
          requestId,
        });
        return NextResponse.json(
          {
            success: false,
            error: safeServerErrorMessage(unlinkErr, "Failed to unlink Telegram"),
            requestId,
          },
          { status: 500, headers: { "X-Request-Id": requestId } }
        );
      }

      const { error: famErr } = await supabaseAdmin
        .from("family_members")
        .update({ telegram_chat_id: null, telegram_username: null })
        .eq("user_id", userId);

      if (famErr) {
        logger.warn("Failed clearing telegram fields on family_members during unlink", "TelegramLinkAPI", {
          userId,
          error: famErr.message,
        });
      }

      logger.info(`User ${userId} unlinked Telegram`, "TelegramLinkAPI", { userId });

      return NextResponse.json(
        {
          success: true,
          is_linked: false,
          link_token: freshToken,
          message: "Telegram disconnected successfully.",
          requestId,
        },
        { headers: { "X-Request-Id": requestId } }
      );
    }

    // Default: generate fresh token
    const newToken = generateCode();
    const { error: upsertErr } = await supabaseAdmin
      .from("user_settings")
      .upsert(
        {
          id: userId,
          name: userName,
          telegram_link_token: newToken,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "id" }
      );

    if (upsertErr) {
      logger.error("Failed saving new Telegram link token", "TelegramLinkAPI", upsertErr, {
        userId,
        requestId,
      });
      return NextResponse.json(
        {
          success: false,
          error: safeServerErrorMessage(upsertErr, "Failed to save telegram link token"),
          requestId,
        },
        { status: 500, headers: { "X-Request-Id": requestId } }
      );
    }

    const deepLink = `https://telegram.me/${botUsername}?start=${encodeURIComponent(newToken)}`;
    const appUri = `tg://resolve?domain=${botUsername}&start=${encodeURIComponent(newToken)}`;
    const webTelegramUrl = `https://web.telegram.org/a/#?tgaddr=${encodeURIComponent(`tg://resolve?domain=${botUsername}&start=${newToken}`)}`;

    logger.info("User generated new Telegram link token", "TelegramLinkAPI", { userId });

    return NextResponse.json(
      {
        success: true,
        link_token: newToken,
        bot_username: botUsername,
        deep_link: deepLink,
        app_uri: appUri,
        web_telegram_url: webTelegramUrl,
        requestId,
      },
      { headers: { "X-Request-Id": requestId } }
    );
  } catch (err: unknown) {
    logger.error("Error in POST telegram link", "TelegramLinkAPI", err, { userId, requestId });
    return NextResponse.json(
      {
        success: false,
        error: safeServerErrorMessage(err, "Failed to update telegram token"),
        requestId,
      },
      { status: 500, headers: { "X-Request-Id": requestId } }
    );
  }
}
