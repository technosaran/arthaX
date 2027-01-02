/**
 * Recurring Rules (Subscriptions, EMIs, SIPs, Scheduled Income/Transfers) Tools for arthaX MCP Server
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "../../types/database.types";
import { getLocalDateString } from "../../utils/monthUtils";
import { normalizeCategoryName } from "../../utils/budgetUtils";
import { clampDateStringToLaunchCutoff, isBeforeLaunchCutoff } from "../../utils/launchCutoff";
import { checkAndSetIdempotency, releaseIdempotency } from "../../utils/rateLimit";
import {
  ISO_DATE_REGEX,
  resolveAccountIdOrName,
  safeInvalidateCaches,
  validatePositiveFiniteAmount,
  validateUuid,
} from "./helpers";

export const RECURRING_FREQUENCIES = [
  "daily",
  "weekly",
  "biweekly",
  "fortnightly",
  "monthly",
  "quarterly",
  "half-yearly",
  "semi-annual",
  "yearly",
  "annual",
  "annually",
] as const;

export type RecurringFrequency = (typeof RECURRING_FREQUENCIES)[number];

async function executeDueOccurrences(
  db: SupabaseClient<Database>,
  ruleId: string,
  userId: string,
  initialNextRunDate: string,
  todayStr: string
): Promise<{ executedCount: number; nextRunDate: string }> {
  if (typeof db.rpc !== "function") {
    return { executedCount: 0, nextRunDate: initialNextRunDate };
  }

  let currentScheduled = initialNextRunDate;
  let executedCount = 0;

  while (currentScheduled <= todayStr && executedCount < 12) {
    const idempotencyKey = `recurring_rule_exec:${ruleId}:${currentScheduled}`;
    const claimed = await checkAndSetIdempotency(idempotencyKey, 86400 * 7).catch(() => true);
    if (!claimed) break;

    const { data: rpcRes, error: rpcErr } = await db.rpc("fn_execute_recurring_rule_atomic", {
      p_recurring_rule_id: ruleId,
      p_user_id: userId,
      p_scheduled_date: currentScheduled,
      p_tags: ["recurring", "automated"],
    });

    if (rpcErr || !rpcRes || typeof rpcRes !== "object") {
      await releaseIdempotency(idempotencyKey).catch(() => {});
      break;
    }

    const resObj = rpcRes as {
      executed?: boolean;
      already_executed?: boolean;
      next_run_date?: string;
    };
    if (resObj.executed) executedCount += 1;
    if (typeof resObj.next_run_date === "string" && resObj.next_run_date > currentScheduled) {
      currentScheduled = resObj.next_run_date;
      if (resObj.executed || resObj.already_executed) continue;
    }
    break;
  }

  return { executedCount, nextRunDate: currentScheduled };
}

export async function handleListRecurringRules(
  db: SupabaseClient<Database>,
  userId: string,
  activeOnly: boolean = false
) {
  let rulesQuery = db
    .from("recurring_rules")
    .select("*")
    .eq("user_id", userId)
    .order("is_active", { ascending: false })
    .order("next_run_date", { ascending: true });

  if (activeOnly) {
    rulesQuery = rulesQuery.eq("is_active", true);
  }

  const [rulesRes, accountsRes] = await Promise.all([
    rulesQuery,
    db.from("accounts").select("id, name, type, last_four").eq("user_id", userId),
  ]);

  if (rulesRes.error) throw new Error(`Failed to fetch recurring rules: ${rulesRes.error.message}`);

  const accountMap = new Map((accountsRes.data || []).map((a) => [a.id, a]));
  const rules = (rulesRes.data || []).map((r) => ({
    ...r,
    amount: Number(r.amount),
    fromAccount: r.from_account_id ? accountMap.get(r.from_account_id) || null : null,
    toAccount: r.to_account_id ? accountMap.get(r.to_account_id) || null : null,
  }));

  return { rules, count: rules.length };
}

export interface ManageRecurringRuleParams {
  action: "create" | "update" | "toggle_active" | "run_now" | "delete";
  id?: string;
  title?: string;
  amount?: number;
  transactionType?: "expense" | "income" | "transfer";
  category?: string;
  fromAccountId?: string | null;
  fromAccountName?: string | null;
  toAccountId?: string | null;
  toAccountName?: string | null;
  frequency?: RecurringFrequency;
  startDate?: string;
  nextRunDate?: string;
  isActive?: boolean;
  notes?: string | null;
  runNow?: boolean;
}

export async function handleManageRecurringRule(
  db: SupabaseClient<Database>,
  userId: string,
  params: ManageRecurringRuleParams
) {
  const todayStr = getLocalDateString(new Date(), "Asia/Kolkata");

  if (params.action === "create") {
    if (!params.title?.trim()) throw new Error("title is required.");
    validatePositiveFiniteAmount(params.amount ?? 0);
    if (!params.transactionType) throw new Error("transactionType is required.");
    if (!params.frequency) throw new Error("frequency is required.");

    const fromAccId =
      params.fromAccountId !== undefined
        ? params.fromAccountId
        : params.fromAccountName
          ? await resolveAccountIdOrName(db, userId, { accountName: params.fromAccountName, required: true, label: "fromAccount" })
          : null;
    const toAccId =
      params.toAccountId !== undefined
        ? params.toAccountId
        : params.toAccountName
          ? await resolveAccountIdOrName(db, userId, { accountName: params.toAccountName, required: true, label: "toAccount" })
          : null;

    if (params.transactionType === "transfer") {
      if (!fromAccId || !toAccId) throw new Error("Transfer rules require both source and destination accounts.");
      if (fromAccId === toAccId) throw new Error("Source and destination accounts must differ.");
    }

    if (params.startDate && !ISO_DATE_REGEX.test(params.startDate)) throw new Error("Invalid startDate format.");
    if (params.nextRunDate && !ISO_DATE_REGEX.test(params.nextRunDate)) throw new Error("Invalid nextRunDate format.");
    if (params.startDate && isBeforeLaunchCutoff(params.startDate)) {
      throw new Error("Recurring startDate prior to January 1, 2027 is not permitted.");
    }
    if (params.nextRunDate && isBeforeLaunchCutoff(params.nextRunDate)) {
      throw new Error("Recurring nextRunDate prior to January 1, 2027 is not permitted.");
    }

    const startDate = clampDateStringToLaunchCutoff(params.startDate || todayStr);
    const nextRunDate = clampDateStringToLaunchCutoff(params.nextRunDate || startDate);
    const normalizedCategory =
      params.transactionType === "transfer"
        ? "Transfers"
        : params.transactionType === "expense"
          ? normalizeCategoryName(params.category || "Other")
          : params.category || "Other";

    const { data, error } = await db
      .from("recurring_rules")
      .insert({
        user_id: userId,
        title: params.title.trim(),
        amount: params.amount!,
        transaction_type: params.transactionType,
        category: normalizedCategory,
        from_account_id: fromAccId,
        to_account_id: toAccId,
        frequency: params.frequency,
        start_date: startDate,
        next_run_date: nextRunDate,
        is_active: params.isActive ?? true,
        notes: params.notes ?? null,
      })
      .select()
      .single();

    if (error || !data) throw new Error(`Failed to create recurring rule: ${error?.message || "unknown error"}`);

    let executedCount = 0;
    let finalRule = data;
    if (data.is_active !== false && nextRunDate <= todayStr) {
      const execRes = await executeDueOccurrences(db, data.id, userId, nextRunDate, todayStr);
      executedCount = execRes.executedCount;
      if (executedCount > 0) {
        finalRule = { ...data, next_run_date: execRes.nextRunDate, last_run_date: todayStr };
      }
    }

    await safeInvalidateCaches(
      userId,
      executedCount > 0
        ? ["ACCOUNTS", "EXPENSES", "INCOME", "LEDGER", "BUDGETS", "PORTFOLIO", "ANALYTICS"]
        : ["PORTFOLIO", "ANALYTICS"]
    );

    return { success: true, rule: finalRule, executedCount };
  }

  const ruleId = validateUuid(params.id, "recurring rule id");

  if (params.action === "delete") {
    const { data, error } = await db
      .from("recurring_rules")
      .delete()
      .eq("id", ruleId)
      .eq("user_id", userId)
      .select("id")
      .maybeSingle();

    if (error) throw new Error(`Failed to delete recurring rule: ${error.message}`);
    if (!data) throw new Error("Recurring rule not found or unauthorized.");
    await safeInvalidateCaches(userId, ["PORTFOLIO", "ANALYTICS"]);
    return { success: true, deletedId: ruleId };
  }

  const { data: existing, error: fetchErr } = await db
    .from("recurring_rules")
    .select("*")
    .eq("id", ruleId)
    .eq("user_id", userId)
    .maybeSingle();

  if (fetchErr) throw new Error(`Failed to fetch recurring rule: ${fetchErr.message}`);
  if (!existing) throw new Error("Recurring rule not found or unauthorized.");

  const patch: Record<string, unknown> = {};
  if (params.action === "toggle_active") {
    patch.is_active = params.isActive !== undefined ? params.isActive : !existing.is_active;
  } else if (params.action === "update") {
    if (params.title !== undefined) patch.title = params.title.trim();
    if (params.amount !== undefined) {
      validatePositiveFiniteAmount(params.amount);
      patch.amount = params.amount;
    }
    if (params.transactionType !== undefined) patch.transaction_type = params.transactionType;
    const nextType = params.transactionType || existing.transaction_type;
    if (params.category !== undefined) {
      patch.category = nextType === "expense" ? normalizeCategoryName(params.category) : params.category;
    }
    if (params.fromAccountId !== undefined) patch.from_account_id = params.fromAccountId;
    else if (params.fromAccountName) {
      patch.from_account_id = await resolveAccountIdOrName(db, userId, { accountName: params.fromAccountName, required: true });
    }
    if (params.toAccountId !== undefined) patch.to_account_id = params.toAccountId;
    else if (params.toAccountName) {
      patch.to_account_id = await resolveAccountIdOrName(db, userId, { accountName: params.toAccountName, required: true });
    }
    if (params.frequency !== undefined) patch.frequency = params.frequency;
    if (params.nextRunDate !== undefined) {
      if (!ISO_DATE_REGEX.test(params.nextRunDate)) throw new Error("Invalid nextRunDate format.");
      if (isBeforeLaunchCutoff(params.nextRunDate)) throw new Error("nextRunDate prior to Jan 1, 2027 is not permitted.");
      patch.next_run_date = params.nextRunDate;
    }
    if (params.isActive !== undefined) patch.is_active = params.isActive;
    if (params.notes !== undefined) patch.notes = params.notes;
  }

  let updatedRule = existing;
  if (Object.keys(patch).length > 0) {
    const { data: updated, error: updErr } = await db
      .from("recurring_rules")
      .update(patch as never)
      .eq("id", ruleId)
      .eq("user_id", userId)
      .select()
      .single();
    if (updErr || !updated) throw new Error(`Failed to update recurring rule: ${updErr?.message || "unknown error"}`);
    updatedRule = updated;
  }

  let executedCount = 0;
  const shouldRun = params.action === "run_now" || params.runNow;
  if (shouldRun) {
    if (!updatedRule.is_active) {
      throw new Error("Cannot execute an inactive recurring rule. Enable it first.");
    }
    const execRes = await executeDueOccurrences(
      db,
      updatedRule.id,
      userId,
      params.action === "run_now" && updatedRule.next_run_date > todayStr ? todayStr : updatedRule.next_run_date,
      todayStr
    );
    executedCount = execRes.executedCount;
    if (executedCount > 0) {
      updatedRule = { ...updatedRule, next_run_date: execRes.nextRunDate, last_run_date: todayStr };
    }
  }

  await safeInvalidateCaches(
    userId,
    executedCount > 0
      ? ["ACCOUNTS", "EXPENSES", "INCOME", "LEDGER", "BUDGETS", "PORTFOLIO", "ANALYTICS"]
      : ["PORTFOLIO", "ANALYTICS"]
  );

  return { success: true, rule: updatedRule, executedCount };
}
