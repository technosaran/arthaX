import type { SupabaseClient } from "@supabase/supabase-js";
import { normalizeCategoryName } from "@/utils/budgetUtils";
import { enrichAmbiguousTransactions, type EnrichableTransaction } from "@/utils/statementEnricher";
import { formatTransactionDisplay } from "@/utils/transactionDisplay";
import { MultimodalTransactionClassifier } from "@/utils/multimodalClassifier";

export interface ReclassifySummary {
  scanned: number;
  updated: number;
  expensesUpdated?: number;
  incomeUpdated?: number;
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
  /^(?:ATM\s+(?:Cash\s+)?Withdrawal|Card\s+Purchase|Bank\s+(?:Debit|Credit)|CSH\s*DEP|CASH\s*DEP|DEP\s*TFR|WDL\s*TFR|TO\s*TRANSFER|BY\s*TRANSFER|POS[-/\s]|ECOM[-/\s]|M\s*\/?\s*S\.?\s+|UPI[-/]|NEFT[-/]|IMPS[-/]|(?:RAZORPAY|RZPX|RZP|PAYU|PYU|CASHFREE|BHARATPE|PINELABS|INSTAMOJO|JUSPAY|STRIPE)\s*[*:/-]|(?:PAYTMQR\d+|Q\d{5,})|[A-Z]{4}0[A-Z0-9]{6}\/)|\s+(?:HEA|HEAL|HOSP|HOSPI|PHARM|DIAG|SUPMKT|RESTR|TRVL|PVT\.?\s*LTD\.?|PRIVATE\s+LIMITED|LIMITED|LLP)$/i;

const GENERIC_INCOME_CATEGORIES = new Set(["other inflow", "other", "unknown", "uncategorized"]);

function inferIncomeCategoryFromText(text: string): string | null {
  const lower = text.toLowerCase();
  if (/\b(?:salary|payroll|stipend|wages)\b/.test(lower)) return "Salary";
  if (/\b(?:dividend|div\s+cr|interim\s+div|final\s+div)\b/.test(lower)) return "Dividend";
  if (/\b(?:int(?:erest)?\s*(?:cr|paid|credited|on\s*fd|rd|savings)|fd\s*interest|sb\s*int)\b/.test(lower)) return "Interest";
  if (/\b(?:refund|reversal|cashback|chargeback)\b/.test(lower)) return "Refund";
  if (/\b(?:rent(?:al)?\s*(?:income|received|cr))\b/.test(lower)) return "Rental";
  return null;
}

const STATEMENT_NOTE_PREFIX_RE = /^(?:(?:Bank\s+)?Statement\s+import|Gmail\s+alert\s+import):\s*/i;

/**
 * Re-evaluates existing generic or misclassified user expenses (for example SBI POS
 * swipes previously labeled "ATM Withdrawal" / "Other & Contingency" or raw truncated
 * merchant names) and updates both `expenses` and linked `canonical_transactions`.
 */
export async function reclassifyUserTransactions(
  supabaseAdmin: SupabaseClient,
  userId: string,
  options?: { maxDurationMs?: number }
): Promise<ReclassifySummary> {
  if (!userId || typeof supabaseAdmin?.from !== "function") {
    return { scanned: 0, updated: 0 };
  }

  const deadlineMs = Date.now() + Math.max(5_000, options?.maxDurationMs ?? 35_000);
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
      expQuery = expQuery.limit(1500);
    }

    const { data: rawRows, error } = await expQuery;
    const rows = !error && Array.isArray(rawRows) ? rawRows : [];

    const candidates: Array<{
      id: string;
      title: string;
      category: string;
      notes: string;
      amount: number;
      expenseDate: string | null;
      tags: string[];
      canonicalId: string | null;
      strippedNotes: string;
      mlCategory?: string;
      mlConfidence?: number;
    }> = [];

    const mlTrainingRows: Array<{
      title: string;
      narration: string;
      amount: number;
      date: string | null;
      category: string;
    }> = [];

    for (const rawRow of rows) {
      const cat = String(rawRow.category || "").trim();
      if (!cat || GENERIC_EXPENSE_CATEGORIES.has(cat.toLowerCase())) continue;
      const title = String(rawRow.title || "").trim();
      const notes = String(rawRow.notes || "").trim();
      const stripped = notes.replace(STATEMENT_NOTE_PREFIX_RE, "").trim() || title;
      if (stripped.length < 2) continue;
      mlTrainingRows.push({
        title,
        narration: `${title} ${stripped}`.trim(),
        amount: Number(rawRow.amount) || 0,
        date: typeof rawRow.expense_date === "string" ? rawRow.expense_date : null,
        category: cat,
      });
    }

    const mlClassifier = new MultimodalTransactionClassifier(mlTrainingRows);

    for (const rawRow of rows) {
      const id = typeof rawRow.id === "string" ? rawRow.id : "";
      const title = String(rawRow.title || "").trim();
      const category = String(rawRow.category || "").trim();
      const notes = String(rawRow.notes || "").trim();
      if (!id) continue;

      const catLow = category.toLowerCase();
      const needsHeal = GENERIC_EXPENSE_CATEGORIES.has(catLow) || RAW_TITLE_OR_ATM_RE.test(title);
      if (!needsHeal) continue;

      const strippedNotes = notes.replace(STATEMENT_NOTE_PREFIX_RE, "").trim() || title;
      if (!strippedNotes) continue;

      const expenseDate = typeof rawRow.expense_date === "string" ? rawRow.expense_date : null;
      const amountNum = Number(rawRow.amount) || 0;
      const mlPred = GENERIC_EXPENSE_CATEGORIES.has(catLow)
        ? mlClassifier.predict(`${title} ${strippedNotes}`.trim(), {
            amount: amountNum,
            date: expenseDate,
            minConfidence: 0.72,
            minMargin: 0.16,
          })
        : null;

      candidates.push({
        id,
        title,
        category,
        notes,
        amount: amountNum,
        expenseDate,
        tags: Array.isArray(rawRow.tags) ? rawRow.tags.map(String) : [],
        canonicalId: typeof rawRow.canonical_transaction_id === "string" ? rawRow.canonical_transaction_id : null,
        strippedNotes,
        ...(mlPred ? { mlCategory: mlPred.category, mlConfidence: mlPred.confidence } : {}),
      });
    }

    let updated = 0;
    let expensesUpdated = 0;
    let incomeUpdated = 0;
    const nowIso = new Date().toISOString();

    if (candidates.length > 0) {
      // Only send rows to LLM/Search Grounding that still need title healing or weren't resolved by local Multimodal ML
      const llmCandidatesIndices: number[] = [];
      const enrichInputs: EnrichableTransaction[] = [];

      candidates.forEach((c, idx) => {
        const needsTitleHeal = RAW_TITLE_OR_ATM_RE.test(c.title) || /^atm\s+(?:cash\s+)?withdrawal$/i.test(c.title);
        const solvedLocallyByMl = Boolean(c.mlCategory && !needsTitleHeal);
        if (!solvedLocallyByMl) {
          llmCandidatesIndices.push(idx);
          enrichInputs.push({
            direction: "DEBIT",
            amount: c.amount,
            original_narration: c.strippedNotes,
            normalized_narration: c.strippedNotes,
            counterparty_name: /^atm\s+(?:cash\s+)?withdrawal$/i.test(c.title) ? null : c.title,
            merchant_name: /^atm\s+(?:cash\s+)?withdrawal$/i.test(c.title) ? null : c.title,
            category: c.mlCategory || c.category,
            classification_confidence: c.mlConfidence ?? 0.4,
          });
        }
      });

      const enrichedBatch =
        enrichInputs.length > 0
          ? await enrichAmbiguousTransactions(enrichInputs, {
              maxBatches: 10,
              enableWebSearch: true,
              maxGroundedBatches: 4,
            })
          : [];

      const enrichedByCandidate = new Map<number, EnrichableTransaction>();
      llmCandidatesIndices.forEach((candIdx, j) => {
        if (enrichedBatch[j]) {
          enrichedByCandidate.set(candIdx, enrichedBatch[j]);
        }
      });

      for (let i = 0; i < candidates.length; i += 1) {
        if (Date.now() > deadlineMs) break;
        const orig = candidates[i];
        const next = enrichedByCandidate.get(i) || {};

        const candidateCategoryRaw =
          next.category && String(next.category).trim()
            ? String(next.category).trim()
            : orig.mlCategory || orig.category;
        const normalizedNextCat = normalizeCategoryName(candidateCategoryRaw);
        const origWasGenericCat = GENERIC_EXPENSE_CATEGORIES.has(orig.category.toLowerCase());
        const nextIsGenericCat = GENERIC_EXPENSE_CATEGORIES.has(normalizedNextCat.toLowerCase());

        const shouldUpdateCategory = origWasGenericCat && !nextIsGenericCat;
        const finalCategory = shouldUpdateCategory ? normalizedNextCat : orig.category;

        const aiProvidedMerchant =
          typeof next.merchant_name === "string" &&
          next.merchant_name.trim().length >= 2 &&
          !/^atm\s+(?:cash\s+)?withdrawal$/i.test(next.merchant_name.trim());
        const candidateTitle = (aiProvidedMerchant ? String(next.merchant_name).trim() : "") || orig.title;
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
          (aiProvidedMerchant || RAW_TITLE_OR_ATM_RE.test(orig.title) || orig.title.length === 0);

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

        expensesUpdated += 1;
        updated += 1;
      }
    }

    // Also clean generic / garbled income inflow titles & categories safely
    let totalScanned = rows.length;
    try {
      const incBuilder = supabaseAdmin.from("income") as unknown as {
        select?: (cols: string) => {
          eq: (col: string, val: string) => {
            order?: (col: string, opts?: { ascending?: boolean }) => unknown;
            limit?: (n: number) => unknown;
          };
        };
      };

      if (typeof incBuilder?.select === "function") {
        let incQuery = incBuilder
          .select("id, title, category, notes, tags, canonical_transaction_id")
          .eq("user_id", userId) as unknown as {
          order?: (col: string, opts?: { ascending?: boolean }) => typeof incQuery;
          limit?: (n: number) => typeof incQuery;
          then: Promise<{ data: Array<Record<string, unknown>> | null; error: { message?: string } | null }>["then"];
        };
        if (typeof incQuery?.order === "function") {
          incQuery = incQuery.order("received_date", { ascending: false });
        }
        if (typeof incQuery?.limit === "function") {
          incQuery = incQuery.limit(1000);
        }
        const { data: incRows, error: incErr } = await incQuery;
        if (!incErr && Array.isArray(incRows) && incRows.length > 0) {
          totalScanned += incRows.length;
          for (const row of incRows) {
            if (Date.now() > deadlineMs) break;
            const id = typeof row.id === "string" ? row.id : "";
            const title = String(row.title || "").trim();
            const category = String(row.category || "").trim();
            const notes = String(row.notes || "").trim();
            if (!id) continue;

            const strippedNotes = notes.replace(STATEMENT_NOTE_PREFIX_RE, "").trim() || title;
            const tags = Array.isArray(row.tags) ? row.tags.map(String) : [];
            const formatted = formatTransactionDisplay({
              title,
              notes,
              category: category || "Other Inflow",
              tags,
              direction: "CREDIT",
            }).displayTitle;

            const nextTitle =
              formatted &&
              formatted !== title &&
              !/^(?:Bank\s+Credit|Other\s+Inflow)$/i.test(formatted) &&
              (RAW_TITLE_OR_ATM_RE.test(title) || /^via\s+/i.test(title) || /^,\s*cr$/i.test(title) || title.length <= 3)
                ? formatted
                : title;

            const inferredCat = GENERIC_INCOME_CATEGORIES.has(category.toLowerCase())
              ? inferIncomeCategoryFromText(`${title} ${strippedNotes}`)
              : null;

            const titleChanged = nextTitle !== title && nextTitle.length >= 2;
            const catChanged = Boolean(inferredCat && inferredCat !== category);
            if (!titleChanged && !catChanged) continue;

            const incUpdate: Record<string, unknown> = { updated_at: nowIso };
            if (titleChanged) incUpdate.title = nextTitle;
            if (catChanged && inferredCat) incUpdate.category = inferredCat;

            const { error: incUpdErr } = await supabaseAdmin
              .from("income")
              .update(incUpdate)
              .eq("id", id)
              .eq("user_id", userId);
            if (incUpdErr) continue;

            const canonicalId = typeof row.canonical_transaction_id === "string" ? row.canonical_transaction_id : null;
            if (canonicalId) {
              const canonUpdate: Record<string, unknown> = { updated_at: nowIso };
              if (titleChanged) canonUpdate.merchant_name = nextTitle;
              if (catChanged && inferredCat) canonUpdate.category = inferredCat;
              await supabaseAdmin
                .from("canonical_transactions")
                .update(canonUpdate)
                .eq("id", canonicalId)
                .eq("user_id", userId);
            }

            incomeUpdated += 1;
            updated += 1;
          }
        }
      }
    } catch {
      // Non-fatal income cleanup guard
    }

    return { scanned: totalScanned, updated, expensesUpdated, incomeUpdated };
  } catch {
    return { scanned: 0, updated: 0 };
  }
}
