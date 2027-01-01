import { z } from "zod";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiError, apiSuccess } from "@/utils/apiResponse";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { isMissingRelationError } from "@/utils/supabaseErrors";
import { logger } from "@/utils/logger";
import { mulMoney, roundMoney } from "@/utils/money";
import {
  computeBullionHoldingValuation,
  fetchBatchStockQuotes,
  fetchLiveBullionRates,
  resolveStockUnitPrice,
} from "@/lib/backend/marketValuation";
import {
  ALLOCATION_CATEGORIES,
  computeAllocationAnalysis,
  computeGeographyExposure,
  computeSipPlanSummary,
  inferHoldingRegion,
  isCommodityFundName,
  isDebtMutualFundName,
  normalizeTargetAllocation,
  validateTargetAllocationSum,
  type AllocationCategory,
  type NormalizedHolding,
  type SipPlanItem,
} from "@/utils/allocationEngine";
import { readPortfolioPreferences, writePortfolioPreferences } from "@/lib/backend/userPreferences";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";

const SipItemSchema = z.object({
  id: z.string().trim().min(1).max(80),
  name: z.string().trim().min(1).max(160),
  holdingId: z.string().trim().max(80).nullable().optional(),
  category: z.enum([
    "Equity",
    "Debt",
    "Real Estate",
    "Commodities",
    "Cash & Savings",
    "Crypto",
    "Alternatives",
    "Other",
  ]),
  monthlyAmount: z.number().finite().positive().max(100_000_000),
  currency: z.literal("INR").default("INR"),
});

const PutAllocationSchema = z.object({
  targetAllocation: z.record(z.string(), z.number().finite().min(0).max(100)).optional(),
  subTargets: z.record(z.string(), z.record(z.string(), z.number().finite().min(0).max(100))).optional(),
  sipBudget: z.number().finite().min(0).max(100_000_000).optional(),
  sipPlan: z.array(SipItemSchema).max(100).optional(),
});

async function fetchPortfolioSlice<T>(
  sourceName: string,
  options: { optionalTable: boolean; missingSources: string[]; userId: string },
  queryFn: () => PromiseLike<{ data?: T[] | null; error?: { code?: string | null; message?: string | null } | null }>
): Promise<T[]> {
  const res = await queryFn();
  if (res?.error) {
    if (options.optionalTable && isMissingRelationError(res.error)) {
      options.missingSources.push(sourceName);
      return [];
    }
    logger.error(`Allocation slice query failed for ${sourceName}`, "AllocationAPI", res.error, {
      userId: options.userId,
      sourceName,
    });
    throw new Error(`Failed to load ${sourceName} holdings.`);
  }
  return Array.isArray(res?.data) ? res.data : [];
}

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60, keyPrefix: "allocation_get" },
  handler: async ({ userId, req }) => {
    const missingSources: string[] = [];
    let accounts;
    let stocks;
    let mutualFunds;
    let bonds;
    let bullion;
    let fixedDeposits;
    let realEstate;
    let retirement;
    let vehicles;
    let prefsRes;

    try {
      [
        accounts,
        stocks,
        mutualFunds,
        bonds,
        bullion,
        fixedDeposits,
        realEstate,
        retirement,
        vehicles,
        prefsRes,
      ] = await Promise.all([
        fetchPortfolioSlice(
          "accounts",
          { optionalTable: false, missingSources, userId: userId! },
          () =>
            supabaseAdmin
              .from("accounts")
              .select("id, name, type, balance, classification")
              .eq("user_id", userId!)
        ),
        fetchPortfolioSlice(
          "stock_holdings",
          { optionalTable: false, missingSources, userId: userId! },
          () =>
            supabaseAdmin
              .from("stock_holdings")
              .select("id, symbol, company_name, exchange, quantity, avg_buy_price")
              .eq("user_id", userId!)
        ),
        fetchPortfolioSlice(
          "mutual_fund_holdings",
          { optionalTable: false, missingSources, userId: userId! },
          () =>
            supabaseAdmin
              .from("mutual_fund_holdings")
              .select("id, scheme_code, scheme_name, category, units, current_nav, avg_nav, invested_amount")
              .eq("user_id", userId!)
        ),
        fetchPortfolioSlice(
          "bond_holdings",
          { optionalTable: false, missingSources, userId: userId! },
          () =>
            supabaseAdmin
              .from("bond_holdings")
              .select("id, name, bond_type, quantity, current_price, avg_buy_price, face_value, invested_amount")
              .eq("user_id", userId!)
        ),
        fetchPortfolioSlice(
          "bullion_holdings",
          { optionalTable: false, missingSources, userId: userId! },
          () =>
            supabaseAdmin
              .from("bullion_holdings")
              .select("id, metal, purity, purity_percentage, weight_grams, quantity, total_buy_price")
              .eq("user_id", userId!)
        ),
        fetchPortfolioSlice(
          "fixed_deposits",
          { optionalTable: true, missingSources, userId: userId! },
          () =>
            supabaseAdmin
              .from("fixed_deposits")
              .select("id, bank_name, principal_amount, linked_account_id, status")
              .eq("user_id", userId!)
        ),
        fetchPortfolioSlice(
          "real_estate_properties",
          { optionalTable: true, missingSources, userId: userId! },
          () =>
            supabaseAdmin
              .from("real_estate_properties")
              .select("id, name, property_type, current_valuation, purchase_cost")
              .eq("user_id", userId!)
        ),
        fetchPortfolioSlice(
          "retirement_accounts",
          { optionalTable: true, missingSources, userId: userId! },
          () =>
            supabaseAdmin
              .from("retirement_accounts")
              .select("id, account_name, scheme_type, current_balance")
              .eq("user_id", userId!)
        ),
        fetchPortfolioSlice(
          "vehicles",
          { optionalTable: true, missingSources, userId: userId! },
          () =>
            supabaseAdmin
              .from("vehicles")
              .select("id, name, current_estimated_value")
              .eq("user_id", userId!)
        ),
        readPortfolioPreferences(userId!),
      ]);
    } catch (err) {
      logger.error("Allocation GET aborted due to database read failure", "AllocationAPI", err, {
        userId,
      });
      return apiError(
        "Unable to load complete portfolio holdings from the database.",
        "DATABASE_ERROR",
        500,
        undefined,
        req
      );
    }

    const [stockQuotesRes, bullionRatesRes] = await Promise.all([
      stocks.length > 0
        ? fetchBatchStockQuotes(
            stocks.map((s) => ({ symbol: String(s.symbol || ""), exchange: s.exchange })),
            { forceRefresh: false }
          )
        : Promise.resolve({ quotes: {} }),
      bullion.length > 0
        ? fetchLiveBullionRates({ forceRefresh: false, allowEmergencyFallback: false })
        : Promise.resolve({ rates: null }),
    ]);

    const holdings: NormalizedHolding[] = [];
    const staleOrFallbackHoldings: Array<{
      id: string;
      name: string;
      status: "STALE_QUOTE" | "COST_BASIS_FALLBACK" | "UNAVAILABLE";
      source: string;
    }> = [];
    const marketDataWarnings: string[] = [];

    for (const acc of accounts) {
      const isLiab = acc.classification === "liability" || /credit|loan/i.test(acc.type || "");
      const bal = roundMoney(Number(acc.balance) || 0);
      const effectiveVal = isLiab ? (bal < 0 ? Math.abs(bal) : 0) : Math.max(0, bal);
      if (effectiveVal <= 0) continue;
      holdings.push({
        id: `acc-${acc.id}`,
        name: acc.name,
        category: "Cash & Savings",
        subType: acc.type || "Bank & Cash",
        currentValue: effectiveVal,
        investedValue: effectiveVal,
        region: "India",
        currency: "INR",
        isEquityLike: false,
        sourceTab: "accounts",
      });
    }

    for (const s of stocks) {
      const qty = Number(s.quantity) || 0;
      if (qty <= 0) continue;
      const resolved = resolveStockUnitPrice(s, stockQuotesRes.quotes);
      const currentValue = roundMoney(mulMoney(qty, resolved.unitPrice));
      const investedValue = roundMoney(mulMoney(qty, Number(s.avg_buy_price) || 0));
      const displayName = s.company_name ? `${s.company_name} (${s.symbol})` : s.symbol;
      const valuationStatus: NormalizedHolding["valuationStatus"] =
        resolved.unitPrice <= 0
          ? "UNAVAILABLE"
          : resolved.source === "cost_basis"
            ? "COST_BASIS_FALLBACK"
            : resolved.isFallback
              ? "STALE_QUOTE"
              : resolved.source === "explicit"
                ? "EXPLICIT"
                : "LIVE";
      if (valuationStatus === "COST_BASIS_FALLBACK" || valuationStatus === "STALE_QUOTE" || valuationStatus === "UNAVAILABLE") {
        staleOrFallbackHoldings.push({
          id: `stk-${s.id}`,
          name: displayName,
          status: valuationStatus,
          source: resolved.source,
        });
      }
      holdings.push({
        id: `stk-${s.id}`,
        name: displayName,
        category: "Equity",
        subType: /bees|etf|nifty|sensex/i.test(displayName) ? "Index / ETF" : "Direct Stock",
        currentValue,
        investedValue,
        region: inferHoldingRegion(displayName, s.exchange),
        currency: "INR",
        isEquityLike: true,
        sourceTab: "stocks",
        valuationStatus,
        valuationSource: resolved.source,
      });
    }

    for (const mf of mutualFunds) {
      const units = Number(mf.units) || 0;
      if (units <= 0) continue;
      const hasLiveNav = Number(mf.current_nav) > 0;
      const nav = hasLiveNav ? Number(mf.current_nav) : Number(mf.avg_nav) || 0;
      const currentValue = roundMoney(mulMoney(units, nav));
      const investedValue = roundMoney(Number(mf.invested_amount) || mulMoney(units, Number(mf.avg_nav) || 0));
      const name = mf.scheme_name || `Scheme ${mf.scheme_code}`;
      const isDebt = isDebtMutualFundName(name, mf.category);
      const isCommodity = isCommodityFundName(name, mf.category);
      const region = inferHoldingRegion(name);

      let category: AllocationCategory = "Equity";
      let subType = region !== "India" ? "International Equity" : "Equity Mutual Fund";
      if (isCommodity) {
        category = "Commodities";
        subType = "Gold ETF / SGB";
      } else if (isDebt) {
        category = "Debt";
        subType = "Debt Mutual Fund";
      } else if (/nifty|sensex|index/i.test(name)) {
        subType = region !== "India" ? "International Equity" : "Index / ETF";
      }

      const mfValuationStatus: NormalizedHolding["valuationStatus"] =
        currentValue <= 0 ? "UNAVAILABLE" : hasLiveNav ? "LIVE" : "COST_BASIS_FALLBACK";
      if (mfValuationStatus === "COST_BASIS_FALLBACK" || mfValuationStatus === "UNAVAILABLE") {
        staleOrFallbackHoldings.push({
          id: `mf-${mf.id}`,
          name,
          status: mfValuationStatus,
          source: hasLiveNav ? "live" : "avg_nav",
        });
      }

      holdings.push({
        id: `mf-${mf.id}`,
        name,
        category,
        subType,
        currentValue,
        investedValue,
        region,
        currency: "INR",
        isEquityLike: category === "Equity",
        sourceTab: "mutual-funds",
        valuationStatus: mfValuationStatus,
        valuationSource: hasLiveNav ? "live" : "avg_nav",
      });
    }

    for (const b of bonds) {
      const qty = Number(b.quantity ?? 1);
      if (qty <= 0) continue;
      const hasMarketPrice = Number(b.current_price) > 0;
      const unitPrice =
        Number(b.current_price) ||
        Number(b.avg_buy_price) ||
        Number(b.face_value) ||
        1000;
      const currentValue = roundMoney(mulMoney(qty, unitPrice));
      const investedValue = roundMoney(Number(b.invested_amount) || currentValue);
      const isSgb = /sgb|sovereign\s*gold/i.test(`${b.name || ""} ${b.bond_type || ""}`);
      const bondValuationStatus: NormalizedHolding["valuationStatus"] = hasMarketPrice ? "LIVE" : "COST_BASIS_FALLBACK";
      if (!hasMarketPrice) {
        staleOrFallbackHoldings.push({
          id: `bond-${b.id}`,
          name: b.name || "Bond Holding",
          status: "COST_BASIS_FALLBACK",
          source: Number(b.avg_buy_price) > 0 ? "avg_buy_price" : "face_value",
        });
      }
      holdings.push({
        id: `bond-${b.id}`,
        name: b.name || "Bond Holding",
        category: isSgb ? "Commodities" : "Debt",
        subType: isSgb ? "Gold ETF / SGB" : "Bonds & SGB",
        currentValue,
        investedValue,
        region: "India",
        currency: "INR",
        isEquityLike: false,
        sourceTab: "bonds",
        valuationStatus: bondValuationStatus,
        valuationSource: hasMarketPrice ? "live" : "cost_basis",
      });
    }

    for (const bul of bullion) {
      const val = computeBullionHoldingValuation(bul, bullionRatesRes.rates);
      const isSilver = /silver/i.test(bul.metal || "");
      const bulName = `${bul.metal || "Gold"} (${bul.purity || "24K"})`;
      const bulValuationStatus: NormalizedHolding["valuationStatus"] =
        val.currentValue <= 0
          ? "UNAVAILABLE"
          : val.source === "cost_basis"
            ? "COST_BASIS_FALLBACK"
            : val.isFallback
              ? "STALE_QUOTE"
              : val.source === "explicit"
                ? "EXPLICIT"
                : "LIVE";
      if (bulValuationStatus === "COST_BASIS_FALLBACK" || bulValuationStatus === "STALE_QUOTE" || bulValuationStatus === "UNAVAILABLE") {
        staleOrFallbackHoldings.push({
          id: `bul-${bul.id}`,
          name: bulName,
          status: bulValuationStatus,
          source: val.source,
        });
      }
      if (val.currentValue <= 0 && bulValuationStatus !== "UNAVAILABLE") continue;
      holdings.push({
        id: `bul-${bul.id}`,
        name: bulName,
        category: "Commodities",
        subType: isSilver ? "Silver" : "Physical Gold",
        currentValue: roundMoney(val.currentValue),
        investedValue: roundMoney(Number(bul.total_buy_price) || val.currentValue),
        region: "India",
        currency: "INR",
        isEquityLike: false,
        sourceTab: "gold-silver",
        valuationStatus: bulValuationStatus,
        valuationSource: val.source,
      });
    }

    for (const fd of fixedDeposits) {
      if (fd.linked_account_id) continue;
      if (String(fd.status || "ACTIVE").toUpperCase() !== "ACTIVE") continue;
      const val = roundMoney(Number(fd.principal_amount) || 0);
      if (val <= 0) continue;
      holdings.push({
        id: `fd-${fd.id}`,
        name: `${fd.bank_name || "Bank"} Fixed Deposit`,
        category: "Debt",
        subType: "Fixed Deposit",
        currentValue: val,
        investedValue: val,
        region: "India",
        currency: "INR",
        isEquityLike: false,
        sourceTab: "bonds",
      });
    }

    for (const re of realEstate) {
      const val = roundMoney(Number(re.current_valuation) || 0);
      if (val <= 0) continue;
      const pType = String(re.property_type || "RESIDENTIAL").toUpperCase();
      const subType =
        pType === "COMMERCIAL"
          ? "Commercial Property"
          : pType === "LAND"
          ? "Land / Plot"
          : pType === "REIT_PHYSICAL"
          ? "REIT"
          : "Residential Property";
      holdings.push({
        id: `re-${re.id}`,
        name: re.name,
        category: "Real Estate",
        subType,
        currentValue: val,
        investedValue: roundMoney(Number(re.purchase_cost) || val),
        region: "India",
        currency: "INR",
        isEquityLike: false,
        sourceTab: "wealth-vault",
      });
    }

    for (const ret of retirement) {
      const val = roundMoney(Number(ret.current_balance) || 0);
      if (val <= 0) continue;
      holdings.push({
        id: `ret-${ret.id}`,
        name: `${ret.account_name} (${ret.scheme_type || "EPF"})`,
        category: "Debt",
        subType: "EPF / PPF / NPS",
        currentValue: val,
        investedValue: val,
        region: "India",
        currency: "INR",
        isEquityLike: false,
        sourceTab: "wealth-vault",
      });
    }

    for (const veh of vehicles) {
      const val = roundMoney(Number(veh.current_estimated_value) || 0);
      if (val <= 0) continue;
      holdings.push({
        id: `veh-${veh.id}`,
        name: veh.name || "Vehicle Asset",
        category: "Other",
        subType: "Vehicles",
        currentValue: val,
        investedValue: val,
        region: "India",
        currency: "INR",
        isEquityLike: false,
        sourceTab: "accounts",
      });
    }

    const unavailableCount = staleOrFallbackHoldings.filter((h) => h.status === "UNAVAILABLE").length;
    const costFallbackCount = staleOrFallbackHoldings.filter((h) => h.status === "COST_BASIS_FALLBACK").length;
    const staleQuoteCount = staleOrFallbackHoldings.filter((h) => h.status === "STALE_QUOTE").length;
    if (unavailableCount > 0) {
      marketDataWarnings.push(`${unavailableCount} holding(s) have no live market quote or cost basis.`);
    }
    if (costFallbackCount > 0) {
      marketDataWarnings.push(`${costFallbackCount} holding(s) fell back to purchase cost basis because live market quotes were unavailable.`);
    }
    if (staleQuoteCount > 0) {
      marketDataWarnings.push(`${staleQuoteCount} holding(s) used cached stale market quotes.`);
    }

    const { prefs } = prefsRes;
    const analysis = computeAllocationAnalysis(holdings, prefs.targetAllocation, prefs.subTargets);
    const geographyAll = computeGeographyExposure(holdings, "all");
    const geographyEquity = computeGeographyExposure(holdings, "equity");
    const sipSummary = computeSipPlanSummary(prefs.sipPlan, prefs.sipBudget);

    return apiSuccess(
      {
        holdings: holdings.sort((a, b) => b.currentValue - a.currentValue),
        targetAllocation: prefs.targetAllocation,
        subTargets: prefs.subTargets,
        analysis,
        geography: {
          all: geographyAll,
          equity: geographyEquity,
        },
        sipPlan: sipSummary,
        dataQuality: {
          incomplete: missingSources.length > 0,
          missingSources,
          valuationStatus:
            unavailableCount > 0
              ? "PARTIAL_UNAVAILABLE"
              : staleOrFallbackHoldings.length > 0
                ? "STALE_OR_FALLBACK"
                : "VERIFIED_LIVE",
          staleOrFallbackCount: staleOrFallbackHoldings.length,
          staleOrFallbackHoldings,
          marketDataWarnings,
        },
      },
      undefined,
      200,
      req
    );
  },
});

export const PUT = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true, keyPrefix: "allocation_put" },
  schema: PutAllocationSchema,
  handler: async ({ userId, body, req }) => {
    const patch: {
      targetAllocation?: Record<AllocationCategory, number>;
      subTargets?: Record<string, Record<string, number>>;
      sipBudget?: number;
      sipPlan?: SipPlanItem[];
    } = {};

    if (body.targetAllocation) {
      const normalized = normalizeTargetAllocation(body.targetAllocation);
      const check = validateTargetAllocationSum(normalized);
      if (!check.valid) {
        return apiError(
          `Target allocation percentages must sum to 100% (currently ${check.total}%).`,
          "VALIDATION_ERROR",
          400,
          undefined,
          req
        );
      }
      patch.targetAllocation = normalized;
    }

    if (body.subTargets !== undefined) {
      const validCats = new Set<string>(ALLOCATION_CATEGORIES);
      const cleanSub: Record<string, Record<string, number>> = {};
      for (const [k, v] of Object.entries(body.subTargets)) {
        if (validCats.has(k)) cleanSub[k] = v;
      }
      patch.subTargets = cleanSub;
    }

    if (body.sipBudget !== undefined) {
      patch.sipBudget = roundMoney(body.sipBudget);
    }

    if (body.sipPlan !== undefined) {
      patch.sipPlan = body.sipPlan as SipPlanItem[];
    }

    const res = await writePortfolioPreferences(userId!, patch);
    await invalidateUserCaches(userId!, ["ANALYTICS", "PORTFOLIO"]);
    return apiSuccess({ preferences: res.prefs, persisted: res.persisted }, undefined, 200, req);
  },
});
