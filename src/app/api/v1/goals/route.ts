import { z } from "zod";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { apiError, apiNotFound, apiSuccess } from "@/utils/apiResponse";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { isValidUuid, parseIntParam } from "@/lib/backend/queryParams";
import { addMoney, roundMoney, subMoney } from "@/utils/money";
import { formatDisplayDate, getLocalDateString } from "@/utils/monthUtils";
import { formatINRWhole } from "@/utils/money";
import { logger } from "@/utils/logger";

const GOAL_STATUSES = ["active", "completed", "paused"] as const;

const TargetDateSchema = z
  .string()
  .trim()
  .refine((val) => val === "" || /^\d{4}-\d{2}-\d{2}$/.test(val), {
    message: "target_date must be YYYY-MM-DD",
  })
  .transform((val) => (val === "" ? null : val))
  .optional()
  .nullable();

const GOAL_PRIORITIES = ["CRITICAL", "HIGH", "MEDIUM", "LOW"] as const;

const CreateGoalSchema = z.object({
  title: z.string().trim().min(1, "Goal title is required").max(150),
  target_amount: z.number().finite().positive("Target amount must be greater than 0").max(10_000_000_000),
  current_amount: z.number().finite().min(0, "Saved amount cannot be negative").max(10_000_000_000).default(0),
  target_date: TargetDateSchema,
  category: z.string().trim().min(1).max(80).default("General"),
  icon: z.string().trim().min(1).max(50).default("Target"),
  assigned_members: z.array(z.string().trim().min(1).max(80)).max(30).optional().nullable(),
  priority: z.enum(GOAL_PRIORITIES).default("MEDIUM"),
  monthly_sip: z.number().finite().min(0).max(1_000_000_000).default(0),
  linked_account_ids: z.array(z.string().uuid()).max(20).optional(),
  status: z.enum(GOAL_STATUSES).default("active"),
  notes: z.string().max(1000).optional().nullable(),
});

const DepositAdjustmentSchema = z.object({
  type: z.enum(["add", "withdraw"]),
  amount: z.number().finite().positive("Contribution amount must be greater than 0").max(10_000_000_000),
  note: z.string().max(300).optional().nullable(),
});

const UpdateGoalSchema = z
  .object({
    id: z.string().uuid("Invalid goal UUID"),
    title: z.string().trim().min(1).max(150).optional(),
    target_amount: z.number().finite().positive().max(10_000_000_000).optional(),
    current_amount: z.number().finite().min(0).max(10_000_000_000).optional(),
    target_date: TargetDateSchema,
    category: z.string().trim().min(1).max(80).optional(),
    icon: z.string().trim().min(1).max(50).optional(),
    assigned_members: z.array(z.string().trim().min(1).max(80)).max(30).optional().nullable(),
    priority: z.enum(GOAL_PRIORITIES).optional(),
    monthly_sip: z.number().finite().min(0).max(1_000_000_000).optional(),
    linked_account_ids: z.array(z.string().uuid()).max(20).optional(),
    status: z.enum(GOAL_STATUSES).optional(),
    notes: z.string().max(1000).optional().nullable(),
    deposit: DepositAdjustmentSchema.optional(),
  })
  .refine(
    (data) =>
      data.title !== undefined ||
      data.target_amount !== undefined ||
      data.current_amount !== undefined ||
      data.target_date !== undefined ||
      data.category !== undefined ||
      data.icon !== undefined ||
      data.assigned_members !== undefined ||
      data.priority !== undefined ||
      data.monthly_sip !== undefined ||
      data.linked_account_ids !== undefined ||
      data.status !== undefined ||
      data.notes !== undefined ||
      data.deposit !== undefined,
    { message: "At least one field or deposit adjustment must be provided." }
  );

function resolveGoalStatus(
  currentAmount: number,
  targetAmount: number,
  requestedStatus: "active" | "completed" | "paused"
): "active" | "completed" | "paused" {
  if (targetAmount > 0 && currentAmount >= targetAmount) {
    return "completed";
  }
  return requestedStatus === "completed" ? "active" : requestedStatus;
}

function normalizeGoalRow(row: Record<string, unknown>) {
  const targetAmount = Number(row.target_amount) || 0;
  const currentAmount = Number(row.current_amount) || 0;
  const rawStatus =
    row.status === "completed" || row.status === "paused" || row.status === "active"
      ? row.status
      : "active";

  const rawPriority = String(row.priority || "MEDIUM").toUpperCase();
  const priority = GOAL_PRIORITIES.includes(rawPriority as (typeof GOAL_PRIORITIES)[number])
    ? (rawPriority as (typeof GOAL_PRIORITIES)[number])
    : "MEDIUM";

  return {
    id: String(row.id),
    user_id: String(row.user_id),
    title: String(row.title),
    target_amount: targetAmount,
    current_amount: currentAmount,
    target_date: typeof row.target_date === "string" ? row.target_date : null,
    category: String(row.category || "General"),
    icon: String(row.icon || "Target"),
    assigned_members: Array.isArray(row.assigned_members)
      ? row.assigned_members.map((m) => String(m))
      : null,
    priority,
    monthly_sip: Number(row.monthly_sip) || 0,
    linked_account_ids: Array.isArray(row.linked_account_ids)
      ? row.linked_account_ids.map((id) => String(id))
      : [],
    status: resolveGoalStatus(currentAmount, targetAmount, rawStatus),
    notes: typeof row.notes === "string" ? row.notes : null,
    created_at: typeof row.created_at === "string" ? row.created_at : undefined,
  };
}

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 120, windowSeconds: 60 },
  handler: async ({ userId, query, req }) => {
    const rawSearch = query.get("search");
    const cleanedSearch = rawSearch ? rawSearch.replace(/[,()%"']/g, " ").trim() : null;
    const search = cleanedSearch ? cleanedSearch.replace(/[\\%_]/g, "\\$&") : null;
    const statusParam = query.get("status")?.trim() || null;

    if (statusParam && !GOAL_STATUSES.includes(statusParam as (typeof GOAL_STATUSES)[number])) {
      return apiError("Invalid status filter. Expected active, completed, or paused.", "VALIDATION_ERROR", 400, undefined, req);
    }

    const limitParam = query.get("limit");
    const limit = limitParam ? parseIntParam(limitParam, 50, 1, 200) : null;

    let dbQuery = supabaseAdmin
      .from("family_goals")
      .select("*")
      .eq("user_id", userId!)
      .order("created_at", { ascending: false });

    if (search) {
      dbQuery = dbQuery.ilike("title", `%${search}%`);
    }
    if (statusParam) {
      dbQuery = dbQuery.eq("status", statusParam);
    }
    if (limit) {
      dbQuery = dbQuery.limit(limit);
    }

    const { data, error } = await dbQuery;
    if (error) {
      logger.error("Failed to fetch family goals", "GoalsAPI", { userId, error: error.message });
      return apiError("Failed to load financial goals.", "DATABASE_ERROR", 500, undefined, req);
    }

    return apiSuccess((data || []).map((row) => normalizeGoalRow(row as Record<string, unknown>)), undefined, 200, req);
  },
});

export const POST = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60, failClosed: true },
  idempotent: true,
  schema: CreateGoalSchema,
  handler: async ({ userId, body, req }) => {
    const computedStatus = resolveGoalStatus(body.current_amount, body.target_amount, body.status);
    const assignedMembers =
      body.assigned_members && body.assigned_members.length > 0
        ? Array.from(new Set(body.assigned_members.map((m) => m.trim()).filter(Boolean)))
        : null;

    const linkedIds = Array.from(new Set(body.linked_account_ids || []));
    if (linkedIds.length > 0) {
      const { data: ownedAccs } = await supabaseAdmin
        .from("accounts")
        .select("id")
        .eq("user_id", userId!)
        .in("id", linkedIds);
      if ((ownedAccs || []).length !== linkedIds.length) {
        return apiError("One or more linked accounts were not found.", "NOT_FOUND", 404, undefined, req);
      }
      const { data: existingGoals } = await supabaseAdmin
        .from("family_goals")
        .select("id, title, linked_account_ids")
        .eq("user_id", userId!)
        .neq("status", "completed");
      for (const eg of existingGoals || []) {
        const overlap = (Array.isArray(eg.linked_account_ids) ? eg.linked_account_ids : []).filter((aid) =>
          linkedIds.includes(String(aid))
        );
        if (overlap.length > 0) {
          return apiError(
            `Account is already earmarked for active goal "${eg.title}". Unlink it first to avoid double-counting savings.`,
            "VALIDATION_ERROR",
            422,
            undefined,
            req
          );
        }
      }
    }

    const { data, error } = await supabaseAdmin
      .from("family_goals")
      .insert([
        {
          user_id: userId!,
          title: body.title,
          category: body.category,
          icon: body.icon,
          target_amount: roundMoney(body.target_amount),
          current_amount: roundMoney(body.current_amount),
          target_date: body.target_date ?? null,
          priority: body.priority,
          monthly_sip: roundMoney(body.monthly_sip),
          linked_account_ids: linkedIds,
          status: computedStatus,
          notes: body.notes?.trim() || null,
          assigned_members: assignedMembers,
        },
      ])
      .select("*")
      .single();

    if (error) {
      logger.error("Failed to create goal", "GoalsAPI", { userId, error: error.message });
      return apiError("Failed to save goal.", "DATABASE_ERROR", 500, undefined, req);
    }

    await invalidateUserCaches(userId!, ["GOALS", "ANALYTICS"]);

    return apiSuccess(normalizeGoalRow(data as Record<string, unknown>), undefined, 201, req);
  },
});

export const PATCH = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60, failClosed: true },
  idempotent: true,
  schema: UpdateGoalSchema,
  handler: async ({ userId, body, req }) => {
    const { data: existingRow, error: fetchError } = await supabaseAdmin
      .from("family_goals")
      .select("*")
      .eq("id", body.id)
      .eq("user_id", userId!)
      .maybeSingle();

    if (fetchError) {
      logger.error("Failed to fetch existing goal for update", "GoalsAPI", {
        userId,
        goalId: body.id,
        error: fetchError.message,
      });
      return apiError("Failed to update goal.", "DATABASE_ERROR", 500, undefined, req);
    }

    if (!existingRow) {
      return apiNotFound("Financial goal not found or unauthorized.", req);
    }

    const existing = normalizeGoalRow(existingRow as Record<string, unknown>);
    const patch: Record<string, unknown> = {};

    if (body.deposit) {
      const { type, amount, note } = body.deposit;
      if (type === "withdraw" && amount > existing.current_amount) {
        return apiError(
          `Cannot withdraw ${formatINRWhole(amount)} when saved balance is ${formatINRWhole(existing.current_amount)}.`,
          "VALIDATION_ERROR",
          422,
          undefined,
          req
        );
      }

      const newAmount =
        type === "add"
          ? addMoney(existing.current_amount, amount)
          : Math.max(0, subMoney(existing.current_amount, amount));
      const newStatus = resolveGoalStatus(newAmount, existing.target_amount, existing.status);

      patch.current_amount = newAmount;
      patch.status = newStatus;

      const trimmedNote = note?.trim();
      if (trimmedNote) {
        const stamp = formatDisplayDate(getLocalDateString(new Date(), "Asia/Kolkata"), {
          includeYear: false,
        });
        const signPrefix = type === "add" ? "+" : "-";
        const logEntry = `[${stamp} ${signPrefix}${formatINRWhole(amount)}: ${trimmedNote}]`;
        patch.notes = existing.notes ? `${logEntry} • ${existing.notes}` : logEntry;
      }
    } else {
      if (body.title !== undefined) patch.title = body.title;
      if (body.category !== undefined) patch.category = body.category;
      if (body.icon !== undefined) patch.icon = body.icon;
      if (body.target_date !== undefined) patch.target_date = body.target_date;
      if (body.priority !== undefined) patch.priority = body.priority;
      if (body.monthly_sip !== undefined) patch.monthly_sip = roundMoney(body.monthly_sip);
      if (body.linked_account_ids !== undefined) {
        const linkedIds = Array.from(new Set(body.linked_account_ids));
        if (linkedIds.length > 0) {
          const { data: ownedAccs } = await supabaseAdmin
            .from("accounts")
            .select("id")
            .eq("user_id", userId!)
            .in("id", linkedIds);
          if ((ownedAccs || []).length !== linkedIds.length) {
            return apiError("One or more linked accounts were not found.", "NOT_FOUND", 404, undefined, req);
          }
          const { data: otherGoals } = await supabaseAdmin
            .from("family_goals")
            .select("id, title, linked_account_ids")
            .eq("user_id", userId!)
            .neq("id", body.id)
            .neq("status", "completed");
          for (const og of otherGoals || []) {
            const overlap = (Array.isArray(og.linked_account_ids) ? og.linked_account_ids : []).filter((aid) =>
              linkedIds.includes(String(aid))
            );
            if (overlap.length > 0) {
              return apiError(
                `Account is already earmarked for active goal "${og.title}". Unlink it first to avoid double-counting savings.`,
                "VALIDATION_ERROR",
                422,
                undefined,
                req
              );
            }
          }
        }
        patch.linked_account_ids = linkedIds;
      }
      if (body.notes !== undefined) patch.notes = body.notes?.trim() || null;
      if (body.assigned_members !== undefined) {
        patch.assigned_members =
          body.assigned_members && body.assigned_members.length > 0
            ? Array.from(new Set(body.assigned_members.map((m) => m.trim()).filter(Boolean)))
            : null;
      }

      const nextTarget = body.target_amount !== undefined ? roundMoney(body.target_amount) : existing.target_amount;
      const nextCurrent = body.current_amount !== undefined ? roundMoney(body.current_amount) : existing.current_amount;
      if (body.target_amount !== undefined) patch.target_amount = nextTarget;
      if (body.current_amount !== undefined) patch.current_amount = nextCurrent;

      const requestedStatus = body.status ?? existing.status;
      patch.status = resolveGoalStatus(nextCurrent, nextTarget, requestedStatus);
    }

    const { data, error } = await supabaseAdmin
      .from("family_goals")
      .update(patch)
      .eq("id", body.id)
      .eq("user_id", userId!)
      .select("*")
      .maybeSingle();

    if (error) {
      logger.error("Failed to update goal", "GoalsAPI", { userId, goalId: body.id, error: error.message });
      return apiError("Failed to update goal.", "DATABASE_ERROR", 500, undefined, req);
    }

    if (!data) {
      return apiNotFound("Financial goal not found or unauthorized.", req);
    }

    await invalidateUserCaches(userId!, ["GOALS", "ANALYTICS"]);

    return apiSuccess(normalizeGoalRow(data as Record<string, unknown>), undefined, 200, req);
  },
});

export const DELETE = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60, failClosed: true },
  handler: async ({ userId, query, req }) => {
    const id = query.get("id")?.trim();
    if (!isValidUuid(id)) {
      return apiError("Missing or invalid goal id UUID.", "VALIDATION_ERROR", 400, undefined, req);
    }

    const { data, error } = await supabaseAdmin
      .from("family_goals")
      .delete()
      .eq("id", id)
      .eq("user_id", userId!)
      .select("id")
      .maybeSingle();

    if (error) {
      logger.error("Failed to delete goal", "GoalsAPI", { userId, goalId: id, error: error.message });
      return apiError("Failed to delete goal.", "DATABASE_ERROR", 500, undefined, req);
    }

    if (!data) {
      return apiNotFound("Financial goal not found or unauthorized.", req);
    }

    await invalidateUserCaches(userId!, ["GOALS", "ANALYTICS"]);

    return apiSuccess({ deleted: true, id }, undefined, 200, req);
  },
});
