import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiError, apiSuccess, safeServerErrorMessage } from "@/utils/apiResponse";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { logger } from "@/utils/logger";

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60, failClosed: true, keyPrefix: "investment_statements_get" },
  handler: async ({ userId, req }) => {
    try {
      const { searchParams } = req.nextUrl;
      const limitParam = Number(searchParams.get("limit") || 50);
      const limit = Number.isFinite(limitParam) ? Math.min(Math.max(Math.trunc(limitParam), 1), 100) : 50;
      const statusFilter = searchParams.get("import_status")?.toUpperCase();

      let query = supabaseAdmin
        .from("investment_statements")
        .select(
          "id, source_type, file_name, file_hash, statement_date, period_start, period_end, status, raw_metadata, parsing_status, completeness_status, identity_verification_status, import_status, reconciliation_status, conflict_details, holdings_count, transactions_count, approved_by, approved_at, approval_note, created_at"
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

      const statements = (data || []).map((row) => {
        const meta =
          row.raw_metadata && typeof row.raw_metadata === "object"
            ? (row.raw_metadata as Record<string, unknown>)
            : {};
        const { raw_metadata: _ignoredMeta, status: rowStatus, ...rest } = row;
        return {
          ...rest,
          pan_masked: typeof meta.pan_masked === "string" ? meta.pan_masked : null,
          parse_status: typeof meta.parse_status === "string" ? meta.parse_status : rowStatus ?? null,
          duplicates_skipped: Number(meta.duplicates_skipped ?? 0),
          rejected_rows_count: Number(meta.rejected_count ?? meta.rejected_rows_count ?? 0),
          warnings: Array.isArray(meta.warnings) ? meta.warnings : [],
        };
      });

      return apiSuccess({ statements }, undefined, 200, req);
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
