import { supabaseAdmin } from "@/utils/supabase/admin";
import { getCachedData, setCachedData, getUserCacheKey } from "@/utils/redis";
import { coalesceInFlight, getUserCacheVersion } from "@/utils/coalesce";
import { getCurrentMonthYear, formatMonthDisplay, getLocalDateString } from "@/utils/monthUtils";
import { apiSuccess, apiError } from "@/utils/apiResponse";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { getMonthBounds, parseMonthParam, fetchAllPagedRows } from "@/lib/backend/queryParams";
import { normalizeCategoryName } from "@/utils/budgetUtils";
import { expandExpenseCategoryAllocations, getSignedNetExpenseAmount, type ExpenseSemanticInput } from "@/utils/transactionSemantics";
import { isTransferOrExcludedExpense, isTransferOrExcludedIncome } from "@/utils/expenseFilter";
import { isMissingRelationError } from "@/utils/supabaseErrors";
import { logger } from "@/utils/logger";
import {
  computeBullionHoldingValuation,
  fetchBatchStockQuotes,
  fetchLiveBullionRates,
  fetchLiveUsdInrRate,
  resolveStockUnitPrice,
} from "@/lib/backend/marketValuation";
import {
  addMoney,
  subMoney,
  mulMoney,
  divMoney,
  sumMoney,
  roundMoney,
  percentMoney,
} from "@/utils/money";

export interface AnalyticsSummary {
  portfolio: {
    totalAssets: number;
    totalLiabilities: number;
    netWorth: number;
    accountsCount: number;
    currency: "INR";
    breakdown?: {
      liquidCash: number;
      stocks: number;
      mutualFunds: number;
      bonds: number;
      bullion: number;
      realEstate?: number;
      retirement?: number;
      totalInvestments: number;
    };
  };
  truthMetadata?: {
    methodologyVersion: string;
    calculationTimestamp: string;
    dataQualityClassification: "VERIFIED" | "ESTIMATED" | "INCOMPLETE" | "STALE";
    incompleteData: boolean;
    degradedSources: string[];
    sourceAvailability: Record<string, "AVAILABLE" | "MISSING_TABLE" | "ERROR" | "UNSPECIFIED">;
    reconciliation: {
      verified: boolean;
      netWorthIdentityDelta: number;
    };
    freshness: {
      computedAt: string;
      stocksLive: boolean;
      bullionLive: boolean;
      fxLive: boolean;
      fxSource: string;
    };
    staleWarnings: string[];
  };
  usdPortfolio: {
    cryptoUsd: number;
    assetsCount: number;
    currency: "USD";
  };
  usdInrRate?: number | null;
  fxAvailable?: boolean;
  valuationMetadata?: {
    stocksLive: boolean;
    bullionLive: boolean;
    fxLive: boolean;
    fxAvailable: boolean;
    fxSource: string;
    isPartialFallback: boolean;
  };
  netWorthHistory?: Array<{
    date: string;
    netWorth: number;
    totalAssets: number;
    totalLiabilities: number;
  }>;
  monthlyCashFlow: {
    month: string;
    monthName: string;
    totalIncome: number;
    totalExpense: number;
    netSavings: number;
    savingsRatePercent: number;
  };
  velocity: {
    daysInMonth: number;
    dayOfMonth: number;
    dailyAverageSpend: number;
    projectedMonthEndExpense: number;
  };
  categoryBreakdown: Array<{
    category: string;
    amount: number;
    percentage: number;
    count: number;
  }>;
  budgetStatus: Array<{
    category: string;
    budgeted: number;
    spent: number;
    remaining: number;
    percent: number;
    isOverBudget: boolean;
  }>;
  accounts: Array<{
    id: string;
    name: string;
    type: string;
    classification: "asset" | "liability";
    balance: number;
    last_four: string | null;
  }>;
}

export const GET = createApiRoute({
  rateLimit: { limit: 90, windowSeconds: 60, keyPrefix: "analytics" },
  handler: async ({ userId, query, req }) => {
    const rawMonth = query.get("month");
    const monthCheck = parseMonthParam(rawMonth);
    if (!monthCheck.valid) {
      return apiError("Invalid month format. Expected YYYY-MM.", "VALIDATION_ERROR", 400, undefined, req);
    }
    const targetMonth = monthCheck.value || getCurrentMonthYear();
    const bypassCache = query.get("refresh") === "true";

    const cacheVer = await getUserCacheVersion(userId!, "analytics");
    const cacheKey = getUserCacheKey(userId!, `analytics:v${cacheVer}:${targetMonth}`);
    const legacyCacheKey = getUserCacheKey(userId!, `analytics:${targetMonth}`);

    // 1. Check Redis Cache
    if (!bypassCache) {
      try {
        const cached = await getCachedData<AnalyticsSummary>(cacheKey);
        if (cached) {
          return apiSuccess(cached, { cached: true, month: targetMonth }, 200, req);
        }
      } catch {}
    }

    try {
      const { summary, isCurrentMonth, incompleteData, persistSnapshot } = await coalesceInFlight(
        bypassCache ? `${cacheKey}:refresh` : cacheKey,
        async () => {
          const { start: monthStart, end: monthEnd, lastDay: lastDayNum } = getMonthBounds(targetMonth);

      const now = new Date();
      const istToday = getLocalDateString(now, "Asia/Kolkata");
      const isCurrentMonth = targetMonth === getCurrentMonthYear(now);
      const currentDay = isCurrentMonth ? Number(istToday.slice(8, 10)) : lastDayNum;

      // Parallel fetch: Accounts, Monthly Expenses, Monthly Income, Budgets, Investments, Wealth Vault, and Snapshots
      type OptionalSourceStatus = "AVAILABLE" | "MISSING_TABLE" | "ERROR" | "UNSPECIFIED";
      const fetchOptionalSource = async <T,>(
        fn: () => PromiseLike<{ data?: T[] | null; error?: { code?: string | null; message?: string | null } | null } | undefined>
      ): Promise<{ rows: T[]; status: OptionalSourceStatus; errorMessage?: string }> => {
        try {
          const res = await fn();
          if (res === undefined || res === null) {
            return { rows: [], status: "UNSPECIFIED" };
          }
          if (res.error) {
            if (isMissingRelationError(res.error)) {
              return { rows: [], status: "MISSING_TABLE" };
            }
            return {
              rows: [],
              status: "ERROR",
              errorMessage: res.error.message || "Database source query failed",
            };
          }
          return { rows: Array.isArray(res.data) ? res.data : [], status: "AVAILABLE" };
        } catch (err: unknown) {
          return {
            rows: [],
            status: "ERROR",
            errorMessage: err instanceof Error ? err.message : String(err),
          };
        }
      };

      const [
        accountsRes,
        expensesRes,
        incomeRes,
        budgetsRes,
        stocksRes,
        mfRes,
        bondsRes,
        bullionRes,
        cryptoRes,
        snapshotsRes,
        realEstateResult,
        retirementResult,
      ] = await Promise.all([
        supabaseAdmin
          .from("accounts")
          .select("id, name, type, classification, balance, last_four")
          .eq("user_id", userId!),
        fetchAllPagedRows<ExpenseSemanticInput & {
          id: string;
          expense_date?: string | null;
        }>(() =>
          supabaseAdmin
            .from("expenses")
            .select("id, amount, category, expense_date, title, notes, tags, transaction_type, transfer_id")
            .eq("user_id", userId!)
            .gte("expense_date", monthStart)
            .lte("expense_date", monthEnd)
            .order("expense_date", { ascending: false })
            .order("id", { ascending: false })
        ),
        fetchAllPagedRows<{
          id: string;
          amount: number | string;
          category?: string | null;
          received_date?: string | null;
          transaction_type?: string | null;
          transfer_id?: string | null;
        }>(() =>
          supabaseAdmin
            .from("income")
            .select("id, amount, category, received_date, transaction_type, transfer_id")
            .eq("user_id", userId!)
            .gte("received_date", monthStart)
            .lte("received_date", monthEnd)
            .order("received_date", { ascending: false })
            .order("id", { ascending: false })
        ),
        supabaseAdmin
          .from("budgets")
          .select("category, amount")
          .eq("user_id", userId!)
          .eq("month_year", targetMonth),
        supabaseAdmin
          .from("stock_holdings")
          .select("symbol, exchange, quantity, avg_buy_price")
          .eq("user_id", userId!),
        supabaseAdmin
          .from("mutual_fund_holdings")
          .select("units, current_nav, avg_nav, invested_amount")
          .eq("user_id", userId!),
        supabaseAdmin
          .from("bond_holdings")
          .select("quantity, avg_buy_price, invested_amount, current_price, face_value")
          .eq("user_id", userId!),
        supabaseAdmin
          .from("bullion_holdings")
          .select("metal, purity, purity_percentage, weight_grams, quantity, total_buy_price")
          .eq("user_id", userId!),
        supabaseAdmin
          .from("crypto_holdings")
          .select("asset, total_value_usd")
          .eq("user_id", userId!),
        (async () => {
          try {
            const baseSnapQuery = supabaseAdmin
              .from("net_worth_snapshots")
              .select("snapshot_date, net_worth, total_assets, total_liabilities")
              .eq("user_id", userId!)
              .order("snapshot_date", { ascending: false });
            const snapQuery =
              typeof (baseSnapQuery as unknown as { limit?: (n: number) => typeof baseSnapQuery }).limit === "function"
                ? (baseSnapQuery as unknown as { limit: (n: number) => typeof baseSnapQuery }).limit(90)
                : baseSnapQuery;
            const res = await snapQuery;
            if (Array.isArray(res?.data)) {
              return { ...res, data: [...res.data].reverse() };
            }
            return res;
          } catch (err: unknown) {
            return { data: [], error: { message: err instanceof Error ? err.message : String(err) } };
          }
        })(),
        fetchOptionalSource<{
          current_valuation?: number;
          outstanding_loan?: number;
          linked_loan_account_id?: string | null;
        }>(() =>
          supabaseAdmin
            .from("real_estate_properties")
            .select("current_valuation, outstanding_loan, linked_loan_account_id")
            .eq("user_id", userId!)
        ),
        fetchOptionalSource<{ current_balance?: number }>(() =>
          supabaseAdmin
            .from("retirement_accounts")
            .select("current_balance")
            .eq("user_id", userId!)
        ),
      ]);

      if (accountsRes.error) throw accountsRes.error;
      if (expensesRes.error) throw expensesRes.error;
      if (incomeRes.error) throw incomeRes.error;
      if (budgetsRes.error) throw budgetsRes.error;
      if (stocksRes?.error) throw stocksRes.error;
      if (mfRes?.error) throw mfRes.error;
      if (bondsRes?.error) throw bondsRes.error;
      if (bullionRes?.error) throw bullionRes.error;
      if (cryptoRes?.error) throw cryptoRes.error;

      // Live market pricing lookup (gracefully falls back to cost basis when offline or in test mode)
      const rawStocks = (stocksRes?.data || []) as Array<{
        symbol?: string;
        exchange?: string | null;
        quantity?: number;
        avg_buy_price?: number;
        current_price?: number;
      }>;
      const rawBullion = (bullionRes?.data || []) as Array<{
        metal?: string;
        purity?: string | null;
        purity_percentage?: number | null;
        weight_grams?: number;
        quantity?: number;
        total_buy_price?: number;
        current_rate_per_gram?: number;
      }>;

      const [stockQuotesRes, bullionRatesRes, fxRateRes] = await Promise.all([
        rawStocks.length > 0
          ? fetchBatchStockQuotes(
              rawStocks.map((s) => ({ symbol: String(s.symbol || ""), exchange: s.exchange })),
              { forceRefresh: bypassCache }
            )
          : Promise.resolve({ quotes: {}, cachedCount: 0, fetchedCount: 0, anyFallback: false }),
        rawBullion.length > 0
          ? fetchLiveBullionRates({ forceRefresh: bypassCache, allowEmergencyFallback: false })
          : Promise.resolve({ rates: null, cached: false, source: "unavailable" as const, isFallback: true }),
        fetchLiveUsdInrRate({ forceRefresh: bypassCache }),
      ]);

      // 1. Portfolio calculations using Decimal-precision arithmetic
      const rawAccounts = accountsRes.data || [];
      let liquidAssets = 0;
      let totalLiabilities = 0;

      const mappedAccounts = rawAccounts.map((a) => {
        const bal = roundMoney(a.balance);
        const isLiab = a.classification === "liability" || /credit|loan/i.test(a.type);
        if (isLiab) {
          if (bal >= 0) {
            totalLiabilities = addMoney(totalLiabilities, bal);
          } else {
            // Overpaid credit card / negative liability balance represents a credit surplus
            liquidAssets = addMoney(liquidAssets, Math.abs(bal));
          }
        } else {
          liquidAssets = addMoney(liquidAssets, bal);
        }
        return {
          id: a.id,
          name: a.name,
          type: a.type,
          classification: (isLiab ? "liability" : "asset") as "asset" | "liability",
          balance: bal,
          last_four: a.last_four || null,
        };
      });

      // Investments valuation (Accurate Real-Time Market Valuation with Decimal precision)
      let stocksValuation = 0;
      let stocksAnyFallback = false;
      if (rawStocks.length > 0) {
        stocksValuation = sumMoney(
          rawStocks.map((s) => {
            const qty = Number(s.quantity) || 0;
            if (qty <= 0) return 0;
            const resolved = resolveStockUnitPrice(s, stockQuotesRes.quotes);
            if (resolved.isFallback) stocksAnyFallback = true;
            return mulMoney(qty, resolved.unitPrice);
          })
        );
      }

      let mfValuation = 0;
      if (mfRes?.data) {
        mfValuation = sumMoney(
          mfRes.data.map((m) => {
            const units = Number(m.units) || 0;
            if (units <= 0) return 0;
            const nav = m.current_nav || m.avg_nav || 0;
            const val = mulMoney(units, nav);
            return val > 0 ? val : (m.invested_amount || 0);
          })
        );
      }

      let bondsValuation = 0;
      if (bondsRes?.data) {
        bondsValuation = sumMoney(
          bondsRes.data.map((b) => {
            const qty = Number(b.quantity) || 0;
            if (qty <= 0) return 0;
            const p = b.current_price || b.avg_buy_price || b.face_value || 1000;
            const val = mulMoney(qty, p);
            return val > 0 ? val : (b.invested_amount || 0);
          })
        );
      }

      let bullionValuation = 0;
      let bullionAnyFallback = false;
      if (rawBullion.length > 0) {
        bullionValuation = sumMoney(
          rawBullion.map((bul) => {
            const val = computeBullionHoldingValuation(bul, bullionRatesRes.rates);
            if (val.isFallback && val.currentValue > 0) bullionAnyFallback = true;
            return val.currentValue;
          })
        );
      }

      // Strict Currency Separation: Crypto holdings remain strictly USD and are never converted/mixed into INR totals.
      const cryptoUsdTotal = cryptoRes?.data
        ? sumMoney(cryptoRes.data.map((c) => c.total_value_usd || 0))
        : 0;
      const cryptoAssetsCount = cryptoRes?.data?.length || 0;

      const realEstateRows = realEstateResult.rows;
      const retirementRows = retirementResult.rows;

      const realEstateValuation = sumMoney(
        realEstateRows.map((p) => Math.max(0, roundMoney(p.current_valuation || 0)))
      );
      const unlinkedPropertyLoans = sumMoney(
        realEstateRows
          .filter((p) => !p.linked_loan_account_id)
          .map((p) => Math.max(0, roundMoney(p.outstanding_loan || 0)))
      );
      const retirementCorpus = sumMoney(
        retirementRows.map((r) => Math.max(0, roundMoney(r.current_balance || 0)))
      );

      totalLiabilities = addMoney(totalLiabilities, unlinkedPropertyLoans);

      const investmentsTotal = sumMoney([
        stocksValuation,
        mfValuation,
        bondsValuation,
        bullionValuation,
      ]);

      const totalAssets = addMoney(
        addMoney(liquidAssets, investmentsTotal),
        addMoney(realEstateValuation, retirementCorpus)
      );
      const netWorth = subMoney(totalAssets, totalLiabilities);
      const netWorthIdentityDelta = subMoney(netWorth, subMoney(totalAssets, totalLiabilities));

      const staleWarnings: string[] = [];
      const degradedSources: string[] = [];

      if (realEstateResult.status === "ERROR") {
        degradedSources.push("real_estate_properties");
        staleWarnings.push(
          `Real estate holdings could not be loaded (${realEstateResult.errorMessage || "query error"}); property valuation excluded from Net Worth.`
        );
      } else if (realEstateResult.status === "MISSING_TABLE") {
        degradedSources.push("real_estate_properties");
        staleWarnings.push("Real estate holdings table unavailable; apply pending migrations for complete Wealth Vault net worth.");
      }

      if (retirementResult.status === "ERROR") {
        degradedSources.push("retirement_accounts");
        staleWarnings.push(
          `Retirement accounts could not be loaded (${retirementResult.errorMessage || "query error"}); EPF/PPF/NPS corpus excluded from Net Worth.`
        );
      } else if (retirementResult.status === "MISSING_TABLE") {
        degradedSources.push("retirement_accounts");
        staleWarnings.push("Retirement accounts table unavailable; apply pending migrations for complete Wealth Vault net worth.");
      }

      const snapshotsStatus: OptionalSourceStatus = snapshotsRes?.error
        ? isMissingRelationError(snapshotsRes.error as { code?: string; message?: string })
          ? "MISSING_TABLE"
          : "ERROR"
        : "AVAILABLE";
      if (snapshotsStatus === "ERROR") {
        degradedSources.push("net_worth_snapshots");
        staleWarnings.push("Historical net worth snapshots temporarily unavailable.");
      }

      if (stocksAnyFallback) {
        staleWarnings.push("Some stock holdings use cost-basis fallback due to unavailable live quotes.");
      }
      if (bullionAnyFallback) {
        staleWarnings.push("Bullion valuation uses cached or cost-basis fallback.");
      }
      if (cryptoAssetsCount > 0 && !fxRateRes.fxAvailable) {
        staleWarnings.push("USD/INR FX feed unavailable; USD crypto holdings remain strictly separated.");
      }

      const incompleteData = degradedSources.length > 0;
      const sourceAvailability: Record<string, OptionalSourceStatus> = {
        accounts: "AVAILABLE",
        expenses: "AVAILABLE",
        income: "AVAILABLE",
        budgets: "AVAILABLE",
        stocks: "AVAILABLE",
        mutualFunds: "AVAILABLE",
        bonds: "AVAILABLE",
        bullion: "AVAILABLE",
        crypto: "AVAILABLE",
        realEstate: realEstateResult.status,
        retirement: retirementResult.status,
        snapshots: snapshotsStatus,
      };
      const computedAt = new Date().toISOString();

      const todayStr = getLocalDateString(new Date(), "Asia/Kolkata");
      const persistSnapshot = async () => {
        try {
          await supabaseAdmin
            .from("net_worth_snapshots")
            .upsert(
              {
                user_id: userId!,
                snapshot_date: todayStr,
                total_assets: totalAssets,
                total_liabilities: totalLiabilities,
                net_worth: netWorth,
                currency: "INR",
                breakdown: {
                  liquid_cash: liquidAssets,
                  stocks: stocksValuation,
                  mutual_funds: mfValuation,
                  bonds: bondsValuation,
                  bullion: bullionValuation,
                  real_estate: realEstateValuation,
                  retirement: retirementCorpus,
                  liabilities: totalLiabilities,
                  crypto_usd: cryptoUsdTotal,
                },
                updated_at: new Date().toISOString(),
              },
              { onConflict: "user_id,snapshot_date" }
            );
        } catch (err: unknown) {
          const errMsg = err instanceof Error ? err.message : String(err);
          logger.warn("Failed to persist net worth snapshot", "AnalyticsAPI", { error: errMsg });
        }
      };

      // 2. Cash flow calculations (shared authoritative transfer, family, and refund exclusions)
      const rawExpenses = (expensesRes.data || []).filter((e) => !isTransferOrExcludedExpense(e));
      const rawIncome = (incomeRes.data || []).filter((inc) => !isTransferOrExcludedIncome(inc));

      const totalExpense = Math.max(0, sumMoney(rawExpenses.map((e) => getSignedNetExpenseAmount(e))));
      const totalIncome = sumMoney(rawIncome.map((i) => i.amount));
      const netSavings = subMoney(totalIncome, totalExpense);
      const savingsRatePercent = percentMoney(netSavings, totalIncome);

      // 3. Spending velocity
      const dailyAverageSpend = currentDay > 0 ? divMoney(totalExpense, currentDay) : 0;
      const projectedMonthEndExpense = roundMoney(mulMoney(dailyAverageSpend, lastDayNum));

      // 4. Category breakdown (split, refund, and exclusion aware)
      const categoryTotals: Record<string, { amount: number; count: number }> = {};
      for (const exp of rawExpenses) {
        for (const alloc of expandExpenseCategoryAllocations(exp)) {
          const cat = normalizeCategoryName(alloc.category || "General") || "General";
          if (!categoryTotals[cat]) {
            categoryTotals[cat] = { amount: 0, count: 0 };
          }
          categoryTotals[cat].amount = addMoney(categoryTotals[cat].amount, alloc.amount);
          categoryTotals[cat].count += 1;
        }
      }

      const categoryBreakdown = Object.entries(categoryTotals)
        .map(([cat, info]) => ({
          category: cat,
          amount: Math.max(0, roundMoney(info.amount)),
          count: info.count,
          percentage: percentMoney(Math.max(0, info.amount), totalExpense),
        }))
        .sort((a, b) => b.amount - a.amount);

      // 5. Budget status (canonical normalized category matching matching BudgetEngine & UI)
      const normalizedCategoryTotals = new Map<string, number>();
      for (const [catKey, info] of Object.entries(categoryTotals)) {
        const norm = normalizeCategoryName(catKey).trim().toLowerCase();
        normalizedCategoryTotals.set(
          norm,
          addMoney(normalizedCategoryTotals.get(norm) || 0, Math.max(0, info.amount))
        );
      }
      const rawBudgets = budgetsRes.data || [];
      const mergedBudgets = new Map<string, { category: string; budgeted: number }>();
      for (const b of rawBudgets) {
        const canonicalCat = normalizeCategoryName(String(b.category || "Other"));
        const normKey = canonicalCat.trim().toLowerCase();
        const existing = mergedBudgets.get(normKey);
        if (existing) {
          existing.budgeted = addMoney(existing.budgeted, roundMoney(b.amount));
        } else {
          mergedBudgets.set(normKey, {
            category: String(b.category || canonicalCat),
            budgeted: roundMoney(b.amount),
          });
        }
      }
      const budgetStatus = Array.from(mergedBudgets.entries()).map(([normKey, entry]) => {
        const budgeted = entry.budgeted;
        const spent = Math.max(0, normalizedCategoryTotals.get(normKey) || 0);
        const remaining = subMoney(budgeted, spent);
        const percent = percentMoney(spent, budgeted);
        return {
          category: entry.category,
          budgeted,
          spent,
          remaining,
          percent,
          isOverBudget: remaining < 0,
        };
      });

      const snapshotRows = (!snapshotsRes?.error && Array.isArray(snapshotsRes?.data)
        ? snapshotsRes.data
        : []) as Array<{
        snapshot_date?: string;
        net_worth?: number;
        total_assets?: number;
        total_liabilities?: number;
      }>;
      const netWorthHistory = snapshotRows
        .filter((r) => Boolean(r.snapshot_date))
        .slice(-90)
        .map((r) => ({
          date: String(r.snapshot_date),
          netWorth: roundMoney(r.net_worth || 0),
          totalAssets: roundMoney(r.total_assets || 0),
          totalLiabilities: roundMoney(r.total_liabilities || 0),
        }));

      const builtSummary: AnalyticsSummary = {
        portfolio: {
          totalAssets,
          totalLiabilities,
          netWorth,
          accountsCount: mappedAccounts.length,
          currency: "INR",
          breakdown: {
            liquidCash: liquidAssets,
            stocks: stocksValuation,
            mutualFunds: mfValuation,
            bonds: bondsValuation,
            bullion: bullionValuation,
            ...(realEstateValuation > 0 ? { realEstate: realEstateValuation } : {}),
            ...(retirementCorpus > 0 ? { retirement: retirementCorpus } : {}),
            totalInvestments: investmentsTotal,
          },
        },
        truthMetadata: {
          methodologyVersion: "AFCE-v2.0",
          calculationTimestamp: computedAt,
          dataQualityClassification: incompleteData
            ? "INCOMPLETE"
            : staleWarnings.length > 0
            ? "ESTIMATED"
            : "VERIFIED",
          incompleteData,
          degradedSources,
          sourceAvailability,
          reconciliation: {
            verified: !incompleteData && netWorthIdentityDelta === 0,
            netWorthIdentityDelta,
          },
          freshness: {
            computedAt,
            stocksLive: rawStocks.length === 0 ? true : !stocksAnyFallback,
            bullionLive: rawBullion.length === 0 ? true : !bullionAnyFallback,
            fxLive: fxRateRes.fxAvailable && !fxRateRes.isFallback,
            fxSource: fxRateRes.source,
          },
          staleWarnings,
        },
        usdPortfolio: {
          cryptoUsd: cryptoUsdTotal,
          assetsCount: cryptoAssetsCount,
          currency: "USD",
        },
        usdInrRate: fxRateRes.rate,
        fxAvailable: fxRateRes.fxAvailable,
        valuationMetadata: {
          stocksLive: rawStocks.length === 0 ? true : !stocksAnyFallback,
          bullionLive: rawBullion.length === 0 ? true : !bullionAnyFallback,
          fxLive: fxRateRes.fxAvailable && !fxRateRes.isFallback,
          fxAvailable: fxRateRes.fxAvailable,
          fxSource: fxRateRes.source,
          isPartialFallback:
            stocksAnyFallback || bullionAnyFallback || !fxRateRes.fxAvailable || fxRateRes.isFallback,
        },
        netWorthHistory,
        monthlyCashFlow: {
          month: targetMonth,
          monthName: formatMonthDisplay(targetMonth),
          totalIncome,
          totalExpense,
          netSavings,
          savingsRatePercent,
        },
        velocity: {
          daysInMonth: lastDayNum,
          dayOfMonth: currentDay,
          dailyAverageSpend,
          projectedMonthEndExpense,
        },
        categoryBreakdown,
        budgetStatus,
        accounts: mappedAccounts,
      };

          return { summary: builtSummary, isCurrentMonth, incompleteData, persistSnapshot };
        }
      );

      // Persist snapshot ONLY when current-month authoritative sources succeeded cleanly (never overwrite with incomplete data)
      await Promise.allSettled([
        ...(isCurrentMonth && !incompleteData ? [persistSnapshot()] : []),
        setCachedData(cacheKey, summary, 600),
        ...(cacheVer === 1 ? [setCachedData(legacyCacheKey, summary, 600)] : []),
      ]);

      return apiSuccess(summary, { cached: false, month: targetMonth }, 200, req);
    } catch (err: unknown) {
      const paginationCode =
        err &&
        typeof err === "object" &&
        "code" in err &&
        ((err as { code?: unknown }).code === "PAGINATION_LIMIT_EXCEEDED" ||
          (err as { code?: unknown }).code === "PAGINATION_CONCURRENCY_ERROR")
          ? String((err as { code: unknown }).code)
          : null;
      logger.error("Analytics computation failed", "AnalyticsAPI", err, {
        userId,
        requestId: req.headers.get("x-request-id"),
        ...(paginationCode ? { code: paginationCode } : {}),
      });
      if (paginationCode) {
        return apiError(
          (err as { message?: string }).message || "Dataset pagination safety check failed.",
          paginationCode,
          500,
          undefined,
          req
        );
      }
      return apiError("Failed to calculate analytics.", "INTERNAL_SERVER_ERROR", 500, undefined, req);
    }
  },
});
