import { createApiRoute } from "@/lib/backend/routeHandler";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { apiSuccess, apiError } from "@/utils/apiResponse";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { fetchUserFamilyMembers } from "@/lib/backend/classificationContext";
import { buildFamilyMemberTag, matchFamilyMemberForTransfer } from "@/utils/familyMatcher";
import { logger } from "@/utils/logger";
import { normalizeCategoryName } from "@/utils/categoryTaxonomy";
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
    const { match_field, match_pattern, assigned_category: rawAssignedCategory, assigned_type } = body;
    const cleanPattern = match_pattern.trim();
    const assigned_category =
      assigned_type === "EXPENSE" || assigned_type === "INVESTMENT"
        ? normalizeCategoryName(rawAssignedCategory)
        : rawAssignedCategory.trim();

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

    // Capture only transactions that are not yet user_overridden before flipping user_overridden=true
    let matchedRows: Array<{
      id: string;
      direction?: string;
      original_narration?: string | null;
      counterparty_name?: string | null;
      counterparty_identifier?: string | null;
    }> = [];
    try {
      const lookupQuery = supabaseAdmin
        .from("canonical_transactions")
        .select("id, direction, original_narration, counterparty_name, counterparty_identifier")
        .eq("user_id", userId!)
        .eq("user_overridden", false);

      const lookupRes =
        match_field === "NARATION_CONTAINS"
          ? await lookupQuery.ilike("original_narration", `%${literalPattern}%`)
          : match_field === "COUNTERPARTY"
            ? await lookupQuery.ilike("counterparty_name", `%${literalPattern}%`)
            : await lookupQuery.ilike("counterparty_identifier", literalPattern);

      if (lookupRes?.error) {
        logger.warn("Failed to pre-lookup unoverridden transactions for rule propagation", "ClassificationRulesAPI", {
          userId,
          error: lookupRes.error.message,
        });
      } else if (Array.isArray(lookupRes?.data)) {
        matchedRows = lookupRes.data;
      }
    } catch (lookupErr) {
      logger.warn("Pre-lookup for classification rule propagation threw unexpectedly", "ClassificationRulesAPI", {
        userId,
        error: lookupErr instanceof Error ? lookupErr.message : String(lookupErr),
      });
    }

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

    // Propagate updated category/tags strictly to previously unoverridden linked ledger rows
    try {
      if (matchedRows.length > 0) {
        const debitRows = matchedRows.filter((r) => String(r.direction || "").toUpperCase() === "DEBIT");
        const debitIds = debitRows.map((r) => r.id);
        const creditIds = matchedRows
          .filter((r) => String(r.direction || "").toUpperCase() === "CREDIT")
          .map((r) => r.id);

        if (debitIds.length > 0 && assigned_type !== "TRANSFER") {
          if (assigned_category === "Family & Child Care") {
            const familyMembers = await fetchUserFamilyMembers(userId!).catch(() => []);
            const rowById = new Map(debitRows.map((r) => [r.id, r]));
            const { data: existingExps, error: fetchExpErr } = await supabaseAdmin
              .from("expenses")
              .select("id, canonical_transaction_id, tags")
              .eq("user_id", userId!)
              .in("canonical_transaction_id", debitIds);

            if (fetchExpErr) {
              logger.warn("Failed fetching linked expenses for family rule propagation", "ClassificationRulesAPI", {
                userId,
                error: fetchExpErr.message,
              });
            } else if (Array.isArray(existingExps) && existingExps.length > 0) {
              for (const exp of existingExps as Array<{ id: string; canonical_transaction_id?: string | null; tags?: string[] | null }>) {
                const canon = exp.canonical_transaction_id ? rowById.get(exp.canonical_transaction_id) : undefined;
                const famMatch = canon
                  ? matchFamilyMemberForTransfer({
                      members: familyMembers,
                      narration: canon.original_narration,
                      vpa: canon.counterparty_identifier,
                      counterpartyName: canon.counterparty_name,
                    })
                  : null;
                const nextTags = Array.from(
                  new Set([
                    ...(Array.isArray(exp.tags) ? exp.tags.filter((t) => !t.startsWith("family_member:")) : ["statement_import", "verified"]),
                    "family",
                    "family_support",
                    ...(famMatch ? [buildFamilyMemberTag(famMatch.member.id)] : []),
                  ])
                );
                const updatePayload: Record<string, unknown> = {
                  category: assigned_category,
                  tags: nextTags,
                };
                if (famMatch) {
                  updatePayload.title = `Money sent to ${famMatch.member.name}`;
                }
                const { error: expUpdErr } = await supabaseAdmin
                  .from("expenses")
                  .update(updatePayload)
                  .eq("id", exp.id)
                  .eq("user_id", userId!);
                if (expUpdErr) {
                  logger.warn("Failed updating linked expense during rule propagation", "ClassificationRulesAPI", {
                    userId,
                    expenseId: exp.id,
                    error: expUpdErr.message,
                  });
                }
              }
            } else {
              const { error: bulkExpErr } = await supabaseAdmin
                .from("expenses")
                .update({
                  category: assigned_category,
                  tags: ["statement_import", "verified", "family", "family_support"],
                })
                .eq("user_id", userId!)
                .in("canonical_transaction_id", debitIds);
              if (bulkExpErr) {
                logger.warn("Failed bulk updating linked expenses during family rule propagation", "ClassificationRulesAPI", {
                  userId,
                  error: bulkExpErr.message,
                });
              }
            }
          } else {
            // If user explicitly overrides a transaction away from Family & Child Care, strip family tags
            const { data: existingExps, error: fetchExpErr } = await supabaseAdmin
              .from("expenses")
              .select("id, tags")
              .eq("user_id", userId!)
              .in("canonical_transaction_id", debitIds);

            if (fetchExpErr) {
              logger.warn("Failed fetching linked expenses for rule propagation", "ClassificationRulesAPI", {
                userId,
                error: fetchExpErr.message,
              });
            } else if (Array.isArray(existingExps) && existingExps.length > 0) {
              for (const exp of existingExps as Array<{ id: string; tags?: string[] | null }>) {
                const cleanedTags = Array.isArray(exp.tags)
                  ? exp.tags.filter((t) => t !== "family" && t !== "family_support" && !t.startsWith("family_member:"))
                  : [];
                const { error: expUpdErr } = await supabaseAdmin
                  .from("expenses")
                  .update({
                    category: assigned_category,
                    tags: cleanedTags,
                  })
                  .eq("id", exp.id)
                  .eq("user_id", userId!);
                if (expUpdErr) {
                  logger.warn("Failed updating linked expense during rule propagation", "ClassificationRulesAPI", {
                    userId,
                    expenseId: exp.id,
                    error: expUpdErr.message,
                  });
                }
              }
            } else {
              const { error: bulkExpErr } = await supabaseAdmin
                .from("expenses")
                .update({ category: assigned_category })
                .eq("user_id", userId!)
                .in("canonical_transaction_id", debitIds);
              if (bulkExpErr) {
                logger.warn("Failed bulk updating linked expenses during rule propagation", "ClassificationRulesAPI", {
                  userId,
                  error: bulkExpErr.message,
                });
              }
            }
          }
        }

        if (creditIds.length > 0 && assigned_type !== "TRANSFER") {
          const { error: incUpdErr } = await supabaseAdmin
            .from("income")
            .update({ category: assigned_category })
            .eq("user_id", userId!)
            .in("canonical_transaction_id", creditIds);
          if (incUpdErr) {
            logger.warn("Failed updating linked income during rule propagation", "ClassificationRulesAPI", {
              userId,
              error: incUpdErr.message,
            });
          }
        }
      }
    } catch (propErr) {
      logger.warn("Non-blocking ledger propagation failed after rule creation", "ClassificationRulesAPI", {
        userId,
        error: propErr instanceof Error ? propErr.message : String(propErr),
      });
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
