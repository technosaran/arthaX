import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { setTelegramWebhook, getTelegramWebhookInfo, deleteTelegramWebhook, setTelegramBotCommands } from "@/utils/telegram";
import { constantTimeCompare, isPlaceholderSecret, isProductionOrPreviewEnv } from "@/utils/crypto";
import { getTrustedOrigin } from "@/utils/oauthSecurity";
import { rateLimit } from "@/utils/rateLimit";
import { getClientIp } from "@/lib/backend/requestIp";
import { validateMutationContentType } from "@/lib/backend/requestSecurity";
import { logger } from "@/utils/logger";

const TelegramSetupPostSchema = z
  .object({
    webhook_url: z.string().trim().url("Invalid webhook_url format.").optional(),
    secret_token: z.string().trim().min(16).max(256).optional(),
  })
  .strict();

/**
 * Validates admin authorization for Telegram webhook maintenance.
 * Protects against hostile webhook redirection and man-in-the-middle attacks.
 */
function verifyAdminAuth(req: NextRequest): boolean {
  const adminKey = process.env.ADMIN_API_KEY?.trim();
  if (!adminKey || (isProductionOrPreviewEnv() && isPlaceholderSecret(adminKey))) {
    // Fail-closed whenever ADMIN_API_KEY is missing or a placeholder secret
    return false;
  }

  const providedKey =
    req.headers.get("x-admin-key") ||
    req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ||
    "";

  return constantTimeCompare(providedKey.trim(), adminKey);
}

/**
 * Telegram Webhook Setup & Inspection Endpoint
 * GET: Retrieves current webhook registration info from Telegram API
 * POST: Automatically registers or updates the webhook URL and syncs bot slash commands
 * DELETE: Unregisters the webhook
 */

export async function GET(req: NextRequest) {
  const clientIp = getClientIp(req);
  const rl = await rateLimit(`tg_setup:${clientIp}`, 20, 60, { failClosed: true });
  if (!rl.success) {
    return NextResponse.json(
      { error: rl.backend === "fail_closed" ? "Distributed rate limiting unavailable." : "Rate limit exceeded." },
      { status: rl.backend === "fail_closed" ? 503 : 429 }
    );
  }
  if (!verifyAdminAuth(req)) {
    return NextResponse.json({ error: "Unauthorized: Admin privileges required." }, { status: 401 });
  }

  const info = await getTelegramWebhookInfo();
  return NextResponse.json(info);
}

export async function POST(req: NextRequest) {
  const clientIp = getClientIp(req);
  const rl = await rateLimit(`tg_setup:${clientIp}`, 20, 60, { failClosed: true });
  if (!rl.success) {
    return NextResponse.json(
      { error: rl.backend === "fail_closed" ? "Distributed rate limiting unavailable." : "Rate limit exceeded." },
      { status: rl.backend === "fail_closed" ? 503 : 429 }
    );
  }
  if (!verifyAdminAuth(req)) {
    return NextResponse.json({ error: "Unauthorized: Admin privileges required." }, { status: 401 });
  }

  const { errorResponse: mediaTypeError } = validateMutationContentType(req);
  if (mediaTypeError) {
    return mediaTypeError;
  }

  try {
    let rawBody: unknown = {};
    const textBody = await req.text().catch(() => "");
    if (textBody.trim()) {
      try {
        rawBody = JSON.parse(textBody);
      } catch {
        return NextResponse.json({ error: "Malformed JSON request body." }, { status: 400 });
      }
    }
    const parsedBody = TelegramSetupPostSchema.safeParse(rawBody);
    if (!parsedBody.success) {
      return NextResponse.json(
        { error: parsedBody.error.issues[0]?.message || "Invalid webhook setup payload." },
        { status: 400 }
      );
    }
    const body = parsedBody.data;

    // Always anchor webhook URL to trusted server origin (prevents Host Header Poisoning & webhook hijacking)
    const trustedOrigin = getTrustedOrigin(req);
    let webhookUrl = `${trustedOrigin}/api/webhooks/telegram`;
    if (body.webhook_url) {
      let parsedCustom: URL;
      try {
        parsedCustom = new URL(body.webhook_url);
      } catch {
        return NextResponse.json({ error: "Invalid webhook_url format." }, { status: 400 });
      }
      if (
        parsedCustom.origin !== trustedOrigin ||
        parsedCustom.pathname !== "/api/webhooks/telegram" ||
        (isProductionOrPreviewEnv() && parsedCustom.protocol !== "https:")
      ) {
        return NextResponse.json(
          { error: "Forbidden: webhook_url must match trusted application origin and Telegram webhook path." },
          { status: 403 }
        );
      }
      webhookUrl = parsedCustom.toString();
    }

    const configuredSecret = process.env.TELEGRAM_WEBHOOK_SECRET?.trim();
    if (isProductionOrPreviewEnv() && (!configuredSecret || isPlaceholderSecret(configuredSecret))) {
      return NextResponse.json(
        { error: "Server configuration error: TELEGRAM_WEBHOOK_SECRET missing or placeholder." },
        { status: 500 }
      );
    }
    if (body.secret_token && configuredSecret && body.secret_token !== configuredSecret) {
      return NextResponse.json(
        { error: "Forbidden: cannot override configured TELEGRAM_WEBHOOK_SECRET via request body." },
        { status: 403 }
      );
    }
    const secretToken = configuredSecret || body.secret_token;

    const res = await setTelegramWebhook({
      webhookUrl,
      secretToken,
    });

    // Also register native slash commands menu on Telegram
    const commandsRes = await setTelegramBotCommands();

    return NextResponse.json({
      target_url: webhookUrl,
      result: res,
      commands: commandsRes,
    });
  } catch (err: unknown) {
    logger.error("Error configuring Telegram webhook", "TelegramSetup", err);
    return NextResponse.json({ error: "Error configuring Telegram webhook" }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  const clientIp = getClientIp(req);
  const rl = await rateLimit(`tg_setup:${clientIp}`, 20, 60, { failClosed: true });
  if (!rl.success) {
    return NextResponse.json(
      { error: rl.backend === "fail_closed" ? "Distributed rate limiting unavailable." : "Rate limit exceeded." },
      { status: rl.backend === "fail_closed" ? 503 : 429 }
    );
  }
  if (!verifyAdminAuth(req)) {
    return NextResponse.json({ error: "Unauthorized: Admin privileges required." }, { status: 401 });
  }

  const res = await deleteTelegramWebhook();
  return NextResponse.json(res);
}
