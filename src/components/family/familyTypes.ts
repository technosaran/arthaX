import type { BadgeVariant } from "@/components/ui/Badge";
import { DISTINCT_CHART_PALETTE } from "@/utils/chartColors";
import { doesExpenseMatchFamilyMember } from "@/utils/familyMatcher";

// ==========================================
// TypeScript Interfaces
// ==========================================

export interface FamilyMember {
  id: string;
  user_id: string;
  name: string;
  relationship: string;
  avatar_color: string;
  monthly_allowance: number; // Target monthly support
  current_spending: number;  // Total money sent this cycle
  role: string;
  email?: string | null;
  phone?: string | null;
  upi_vpa?: string | null;
  aliases?: string[] | null;
  notes?: string | null;
  created_at?: string;
}

export interface AccountItem {
  id: string;
  name: string;
  type: string;
  balance: number;
}

export interface FamilyExpenseItem {
  id: string;
  amount: number;
  expense_date: string;
  title?: string | null;
  category?: string | null;
  notes?: string | null;
  account_id?: string | null;
  tags?: string[];
  created_at?: string;
}

// ==========================================
// Constants & Options
// ==========================================

export const RELATIONSHIPS = [
  "Parent",
  "Spouse",
  "Child",
  "Sibling",
  "Grandparent",
  "In-law",
  "Relative",
  "Other Dependent",
];

export function doesExpenseMatchMember(
  expense: FamilyExpenseItem,
  member: FamilyMember,
  allMembers: FamilyMember[]
): boolean {
  return doesExpenseMatchFamilyMember(expense, member, allMembers);
}

export function getRelationshipBadgeVariant(rel: string): { variant: BadgeVariant; label: string } {
  const r = (rel || "").toLowerCase();
  if (r.includes("child") || r.includes("kid") || r.includes("son") || r.includes("daughter")) {
    return { variant: "emerald", label: rel };
  }
  if (r.includes("spouse") || r.includes("wife") || r.includes("husband") || r.includes("partner")) {
    return { variant: "rose", label: rel };
  }
  if (r.includes("parent") || r.includes("mother") || r.includes("father") || r.includes("dad") || r.includes("mom")) {
    return { variant: "amber", label: rel };
  }
  if (r.includes("sibling") || r.includes("brother") || r.includes("sister")) {
    return { variant: "neutral", label: rel };
  }
  return { variant: "sky", label: rel || "Family" };
}

export const AVATAR_COLORS = DISTINCT_CHART_PALETTE.slice(0, 10);

