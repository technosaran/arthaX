/**
 * Atomic Transaction Record Tools for arthaX MCP Server
 * Invokes PostgreSQL atomic stored procedures to safely log expenses, income, and transfers.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "../../types/database.types";
import { getLocalDateString } from "../../utils/monthUtils";
import { invalidateUserCaches } from "../../lib/backend/cacheInvalidation";
import { resolveFamilyExpenseAttribution, type FamilyMemberMatcherInput } from "../../utils/familyMatcher";

export interface RecordExpenseParams {
  accountId: string;
  amount: number;
  category: string;
  title: string;
  date?: string;
  notes?: string;
  tags?: string[];
}

export interface RecordIncomeParams {
  accountId: string;
  amount: number;
  category: string;
  title: string;
  date?: string;
  frequency?: string;
  notes?: string;
  tags?: string[];
}

export interface RecordTransferParams {
  fromAccountId: string;
  toAccountId: string;
  amount: number;
  date?: string;
  notes?: string;
}

function validatePositiveFiniteAmount(amount: number) {
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error("Amount must be greater than zero.");
  }
}

function resolveIstOrValidatedDate(dateStr?: string): string {
  if (!dateStr) return getLocalDateString(new Date(), "Asia/Kolkata");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    throw new Error("Invalid date format: expected YYYY-MM-DD.");
  }
  return dateStr;
}

function extractRpcId(data: unknown, key: string): unknown {
  if (data && typeof data === "object" && key in (data as Record<string, unknown>)) {
    return (data as Record<string, unknown>)[key];
  }
  return data;
}

export async function handleRecordExpense(
  db: SupabaseClient<Database>,
  userId: string,
  params: RecordExpenseParams
) {
  validatePositiveFiniteAmount(params.amount);
  if (!params.accountId) {
    throw new Error("accountId is required.");
  }

  const expenseDate = resolveIstOrValidatedDate(params.date);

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

  const familyAttr = resolveFamilyExpenseAttribution({
    members: familyMembers,
    title: params.title,
    category: params.category,
    notes: params.notes,
    tags: params.tags || [],
  });

  const { data, error } = await db.rpc("fn_record_expense_atomic", {
    p_user_id: userId,
    p_account_id: params.accountId,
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

  try {
    await invalidateUserCaches(
      userId,
      [
        "EXPENSES",
        "ACCOUNTS",
        "PORTFOLIO",
        "LEDGER",
        "BUDGETS",
        "ANALYTICS",
        ...(familyAttr.matchedMember ? ["FAMILY_MEMBERS" as const] : []),
      ],
      {
        monthPrefix: expenseDate.slice(0, 7),
      }
    );
  } catch {}

  return {
    success: true,
    message: `Recorded expense of ₹${params.amount} under ${familyAttr.category} successfully.`,
    expenseId: extractRpcId(data, "expense_id"),
  };
}

export async function handleRecordIncome(
  db: SupabaseClient<Database>,
  userId: string,
  params: RecordIncomeParams
) {
  validatePositiveFiniteAmount(params.amount);
  if (!params.accountId) {
    throw new Error("accountId is required.");
  }

  const receivedDate = resolveIstOrValidatedDate(params.date);

  const { data, error } = await db.rpc("fn_record_income_atomic", {
    p_user_id: userId,
    p_account_id: params.accountId,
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

  try {
    await invalidateUserCaches(userId, ["INCOME", "ACCOUNTS", "PORTFOLIO", "LEDGER", "ANALYTICS"], {
      monthPrefix: receivedDate.slice(0, 7),
    });
  } catch {}

  return {
    success: true,
    message: `Recorded income of ₹${params.amount} from ${params.title} successfully.`,
    incomeId: extractRpcId(data, "income_id"),
  };
}

export async function handleRecordTransfer(
  db: SupabaseClient<Database>,
  userId: string,
  params: RecordTransferParams
) {
  validatePositiveFiniteAmount(params.amount);
  if (!params.fromAccountId || !params.toAccountId) {
    throw new Error("fromAccountId and toAccountId are required.");
  }
  if (params.fromAccountId === params.toAccountId) {
    throw new Error("Source and destination accounts must be distinct.");
  }

  const transferDate = resolveIstOrValidatedDate(params.date);

  const { data, error } = await db.rpc("fn_record_transfer_atomic", {
    p_user_id: userId,
    p_from_account_id: params.fromAccountId,
    p_to_account_id: params.toAccountId,
    p_amount: params.amount,
    p_transfer_date: transferDate,
    p_notes: params.notes,
  });

  if (error) {
    throw new Error(`Failed to record transfer: ${error.message}`);
  }

  try {
    await invalidateUserCaches(userId, ["TRANSFERS", "ACCOUNTS", "PORTFOLIO", "LEDGER", "ANALYTICS"], {
      monthPrefix: transferDate.slice(0, 7),
    });
  } catch {}

  return {
    success: true,
    message: `Transferred ₹${params.amount} from account ${params.fromAccountId} to ${params.toAccountId} successfully.`,
    transferId: extractRpcId(data, "transfer_id"),
  };
}
