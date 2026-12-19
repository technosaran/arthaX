import { createApiRoute } from "@/lib/backend/routeHandler";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { apiError, apiSuccess } from "@/utils/apiResponse";
import { getMonthBounds, parseMonthParam, fetchAllPagedRows } from "@/lib/backend/queryParams";
import { getCurrentMonthYear } from "@/utils/monthUtils";
import { isMissingRelationError } from "@/utils/supabaseErrors";
import {
  computeMonthlyCashflowTotals,
  type CashflowExpenseLike,
  type CashflowIncomeLike,
} from "@/utils/expenseFilter";
import { logger } from "@/utils/logger";

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 120, windowSeconds: 60 },
  handler: async ({ userId, query, req }) => {
    const rawMonth = query.get("month");
    const monthCheck = parseMonthParam(rawMonth);
    if (!monthCheck.valid) {
      return apiError("Invalid month format. Expected YYYY-MM.", "VALIDATION_ERROR", 400, undefined, req);
    }

    const activeMonth = monthCheck.value || getCurrentMonthYear();
    const { start: monthStart, nextMonthStart } = getMonthBounds(activeMonth);

    const [
      accountsRes,
      expensesRes,
      incomeRes,
      transfersRes,
      cryptoRes,
      stocksRes,
      mfRes,
      bondsRes,
      bullionRes,
      goalsRes,
    ] = await Promise.all([
      supabaseAdmin
        .from("accounts")
        .select("id, name, type, balance, last_four, classification")
        .eq("user_id", userId!),
      fetchAllPagedRows<Record<string, unknown>>(() =>
        supabaseAdmin
          .from("expenses")
          .select(
            "id, title, amount, category, account_id, expense_date, notes, tags, created_at, transaction_type, transfer_id"
          )
          .eq("user_id", userId!)
          .gte("expense_date", monthStart)
          .lt("expense_date", nextMonthStart)
          .order("expense_date", { ascending: false })
          .order("id", { ascending: false })
      ),
      fetchAllPagedRows<Record<string, unknown>>(() =>
        supabaseAdmin
          .from("income")
          .select(
            "id, title, amount, category, account_id, received_date, notes, tags, created_at, transaction_type, transfer_id"
          )
          .eq("user_id", userId!)
          .gte("received_date", monthStart)
          .lt("received_date", nextMonthStart)
          .order("received_date", { ascending: false })
          .order("id", { ascending: false })
      ),
      supabaseAdmin
        .from("transfers")
        .select("id, from_account_id, to_account_id, amount, transfer_date, notes, created_at")
        .eq("user_id", userId!)
        .order("transfer_date", { ascending: false })
        .limit(50),
      supabaseAdmin
        .from("crypto_holdings")
        .select("asset, total_value_usd")
        .eq("user_id", userId!),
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
        .select("metal, weight_grams, quantity, total_buy_price")
        .eq("user_id", userId!),
      supabaseAdmin
        .from("family_goals")
        .select("id, title, current_amount, target_amount, target_date")
        .eq("user_id", userId!)
        .order("created_at", { ascending: false })
        .limit(4),
    ]);

    const coreErrors = [accountsRes.error, expensesRes.error, incomeRes.error, transfersRes.error].filter(Boolean);
    if (coreErrors.length > 0) {
      const firstErr = coreErrors[0] as { code?: string | null; message?: string | null } | null;
      const errCode =
        firstErr?.code === "PAGINATION_LIMIT_EXCEEDED" || firstErr?.code === "PAGINATION_CONCURRENCY_ERROR"
          ? firstErr.code
          : "DATABASE_ERROR";
      logger.error("Dashboard core query failed", "DashboardAPI", firstErr, {
        userId,
        activeMonth,
        code: errCode,
      });
      return apiError(
        errCode === "DATABASE_ERROR"
          ? "Unable to sync latest ledger telemetry."
          : firstErr?.message || "Dataset pagination safety check failed.",
        errCode,
        500,
        undefined,
        req
      );
    }

    const sliceError = (err: { code?: string | null; message?: string | null } | null | undefined) =>
      Boolean(err && !isMissingRelationError(err));

    const expensesData = (expensesRes.data || []) as unknown as CashflowExpenseLike[];
    const incomeData = (incomeRes.data || []) as unknown as CashflowIncomeLike[];
    const monthlySummary = computeMonthlyCashflowTotals(expensesData, incomeData);

    return apiSuccess(
      {
        month: activeMonth,
        monthlySummary,
        accounts: accountsRes.data || [],
        expenses: expensesData,
        income: incomeData,
        transfers: transfersRes.data || [],
        crypto_holdings: cryptoRes.error ? null : cryptoRes.data || [],
        stock_holdings: stocksRes.error ? null : stocksRes.data || [],
        mutual_fund_holdings: mfRes.error ? null : mfRes.data || [],
        bond_holdings: bondsRes.error ? null : bondsRes.data || [],
        bullion_holdings: bullionRes.error ? null : bullionRes.data || [],
        family_goals: goalsRes.error ? null : goalsRes.data || [],
        sliceErrors: {
          crypto: sliceError(cryptoRes.error),
          stocks: sliceError(stocksRes.error),
          mutualFunds: sliceError(mfRes.error),
          bonds: sliceError(bondsRes.error),
          bullion: sliceError(bullionRes.error),
          goals: sliceError(goalsRes.error),
        },
      },
      undefined,
      200,
      req
    );
  },
});
