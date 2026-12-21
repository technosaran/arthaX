import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiError, apiSuccess } from "@/utils/apiResponse";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { isMissingRelationError } from "@/utils/supabaseErrors";
import { roundMoney } from "@/utils/money";

export interface UnifiedInvestmentLedgerEntry {
  id: string;
  assetClass: "STOCK" | "MUTUAL_FUND" | "BOND" | "BULLION" | "CRYPTO" | "FNO";
  instrument: string;
  type: string;
  quantity: number;
  unitPrice: number;
  amount: number;
  charges: number;
  currency: "INR" | "USD";
  date: string;
  notes: string | null;
}

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60, keyPrefix: "inv_ledger_get" },
  handler: async ({ userId, query, req }) => {
    const assetFilter = (query.get("assetClass") || "").trim().toUpperCase();

    type SelectOutcome = {
      table: string;
      data: Array<Record<string, unknown>>;
      status: "AVAILABLE" | "MISSING_SCHEMA" | "ERROR";
      error: unknown;
    };
    const safeSelect = async (table: string, cols = "*"): Promise<SelectOutcome> => {
      try {
        const res = await supabaseAdmin.from(table).select(cols).eq("user_id", userId!).limit(300);
        if (res.error) {
          if (isMissingRelationError(res.error)) {
            return { table, data: [], status: "MISSING_SCHEMA", error: res.error };
          }
          return { table, data: [], status: "ERROR", error: res.error };
        }
        return { table, data: (res.data || []) as unknown as Array<Record<string, unknown>>, status: "AVAILABLE", error: null };
      } catch (err) {
        return { table, data: [], status: "ERROR", error: err };
      }
    };

    const allOutcomes = await Promise.all([
      safeSelect("stock_transactions"),
      safeSelect("mutual_fund_transactions"),
      safeSelect("bond_transactions"),
      safeSelect("bullion_transactions"),
      safeSelect("crypto_trades"),
      safeSelect("fno_trades"),
    ]);
    const [stocksRes, mfRes, bondRes, bullionRes, cryptoRes, fnoRes] = allOutcomes;

    if (stocksRes.status === "ERROR" || allOutcomes.every((o) => o.status !== "AVAILABLE")) {
      return apiError("Failed to aggregate investment ledger.", "DATABASE_ERROR", 500, undefined, req);
    }

    const failedSources = allOutcomes.filter((o) => o.status === "ERROR").map((o) => o.table);
    const missingSchemaSources = allOutcomes.filter((o) => o.status === "MISSING_SCHEMA").map((o) => o.table);
    const degraded = failedSources.length > 0 || missingSchemaSources.length > 0;

    const entries: UnifiedInvestmentLedgerEntry[] = [];

    for (const r of stocksRes.data) {
      const q = Number(r.quantity || 0);
      const p = Number(r.price || 0);
      entries.push({
        id: `stk_${r.id}`,
        assetClass: "STOCK",
        instrument: `${r.symbol || "STOCK"}${r.exchange ? ` (${r.exchange})` : ""}`,
        type: String(r.type || "BUY").toUpperCase(),
        quantity: q,
        unitPrice: p,
        amount: Number(r.amount) || roundMoney(q * p),
        charges: Number(r.charges ?? r.brokerage_charges ?? 0) || 0,
        currency: "INR",
        date: String(r.transaction_date || r.created_at || "").slice(0, 10),
        notes: typeof r.notes === "string" ? r.notes : null,
      });
    }

    for (const r of mfRes.data) {
      entries.push({
        id: `mf_${r.id}`,
        assetClass: "MUTUAL_FUND",
        instrument: String(r.scheme_name || r.scheme_code || "Mutual Fund"),
        type: String(r.type || "BUY").toUpperCase(),
        quantity: Number(r.units || 0),
        unitPrice: Number(r.nav || 0),
        amount: Number(r.amount || 0),
        charges: Number(r.charges ?? r.stamp_duty ?? 0) || 0,
        currency: "INR",
        date: String(r.transaction_date || r.created_at || "").slice(0, 10),
        notes: typeof r.notes === "string" ? r.notes : null,
      });
    }

    for (const r of bondRes.data) {
      const q = Number(r.quantity || 0);
      const p = Number(r.price || 0);
      entries.push({
        id: `bnd_${r.id}`,
        assetClass: "BOND",
        instrument: String(r.bond_name || r.isin || "Bond"),
        type: String(r.type || "BUY").toUpperCase(),
        quantity: q,
        unitPrice: p,
        amount: Number(r.amount) || roundMoney(q * p),
        charges: Number(r.charges ?? r.brokerage ?? 0) || 0,
        currency: "INR",
        date: String(r.transaction_date || r.created_at || "").slice(0, 10),
        notes: typeof r.notes === "string" ? r.notes : null,
      });
    }

    for (const r of bullionRes.data) {
      const w = Number(r.weight_grams || 0);
      const p = Number(r.price_per_gram || 0);
      entries.push({
        id: `bul_${r.id}`,
        assetClass: "BULLION",
        instrument: `${r.metal || "GOLD"} (${w}g)`,
        type: String(r.type || "BUY").toUpperCase(),
        quantity: w,
        unitPrice: p,
        amount: Number(r.total_amount) || roundMoney(w * p),
        charges: 0,
        currency: "INR",
        date: String(r.transaction_date || r.created_at || "").slice(0, 10),
        notes: typeof r.notes === "string" ? r.notes : null,
      });
    }

    for (const r of cryptoRes.data) {
      const q = Number(r.qty || 0);
      const p = Number(r.price || 0);
      const side = r.is_buyer === true || String(r.side || "").toUpperCase() === "BUY" ? "BUY" : "SELL";
      entries.push({
        id: `cry_${r.id}`,
        assetClass: "CRYPTO",
        instrument: String(r.symbol || "CRYPTO"),
        type: side,
        quantity: q,
        unitPrice: p,
        amount: roundMoney(q * p),
        charges: Number(r.commission || 0),
        currency: "USD",
        date: String(r.executed_at || r.created_at || "").slice(0, 10),
        notes: null,
      });
    }

    for (const r of fnoRes.data) {
      entries.push({
        id: `fno_${r.id}`,
        assetClass: "FNO",
        instrument: String(r.symbol || "F&O"),
        type: String(r.action || r.side || "TRADE").toUpperCase(),
        quantity: Number(r.quantity || 0),
        unitPrice: Number(r.price || 0),
        amount: roundMoney(Math.abs(Number(r.pnl ?? 0)) || Number(r.quantity || 0) * Number(r.price || 0)),
        charges: Number(r.charges || 0),
        currency: "INR",
        date: String(r.trade_date || r.created_at || "").slice(0, 10),
        notes: null,
      });
    }

    const filtered = assetFilter ? entries.filter((e) => e.assetClass === assetFilter) : entries;
    filtered.sort((a, b) => b.date.localeCompare(a.date));

    return apiSuccess(
      {
        entries: filtered.slice(0, 250),
        totalCount: filtered.length,
        degraded,
        failedSources,
        missingSchemaSources,
        dataCompleteness: degraded ? "PARTIAL" : "COMPLETE",
      },
      undefined,
      200,
      req
    );
  },
});
