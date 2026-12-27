import { z } from "zod";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiError, apiSuccess } from "@/utils/apiResponse";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { isMissingRelationError } from "@/utils/supabaseErrors";
import {
  getOrDefaultNotificationPreferences,
  syncInAppNotificationsForUser,
} from "@/lib/backend/inAppNotifications";

const PatchNotificationSchema = z.object({
  id: z.string().uuid().optional(),
  markAllRead: z.boolean().optional(),
  is_read: z.boolean().optional(),
  is_dismissed: z.boolean().optional(),
});

const PutPreferencesSchema = z.object({
  email_enabled: z.boolean().optional(),
  in_app_enabled: z.boolean().optional(),
  cc_due_days_before: z.number().int().min(0).max(30).optional(),
  cc_utilization_threshold_pct: z.number().finite().min(1).max(100).optional(),
  emi_due_days_before: z.number().int().min(0).max(30).optional(),
  insurance_renewal_days_before: z.number().int().min(0).max(90).optional(),
  fd_maturity_days_before: z.number().int().min(0).max(90).optional(),
  document_expiry_days_before: z.number().int().min(0).max(90).optional(),
  missed_payment_alerts: z.boolean().optional(),
  weekly_digest: z.boolean().optional(),
});

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60, keyPrefix: "in_app_notif_get" },
  handler: async ({ userId, req }) => {
    const [notifRes, preferences] = await Promise.all([
      supabaseAdmin
        .from("in_app_notifications")
        .select("*")
        .eq("user_id", userId!)
        .eq("is_dismissed", false)
        .order("created_at", { ascending: false })
        .limit(50),
      getOrDefaultNotificationPreferences(userId!),
    ]);

    if (notifRes.error) {
      if (isMissingRelationError(notifRes.error)) {
        return apiSuccess(
          { notifications: [], unreadCount: 0, preferences },
          undefined,
          200,
          req
        );
      }
      return apiError("Failed to load notifications.", "DATABASE_ERROR", 500, undefined, req);
    }

    const notifications = notifRes.data || [];
    const unreadCount = notifications.filter((n) => !n.is_read).length;

    return apiSuccess({ notifications, unreadCount, preferences }, undefined, 200, req);
  },
});

export const POST = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true, keyPrefix: "in_app_notif_refresh" },
  handler: async ({ userId, req }) => {
    await syncInAppNotificationsForUser(userId!);

    const [notifRes, preferences] = await Promise.all([
      supabaseAdmin
        .from("in_app_notifications")
        .select("*")
        .eq("user_id", userId!)
        .eq("is_dismissed", false)
        .order("created_at", { ascending: false })
        .limit(50),
      getOrDefaultNotificationPreferences(userId!),
    ]);

    if (notifRes.error) {
      if (isMissingRelationError(notifRes.error)) {
        return apiSuccess({ notifications: [], unreadCount: 0, preferences }, undefined, 200, req);
      }
      return apiError("Failed to refresh notifications.", "DATABASE_ERROR", 500, undefined, req);
    }

    const notifications = notifRes.data || [];
    const unreadCount = notifications.filter((n) => !n.is_read).length;
    return apiSuccess({ notifications, unreadCount, preferences }, undefined, 200, req);
  },
});

export const PATCH = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60, failClosed: true, keyPrefix: "in_app_notif_patch" },
  schema: PatchNotificationSchema,
  handler: async ({ userId, body, req }) => {
    if (body.markAllRead) {
      const { error } = await supabaseAdmin
        .from("in_app_notifications")
        .update({ is_read: true, read_at: new Date().toISOString() })
        .eq("user_id", userId!)
        .eq("is_read", false);
      if (error && !isMissingRelationError(error)) {
        return apiError("Failed to mark notifications read.", "DATABASE_ERROR", 500, undefined, req);
      }
      return apiSuccess({ updatedAll: true }, undefined, 200, req);
    }

    if (!body.id) {
      return apiError("Notification id or markAllRead is required.", "VALIDATION_ERROR", 400, undefined, req);
    }

    const patch: Record<string, unknown> = {};
    if (body.is_read !== undefined) {
      patch.is_read = body.is_read;
      patch.read_at = body.is_read ? new Date().toISOString() : null;
    }
    if (body.is_dismissed !== undefined) {
      patch.is_dismissed = body.is_dismissed;
    }

    const { data, error } = await supabaseAdmin
      .from("in_app_notifications")
      .update(patch)
      .eq("id", body.id)
      .eq("user_id", userId!)
      .select("*")
      .maybeSingle();

    if (error && !isMissingRelationError(error)) {
      return apiError("Failed to update notification.", "DATABASE_ERROR", 500, undefined, req);
    }
    return apiSuccess({ notification: data }, undefined, 200, req);
  },
});

export const PUT = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true, keyPrefix: "in_app_notif_prefs_put" },
  schema: PutPreferencesSchema,
  handler: async ({ userId, body, req }) => {
    const existing = await getOrDefaultNotificationPreferences(userId!);
    const next = {
      ...existing,
      ...body,
      user_id: userId!,
      updated_at: new Date().toISOString(),
    };

    const { error } = await supabaseAdmin
      .from("notification_preferences")
      .upsert(next, { onConflict: "user_id" });

    if (error && !isMissingRelationError(error)) {
      return apiError("Failed to save notification preferences.", "DATABASE_ERROR", 500, undefined, req);
    }
    return apiSuccess({ preferences: next }, undefined, 200, req);
  },
});
