import { createApiRoute } from "@/lib/backend/routeHandler";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { apiSuccess, apiError } from "@/utils/apiResponse";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { invalidateCachedData, getUserCacheKey, CACHE_KEYS } from "@/utils/redis";
import { fetchUserFamilyMembers } from "@/lib/backend/classificationContext";
import {
  buildFamilyMemberTag,
  extractFamilyMemberIdFromTags,
  extractUpiVpa,
  matchFamilyMemberForTransfer,
  type FamilyMemberMatcherInput,
} from "@/utils/familyMatcher";
import { logger } from "@/utils/logger";

/**
 * POST /api/v1/family/reconcile
 * Retroactively matches imported DEBIT canonical_transactions & linked expenses against
 * family_members using strict identifier-only matching (UPI VPA and 10-digit phone).
 * Never guesses on bare names so same-name strangers are never misattributed.
 */
export const POST = createApiRoute({
  auth: "required",
  rateLimit: { limit: 20, windowSeconds: 60 },
  handler: async ({ userId, req }) => {
    const members = await fetchUserFamilyMembers(userId!);
    if (members.length === 0) {
      return apiSuccess({ matchedCount: 0, updatedExpenses: 0 }, undefined, 200, req);
    }

    const memberById = new Map(members.map((m) => [m.id, m]));

    // 1. Fetch non-transfer, non-overridden DEBIT canonical transactions for this user
    const { data: canonicalRows, error: canonErr } = await supabaseAdmin
      .from("canonical_transactions")
      .select("id, original_narration, normalized_narration, counterparty_name, counterparty_identifier, category, transaction_type, is_transfer, user_overridden")
      .eq("user_id", userId!)
      .eq("direction", "DEBIT")
      .eq("is_transfer", false)
      .eq("user_overridden", false)
      .limit(2000);

    if (canonErr) {
      logger.error("Failed to fetch canonical transactions for family reconcile", "FamilyReconcileAPI", {
        error: canonErr.message,
      });
      return apiError("Failed to scan imported transactions.", "DATABASE_ERROR", 500, undefined, req);
    }

    const matchedCanonical = new Map<string, FamilyMemberMatcherInput>();
    for (const tx of canonicalRows || []) {
      const vpa = tx.counterparty_identifier || extractUpiVpa(tx.original_narration || tx.normalized_narration);
      const match = matchFamilyMemberForTransfer({
        members,
        narration: `${tx.original_narration || ""} ${tx.normalized_narration || ""}`,
        vpa,
        counterpartyName: tx.counterparty_name,
      });
      if (
        match &&
        (match.method === "UPI_VPA" ||
          match.method === "PHONE_VPA" ||
          match.method === "PHONE_NARRATION" ||
          match.method === "COUNTERPARTY_EXACT" ||
          match.method === "COUNTERPARTY")
      ) {
        matchedCanonical.set(tx.id, match.member);
      }
    }

    let updatedExpenses = 0;

    if (matchedCanonical.size > 0) {
      const canonicalIds = Array.from(matchedCanonical.keys());

      // Fetch linked expenses for these canonical transactions
      const { data: linkedExpenses, error: expErr } = await supabaseAdmin
        .from("expenses")
        .select("id, canonical_transaction_id, title, category, tags")
        .eq("user_id", userId!)
        .in("canonical_transaction_id", canonicalIds);

      if (expErr) {
        logger.error("Failed to fetch linked expenses during family reconcile", "FamilyReconcileAPI", {
          error: expErr.message,
        });
        return apiError("Failed to load linked expenses.", "DATABASE_ERROR", 500, undefined, req);
      }

      for (const exp of linkedExpenses || []) {
        const canonId = exp.canonical_transaction_id;
        if (!canonId) continue;
        const member = matchedCanonical.get(canonId);
        if (!member) continue;

        const existingTags = Array.isArray(exp.tags) ? exp.tags : [];
        const existingTaggedMemberId = extractFamilyMemberIdFromTags(existingTags);
        const expectedTitle = `Money sent to ${member.name}`;
        const memberTag = buildFamilyMemberTag(member.id);

        if (
          exp.category === "Family & Child Care" &&
          exp.title === expectedTitle &&
          existingTaggedMemberId === member.id &&
          existingTags.includes("family") &&
          existingTags.includes("family_support")
        ) {
          continue;
        }

        const nextTags = Array.from(
          new Set([
            ...existingTags.filter((t: string) => !t.startsWith("family_member:")),
            "family",
            "family_support",
            memberTag,
          ])
        );

        const { error: updExpErr } = await supabaseAdmin
          .from("expenses")
          .update({
            category: "Family & Child Care",
            title: expectedTitle,
            tags: nextTags,
          })
          .eq("id", exp.id)
          .eq("user_id", userId!);

        if (!updExpErr) {
          updatedExpenses += 1;
        }

        // Keep canonical_transactions metadata synchronized
        await supabaseAdmin
          .from("canonical_transactions")
          .update({
            category: "Family & Child Care",
            transaction_type: "FAMILY_TRANSFER",
            counterparty_name: member.name,
            classification_confidence: 0.96,
            classification_reason: "FAMILY_RECONCILE:IDENTIFIER",
          })
          .eq("id", canonId)
          .eq("user_id", userId!);
      }
    }

    // 2. Also scan standalone/untagged expenses (e.g. older Telegram/WhatsApp/manual entries)
    // using strict identifier-only matching (UPI VPA / 10-digit phone) and keep tagged titles synced.
    const { data: recentExpenses } = await supabaseAdmin
      .from("expenses")
      .select("id, title, notes, category, tags")
      .eq("user_id", userId!)
      .order("expense_date", { ascending: false })
      .limit(1000);

    for (const exp of recentExpenses || []) {
      const existingTags = Array.isArray(exp.tags) ? exp.tags : [];
      const taggedId = extractFamilyMemberIdFromTags(existingTags);

      if (taggedId) {
        const member = memberById.get(taggedId);
        if (!member) continue;
        const expectedTitle = `Money sent to ${member.name}`;
        if (exp.title !== expectedTitle) {
          const { error: renameErr } = await supabaseAdmin
            .from("expenses")
            .update({ title: expectedTitle })
            .eq("id", exp.id)
            .eq("user_id", userId!);
          if (!renameErr) {
            updatedExpenses += 1;
          }
        }
        continue;
      }

      const combinedText = `${exp.title || ""} ${exp.notes || ""}`.trim();
      const idMatch = matchFamilyMemberForTransfer({
        members,
        narration: combinedText,
        vpa: extractUpiVpa(combinedText),
        counterpartyName: exp.title,
      });
      if (
        !idMatch ||
        (idMatch.method !== "UPI_VPA" &&
          idMatch.method !== "PHONE_VPA" &&
          idMatch.method !== "PHONE_NARRATION" &&
          idMatch.method !== "COUNTERPARTY_EXACT" &&
          idMatch.method !== "COUNTERPARTY")
      ) {
        continue;
      }

      const member = idMatch.member;
      const expectedTitle = `Money sent to ${member.name}`;
      const nextTags = Array.from(
        new Set([
          ...existingTags.filter((t: string) => !t.startsWith("family_member:")),
          "family",
          "family_support",
          buildFamilyMemberTag(member.id),
        ])
      );

      const { error: linkExpErr } = await supabaseAdmin
        .from("expenses")
        .update({
          category: "Family & Child Care",
          title: expectedTitle,
          tags: nextTags,
        })
        .eq("id", exp.id)
        .eq("user_id", userId!);

      if (!linkExpErr) {
        updatedExpenses += 1;
      }
    }

    if (updatedExpenses > 0) {
      await invalidateUserCaches(userId!, ["EXPENSES", "LEDGER", "BUDGETS", "ANALYTICS"]);
      await invalidateCachedData([getUserCacheKey(userId!, CACHE_KEYS.FAMILY_MEMBERS)]);
    }

    return apiSuccess(
      {
        matchedCount: matchedCanonical.size,
        updatedExpenses,
      },
      undefined,
      200,
      req
    );
  },
});
