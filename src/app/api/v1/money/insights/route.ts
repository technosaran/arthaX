import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiError, apiSuccess } from "@/utils/apiResponse";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { fetchAllPagedRows } from "@/lib/backend/queryParams";
import { isTransferOrExcludedExpense, isTransferOrExcludedIncome } from "@/utils/expenseFilter";
import { getSignedNetExpenseAmount, parseExpenseSemantics, type ExpenseSemanticInput } from "@/utils/transactionSemantics";
import { normalizeCategoryName } from "@/utils/budgetUtils";
import { isMissingRelationError } from "@/utils/supabaseErrors";
import { logger } from "@/utils/logger";
import { mulMoney, roundMoney } from "@/utils/money";
import {
  computeMoneyInsights,
  type InsightExpenseEntry,
  type InsightIncomeEntry,
  type InsightInvestmentEntry,
  type InsightsPeriodKey,
} from "@/utils/moneyInsightsEngine";

const VALID_PERIODS = new Set<InsightsPeriodKey>(["month", "last_month", "12m", "ytd", "custom"]);

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60, keyPrefix: "money_insights_get" },
  handler: async ({ userId, query, req }) => {
    const rawPeriod = (query.get("period") || "month") as InsightsPeriodKey;
    const period: InsightsPeriodKey = VALID_PERIODS.has(rawPeriod) ? rawPeriod : "month";
    const customFrom = query.get("from");
    const customTo = query.get("to");
    const categoriesParam = query.get("categories");
    const selectedCategories = categoriesParam
      ? categoriesParam
          .split(",")
          .map((c) => c.trim())
          .filter(Boolean)
      : null;

    const fetchOptionalSlice = async <T,>(
      sourceName: string,
      fn: () => PromiseLike<{ data?: T[] | null; error?: { code?: string | null; message?: string | null } | null }>
    ): Promise<T[]> => {
      const res = await fn();
      if (res?.error) {
        if (isMissingRelationError(res.error)) return [];
        logger.error(`Money insights optional slice failed for ${sourceName}`, "MoneyInsightsAPI", res.error, {
          userId,
          sourceName,
        });
        throw new Error(`Failed to load ${sourceName} for money insights.`);
      }
      return Array.isArray(res?.data) ? res.data : [];
    };

    let expensesRes;
    let incomeRes;
    let recurringRules;
    let stockTx;
    let mfTx;

    try {
      [expensesRes, incomeRes, recurringRules, stockTx, mfTx] = await Promise.all([
        fetchAllPagedRows<
          ExpenseSemanticInput & {
            id: string;
            title?: string | null;
            expense_date?: string | null;
            recurring_rule_id?: string | null;
          }
        >(() =>
          supabaseAdmin
            .from("expenses")
            .select("id, title, amount, category, expense_date, notes, tags, transaction_type, transfer_id, recurring_rule_id")
            .eq("user_id", userId!)
            .order("expense_date", { ascending: false })
            .order("id", { ascending: false })
        ),
        fetchAllPagedRows<{
          id: string;
          title?: string | null;
          amount: number | string;
          category?: string | null;
          received_date?: string | null;
          transaction_type?: string | null;
          transfer_id?: string | null;
          recurring_rule_id?: string | null;
        }>(() =>
          supabaseAdmin
            .from("income")
            .select("id, title, amount, category, received_date, transaction_type, transfer_id, recurring_rule_id")
            .eq("user_id", userId!)
            .order("received_date", { ascending: false })
            .order("id", { ascending: false })
        ),
        fetchOptionalSlice<{ title?: string | null }>("recurring_rules", () =>
          supabaseAdmin.from("recurring_rules").select("title").eq("user_id", userId!).eq("is_active", true)
        ),
        fetchOptionalSlice<{ id: string; symbol?: string | null; type?: string | null; transaction_type?: string | null; quantity?: number | null; price?: number | null; total_amount?: number | null; transaction_date?: string | null }>("stock_transactions", () =>
          supabaseAdmin
            .from("stock_transactions")
            .select("id, symbol, type, transaction_type, quantity, price, total_amount, transaction_date")
            .eq("user_id", userId!)
            .order("transaction_date", { ascending: false })
            .limit(500)
        ),
        fetchOptionalSlice<{ id: string; scheme_name?: string | null; type?: string | null; transaction_type?: string | null; amount?: number | null; transaction_date?: string | null }>("mutual_fund_transactions", () =>
          supabaseAdmin
            .from("mutual_fund_transactions")
            .select("id, scheme_name, type, transaction_type, amount, transaction_date")
            .eq("user_id", userId!)
            .order("transaction_date", { ascending: false })
            .limit(500)
        ),
      ]);
    } catch (err) {
      logger.error("Money insights query failed", "MoneyInsightsAPI", err, { userId });
      return apiError("Failed to compute money insights.", "DATABASE_ERROR", 500, undefined, req);
    }

    if (expensesRes.error || incomeRes.error) {
      return apiError("Failed to compute money insights.", "DATABASE_ERROR", 500, undefined, req);
    }

    const recurringTitleSet = new Set(
      recurringRules.map((r) => String(r.title || "").trim().toLowerCase()).filter(Boolean)
    );

    const expenses: InsightExpenseEntry[] = [];
    for (const row of expensesRes.data || []) {
      if (isTransferOrExcludedExpense(row)) continue;
      const sem = parseExpenseSemantics(row);
      if (sem.excludeFromCashflow) continue;
      const net = getSignedNetExpenseAmount(row);
      if (net <= 0) continue;
      const cat = normalizeCategoryName(String(row.category || "Other"));
      const isInv = /invest|sip|mutual\s*fund|equity|ppf|nps/i.test(cat);
      const titleLower = String(row.title || "").trim().toLowerCase();
      const hasRecTag = Array.isArray(row.tags) && row.tags.some((t) => /recurring|auto/i.test(String(t)));
      const isRecurring = Boolean(row.recurring_rule_id || hasRecTag || recurringTitleSet.has(titleLower));

      expenses.push({
        id: row.id,
        title: String(row.title || cat),
        amount: roundMoney(net),
        category: cat,
        date: String(row.expense_date || "").slice(0, 10),
        isRecurring,
        isInvestment: isInv,
      });
    }

    const incomes: InsightIncomeEntry[] = [];
    for (const row of incomeRes.data || []) {
      if (isTransferOrExcludedIncome(row)) continue;
      const amt = roundMoney(Number(row.amount) || 0);
      if (amt <= 0) continue;
      const cat = String(row.category || "Salary").trim() || "Salary";
      incomes.push({
        id: row.id,
        title: String(row.title || cat),
        amount: amt,
        category: cat,
        date: String(row.received_date || "").slice(0, 10),
        isRecurring: Boolean(row.recurring_rule_id || /salary/i.test(cat)),
      });
    }

    const investments: InsightInvestmentEntry[] = [];
    for (const st of stockTx) {
      const t = String(st.type || st.transaction_type || "").toUpperCase();
      if (t !== "BUY" && t !== "SIP") continue;
      const amt = roundMoney(Number(st.total_amount) || mulMoney(Number(st.quantity) || 0, Number(st.price) || 0));
      if (amt <= 0) continue;
      investments.push({
        id: `st-${st.id}`,
        title: String(st.symbol || "Stock Buy"),
        amount: amt,
        category: "Investment",
        date: String(st.transaction_date || "").slice(0, 10),
      });
    }
    for (const mf of mfTx) {
      const t = String(mf.type || mf.transaction_type || "").toUpperCase();
      if (t !== "BUY" && t !== "SIP" && t !== "PURCHASE") continue;
      const amt = roundMoney(Number(mf.amount) || 0);
      if (amt <= 0) continue;
      investments.push({
        id: `mf-${mf.id}`,
        title: String(mf.scheme_name || "Mutual Fund SIP"),
        amount: amt,
        category: "Investment",
        date: String(mf.transaction_date || "").slice(0, 10),
      });
    }

    const result = computeMoneyInsights({
      expenses,
      incomes,
      investments,
      period,
      customFrom,
      customTo,
      selectedCategories,
    });

    return apiSuccess(result, undefined, 200, req);
  },
});
