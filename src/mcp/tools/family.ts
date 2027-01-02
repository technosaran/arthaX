/**
 * Family Members & Family Support Transfer Tools for arthaX MCP Server
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "../../types/database.types";
import { getLocalDateString } from "../../utils/monthUtils";
import { roundMoney } from "../../utils/money";
import { isFamilyTransfer } from "../../utils/expenseFilter";
import { buildFamilyMemberTag } from "../../utils/familyMatcher";
import { isMissingColumnError } from "../../utils/supabaseErrors";
import { syncFamilyMemberCurrentSpending } from "../../lib/backend/familySpending";
import { postExpenseJournal } from "../../lib/backend/ledgerJournal";
import {
  extractRpcField,
  ISO_DATE_REGEX,
  resolveAccountIdOrName,
  safeInvalidateCaches,
  validatePositiveFiniteAmount,
  validateUuid,
} from "./helpers";

export interface ManageFamilyParams {
  action: "list" | "create_member" | "update_member" | "delete_member" | "log_transfer" | "assign_transfer";
  memberId?: string;
  expenseId?: string;
  name?: string;
  relationship?: string;
  role?: "admin" | "member" | "dependent" | "viewer";
  monthlyAllowance?: number;
  currentSpending?: number;
  avatarColor?: string;
  phone?: string | null;
  email?: string | null;
  notes?: string | null;
  upiVpa?: string | null;
  aliases?: string[] | null;
  amount?: number;
  accountId?: string | null;
  accountName?: string | null;
  transferDate?: string;
}

async function trySyncFamily(userId: string, targetIds?: string[]) {
  if (process.env.NODE_ENV === "test" || process.env.VITEST) return null;
  try {
    return await syncFamilyMemberCurrentSpending(userId, targetIds);
  } catch {
    return null;
  }
}

export async function handleManageFamily(
  db: SupabaseClient<Database>,
  userId: string,
  params: ManageFamilyParams
) {
  if (params.action === "list") {
    const [mRes, expRes] = await Promise.all([
      db.from("family_members").select("*").eq("user_id", userId).order("created_at", { ascending: true }),
      db
        .from("expenses")
        .select("id, amount, expense_date, title, notes, category, account_id, tags, created_at")
        .eq("user_id", userId)
        .or("category.eq.Family & Child Care,title.ilike.%Money sent to%,tags.cs.{family},tags.cs.{family_support}")
        .order("expense_date", { ascending: false })
        .limit(100),
    ]);

    if (mRes.error) throw new Error(`Failed to fetch family members: ${mRes.error.message}`);

    const members = (mRes.data || []).map((m) => ({
      ...m,
      monthly_allowance: Number(m.monthly_allowance) || 0,
      current_spending: Number(m.current_spending) || 0,
    }));
    const transfers = (expRes.data || [])
      .filter((e) => isFamilyTransfer(e) || e.category === "Family & Child Care")
      .map((e) => ({
        id: e.id,
        amount: Number(e.amount) || 0,
        date: e.expense_date,
        title: e.title,
        category: e.category,
        notes: e.notes,
        accountId: e.account_id,
        tags: e.tags || [],
      }));

    return { members, recentTransfers: transfers, count: members.length };
  }

  if (params.action === "create_member") {
    if (!params.name?.trim()) throw new Error("Member name is required.");
    const baseInsert = {
      user_id: userId,
      name: params.name.trim(),
      relationship: params.relationship?.trim() || "Family",
      role: params.role || "member",
      monthly_allowance: roundMoney(params.monthlyAllowance ?? 0),
      current_spending: 0,
      avatar_color: params.avatarColor || "#10B981",
      phone: params.phone || null,
      email: params.email || null,
      notes: params.notes || null,
    };

    let res = await db
      .from("family_members")
      .insert({ ...baseInsert, upi_vpa: params.upiVpa || null, aliases: params.aliases || [] })
      .select("*")
      .single();

    if (res.error && isMissingColumnError(res.error, ["upi_vpa", "aliases"])) {
      res = await db.from("family_members").insert(baseInsert).select("*").single();
    }
    if (res.error) throw new Error(`Failed to create family member: ${res.error.message}`);

    await safeInvalidateCaches(userId, ["FAMILY_MEMBERS"]);
    return { success: true, member: res.data };
  }

  const memberId = validateUuid(params.memberId, "memberId");

  if (params.action === "update_member") {
    const basePatch: Record<string, unknown> = {};
    if (params.name !== undefined) basePatch.name = params.name.trim();
    if (params.relationship !== undefined) basePatch.relationship = params.relationship.trim();
    if (params.role !== undefined) basePatch.role = params.role;
    if (params.monthlyAllowance !== undefined) basePatch.monthly_allowance = roundMoney(params.monthlyAllowance);
    if (params.currentSpending !== undefined) basePatch.current_spending = roundMoney(params.currentSpending);
    if (params.avatarColor !== undefined) basePatch.avatar_color = params.avatarColor;
    if (params.phone !== undefined) basePatch.phone = params.phone;
    if (params.email !== undefined) basePatch.email = params.email;
    if (params.notes !== undefined) basePatch.notes = params.notes;

    const fullPatch: Record<string, unknown> = { ...basePatch };
    if (params.upiVpa !== undefined) fullPatch.upi_vpa = params.upiVpa;
    if (params.aliases !== undefined) fullPatch.aliases = params.aliases || [];

    let res = await db
      .from("family_members")
      .update(fullPatch as never)
      .eq("id", memberId)
      .eq("user_id", userId)
      .select("*")
      .maybeSingle();

    if (res.error && isMissingColumnError(res.error, ["upi_vpa", "aliases"])) {
      res = await db
        .from("family_members")
        .update(basePatch as never)
        .eq("id", memberId)
        .eq("user_id", userId)
        .select("*")
        .maybeSingle();
    }
    if (res.error) throw new Error(`Failed to update family member: ${res.error.message}`);
    if (!res.data) throw new Error("Family member not found or unauthorized.");

    await safeInvalidateCaches(userId, ["FAMILY_MEMBERS"]);
    return { success: true, member: res.data };
  }

  if (params.action === "delete_member") {
    const { data, error } = await db
      .from("family_members")
      .delete()
      .eq("id", memberId)
      .eq("user_id", userId)
      .select("id")
      .maybeSingle();

    if (error) throw new Error(`Failed to delete family member: ${error.message}`);
    if (!data) throw new Error("Family member not found or unauthorized.");

    await safeInvalidateCaches(userId, ["FAMILY_MEMBERS"]);
    return { success: true, deleted: true, memberId };
  }

  if (params.action === "log_transfer") {
    validatePositiveFiniteAmount(params.amount ?? 0, "Transfer amount");
    const effectiveDate = params.transferDate || getLocalDateString(new Date(), "Asia/Kolkata");
    if (!ISO_DATE_REGEX.test(effectiveDate)) throw new Error("Invalid transferDate format: expected YYYY-MM-DD.");

    const { data: member, error: memErr } = await db
      .from("family_members")
      .select("id, name, relationship")
      .eq("id", memberId)
      .eq("user_id", userId)
      .maybeSingle();
    if (memErr) throw new Error(`Failed to fetch family member: ${memErr.message}`);
    if (!member) throw new Error("Family member not found or unauthorized.");

    const resolvedAccId =
      params.accountId !== undefined
        ? params.accountId
        : params.accountName
          ? await resolveAccountIdOrName(db, userId, { accountName: params.accountName, required: true })
          : null;

    const amount = roundMoney(params.amount!);
    const { data: rpcRes, error: rpcErr } = await db.rpc("fn_record_expense_atomic", {
      p_user_id: userId,
      p_title: `Money sent to ${member.name}`,
      p_amount: amount,
      p_category: "Family & Child Care",
      p_account_id: resolvedAccId as string,
      p_expense_date: effectiveDate,
      p_notes: params.notes?.trim() || `Family support transfer to ${member.name} (${member.relationship})`,
      p_tags: ["family", "transfer", buildFamilyMemberTag(String(member.id))],
    });

    if (rpcErr) throw new Error(`Failed to log family transfer: ${rpcErr.message}`);

    const expenseId = extractRpcField(rpcRes, "expense_id");
    if (typeof expenseId === "string" && expenseId) {
      await postExpenseJournal({
        userId,
        expenseId,
        accountId: resolvedAccId,
        amount,
        date: effectiveDate,
        title: `Money sent to ${member.name}`,
        category: "Family & Child Care",
        db,
      }).catch(() => {});
    }

    const syncResult = await trySyncFamily(userId, [String(member.id)]);
    await safeInvalidateCaches(
      userId,
      ["ACCOUNTS", "EXPENSES", "LEDGER", "BUDGETS", "PORTFOLIO", "ANALYTICS", "FAMILY_MEMBERS"],
      { monthPrefix: effectiveDate.slice(0, 7) }
    );

    return {
      success: true,
      expenseId,
      memberId: member.id,
      memberName: member.name,
      amount,
      date: effectiveDate,
      currentSpending: syncResult && syncResult.ok ? syncResult.totals[String(member.id)] ?? null : null,
    };
  }

  // assign_transfer
  const expenseId = validateUuid(params.expenseId, "expenseId");
  const [memRes, expRes] = await Promise.all([
    db.from("family_members").select("id, name, relationship").eq("id", memberId).eq("user_id", userId).maybeSingle(),
    db.from("expenses").select("id, title, notes, tags, expense_date").eq("id", expenseId).eq("user_id", userId).maybeSingle(),
  ]);
  if (memRes.error || !memRes.data) throw new Error("Family member not found or unauthorized.");
  if (expRes.error || !expRes.data) throw new Error("Expense transaction not found or unauthorized.");

  const member = memRes.data;
  const exp = expRes.data;
  const nextTags = Array.from(
    new Set([
      ...(Array.isArray(exp.tags) ? exp.tags.filter((t: string) => !t.startsWith("family_member:")) : []),
      "family",
      "family_support",
      buildFamilyMemberTag(String(member.id)),
    ])
  );
  const nextTitle = `Money sent to ${member.name}`;

  const { error: updErr } = await db
    .from("expenses")
    .update({
      category: "Family & Child Care",
      title: nextTitle,
      notes: exp.notes?.trim() || exp.title || `Family support transfer to ${member.name}`,
      tags: nextTags,
    })
    .eq("id", expenseId)
    .eq("user_id", userId);

  if (updErr) throw new Error(`Failed to assign expense to family member: ${updErr.message}`);

  await trySyncFamily(userId, [String(member.id)]);
  await safeInvalidateCaches(
    userId,
    ["ACCOUNTS", "EXPENSES", "LEDGER", "BUDGETS", "PORTFOLIO", "ANALYTICS", "FAMILY_MEMBERS"],
    { monthPrefix: typeof exp.expense_date === "string" ? exp.expense_date.slice(0, 7) : undefined }
  );

  return { success: true, assigned: true, expenseId, memberId };
}
