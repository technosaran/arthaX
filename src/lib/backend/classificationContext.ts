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

export interface UserClassificationContext {
  familyMembers: FamilyMemberClassifierContext[];
  userRules: UserRuleClassifierContext[];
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

/**
 * Fetches user-specific family member identifiers and classification rules
 * for automated bank statement / Gmail parsing.
 * Fails open to empty arrays so mocked tests or pre-migration schemas never break.
 */
export async function fetchUserClassificationContext(userId: string): Promise<UserClassificationContext> {
  if (!userId || typeof supabaseAdmin?.from !== "function") {
    return { familyMembers: [], userRules: [] };
  }

  const familyMembers = await fetchUserFamilyMembers(userId);
  let userRules: UserRuleClassifierContext[] = [];

  try {
    const rulesQuery = await supabaseAdmin
      .from("user_classification_rules")
      .select("match_field, match_pattern, assigned_category, assigned_type")
      .eq("user_id", userId)
      .order("created_at", { ascending: false });

    if (!rulesQuery?.error && Array.isArray(rulesQuery?.data)) {
      userRules = rulesQuery.data as UserRuleClassifierContext[];
    }
  } catch {
    // Fail open when DB table/mock is unavailable
  }

  return { familyMembers, userRules };
}
