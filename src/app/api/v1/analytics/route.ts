import { supabaseAdmin } from "@/utils/supabase/admin";
import { coalesceInFlight } from "@/utils/coalesce";
import { getTenantVersionedCache, setTenantVersionedCache } from "@/utils/tenantCache";
import { getCurrentMonthYear, formatMonthDisplay, getLocalDateString } from "@/utils/monthUtils";
import { apiSuccess, apiError, safeServerErrorMessage } from "@/utils/apiResponse";
import { NextRequest } from "next/server";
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
    currencyPolicy?: "STRICT_INR_USD_SEPARATED" | "INR_CRYPTO_CONSOLIDATED";
    breakdown?: {
      liquidCash: number;
      stocks: number;
      mutualFunds: number;
      bonds: number;
      bullion: number;
      realEstate?: number;
      retirement?: number;
      fixedDeposits?: number;
      vehicles?: number;
      totalInvestments: number;
    };
  };
  debtAndCreditSummary?: {
    monthlyEmiObligations: number;
    activeLoansCount: number;
    loansOutstanding: number;
    creditLimit: number;
    creditUsed: number;
    creditUtilizationPct: number | null;
  };
  monthlyCashFlowHistory?: Array<{
    month: string;
    income: number;
    expenses: number;
  }>;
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
      holdingsQuantityMismatches?: number;
      openCriticalIssues?: number;
      snapshotDriftDelta?: number | null;
      independentChecksRun?: string[];
    };
    freshness: {
      computedAt: string;
      stocksLive: boolean;
      bullionLive: boolean;
      fxLive: boolean;
      fxSource: string;
      staleAssetsCount?: number;
    };
    staleWarnings: string[];
  };
  usdPortfolio: {
    cryptoUsd: number;
    assetsCount: number;
    currency: "USD";
  };
  netWorthConsolidatedInr?: number | null;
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
    internalTransfersTotal: number;
    transactionCount: number;
  };
  velocity: {
    daysInMonth: number;
    dayOfMonth: number;
    dailyAverageSpend: number;
    projectedMonthEndExpense: number;
  };
  budgetPacing?: {
    spent: number;
    limit: number;
    remaining: number;
    utilizationPercentage: number;
    daysPassedInMonth: number;
    totalDaysInMonth: number;
    expectedPacingPercentage: number;
    status: "SAFE" | "ON_TRACK" | "OVERPACING" | "EXCEEDED";
    alertMessage?: string;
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

async function handleAnalytics({
  userId,
  query,
  req,
  persistSnapshot,
}: {
  userId: string;
  query: URLSearchParams;
  req: NextRequest;
  persistSnapshot: boolean;
}) {
    const rawMonth = query.get("month");
    const monthCheck = parseMonthParam(rawMonth);
    if (!monthCheck.valid) {
      return apiError("Invalid month format. Expected YYYY-MM.", "VALIDATION_ERROR", 400, undefined, req);
    }
    const targetMonth = monthCheck.value || getCurrentMonthYear();
    const bypassCache = persistSnapshot || query.get("refresh") === "true";

    const cacheLookup = await getTenantVersionedCache<AnalyticsSummary>(
      userId,
      "analytics",
      targetMonth,
      {
        bypassCache,
        legacySuffix: `analytics:${targetMonth}`,
      }
    );
    const cacheKey = cacheLookup.cacheKey;

    if (!bypassCache && cacheLookup.hit && cacheLookup.data) {
      return apiSuccess(cacheLookup.data, { cached: true, month: targetMonth }, 200, req);
    }

    try {
      const { summary, snapshotNeedsWrite, snapshotBreakdown } = await coalesceInFlight(
        bypassCache ? `${cacheLookup.coalesceKey}:refresh` : cacheLookup.coalesceKey,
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

      const [yNum, mNum] = targetMonth.split("-").map(Number);
      const histStartDate = new Date(Date.UTC(yNum, (mNum || 1) - 6, 1));
      const sixMonthsStart = `${histStartDate.getUTCFullYear()}-${String(histStartDate.getUTCMonth() + 1).padStart(2, "0")}-01`;

      const [
        accountsRes,
        histExpensesPagedRes,
        histIncomePagedRes,
        budgetsRes,
        stocksRes,
        mfRes,
        bondsRes,
        bullionRes,
        cryptoRes,
        snapshotsRes,
        realEstateResult,
        retirementResult,
        stockTxResult,
        mfTxResult,
        openReconIssuesResult,
        loansResult,
        fdResult,
        vehiclesResult,
      ] = await Promise.all([
        supabaseAdmin
          .from("accounts")
          .select("*")
          .eq("user_id", userId!),
        fetchAllPagedRows<ExpenseSemanticInput & {
          id: string;
          expense_date?: string | null;
        }>(() =>
          supabaseAdmin
            .from("expenses")
            .select("id, amount, category, expense_date, title, notes, tags, transaction_type, transfer_id")
            .eq("user_id", userId!)
            .gte("expense_date", sixMonthsStart)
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
            .gte("received_date", sixMonthsStart)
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
          .select("id, symbol, exchange, quantity, avg_buy_price, updated_at")
          .eq("user_id", userId!),
        supabaseAdmin
          .from("mutual_fund_holdings")
          .select("id, scheme_code, units, current_nav, avg_nav, invested_amount, updated_at")
          .eq("user_id", userId!),
        supabaseAdmin
          .from("bond_holdings")
          .select("id, quantity, avg_buy_price, invested_amount, current_price, face_value, updated_at")
          .eq("user_id", userId!),
        supabaseAdmin
          .from("bullion_holdings")
          .select("id, metal, purity, purity_percentage, weight_grams, quantity, total_buy_price, updated_at")
          .eq("user_id", userId!),
        supabaseAdmin
          .from("crypto_holdings")
          .select("asset, total_value_usd, updated_at")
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
          updated_at?: string | null;
        }>(() =>
          supabaseAdmin
            .from("real_estate_properties")
            .select("current_valuation, outstanding_loan, linked_loan_account_id, updated_at")
            .eq("user_id", userId!)
        ),
        fetchOptionalSource<{ current_balance?: number; updated_at?: string | null }>(() =>
          supabaseAdmin
            .from("retirement_accounts")
            .select("current_balance, updated_at")
            .eq("user_id", userId!)
        ),
        fetchOptionalSource<{
          id?: string;
          symbol?: string;
          type?: string;
          transaction_type?: string;
          quantity?: number;
          split_ratio?: number | null;
          transaction_date?: string | null;
          created_at?: string | null;
        }>(() =>
          fetchAllPagedRows(() =>
            supabaseAdmin
              .from("stock_transactions")
              .select("id, symbol, type, quantity, split_ratio, transaction_date, created_at")
              .eq("user_id", userId!)
              .order("transaction_date", { ascending: true })
              .order("id", { ascending: true })
          )
        ),
        fetchOptionalSource<{
          id?: string;
          scheme_code?: string;
          type?: string;
          transaction_type?: string;
          units?: number;
          split_ratio?: number | null;
          transaction_date?: string | null;
          created_at?: string | null;
        }>(() =>
          fetchAllPagedRows(() =>
            supabaseAdmin
              .from("mutual_fund_transactions")
              .select("id, scheme_code, type, units, split_ratio, transaction_date, created_at")
              .eq("user_id", userId!)
              .order("transaction_date", { ascending: true })
              .order("id", { ascending: true })
          )
        ),
        fetchOptionalSource<{ severity?: string; status?: string; issue_type?: string }>(() =>
          supabaseAdmin
            .from("reconciliation_issues")
            .select("severity, status, issue_type")
            .eq("user_id", userId!)
            .eq("status", "OPEN")
        ),
        fetchOptionalSource<{ outstanding_principal?: number; emi_amount?: number; linked_account_id?: string | null; status?: string }>(() =>
          supabaseAdmin
            .from("loans")
            .select("outstanding_principal, emi_amount, linked_account_id, status")
            .eq("user_id", userId!)
        ),
        fetchOptionalSource<{ principal_amount?: number; linked_account_id?: string | null; status?: string }>(() =>
          supabaseAdmin
            .from("fixed_deposits")
            .select("principal_amount, linked_account_id, status")
            .eq("user_id", userId!)
        ),
        fetchOptionalSource<{ current_estimated_value?: number }>(() =>
          supabaseAdmin
            .from("vehicles")
            .select("current_estimated_value")
            .eq("user_id", userId!)
        ),
      ]);

      if (accountsRes.error) throw accountsRes.error;
      if (histExpensesPagedRes.error) throw histExpensesPagedRes.error;
      if (histIncomePagedRes.error) throw histIncomePagedRes.error;
      if (budgetsRes.error) throw budgetsRes.error;
      if (stocksRes?.error) throw stocksRes.error;
      if (mfRes?.error) throw mfRes.error;
      if (bondsRes?.error) throw bondsRes.error;
      if (bullionRes?.error) throw bullionRes.error;
      if (cryptoRes?.error) throw cryptoRes.error;

      const allSixMoExpenses = histExpensesPagedRes.data || [];
      const expensesRes = {
        ...histExpensesPagedRes,
        data: allSixMoExpenses.filter((e) => {
          const dt = String(e.expense_date || "").slice(0, 10);
          return !dt || (dt >= monthStart && dt <= monthEnd);
        }),
      };
      const allSixMoIncome = histIncomePagedRes.data || [];
      const incomeRes = {
        ...histIncomePagedRes,
        data: allSixMoIncome.filter((i) => {
          const dt = String(i.received_date || "").slice(0, 10);
          return !dt || (dt >= monthStart && dt <= monthEnd);
        }),
      };
      const histExpensesResult = { rows: allSixMoExpenses, status: "AVAILABLE" as OptionalSourceStatus };
      const histIncomeResult = { rows: allSixMoIncome, status: "AVAILABLE" as OptionalSourceStatus };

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
      let mfUnavailableCount = 0;
      let mfCostFallbackCount = 0;
      if (mfRes?.data) {
        mfValuation = sumMoney(
          mfRes.data.map((m) => {
            const units = Number(m.units) || 0;
            if (units <= 0) return 0;
            const curNav = Number(m.current_nav) || 0;
            const avgNav = Number(m.avg_nav) || 0;
            if (curNav <= 0) {
              if (avgNav > 0) {
                mfCostFallbackCount += 1;
              } else {
                mfUnavailableCount += 1;
              }
            }
            const nav = curNav > 0 ? curNav : avgNav;
            return mulMoney(units, nav);
          })
        );
      }

      let bondsValuation = 0;
      let bondsUnavailableCount = 0;
      let bondsCostFallbackCount = 0;
      if (bondsRes?.data) {
        bondsValuation = sumMoney(
          bondsRes.data.map((b) => {
            const qty = Number(b.quantity ?? 1);
            if (qty <= 0) return 0;
            const curPrice = Number(b.current_price) || 0;
            const face = b.face_value !== undefined && b.face_value !== null ? Number(b.face_value) : 1000;
            const fallbackPrice =
              b.avg_buy_price !== undefined && b.avg_buy_price !== null ? Number(b.avg_buy_price) : face;
            if (curPrice <= 0) {
              if (fallbackPrice > 0) {
                bondsCostFallbackCount += 1;
              } else {
                bondsUnavailableCount += 1;
              }
            }
            const p = curPrice > 0 ? curPrice : fallbackPrice;
            return mulMoney(qty, p);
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
      const activeLoanRows = loansResult.rows.filter(
        (l) => String(l.status || "ACTIVE").toUpperCase() === "ACTIVE"
      );
      const activeFdRows = fdResult.rows.filter(
        (f) => String(f.status || "ACTIVE").toUpperCase() === "ACTIVE"
      );

      const realEstateValuation = sumMoney(
        realEstateRows.map((p) => Math.max(0, roundMoney(p.current_valuation || 0)))
      );
      const unlinkedPropertyLoans = sumMoney(
        realEstateRows
          .filter((p) => !p.linked_loan_account_id)
          .map((p) => Math.max(0, roundMoney(p.outstanding_loan || 0)))
      );
      const unlinkedLoansOutstanding = sumMoney(
        activeLoanRows
          .filter((l) => !l.linked_account_id)
          .map((l) => Math.max(0, roundMoney(l.outstanding_principal || 0)))
      );
      const totalLoansOutstanding = sumMoney(
        activeLoanRows.map((l) => Math.max(0, roundMoney(l.outstanding_principal || 0)))
      );
      const monthlyEmiObligations = sumMoney(
        activeLoanRows.map((l) => Math.max(0, roundMoney(l.emi_amount || 0)))
      );
      const fixedDepositsValuation = sumMoney(
        activeFdRows
          .filter((f) => !f.linked_account_id)
          .map((f) => Math.max(0, roundMoney(f.principal_amount || 0)))
      );
      const vehiclesValuation = sumMoney(
        vehiclesResult.rows.map((v) => Math.max(0, roundMoney(v.current_estimated_value || 0)))
      );
      const retirementCorpus = sumMoney(
        retirementRows.map((r) => Math.max(0, roundMoney(r.current_balance || 0)))
      );

      let creditLimitTotal = 0;
      let creditUsedTotal = 0;
      for (const acc of rawAccounts as Array<Record<string, unknown>>) {
        const isCc =
          /credit/i.test(String(acc.type || "")) ||
          (acc.classification === "liability" && !/loan/i.test(String(acc.type || "")));
        if (isCc) {
          const lim = Number(acc.credit_limit || 0);
          if (Number.isFinite(lim) && lim > 0) creditLimitTotal = addMoney(creditLimitTotal, roundMoney(lim));
          const used = Math.max(0, roundMoney(Number(acc.balance || 0)));
          creditUsedTotal = addMoney(creditUsedTotal, used);
        }
      }

      totalLiabilities = addMoney(totalLiabilities, addMoney(unlinkedPropertyLoans, unlinkedLoansOutstanding));

      const investmentsTotal = sumMoney([
        stocksValuation,
        mfValuation,
        bondsValuation,
        bullionValuation,
      ]);

      const totalAssets = addMoney(
        addMoney(liquidAssets, investmentsTotal),
        addMoney(addMoney(realEstateValuation, retirementCorpus), addMoney(fixedDepositsValuation, vehiclesValuation))
      );
      const independentChecksRun: string[] = ["component_conservation", "snapshot_drift"];
      let holdingsQuantityMismatches = 0;

      if (stockTxResult.status === "AVAILABLE" && stockTxResult.rows.length > 0) {
        independentChecksRun.push("stock_ledger_quantity_parity");
        const sortedStockTxs = [...stockTxResult.rows].sort((a, b) =>
          String(a.transaction_date || a.created_at || "").localeCompare(
            String(b.transaction_date || b.created_at || "")
          )
        );
        const ledgerQtyBySymbol = new Map<string, number>();
        for (const tx of sortedStockTxs) {
          const sym = String(tx.symbol || "").trim().toUpperCase();
          if (!sym) continue;
          const tType = String(tx.type ?? tx.transaction_type ?? "").toUpperCase();
          if (
            tType === "DIVIDEND" ||
            tType === "COUPON_PAYOUT" ||
            tType === "INTEREST" ||
            tType === "TAX" ||
            tType === "FEE" ||
            tType === "DEMERGER"
          ) {
            continue;
          }
          if (tType === "SPLIT") {
            const ratio = Number(tx.split_ratio ?? 0);
            if (Number.isFinite(ratio) && ratio > 0) {
              ledgerQtyBySymbol.set(sym, (ledgerQtyBySymbol.get(sym) || 0) * ratio);
            }
            continue;
          }
          const q = Number(tx.quantity || 0);
          if (!Number.isFinite(q) || q === 0) continue;
          const delta =
            tType === "SELL" || tType === "MERGER_OUT" || tType === "BUYBACK" || tType === "TRANSFER_OUT"
              ? -Math.abs(q)
              : Math.abs(q);
          ledgerQtyBySymbol.set(sym, (ledgerQtyBySymbol.get(sym) || 0) + delta);
        }
        for (const h of rawStocks) {
          const sym = String((h as { symbol?: string }).symbol || "").trim().toUpperCase();
          if (!sym || !ledgerQtyBySymbol.has(sym)) continue;
          const holdingQty = Number(h.quantity || 0);
          const ledgerQty = ledgerQtyBySymbol.get(sym) || 0;
          if (Math.abs(holdingQty - ledgerQty) > 0.0001) {
            holdingsQuantityMismatches += 1;
          }
        }
      }

      if (mfTxResult.status === "AVAILABLE" && mfTxResult.rows.length > 0) {
        independentChecksRun.push("mutual_fund_ledger_unit_parity");
        const sortedMfTxs = [...mfTxResult.rows].sort((a, b) =>
          String(a.transaction_date || a.created_at || "").localeCompare(
            String(b.transaction_date || b.created_at || "")
          )
        );
        const ledgerUnitsByCode = new Map<string, number>();
        for (const tx of sortedMfTxs) {
          const code = String(tx.scheme_code || "").trim();
          if (!code) continue;
          const tType = String(tx.type ?? tx.transaction_type ?? "").toUpperCase();
          if (
            tType === "DIVIDEND" ||
            tType === "DIVIDEND_PAYOUT" ||
            tType === "IDCW" ||
            tType === "COUPON_PAYOUT" ||
            tType === "INTEREST" ||
            tType === "TAX" ||
            tType === "FEE" ||
            tType === "DEMERGER"
          ) {
            continue;
          }
          if (tType === "SPLIT") {
            const ratio = Number(tx.split_ratio ?? 0);
            if (Number.isFinite(ratio) && ratio > 0) {
              ledgerUnitsByCode.set(code, (ledgerUnitsByCode.get(code) || 0) * ratio);
            }
            continue;
          }
          const u = Number(tx.units || 0);
          if (!Number.isFinite(u) || u === 0) continue;
          const delta =
            tType === "SELL" ||
            tType === "SWITCH_OUT" ||
            tType === "REDEEM" ||
            tType === "REDEMPTION" ||
            tType === "MERGER_OUT"
              ? -Math.abs(u)
              : Math.abs(u);
          ledgerUnitsByCode.set(code, (ledgerUnitsByCode.get(code) || 0) + delta);
        }
        for (const h of mfRes?.data || []) {
          const code = String((h as { scheme_code?: string }).scheme_code || "").trim();
          if (!code || !ledgerUnitsByCode.has(code)) continue;
          const holdingUnits = Number((h as { units?: number }).units || 0);
          const ledgerUnits = ledgerUnitsByCode.get(code) || 0;
          if (Math.abs(holdingUnits - ledgerUnits) > 0.001) {
            holdingsQuantityMismatches += 1;
          }
        }
      }

      const openCriticalIssues =
        openReconIssuesResult.status === "AVAILABLE"
          ? openReconIssuesResult.rows.filter((r) => {
              const sev = String(r.severity || "").toUpperCase();
              return sev === "CRITICAL" || sev === "HIGH";
            }).length
          : 0;
      if (openReconIssuesResult.status === "AVAILABLE") {
        independentChecksRun.push("open_reconciliation_issues");
      }

      const netWorth = subMoney(totalAssets, totalLiabilities);
      const componentAssetCheck = sumMoney([
        liquidAssets,
        stocksValuation,
        mfValuation,
        bondsValuation,
        bullionValuation,
        realEstateValuation,
        retirementCorpus,
        fixedDepositsValuation,
        vehiclesValuation,
      ]);
      const netWorthIdentityDelta = subMoney(netWorth, subMoney(componentAssetCheck, totalLiabilities));

      const staleWarnings: string[] = [];
      const degradedSources: string[] = [];
      let staleAssetsCount = 0;
      const nowMs = Date.now();
      const DAY_MS = 24 * 60 * 60 * 1000;

      const countStaleUpdatedAt = (rows: Array<{ updated_at?: string | null }>, maxAgeDays: number): number => {
        let count = 0;
        for (const row of rows) {
          if (!row?.updated_at) continue;
          const parsedMs = new Date(row.updated_at).getTime();
          if (Number.isFinite(parsedMs) && nowMs - parsedMs > maxAgeDays * DAY_MS) {
            count += 1;
          }
        }
        return count;
      };

      const staleMarketCount =
        countStaleUpdatedAt((mfRes?.data || []) as Array<{ updated_at?: string | null }>, 14) +
        countStaleUpdatedAt((bondsRes?.data || []) as Array<{ updated_at?: string | null }>, 30);
      const staleVaultCount =
        countStaleUpdatedAt(realEstateRows as Array<{ updated_at?: string | null }>, 180) +
        countStaleUpdatedAt(retirementRows as Array<{ updated_at?: string | null }>, 90) +
        countStaleUpdatedAt(rawAccounts as Array<{ updated_at?: string | null }>, 60);
      staleAssetsCount = staleMarketCount + staleVaultCount;

      if (holdingsQuantityMismatches > 0) {
        staleWarnings.push(
          `${holdingsQuantityMismatches} holding(s) show quantity discrepancies between holding snapshots and transaction ledger.`
        );
      }
      if (openCriticalIssues > 0) {
        staleWarnings.push(`${openCriticalIssues} high/critical open reconciliation issue(s) require review.`);
      }
      if (staleMarketCount > 0) {
        staleWarnings.push(`${staleMarketCount} mutual fund or bond valuation(s) exceed freshness threshold.`);
      }
      if (staleVaultCount > 0) {
        staleWarnings.push(`${staleVaultCount} account, property, or retirement balance(s) have not been updated recently.`);
      }

      if (realEstateResult.status === "ERROR") {
        degradedSources.push("real_estate_properties");
        staleWarnings.push(
          `Real estate holdings could not be loaded (${safeServerErrorMessage(realEstateResult.errorMessage, "query error")}); property valuation excluded from Net Worth.`
        );
      } else if (realEstateResult.status === "MISSING_TABLE") {
        degradedSources.push("real_estate_properties");
        staleWarnings.push("Real estate holdings table unavailable; apply pending migrations for complete Wealth Vault net worth.");
      }

      if (retirementResult.status === "ERROR") {
        degradedSources.push("retirement_accounts");
        staleWarnings.push(
          `Retirement accounts could not be loaded (${safeServerErrorMessage(retirementResult.errorMessage, "query error")}); EPF/PPF/NPS corpus excluded from Net Worth.`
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
      if (mfCostFallbackCount > 0) {
        staleWarnings.push(`${mfCostFallbackCount} mutual fund holding(s) lack live NAV and fell back to unit cost basis.`);
      }
      if (mfUnavailableCount > 0) {
        staleWarnings.push(`${mfUnavailableCount} mutual fund holding(s) have no market NAV or unit cost basis (valuation UNAVAILABLE).`);
      }
      if (bondsCostFallbackCount > 0) {
        staleWarnings.push(`${bondsCostFallbackCount} bond holding(s) lack live prices and fell back to cost/face basis.`);
      }
      if (bondsUnavailableCount > 0) {
        staleWarnings.push(`${bondsUnavailableCount} bond holding(s) have no market price or cost basis (valuation UNAVAILABLE).`);
      }
      if (bullionAnyFallback) {
        staleWarnings.push("Bullion valuation uses cached or cost-basis fallback.");
      }
      if (cryptoAssetsCount > 0 && !fxRateRes.fxAvailable) {
        staleWarnings.push("USD/INR FX feed unavailable; USD crypto holdings remain strictly separated.");
      }

      if (loansResult.status === "ERROR") {
        degradedSources.push("loans");
        staleWarnings.push("Loans could not be loaded; loan liabilities may be incomplete.");
      } else if (loansResult.status === "MISSING_TABLE") {
        degradedSources.push("loans");
        staleWarnings.push("Loans schema migration is pending; active loan liabilities excluded from verified totals.");
      }
      if (fdResult.status === "ERROR") {
        degradedSources.push("fixed_deposits");
        staleWarnings.push("Fixed deposits could not be loaded; FD assets may be incomplete.");
      } else if (fdResult.status === "MISSING_TABLE") {
        degradedSources.push("fixed_deposits");
        staleWarnings.push("Fixed deposits schema migration is pending; FD assets excluded from verified totals.");
      }
      if (vehiclesResult.status === "ERROR") {
        degradedSources.push("vehicles");
        staleWarnings.push("Vehicles could not be loaded; vehicle valuation excluded.");
      } else if (vehiclesResult.status === "MISSING_TABLE") {
        degradedSources.push("vehicles");
        staleWarnings.push("Vehicles schema migration is pending; vehicle assets excluded from verified totals.");
      }

      const monthMap = new Map<string, { income: number; expenses: number }>();
      for (let i = 5; i >= 0; i--) {
        const dt = new Date(Date.UTC(yNum, (mNum || 1) - 1 - i, 1));
        const key = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
        monthMap.set(key, { income: 0, expenses: 0 });
      }
      for (const e of histExpensesResult.rows) {
        const mKey = String(e.expense_date || "").slice(0, 7);
        const bucket = monthMap.get(mKey);
        if (!bucket) continue;
        if (!isTransferOrExcludedExpense(e)) {
          bucket.expenses = addMoney(bucket.expenses, getSignedNetExpenseAmount(e));
        }
      }
      for (const i of histIncomeResult.rows) {
        const mKey = String(i.received_date || "").slice(0, 7);
        const bucket = monthMap.get(mKey);
        if (!bucket) continue;
        if (isTransferOrExcludedIncome(i)) continue;
        bucket.income = addMoney(bucket.income, roundMoney(i.amount));
      }
      const monthlyCashFlowHistory = Array.from(monthMap.entries()).map(([month, v]) => ({
        month,
        income: Math.max(0, roundMoney(v.income)),
        expenses: Math.max(0, roundMoney(v.expenses)),
      }));

      const incompleteData = degradedSources.length > 0 || mfUnavailableCount > 0 || bondsUnavailableCount > 0;
      const isHardStale =
        !incompleteData &&
        (staleAssetsCount > 0 || (cryptoAssetsCount > 0 && (!fxRateRes.fxAvailable || fxRateRes.isFallback)));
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
        loans: loansResult.status,
        fixedDeposits: fdResult.status,
        vehicles: vehiclesResult.status,
        snapshots: snapshotsStatus,
        stockTransactions: stockTxResult.status,
        mutualFundTransactions: mfTxResult.status,
        historicalExpenses: histExpensesResult.status,
        historicalIncome: histIncomeResult.status,
        reconciliationIssues: openReconIssuesResult.status,
      };
      const computedAt = new Date().toISOString();

      // 2. Cash flow calculations (shared authoritative transfer, family, and refund exclusions)
      const allMonthExpenses = expensesRes.data || [];
      const rawExpenses = allMonthExpenses.filter((e) => !isTransferOrExcludedExpense(e));
      const internalTransfersTotal = sumMoney(
        allMonthExpenses
          .filter((e) => isTransferOrExcludedExpense(e))
          .map((e) => Math.max(0, roundMoney(Number((e as { amount?: number | string | null }).amount || 0))))
      );
      const rawIncome = (incomeRes.data || []).filter((inc) => !isTransferOrExcludedIncome(inc));

      const totalExpense = Math.max(0, sumMoney(rawExpenses.map((e) => getSignedNetExpenseAmount(e))));
      const totalIncome = sumMoney(rawIncome.map((i) => i.amount));
      const netSavings = subMoney(totalIncome, totalExpense);
      const savingsRatePercent = percentMoney(netSavings, totalIncome, { clamp: false });
      const cashFlowTransactionCount = rawExpenses.length + rawIncome.length;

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
        const percent = percentMoney(spent, budgeted, { clamp: false });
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

      const todayStr = getLocalDateString(now, "Asia/Kolkata");
      const todaySnapshotIdx = netWorthHistory.findIndex((s) => s.date === todayStr);
      const priorSnap =
        todaySnapshotIdx > 0
          ? netWorthHistory[todaySnapshotIdx - 1]
          : todaySnapshotIdx === -1 && netWorthHistory.length > 0
          ? netWorthHistory[netWorthHistory.length - 1]
          : null;
      const snapshotDriftDelta = priorSnap ? subMoney(netWorth, priorSnap.netWorth) : null;

      const builtSummary: AnalyticsSummary = {
        portfolio: {
          totalAssets,
          totalLiabilities,
          netWorth,
          accountsCount: mappedAccounts.length,
          currency: "INR",
          currencyPolicy: "STRICT_INR_USD_SEPARATED",
          breakdown: {
            liquidCash: liquidAssets,
            stocks: stocksValuation,
            mutualFunds: mfValuation,
            bonds: bondsValuation,
            bullion: bullionValuation,
            ...(realEstateValuation > 0 ? { realEstate: realEstateValuation } : {}),
            ...(retirementCorpus > 0 ? { retirement: retirementCorpus } : {}),
            ...(fixedDepositsValuation > 0 ? { fixedDeposits: fixedDepositsValuation } : {}),
            ...(vehiclesValuation > 0 ? { vehicles: vehiclesValuation } : {}),
            totalInvestments: investmentsTotal,
          },
        },
        debtAndCreditSummary: {
          monthlyEmiObligations,
          activeLoansCount: activeLoanRows.length,
          loansOutstanding: totalLoansOutstanding,
          creditLimit: creditLimitTotal,
          creditUsed: creditUsedTotal,
          creditUtilizationPct:
            creditLimitTotal > 0 ? Math.round((creditUsedTotal / creditLimitTotal) * 1000) / 10 : null,
        },
        monthlyCashFlowHistory,
        truthMetadata: {
          methodologyVersion: "AFCE-v2.0",
          calculationTimestamp: computedAt,
          dataQualityClassification: incompleteData
            ? "INCOMPLETE"
            : isHardStale
            ? "STALE"
            : staleWarnings.length > 0
            ? "ESTIMATED"
            : "VERIFIED",
          incompleteData,
          degradedSources,
          sourceAvailability,
          reconciliation: {
            verified:
              !incompleteData &&
              netWorthIdentityDelta === 0 &&
              holdingsQuantityMismatches === 0 &&
              openCriticalIssues === 0,
            netWorthIdentityDelta,
            holdingsQuantityMismatches,
            openCriticalIssues,
            snapshotDriftDelta,
            independentChecksRun,
          },
          freshness: {
            computedAt,
            stocksLive: rawStocks.length === 0 ? true : !stocksAnyFallback,
            bullionLive: rawBullion.length === 0 ? true : !bullionAnyFallback,
            fxLive: fxRateRes.fxAvailable && !fxRateRes.isFallback,
            fxSource: fxRateRes.source,
            staleAssetsCount,
          },
          staleWarnings,
        },
        usdPortfolio: {
          cryptoUsd: cryptoUsdTotal,
          assetsCount: cryptoAssetsCount,
          currency: "USD",
        },
        netWorthConsolidatedInr:
          fxRateRes.fxAvailable && fxRateRes.rate !== null && fxRateRes.rate > 0
            ? addMoney(netWorth, mulMoney(cryptoUsdTotal, fxRateRes.rate))
            : null,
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
          internalTransfersTotal,
          transactionCount: cashFlowTransactionCount,
        },
        velocity: {
          daysInMonth: lastDayNum,
          dayOfMonth: currentDay,
          dailyAverageSpend,
          projectedMonthEndExpense,
        },
        budgetPacing: (() => {
          const totalLimit = sumMoney(budgetStatus.map((b) => b.budgeted));
          const totalSpent = budgetStatus.length > 0 ? sumMoney(budgetStatus.map((b) => b.spent)) : totalExpense;
          const remaining = subMoney(totalLimit, totalSpent);
          const utilPct = totalLimit > 0 ? Math.round((totalSpent / totalLimit) * 1000) / 10 : 0;
          const expectedPct = lastDayNum > 0 ? Math.round((currentDay / lastDayNum) * 1000) / 10 : 0;
          let status: "SAFE" | "ON_TRACK" | "OVERPACING" | "EXCEEDED" = "ON_TRACK";
          let alertMessage: string | undefined;
          if (totalLimit > 0 && totalSpent > totalLimit) {
            status = "EXCEEDED";
            alertMessage = `Monthly budget exceeded by ₹${Math.round(subMoney(totalSpent, totalLimit)).toLocaleString("en-IN")}.`;
          } else if (totalLimit > 0 && utilPct > expectedPct + 15) {
            status = "OVERPACING";
            alertMessage = `Spending at ${utilPct.toFixed(0)}% vs expected ${expectedPct.toFixed(0)}% month pacing.`;
          } else if (totalLimit > 0 && utilPct <= expectedPct * 0.85) {
            status = "SAFE";
          }
          return {
            spent: totalSpent,
            limit: totalLimit,
            remaining,
            utilizationPercentage: utilPct,
            daysPassedInMonth: currentDay,
            totalDaysInMonth: lastDayNum,
            expectedPacingPercentage: expectedPct,
            status,
            ...(alertMessage ? { alertMessage } : {}),
          };
        })(),
        categoryBreakdown,
        budgetStatus,
        accounts: mappedAccounts,
      };

          const todayExistingSnap = todaySnapshotIdx >= 0 ? netWorthHistory[todaySnapshotIdx] : null;
          const snapshotNeedsWrite = Boolean(
            isCurrentMonth &&
            !incompleteData &&
            (!todayExistingSnap ||
              todayExistingSnap.netWorth !== netWorth ||
              todayExistingSnap.totalAssets !== totalAssets ||
              todayExistingSnap.totalLiabilities !== totalLiabilities)
          );
          const snapshotBreakdown = {
            liquid_cash: liquidAssets,
            stocks: stocksValuation,
            mutual_funds: mfValuation,
            bonds: bondsValuation,
            bullion: bullionValuation,
            fixed_deposits: fixedDepositsValuation,
            vehicles: vehiclesValuation,
            real_estate: realEstateValuation,
            retirement: retirementCorpus,
            liabilities: totalLiabilities,
            crypto_usd: cryptoUsdTotal,
            snapshot_date: todayStr,
          };

          return { summary: builtSummary, snapshotNeedsWrite, snapshotBreakdown };
        }
      );

      if (persistSnapshot && snapshotNeedsWrite) {
        try {
          const { snapshot_date: snapDate, ...breakdownPayload } = snapshotBreakdown;
          await supabaseAdmin
            .from("net_worth_snapshots")
            .upsert(
              {
                user_id: userId,
                snapshot_date: snapDate,
                total_assets: summary.portfolio.totalAssets,
                total_liabilities: summary.portfolio.totalLiabilities,
                net_worth: summary.portfolio.netWorth,
                currency: "INR",
                breakdown: breakdownPayload,
                updated_at: new Date().toISOString(),
              },
              { onConflict: "user_id,snapshot_date" }
            );
        } catch (snapErr: unknown) {
          const errMsg = snapErr instanceof Error ? snapErr.message : String(snapErr);
          logger.warn("Failed to persist net worth snapshot", "AnalyticsAPI", { error: errMsg });
        }
      }

      setTenantVersionedCache(userId, "analytics", targetMonth, cacheLookup.version, cacheKey, summary, {
        ttlSeconds: 600,
        legacyCacheKey: cacheLookup.legacyCacheKey,
      });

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
}

export const GET = createApiRoute({
  rateLimit: { limit: 90, windowSeconds: 60, keyPrefix: "analytics" },
  handler: async ({ userId, query, req }) =>
    handleAnalytics({ userId: userId!, query, req, persistSnapshot: false }),
});

export const POST = createApiRoute({
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true, keyPrefix: "analytics_snapshot" },
  handler: async ({ userId, query, req }) =>
    handleAnalytics({ userId: userId!, query, req, persistSnapshot: true }),
});
