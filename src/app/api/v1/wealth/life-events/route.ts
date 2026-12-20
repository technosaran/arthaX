import { z } from "zod";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiError, apiSuccess } from "@/utils/apiResponse";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { isValidUuid } from "@/lib/backend/queryParams";
import { addMoney, roundMoney, subMoney, sumMoney } from "@/utils/money";
import { isMissingRelationError } from "@/utils/supabaseErrors";

const LifeEventCreateSchema = z.object({
  event_type: z
    .enum([
      "EDUCATION",
      "MARRIAGE",
      "HOME_PURCHASE",
      "VEHICLE_PURCHASE",
      "FAMILY_EXPENSE",
      "EMERGENCY_RESERVE",
      "RETIREMENT",
      "MILESTONE",
      "OTHER",
    ])
    .default("MILESTONE"),
  title: z.string().trim().min(1).max(160),
  target_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "target_date must be YYYY-MM-DD"),
  estimated_cost: z.number().finite().nonnegative(),
  down_payment: z.number().finite().nonnegative().default(0),
  funding_source: z.string().trim().max(80).default("SAVINGS_AND_LOAN"),
  linked_goal_id: z.string().uuid().nullable().optional(),
  linked_loan_account_id: z.string().uuid().nullable().optional(),
  priority: z.enum(["HIGH", "MEDIUM", "LOW"]).default("MEDIUM"),
  status: z.enum(["PLANNED", "IN_PROGRESS", "FUNDED", "COMPLETED"]).default("PLANNED"),
  notes: z.string().max(1000).nullable().optional(),
});

const LifeEventPatchSchema = z.object({
  id: z.string().uuid(),
  status: z.enum(["PLANNED", "IN_PROGRESS", "FUNDED", "COMPLETED"]).optional(),
  down_payment: z.number().finite().nonnegative().optional(),
  estimated_cost: z.number().finite().nonnegative().optional(),
  notes: z.string().max(1000).nullable().optional(),
});

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60, keyPrefix: "life_events_get" },
  handler: async ({ userId, req }) => {
    const [eventsRes, accountsRes] = await Promise.all([
      supabaseAdmin
        .from("financial_life_events")
        .select("*")
        .eq("user_id", userId!)
        .order("target_date", { ascending: true }),
      supabaseAdmin
        .from("accounts")
        .select("id, balance, type, classification")
        .eq("user_id", userId!),
    ]);

    if (eventsRes.error && !isMissingRelationError(eventsRes.error)) {
      return apiError("Failed to fetch financial life events.", "DATABASE_ERROR", 500, undefined, req);
    }

    const liquidCash = sumMoney(
      (accountsRes.data || [])
        .filter((a) => a.classification !== "liability" && !/credit|loan/i.test(String(a.type || "")))
        .map((a) => Math.max(0, roundMoney(Number(a.balance) || 0)))
    );

    const events = (eventsRes.data || []).map((ev) => {
      const cost = roundMoney(Number(ev.estimated_cost) || 0);
      const down = Math.min(cost, roundMoney(Number(ev.down_payment) || 0));
      const loanRequirement = subMoney(cost, down);
      return {
        ...ev,
        estimated_cost: cost,
        down_payment: down,
        loan_requirement: loanRequirement,
        covered_by_current_liquid: down > 0 ? liquidCash >= down : liquidCash >= cost,
      };
    });

    const activeEvents = events.filter((e) => e.status !== "COMPLETED");
    const totalEstimatedCost = sumMoney(activeEvents.map((e) => e.estimated_cost));
    const totalDownPaymentRequired = sumMoney(activeEvents.map((e) => e.down_payment));
    const projectedLoanAddition = sumMoney(activeEvents.map((e) => e.loan_requirement));
    const liquidShortfallForMilestones = Math.max(0, subMoney(addMoney(0, totalDownPaymentRequired || totalEstimatedCost), liquidCash));

    return apiSuccess(
      {
        events,
        summary: {
          activeCount: activeEvents.length,
          totalEstimatedCost,
          totalDownPaymentRequired,
          projectedLoanAddition,
          currentLiquidCash: liquidCash,
          liquidShortfallForMilestones,
        },
      },
      undefined,
      200,
      req
    );
  },
});

export const POST = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true, keyPrefix: "life_events_post" },
  idempotent: true,
  schema: LifeEventCreateSchema,
  handler: async ({ userId, body, req }) => {
    if (body.linked_loan_account_id) {
      const { data: acc } = await supabaseAdmin
        .from("accounts")
        .select("id")
        .eq("id", body.linked_loan_account_id)
        .eq("user_id", userId!)
        .maybeSingle();
      if (!acc) return apiError("Linked loan account not found.", "NOT_FOUND", 404, undefined, req);
    }
    if (body.linked_goal_id) {
      const { data: goal } = await supabaseAdmin
        .from("family_goals")
        .select("id")
        .eq("id", body.linked_goal_id)
        .eq("user_id", userId!)
        .maybeSingle();
      if (!goal) return apiError("Linked goal not found.", "NOT_FOUND", 404, undefined, req);
    }

    const { data, error } = await supabaseAdmin
      .from("financial_life_events")
      .insert({ ...body, user_id: userId! })
      .select("*")
      .single();
    if (error) {
      return apiError("Failed to create life event.", "DATABASE_ERROR", 500, undefined, req);
    }
    return apiSuccess({ event: data }, undefined, 201, req);
  },
});

export const PATCH = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true, keyPrefix: "life_events_patch" },
  schema: LifeEventPatchSchema,
  handler: async ({ userId, body, req }) => {
    const { id, ...patch } = body;
    const { data, error } = await supabaseAdmin
      .from("financial_life_events")
      .update({ ...patch, updated_at: new Date().toISOString() })
      .eq("id", id)
      .eq("user_id", userId!)
      .select("*")
      .maybeSingle();
    if (error) {
      return apiError("Failed to update life event.", "DATABASE_ERROR", 500, undefined, req);
    }
    if (!data) {
      return apiError("Life event not found.", "NOT_FOUND", 404, undefined, req);
    }
    return apiSuccess({ event: data }, undefined, 200, req);
  },
});

export const DELETE = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true, keyPrefix: "life_events_delete" },
  handler: async ({ userId, query, req }) => {
    const id = query.get("id");
    if (!id || !isValidUuid(id)) {
      return apiError("Valid UUID id is required.", "VALIDATION_ERROR", 400, undefined, req);
    }
    const { error } = await supabaseAdmin
      .from("financial_life_events")
      .delete()
      .eq("id", id)
      .eq("user_id", userId!);
    if (error) {
      return apiError("Failed to delete life event.", "DATABASE_ERROR", 500, undefined, req);
    }
    return apiSuccess({ deleted: true, id }, undefined, 200, req);
  },
});
