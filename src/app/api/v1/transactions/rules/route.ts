import { createApiRoute } from "@/lib/backend/routeHandler";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { apiSuccess, apiError } from "@/utils/apiResponse";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { logger } from "@/utils/logger";
import { z } from "zod";

const CreateClassificationRuleSchema = z.object({
  match_field: z.enum(["NARATION_CONTAINS", "COUNTERPARTY", "UPI_VPA", "REGEX"]),
  match_pattern: z.string().min(2).max(100),
  assigned_category: z.string().min(2).max(50),
  assigned_type: z.enum(["EXPENSE", "INCOME", "TRANSFER", "INVESTMENT", "REFUND"]),
});

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60 },
  handler: async ({ userId, req }) => {
    const { data: rules, error } = await supabaseAdmin
      .from("user_classification_rules")
      .select("*")
      .eq("user_id", userId!)
      .order("created_at", { ascending: false });

    if (error) {
      logger.error("Failed to fetch classification rules", "ClassificationRulesAPI", { error: error.message });
      return apiError("Failed to load classification rules.", "DATABASE_ERROR", 500, undefined, req);
    }

    return apiSuccess(rules || [], undefined, 200, req);
  },
});

export const POST = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true },
  schema: CreateClassificationRuleSchema,
  handler: async ({ userId, body, req }) => {
    const { match_field, match_pattern, assigned_category, assigned_type } = body;
    const cleanPattern = match_pattern.trim();

    if (match_field === "REGEX") {
      return apiError(
        "Regex classification rules are disabled until they can be evaluated with a bounded-time engine.",
        "BAD_REQUEST",
        422,
        undefined,
        req
      );
    }

    const { data: newRule, error: insertErr } = await supabaseAdmin
      .from("user_classification_rules")
      .upsert(
        {
          user_id: userId!,
          match_field,
          match_pattern: cleanPattern,
          assigned_category,
          assigned_type,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "user_id,match_field,match_pattern" }
      )
      .select()
      .single();

    if (insertErr) {
      logger.error("Failed to save classification rule", "ClassificationRulesAPI", insertErr);
      return apiError(
        process.env.NODE_ENV === "production" ? "Failed to save classification rule." : insertErr.message,
        "DATABASE_ERROR",
        500,
        undefined,
        req
      );
    }

    const literalPattern = cleanPattern.replace(/[\\%_]/g, "\\$&");
    const updateQuery = supabaseAdmin
      .from("canonical_transactions")
      .update({
        category: assigned_category,
        transaction_type: assigned_type,
        classification_confidence: 0.9900,
        classification_reason: `User rule override: ${cleanPattern}`,
        user_overridden: true,
      })
      .eq("user_id", userId!)
      .eq("user_overridden", false);

    const { error: applyErr } =
      match_field === "NARATION_CONTAINS"
        ? await updateQuery.ilike("original_narration", `%${literalPattern}%`)
        : match_field === "COUNTERPARTY"
          ? await updateQuery.ilike("counterparty_name", `%${literalPattern}%`)
          : await updateQuery.ilike("counterparty_identifier", literalPattern);

    if (applyErr) {
      logger.error("Failed to apply classification rule", "ClassificationRulesAPI", {
        error: applyErr.message,
        userId,
        matchField: match_field,
      });
      return apiError(
        "The rule was saved, but could not be applied to existing transactions.",
        "DATABASE_ERROR",
        500,
        undefined,
        req
      );
    }

    await invalidateUserCaches(userId!, ["EXPENSES", "INCOME", "LEDGER", "BUDGETS", "ANALYTICS"]);

    return apiSuccess(newRule, undefined, 201, req);
  },
});

export const DELETE = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true },
  handler: async ({ userId, query, req }) => {
    const ruleId = query.get("id")?.trim();
    if (!ruleId || !/^[a-zA-Z0-9_-]{1,128}$/.test(ruleId)) {
      return apiError("Missing or invalid rule 'id' parameter in query", "BAD_REQUEST", 400, undefined, req);
    }

    const { error: delErr } = await supabaseAdmin
      .from("user_classification_rules")
      .delete()
      .eq("id", ruleId)
      .eq("user_id", userId!);

    if (delErr) {
      logger.error("Failed to delete classification rule", "ClassificationRulesAPI", delErr);
      return apiError(
        process.env.NODE_ENV === "production" ? "Failed to delete classification rule." : delErr.message,
        "DATABASE_ERROR",
        500,
        undefined,
        req
      );
    }

    await invalidateUserCaches(userId!, ["EXPENSES", "INCOME", "LEDGER", "BUDGETS", "ANALYTICS"]);

    return apiSuccess({ deleted: true, id: ruleId }, undefined, 200, req);
  },
});
