import { z } from "zod";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiError, apiSuccess } from "@/utils/apiResponse";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { isValidUuid } from "@/lib/backend/queryParams";
import { getLocalDateString } from "@/utils/monthUtils";
import { addMoney, mulMoney, percentMoney, roundMoney, subMoney, sumMoney } from "@/utils/money";
import { isMissingRelationError } from "@/utils/supabaseErrors";
import { logger } from "@/utils/logger";
import {
  computeBullionHoldingValuation,
  fetchBatchStockQuotes,
  fetchLiveBullionRates,
  resolveStockUnitPrice,
} from "@/lib/backend/marketValuation";
import { readPortfolioPreferences, writePortfolioPreferences } from "@/lib/backend/userPreferences";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";

export interface SnapshotLineItem {
  label: string;
  amount: number;
  kind: "asset" | "liability";
}

const LineItemSchema = z.object({
  label: z.string().trim().min(1).max(120),
  amount: z.number().finite().nonnegative(),
  kind: z.enum(["asset", "liability"]),
});

const PostSnapshotSchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("live"),
    label: z.string().trim().max(120).nullable().optional(),
    snapshot_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  }),
  z.object({
    mode: z.literal("manual"),
    snapshot_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    total_assets: z.number().finite().nonnegative(),
    total_liabilities: z.number().finite().nonnegative().default(0),
    label: z.string().trim().max(120).nullable().optional(),
    lineItems: z.array(LineItemSchema).max(40).optional(),
  }),
  z.object({
    mode: z.literal("schedule"),
    autoSnapshotSchedule: z.enum(["off", "weekly", "biweekly", "monthly"]),
  }),
]);

const PatchSnapshotSchema = z.object({
  id: z.string().uuid(),
  snapshot_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  total_assets: z.number().finite().nonnegative().optional(),
  total_liabilities: z.number().finite().nonnegative().optional(),
  label: z.string().trim().max(120).nullable().optional(),
});

function parseBreakdownMeta(raw: unknown): {
  label: string | null;
  bankBalances: number;
  lineItems: SnapshotLineItem[];
} {
  if (!raw || typeof raw !== "object") {
    return { label: null, bankBalances: 0, lineItems: [] };
  }
  const obj = raw as Record<string, unknown>;
  const label = typeof obj.label === "string" && obj.label.trim() ? obj.label.trim() : null;
  const bankBalances =
    typeof obj.liquidAssets === "number"
      ? roundMoney(obj.liquidAssets)
      : typeof obj.bankBalances === "number"
      ? roundMoney(obj.bankBalances)
      : 0;

  let lineItems: SnapshotLineItem[] = [];
  if (Array.isArray(obj.lineItems)) {
    lineItems = obj.lineItems
      .filter((item): item is SnapshotLineItem => Boolean(item && typeof item === "object" && "label" in item))
      .map((item) => ({
        label: String(item.label),
        amount: roundMoney(Number(item.amount) || 0),
        kind: item.kind === "liability" ? "liability" : "asset",
      }));
  } else {
    const candidatePairs: Array<[string, unknown, "asset" | "liability"]> = [
      ["Liquid Cash & Banks", obj.liquidAssets, "asset"],
      ["Stocks", obj.stocks, "asset"],
      ["Mutual Funds", obj.mutualFunds, "asset"],
      ["Bonds & FDs", obj.bonds ?? obj.fixedDeposits, "asset"],
      ["Gold & Silver", obj.bullion, "asset"],
      ["Real Estate", obj.realEstate, "asset"],
      ["Retirement (EPF/PPF/NPS)", obj.retirement, "asset"],
      ["Loans & Liabilities", obj.totalLiabilities, "liability"],
    ];
    for (const [lbl, val, kind] of candidatePairs) {
      const n = Number(val);
      if (Number.isFinite(n) && n > 0) {
        lineItems.push({ label: lbl, amount: roundMoney(n), kind });
      }
    }
  }

  return { label, bankBalances, lineItems };
}

async function computeLiveSnapshotTotals(userId: string) {
  const missingSources: string[] = [];
  const fetchSlice = async <T,>(
    sourceName: string,
    optionalTable: boolean,
    fn: () => PromiseLike<{ data?: T[] | null; error?: { code?: string | null; message?: string | null } | null }>
  ): Promise<T[]> => {
    const r = await fn();
    if (r?.error) {
      if (optionalTable && isMissingRelationError(r.error)) {
        missingSources.push(sourceName);
        return [];
      }
      logger.error(`Snapshot live-capture slice failed for ${sourceName}`, "SnapshotsAPI", r.error, {
        userId,
        sourceName,
      });
      throw new Error(`Failed to read ${sourceName} for live snapshot.`);
    }
    return Array.isArray(r?.data) ? r.data : [];
  };

  const [accounts, stocks, mfs, bonds, bullion, realEstate, retirement, loans, fds, vehicles] =
    await Promise.all([
      fetchSlice<{ type?: string; balance?: number; classification?: string }>("accounts", false, () =>
        supabaseAdmin.from("accounts").select("type, balance, classification").eq("user_id", userId)
      ),
      fetchSlice<{ symbol: string; exchange?: string | null; quantity: number; avg_buy_price: number }>("stock_holdings", false, () =>
        supabaseAdmin.from("stock_holdings").select("symbol, exchange, quantity, avg_buy_price").eq("user_id", userId)
      ),
      fetchSlice<{ units: number; current_nav?: number | null; avg_nav?: number | null }>("mutual_fund_holdings", false, () =>
        supabaseAdmin.from("mutual_fund_holdings").select("units, current_nav, avg_nav").eq("user_id", userId)
      ),
      fetchSlice<{ quantity?: number | null; current_price?: number | null; avg_buy_price?: number | null; face_value?: number | null }>("bond_holdings", false, () =>
        supabaseAdmin.from("bond_holdings").select("quantity, current_price, avg_buy_price, face_value").eq("user_id", userId)
      ),
      fetchSlice<{ metal: string; purity?: string | null; purity_percentage?: number | null; weight_grams?: number | null; quantity?: number | null; total_buy_price?: number | null }>("bullion_holdings", false, () =>
        supabaseAdmin.from("bullion_holdings").select("metal, purity, purity_percentage, weight_grams, quantity, total_buy_price").eq("user_id", userId)
      ),
      fetchSlice<{ current_valuation?: number; outstanding_loan?: number; linked_loan_account_id?: string | null }>("real_estate_properties", true, () =>
        supabaseAdmin.from("real_estate_properties").select("current_valuation, outstanding_loan, linked_loan_account_id").eq("user_id", userId)
      ),
      fetchSlice<{ current_balance?: number }>("retirement_accounts", true, () =>
        supabaseAdmin.from("retirement_accounts").select("current_balance").eq("user_id", userId)
      ),
      fetchSlice<{ outstanding_principal?: number; linked_account_id?: string | null; status?: string }>("loans", true, () =>
        supabaseAdmin.from("loans").select("outstanding_principal, linked_account_id, status").eq("user_id", userId)
      ),
      fetchSlice<{ principal_amount?: number; linked_account_id?: string | null; status?: string }>("fixed_deposits", true, () =>
        supabaseAdmin.from("fixed_deposits").select("principal_amount, linked_account_id, status").eq("user_id", userId)
      ),
      fetchSlice<{ current_estimated_value?: number }>("vehicles", true, () =>
        supabaseAdmin.from("vehicles").select("current_estimated_value").eq("user_id", userId)
      ),
    ]);

  const [stockQuotes, bullionRates] = await Promise.all([
    stocks.length > 0
      ? fetchBatchStockQuotes(stocks.map((s) => ({ symbol: s.symbol, exchange: s.exchange })), { forceRefresh: false })
      : Promise.resolve({ quotes: {} }),
    bullion.length > 0
      ? fetchLiveBullionRates({ forceRefresh: false, allowEmergencyFallback: false })
      : Promise.resolve({ rates: null }),
  ]);

  let liquidAssets = 0;
  let accountLiabilities = 0;
  for (const a of accounts) {
    const bal = roundMoney(Number(a.balance) || 0);
    const isLiab = a.classification === "liability" || /credit|loan/i.test(String(a.type || ""));
    if (isLiab) {
      if (bal >= 0) accountLiabilities = addMoney(accountLiabilities, bal);
      else liquidAssets = addMoney(liquidAssets, Math.abs(bal));
    } else {
      liquidAssets = addMoney(liquidAssets, bal);
    }
  }

  const stocksVal = sumMoney(
    stocks.map((s) => mulMoney(Number(s.quantity) || 0, resolveStockUnitPrice(s, stockQuotes.quotes).unitPrice))
  );
  const mfVal = sumMoney(
    mfs.map((m) => mulMoney(Number(m.units) || 0, Number(m.current_nav) || Number(m.avg_nav) || 0))
  );
  const bondsVal = sumMoney(
    bonds.map((b) =>
      mulMoney(
        Number(b.quantity ?? 1),
        Number(b.current_price) || Number(b.avg_buy_price) || Number(b.face_value) || 1000
      )
    )
  );
  const bullionVal = sumMoney(
    bullion.map((bul) => computeBullionHoldingValuation(bul, bullionRates.rates).currentValue)
  );
  const reVal = sumMoney(realEstate.map((r) => Math.max(0, roundMoney(Number(r.current_valuation) || 0))));
  const retVal = sumMoney(retirement.map((r) => Math.max(0, roundMoney(Number(r.current_balance) || 0))));
  const fdVal = sumMoney(
    fds
      .filter((f) => !f.linked_account_id && String(f.status || "ACTIVE").toUpperCase() === "ACTIVE")
      .map((f) => Math.max(0, roundMoney(Number(f.principal_amount) || 0)))
  );
  const vehVal = sumMoney(vehicles.map((v) => Math.max(0, roundMoney(Number(v.current_estimated_value) || 0))));

  const unlinkedReLoans = sumMoney(
    realEstate
      .filter((r) => !r.linked_loan_account_id)
      .map((r) => Math.max(0, roundMoney(Number(r.outstanding_loan) || 0)))
  );
  const unlinkedLoans = sumMoney(
    loans
      .filter((l) => !l.linked_account_id && String(l.status || "ACTIVE").toUpperCase() === "ACTIVE")
      .map((l) => Math.max(0, roundMoney(Number(l.outstanding_principal) || 0)))
  );

  const totalAssets = roundMoney(
    sumMoney([liquidAssets, stocksVal, mfVal, bondsVal, bullionVal, reVal, retVal, fdVal, vehVal])
  );
  const totalLiabilities = roundMoney(sumMoney([accountLiabilities, unlinkedReLoans, unlinkedLoans]));
  const netWorth = roundMoney(subMoney(totalAssets, totalLiabilities));

  const lineItems: SnapshotLineItem[] = [
    { label: "Liquid Cash & Banks", amount: roundMoney(liquidAssets), kind: "asset" as const },
    { label: "Stocks", amount: roundMoney(stocksVal), kind: "asset" as const },
    { label: "Mutual Funds", amount: roundMoney(mfVal), kind: "asset" as const },
    { label: "Bonds & Fixed Deposits", amount: roundMoney(addMoney(bondsVal, fdVal)), kind: "asset" as const },
    { label: "Gold & Silver", amount: roundMoney(bullionVal), kind: "asset" as const },
    { label: "Real Estate", amount: roundMoney(reVal), kind: "asset" as const },
    { label: "Retirement (EPF/PPF/NPS)", amount: roundMoney(retVal), kind: "asset" as const },
    { label: "Vehicles", amount: roundMoney(vehVal), kind: "asset" as const },
    { label: "Liabilities & Loans", amount: roundMoney(totalLiabilities), kind: "liability" as const },
  ].filter((x) => x.amount > 0);

  return {
    totalAssets,
    totalLiabilities,
    netWorth,
    breakdown: {
      liquidAssets: roundMoney(liquidAssets),
      stocks: roundMoney(stocksVal),
      mutualFunds: roundMoney(mfVal),
      bonds: roundMoney(bondsVal),
      fixedDeposits: roundMoney(fdVal),
      bullion: roundMoney(bullionVal),
      realEstate: roundMoney(reVal),
      retirement: roundMoney(retVal),
      vehicles: roundMoney(vehVal),
      totalLiabilities: roundMoney(totalLiabilities),
      lineItems,
    },
  };
}

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60, keyPrefix: "snapshots_get" },
  handler: async ({ userId, req }) => {
    const [snapRes, prefsRes] = await Promise.all([
      supabaseAdmin
        .from("net_worth_snapshots")
        .select("id, snapshot_date, total_assets, total_liabilities, net_worth, currency, breakdown, created_at, updated_at")
        .eq("user_id", userId!)
        .order("snapshot_date", { ascending: true })
        .limit(365),
      readPortfolioPreferences(userId!),
    ]);

    if (snapRes.error) {
      return apiError("Failed to fetch net worth snapshots.", "DATABASE_ERROR", 500, undefined, req);
    }

    const rawRows = snapRes.data || [];
    const snapshots = rawRows.map((row, idx) => {
      const meta = parseBreakdownMeta(row.breakdown);
      const totalAssets = roundMoney(Number(row.total_assets) || 0);
      const totalLiabilities = roundMoney(Number(row.total_liabilities) || 0);
      const netWorth = roundMoney(Number(row.net_worth) || 0);
      const prev = idx > 0 ? rawRows[idx - 1] : null;
      const prevNet = prev ? roundMoney(Number(prev.net_worth) || 0) : null;
      const prevAssets = prev ? roundMoney(Number(prev.total_assets) || 0) : null;
      const prevLiab = prev ? roundMoney(Number(prev.total_liabilities) || 0) : null;

      return {
        id: row.id,
        snapshot_date: String(row.snapshot_date),
        total_assets: totalAssets,
        total_liabilities: totalLiabilities,
        net_worth: netWorth,
        currency: row.currency || "INR",
        label: meta.label,
        bank_balances: meta.bankBalances,
        line_items: meta.lineItems,
        delta_net_worth: prevNet !== null ? roundMoney(subMoney(netWorth, prevNet)) : null,
        delta_assets: prevAssets !== null ? roundMoney(subMoney(totalAssets, prevAssets)) : null,
        delta_liabilities: prevLiab !== null ? roundMoney(subMoney(totalLiabilities, prevLiab)) : null,
      };
    });

    const latest = snapshots.length > 0 ? snapshots[snapshots.length - 1] : null;
    const first = snapshots.length > 0 ? snapshots[0] : null;
    const netWorthGrowth =
      first && latest ? roundMoney(subMoney(latest.net_worth, first.net_worth)) : 0;
    const netWorthGrowthPct =
      first && first.net_worth > 0 ? roundMoney(percentMoney(netWorthGrowth, first.net_worth)) : 0;

    let bestMonth: { date: string; delta: number } | null = null;
    const deltas: number[] = [];
    for (const s of snapshots) {
      if (s.delta_net_worth !== null) {
        deltas.push(s.delta_net_worth);
        if (!bestMonth || s.delta_net_worth > bestMonth.delta) {
          bestMonth = { date: s.snapshot_date, delta: s.delta_net_worth };
        }
      }
    }
    const avgPerSnapshot =
      deltas.length > 0 ? roundMoney(sumMoney(deltas) / deltas.length) : 0;

    return apiSuccess(
      {
        snapshots,
        autoSnapshotSchedule: prefsRes.prefs.autoSnapshotSchedule,
        summary: {
          count: snapshots.length,
          latestNetWorth: latest?.net_worth ?? 0,
          latestAssets: latest?.total_assets ?? 0,
          latestLiabilities: latest?.total_liabilities ?? 0,
          netWorthGrowth,
          netWorthGrowthPct,
          bestMonth,
          avgPerSnapshot,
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
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true, keyPrefix: "snapshots_post" },
  idempotent: true,
  schema: PostSnapshotSchema,
  handler: async ({ userId, body, req }) => {
    if (body.mode === "schedule") {
      const res = await writePortfolioPreferences(userId!, {
        autoSnapshotSchedule: body.autoSnapshotSchedule,
      });
      return apiSuccess({ autoSnapshotSchedule: res.prefs.autoSnapshotSchedule, persisted: res.persisted }, undefined, 200, req);
    }

    if (body.mode === "live") {
      const snapshotDate = body.snapshot_date || getLocalDateString(new Date(), "Asia/Kolkata");
      let live;
      try {
        live = await computeLiveSnapshotTotals(userId!);
      } catch (err) {
        logger.error("Live snapshot capture failed due to incomplete database read", "SnapshotsAPI", err, {
          userId,
        });
        return apiError(
          "Unable to capture live snapshot because one or more portfolio sources failed to load.",
          "DATABASE_ERROR",
          500,
          undefined,
          req
        );
      }
      const payload = {
        user_id: userId!,
        snapshot_date: snapshotDate,
        total_assets: live.totalAssets,
        total_liabilities: live.totalLiabilities,
        net_worth: live.netWorth,
        currency: "INR",
        breakdown: {
          ...live.breakdown,
          label: body.label ?? null,
          source: "live_capture",
        },
        updated_at: new Date().toISOString(),
      };

      const { data, error } = await supabaseAdmin
        .from("net_worth_snapshots")
        .upsert(payload, { onConflict: "user_id,snapshot_date" })
        .select("*")
        .single();

      if (error) {
        return apiError("Failed to capture live snapshot.", "DATABASE_ERROR", 500, undefined, req);
      }
      await invalidateUserCaches(userId!, ["ANALYTICS", "PORTFOLIO"]);
      return apiSuccess({ item: data }, undefined, 201, req);
    }

    // Manual / Past Entry
    const netWorth = roundMoney(subMoney(body.total_assets, body.total_liabilities));
    const lineItems =
      body.lineItems && body.lineItems.length > 0
        ? body.lineItems
        : [
            { label: "Total Assets", amount: roundMoney(body.total_assets), kind: "asset" as const },
            ...(body.total_liabilities > 0
              ? [{ label: "Total Liabilities", amount: roundMoney(body.total_liabilities), kind: "liability" as const }]
              : []),
          ];

    const { data, error } = await supabaseAdmin
      .from("net_worth_snapshots")
      .upsert(
        {
          user_id: userId!,
          snapshot_date: body.snapshot_date,
          total_assets: roundMoney(body.total_assets),
          total_liabilities: roundMoney(body.total_liabilities),
          net_worth: netWorth,
          currency: "INR",
          breakdown: {
            label: body.label ?? null,
            lineItems,
            totalLiabilities: roundMoney(body.total_liabilities),
            source: "manual_entry",
          },
          updated_at: new Date().toISOString(),
        },
        { onConflict: "user_id,snapshot_date" }
      )
      .select("*")
      .single();

    if (error) {
      return apiError("Failed to save manual snapshot entry.", "DATABASE_ERROR", 500, undefined, req);
    }
    await invalidateUserCaches(userId!, ["ANALYTICS", "PORTFOLIO"]);
    return apiSuccess({ item: data }, undefined, 201, req);
  },
});

export const PATCH = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true, keyPrefix: "snapshots_patch" },
  schema: PatchSnapshotSchema,
  handler: async ({ userId, body, req }) => {
    const { data: existing, error: readErr } = await supabaseAdmin
      .from("net_worth_snapshots")
      .select("*")
      .eq("id", body.id)
      .eq("user_id", userId!)
      .maybeSingle();

    if (readErr) {
      return apiError("Failed to load snapshot.", "DATABASE_ERROR", 500, undefined, req);
    }
    if (!existing) {
      return apiError("Snapshot not found.", "NOT_FOUND", 404, undefined, req);
    }

    const totalAssets =
      body.total_assets !== undefined ? roundMoney(body.total_assets) : roundMoney(Number(existing.total_assets) || 0);
    const totalLiabilities =
      body.total_liabilities !== undefined
        ? roundMoney(body.total_liabilities)
        : roundMoney(Number(existing.total_liabilities) || 0);
    const netWorth = roundMoney(subMoney(totalAssets, totalLiabilities));

    const prevBreakdown =
      existing.breakdown && typeof existing.breakdown === "object"
        ? (existing.breakdown as Record<string, unknown>)
        : {};
    const nextBreakdown = {
      ...prevBreakdown,
      ...(body.label !== undefined ? { label: body.label } : {}),
    };

    const { data, error } = await supabaseAdmin
      .from("net_worth_snapshots")
      .update({
        snapshot_date: body.snapshot_date ?? existing.snapshot_date,
        total_assets: totalAssets,
        total_liabilities: totalLiabilities,
        net_worth: netWorth,
        breakdown: nextBreakdown,
        updated_at: new Date().toISOString(),
      })
      .eq("id", body.id)
      .eq("user_id", userId!)
      .select("*")
      .single();

    if (error) {
      return apiError("Failed to update snapshot.", "DATABASE_ERROR", 500, undefined, req);
    }
    await invalidateUserCaches(userId!, ["ANALYTICS", "PORTFOLIO"]);
    return apiSuccess({ item: data }, undefined, 200, req);
  },
});

export const DELETE = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true, keyPrefix: "snapshots_delete" },
  handler: async ({ userId, req }) => {
    const id = new URL(req.url).searchParams.get("id");
    if (!id || !isValidUuid(id)) {
      return apiError("Valid UUID snapshot id is required.", "VALIDATION_ERROR", 400, undefined, req);
    }
    const { error } = await supabaseAdmin
      .from("net_worth_snapshots")
      .delete()
      .eq("id", id)
      .eq("user_id", userId!);

    if (error) {
      return apiError("Failed to delete snapshot.", "DATABASE_ERROR", 500, undefined, req);
    }
    await invalidateUserCaches(userId!, ["ANALYTICS", "PORTFOLIO"]);
    return apiSuccess({ deleted: true, id }, undefined, 200, req);
  },
});
