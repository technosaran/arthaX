import { z } from "zod";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiError, apiSuccess } from "@/utils/apiResponse";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { isValidUuid } from "@/lib/backend/queryParams";
import { roundMoney, percentMoney } from "@/utils/money";
import { isMissingRelationError } from "@/utils/supabaseErrors";

const JournalCreateSchema = z.object({
  asset_class: z.enum(["STOCK", "MUTUAL_FUND", "BOND", "BULLION", "CRYPTO", "FNO", "REAL_ESTATE", "OTHER"]).default("STOCK"),
  symbol_or_scheme: z.string().trim().min(1).max(160),
  thesis: z.string().trim().min(3).max(2000),
  purchase_reason: z.string().trim().max(500).default(""),
  expected_annual_return_pct: z.number().finite().min(-100).max(500).default(12),
  target_horizon_months: z.number().int().min(1).max(600).default(36),
  risk_assumptions: z.string().trim().max(1000).default(""),
  exit_conditions: z.string().trim().max(1000).default(""),
  entry_price: z.number().finite().nonnegative().default(0),
  invested_amount: z.number().finite().nonnegative().default(0),
  review_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
});

const JournalPatchSchema = z.object({
  id: z.string().uuid(),
  status: z.enum(["ACTIVE", "REVIEW_DUE", "CLOSED"]).optional(),
  outcome_notes: z.string().trim().max(2000).nullable().optional(),
  exit_conditions: z.string().trim().max(1000).optional(),
  review_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
});

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60, keyPrefix: "journal_get" },
  handler: async ({ userId, req }) => {
    const [entriesRes, stocksRes, mfRes] = await Promise.all([
      supabaseAdmin
        .from("investment_journal_entries")
        .select("*")
        .eq("user_id", userId!)
        .order("created_at", { ascending: false })
        .limit(200),
      supabaseAdmin
        .from("stock_holdings")
        .select("symbol, quantity, avg_buy_price")
        .eq("user_id", userId!),
      supabaseAdmin
        .from("mutual_fund_holdings")
        .select("scheme_name, isin, units, avg_nav, current_nav, invested_amount")
        .eq("user_id", userId!),
    ]);

    if (entriesRes.error && !isMissingRelationError(entriesRes.error)) {
      return apiError("Failed to fetch investment journal entries.", "DATABASE_ERROR", 500, undefined, req);
    }

    const stocksMap = new Map<string, { invested: number; current: number }>();
    for (const s of stocksRes.data || []) {
      const key = String(s.symbol || "").trim().toUpperCase();
      if (!key) continue;
      const qty = Number(s.quantity) || 0;
      const inv = qty * (Number(s.avg_buy_price) || 0);
      const rawCur = Number((s as Record<string, unknown>).current_price);
      const cur = qty * (Number.isFinite(rawCur) && rawCur > 0 ? rawCur : Number(s.avg_buy_price) || 0);
      stocksMap.set(key, { invested: roundMoney(inv), current: roundMoney(cur) });
    }

    const mfMap = new Map<string, { invested: number; current: number }>();
    for (const m of mfRes.data || []) {
      const schemeKey = String(m.scheme_name || m.isin || "").trim().toUpperCase();
      if (!schemeKey) continue;
      const units = Number(m.units) || 0;
      const inv = Number(m.invested_amount) || units * (Number(m.avg_nav) || 0);
      const cur = units * (Number(m.current_nav) || Number(m.avg_nav) || 0);
      mfMap.set(schemeKey, { invested: roundMoney(inv), current: roundMoney(cur) });
    }

    const enriched = (entriesRes.data || []).map((entry) => {
      const lookup = String(entry.symbol_or_scheme || "").trim().toUpperCase();
      const matched =
        entry.asset_class === "STOCK"
          ? stocksMap.get(lookup)
          : entry.asset_class === "MUTUAL_FUND"
          ? mfMap.get(lookup) || Array.from(mfMap.entries()).find(([k]) => k.includes(lookup))?.[1]
          : undefined;

      const actualReturnPct =
        matched && matched.invested > 0
          ? roundMoney(percentMoney(matched.current - matched.invested, matched.invested))
          : null;

      return {
        ...entry,
        matched_holding: matched || null,
        actual_return_pct: actualReturnPct,
        variance_vs_expected_pct:
          actualReturnPct !== null
            ? roundMoney(actualReturnPct - Number(entry.expected_annual_return_pct || 0))
            : null,
      };
    });

    return apiSuccess({ entries: enriched }, undefined, 200, req);
  },
});

export const POST = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true, keyPrefix: "journal_post" },
  idempotent: true,
  schema: JournalCreateSchema,
  handler: async ({ userId, body, req }) => {
    const { data, error } = await supabaseAdmin
      .from("investment_journal_entries")
      .insert({ ...body, user_id: userId! })
      .select("*")
      .single();
    if (error) {
      return apiError("Failed to create investment journal entry.", "DATABASE_ERROR", 500, undefined, req);
    }
    return apiSuccess({ entry: data }, undefined, 201, req);
  },
});

export const PATCH = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true, keyPrefix: "journal_patch" },
  schema: JournalPatchSchema,
  handler: async ({ userId, body, req }) => {
    const { id, ...patch } = body;
    const { data, error } = await supabaseAdmin
      .from("investment_journal_entries")
      .update({ ...patch, updated_at: new Date().toISOString() })
      .eq("id", id)
      .eq("user_id", userId!)
      .select("*")
      .maybeSingle();
    if (error) {
      return apiError("Failed to update investment journal entry.", "DATABASE_ERROR", 500, undefined, req);
    }
    if (!data) {
      return apiError("Investment journal entry not found.", "NOT_FOUND", 404, undefined, req);
    }
    return apiSuccess({ entry: data }, undefined, 200, req);
  },
});

export const DELETE = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true, keyPrefix: "journal_delete" },
  handler: async ({ userId, query, req }) => {
    const id = query.get("id");
    if (!id || !isValidUuid(id)) {
      return apiError("Valid UUID id is required.", "VALIDATION_ERROR", 400, undefined, req);
    }
    const { error } = await supabaseAdmin
      .from("investment_journal_entries")
      .delete()
      .eq("id", id)
      .eq("user_id", userId!);
    if (error) {
      return apiError("Failed to delete investment journal entry.", "DATABASE_ERROR", 500, undefined, req);
    }
    return apiSuccess({ deleted: true, id }, undefined, 200, req);
  },
});
