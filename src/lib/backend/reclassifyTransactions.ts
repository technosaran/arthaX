import type { SupabaseClient } from "@supabase/supabase-js";
import { normalizeCategoryName } from "@/utils/budgetUtils";
import { enrichAmbiguousTransactions, type EnrichableTransaction } from "@/utils/statementEnricher";
import { formatTransactionDisplay } from "@/utils/transactionDisplay";

export interface ReclassifySummary {
  scanned: number;
  updated: number;
}

const GENERIC_EXPENSE_CATEGORIES = new Set([
  "other & contingency",
  "other expense",
  "cash & atm",
  "other",
  "unknown",
  "uncategorized",
  "person-to-person",
  "payment gateway",
]);

const RAW_TITLE_OR_ATM_RE =
  /^(?:ATM\s+(?:Cash\s+)?Withdrawal|Card\s+Purchase|Bank\s+Debit|CSH\s*DEP|CASH\s*DEP|DEP\s*TFR|WDL\s*TFR|TO\s*TRANSFER|BY\s*TRANSFER|POS[-/\s]|ECOM[-/\s]|M\s*\/?\s*S\.?\s+|UPI[-/]|NEFT[-/]|IMPS[-/]|[A-Z]{4}0[A-Z0-9]{6}\/)|\s+(?:HEA|HEAL|HOSP|HOSPI|PHARM|DIAG|SUPMKT|RESTR|TRVL)$/i;

const STATEMENT_NOTE_PREFIX_RE = /^(?:(?:Bank\s+)?Statement\s+import|Gmail\s+alert\s+import):\s*/i;

/**
 * Re-evaluates existing generic or misclassified user expenses (for example SBI POS
 * swipes previously labeled "ATM Withdrawal" / "Other & Contingency" or raw truncated
 * merchant names) and updates both `expenses` and linked `canonical_transactions`.
 */
export async function reclassifyUserTransactions(
  supabaseAdmin: SupabaseClient,
  userId: string
): Promise<ReclassifySummary> {
  if (!userId || typeof supabaseAdmin?.from !== "function") {
    return { scanned: 0, updated: 0 };
  }

  try {
    let expQuery = supabaseAdmin
      .from("expenses")
      .select("id, title, category, notes, amount, expense_date, tags, canonical_transaction_id")
      .eq("user_id", userId) as unknown as {
      order?: (col: string, opts?: { ascending?: boolean }) => typeof expQuery;
      limit?: (n: number) => typeof expQuery;
      then: Promise<{ data: Array<Record<string, unknown>> | null; error: { message?: string } | null }>["then"];
    };

    if (typeof expQuery?.order === "function") {
      expQuery = expQuery.order("expense_date", { ascending: false });
    }
    if (typeof expQuery?.limit === "function") {
      expQuery = expQuery.limit(400);
    }

    const { data: rows, error } = await expQuery;
    if (error || !Array.isArray(rows) || rows.length === 0) {
      return { scanned: 0, updated: 0 };
    }

    const candidates: Array<{
      id: string;
      title: string;
      category: string;
      notes: string;
      amount: number;
      tags: string[];
      canonicalId: string | null;
      strippedNotes: string;
    }> = [];

    for (const rawRow of rows) {
      const id = typeof rawRow.id === "string" ? rawRow.id : "";
      const title = String(rawRow.title || "").trim();
      const category = String(rawRow.category || "").trim();
      const notes = String(rawRow.notes || "").trim();
      if (!id || !notes) continue;

      const catLow = category.toLowerCase();
      const needsHeal = GENERIC_EXPENSE_CATEGORIES.has(catLow) || RAW_TITLE_OR_ATM_RE.test(title);
      if (!needsHeal) continue;

      const strippedNotes = notes.replace(STATEMENT_NOTE_PREFIX_RE, "").trim();
      if (!strippedNotes) continue;

      candidates.push({
        id,
        title,
        category,
        notes,
        amount: Number(rawRow.amount) || 0,
        tags: Array.isArray(rawRow.tags) ? rawRow.tags.map(String) : [],
        canonicalId: typeof rawRow.canonical_transaction_id === "string" ? rawRow.canonical_transaction_id : null,
        strippedNotes,
      });
    }

    if (candidates.length === 0) {
      return { scanned: rows.length, updated: 0 };
    }

    const enrichInputs: EnrichableTransaction[] = candidates.map((c) => ({
      direction: "DEBIT",
      amount: c.amount,
      original_narration: c.strippedNotes,
      normalized_narration: c.strippedNotes,
      counterparty_name: /^atm\s+(?:cash\s+)?withdrawal$/i.test(c.title) ? null : c.title,
      merchant_name: /^atm\s+(?:cash\s+)?withdrawal$/i.test(c.title) ? null : c.title,
      category: c.category,
      classification_confidence: 0.4,
    }));

    const enriched = await enrichAmbiguousTransactions(enrichInputs, { maxBatches: 3 });

    let updated = 0;
    const nowIso = new Date().toISOString();

    for (let i = 0; i < candidates.length; i += 1) {
      const orig = candidates[i];
      const next = enriched[i] || {};

      const candidateCategoryRaw =
        next.category && String(next.category).trim() ? String(next.category).trim() : orig.category;
      const normalizedNextCat = normalizeCategoryName(candidateCategoryRaw);
      const origWasGenericCat = GENERIC_EXPENSE_CATEGORIES.has(orig.category.toLowerCase());
      const nextIsGenericCat = GENERIC_EXPENSE_CATEGORIES.has(normalizedNextCat.toLowerCase());

      const shouldUpdateCategory = origWasGenericCat && !nextIsGenericCat;
      const finalCategory = shouldUpdateCategory ? normalizedNextCat : orig.category;

      const candidateTitle = String(next.merchant_name || "").trim() || orig.title;
      const displayFormatted = formatTransactionDisplay({
        title: candidateTitle,
        notes: orig.notes,
        category: finalCategory,
        tags: orig.tags,
        direction: "DEBIT",
      }).displayTitle;

      const finalTitle =
        displayFormatted &&
        displayFormatted !== orig.title &&
        !/^atm\s+(?:cash\s+)?withdrawal$/i.test(displayFormatted) &&
        !RAW_TITLE_OR_ATM_RE.test(displayFormatted)
          ? displayFormatted
          : candidateTitle;

      const titleImproved =
        finalTitle.length >= 2 &&
        finalTitle !== orig.title &&
        !/^atm\s+(?:cash\s+)?withdrawal$/i.test(finalTitle) &&
        (RAW_TITLE_OR_ATM_RE.test(orig.title) || orig.title.length === 0);

      if (!shouldUpdateCategory && !titleImproved) {
        continue;
      }

      const expUpdate: Record<string, unknown> = { updated_at: nowIso };
      if (shouldUpdateCategory) expUpdate.category = finalCategory;
      if (titleImproved) expUpdate.title = finalTitle;

      const { error: updErr } = await supabaseAdmin
        .from("expenses")
        .update(expUpdate)
        .eq("id", orig.id)
        .eq("user_id", userId);

      if (updErr) continue;

      if (orig.canonicalId) {
        const canonUpdate: Record<string, unknown> = { updated_at: nowIso };
        if (shouldUpdateCategory) {
          canonUpdate.category = finalCategory;
          canonUpdate.merchant_category = finalCategory;
        }
        if (titleImproved) {
          canonUpdate.merchant_name = finalTitle;
        }
        await supabaseAdmin
          .from("canonical_transactions")
          .update(canonUpdate)
          .eq("id", orig.canonicalId)
          .eq("user_id", userId);
      }

      updated += 1;
    }

    return { scanned: rows.length, updated };
  } catch {
    return { scanned: 0, updated: 0 };
  }
}
