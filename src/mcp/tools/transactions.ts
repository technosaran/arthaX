/**
 * Transaction Query Tool for arthaX MCP Server
 * Queries expenses, income, and transfers across user accounts with flexible filters.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "../../types/database.types";
import { getMonthBounds } from "../../lib/backend/queryParams";
import { isFamilyTransfer } from "../../utils/expenseFilter";
import { MONTH_YEAR_REGEX, UUID_REGEX, ISO_DATE_REGEX } from "./helpers";

export interface TransactionFilters {
  type?: "all" | "expense" | "income" | "transfer";
  accountId?: string;
  category?: string;
  month?: string;
  search?: string;
  startDate?: string;
  endDate?: string;
  limit?: number;
}

export async function handleQueryTransactions(
  db: SupabaseClient<Database>,
  userId: string,
  filters: TransactionFilters = {}
) {
  const targetType = filters.type || "all";
  const limit = Math.min(100, Math.max(1, filters.limit || 20));
  if (filters.accountId && !UUID_REGEX.test(filters.accountId)) {
    throw new Error("Invalid accountId format: must be a valid UUID.");
  }
  if (filters.month && !MONTH_YEAR_REGEX.test(filters.month)) {
    throw new Error("Invalid month format: expected YYYY-MM.");
  }
  if (filters.startDate && !ISO_DATE_REGEX.test(filters.startDate)) {
    throw new Error("Invalid startDate format: expected YYYY-MM-DD.");
  }
  if (filters.endDate && !ISO_DATE_REGEX.test(filters.endDate)) {
    throw new Error("Invalid endDate format: expected YYYY-MM-DD.");
  }

  let effectiveStartDate = filters.startDate;
  let effectiveEndDate = filters.endDate;
  if (filters.month && !effectiveStartDate && !effectiveEndDate) {
    const bounds = getMonthBounds(filters.month);
    effectiveStartDate = bounds.start;
    effectiveEndDate = bounds.end;
  }

  const cleanSearch = filters.search?.replace(/[,()%"']/g, " ").trim().toLowerCase() || "";

  interface QueryTransactionItem {
    id: string;
    type: "EXPENSE" | "INCOME" | "TRANSFER";
    title: string | null;
    amount: number;
    category: string | null;
    date: string;
    notes: string | null;
    tags?: string[] | null;
    accountId?: string | null;
    fromAccountId?: string | null;
    toAccountId?: string | null;
    createdAt: string | null;
  }

  const results: QueryTransactionItem[] = [];

  if (targetType === "all" || targetType === "expense") {
    let q = db
      .from("expenses")
      .select("id, title, amount, category, expense_date, notes, tags, account_id, created_at")
      .eq("user_id", userId);

    if (filters.accountId) q = q.eq("account_id", filters.accountId);
    if (filters.category) q = q.eq("category", filters.category);
    if (effectiveStartDate) q = q.gte("expense_date", effectiveStartDate);
    if (effectiveEndDate) q = q.lte("expense_date", effectiveEndDate);

    const fetchLimit = cleanSearch || targetType === "expense" ? Math.min(100, limit * 3) : limit;
    const { data: expenses, error } = await q.order("expense_date", { ascending: false }).limit(fetchLimit);
    if (error) throw new Error(`Failed to query expenses: ${error.message}`);

    for (const exp of expenses || []) {
      if (targetType === "expense" && isFamilyTransfer(exp)) {
        continue;
      }
      if (cleanSearch) {
        const hay = `${exp.title || ""} ${exp.notes || ""} ${exp.category || ""}`.toLowerCase();
        if (!hay.includes(cleanSearch)) continue;
      }
      results.push({
        id: exp.id,
        type: "EXPENSE",
        title: exp.title,
        amount: Number(exp.amount),
        category: exp.category,
        date: exp.expense_date,
        notes: exp.notes,
        tags: exp.tags,
        accountId: exp.account_id,
        createdAt: exp.created_at,
      });
    }
  }

  if (targetType === "all" || targetType === "income") {
    let q = db
      .from("income")
      .select("id, title, amount, category, received_date, notes, tags, account_id, created_at")
      .eq("user_id", userId);

    if (filters.accountId) q = q.eq("account_id", filters.accountId);
    if (filters.category) q = q.eq("category", filters.category);
    if (effectiveStartDate) q = q.gte("received_date", effectiveStartDate);
    if (effectiveEndDate) q = q.lte("received_date", effectiveEndDate);

    const fetchLimit = cleanSearch ? Math.min(100, limit * 3) : limit;
    const { data: incomes, error } = await q.order("received_date", { ascending: false }).limit(fetchLimit);
    if (error) throw new Error(`Failed to query income: ${error.message}`);

    for (const inc of incomes || []) {
      if (cleanSearch) {
        const hay = `${inc.title || ""} ${inc.notes || ""} ${inc.category || ""}`.toLowerCase();
        if (!hay.includes(cleanSearch)) continue;
      }
      results.push({
        id: inc.id,
        type: "INCOME",
        title: inc.title,
        amount: Number(inc.amount),
        category: inc.category,
        date: inc.received_date,
        notes: inc.notes,
        tags: inc.tags,
        accountId: inc.account_id,
        createdAt: inc.created_at,
      });
    }
  }

  if ((targetType === "all" || targetType === "transfer") && !filters.category) {
    let q = db
      .from("transfers")
      .select("id, from_account_id, to_account_id, amount, transfer_date, notes, created_at")
      .eq("user_id", userId);

    if (filters.accountId) {
      q = q.or(`from_account_id.eq.${filters.accountId},to_account_id.eq.${filters.accountId}`);
    }
    if (effectiveStartDate) q = q.gte("transfer_date", effectiveStartDate);
    if (effectiveEndDate) q = q.lte("transfer_date", effectiveEndDate);

    const fetchLimit = cleanSearch ? Math.min(100, limit * 3) : limit;
    const { data: transfers, error } = await q.order("transfer_date", { ascending: false }).limit(fetchLimit);
    if (error) throw new Error(`Failed to query transfers: ${error.message}`);

    for (const t of transfers || []) {
      if (cleanSearch) {
        const hay = `${t.notes || ""} transfer`.toLowerCase();
        if (!hay.includes(cleanSearch)) continue;
      }
      results.push({
        id: t.id,
        type: "TRANSFER",
        title: `Transfer to ${t.to_account_id}`,
        amount: Number(t.amount),
        category: "Transfer",
        date: t.transfer_date,
        notes: t.notes,
        fromAccountId: t.from_account_id,
        toAccountId: t.to_account_id,
        createdAt: t.created_at,
      });
    }
  }

  results.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
  const sliced = results.slice(0, limit);

  return {
    transactions: sliced,
    count: sliced.length,
    filters: {
      type: targetType,
      limit,
      category: filters.category,
      month: filters.month,
      search: filters.search,
      startDate: effectiveStartDate,
      endDate: effectiveEndDate,
    },
  };
}
