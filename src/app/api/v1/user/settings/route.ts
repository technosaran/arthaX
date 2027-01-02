import { z } from "zod";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { apiError, apiSuccess } from "@/utils/apiResponse";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { logger } from "@/utils/logger";

const LOCKED_CORE_SIDEBAR_TABS = new Set([
  "dashboard",
  "accounts",
  "income",
  "expenses",
  "ledger",
  "stocks",
  "mutual-funds",
  "settings",
]);

const UpdateUserSettingsSchema = z
  .object({
    name: z.string().trim().min(1, "Greeting name cannot be empty.").max(100).optional(),
    theme: z.enum(["dark", "light", "system"]).optional().default("dark"),
    sidebar_hidden_tabs: z.array(z.string().trim().min(1).max(64)).max(50).optional(),
  })
  .refine(
    (data) => data.name !== undefined || data.sidebar_hidden_tabs !== undefined,
    { message: "At least one settings field must be provided." }
  );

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
    const payload: Record<string, unknown> = {
      id: userId!,
      theme: body.theme || "dark",
      updated_at: new Date().toISOString(),
    };

    if (body.name !== undefined) {
      payload.name = body.name;
    }

    if (body.sidebar_hidden_tabs !== undefined || body.name === undefined) {
      const { data: existingRows, error: readErr } = await supabaseAdmin
        .from("user_settings")
        .select("name, theme, retirement_assumptions")
        .eq("id", userId!)
        .limit(1);

      if (readErr) {
        logger.error("Failed to read existing user settings", "UserSettingsAPI", readErr, { userId });
        return apiError("Could not read existing user settings.", "DATABASE_ERROR", 500, undefined, req);
      }

      const existingRow = Array.isArray(existingRows) && existingRows.length > 0 ? existingRows[0] : null;
      if (body.name === undefined) {
        payload.name = existingRow?.name || "User";
      }
      if (body.theme === undefined && existingRow?.theme) {
        payload.theme = existingRow.theme;
      }

      if (body.sidebar_hidden_tabs !== undefined) {
        const currentRet =
          existingRow?.retirement_assumptions && typeof existingRow.retirement_assumptions === "object"
            ? (existingRow.retirement_assumptions as Record<string, unknown>)
            : {};
        const sanitizedHiddenTabs = Array.from(
          new Set(body.sidebar_hidden_tabs.filter((t) => !LOCKED_CORE_SIDEBAR_TABS.has(t)))
        );
        payload.retirement_assumptions = {
          ...currentRet,
          sidebar_hidden_tabs: sanitizedHiddenTabs,
        };
      }
    }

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
