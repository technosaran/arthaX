import { z } from "zod";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiError, apiSuccess } from "@/utils/apiResponse";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { isMissingColumnError } from "@/utils/supabaseErrors";

const PutAssumptionsSchema = z.object({
  tax_regime_assumptions: z
    .object({
      grossIncome: z.number().finite().nonnegative().optional(),
      deduction80c: z.number().finite().nonnegative().optional(),
      deduction80d: z.number().finite().nonnegative().optional(),
      hraExemption: z.number().finite().nonnegative().optional(),
      homeLoan24b: z.number().finite().nonnegative().optional(),
      nps1b: z.number().finite().nonnegative().optional(),
      nps2: z.number().finite().nonnegative().optional(),
    })
    .optional(),
  retirement_assumptions: z
    .object({
      currentAge: z.number().int().min(18).max(85).optional(),
      retirementAge: z.number().int().min(30).max(90).optional(),
      monthlyRetExpense: z.number().finite().nonnegative().optional(),
      inflationPct: z.number().finite().min(0).max(20).optional(),
      expectedReturnPct: z.number().finite().min(0).max(30).optional(),
    })
    .optional(),
});

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60, keyPrefix: "settings_assumptions_get" },
  handler: async ({ userId, req }) => {
    const { data, error } = await supabaseAdmin
      .from("user_settings")
      .select("tax_regime_assumptions, retirement_assumptions")
      .eq("id", userId!)
      .maybeSingle();

    if (error) {
      if (isMissingColumnError(error, ["tax_regime_assumptions", "retirement_assumptions"])) {
        return apiSuccess(
          { tax_regime_assumptions: {}, retirement_assumptions: {}, persisted: false },
          undefined,
          200,
          req
        );
      }
      return apiError("Failed to load financial assumptions.", "DATABASE_ERROR", 500, undefined, req);
    }

    return apiSuccess(
      {
        tax_regime_assumptions: data?.tax_regime_assumptions || {},
        retirement_assumptions: data?.retirement_assumptions || {},
        persisted: true,
      },
      undefined,
      200,
      req
    );
  },
});

export const PUT = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true, keyPrefix: "settings_assumptions_put" },
  schema: PutAssumptionsSchema,
  handler: async ({ userId, body, req }) => {
    const patch: Record<string, unknown> = {
      updated_at: new Date().toISOString(),
    };
    if (body.tax_regime_assumptions !== undefined) {
      patch.tax_regime_assumptions = body.tax_regime_assumptions;
    }
    if (body.retirement_assumptions !== undefined) {
      patch.retirement_assumptions = body.retirement_assumptions;
    }

    const { error } = await supabaseAdmin
      .from("user_settings")
      .upsert({ id: userId!, name: "User", ...patch }, { onConflict: "id" });

    if (error) {
      if (isMissingColumnError(error, ["tax_regime_assumptions", "retirement_assumptions"])) {
        return apiSuccess({ ...body, persisted: false }, undefined, 200, req);
      }
      return apiError("Failed to save financial assumptions.", "DATABASE_ERROR", 500, undefined, req);
    }

    return apiSuccess({ ...body, persisted: true }, undefined, 200, req);
  },
});
