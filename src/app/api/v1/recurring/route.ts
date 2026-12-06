import { z } from "zod";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { apiError, apiNotFound, apiSuccess } from "@/utils/apiResponse";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { isValidUuid } from "@/lib/backend/queryParams";
import { getLocalDateString } from "@/utils/monthUtils";
import { logger } from "@/utils/logger";

const RECURRING_FREQUENCIES = [
  "daily",
  "weekly",
  "biweekly",
  "fortnightly",
  "monthly",
  "quarterly",
  "half-yearly",
  "semi-annual",
  "yearly",
  "annual",
  "annually",
] as const;

const CreateRecurringSchema = z.object({
  title: z.string().trim().min(1, "Title is required").max(150),
  amount: z.number().positive("Amount must be greater than 0"),
  transaction_type: z.enum(["expense", "income", "transfer"]),
  category: z.string().trim().min(1).max(80).default("Other"),
  from_account_id: z.string().uuid().optional().nullable(),
  to_account_id: z.string().uuid().optional().nullable(),
  frequency: z.enum(RECURRING_FREQUENCIES),
  start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "start_date must be YYYY-MM-DD").optional(),
  next_run_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "next_run_date must be YYYY-MM-DD").optional(),
  is_active: z.boolean().optional().default(true),
  notes: z.string().max(500).optional().nullable(),
});

const UpdateRecurringSchema = z.object({
  id: z.string().uuid("Invalid recurring rule ID"),
  title: z.string().trim().min(1).max(150).optional(),
  amount: z.number().positive().optional(),
  transaction_type: z.enum(["expense", "income", "transfer"]).optional(),
  category: z.string().trim().min(1).max(80).optional(),
  from_account_id: z.string().uuid().optional().nullable(),
  to_account_id: z.string().uuid().optional().nullable(),
  frequency: z.enum(RECURRING_FREQUENCIES).optional(),
  next_run_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  is_active: z.boolean().optional(),
  notes: z.string().max(500).optional().nullable(),
});

async function verifyUserAccountIds(userId: string, accountIds: Array<string | null | undefined>): Promise<boolean> {
  const uniqueIds = Array.from(new Set(accountIds.filter((v): v is string => Boolean(v))));
  if (uniqueIds.length === 0) return true;
  const { data, error } = await supabaseAdmin
    .from("accounts")
    .select("id")
    .eq("user_id", userId)
    .in("id", uniqueIds);
  if (error || !data) return false;
  return data.length === uniqueIds.length;
}

export const GET = createApiRoute({
  rateLimit: { limit: 120, windowSeconds: 60 },
  handler: async ({ userId, query, req }) => {
    const activeOnly = query.get("active") === "true";

    let rulesQuery = supabaseAdmin
      .from("recurring_rules")
      .select("*")
      .eq("user_id", userId!)
      .order("is_active", { ascending: false })
      .order("next_run_date", { ascending: true });

    if (activeOnly) {
      rulesQuery = rulesQuery.eq("is_active", true);
    }

    const [rulesRes, accountsRes] = await Promise.all([
      rulesQuery,
      supabaseAdmin.from("accounts").select("id, name, type, last_four").eq("user_id", userId!),
    ]);

    if (rulesRes.error) {
      logger.error("Failed to list recurring rules", "RecurringAPI", { error: rulesRes.error.message });
      return apiError("Failed to fetch recurring rules.", "DATABASE_ERROR", 500, undefined, req);
    }

    const accountMap = new Map((accountsRes.data || []).map((a) => [a.id, a]));
    const rules = (rulesRes.data || []).map((r) => ({
      ...r,
      from_account: r.from_account_id ? accountMap.get(r.from_account_id) || null : null,
      to_account: r.to_account_id ? accountMap.get(r.to_account_id) || null : null,
    }));

    return apiSuccess({ rules, count: rules.length }, undefined, 200, req);
  },
});

export const POST = createApiRoute({
  rateLimit: { limit: 60, windowSeconds: 60, failClosed: true },
  idempotent: true,
  schema: CreateRecurringSchema,
  handler: async ({ userId, body, req }) => {
    if (body.transaction_type === "transfer") {
      if (!body.from_account_id || !body.to_account_id) {
        return apiError(
          "Transfer rules require both source and destination accounts.",
          "VALIDATION_ERROR",
          422,
          undefined,
          req
        );
      }
      if (body.from_account_id === body.to_account_id) {
        return apiError("Source and destination accounts must differ.", "VALIDATION_ERROR", 422, undefined, req);
      }
    }

    const ownsAccounts = await verifyUserAccountIds(userId!, [body.from_account_id, body.to_account_id]);
    if (!ownsAccounts) {
      return apiError("One or more linked accounts were not found.", "VALIDATION_ERROR", 404, undefined, req);
    }

    const todayStr = getLocalDateString(new Date(), "Asia/Kolkata");
    const startDate = body.start_date || todayStr;
    const nextRunDate = body.next_run_date || startDate;

    const { data, error } = await supabaseAdmin
      .from("recurring_rules")
      .insert({
        user_id: userId!,
        title: body.title,
        amount: body.amount,
        transaction_type: body.transaction_type,
        category: body.transaction_type === "transfer" ? "Transfers" : body.category,
        from_account_id: body.from_account_id || null,
        to_account_id: body.to_account_id || null,
        frequency: body.frequency,
        start_date: startDate,
        next_run_date: nextRunDate,
        is_active: body.is_active ?? true,
        notes: body.notes || null,
      })
      .select()
      .single();

    if (error) {
      logger.error("Failed to create recurring rule", "RecurringAPI", { error: error.message });
      return apiError("Failed to create recurring rule.", "DATABASE_ERROR", 500, undefined, req);
    }

    await invalidateUserCaches(userId, ["PORTFOLIO", "ANALYTICS"]);
    return apiSuccess({ rule: data }, undefined, 201, req);
  },
});

export const PATCH = createApiRoute({
  rateLimit: { limit: 60, windowSeconds: 60, failClosed: true },
  schema: UpdateRecurringSchema,
  handler: async ({ userId, body, req }) => {
    const { data: existing, error: fetchErr } = await supabaseAdmin
      .from("recurring_rules")
      .select("*")
      .eq("id", body.id)
      .eq("user_id", userId!)
      .maybeSingle();

    if (fetchErr) {
      logger.error("Failed to inspect recurring rule", "RecurringAPI", { error: fetchErr.message });
      return apiError("Failed to fetch recurring rule.", "DATABASE_ERROR", 500, undefined, req);
    }
    if (!existing) {
      return apiNotFound("Recurring rule not found.", req);
    }

    const nextType = body.transaction_type || existing.transaction_type;
    const nextFrom = body.from_account_id !== undefined ? body.from_account_id : existing.from_account_id;
    const nextTo = body.to_account_id !== undefined ? body.to_account_id : existing.to_account_id;

    if (nextType === "transfer" && (!nextFrom || !nextTo || nextFrom === nextTo)) {
      return apiError(
        "Transfer recurring rules require distinct source and destination accounts.",
        "VALIDATION_ERROR",
        422,
        undefined,
        req
      );
    }

    const ownsAccounts = await verifyUserAccountIds(userId!, [body.from_account_id, body.to_account_id]);
    if (!ownsAccounts) {
      return apiError("Referenced account not found.", "VALIDATION_ERROR", 404, undefined, req);
    }

    const patchPayload: Record<string, unknown> = {};
    if (body.title !== undefined) patchPayload.title = body.title;
    if (body.amount !== undefined) patchPayload.amount = body.amount;
    if (body.transaction_type !== undefined) patchPayload.transaction_type = body.transaction_type;
    if (body.category !== undefined) patchPayload.category = body.category;
    if (body.from_account_id !== undefined) patchPayload.from_account_id = body.from_account_id;
    if (body.to_account_id !== undefined) patchPayload.to_account_id = body.to_account_id;
    if (body.frequency !== undefined) patchPayload.frequency = body.frequency;
    if (body.next_run_date !== undefined) patchPayload.next_run_date = body.next_run_date;
    if (body.is_active !== undefined) patchPayload.is_active = body.is_active;
    if (body.notes !== undefined) patchPayload.notes = body.notes;

    if (Object.keys(patchPayload).length === 0) {
      return apiSuccess({ rule: existing }, undefined, 200, req);
    }

    const { data: updated, error: updateErr } = await supabaseAdmin
      .from("recurring_rules")
      .update(patchPayload)
      .eq("id", body.id)
      .eq("user_id", userId!)
      .select()
      .single();

    if (updateErr) {
      logger.error("Failed to update recurring rule", "RecurringAPI", { error: updateErr.message });
      return apiError("Failed to update recurring rule.", "DATABASE_ERROR", 500, undefined, req);
    }

    await invalidateUserCaches(userId, ["PORTFOLIO", "ANALYTICS"]);
    return apiSuccess({ rule: updated }, undefined, 200, req);
  },
});

export const DELETE = createApiRoute({
  rateLimit: { limit: 60, windowSeconds: 60, failClosed: true },
  handler: async ({ userId, query, req }) => {
    const id = query.get("id");
    if (!id || !isValidUuid(id)) {
      return apiError("Missing or invalid recurring rule id UUID.", "VALIDATION_ERROR", 400, undefined, req);
    }

    const { data: deleted, error } = await supabaseAdmin
      .from("recurring_rules")
      .delete()
      .eq("id", id)
      .eq("user_id", userId!)
      .select("id")
      .maybeSingle();

    if (error) {
      logger.error("Failed to delete recurring rule", "RecurringAPI", { error: error.message });
      return apiError("Failed to delete recurring rule.", "DATABASE_ERROR", 500, undefined, req);
    }
    if (!deleted) {
      return apiNotFound("Recurring rule not found.", req);
    }

    await invalidateUserCaches(userId, ["PORTFOLIO", "ANALYTICS"]);
    return apiSuccess({ deletedId: deleted.id }, undefined, 200, req);
  },
});
