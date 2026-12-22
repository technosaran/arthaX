import { z } from "zod";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiError, apiNotFound, apiSuccess } from "@/utils/apiResponse";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { isValidUuid } from "@/lib/backend/queryParams";
import { roundMoney, sumMoney } from "@/utils/money";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { isMissingRelationError } from "@/utils/supabaseErrors";

const CreateVehicleSchema = z.object({
  name: z.string().trim().min(1).max(160),
  vehicle_type: z.enum(["CAR", "TWO_WHEELER", "EV", "OTHER"]).default("CAR"),
  registration_masked: z.string().trim().max(32).nullable().optional(),
  purchase_cost: z.number().finite().nonnegative(),
  current_estimated_value: z.number().finite().nonnegative(),
  annual_depreciation_pct: z.number().finite().min(0).max(100).default(15),
  purchase_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  linked_loan_id: z.string().uuid().nullable().optional(),
  linked_insurance_id: z.string().uuid().nullable().optional(),
  notes: z.string().max(500).nullable().optional(),
});

const UpdateVehicleSchema = CreateVehicleSchema.partial().extend({
  id: z.string().uuid(),
});

function computeModelDepreciatedValue(v: Record<string, unknown>) {
  const purchaseCost = Number(v.purchase_cost) || 0;
  const currentEst = Number(v.current_estimated_value) || 0;
  const depRate = (Number(v.annual_depreciation_pct) || 15) / 100;
  let yearsOwned = 0;
  if (typeof v.purchase_date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v.purchase_date)) {
    const startMs = Date.parse(v.purchase_date);
    if (Number.isFinite(startMs) && Date.now() > startMs) {
      yearsOwned = (Date.now() - startMs) / (365.25 * 86_400_000);
    }
  }
  const modeledValue =
    yearsOwned > 0 ? roundMoney(purchaseCost * Math.pow(Math.max(0, 1 - depRate), yearsOwned)) : roundMoney(purchaseCost);
  return {
    ...v,
    years_owned: Math.round(yearsOwned * 10) / 10,
    modeled_depreciated_value: modeledValue,
    effective_valuation: currentEst > 0 ? roundMoney(currentEst) : modeledValue,
  };
}

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60, keyPrefix: "vehicles_get" },
  handler: async ({ userId, req }) => {
    const { data, error } = await supabaseAdmin
      .from("vehicles")
      .select("*")
      .eq("user_id", userId!)
      .order("created_at", { ascending: false });

    if (error) {
      if (isMissingRelationError(error)) {
        return apiError(
          "Vehicles schema migration has not been installed on this database yet.",
          "SCHEMA_MIGRATION_PENDING",
          503,
          undefined,
          req
        );
      }
      return apiError("Failed to fetch vehicles.", "DATABASE_ERROR", 500, undefined, req);
    }

    const vehicles = (data || []).map((v) => computeModelDepreciatedValue(v as Record<string, unknown>));
    return apiSuccess(
      {
        vehicles,
        summary: {
          totalValuation: sumMoney(vehicles.map((v) => roundMoney(v.effective_valuation || 0))),
          totalPurchaseCost: sumMoney(
            vehicles.map((v) => roundMoney(Number((v as Record<string, unknown>).purchase_cost) || 0))
          ),
          count: vehicles.length,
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
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true, keyPrefix: "vehicles_post" },
  idempotent: true,
  schema: CreateVehicleSchema,
  handler: async ({ userId, body, req }) => {
    if (body.linked_loan_id) {
      const { data: loan } = await supabaseAdmin
        .from("loans")
        .select("id")
        .eq("id", body.linked_loan_id)
        .eq("user_id", userId!)
        .maybeSingle();
      if (!loan) return apiError("Linked loan not found.", "NOT_FOUND", 404, undefined, req);
    }
    if (body.linked_insurance_id) {
      const { data: ins } = await supabaseAdmin
        .from("insurance_policies")
        .select("id")
        .eq("id", body.linked_insurance_id)
        .eq("user_id", userId!)
        .maybeSingle();
      if (!ins) return apiError("Linked insurance policy not found.", "NOT_FOUND", 404, undefined, req);
    }

    const { data, error } = await supabaseAdmin
      .from("vehicles")
      .insert({ ...body, user_id: userId! })
      .select("*")
      .single();
    if (error) return apiError("Failed to create vehicle record.", "DATABASE_ERROR", 500, undefined, req);

    await invalidateUserCaches(userId!, ["ANALYTICS", "PORTFOLIO"]);
    return apiSuccess({ item: computeModelDepreciatedValue(data as Record<string, unknown>) }, undefined, 201, req);
  },
});

export const PATCH = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true, keyPrefix: "vehicles_patch" },
  schema: UpdateVehicleSchema,
  handler: async ({ userId, body, req }) => {
    const { id, ...updates } = body;
    if (updates.linked_loan_id) {
      const { data: loan } = await supabaseAdmin
        .from("loans")
        .select("id")
        .eq("id", updates.linked_loan_id)
        .eq("user_id", userId!)
        .maybeSingle();
      if (!loan) return apiError("Linked loan not found.", "NOT_FOUND", 404, undefined, req);
    }
    if (updates.linked_insurance_id) {
      const { data: ins } = await supabaseAdmin
        .from("insurance_policies")
        .select("id")
        .eq("id", updates.linked_insurance_id)
        .eq("user_id", userId!)
        .maybeSingle();
      if (!ins) return apiError("Linked insurance policy not found.", "NOT_FOUND", 404, undefined, req);
    }

    const { data, error } = await supabaseAdmin
      .from("vehicles")
      .update({ ...updates, updated_at: new Date().toISOString() })
      .eq("id", id)
      .eq("user_id", userId!)
      .select("*")
      .maybeSingle();

    if (error) return apiError("Failed to update vehicle.", "DATABASE_ERROR", 500, undefined, req);
    if (!data) return apiNotFound("Vehicle not found.", req);

    await invalidateUserCaches(userId!, ["ANALYTICS", "PORTFOLIO"]);
    return apiSuccess({ item: computeModelDepreciatedValue(data as Record<string, unknown>) }, undefined, 200, req);
  },
});

export const DELETE = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true, keyPrefix: "vehicles_delete" },
  handler: async ({ userId, req }) => {
    const { searchParams } = new URL(req.url);
    const id = searchParams.get("id");
    if (!id || !isValidUuid(id)) {
      return apiError("Valid UUID id is required.", "VALIDATION_ERROR", 400, undefined, req);
    }

    const { error } = await supabaseAdmin.from("vehicles").delete().eq("id", id).eq("user_id", userId!);
    if (error) return apiError("Failed to delete vehicle.", "DATABASE_ERROR", 500, undefined, req);

    await invalidateUserCaches(userId!, ["ANALYTICS", "PORTFOLIO"]);
    return apiSuccess({ deleted: true, id }, undefined, 200, req);
  },
});
