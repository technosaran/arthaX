import { supabaseAdmin } from "@/utils/supabase/admin";
import { fetchAllPagedRows, getMonthBounds } from "@/lib/backend/queryParams";
import { doesExpenseMatchFamilyMember, type FamilyMemberMatcherInput } from "@/utils/familyMatcher";
import { getCurrentMonthYear } from "@/utils/monthUtils";
import { sumMoney } from "@/utils/money";
import { logger } from "@/utils/logger";

interface MemberSpendingRow extends FamilyMemberMatcherInput {
  id: string;
  current_spending?: number | string | null;
}

interface FamilyExpenseRow {
  id: string;
  amount: number | string;
  title?: string | null;
  notes?: string | null;
  category?: string | null;
  tags?: string[] | null;
}

/**
 * Recomputes active IST month family spending deterministically from authoritative `expenses`
 * rows and persists `family_members.current_spending` scoped to `userId`.
 */
export async function syncFamilyMemberCurrentSpending(
  userId: string,
  targetMemberIds?: string[],
  targetMonth?: string
): Promise<Record<string, number>> {
  const activeMonth = targetMonth || getCurrentMonthYear();
  const { start: monthStart, end: monthEnd } = getMonthBounds(activeMonth);

  const [membersRes, expensesRes] = await Promise.all([
    supabaseAdmin
      .from("family_members")
      .select("id, name, phone, upi_vpa, aliases, current_spending")
      .eq("user_id", userId),
    fetchAllPagedRows<FamilyExpenseRow>(() =>
      supabaseAdmin
        .from("expenses")
        .select("id, amount, title, notes, category, tags")
        .eq("user_id", userId)
        .gte("expense_date", monthStart)
        .lte("expense_date", monthEnd)
        .or("category.eq.Family & Child Care,title.ilike.%Money sent to%,tags.cs.{family},tags.cs.{family_support}")
    ),
  ]);

  if (membersRes.error || expensesRes.error) {
    const err = membersRes.error || expensesRes.error;
    logger.warn("Skipped family spending cache sync due to query error", "FamilySpendingSync", {
      userId,
      error: err?.message,
    });
    return {};
  }

  const allMembers = (membersRes.data || []) as MemberSpendingRow[];
  const allExpenses = (expensesRes.data || []) as FamilyExpenseRow[];
  const filterSet = targetMemberIds && targetMemberIds.length > 0 ? new Set(targetMemberIds) : null;
  const updatedTotals: Record<string, number> = {};

  for (const member of allMembers) {
    if (filterSet && !filterSet.has(String(member.id))) {
      continue;
    }

    const totalForMember = sumMoney(
      allExpenses
        .filter((exp) => doesExpenseMatchFamilyMember(exp, member, allMembers))
        .map((exp) => Number(exp.amount) || 0)
    );
    updatedTotals[String(member.id)] = totalForMember;

    const currentCached = Number(member.current_spending || 0);
    if (Math.abs(currentCached - totalForMember) > 0.005) {
      const { error: updateErr } = await supabaseAdmin
        .from("family_members")
        .update({ current_spending: totalForMember })
        .eq("id", member.id)
        .eq("user_id", userId);

      if (updateErr) {
        logger.warn("Failed to persist recomputed family member current_spending", "FamilySpendingSync", {
          userId,
          memberId: member.id,
          error: updateErr.message,
        });
      }
    }
  }

  return updatedTotals;
}
