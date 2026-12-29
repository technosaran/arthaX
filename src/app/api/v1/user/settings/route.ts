import { z } from "zod";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { apiError, apiSuccess } from "@/utils/apiResponse";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { logger } from "@/utils/logger";

const UpdateUserSettingsSchema = z.object({
  name: z.string().trim().min(1, "Greeting name cannot be empty.").max(100),
  theme: z.enum(["dark", "light", "system"]).optional().default("dark"),
});

const SAFE_USER_SETTINGS_COLUMNS =
  "id, name, theme, telegram_chat_id, telegram_username, telegram_linked_at, tax_rule_overrides, tax_regime_assumptions, retirement_assumptions, updated_at";

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 120, windowSeconds: 60 },
  handler: async ({ userId, req }) => {
    const [accRes, incRes, expRes, budRes, settingsRes] = await Promise.all([
      supabaseAdmin.from("accounts").select("id", { count: "exact", head: true }).eq("user_id", userId!),
      supabaseAdmin.from("income").select("id", { count: "exact", head: true }).eq("user_id", userId!),
      supabaseAdmin.from("expenses").select("id", { count: "exact", head: true }).eq("user_id", userId!),
      supabaseAdmin.from("budgets").select("id", { count: "exact", head: true }).eq("user_id", userId!),
      supabaseAdmin.from("user_settings").select(SAFE_USER_SETTINGS_COLUMNS).eq("id", userId!).limit(1),
    ]);

    if (accRes.error || incRes.error || expRes.error || budRes.error || settingsRes.error) {
      const err = accRes.error || incRes.error || expRes.error || budRes.error || settingsRes.error;
      logger.error("Failed to fetch user settings telemetry", "UserSettingsAPI", err, { userId });
      return apiError("Failed to fetch user settings telemetry.", "DATABASE_ERROR", 500, undefined, req);
    }

    const accounts = accRes.count || 0;
    const income = incRes.count || 0;
    const expenses = expRes.count || 0;
    const budgets = budRes.count || 0;
    const settingsRow = Array.isArray(settingsRes.data) && settingsRes.data.length > 0 ? settingsRes.data[0] : null;

    return apiSuccess(
      {
        counts: {
          accounts,
          income,
          expenses,
          budgets,
          ledger: income + expenses,
          total: accounts + income + expenses + budgets,
        },
        settings: settingsRow,
      },
      undefined,
      200,
      req
    );
  },
});

const upsertHandler = createApiRoute({
  auth: "required",
  rateLimit: { limit: 40, windowSeconds: 60, failClosed: true },
  idempotent: true,
  schema: UpdateUserSettingsSchema,
  handler: async ({ userId, body, req }) => {
    const payload = {
      id: userId!,
      name: body.name,
      theme: body.theme || "dark",
      updated_at: new Date().toISOString(),
    };

    const { data, error } = await supabaseAdmin
      .from("user_settings")
      .upsert(payload)
      .select(SAFE_USER_SETTINGS_COLUMNS)
      .single();

    if (error) {
      logger.error("Failed to save user settings", "UserSettingsAPI", error, { userId });
      return apiError("Could not save user settings.", "DATABASE_ERROR", 500, undefined, req);
    }

    await invalidateUserCaches(userId!, ["PORTFOLIO"]);

    return apiSuccess({ settings: data }, undefined, 200, req);
  },
});

export const PATCH = upsertHandler;
export const POST = upsertHandler;
