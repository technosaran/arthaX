import { z } from "zod";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { apiError, apiNotFound, apiSuccess } from "@/utils/apiResponse";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { isValidUuid, parseMonthParam } from "@/lib/backend/queryParams";
import { logger } from "@/utils/logger";

const MONTH_YEAR_REGEX = /^\d{4}-(0[1-9]|1[0-2])$/;

const BudgetItemInputSchema = z.object({
  category: z.string().trim().min(1, "Category is required").max(100),
  amount: z.number().finite().positive("Budget amount must be strictly positive").max(1_000_000_000),
  period: z.enum(["monthly", "quarterly", "yearly"]).default("monthly"),
  month_year: z.string().regex(MONTH_YEAR_REGEX, "month_year must be YYYY-MM"),
  alert_threshold: z.number().int().min(1).max(100).default(80),
  notes: z.string().max(500).optional().nullable(),
});

const CreateBudgetPayloadSchema = z.union([
  BudgetItemInputSchema,
  z.object({
    items: z.array(BudgetItemInputSchema).min(1, "At least one budget item is required").max(100),
  }),
]);

const UpdateBudgetPayloadSchema = z
  .object({
    id: z.string().uuid("Invalid budget UUID"),
    category: z.string().trim().min(1).max(100).optional(),
    amount: z.number().finite().positive().max(1_000_000_000).optional(),
    period: z.enum(["monthly", "quarterly", "yearly"]).optional(),
    month_year: z.string().regex(MONTH_YEAR_REGEX, "month_year must be YYYY-MM").optional(),
    alert_threshold: z.number().int().min(1).max(100).optional(),
    notes: z.string().max(500).optional().nullable(),
  })
  .refine(
    (data) =>
      data.category !== undefined ||
      data.amount !== undefined ||
      data.period !== undefined ||
      data.month_year !== undefined ||
      data.alert_threshold !== undefined ||
      data.notes !== undefined,
    { message: "At least one field must be provided for update." }
  );

function normalizeBudgetRow(row: Record<string, unknown>) {
  return {
    id: String(row.id),
    user_id: String(row.user_id),
    category: String(row.category),
    amount: Number(row.amount) || 0,
    period: String(row.period || "monthly"),
    month_year: String(row.month_year),
    alert_threshold: Number(row.alert_threshold) || 80,
    notes: typeof row.notes === "string" ? row.notes : null,
    created_at: typeof row.created_at === "string" ? row.created_at : undefined,
  };
}

function isDuplicateBudgetError(err: { code?: string | null; message?: string | null } | null | undefined): boolean {
  if (!err) return false;
  if (err.code === "23505") return true;
  const msg = String(err.message || "").toLowerCase();
  return msg.includes("duplicate key") || msg.includes("unique constraint");
}

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 120, windowSeconds: 60 },
  handler: async ({ userId, query, req }) => {
    const monthCheck = parseMonthParam(query.get("month"));
    if (!monthCheck.valid) {
      return apiError("Invalid month format. Expected YYYY-MM.", "VALIDATION_ERROR", 400, undefined, req);
    }

    let dbQuery = supabaseAdmin
      .from("budgets")
      .select("id, user_id, category, amount, period, month_year, alert_threshold, notes, created_at")
      .eq("user_id", userId!)
      .order("created_at", { ascending: false });

    if (monthCheck.value) {
      dbQuery = dbQuery.eq("month_year", monthCheck.value);
    }

    const { data, error } = await dbQuery;
    if (error) {
      logger.error("Failed to fetch budgets", "BudgetsAPI", { userId, error: error.message });
      return apiError("Unable to retrieve budget records.", "DATABASE_ERROR", 500, undefined, req);
    }

    return apiSuccess((data || []).map((row) => normalizeBudgetRow(row as Record<string, unknown>)), undefined, 200, req);
  },
});

export const POST = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60, failClosed: true },
  idempotent: true,
  schema: CreateBudgetPayloadSchema,
  handler: async ({ userId, body, req }) => {
    const isBatch = "items" in body;
    const rawItems = isBatch ? body.items : [body];

    const insertPayload = rawItems.map((item) => ({
      user_id: userId!,
      category: item.category,
      amount: item.amount,
      period: item.period,
      month_year: item.month_year,
      alert_threshold: item.alert_threshold,
      notes: item.notes?.trim() || null,
    }));

    const { data, error } = await supabaseAdmin
      .from("budgets")
      .insert(insertPayload)
      .select("id, user_id, category, amount, period, month_year, alert_threshold, notes, created_at");

    if (error) {
      if (isDuplicateBudgetError(error)) {
        return apiError(
          "A budget for this category already exists in the selected month.",
          "CONFLICT",
          409,
          undefined,
          req
        );
      }
      logger.error("Failed to create budget record(s)", "BudgetsAPI", { userId, error: error.message });
      return apiError("Error saving budget record.", "DATABASE_ERROR", 500, undefined, req);
    }

    const normalized = (data || []).map((row) => normalizeBudgetRow(row as Record<string, unknown>));
    const distinctMonths = Array.from(new Set(insertPayload.map((item) => item.month_year)));
    await Promise.all(
      distinctMonths.map((monthPrefix) =>
        invalidateUserCaches(userId!, ["BUDGETS", "ANALYTICS"], { monthPrefix })
      )
    );

    if (isBatch) {
      return apiSuccess(
        { items: normalized, insertedCount: normalized.length },
        undefined,
        201,
        req
      );
    }

    return apiSuccess(normalized[0] || null, undefined, 201, req);
  },
});

export const PATCH = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60, failClosed: true },
  idempotent: true,
  schema: UpdateBudgetPayloadSchema,
  handler: async ({ userId, body, req }) => {
    const patch: Record<string, unknown> = {};
    if (body.category !== undefined) patch.category = body.category;
    if (body.amount !== undefined) patch.amount = body.amount;
    if (body.period !== undefined) patch.period = body.period;
    if (body.month_year !== undefined) patch.month_year = body.month_year;
    if (body.alert_threshold !== undefined) patch.alert_threshold = body.alert_threshold;
    if (body.notes !== undefined) patch.notes = body.notes?.trim() || null;

    const { data, error } = await supabaseAdmin
      .from("budgets")
      .update(patch)
      .eq("id", body.id)
      .eq("user_id", userId!)
      .select("id, user_id, category, amount, period, month_year, alert_threshold, notes, created_at")
      .maybeSingle();

    if (error) {
      if (isDuplicateBudgetError(error)) {
        return apiError(
          "A budget for this category already exists in the selected month.",
          "CONFLICT",
          409,
          undefined,
          req
        );
      }
      logger.error("Failed to update budget record", "BudgetsAPI", { userId, budgetId: body.id, error: error.message });
      return apiError("Error saving budget record.", "DATABASE_ERROR", 500, undefined, req);
    }

    if (!data) {
      return apiNotFound("Budget record not found or unauthorized.", req);
    }

    const normalized = normalizeBudgetRow(data as Record<string, unknown>);
    await invalidateUserCaches(userId!, ["BUDGETS", "ANALYTICS"], {
      monthPrefix: normalized.month_year,
    });

    return apiSuccess(normalized, undefined, 200, req);
  },
});

export const DELETE = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60, failClosed: true },
  handler: async ({ userId, query, req }) => {
    const id = query.get("id")?.trim();
    if (!isValidUuid(id)) {
      return apiError("Missing or invalid budget id UUID.", "VALIDATION_ERROR", 400, undefined, req);
    }

    const { data, error } = await supabaseAdmin
      .from("budgets")
      .delete()
      .eq("id", id)
      .eq("user_id", userId!)
      .select("id, month_year")
      .maybeSingle();

    if (error) {
      logger.error("Failed to delete budget record", "BudgetsAPI", { userId, budgetId: id, error: error.message });
      return apiError("Could not remove budget target.", "DATABASE_ERROR", 500, undefined, req);
    }

    if (!data) {
      return apiNotFound("Budget record not found or unauthorized.", req);
    }

    const monthPrefix =
      typeof (data as { month_year?: unknown }).month_year === "string"
        ? (data as { month_year: string }).month_year
        : undefined;

    await invalidateUserCaches(userId!, ["BUDGETS", "ANALYTICS"], { monthPrefix });

    return apiSuccess({ deleted: true, id }, undefined, 200, req);
  },
});
