import { logger } from "@/utils/logger";

/**
 * Utility to send WhatsApp messages using Meta Cloud API (Graph API)
 */
export async function sendWhatsAppTextMessage({
  phoneNumberId,
  to,
  message,
}: {
  phoneNumberId?: string;
  to: string;
  message: string;
}): Promise<{ success: boolean; data?: unknown; error?: string }> {
  const token = process.env.WHATSAPP_ACCESS_TOKEN;
  const pId = phoneNumberId || process.env.WHATSAPP_PHONE_NUMBER_ID;

  if (!token || !pId) {
    logger.warn("Missing WHATSAPP_ACCESS_TOKEN or WHATSAPP_PHONE_NUMBER_ID in environment", "WhatsAppAPI");
    return {
      success: false,
      error: "WhatsApp API credentials not configured in environment variables",
    };
  }

  const cleanTo = to.replace(/[^0-9]/g, "");
  if (!cleanTo) {
    return { success: false, error: "Invalid recipient phone number format" };
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 6000);
  try {
    const url = `https://graph.facebook.com/v21.0/${encodeURIComponent(pId)}/messages`;
    const response = await fetch(url, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: cleanTo,
        type: "text",
        text: {
          preview_url: false,
          body: message,
        },
      }),
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      logger.error("Meta WhatsApp API error", "WhatsAppAPI", undefined, {
        status: response.status,
        errorCode: data?.error?.code,
        message: data?.error?.message,
      });
      return { success: false, error: data?.error?.message || "Failed to send WhatsApp message" };
    }

    return { success: true, data };
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : "Network error calling Meta API";
    logger.error("WhatsApp request failed", "WhatsAppAPI", err);
    return { success: false, error: errMsg };
  } finally {
    clearTimeout(timeoutId);
  }
}
