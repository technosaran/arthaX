import { z } from "zod";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiError, apiSuccess } from "@/utils/apiResponse";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { isMissingRelationError } from "@/utils/supabaseErrors";
import {
  recordReconciliationIssueEvent,
  syncUserReconciliationIssues,
} from "@/lib/backend/reconciliationScanner";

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

const PatchIssueSchema = z.object({
  issueId: z.string().uuid(),
  action: z.enum(["APPROVE", "RESOLVE", "DISMISS"]),
  resolutionNote: z.string().trim().max(500).optional(),
});

async function fetchIssuesWithEvents(userId: string) {
  const [issuesRes, eventsRes] = await Promise.all([
    supabaseAdmin
      .from("reconciliation_issues")
      .select("*")
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(100),
    (supabaseAdmin as unknown as {
      from: (t: string) => {
        select: (c: string) => {
          eq: (c: string, v: unknown) => {
            order: (c: string, o: { ascending: boolean }) => {
              limit: (n: number) => Promise<{ data: Array<Record<string, unknown>> | null; error: { code?: string; message?: string } | null }>;
            };
          };
        };
      };
    })
      .from("reconciliation_issue_events")
      .select("*")
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(200),
  ]);

  if (issuesRes.error) {
    return { error: issuesRes.error, issues: [], events: [] };
  }

  const issues = issuesRes.data || [];
  const events = eventsRes.error && isMissingRelationError(eventsRes.error) ? [] : (eventsRes.data || []);
  return { error: null, issues, events };
}

function summarizeIssues(issues: Array<Record<string, unknown>>) {
  const openCount = issues.filter((i) => i.status === "OPEN").length;
  const highSeverityCount = issues.filter(
    (i) => i.status === "OPEN" && ["HIGH", "CRITICAL"].includes(String(i.severity))
  ).length;
  return {
    total: issues.length,
    open: openCount,
    highSeverityOpen: highSeverityCount,
    resolved: issues.filter((i) => i.status === "RESOLVED" || i.status === "APPROVED").length,
    dismissed: issues.filter((i) => i.status === "DISMISSED").length,
  };
}

async function applyIssueTransition(params: {
  userId: string;
  issueId: string;
  action: "APPROVE" | "RESOLVE" | "DISMISS";
  resolutionNote?: string;
}) {
  const statusMap: Record<"APPROVE" | "RESOLVE" | "DISMISS", "APPROVED" | "RESOLVED" | "DISMISSED"> = {
    APPROVE: "APPROVED",
    RESOLVE: "RESOLVED",
    DISMISS: "DISMISSED",
  };
  const eventMap: Record<"APPROVE" | "RESOLVE" | "DISMISS", "APPROVED" | "RESOLVED" | "DISMISSED"> = {
    APPROVE: "APPROVED",
    RESOLVE: "RESOLVED",
    DISMISS: "DISMISSED",
  };

  const { data: existing } = await supabaseAdmin
    .from("reconciliation_issues")
    .select("id, status")
    .eq("id", params.issueId)
    .eq("user_id", params.userId)
    .maybeSingle();

  if (!existing) {
    return { notFound: true, error: null, issue: null };
  }

  if (existing.status === statusMap[params.action] && !params.resolutionNote) {
    return { notFound: false, error: null, issue: existing };
  }

  const nextStatus = statusMap[params.action];
  const { data, error } = await supabaseAdmin
    .from("reconciliation_issues")
    .update({
      status: nextStatus,
      resolution_note: params.resolutionNote || null,
      resolved_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq("id", params.issueId)
    .eq("user_id", params.userId)
    .select("*")
    .maybeSingle();

  if (error || !data) {
    return { notFound: false, error, issue: null };
  }

  await recordReconciliationIssueEvent({
    userId: params.userId,
    issueId: params.issueId,
    eventType: eventMap[params.action],
    previousStatus: String(existing.status || "OPEN"),
    newStatus: nextStatus,
    actorRole: "user",
    note: params.resolutionNote || null,
  });

  return { notFound: false, error: null, issue: data };
}

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, keyPrefix: "reconcile_issues_get" },
  handler: async ({ userId, req }) => {
    const { error, issues, events } = await fetchIssuesWithEvents(userId!);
    if (error) {
      return apiError("Failed to fetch reconciliation issues.", "DATABASE_ERROR", 500, undefined, req);
    }

    return apiSuccess(
      {
        issues,
        events,
        summary: summarizeIssues(issues as Array<Record<string, unknown>>),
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
      const { error, issues, events } = await fetchIssuesWithEvents(userId!);
      if (error) {
        return apiError("Failed to refresh reconciliation issues.", "DATABASE_ERROR", 500, undefined, req);
      }
      return apiSuccess(
        {
          issues,
          events,
          summary: summarizeIssues(issues as Array<Record<string, unknown>>),
        },
        undefined,
        200,
        req
      );
    }

    const res = await applyIssueTransition({
      userId: userId!,
      issueId: body.issueId,
      action: body.action,
      resolutionNote: body.resolutionNote,
    });
    if (res.notFound) {
      return apiError("Reconciliation issue not found.", "NOT_FOUND", 404, undefined, req);
    }
    if (res.error || !res.issue) {
      return apiError("Failed to update reconciliation issue.", "DATABASE_ERROR", 500, undefined, req);
    }
    return apiSuccess({ issue: res.issue }, undefined, 200, req);
  },
});

export const PATCH = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true, keyPrefix: "reconcile_issues_patch" },
  schema: PatchIssueSchema,
  handler: async ({ userId, body, req }) => {
    const res = await applyIssueTransition({
      userId: userId!,
      issueId: body.issueId,
      action: body.action,
      resolutionNote: body.resolutionNote,
    });
    if (res.notFound) {
      return apiError("Reconciliation issue not found.", "NOT_FOUND", 404, undefined, req);
    }
    if (res.error || !res.issue) {
      return apiError("Failed to update reconciliation issue.", "DATABASE_ERROR", 500, undefined, req);
    }
    return apiSuccess({ issue: res.issue }, undefined, 200, req);
  },
});
