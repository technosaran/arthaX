import { z } from "zod";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiError, apiSuccess } from "@/utils/apiResponse";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { createHash } from "crypto";

const ResolveIssueSchema = z.object({
  issueId: z.string().uuid(),
  action: z.enum(["APPROVE", "RESOLVE", "DISMISS"]),
  resolutionNote: z.string().trim().max(500).optional(),
});

interface DetectedIssue {
  issue_fingerprint: string;
  issue_type:
    | "DUPLICATE_TRANSACTION"
    | "MISSING_TRANSACTION"
    | "BALANCE_MISMATCH"
    | "UNMATCHED_TRANSFER"
    | "QUANTITY_DISCREPANCY"
    | "COST_BASIS_INCOMPLETE"
    | "MISSING_MARKET_PRICE"
    | "IMPORT_FAILURE"
    | "STALE_DATA";
  severity: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  source_module: string;
  title: string;
  description: string;
  affected_records: Array<Record<string, unknown>>;
  suggested_resolution: string;
}

function makeFingerprint(parts: Array<string | number>): string {
  return createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 40);
}

async function scanUserReconciliationIssues(userId: string): Promise<DetectedIssue[]> {
  const issues: DetectedIssue[] = [];

  const [stmtRes, invStmtRes, stocksRes, mfRes, expRes] = await Promise.all([
    supabaseAdmin
      .from("bank_statements")
      .select("id, bank_name, file_name, status, validation_passed, balance_discrepancy, created_at")
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(50),
    supabaseAdmin
      .from("investment_statements")
      .select("id, source_type, file_name, status, review_required, errors, created_at")
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(50),
    supabaseAdmin
      .from("stock_holdings")
      .select("id, symbol, quantity, avg_buy_price, current_price, updated_at")
      .eq("user_id", userId)
      .limit(200),
    supabaseAdmin
      .from("mutual_fund_holdings")
      .select("id, scheme_name, units, current_nav, avg_nav, updated_at")
      .eq("user_id", userId)
      .limit(200),
    supabaseAdmin
      .from("expenses")
      .select("id, title, amount, expense_date, category")
      .eq("user_id", userId)
      .order("expense_date", { ascending: false })
      .limit(300),
  ]);

  // 1. Bank statement discrepancies or failures
  for (const s of stmtRes.data || []) {
    if (s.validation_passed === false || ["DISCREPANCY", "FAILED", "REVIEW_REQUIRED"].includes(String(s.status || "").toUpperCase())) {
      const disc = Number(s.balance_discrepancy || 0);
      issues.push({
        issue_fingerprint: makeFingerprint(["bank_stmt", s.id]),
        issue_type: s.status === "FAILED" ? "IMPORT_FAILURE" : "BALANCE_MISMATCH",
        severity: Math.abs(disc) > 100 || s.status === "FAILED" ? "HIGH" : "MEDIUM",
        source_module: "bank_ingestion",
        title: `${s.bank_name || "Bank"} statement requires review (${s.file_name})`,
        description:
          s.status === "FAILED"
            ? `Statement import failed or could not be reconciled.`
            : `Statement closing balance differs by ₹${Math.abs(disc).toFixed(2)}.`,
        affected_records: [{ table: "bank_statements", id: s.id, file_name: s.file_name, status: s.status }],
        suggested_resolution: "Review extracted transactions or re-upload the full statement period CSV/PDF.",
      });
    }
  }

  // 2. Quarantined or failed investment statements
  for (const inv of invStmtRes.data || []) {
    if (inv.review_required || ["REVIEW_REQUIRED", "FAILED", "QUARANTINED"].includes(String(inv.status || "").toUpperCase())) {
      issues.push({
        issue_fingerprint: makeFingerprint(["inv_stmt", inv.id]),
        issue_type: inv.status === "FAILED" ? "IMPORT_FAILURE" : "QUANTITY_DISCREPANCY",
        severity: "HIGH",
        source_module: "investment_ingestion",
        title: `Investment statement needs verification (${inv.file_name})`,
        description: `Status is ${inv.status}; manual confirmation required before applying holdings changes.`,
        affected_records: [{ table: "investment_statements", id: inv.id, source_type: inv.source_type, status: inv.status }],
        suggested_resolution: "Inspect parsed CAS/broker rows in the statement review banner and approve or discard.",
      });
    }
  }

  // 3. Missing market prices on stocks / MFs
  const unpricedStocks = (stocksRes.data || []).filter((st) => Number(st.quantity) > 0 && !(Number(st.current_price) > 0));
  if (unpricedStocks.length > 0) {
    issues.push({
      issue_fingerprint: makeFingerprint(["missing_stock_px", unpricedStocks.map((x) => x.symbol).sort().join(",")]),
      issue_type: "MISSING_MARKET_PRICE",
      severity: "MEDIUM",
      source_module: "stocks",
      title: `${unpricedStocks.length} stock holding(s) lack live market price`,
      description: `Using cost basis fallback for ${unpricedStocks.slice(0, 5).map((x) => x.symbol).join(", ")}.`,
      affected_records: unpricedStocks.slice(0, 10).map((x) => ({ table: "stock_holdings", id: x.id, symbol: x.symbol })),
      suggested_resolution: "Refresh stock quotes or verify exchange symbol mapping (NSE/BSE).",
    });
  }

  const unpricedMfs = (mfRes.data || []).filter((m) => Number(m.units) > 0 && !(Number(m.current_nav) > 0));
  if (unpricedMfs.length > 0) {
    issues.push({
      issue_fingerprint: makeFingerprint(["missing_mf_nav", unpricedMfs.map((x) => x.id).sort().join(",")]),
      issue_type: "MISSING_MARKET_PRICE",
      severity: "MEDIUM",
      source_module: "mutual_funds",
      title: `${unpricedMfs.length} mutual fund holding(s) lack latest NAV`,
      description: "Current NAV is missing; valuation falls back to average NAV or invested cost.",
      affected_records: unpricedMfs.slice(0, 10).map((x) => ({ table: "mutual_fund_holdings", id: x.id, scheme: x.scheme_name })),
      suggested_resolution: "Run Mutual Fund NAV refresh or verify AMFI scheme code.",
    });
  }

  // 4. Potential duplicate expenses (same date + amount + normalized title)
  const seenExp = new Map<string, Array<{ id: string; title: string; amount: number; date: string }>>();
  for (const e of expRes.data || []) {
    const key = `${e.expense_date}|${Number(e.amount).toFixed(2)}|${String(e.title || "").trim().toLowerCase()}`;
    const arr = seenExp.get(key) || [];
    arr.push({ id: e.id, title: String(e.title || ""), amount: Number(e.amount), date: String(e.expense_date) });
    seenExp.set(key, arr);
  }
  for (const [k, group] of seenExp.entries()) {
    if (group.length >= 2) {
      issues.push({
        issue_fingerprint: makeFingerprint(["dup_exp", k]),
        issue_type: "DUPLICATE_TRANSACTION",
        severity: "MEDIUM",
        source_module: "expenses",
        title: `Possible duplicate expense: ${group[0].title} (₹${group[0].amount.toFixed(2)})`,
        description: `Found ${group.length} matching entries on ${group[0].date}.`,
        affected_records: group.map((g) => ({ table: "expenses", id: g.id, date: g.date, amount: g.amount })),
        suggested_resolution: "Confirm whether both charges were genuine or delete the duplicate entry.",
      });
    }
  }

  return issues;
}

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, keyPrefix: "reconcile_issues_get" },
  handler: async ({ userId, req }) => {
    const { searchParams } = new URL(req.url);
    const refresh = searchParams.get("refresh") !== "false";

    if (refresh) {
      const detected = await scanUserReconciliationIssues(userId!);
      for (const issue of detected) {
        await supabaseAdmin
          .from("reconciliation_issues")
          .upsert(
            {
              user_id: userId!,
              ...issue,
              updated_at: new Date().toISOString(),
            },
            { onConflict: "user_id,issue_fingerprint", ignoreDuplicates: true }
          );
      }
    }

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
    const statusMap: Record<typeof body.action, "APPROVED" | "RESOLVED" | "DISMISSED"> = {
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
