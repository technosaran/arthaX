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
  expense_date?: string | null;
  title?: string | null;
  notes?: string | null;
  category?: string | null;
  tags?: string[] | null;
}

export type FamilySpendingSyncResult =
  | {
      ok: true;
      month: string;
      totals: Record<string, number>;
      syncedMemberIds: string[];
    }
  | {
      ok: false;
      month: string;
      error: { code?: string | null; message: string };
    };

/**
 * Recomputes active IST month family spending deterministically from paginated, stably ordered
 * `expenses` rows and persists `family_members.current_spending` scoped to `userId`.
 * Explicitly reports `{ ok: false, error }` if querying or persisting fails so callers never
 * misreport a stale cached total as a freshly recomputed authoritative value.
 */
export async function syncFamilyMemberCurrentSpending(
  userId: string,
  targetMemberIds?: string[],
  targetMonth?: string
): Promise<FamilySpendingSyncResult> {
  const activeMonth = targetMonth || getCurrentMonthYear();
  const { start: monthStart, end: monthEnd } = getMonthBounds(activeMonth);

  try {
    const [membersRes, expensesRes] = await Promise.all([
      supabaseAdmin
        .from("family_members")
        .select("id, name, phone, upi_vpa, aliases, current_spending")
        .eq("user_id", userId)
        .order("created_at", { ascending: true })
        .order("id", { ascending: true }),
      fetchAllPagedRows<FamilyExpenseRow>(() =>
        supabaseAdmin
          .from("expenses")
          .select("id, amount, expense_date, title, notes, category, tags")
          .eq("user_id", userId)
          .gte("expense_date", monthStart)
          .lte("expense_date", monthEnd)
          .or("category.eq.Family & Child Care,title.ilike.%Money sent to%,tags.cs.{family},tags.cs.{family_support}")
          .order("expense_date", { ascending: false })
          .order("id", { ascending: false })
      ),
    ]);

    if (membersRes.error || expensesRes.error) {
      const err = membersRes.error || expensesRes.error;
      const msg = err?.message || "Failed to read family spending records.";
      logger.warn("Family spending sync failed during read", "FamilySpendingSync", {
        userId,
        code: err?.code,
        error: msg,
      });
      return {
        ok: false,
        month: activeMonth,
        error: { code: err?.code ?? "DATABASE_ERROR", message: msg },
      };
    }

    const allMembers = (membersRes.data || []) as MemberSpendingRow[];
    const allExpenses = (expensesRes.data || []) as FamilyExpenseRow[];
    const filterSet = targetMemberIds && targetMemberIds.length > 0 ? new Set(targetMemberIds) : null;
    const updatedTotals: Record<string, number> = {};
    const syncedMemberIds: string[] = [];

    const pendingUpdates: Array<{ memberId: string; total: number }> = [];
    for (const member of allMembers) {
      const memberId = String(member.id);
      if (filterSet && !filterSet.has(memberId)) {
        continue;
      }

      const totalForMember = sumMoney(
        allExpenses
          .filter((exp) => doesExpenseMatchFamilyMember(exp, member, allMembers))
          .map((exp) => Number(exp.amount) || 0)
      );
      updatedTotals[memberId] = totalForMember;
      syncedMemberIds.push(memberId);

      const currentCached = Number(member.current_spending || 0);
      if (Math.abs(currentCached - totalForMember) > 0.005) {
        pendingUpdates.push({ memberId, total: totalForMember });
      }
    }

    if (pendingUpdates.length > 0) {
      const updateResults = await Promise.all(
        pendingUpdates.map(async ({ memberId, total }) => {
          const { error: updateErr } = await supabaseAdmin
            .from("family_members")
            .update({ current_spending: total })
            .eq("id", memberId)
            .eq("user_id", userId);
          return { memberId, updateErr };
        })
      );
      const failed = updateResults.find((r) => Boolean(r.updateErr));
      if (failed?.updateErr) {
        logger.warn("Failed to persist recomputed family member current_spending", "FamilySpendingSync", {
          userId,
          memberId: failed.memberId,
          error: failed.updateErr.message,
        });
        return {
          ok: false,
          month: activeMonth,
          error: {
            code: failed.updateErr.code ?? "DATABASE_ERROR",
            message: failed.updateErr.message || "Failed to update family member current_spending.",
          },
        };
      }
    }

    return {
      ok: true,
      month: activeMonth,
      totals: updatedTotals,
      syncedMemberIds,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn("Unexpected error during family spending sync", "FamilySpendingSync", {
      userId,
      error: msg,
    });
    return {
      ok: false,
      month: activeMonth,
      error: { code: "SYNC_ERROR", message: msg },
    };
  }
}
