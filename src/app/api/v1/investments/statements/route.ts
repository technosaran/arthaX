import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiError, apiSuccess, safeServerErrorMessage } from "@/utils/apiResponse";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { logger } from "@/utils/logger";

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60, failClosed: false },
  handler: async ({ userId, req }) => {
    try {
      const { searchParams } = req.nextUrl;
      const limitParam = Number(searchParams.get("limit") || 50);
      const limit = Number.isFinite(limitParam) ? Math.min(Math.max(Math.trunc(limitParam), 1), 100) : 50;
      const statusFilter = searchParams.get("import_status")?.toUpperCase();

      let query = supabaseAdmin
        .from("investment_statements")
        .select(
          "id, source_type, file_name, file_hash, statement_date, period_start, period_end, pan_masked, parse_status, parsing_status, completeness_status, identity_verification_status, import_status, reconciliation_status, conflict_details, holdings_count, transactions_count, duplicates_skipped, rejected_rows_count, warnings, approved_by, approved_at, approval_note, created_at"
        )
        .eq("user_id", userId!)
        .order("created_at", { ascending: false })
        .limit(limit);

      if (statusFilter && ["IMPORTED", "QUARANTINED", "APPROVED_IMPORTED", "BLOCKED", "SKIPPED_DUPLICATE"].includes(statusFilter)) {
        query = query.eq("import_status", statusFilter);
      }

      const { data, error } = await query;
      if (error) {
        logger.error("Failed to list investment statements", "InvestmentStatementsAPI", error);
        return apiError(
          safeServerErrorMessage(error, "Failed to load investment statements."),
          "DATABASE_ERROR",
          500,
          undefined,
          req
        );
      }

      return apiSuccess({ statements: data || [] }, undefined, 200, req);
    } catch (err: unknown) {
      logger.error("Unexpected error listing investment statements", "InvestmentStatementsAPI", err);
      return apiError(
        safeServerErrorMessage(err, "Failed to load investment statements."),
        "INTERNAL_SERVER_ERROR",
        500,
        undefined,
        req
      );
    }
  },
});
