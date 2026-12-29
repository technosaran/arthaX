import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiError, apiSuccess } from "@/utils/apiResponse";
import { isValidUuid } from "@/lib/backend/queryParams";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { isMissingRelationError } from "@/utils/supabaseErrors";

const ALLOWED_ENTITY_TYPES = new Set([
  "expense",
  "income",
  "canonical_transaction",
  "transfer",
  "stock_transaction",
  "mutual_fund_transaction",
  "bond_transaction",
  "bullion_transaction",
]);

const TABLE_TO_ENTITY_TYPE: Record<string, string> = {
  expenses: "expense",
  income: "income",
  canonical_transactions: "canonical_transaction",
  transfers: "transfer",
  stock_transactions: "stock_transaction",
  mutual_fund_transactions: "mutual_fund_transaction",
  bond_transactions: "bond_transaction",
  bullion_transactions: "bullion_transaction",
};

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60, failClosed: true, keyPrefix: "tx_revisions_get" },
  handler: async ({ userId, query, req }) => {
    const rawEntityType = (query.get("entity_type") || query.get("table") || "").trim().toLowerCase();
    const rawEntityId = (query.get("entity_id") || query.get("record_id") || "").trim();

    const mappedEntityType = rawEntityType
      ? TABLE_TO_ENTITY_TYPE[rawEntityType] || rawEntityType
      : "";

    if (mappedEntityType && !ALLOWED_ENTITY_TYPES.has(mappedEntityType)) {
      return apiError("Invalid entity_type filter.", "VALIDATION_ERROR", 400, undefined, req);
    }
    if (rawEntityId && !isValidUuid(rawEntityId)) {
      return apiError("Invalid entity_id UUID.", "VALIDATION_ERROR", 400, undefined, req);
    }

    let dbQ = supabaseAdmin
      .from("transaction_revisions")
      .select("*")
      .eq("user_id", userId!)
      .order("created_at", { ascending: false })
      .limit(100);

    if (mappedEntityType) dbQ = dbQ.eq("entity_type", mappedEntityType);
    if (rawEntityId) dbQ = dbQ.eq("entity_id", rawEntityId);

    const { data, error } = await dbQ;
    if (error) {
      if (isMissingRelationError(error)) {
        return apiSuccess({ revisions: [] }, undefined, 200, req);
      }
      return apiError("Failed to fetch transaction revisions.", "DATABASE_ERROR", 500, undefined, req);
    }

    return apiSuccess({ revisions: data || [] }, undefined, 200, req);
  },
});
