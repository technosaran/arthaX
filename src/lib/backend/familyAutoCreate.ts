import { supabaseAdmin } from "@/utils/supabase/admin";
import { fetchUserFamilyMembers } from "@/lib/backend/classificationContext";
import {
  extractMemberAliases,
  normalizePhone10,
  parseUpiVpaList,
  type AddToFamilyIntentSpec,
  type FamilyMemberMatcherInput,
} from "@/utils/familyMatcher";

const AUTO_CARD_COLORS = [
  "#10B981",
  "#3B82F6",
  "#8B5CF6",
  "#F59E0B",
  "#EC4899",
  "#06B6D4",
];

export interface EnsureFamilyMemberResult {
  created: boolean;
  updated: boolean;
  member: FamilyMemberMatcherInput;
}

/**
 * Creates or enriches a `family_members` card when explicitly requested via Telegram.
 * Reuses existing cards matching the same UPI VPA, 10-digit phone, or exact name/alias
 * so duplicate cards are never created.
 */
export async function ensureFamilyMemberCard(params: {
  userId: string;
  spec: AddToFamilyIntentSpec;
}): Promise<EnsureFamilyMemberResult> {
  const { userId, spec } = params;
  const existing = await fetchUserFamilyMembers(userId);

  let matched: FamilyMemberMatcherInput | undefined;
  if (spec.upiVpa) {
    matched = existing.find((m) => parseUpiVpaList(m.upi_vpa).includes(spec.upiVpa!));
  }
  if (!matched && spec.phone) {
    matched = existing.find((m) => normalizePhone10(m.phone) === spec.phone);
  }
  if (!matched) {
    const nameLow = spec.name.toLowerCase();
    const nameHits = existing.filter((m) =>
      extractMemberAliases(m).some((a) => a.toLowerCase() === nameLow)
    );
    if (nameHits.length === 1) {
      matched = nameHits[0];
    }
  }

  if (matched) {
    const currentVpas = parseUpiVpaList(matched.upi_vpa);
    const nextVpas =
      spec.upiVpa && !currentVpas.includes(spec.upiVpa)
        ? [...currentVpas, spec.upiVpa]
        : currentVpas;
    const nextPhone = matched.phone || spec.phone || null;

    const existingAliases = Array.isArray(matched.aliases) ? matched.aliases : [];
    const seenAliases = new Set(
      [matched.name, ...existingAliases].map((a) => String(a).trim().toLowerCase())
    );
    const mergedAliases = [...existingAliases];
    for (const a of spec.aliases) {
      const low = a.toLowerCase();
      if (!seenAliases.has(low)) {
        seenAliases.add(low);
        mergedAliases.push(a);
      }
    }

    const vpaChanged = nextVpas.join(", ") !== currentVpas.join(", ");
    const phoneChanged = Boolean(spec.phone && !matched.phone);
    const aliasesChanged = mergedAliases.length !== existingAliases.length;

    if (vpaChanged || phoneChanged || aliasesChanged) {
      const updatePayload: Record<string, unknown> = {
        phone: nextPhone,
        upi_vpa: nextVpas.length > 0 ? nextVpas.join(", ") : null,
        aliases: mergedAliases,
      };
      let { error } = await supabaseAdmin
        .from("family_members")
        .update(updatePayload)
        .eq("id", matched.id)
        .eq("user_id", userId);

      if (error && (error.code === "42703" || error.code === "PGRST204" || /upi_vpa|aliases/i.test(error.message || ""))) {
        ({ error } = await supabaseAdmin
          .from("family_members")
          .update({ phone: nextPhone })
          .eq("id", matched.id)
          .eq("user_id", userId));
      }

      if (error) {
        throw new Error(`Failed to update family member: ${error.message}`);
      }
    }

    return {
      created: false,
      updated: vpaChanged || phoneChanged || aliasesChanged,
      member: {
        ...matched,
        phone: nextPhone,
        upi_vpa: nextVpas.length > 0 ? nextVpas.join(", ") : matched.upi_vpa || null,
        aliases: mergedAliases,
      },
    };
  }

  const avatarColor = AUTO_CARD_COLORS[existing.length % AUTO_CARD_COLORS.length];
  const baseInsert = {
    user_id: userId,
    name: spec.name,
    relationship: spec.relationship,
    role: "member",
    monthly_allowance: 0,
    current_spending: 0,
    avatar_color: avatarColor,
    phone: spec.phone,
    notes: "Added via Telegram",
  };

  let { data: inserted, error: insErr } = await supabaseAdmin
    .from("family_members")
    .insert({
      ...baseInsert,
      upi_vpa: spec.upiVpa,
      aliases: spec.aliases,
    })
    .select("id, name, relationship, phone, upi_vpa, aliases")
    .single();

  if (insErr && (insErr.code === "42703" || insErr.code === "PGRST204" || /upi_vpa|aliases/i.test(insErr.message || ""))) {
    ({ data: inserted, error: insErr } = await supabaseAdmin
      .from("family_members")
      .insert(baseInsert)
      .select("id, name, relationship, phone")
      .single());
  }

  if (insErr || !inserted) {
    throw new Error(`Failed to create family member: ${insErr?.message || "Unknown error"}`);
  }

  return {
    created: true,
    updated: false,
    member: inserted as FamilyMemberMatcherInput,
  };
}
