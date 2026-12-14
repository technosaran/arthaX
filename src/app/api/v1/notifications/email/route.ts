import { z } from "zod";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiError, apiForbidden, apiSuccess } from "@/utils/apiResponse";
import { isResendConfigured } from "@/utils/resendMailer";
import {
  collectUserFinancialAlerts,
  dispatchUserEmailNotification,
  getUserEmailAlertPreferences,
  resolveUserNotificationEmail,
  saveUserEmailAlertPreferences,
} from "@/lib/backend/emailAlerts";

const UpdateEmailAlertPrefsSchema = z.object({
  enabled: z.boolean().optional(),
  emailOverride: z
    .string()
    .trim()
    .email("Must be a valid email address")
    .optional()
    .nullable()
    .or(z.literal("")),
  creditCardDue: z.boolean().optional(),
  budgetAlerts: z.boolean().optional(),
  anomalyAlerts: z.boolean().optional(),
  weeklyDigest: z.boolean().optional(),
});

const TriggerEmailActionSchema = z.object({
  action: z.enum(["send_test", "send_digest", "send_alerts"]).default("send_test"),
  recipientEmail: z
    .string()
    .trim()
    .email("Must be a valid email address")
    .optional()
    .nullable()
    .or(z.literal("")),
});

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60 },
  handler: async ({ userId, req }) => {
    const [preferences, resolved, preview] = await Promise.all([
      getUserEmailAlertPreferences(userId!),
      resolveUserNotificationEmail(userId!),
      collectUserFinancialAlerts(userId!),
    ]);

    return apiSuccess(
      {
        configured: isResendConfigured(),
        recipientEmail: resolved.email,
        preferences,
        preview: {
          monthLabel: preview.monthLabel,
          ccDueCount: preview.ccDueAlerts.length,
          budgetAlertCount: preview.budgetAlerts.length,
          anomalyCount: preview.anomalyAlerts.length,
          totalAlerts:
            preview.ccDueAlerts.length +
            preview.budgetAlerts.length +
            preview.anomalyAlerts.length,
        },
      },
      undefined,
      200,
      req
    );
  },
});

export const PATCH = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true },
  schema: UpdateEmailAlertPrefsSchema,
  handler: async ({ user, userId, body, req }) => {
    const cleanOverride =
      body.emailOverride === "" ? null : body.emailOverride !== undefined ? body.emailOverride : undefined;

    if (cleanOverride) {
      const accountEmail = user?.email?.trim().toLowerCase();
      if (!accountEmail || cleanOverride.trim().toLowerCase() !== accountEmail) {
        return apiForbidden("Notification email must match your verified account email address.", req);
      }
    }

    const updated = await saveUserEmailAlertPreferences(userId!, {
      ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
      ...(cleanOverride !== undefined ? { emailOverride: cleanOverride } : {}),
      ...(body.creditCardDue !== undefined ? { creditCardDue: body.creditCardDue } : {}),
      ...(body.budgetAlerts !== undefined ? { budgetAlerts: body.budgetAlerts } : {}),
      ...(body.anomalyAlerts !== undefined ? { anomalyAlerts: body.anomalyAlerts } : {}),
      ...(body.weeklyDigest !== undefined ? { weeklyDigest: body.weeklyDigest } : {}),
    });

    const resolved = await resolveUserNotificationEmail(userId!);
    return apiSuccess(
      {
        preferences: updated,
        recipientEmail: resolved.email,
      },
      undefined,
      200,
      req
    );
  },
});

export const POST = createApiRoute({
  auth: "required",
  rateLimit: { limit: 10, windowSeconds: 60, failClosed: true },
  schema: TriggerEmailActionSchema,
  handler: async ({ user, userId, body, req }) => {
    const requestedRecipient = body.recipientEmail?.trim() || "";
    if (requestedRecipient) {
      const accountEmail = user?.email?.trim().toLowerCase();
      if (!accountEmail || requestedRecipient.toLowerCase() !== accountEmail) {
        return apiForbidden("Recipient email must match your verified account email address.", req);
      }
    }

    if (!isResendConfigured()) {
      return apiError(
        "Resend API key (RESEND_API_KEY) is not configured on this server.",
        "CONFIGURATION_ERROR",
        503,
        undefined,
        req
      );
    }

    const mode =
      body.action === "send_digest"
        ? "digest"
        : body.action === "send_alerts"
        ? "alerts_only"
        : "test";

    const result = await dispatchUserEmailNotification(userId!, {
      mode,
      recipientEmail: requestedRecipient || user?.email?.trim() || undefined,
      force: true,
    });

    if (!result.success) {
      return apiError(
        result.error || "Could not send email via Resend.",
        "EMAIL_DELIVERY_FAILED",
        502,
        undefined,
        req
      );
    }

    return apiSuccess(result, undefined, 200, req);
  },
});
