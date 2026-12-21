import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiError, apiSuccess } from "@/utils/apiResponse";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { isMissingRelationError } from "@/utils/supabaseErrors";

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60, keyPrefix: "tx_revisions_get" },
  handler: async ({ userId, query, req }) => {
    const tableFilter = (query.get("table") || "").trim();
    const recordId = (query.get("record_id") || "").trim();

    let dbQ = supabaseAdmin
      .from("transaction_revisions")
      .select("*")
      .eq("user_id", userId!)
      .order("created_at", { ascending: false })
      .limit(100);

    if (tableFilter) dbQ = dbQ.eq("table_name", tableFilter);
    if (recordId) dbQ = dbQ.eq("record_id", recordId);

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
