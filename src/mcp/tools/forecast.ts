/**
 * Cash Flow Forecast & Liquidity Runway Tool for arthaX MCP Server
 * Computes historical monthly burn, savings rate, runway months, and upcoming recurring schedules.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "../../types/database.types";
import { invokePythonAfce, unwrapPythonAfceData } from "../../lib/backend/pythonAfceClient";
import { getCurrentMonthYear, computePrevMonth, getLocalDateString } from "../../utils/monthUtils";
import { addMoney, roundMoney, subMoney } from "../../utils/money";
import { getSignedNetExpenseAmount, parseExpenseSemantics } from "../../utils/transactionSemantics";

export async function handleGetCashFlowForecast(
  db: SupabaseClient<Database>,
  userId: string,
  monthsHistory: number = 6
) {
  const lookback = Math.min(Math.max(Math.trunc(monthsHistory) || 6, 1), 24);
  const currentMonth = getCurrentMonthYear();
  let startMonth = currentMonth;
  for (let i = 1; i < lookback; i++) {
    startMonth = computePrevMonth(startMonth, "2020-01");
  }
  const startDate = `${startMonth}-01`;
  const todayStr = getLocalDateString(new Date(), "Asia/Kolkata");

  const [accountsRes, expensesRes, incomeRes, recurringRes] = await Promise.all([
    db.from("accounts").select("id, name, type, classification, balance").eq("user_id", userId),
    db
      .from("expenses")
      .select("amount, category, title, notes, expense_date, transaction_type, transfer_id, tags")
      .eq("user_id", userId)
      .gte("expense_date", startDate)
      .lte("expense_date", todayStr),
    db
      .from("income")
      .select("amount, received_date")
      .eq("user_id", userId)
      .gte("received_date", startDate)
      .lte("received_date", todayStr),
    db
      .from("recurring_rules")
      .select("id, title, amount, transaction_type, frequency, next_run_date, category")
      .eq("user_id", userId)
      .eq("is_active", true)
      .order("next_run_date", { ascending: true }),
  ]);

  if (accountsRes.error) throw new Error(`Failed to fetch accounts: ${accountsRes.error.message}`);
  if (expensesRes.error) throw new Error(`Failed to fetch expenses: ${expensesRes.error.message}`);
  if (incomeRes.error) throw new Error(`Failed to fetch income: ${incomeRes.error.message}`);

  let liquidCash = 0;
  for (const acc of accountsRes.data || []) {
    const cls = String(acc.classification || "").toLowerCase();
    const typ = String(acc.type || "").toLowerCase();
    const isLiab = cls === "liability" || (cls !== "asset" && /credit|loan|borrow/.test(typ));
    if (!isLiab && !/investment|demat|broker/.test(typ)) {
      liquidCash = addMoney(liquidCash, roundMoney(acc.balance));
    }
  }

  const monthBuckets = new Map<string, { income: number; expense: number }>();
  for (const exp of expensesRes.data || []) {
    const expRecord = exp as unknown as {
      transaction_type?: string | null;
      tags?: unknown;
      transfer_id?: string | null;
    };
    const cat = String(exp.category || "").toLowerCase();
    const title = String(exp.title || "").toLowerCase();
    const notes = String(exp.notes || "").toLowerCase();
    const txType = String(expRecord.transaction_type || "").toLowerCase();
    const tags = Array.isArray(expRecord.tags)
      ? expRecord.tags.map((t) => String(t).toLowerCase())
      : [];
    const isTransferOrFamily =
      Boolean(expRecord.transfer_id) ||
      txType === "transfer_out" ||
      txType === "transfer_in" ||
      txType === "transfer" ||
      txType === "internal_transfer" ||
      tags.some((t) => t === "family" || t === "family_support" || t === "transfer" || t === "internal_transfer") ||
      (cat.includes("family") && (title.includes("sent") || notes.includes("family transfer"))) ||
      cat === "transfer" ||
      title.startsWith("transfer to") ||
      title.startsWith("transfer from");
    if (isTransferOrFamily || parseExpenseSemantics(exp).excludeFromCashflow) {
      continue;
    }
    const mKey = String(exp.expense_date || "").slice(0, 7);
    if (!mKey) continue;
    const entry = monthBuckets.get(mKey) || { income: 0, expense: 0 };
    entry.expense = addMoney(entry.expense, Math.max(0, roundMoney(getSignedNetExpenseAmount(exp))));
    monthBuckets.set(mKey, entry);
  }

  for (const inc of incomeRes.data || []) {
    const mKey = String(inc.received_date || "").slice(0, 7);
    if (!mKey) continue;
    const entry = monthBuckets.get(mKey) || { income: 0, expense: 0 };
    entry.income = addMoney(entry.income, Math.max(0, roundMoney(inc.amount)));
    monthBuckets.set(mKey, entry);
  }

  const monthlyHistory = Array.from(monthBuckets.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, vals]) => ({
      month,
      income: vals.income,
      expense: vals.expense,
      netSavings: subMoney(vals.income, vals.expense),
    }));

  const expenseSeries = monthlyHistory.map((m) => m.expense);
  const runwayRes = await invokePythonAfce<Record<string, unknown>>({
    path: "/api/py/forecast/runway",
    userId,
    method: "POST",
    body: {
      liquid_cash: Math.max(0, liquidCash),
      monthly_expenses: expenseSeries.length > 0 ? expenseSeries : [0],
    },
    timeoutMs: 4000,
  });
  const runway = runwayRes.ok && runwayRes.data ? unwrapPythonAfceData(runwayRes.data) : null;
  if (!runway) {
    throw new Error("Cash flow runway engine (Python AFCE) is temporarily unavailable.");
  }

  const activeRules = recurringRes.error ? [] : recurringRes.data || [];
  const freqMonthlyFactor = (freq: string): number => {
    const f = freq.toLowerCase();
    if (f === "daily") return 30;
    if (f === "weekly") return 4.33;
    if (f === "biweekly" || f === "fortnightly") return 2.17;
    if (f === "quarterly") return 1 / 3;
    if (f === "half-yearly" || f === "semi-annual") return 1 / 6;
    if (f === "yearly" || f === "annual" || f === "annually") return 1 / 12;
    return 1;
  };

  let recurringMonthlyExpense = 0;
  let recurringMonthlyIncome = 0;
  for (const r of activeRules) {
    const monthlyEq = roundMoney(Number(r.amount || 0) * freqMonthlyFactor(String(r.frequency || "monthly")));
    if (r.transaction_type === "expense") recurringMonthlyExpense = addMoney(recurringMonthlyExpense, monthlyEq);
    if (r.transaction_type === "income") recurringMonthlyIncome = addMoney(recurringMonthlyIncome, monthlyEq);
  }

  return {
    currency: "INR",
    liquidCash: roundMoney(liquidCash),
    monthsAnalyzed: lookback,
    monthlyHistory,
    runway,
    recurringCommitments: {
      activeRulesCount: activeRules.length,
      estimatedMonthlyOutflow: recurringMonthlyExpense,
      estimatedMonthlyInflow: recurringMonthlyIncome,
      upcomingRules: activeRules.slice(0, 10),
    },
  };
}
