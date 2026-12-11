import { z } from "zod";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { apiError, apiForbidden, apiNotFound, apiSuccess, apiValidationError, safeServerErrorMessage } from "@/utils/apiResponse";
import { logger } from "@/utils/logger";
import { supabaseAdmin } from "@/utils/supabase/admin";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const approveBodySchema = z
  .object({
    approvalNote: z.string().trim().max(500).optional(),
  })
  .optional();

export const POST = createApiRoute<z.infer<typeof approveBodySchema>, { id: string }>({
  auth: "required",
  rateLimit: { limit: 20, windowSeconds: 60, failClosed: true },
  schema: approveBodySchema,
  handler: async ({ userId, params, body, req }) => {
    try {
      const statementId = String(params?.id || "").trim();
      if (!UUID_REGEX.test(statementId)) {
        return apiValidationError({ id: "Invalid statement identifier" }, "Invalid statement ID", req);
      }

      const { data, error } = await supabaseAdmin.rpc("fn_approve_quarantined_investment_statement", {
        p_statement_id: statementId,
        p_user_id: userId!,
        p_approval_note: body?.approvalNote ?? null,
      });

      if (error) {
        const msg = String(error.message || "");
        const code = String((error as { code?: string }).code || "");
        const detailsRaw = (error as { details?: unknown }).details;
        if (code === "P0002" || msg.toLowerCase().includes("not found")) {
          return apiNotFound("Investment statement not found.", req);
        }
        if (code === "42501" || msg.toLowerCase().includes("ownership")) {
          return apiForbidden("You are not authorized to approve this statement.", req);
        }
        if (code === "23505" || msg.toLowerCase().includes("reconciliation conflict")) {
          let conflicts: unknown = [];
          if (typeof detailsRaw === "string" && detailsRaw.trim()) {
            try {
              conflicts = JSON.parse(detailsRaw);
            } catch {
              conflicts = detailsRaw;
            }
          } else if (Array.isArray(detailsRaw)) {
            conflicts = detailsRaw;
          }
          return apiError(
            "Reconciliation conflict still exists; resolve duplicate holdings before approving.",
            "HOLDING_RECONCILIATION_CONFLICT",
            409,
            { conflicts },
            req
          );
        }
        if (code === "22023" || msg.toLowerCase().includes("cannot be approved")) {
          return apiError(msg, "INVALID_STATEMENT_STATE", 409, undefined, req);
        }
        logger.error("Failed to approve quarantined investment statement", "InvestmentApprovalAPI", error);
        return apiError(
          safeServerErrorMessage(error, "Failed to approve quarantined statement."),
          "DATABASE_ERROR",
          500,
          undefined,
          req
        );
      }

      const out = (data || {}) as Record<string, unknown>;
      if (out.conflict) {
        return apiError(
          "Reconciliation conflict still exists; resolve duplicate holdings before approving.",
          "HOLDING_RECONCILIATION_CONFLICT",
          409,
          { conflicts: out.conflicts || [] },
          req
        );
      }

      // Mark any pending Gmail attachment job linked to this investment statement as reconciled
      try {
        const stmtTable = supabaseAdmin.from("investment_statements");
        const jobsTable = supabaseAdmin.from("statement_attachment_jobs");
        if (stmtTable && typeof stmtTable.select === "function" && jobsTable && typeof jobsTable.update === "function") {
          const { data: stmtRow } = await stmtTable
            .select("file_hash")
            .eq("id", statementId)
            .eq("user_id", userId!)
            .maybeSingle();
          if (stmtRow?.file_hash) {
            await jobsTable
              .update({
                status: "RECONCILED",
                error_code: null,
                error_message: null,
                updated_at: new Date().toISOString(),
              })
              .eq("user_id", userId!)
              .eq("file_hash", stmtRow.file_hash);
          }
        }
      } catch {
        // Non-blocking attachment job status sync
      }

      if (
        Number(out.holdings_added || 0) > 0 ||
        Number(out.holdings_updated || 0) > 0 ||
        Number(out.transactions_imported || 0) > 0
      ) {
        await invalidateUserCaches(userId!, ["STOCKS", "MUTUAL_FUNDS", "BONDS", "PORTFOLIO", "ANALYTICS"]);
      }

      return apiSuccess(
        {
          success: Boolean(out.success ?? true),
          statementId: (out.statement_id as string | null) ?? statementId,
          importStatus: String(out.import_status || "APPROVED_IMPORTED"),
          reconciliationStatus: String(out.reconciliation_status || "RECONCILED"),
          holdingsAdded: Number(out.holdings_added || 0),
          holdingsUpdated: Number(out.holdings_updated || 0),
          transactionsImported: Number(out.transactions_imported || 0),
          duplicatesSkipped: Number(out.duplicates_skipped || 0),
          alreadyApproved: Boolean(out.already_approved),
        },
        undefined,
        200,
        req
      );
    } catch (err: unknown) {
      logger.error("Unexpected error approving investment statement", "InvestmentApprovalAPI", err);
      return apiError(
        safeServerErrorMessage(err, "Failed to approve quarantined statement."),
        "INTERNAL_SERVER_ERROR",
        500,
        undefined,
        req
      );
    }
  },
});
