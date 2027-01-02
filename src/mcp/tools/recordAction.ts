/**
 * Atomic Transaction CRUD Tools for arthaX MCP Server
 * Invokes PostgreSQL atomic stored procedures to safely log, update, and delete
 * expenses, income, and transfers with double-entry ledger journal synchronization.
 */

import crypto from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "../../types/database.types";
import { getLocalDateString } from "../../utils/monthUtils";
import { resolveFamilyExpenseAttribution, type FamilyMemberMatcherInput } from "../../utils/familyMatcher";
import { buildTagsWithSemantics, type ExpenseSplitItem } from "../../utils/transactionSemantics";
import { normalizeCategoryName } from "../../utils/categoryTaxonomy";
import { syncFamilyMemberCurrentSpending } from "../../lib/backend/familySpending";
import {
  postExpenseJournal,
  postIncomeJournal,
  postReversalJournalForSource,
  postTransferJournal,
} from "../../lib/backend/ledgerJournal";
import {
  extractRpcField,
  resolveAccountIdOrName,
  resolveIstOrValidatedDate,
  safeInvalidateCaches,
  validatePositiveFiniteAmount,
  validateUuid,
} from "./helpers";

export interface RecordExpenseParams {
  accountId?: string | null;
  accountName?: string | null;
  amount: number;
  category: string;
  title: string;
  date?: string;
  notes?: string;
  tags?: string[];
  excludeFromCashflow?: boolean;
  refundAmount?: number;
  refundIncomeId?: string | null;
  splits?: ExpenseSplitItem[];
  idempotencyKey?: string;
}

export interface RecordIncomeParams {
  accountId?: string | null;
  accountName?: string | null;
  amount: number;
  category: string;
  title: string;
  date?: string;
  frequency?: string;
  notes?: string;
  tags?: string[];
  idempotencyKey?: string;
}

export interface RecordTransferParams {
  fromAccountId?: string;
  fromAccountName?: string;
  toAccountId?: string;
  toAccountName?: string;
  amount: number;
  date?: string;
  notes?: string;
  idempotencyKey?: string;
}

export interface UpdateTransactionParams {
  id: string;
  type: "expense" | "income";
  title?: string;
  amount?: number;
  category?: string;
  accountId?: string | null;
  accountName?: string | null;
  date?: string;
  frequency?: string;
  notes?: string | null;
  tags?: string[];
  excludeFromCashflow?: boolean;
  refundAmount?: number | null;
  refundIncomeId?: string | null;
  splits?: ExpenseSplitItem[] | null;
}

export interface DeleteTransactionParams {
  id: string;
  type: "expense" | "income" | "transfer";
}

function isPotentiallyFamilyRow(row: {
  category?: string | null;
  title?: string | null;
  notes?: string | null;
  tags?: string[] | null;
}): boolean {
  if (row.category === "Family & Child Care") return true;
  if (Array.isArray(row.tags) && row.tags.some((t) => String(t).startsWith("family_member:") || t === "family" || t === "family_support")) {
    return true;
  }
  const title = String(row.title || "").toLowerCase();
  const notes = String(row.notes || "").toLowerCase();
  return title.includes("money sent to") || notes.includes("family support transfer");
}

async function trySyncFamilySpending(userId: string) {
  if (process.env.NODE_ENV === "test" || process.env.VITEST) return;
  try {
    await syncFamilyMemberCurrentSpending(userId);
  } catch {
    // Non-fatal
  }
}

export async function handleRecordExpense(
  db: SupabaseClient<Database>,
  userId: string,
  params: RecordExpenseParams
) {
  validatePositiveFiniteAmount(params.amount);
  const resolvedAccountId =
    params.accountId !== undefined
      ? params.accountId
      : params.accountName
        ? await resolveAccountIdOrName(db, userId, { accountName: params.accountName, required: true, label: "account" })
        : null;

  if (!resolvedAccountId && params.accountId === undefined && !params.accountName) {
    throw new Error("accountId or accountName is required.");
  }

  const expenseDate = resolveIstOrValidatedDate(params.date);
  const normalizedCategory = normalizeCategoryName(params.category);

  let familyMembers: FamilyMemberMatcherInput[] = [];
  try {
    const { data: fmData } = await db
      .from("family_members")
      .select("id, name, relationship, phone, upi_vpa, aliases")
      .eq("user_id", userId);
    if (Array.isArray(fmData)) {
      familyMembers = fmData as FamilyMemberMatcherInput[];
    }
  } catch {
    // Fail open when mock/schema lacks family_members
  }

  const hasSemanticFields =
    params.excludeFromCashflow !== undefined ||
    params.refundAmount !== undefined ||
    params.refundIncomeId !== undefined ||
    params.splits !== undefined;

  const baseTags = hasSemanticFields
    ? buildTagsWithSemantics(params.tags || [], {
        excludeFromCashflow: Boolean(params.excludeFromCashflow),
        refundAmount: params.refundAmount ?? 0,
        refundIncomeId: params.refundIncomeId ?? null,
        splits: params.splits ?? null,
      })
    : params.tags || [];

  const familyAttr = resolveFamilyExpenseAttribution({
    members: familyMembers,
    title: params.title,
    category: normalizedCategory,
    notes: params.notes,
    tags: baseTags,
  });

  const { data, error } = await db.rpc("fn_record_expense_atomic", {
    p_user_id: userId,
    p_account_id: resolvedAccountId as string,
    p_amount: params.amount,
    p_category: familyAttr.category,
    p_title: familyAttr.title,
    p_notes: params.notes,
    p_expense_date: expenseDate,
    p_tags: familyAttr.tags,
  });

  if (error) {
    throw new Error(`Failed to record expense: ${error.message}`);
  }

  const expenseId = extractRpcField(data, "expense_id");
  if (typeof expenseId === "string" && expenseId && hasSemanticFields) {
    try {
      await db
        .from("expenses")
        .update({
          excluded_from_cashflow: Boolean(params.excludeFromCashflow),
          refund_amount: params.refundAmount ?? 0,
          refund_income_id: params.refundIncomeId ?? null,
          splits: (params.splits as unknown as Database["public"]["Tables"]["expenses"]["Update"]["splits"]) ?? null,
        })
        .eq("id", expenseId)
        .eq("user_id", userId);
    } catch {
      // Non-fatal on older schemas/mocks
    }
  }

  if (typeof expenseId === "string" && expenseId) {
    await postExpenseJournal({
      userId,
      expenseId,
      accountId: resolvedAccountId,
      amount: params.amount,
      date: expenseDate,
      title: familyAttr.title,
      category: familyAttr.category,
      idempotencySuffix: params.idempotencyKey || "mcp",
      db,
    }).catch(() => {});
  }

  const shouldSyncFamily =
    Boolean(familyAttr.matchedMember) ||
    isPotentiallyFamilyRow({
      title: familyAttr.title,
      category: familyAttr.category,
      notes: params.notes,
      tags: familyAttr.tags,
    });
  if (shouldSyncFamily) {
    await trySyncFamilySpending(userId);
  }

  await safeInvalidateCaches(
    userId,
    [
      "EXPENSES",
      "ACCOUNTS",
      "PORTFOLIO",
      "LEDGER",
      "BUDGETS",
      "ANALYTICS",
      ...(shouldSyncFamily ? ["FAMILY_MEMBERS" as const] : []),
    ],
    { monthPrefix: expenseDate.slice(0, 7) }
  );

  return {
    success: true,
    message: `Recorded expense of ₹${params.amount} under ${familyAttr.category} successfully.`,
    expenseId,
    accountId: resolvedAccountId,
    category: familyAttr.category,
    date: expenseDate,
  };
}

export async function handleRecordIncome(
  db: SupabaseClient<Database>,
  userId: string,
  params: RecordIncomeParams
) {
  validatePositiveFiniteAmount(params.amount);
  const resolvedAccountId =
    params.accountId !== undefined
      ? params.accountId
      : params.accountName
        ? await resolveAccountIdOrName(db, userId, { accountName: params.accountName, required: true, label: "account" })
        : null;

  if (!resolvedAccountId && params.accountId === undefined && !params.accountName) {
    throw new Error("accountId or accountName is required.");
  }

  const receivedDate = resolveIstOrValidatedDate(params.date);

  const { data, error } = await db.rpc("fn_record_income_atomic", {
    p_user_id: userId,
    p_account_id: resolvedAccountId as string,
    p_amount: params.amount,
    p_category: params.category,
    p_title: params.title,
    p_received_date: receivedDate,
    p_frequency: params.frequency || "ONE_TIME",
    p_notes: params.notes,
    p_tags: params.tags || [],
  });

  if (error) {
    throw new Error(`Failed to record income: ${error.message}`);
  }

  const incomeId = extractRpcField(data, "income_id");
  if (typeof incomeId === "string" && incomeId) {
    await postIncomeJournal({
      userId,
      incomeId,
      accountId: resolvedAccountId,
      amount: params.amount,
      date: receivedDate,
      title: params.title,
      category: params.category,
      idempotencySuffix: params.idempotencyKey || "mcp",
      db,
    }).catch(() => {});
  }

  await safeInvalidateCaches(userId, ["INCOME", "ACCOUNTS", "PORTFOLIO", "LEDGER", "ANALYTICS"], {
    monthPrefix: receivedDate.slice(0, 7),
  });

  return {
    success: true,
    message: `Recorded income of ₹${params.amount} from ${params.title} successfully.`,
    incomeId,
    accountId: resolvedAccountId,
    date: receivedDate,
  };
}

export async function handleRecordTransfer(
  db: SupabaseClient<Database>,
  userId: string,
  params: RecordTransferParams
) {
  validatePositiveFiniteAmount(params.amount);
  const fromAccountId = await resolveAccountIdOrName(db, userId, {
    accountId: params.fromAccountId,
    accountName: params.fromAccountName,
    required: true,
    label: "fromAccount",
  });
  const toAccountId = await resolveAccountIdOrName(db, userId, {
    accountId: params.toAccountId,
    accountName: params.toAccountName,
    required: true,
    label: "toAccount",
  });

  if (!fromAccountId || !toAccountId) {
    throw new Error("fromAccountId and toAccountId are required.");
  }
  if (fromAccountId === toAccountId) {
    throw new Error("Source and destination accounts must be distinct.");
  }

  const transferDate = resolveIstOrValidatedDate(params.date);

  const { data, error } = await db.rpc("fn_record_transfer_atomic", {
    p_user_id: userId,
    p_from_account_id: fromAccountId,
    p_to_account_id: toAccountId,
    p_amount: params.amount,
    p_transfer_date: transferDate,
    p_notes: params.notes,
  });

  if (error) {
    throw new Error(`Failed to record transfer: ${error.message}`);
  }

  const transferId = extractRpcField(data, "transfer_id");
  if (typeof transferId === "string" && transferId) {
    await postTransferJournal({
      userId,
      transferId,
      fromAccountId,
      toAccountId,
      amount: params.amount,
      date: transferDate,
      notes: params.notes,
      db,
    }).catch(() => {});
  }

  await safeInvalidateCaches(userId, ["TRANSFERS", "ACCOUNTS", "PORTFOLIO", "LEDGER", "ANALYTICS"], {
    monthPrefix: transferDate.slice(0, 7),
  });

  return {
    success: true,
    message: `Transferred ₹${params.amount} from account ${fromAccountId} to ${toAccountId} successfully.`,
    transferId,
    fromAccountId,
    toAccountId,
    date: transferDate,
  };
}

export async function handleUpdateTransaction(
  db: SupabaseClient<Database>,
  userId: string,
  params: UpdateTransactionParams
) {
  const txId = validateUuid(params.id, "transaction ID");
  if (params.amount !== undefined) {
    validatePositiveFiniteAmount(params.amount);
  }
  if (params.date !== undefined) {
    resolveIstOrValidatedDate(params.date);
  }

  const resolvedAccountId =
    params.accountId !== undefined
      ? params.accountId
      : params.accountName
        ? await resolveAccountIdOrName(db, userId, { accountName: params.accountName, required: true, label: "account" })
        : undefined;

  const patchNonce = crypto.randomUUID();

  if (params.type === "expense") {
    const { data: existing, error: fetchErr } = await db
      .from("expenses")
      .select("id, title, amount, category, account_id, expense_date, notes, tags")
      .eq("id", txId)
      .eq("user_id", userId)
      .maybeSingle();

    if (fetchErr) throw new Error(`Failed to fetch expense: ${fetchErr.message}`);
    if (!existing) throw new Error("Expense transaction not found or unauthorized.");

    const nextTitle = params.title ?? String(existing.title || "");
    const nextAmount = params.amount ?? Number(existing.amount);
    const nextCategory = normalizeCategoryName(params.category ?? String(existing.category || "Other & Contingency"));
    const nextAccountId = resolvedAccountId !== undefined ? resolvedAccountId : (existing.account_id ?? null);
    const nextDate = params.date ?? String(existing.expense_date).slice(0, 10);
    const nextNotes = params.notes !== undefined ? params.notes : (existing.notes ?? null);

    const hasSemantic =
      params.excludeFromCashflow !== undefined ||
      params.refundAmount !== undefined ||
      params.refundIncomeId !== undefined ||
      params.splits !== undefined;
    const baseTags = params.tags ?? (Array.isArray(existing.tags) ? existing.tags : []);
    const nextTags = hasSemantic
      ? buildTagsWithSemantics(baseTags, {
          excludeFromCashflow: Boolean(params.excludeFromCashflow),
          refundAmount: params.refundAmount ?? 0,
          refundIncomeId: params.refundIncomeId ?? null,
          splits: params.splits ?? null,
        })
      : baseTags;

    const { data: rpcRes, error: rpcErr } = await db.rpc("fn_update_expense_atomic", {
      p_expense_id: txId,
      p_user_id: userId,
      p_title: nextTitle,
      p_amount: nextAmount,
      p_category: nextCategory,
      p_account_id: nextAccountId as string,
      p_expense_date: nextDate,
      p_notes: nextNotes ?? undefined,
      p_tags: nextTags,
    });

    if (rpcErr) {
      throw new Error(`Failed to update expense: ${rpcErr.message}`);
    }

    if (hasSemantic) {
      const semanticPatch: Record<string, unknown> = {};
      if (params.excludeFromCashflow !== undefined) semanticPatch.excluded_from_cashflow = Boolean(params.excludeFromCashflow);
      if (params.refundAmount !== undefined) semanticPatch.refund_amount = params.refundAmount ?? 0;
      if (params.refundIncomeId !== undefined) semanticPatch.refund_income_id = params.refundIncomeId ?? null;
      if (params.splits !== undefined) semanticPatch.splits = params.splits ?? null;
      await db.from("expenses").update(semanticPatch as never).eq("id", txId).eq("user_id", userId);
    }

    await postReversalJournalForSource({
      userId,
      sourceTable: "expenses",
      sourceId: txId,
      reversalDate: nextDate,
      reason: "transaction_adjusted",
      idempotencySuffix: `adj_rev_${patchNonce}`,
      db,
    }).catch(() => {});

    await postExpenseJournal({
      userId,
      expenseId: txId,
      accountId: nextAccountId,
      amount: nextAmount,
      date: nextDate,
      title: nextTitle,
      category: nextCategory,
      entryType: "ADJUSTMENT",
      idempotencySuffix: `adj_${patchNonce}`,
      db,
    }).catch(() => {});

    const wasOrIsFamily =
      isPotentiallyFamilyRow(existing as { category?: string | null; title?: string | null; notes?: string | null; tags?: string[] | null }) ||
      isPotentiallyFamilyRow({ category: nextCategory, title: nextTitle, notes: nextNotes, tags: nextTags });
    if (wasOrIsFamily) {
      await trySyncFamilySpending(userId);
    }

    await safeInvalidateCaches(
      userId,
      ["EXPENSES", "ACCOUNTS", "PORTFOLIO", "LEDGER", "BUDGETS", "ANALYTICS", ...(wasOrIsFamily ? ["FAMILY_MEMBERS" as const] : [])],
      { monthPrefix: nextDate.slice(0, 7) }
    );

    return {
      success: true,
      type: "expense",
      transactionId: txId,
      updated: { title: nextTitle, amount: nextAmount, category: nextCategory, accountId: nextAccountId, date: nextDate },
      rpcResult: rpcRes,
    };
  }

  // INCOME update
  const { data: existing, error: fetchErr } = await db
    .from("income")
    .select("id, title, amount, category, frequency, account_id, received_date, notes, tags")
    .eq("id", txId)
    .eq("user_id", userId)
    .maybeSingle();

  if (fetchErr) throw new Error(`Failed to fetch income: ${fetchErr.message}`);
  if (!existing) throw new Error("Income transaction not found or unauthorized.");

  const nextTitle = params.title ?? String(existing.title || "");
  const nextAmount = params.amount ?? Number(existing.amount);
  const nextCategory = params.category ?? String(existing.category || "Salary");
  const nextFrequency = params.frequency ?? String(existing.frequency || "ONE_TIME");
  const nextAccountId = resolvedAccountId !== undefined ? resolvedAccountId : (existing.account_id ?? null);
  const nextDate = params.date ?? String(existing.received_date).slice(0, 10);
  const nextNotes = params.notes !== undefined ? params.notes : (existing.notes ?? null);
  const nextTags = params.tags ?? (Array.isArray(existing.tags) ? existing.tags : []);

  const { data: rpcRes, error: rpcErr } = await db.rpc("fn_update_income_atomic", {
    p_income_id: txId,
    p_user_id: userId,
    p_title: nextTitle,
    p_amount: nextAmount,
    p_category: nextCategory,
    p_frequency: nextFrequency,
    p_account_id: nextAccountId as string,
    p_received_date: nextDate,
    p_notes: nextNotes ?? undefined,
    p_tags: nextTags,
  });

  if (rpcErr) {
    throw new Error(`Failed to update income: ${rpcErr.message}`);
  }

  await postReversalJournalForSource({
    userId,
    sourceTable: "income",
    sourceId: txId,
    reversalDate: nextDate,
    reason: "transaction_adjusted",
    idempotencySuffix: `adj_rev_${patchNonce}`,
    db,
  }).catch(() => {});

  await postIncomeJournal({
    userId,
    incomeId: txId,
    accountId: nextAccountId,
    amount: nextAmount,
    date: nextDate,
    title: nextTitle,
    category: nextCategory,
    entryType: "ADJUSTMENT",
    idempotencySuffix: `adj_${patchNonce}`,
    db,
  }).catch(() => {});

  await safeInvalidateCaches(userId, ["INCOME", "ACCOUNTS", "PORTFOLIO", "LEDGER", "ANALYTICS"], {
    monthPrefix: nextDate.slice(0, 7),
  });

  return {
    success: true,
    type: "income",
    transactionId: txId,
    updated: { title: nextTitle, amount: nextAmount, category: nextCategory, frequency: nextFrequency, accountId: nextAccountId, date: nextDate },
    rpcResult: rpcRes,
  };
}

export async function handleDeleteTransaction(
  db: SupabaseClient<Database>,
  userId: string,
  params: DeleteTransactionParams
) {
  const txId = validateUuid(params.id, "transaction ID");
  const todayStr = getLocalDateString(new Date(), "Asia/Kolkata");

  if (params.type === "expense") {
    const { data: existing } = await db
      .from("expenses")
      .select("category, title, notes, tags, expense_date")
      .eq("id", txId)
      .eq("user_id", userId)
      .maybeSingle();

    const { data: rpcRes, error: rpcErr } = await db.rpc("fn_delete_expense_atomic", {
      p_expense_id: txId,
      p_user_id: userId,
    });
    if (rpcErr) {
      throw new Error(`Failed to delete expense: ${rpcErr.message}`);
    }
    if (rpcRes && typeof rpcRes === "object" && "success" in rpcRes && (rpcRes as { success?: boolean }).success === false) {
      throw new Error("Expense transaction not found or already deleted.");
    }

    const revDate =
      (existing?.expense_date && String(existing.expense_date).slice(0, 10)) || todayStr;
    await postReversalJournalForSource({
      userId,
      sourceTable: "expenses",
      sourceId: txId,
      reversalDate: revDate,
      reason: "transaction_deleted",
      idempotencySuffix: `del_${txId}`,
      db,
    }).catch(() => {});

    const wasFamily = existing ? isPotentiallyFamilyRow(existing as { category?: string | null; title?: string | null; notes?: string | null; tags?: string[] | null }) : false;
    if (wasFamily) {
      await trySyncFamilySpending(userId);
    }

    await safeInvalidateCaches(
      userId,
      ["EXPENSES", "ACCOUNTS", "PORTFOLIO", "LEDGER", "BUDGETS", "ANALYTICS", ...(wasFamily ? ["FAMILY_MEMBERS" as const] : [])],
      { monthPrefix: revDate.slice(0, 7) }
    );

    return { success: true, deleted: true, type: "expense", id: txId, rpcResult: rpcRes };
  }

  if (params.type === "income") {
    const { data: existing } = await db
      .from("income")
      .select("received_date")
      .eq("id", txId)
      .eq("user_id", userId)
      .maybeSingle();

    const { data: rpcRes, error: rpcErr } = await db.rpc("fn_delete_income_atomic", {
      p_income_id: txId,
      p_user_id: userId,
    });
    if (rpcErr) {
      throw new Error(`Failed to delete income: ${rpcErr.message}`);
    }
    if (rpcRes && typeof rpcRes === "object" && "success" in rpcRes && (rpcRes as { success?: boolean }).success === false) {
      throw new Error("Income transaction not found or already deleted.");
    }

    const revDate =
      (existing?.received_date && String(existing.received_date).slice(0, 10)) || todayStr;
    await postReversalJournalForSource({
      userId,
      sourceTable: "income",
      sourceId: txId,
      reversalDate: revDate,
      reason: "transaction_deleted",
      idempotencySuffix: `del_${txId}`,
      db,
    }).catch(() => {});

    await safeInvalidateCaches(userId, ["INCOME", "ACCOUNTS", "PORTFOLIO", "LEDGER", "ANALYTICS"], {
      monthPrefix: revDate.slice(0, 7),
    });

    return { success: true, deleted: true, type: "income", id: txId, rpcResult: rpcRes };
  }

  // TRANSFER delete / reversal
  const { data: rpcRes, error: rpcErr } = await db.rpc("fn_delete_transfer_atomic", {
    p_transfer_id: txId,
    p_user_id: userId,
  });
  if (rpcErr) {
    throw new Error(`Failed to delete transfer: ${rpcErr.message}`);
  }
  if (rpcRes && typeof rpcRes === "object" && "success" in rpcRes && (rpcRes as { success?: boolean }).success === false) {
    throw new Error("Transfer not found or already deleted.");
  }

  const resObj = (typeof rpcRes === "object" && rpcRes !== null ? rpcRes : {}) as Record<string, unknown>;
  const rawDate = resObj.transfer_date ?? resObj.date;
  const revDate = typeof rawDate === "string" && /^\d{4}-\d{2}-\d{2}/.test(rawDate) ? rawDate.slice(0, 10) : todayStr;

  await postReversalJournalForSource({
    userId,
    sourceTable: "transfers",
    sourceId: txId,
    reversalDate: revDate,
    reason: "transfer_deleted",
    idempotencySuffix: `del_${txId}`,
    db,
  }).catch(() => {});

  await safeInvalidateCaches(userId, ["TRANSFERS", "ACCOUNTS", "PORTFOLIO", "LEDGER", "ANALYTICS"], {
    monthPrefix: revDate.slice(0, 7),
  });

  return { success: true, deleted: true, type: "transfer", id: txId, rpcResult: rpcRes };
}
