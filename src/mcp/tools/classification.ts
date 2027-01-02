/**
 * Auto-Classification Rules & Bulk Reclassification Tools for arthaX MCP Server
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "../../types/database.types";
import { normalizeCategoryName } from "../../utils/categoryTaxonomy";
import { buildNarrationIlikePattern } from "../../utils/expenseClassifierHelpers";
import { reclassifyUserTransactions } from "../../lib/backend/reclassifyTransactions";
import { safeInvalidateCaches } from "./helpers";

export interface ManageClassificationRulesParams {
  action: "list" | "create" | "delete" | "reclassify_all";
  ruleId?: string;
  matchField?: "NARATION_CONTAINS" | "COUNTERPARTY" | "UPI_VPA";
  matchPattern?: string;
  assignedCategory?: string;
  assignedType?: "EXPENSE" | "INCOME" | "TRANSFER" | "INVESTMENT" | "REFUND";
}

export async function handleManageClassificationRules(
  db: SupabaseClient<Database>,
  userId: string,
  params: ManageClassificationRulesParams
) {
  if (params.action === "list") {
    const { data, error } = await db
      .from("user_classification_rules")
      .select("*")
      .eq("user_id", userId)
      .order("created_at", { ascending: false });

    if (error) throw new Error(`Failed to list classification rules: ${error.message}`);
    return { rules: data || [], count: (data || []).length };
  }

  if (params.action === "reclassify_all") {
    const result = await reclassifyUserTransactions(db, userId);
    if (result.updated > 0) {
      await safeInvalidateCaches(userId, ["EXPENSES", "INCOME", "LEDGER", "ANALYTICS"]);
    }
    return { success: true, ...result };
  }

  if (params.action === "delete") {
    const ruleId = params.ruleId?.trim();
    if (!ruleId || !/^[a-zA-Z0-9_-]{1,128}$/.test(ruleId)) {
      throw new Error("Valid ruleId is required.");
    }
    const { error } = await db
      .from("user_classification_rules")
      .delete()
      .eq("id", ruleId)
      .eq("user_id", userId);
    if (error) throw new Error(`Failed to delete classification rule: ${error.message}`);
    await safeInvalidateCaches(userId, ["EXPENSES", "INCOME", "LEDGER", "BUDGETS", "ANALYTICS"]);
    return { success: true, deleted: true, id: ruleId };
  }

  // create
  if (!params.matchField || !params.matchPattern?.trim() || !params.assignedCategory?.trim() || !params.assignedType) {
    throw new Error("matchField, matchPattern, assignedCategory, and assignedType are required to create a rule.");
  }

  const cleanPattern = params.matchPattern.trim();
  const assignedCategory =
    params.assignedType === "EXPENSE" || params.assignedType === "INVESTMENT"
      ? normalizeCategoryName(params.assignedCategory)
      : params.assignedCategory.trim();

  const { data: newRule, error: insertErr } = await db
    .from("user_classification_rules")
    .upsert(
      {
        user_id: userId,
        match_field: params.matchField,
        match_pattern: cleanPattern,
        assigned_category: assignedCategory,
        assigned_type: params.assignedType,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "user_id,match_field,match_pattern" }
    )
    .select()
    .single();

  if (insertErr) throw new Error(`Failed to save classification rule: ${insertErr.message}`);

  const literalPattern = cleanPattern.replace(/[\\%_]/g, "\\$&");
  const narrationLikePattern = buildNarrationIlikePattern(cleanPattern);
  const vpaLikePattern = cleanPattern.includes("@") ? literalPattern : `${literalPattern}@%`;

  const updateQuery = db
    .from("canonical_transactions")
    .update({
      category: assignedCategory,
      merchant_category: assignedCategory,
      transaction_type: params.assignedType,
      is_transfer: params.assignedType === "TRANSFER",
      classification_confidence: 0.99,
      classification_reason: `User rule override: ${cleanPattern}`,
      user_overridden: true,
    })
    .eq("user_id", userId)
    .eq("user_overridden", false);

  const { error: applyErr } =
    params.matchField === "NARATION_CONTAINS"
      ? await updateQuery.ilike("original_narration", narrationLikePattern)
      : params.matchField === "COUNTERPARTY"
        ? await updateQuery.ilike("counterparty_name", `%${literalPattern}%`)
        : await updateQuery.ilike("counterparty_identifier", vpaLikePattern);

  if (applyErr) {
    throw new Error(`Rule saved, but failed applying to canonical transactions: ${applyErr.message}`);
  }

  await safeInvalidateCaches(userId, ["EXPENSES", "INCOME", "LEDGER", "BUDGETS", "ANALYTICS"]);

  return { success: true, rule: newRule };
}
