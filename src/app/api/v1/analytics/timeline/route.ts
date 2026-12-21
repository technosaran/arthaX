import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiError, apiSuccess } from "@/utils/apiResponse";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { roundMoney, subMoney } from "@/utils/money";
import { isMissingRelationError } from "@/utils/supabaseErrors";

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60, keyPrefix: "timeline_get" },
  handler: async ({ userId, query, req }) => {
    const startParam = query.get("startDate");
    const endParam = query.get("endDate");

    const [snapsRes, eventsRes, revRes] = await Promise.all([
      supabaseAdmin
        .from("net_worth_snapshots")
        .select("snapshot_date, net_worth, total_assets, total_liabilities")
        .eq("user_id", userId!)
        .order("snapshot_date", { ascending: true })
        .limit(365),
      supabaseAdmin
        .from("financial_life_events")
        .select("id, title, event_type, target_date, estimated_cost, down_payment, funding_source, priority, status")
        .eq("user_id", userId!)
        .order("target_date", { ascending: true })
        .limit(100),
      supabaseAdmin
        .from("transaction_revisions")
        .select("id, entity_type, entity_id, event_type, delta_amount, previous_amount, new_amount, created_at")
        .eq("user_id", userId!)
        .order("created_at", { ascending: false })
        .limit(30),
    ]);

    const optErr = [snapsRes.error, eventsRes.error, revRes.error].find(
      (e) => e && !isMissingRelationError(e)
    );
    if (optErr) {
      return apiError("Failed to load financial timeline.", "DATABASE_ERROR", 500, undefined, req);
    }

    const snapshots = (snapsRes.data || []).map((s) => ({
      date: String(s.snapshot_date),
      netWorth: roundMoney(Number(s.net_worth || 0)),
      totalAssets: roundMoney(Number(s.total_assets || 0)),
      totalLiabilities: roundMoney(Number(s.total_liabilities || 0)),
    }));

    let periodComparison: {
      startDate: string;
      endDate: string;
      startNetWorth: number;
      endNetWorth: number;
      netWorthDelta: number;
      assetsDelta: number;
      liabilitiesDelta: number;
      explanation: string;
    } | null = null;

    if (snapshots.length >= 2) {
      const startSnap =
        (startParam && snapshots.find((s) => s.date >= startParam)) || snapshots[0];
      const endSnap =
        (endParam && [...snapshots].reverse().find((s) => s.date <= endParam)) ||
        snapshots[snapshots.length - 1];

      if (startSnap && endSnap) {
        const netWorthDelta = subMoney(endSnap.netWorth, startSnap.netWorth);
        const assetsDelta = subMoney(endSnap.totalAssets, startSnap.totalAssets);
        const liabilitiesDelta = subMoney(endSnap.totalLiabilities, startSnap.totalLiabilities);
        const direction = netWorthDelta >= 0 ? "increased" : "decreased";
        const debtDriver =
          liabilitiesDelta < 0
            ? `debt paydown contributed ₹${Math.abs(liabilitiesDelta).toLocaleString("en-IN")}`
            : liabilitiesDelta > 0
            ? `liabilities rose by ₹${liabilitiesDelta.toLocaleString("en-IN")}`
            : "liabilities remained steady";

        periodComparison = {
          startDate: startSnap.date,
          endDate: endSnap.date,
          startNetWorth: startSnap.netWorth,
          endNetWorth: endSnap.netWorth,
          netWorthDelta,
          assetsDelta,
          liabilitiesDelta,
          explanation: `Net worth ${direction} by ₹${Math.abs(netWorthDelta).toLocaleString("en-IN")} (${startSnap.date} to ${endSnap.date}): gross assets changed by ₹${assetsDelta.toLocaleString("en-IN")} and ${debtDriver}.`,
        };
      }
    }

    return apiSuccess(
      {
        snapshots,
        periodComparison,
        milestones: eventsRes.data || [],
        recentRevisions: revRes.data || [],
      },
      undefined,
      200,
      req
    );
  },
});
