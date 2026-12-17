/**
 * Budget Status Tool for arthaX MCP Server
 * Compares defined budget limits with actual category expenditures using alias-normalized matching.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "../../types/database.types";
import { normalizeCategoryName } from "../../utils/budgetUtils";
import { getCurrentMonthYear } from "../../utils/monthUtils";
import { addMoney, roundMoney, subMoney } from "../../utils/money";
import { expandExpenseCategoryAllocations, parseExpenseSemantics } from "../../utils/transactionSemantics";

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
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(currentMonth)) {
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

  // Filter budgets in JS to match target month when month_year is present (preserving single-.eq mock compatibility)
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
