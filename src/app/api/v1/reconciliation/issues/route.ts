import { z } from "zod";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiError, apiSuccess } from "@/utils/apiResponse";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { syncUserReconciliationIssues } from "@/lib/backend/reconciliationScanner";

const ResolveIssueSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("REFRESH"),
  }),
  z.object({
    issueId: z.string().uuid(),
    action: z.enum(["APPROVE", "RESOLVE", "DISMISS"]),
    resolutionNote: z.string().trim().max(500).optional(),
  }),
]);

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, keyPrefix: "reconcile_issues_get" },
  handler: async ({ userId, req }) => {
    const { data, error } = await supabaseAdmin
      .from("reconciliation_issues")
      .select("*")
      .eq("user_id", userId!)
      .order("created_at", { ascending: false })
      .limit(100);

    if (error) {
      return apiError("Failed to fetch reconciliation issues.", "DATABASE_ERROR", 500, undefined, req);
    }

    const issues = data || [];
    const openCount = issues.filter((i) => i.status === "OPEN").length;
    const highSeverityCount = issues.filter((i) => i.status === "OPEN" && ["HIGH", "CRITICAL"].includes(i.severity)).length;

    return apiSuccess(
      {
        issues,
        summary: {
          total: issues.length,
          open: openCount,
          highSeverityOpen: highSeverityCount,
          resolved: issues.filter((i) => i.status === "RESOLVED" || i.status === "APPROVED").length,
          dismissed: issues.filter((i) => i.status === "DISMISSED").length,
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
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true, keyPrefix: "reconcile_issues_resolve" },
  schema: ResolveIssueSchema,
  handler: async ({ userId, body, req }) => {
    if (body.action === "REFRESH") {
      await syncUserReconciliationIssues(userId!);
      const { data, error } = await supabaseAdmin
        .from("reconciliation_issues")
        .select("*")
        .eq("user_id", userId!)
        .order("created_at", { ascending: false })
        .limit(100);
      if (error) {
        return apiError("Failed to refresh reconciliation issues.", "DATABASE_ERROR", 500, undefined, req);
      }
      const issues = data || [];
      const openCount = issues.filter((i) => i.status === "OPEN").length;
      const highSeverityCount = issues.filter((i) => i.status === "OPEN" && ["HIGH", "CRITICAL"].includes(i.severity)).length;
      return apiSuccess(
        {
          issues,
          summary: {
            total: issues.length,
            open: openCount,
            highSeverityOpen: highSeverityCount,
            resolved: issues.filter((i) => i.status === "RESOLVED" || i.status === "APPROVED").length,
            dismissed: issues.filter((i) => i.status === "DISMISSED").length,
          },
        },
        undefined,
        200,
        req
      );
    }

    const statusMap: Record<"APPROVE" | "RESOLVE" | "DISMISS", "APPROVED" | "RESOLVED" | "DISMISSED"> = {
      APPROVE: "APPROVED",
      RESOLVE: "RESOLVED",
      DISMISS: "DISMISSED",
    };

    const { data, error } = await supabaseAdmin
      .from("reconciliation_issues")
      .update({
        status: statusMap[body.action],
        resolution_note: body.resolutionNote || null,
        resolved_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq("id", body.issueId)
      .eq("user_id", userId!)
      .select("*")
      .maybeSingle();

    if (error) {
      return apiError("Failed to update reconciliation issue.", "DATABASE_ERROR", 500, undefined, req);
    }
    if (!data) {
      return apiError("Reconciliation issue not found.", "NOT_FOUND", 404, undefined, req);
    }

    return apiSuccess({ issue: data }, undefined, 200, req);
  },
});
