/**
 * Accounts Tools for arthaX MCP Server
 * Lists, creates, updates (including balance adjustments & CC metadata), and deletes accounts.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "../../types/database.types";
import { addMoney, roundMoney, subMoney } from "../../utils/money";
import { getProtectedAccountReason } from "../../utils/accountGuards";
import { isMissingRpcError } from "../../utils/supabaseErrors";
import {
  deleteAccountCreditMetaFallback,
  getUserAccountCreditMetaMap,
  isMissingColumnError,
  mergeAccountRowWithCreditMeta,
  setAccountCreditMetaFallback,
} from "../../lib/backend/accountCreditMeta";
import { safeInvalidateCaches, validateUuid } from "./helpers";

export interface CreateAccountParams {
  name: string;
  type: string;
  classification?: "asset" | "liability";
  balance?: number;
  lastFour?: string | null;
  creditLimit?: number | null;
  billingCycleDay?: number | null;
  paymentDueDay?: number | null;
  rewardPoints?: number | null;
  aprPct?: number | null;
  nomineeName?: string | null;
  nomineeRelation?: string | null;
}

export interface UpdateAccountParams {
  accountId: string;
  name?: string;
  type?: string;
  classification?: "asset" | "liability";
  balance?: number;
  balanceAdjustment?: {
    operation: "credit" | "debit" | "set";
    amount: number;
  };
  lastFour?: string | null;
  creditLimit?: number | null;
  billingCycleDay?: number | null;
  paymentDueDay?: number | null;
  rewardPoints?: number | null;
  aprPct?: number | null;
  nomineeName?: string | null;
  nomineeRelation?: string | null;
}

export async function handleListAccounts(
  db: SupabaseClient<Database>,
  userId: string,
  includeArchived: boolean = false
) {
  let query = db
    .from("accounts")
    .select("id, name, type, classification, balance, currency, is_active, last_four, archived_at, created_at")
    .eq("user_id", userId);

  if (!includeArchived) {
    query = query.is("archived_at", null);
  }

  const { data, error } = await query;
  if (error) throw new Error(`Failed to list accounts: ${error.message}`);

  const visibleRows = includeArchived
    ? data || []
    : (data || []).filter((acc) => acc.is_active !== false);

  const accounts = visibleRows.map((acc) => ({
    id: acc.id,
    name: acc.name,
    type: acc.type,
    classification: acc.classification,
    balance: Number(acc.balance),
    currency: acc.currency,
    isActive: acc.is_active,
    lastFour: acc.last_four,
    archivedAt: acc.archived_at,
  }));

  const isLiability = (a: { classification?: string | null; type?: string | null }) =>
    a.classification === "liability" || /credit|loan/i.test(a.type || "");

  let totalAssets = 0;
  let totalLiabilities = 0;
  for (const a of accounts) {
    if (isLiability(a)) {
      totalLiabilities = addMoney(totalLiabilities, Math.abs(a.balance));
    } else {
      totalAssets = addMoney(totalAssets, a.balance);
    }
  }

  return {
    accounts,
    totalAccounts: accounts.length,
    summary: {
      totalAssets,
      totalLiabilities,
      netCash: subMoney(totalAssets, totalLiabilities),
    },
  };
}

export async function handleCreateAccount(
  db: SupabaseClient<Database>,
  userId: string,
  params: CreateAccountParams
) {
  const balance = roundMoney(params.balance ?? 0);
  if (!Number.isFinite(balance) || balance < 0) {
    throw new Error("Initial balance must be non-negative.");
  }

  const baseInsert = {
    user_id: userId,
    name: params.name.trim(),
    type: params.type.trim(),
    classification: params.classification ?? "asset",
    balance,
    last_four: params.lastFour ?? null,
  };

  const ccPatch: Record<string, unknown> = {
    ...(params.creditLimit !== undefined ? { credit_limit: params.creditLimit } : {}),
    ...(params.billingCycleDay !== undefined ? { billing_cycle_day: params.billingCycleDay } : {}),
    ...(params.paymentDueDay !== undefined ? { payment_due_day: params.paymentDueDay } : {}),
    ...(params.rewardPoints !== undefined ? { reward_points: params.rewardPoints } : {}),
    ...(params.aprPct !== undefined ? { apr_pct: params.aprPct } : {}),
    ...(params.nomineeName !== undefined ? { nominee_name: params.nomineeName } : {}),
    ...(params.nomineeRelation !== undefined ? { nominee_relation: params.nomineeRelation } : {}),
  };
  const hasCcPatch = Object.keys(ccPatch).length > 0;

  let inserted: Record<string, unknown> | null = null;
  let insertErr: { code?: string; message?: string } | null = null;

  const fullAttempt = await db
    .from("accounts")
    .insert([{ ...baseInsert, ...ccPatch }])
    .select("*")
    .single();

  if (fullAttempt.error && isMissingColumnError(fullAttempt.error)) {
    const baseAttempt = await db
      .from("accounts")
      .insert([baseInsert])
      .select("id, user_id, name, type, classification, balance, last_four, created_at")
      .single();
    inserted = (baseAttempt.data as Record<string, unknown>) || null;
    insertErr = baseAttempt.error;
  } else {
    inserted = (fullAttempt.data as Record<string, unknown>) || null;
    insertErr = fullAttempt.error;
  }

  if (insertErr || !inserted) {
    throw new Error(`Failed to create account: ${insertErr?.message || "unknown error"}`);
  }

  const accountId = String(inserted.id || "");
  if (hasCcPatch && accountId) {
    await setAccountCreditMetaFallback(userId, accountId, ccPatch).catch(() => {});
  }

  await safeInvalidateCaches(userId, ["ACCOUNTS", "TRANSFERS", "PORTFOLIO", "LEDGER", "ANALYTICS"]);

  return {
    success: true,
    account: mergeAccountRowWithCreditMeta(inserted, hasCcPatch ? ccPatch : undefined),
  };
}

export async function handleUpdateAccount(
  db: SupabaseClient<Database>,
  userId: string,
  params: UpdateAccountParams
) {
  const accountId = validateUuid(params.accountId, "accountId");

  const { data: existing, error: fetchErr } = await db
    .from("accounts")
    .select("id, name, type, classification, balance, last_four")
    .eq("id", accountId)
    .eq("user_id", userId)
    .maybeSingle();

  if (fetchErr) throw new Error(`Failed to inspect account: ${fetchErr.message}`);
  if (!existing) throw new Error("Account not found or unauthorized.");

  const baseUpdates: Record<string, unknown> = { updated_at: new Date().toISOString() };
  if (params.name !== undefined) baseUpdates.name = params.name.trim();
  if (params.type !== undefined) baseUpdates.type = params.type.trim();
  if (params.classification !== undefined) baseUpdates.classification = params.classification;
  if (params.lastFour !== undefined) baseUpdates.last_four = params.lastFour;

  if (params.balanceAdjustment !== undefined) {
    const curBal = Number(existing.balance) || 0;
    const isLiab = (params.classification ?? existing.classification) === "liability";
    const adj = params.balanceAdjustment.amount;
    if (params.balanceAdjustment.operation === "credit") {
      baseUpdates.balance = isLiab ? Math.max(0, roundMoney(curBal - adj)) : roundMoney(curBal + adj);
    } else if (params.balanceAdjustment.operation === "debit") {
      baseUpdates.balance = isLiab ? roundMoney(curBal + adj) : Math.max(0, roundMoney(curBal - adj));
    } else {
      baseUpdates.balance = roundMoney(adj);
    }
  } else if (params.balance !== undefined) {
    baseUpdates.balance = roundMoney(params.balance);
  }

  const ccPatch: Record<string, unknown> = {
    ...(params.creditLimit !== undefined ? { credit_limit: params.creditLimit } : {}),
    ...(params.billingCycleDay !== undefined ? { billing_cycle_day: params.billingCycleDay } : {}),
    ...(params.paymentDueDay !== undefined ? { payment_due_day: params.paymentDueDay } : {}),
    ...(params.rewardPoints !== undefined ? { reward_points: params.rewardPoints } : {}),
    ...(params.aprPct !== undefined ? { apr_pct: params.aprPct } : {}),
    ...(params.nomineeName !== undefined ? { nominee_name: params.nomineeName } : {}),
    ...(params.nomineeRelation !== undefined ? { nominee_relation: params.nomineeRelation } : {}),
  };
  const hasCcPatch = Object.keys(ccPatch).length > 0;

  let updated: Record<string, unknown> | null = null;
  let updateErr: { code?: string; message?: string } | null = null;

  const fullAttempt = await db
    .from("accounts")
    .update({ ...baseUpdates, ...ccPatch } as never)
    .eq("id", accountId)
    .eq("user_id", userId)
    .select("*")
    .single();

  if (fullAttempt.error && isMissingColumnError(fullAttempt.error)) {
    const baseAttempt = await db
      .from("accounts")
      .update(baseUpdates as never)
      .eq("id", accountId)
      .eq("user_id", userId)
      .select("id, name, type, classification, balance, last_four, updated_at")
      .single();
    updated = (baseAttempt.data as Record<string, unknown>) || null;
    updateErr = baseAttempt.error;
  } else {
    updated = (fullAttempt.data as Record<string, unknown>) || null;
    updateErr = fullAttempt.error;
  }

  if (updateErr || !updated) {
    throw new Error(`Failed to update account: ${updateErr?.message || "unknown error"}`);
  }

  if (hasCcPatch) {
    await setAccountCreditMetaFallback(userId, accountId, ccPatch).catch(() => {});
  }
  const metaMap = await getUserAccountCreditMetaMap(userId).catch(() => ({} as Record<string, Record<string, unknown>>));
  const mergedAccount = mergeAccountRowWithCreditMeta(updated, metaMap[accountId]);

  await safeInvalidateCaches(userId, ["ACCOUNTS", "TRANSFERS", "PORTFOLIO", "LEDGER", "ANALYTICS"]);

  return {
    success: true,
    account: mergedAccount,
  };
}

export async function handleDeleteAccount(
  db: SupabaseClient<Database>,
  userId: string,
  accountIdRaw: string,
  force: boolean = false
) {
  const accountId = validateUuid(accountIdRaw, "accountId");

  const { data: account, error: fetchErr } = await db
    .from("accounts")
    .select("id, name, type, balance, last_four")
    .eq("id", accountId)
    .eq("user_id", userId)
    .maybeSingle();

  if (fetchErr) throw new Error(`Failed to inspect account: ${fetchErr.message}`);
  if (!account) throw new Error("Account not found or already removed.");

  const protectedReason = getProtectedAccountReason(account);
  if (protectedReason) {
    throw new Error(protectedReason);
  }

  const transfersCountRes = await db
    .from("transfers")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId)
    .or(`from_account_id.eq.${accountId},to_account_id.eq.${accountId}`);

  const linkedTransfers = transfersCountRes.count ?? 0;
  if (linkedTransfers > 0 && !force) {
    throw new Error(
      `Cannot remove "${account.name}" without force=true because it is linked to ${linkedTransfers} transfers.`
    );
  }

  let deletedViaRpc = false;
  if (typeof db.rpc === "function") {
    const rpcRes = await db.rpc("fn_delete_account_atomic", {
      p_user_id: userId,
      p_account_id: accountId,
      p_clear_transfers: force,
    });
    if (!rpcRes.error && (rpcRes.data as { success?: boolean } | null)?.success) {
      deletedViaRpc = true;
    } else if (rpcRes.error && !isMissingRpcError(rpcRes.error)) {
      throw new Error(`Failed to remove account: ${rpcRes.error.message}`);
    }
  }

  if (!deletedViaRpc) {
    if (linkedTransfers > 0) {
      await db
        .from("transfers")
        .delete()
        .eq("user_id", userId)
        .or(`from_account_id.eq.${accountId},to_account_id.eq.${accountId}`);
    }
    const { data: deletedAcc, error: delErr } = await db
      .from("accounts")
      .delete()
      .eq("id", accountId)
      .eq("user_id", userId)
      .select("id")
      .maybeSingle();
    if (delErr || !deletedAcc) {
      throw new Error(`Failed to delete account: ${delErr?.message || "not found"}`);
    }
  }

  await deleteAccountCreditMetaFallback(userId, accountId).catch(() => {});
  await safeInvalidateCaches(userId, ["ACCOUNTS", "TRANSFERS", "PORTFOLIO", "LEDGER", "EXPENSES", "INCOME", "ANALYTICS"]);

  return {
    success: true,
    deletedAccountId: accountId,
    accountName: account.name,
    clearedTransfers: linkedTransfers,
  };
}
