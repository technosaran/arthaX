/**
 * Financial Goals Tools for arthaX MCP Server
 * Lists goals and manages creation, updates, deposits/withdrawals, and deletion.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "../../types/database.types";
import { addMoney, formatINRWhole, roundMoney, subMoney } from "../../utils/money";
import { formatDisplayDate, getLocalDateString } from "../../utils/monthUtils";
import {
  ISO_DATE_REGEX,
  safeInvalidateCaches,
  validatePositiveFiniteAmount,
  validateUuid,
} from "./helpers";

export type GoalStatus = "active" | "completed" | "paused";
export type GoalPriority = "CRITICAL" | "HIGH" | "MEDIUM" | "LOW";

function resolveGoalStatus(
  currentAmount: number,
  targetAmount: number,
  requestedStatus: GoalStatus
): GoalStatus {
  if (targetAmount > 0 && currentAmount >= targetAmount) {
    return "completed";
  }
  return requestedStatus === "completed" ? "active" : requestedStatus;
}

function normalizeGoalRow(row: Record<string, unknown>) {
  const targetAmount = Number(row.target_amount) || 0;
  const currentAmount = Number(row.current_amount) || 0;
  const rawStatus: GoalStatus =
    row.status === "completed" || row.status === "paused" || row.status === "active"
      ? row.status
      : "active";

  return {
    id: String(row.id),
    title: String(row.title),
    targetAmount,
    currentAmount,
    remainingAmount: Math.max(0, subMoney(targetAmount, currentAmount)),
    progressPercent: targetAmount > 0 ? Number(Math.min(100, (currentAmount / targetAmount) * 100).toFixed(1)) : 0,
    targetDate: typeof row.target_date === "string" ? row.target_date : null,
    category: String(row.category || "General"),
    priority: String(row.priority || "MEDIUM").toUpperCase(),
    monthlySip: Number(row.monthly_sip) || 0,
    linkedAccountIds: Array.isArray(row.linked_account_ids) ? row.linked_account_ids.map(String) : [],
    assignedMembers: Array.isArray(row.assigned_members) ? row.assigned_members.map(String) : null,
    status: resolveGoalStatus(currentAmount, targetAmount, rawStatus),
    notes: typeof row.notes === "string" ? row.notes : null,
  };
}

export async function handleListGoals(
  db: SupabaseClient<Database>,
  userId: string,
  filters: { status?: GoalStatus; search?: string; limit?: number } = {}
) {
  let query = db
    .from("family_goals")
    .select("*")
    .eq("user_id", userId)
    .order("created_at", { ascending: false });

  if (filters.status) query = query.eq("status", filters.status);
  if (filters.search?.trim()) {
    const cleaned = filters.search.replace(/[,()%"']/g, " ").trim().replace(/[\\%_]/g, "\\$&");
    if (cleaned) query = query.ilike("title", `%${cleaned}%`);
  }
  if (filters.limit) query = query.limit(Math.min(200, Math.max(1, filters.limit)));

  const { data, error } = await query;
  if (error) throw new Error(`Failed to fetch goals: ${error.message}`);

  const goals = (data || []).map((row) => normalizeGoalRow(row as Record<string, unknown>));
  const totalTarget = goals.reduce((s, g) => addMoney(s, g.targetAmount), 0);
  const totalSaved = goals.reduce((s, g) => addMoney(s, g.currentAmount), 0);

  return {
    goals,
    count: goals.length,
    summary: {
      totalTarget,
      totalSaved,
      overallProgressPercent: totalTarget > 0 ? Number(((totalSaved / totalTarget) * 100).toFixed(1)) : 0,
      activeCount: goals.filter((g) => g.status === "active").length,
      completedCount: goals.filter((g) => g.status === "completed").length,
    },
  };
}

export interface ManageGoalParams {
  action: "create" | "update" | "deposit" | "delete";
  id?: string;
  title?: string;
  targetAmount?: number;
  currentAmount?: number;
  targetDate?: string | null;
  category?: string;
  icon?: string;
  priority?: GoalPriority;
  monthlySip?: number;
  linkedAccountIds?: string[];
  assignedMembers?: string[] | null;
  status?: GoalStatus;
  notes?: string | null;
  depositType?: "add" | "withdraw";
  depositAmount?: number;
  depositNote?: string | null;
}

export async function handleManageGoal(
  db: SupabaseClient<Database>,
  userId: string,
  params: ManageGoalParams
) {
  if (params.targetDate && !ISO_DATE_REGEX.test(params.targetDate)) {
    throw new Error("Invalid targetDate format: expected YYYY-MM-DD.");
  }

  if (params.action === "create") {
    if (!params.title?.trim()) throw new Error("Goal title is required.");
    validatePositiveFiniteAmount(params.targetAmount ?? 0, "targetAmount");
    const currentAmount = roundMoney(params.currentAmount ?? 0);
    if (currentAmount < 0) throw new Error("currentAmount cannot be negative.");

    const linkedIds = Array.from(new Set(params.linkedAccountIds || []));
    if (linkedIds.length > 0) {
      const { data: ownedAccs } = await db
        .from("accounts")
        .select("id")
        .eq("user_id", userId)
        .in("id", linkedIds);
      if ((ownedAccs || []).length !== linkedIds.length) {
        throw new Error("One or more linked accounts were not found.");
      }
    }

    const { data, error } = await db
      .from("family_goals")
      .insert([
        {
          user_id: userId,
          title: params.title.trim(),
          category: params.category?.trim() || "General",
          icon: params.icon?.trim() || "Target",
          target_amount: roundMoney(params.targetAmount!),
          current_amount: currentAmount,
          target_date: params.targetDate ?? null,
          priority: params.priority || "MEDIUM",
          monthly_sip: roundMoney(params.monthlySip ?? 0),
          linked_account_ids: linkedIds,
          status: resolveGoalStatus(currentAmount, params.targetAmount!, params.status || "active"),
          notes: params.notes?.trim() || null,
          assigned_members:
            params.assignedMembers && params.assignedMembers.length > 0
              ? Array.from(new Set(params.assignedMembers.map((m) => m.trim()).filter(Boolean)))
              : null,
        },
      ])
      .select("*")
      .single();

    if (error) throw new Error(`Failed to create goal: ${error.message}`);
    await safeInvalidateCaches(userId, ["GOALS", "ANALYTICS"]);
    return { success: true, goal: normalizeGoalRow(data as Record<string, unknown>) };
  }

  const goalId = validateUuid(params.id, "goal id");

  if (params.action === "delete") {
    const { data, error } = await db
      .from("family_goals")
      .delete()
      .eq("id", goalId)
      .eq("user_id", userId)
      .select("id")
      .maybeSingle();

    if (error) throw new Error(`Failed to delete goal: ${error.message}`);
    if (!data) throw new Error("Goal not found or unauthorized.");
    await safeInvalidateCaches(userId, ["GOALS", "ANALYTICS"]);
    return { success: true, deleted: true, id: goalId };
  }

  const { data: existingRow, error: fetchErr } = await db
    .from("family_goals")
    .select("*")
    .eq("id", goalId)
    .eq("user_id", userId)
    .maybeSingle();

  if (fetchErr) throw new Error(`Failed to inspect goal: ${fetchErr.message}`);
  if (!existingRow) throw new Error("Goal not found or unauthorized.");

  const existing = normalizeGoalRow(existingRow as Record<string, unknown>);
  const patch: Record<string, unknown> = {};

  if (params.action === "deposit") {
    const depType = params.depositType || "add";
    const depAmount = params.depositAmount ?? 0;
    validatePositiveFiniteAmount(depAmount, "depositAmount");
    if (depType === "withdraw" && depAmount > existing.currentAmount) {
      throw new Error(
        `Cannot withdraw ${formatINRWhole(depAmount)} when saved balance is ${formatINRWhole(existing.currentAmount)}.`
      );
    }
    const newAmount =
      depType === "add"
        ? addMoney(existing.currentAmount, depAmount)
        : Math.max(0, subMoney(existing.currentAmount, depAmount));
    patch.current_amount = newAmount;
    patch.status = resolveGoalStatus(newAmount, existing.targetAmount, existing.status);

    const trimmedNote = params.depositNote?.trim();
    if (trimmedNote) {
      const stamp = formatDisplayDate(getLocalDateString(new Date(), "Asia/Kolkata"), { includeYear: false });
      const sign = depType === "add" ? "+" : "-";
      const entry = `[${stamp} ${sign}${formatINRWhole(depAmount)}: ${trimmedNote}]`;
      patch.notes = existing.notes ? `${entry} • ${existing.notes}` : entry;
    }
  } else {
    if (params.title !== undefined) patch.title = params.title.trim();
    if (params.category !== undefined) patch.category = params.category.trim();
    if (params.icon !== undefined) patch.icon = params.icon.trim();
    if (params.targetDate !== undefined) patch.target_date = params.targetDate;
    if (params.priority !== undefined) patch.priority = params.priority;
    if (params.monthlySip !== undefined) patch.monthly_sip = roundMoney(params.monthlySip);
    if (params.linkedAccountIds !== undefined) patch.linked_account_ids = Array.from(new Set(params.linkedAccountIds));
    if (params.notes !== undefined) patch.notes = params.notes?.trim() || null;
    if (params.assignedMembers !== undefined) {
      patch.assigned_members =
        params.assignedMembers && params.assignedMembers.length > 0
          ? Array.from(new Set(params.assignedMembers.map((m) => m.trim()).filter(Boolean)))
          : null;
    }

    const nextTarget = params.targetAmount !== undefined ? roundMoney(params.targetAmount) : existing.targetAmount;
    const nextCurrent = params.currentAmount !== undefined ? roundMoney(params.currentAmount) : existing.currentAmount;
    if (params.targetAmount !== undefined) {
      validatePositiveFiniteAmount(nextTarget, "targetAmount");
      patch.target_amount = nextTarget;
    }
    if (params.currentAmount !== undefined) {
      if (nextCurrent < 0) throw new Error("currentAmount cannot be negative.");
      patch.current_amount = nextCurrent;
    }
    patch.status = resolveGoalStatus(nextCurrent, nextTarget, params.status ?? existing.status);
  }

  const { data, error } = await db
    .from("family_goals")
    .update(patch as never)
    .eq("id", goalId)
    .eq("user_id", userId)
    .select("*")
    .maybeSingle();

  if (error) throw new Error(`Failed to update goal: ${error.message}`);
  if (!data) throw new Error("Goal not found or unauthorized.");

  await safeInvalidateCaches(userId, ["GOALS", "ANALYTICS"]);
  return { success: true, goal: normalizeGoalRow(data as Record<string, unknown>) };
}
