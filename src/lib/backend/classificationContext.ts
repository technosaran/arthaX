import { supabaseAdmin } from "@/utils/supabase/admin";

export interface FamilyMemberClassifierContext {
  id: string;
  name: string;
  relationship?: string | null;
  phone?: string | null;
  upi_vpa?: string | null;
  aliases?: string[] | null;
}

export interface UserRuleClassifierContext {
  match_field: string;
  match_pattern: string;
  assigned_category: string;
  assigned_type: string;
}

export interface LabeledExampleContext {
  narration: string;
  category: string;
  amount?: number;
}

export interface UserClassificationContext {
  familyMembers: FamilyMemberClassifierContext[];
  userRules: UserRuleClassifierContext[];
  labeledExamples?: LabeledExampleContext[];
}

export async function fetchUserFamilyMembers(userId: string): Promise<FamilyMemberClassifierContext[]> {
  if (!userId || typeof supabaseAdmin?.from !== "function") {
    return [];
  }

  try {
    const famQuery = await supabaseAdmin
      .from("family_members")
      .select("id, name, relationship, phone, upi_vpa, aliases")
      .eq("user_id", userId);

    if (!famQuery?.error && Array.isArray(famQuery?.data)) {
      return famQuery.data as FamilyMemberClassifierContext[];
    }
    if (famQuery?.error) {
      // Fallback if upi_vpa / aliases columns have not been migrated yet
      const legacyFamQuery = await supabaseAdmin
        .from("family_members")
        .select("id, name, relationship, phone")
        .eq("user_id", userId);
      if (!legacyFamQuery?.error && Array.isArray(legacyFamQuery?.data)) {
        return legacyFamQuery.data as FamilyMemberClassifierContext[];
      }
    }
  } catch {
    // Fail open when DB table/mock is unavailable
  }

  return [];
}

export async function fetchUserLabeledExamples(
  userId: string,
  limit = 150
): Promise<LabeledExampleContext[]> {
  if (!userId || typeof supabaseAdmin?.from !== "function") {
    return [];
  }

  try {
    const query = await supabaseAdmin
      .from("canonical_transactions")
      .select("original_narration, counterparty_name, category, amount")
      .eq("user_id", userId)
      .eq("user_overridden", true)
      .order("updated_at", { ascending: false })
      .limit(limit);

    if (query?.error || !Array.isArray(query?.data)) {
      return [];
    }

    const seen = new Set<string>();
    const results: LabeledExampleContext[] = [];
    for (const row of query.data as Array<{
      original_narration?: string | null;
      counterparty_name?: string | null;
      category?: string | null;
      amount?: number | string | null;
    }>) {
      const cat = String(row.category || "").trim();
      const narr = String(row.original_narration || row.counterparty_name || "").trim();
      if (!cat || !narr || /^(other|unknown|uncategorized)/i.test(cat)) {
        continue;
      }
      const dedupKey = `${narr.toLowerCase()}::${cat.toLowerCase()}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      const amtNum = Number(row.amount);
      results.push({
        narration: narr,
        category: cat,
        ...(Number.isFinite(amtNum) && amtNum > 0 ? { amount: amtNum } : {}),
      });
    }
    return results;
  } catch {
    return [];
  }
}

/**
 * Fetches user-specific family member identifiers, classification rules,
 * and historical user-corrected transaction labels for automated bank statement / Gmail parsing.
 * Fails open to empty arrays so mocked tests or pre-migration schemas never break.
 */
export async function fetchUserClassificationContext(userId: string): Promise<UserClassificationContext> {
  if (!userId || typeof supabaseAdmin?.from !== "function") {
    return { familyMembers: [], userRules: [], labeledExamples: [] };
  }

  const [familyMembers, userRules, labeledExamples] = await Promise.all([
    fetchUserFamilyMembers(userId),
    (async () => {
      try {
        const rulesQuery = await supabaseAdmin
          .from("user_classification_rules")
          .select("match_field, match_pattern, assigned_category, assigned_type")
          .eq("user_id", userId)
          .order("created_at", { ascending: false });

        if (!rulesQuery?.error && Array.isArray(rulesQuery?.data)) {
          return rulesQuery.data as UserRuleClassifierContext[];
        }
      } catch {
        // Fail open when DB table/mock is unavailable
      }
      return [] as UserRuleClassifierContext[];
    })(),
    fetchUserLabeledExamples(userId),
  ]);

  return { familyMembers, userRules, labeledExamples };
}
