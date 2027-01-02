/**
 * Budget Status & Management Tools for arthaX MCP Server
 * Reads monthly budget utilization and supports full create, batch_create, update, and delete.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "../../types/database.types";
import { normalizeCategoryName } from "../../utils/budgetUtils";
import { getCurrentMonthYear } from "../../utils/monthUtils";
import { addMoney, roundMoney, subMoney } from "../../utils/money";
import { expandExpenseCategoryAllocations, parseExpenseSemantics } from "../../utils/transactionSemantics";
import { MONTH_YEAR_REGEX, safeInvalidateCaches, validatePositiveFiniteAmount, validateUuid } from "./helpers";

function isTransferOrFamilyExpense(exp: Record<string, unknown>): boolean {
  const txType = String(exp.transaction_type || "").toLowerCase();
  if (txType === "transfer_out" || txType === "transfer_in" || txType === "transfer") return true;
  if (exp.transfer_id) return true;
  const tags = Array.isArray(exp.tags) ? exp.tags : [];
  if (tags.some((t) => ["family", "family_support", "transfer", "internal_transfer"].includes(String(t || "").toLowerCase()))) {
    return true;
  }
  const cat = String(exp.category || "").toLowerCase();
  const title = String(exp.title || "").toLowerCase();
  const notes = String(exp.notes || "").toLowerCase();
  if (cat.includes("family") && (title.includes("sent") || notes.includes("family transfer"))) return true;
  if (title.includes("money sent to") || notes.includes("family support transfer") || notes.includes("family allowance")) return true;
  if (cat === "transfer" || title.startsWith("transfer to") || title.startsWith("transfer from")) return true;
  return false;
}

export async function handleGetBudgets(
  db: SupabaseClient<Database>,
  userId: string,
  month?: string
) {
  const currentMonth = month || getCurrentMonthYear();
  if (!MONTH_YEAR_REGEX.test(currentMonth)) {
    throw new Error("Invalid month format: expected YYYY-MM.");
  }
  const [year, monthNum] = currentMonth.split("-").map(Number);
  const lastDay = new Date(Date.UTC(year, monthNum, 0)).getUTCDate();
  const startDate = `${currentMonth}-01`;
  const endDate = `${currentMonth}-${String(lastDay).padStart(2, "0")}`;

  const [budgetsRes, expensesRes] = await Promise.all([
    db.from("budgets").select("*").eq("user_id", userId),
    db
      .from("expenses")
      .select("id, category, amount, expense_date, title, notes, transaction_type, transfer_id, tags")
      .eq("user_id", userId)
      .gte("expense_date", startDate)
      .lte("expense_date", endDate),
  ]);

  if (budgetsRes.error) throw new Error(`Failed to fetch budgets: ${budgetsRes.error.message}`);
  if (expensesRes.error) throw new Error(`Failed to fetch expenses: ${expensesRes.error.message}`);

  const expensesByNormalizedCat: Record<string, number> = {};
  for (const exp of expensesRes.data || []) {
    if (isTransferOrFamilyExpense(exp as unknown as Record<string, unknown>)) continue;
    if (parseExpenseSemantics(exp).excludeFromCashflow) continue;
    for (const alloc of expandExpenseCategoryAllocations(exp)) {
      const norm = normalizeCategoryName(alloc.category || "Uncategorized").trim().toLowerCase();
      expensesByNormalizedCat[norm] = addMoney(
        expensesByNormalizedCat[norm] || 0,
        Math.max(0, roundMoney(alloc.amount))
      );
    }
  }

  interface BudgetRow {
    id?: string;
    category?: string | null;
    month_year?: string | null;
    amount?: number | string | null;
    monthly_limit?: number | string | null;
  }

  const scopedBudgets = ((budgetsRes.data || []) as BudgetRow[]).filter(
    (b) => !b.month_year || String(b.month_year).slice(0, 7) === currentMonth
  );

  const budgets = scopedBudgets.map((b) => {
    const limit = roundMoney(Number(b.amount ?? b.monthly_limit ?? 0));
    const normBudgetKey = normalizeCategoryName(b.category || "Uncategorized").trim().toLowerCase();
    const spent = Math.max(0, roundMoney(expensesByNormalizedCat[normBudgetKey] || 0));
    const remaining = subMoney(limit, spent);
    const percentageUsed = limit > 0 ? Number(((spent / limit) * 100).toFixed(1)) : 0;

    return {
      id: b.id,
      category: b.category,
      monthYear: b.month_year || currentMonth,
      limit,
      spent,
      remaining,
      percentageUsed,
      isOverBudget: spent > limit,
    };
  });

  const totalBudgetLimit = budgets.reduce((sum, b) => addMoney(sum, b.limit), 0);
  const totalBudgetSpent = budgets.reduce((sum, b) => addMoney(sum, b.spent), 0);

  return {
    month: currentMonth,
    budgets,
    summary: {
      totalBudgetLimit,
      totalBudgetSpent,
      totalRemaining: subMoney(totalBudgetLimit, totalBudgetSpent),
      overallPercentageUsed:
        totalBudgetLimit > 0 ? Number(((totalBudgetSpent / totalBudgetLimit) * 100).toFixed(1)) : 0,
    },
  };
}

export interface ManageBudgetParams {
  action: "create" | "batch_create" | "update" | "delete";
  id?: string;
  category?: string;
  amount?: number;
  period?: "monthly" | "quarterly" | "yearly";
  monthYear?: string;
  alertThreshold?: number;
  notes?: string | null;
  items?: Array<{
    category: string;
    amount: number;
    period?: "monthly" | "quarterly" | "yearly";
    monthYear?: string;
    alertThreshold?: number;
    notes?: string | null;
  }>;
}

export async function handleManageBudget(
  db: SupabaseClient<Database>,
  userId: string,
  params: ManageBudgetParams
) {
  const defaultMonth = getCurrentMonthYear();

  if (params.action === "create" || params.action === "batch_create") {
    const rawItems =
      params.action === "batch_create"
        ? params.items || []
        : [
            {
              category: params.category || "",
              amount: params.amount ?? 0,
              period: params.period,
              monthYear: params.monthYear,
              alertThreshold: params.alertThreshold,
              notes: params.notes,
            },
          ];
    if (rawItems.length === 0) {
      throw new Error("At least one budget item is required.");
    }

    const payload = rawItems.map((item) => {
      if (!item.category?.trim()) throw new Error("Budget category is required.");
      validatePositiveFiniteAmount(item.amount, "Budget amount");
      const m = item.monthYear || defaultMonth;
      if (!MONTH_YEAR_REGEX.test(m)) throw new Error(`Invalid monthYear "${m}": expected YYYY-MM.`);
      return {
        user_id: userId,
        category: item.category.trim(),
        amount: roundMoney(item.amount),
        period: item.period || "monthly",
        month_year: m,
        alert_threshold: item.alertThreshold ?? 80,
        notes: item.notes?.trim() || null,
      };
    });

    const { data, error } = await db
      .from("budgets")
      .insert(payload)
      .select("id, user_id, category, amount, period, month_year, alert_threshold, notes, created_at");

    if (error) {
      throw new Error(`Failed to create budget(s): ${error.message}`);
    }

    const months = Array.from(new Set(payload.map((p) => p.month_year)));
    await Promise.all(months.map((monthPrefix) => safeInvalidateCaches(userId, ["BUDGETS", "ANALYTICS"], { monthPrefix })));

    return {
      success: true,
      created: data || [],
      count: (data || []).length,
    };
  }

  if (params.action === "update") {
    const budgetId = validateUuid(params.id, "budget id");
    const patch: Record<string, unknown> = {};
    if (params.category !== undefined) patch.category = params.category.trim();
    if (params.amount !== undefined) {
      validatePositiveFiniteAmount(params.amount, "Budget amount");
      patch.amount = roundMoney(params.amount);
    }
    if (params.period !== undefined) patch.period = params.period;
    if (params.monthYear !== undefined) {
      if (!MONTH_YEAR_REGEX.test(params.monthYear)) throw new Error("Invalid monthYear: expected YYYY-MM.");
      patch.month_year = params.monthYear;
    }
    if (params.alertThreshold !== undefined) patch.alert_threshold = params.alertThreshold;
    if (params.notes !== undefined) patch.notes = params.notes?.trim() || null;

    if (Object.keys(patch).length === 0) {
      throw new Error("At least one field must be provided to update a budget.");
    }

    const { data, error } = await db
      .from("budgets")
      .update(patch as never)
      .eq("id", budgetId)
      .eq("user_id", userId)
      .select("id, user_id, category, amount, period, month_year, alert_threshold, notes, created_at")
      .maybeSingle();

    if (error) throw new Error(`Failed to update budget: ${error.message}`);
    if (!data) throw new Error("Budget record not found or unauthorized.");

    await safeInvalidateCaches(userId, ["BUDGETS", "ANALYTICS"], {
      monthPrefix: String(data.month_year || "").slice(0, 7) || undefined,
    });

    return { success: true, budget: data };
  }

  // delete
  const budgetId = validateUuid(params.id, "budget id");
  const { data, error } = await db
    .from("budgets")
    .delete()
    .eq("id", budgetId)
    .eq("user_id", userId)
    .select("id, month_year")
    .maybeSingle();

  if (error) throw new Error(`Failed to delete budget: ${error.message}`);
  if (!data) throw new Error("Budget record not found or unauthorized.");

  await safeInvalidateCaches(userId, ["BUDGETS", "ANALYTICS"], {
    monthPrefix: typeof data.month_year === "string" ? data.month_year.slice(0, 7) : undefined,
  });

  return { success: true, deleted: true, id: budgetId };
}
