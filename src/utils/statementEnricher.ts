import { z } from "zod";
import { GEMINI_MODELS } from "@/utils/gemini";
import { normalizeCategoryName } from "@/utils/budgetUtils";
import { logger } from "@/utils/logger";

export interface EnrichableTransaction {
  direction?: string | null;
  amount?: unknown;
  original_narration?: string | null;
  normalized_narration?: string | null;
  counterparty_name?: string | null;
  counterparty_identifier?: string | null;
  counterparty_type?: string | null;
  merchant_name?: string | null;
  merchant_category?: string | null;
  category?: string | null;
  transaction_type?: string | null;
  classification_confidence?: number | null;
  classification_reason?: string | null;
  is_transfer?: boolean | null;
}

const ALLOWED_AI_CATEGORIES = new Set([
  "Housing & Rent",
  "Groceries & Essentials",
  "Food & Dining",
  "Utilities & Bills",
  "Transport & Fuel",
  "Vehicle & Servicing",
  "Shopping & Lifestyle",
  "Electronics & Gadgets",
  "Health & Medical",
  "Fitness & Sports",
  "Entertainment & OTT",
  "Travel & Vacations",
  "Subscriptions & SaaS",
  "Debt & Loan EMI",
  "Insurance & Protection",
  "Education & Learning",
  "Personal Care & Grooming",
  "Family & Child Care",
  "Gifts & Celebrations",
  "Investments & Wealth",
  "Taxes & Professional Fees",
  "Home & Maintenance",
  "Pet Care & Vet",
  "Charity & Community",
  "Books & Courses",
  "Other & Contingency",
  "Person-to-Person",
]);

const AMBIGUOUS_CATEGORIES = new Set([
  "other expense",
  "other & contingency",
  "other",
  "unknown",
  "uncategorized",
  "person-to-person",
  "payment gateway",
]);

const EnrichItemSchema = z.object({
  id: z.number().int().nonnegative(),
  category: z.string().min(2).max(60),
  merchant_name: z.string().max(80).nullable().optional(),
  confidence: z.number().min(0).max(1).optional(),
});

const EnrichResponseSchema = z.object({
  items: z.array(EnrichItemSchema).default([]),
});

export function isAmbiguousTransaction(tx: EnrichableTransaction): boolean {
  if (String(tx.direction || "").toUpperCase() !== "DEBIT") return false;
  if (tx.is_transfer) return false;
  if (String(tx.counterparty_type || "").toUpperCase() === "FAMILY_MEMBER") return false;
  if (String(tx.classification_reason || "").startsWith("USER_RULE:")) return false;

  const cat = String(tx.category || "").trim().toLowerCase();
  const conf = Number(tx.classification_confidence ?? 0.5);
  return AMBIGUOUS_CATEGORIES.has(cat) || conf < 0.72;
}

function buildDedupSignature(tx: EnrichableTransaction): string {
  const narr = String(tx.normalized_narration || tx.original_narration || "")
    .replace(/\d{6,}/g, "#")
    .trim()
    .toLowerCase();
  const vpa = String(tx.counterparty_identifier || "").trim().toLowerCase();
  const cp = String(tx.counterparty_name || "").trim().toLowerCase();
  return `${narr}|${vpa}|${cp}`;
}

function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  const cleaned = trimmed
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

async function classifyBatchWithGemini(
  batch: Array<{ id: number; narration: string; counterparty: string; vpa: string; amount: number; currentCategory: string }>,
  apiKey: string
): Promise<Array<z.infer<typeof EnrichItemSchema>>> {
  const prompt = `You are an Indian banking transaction classifier.
Classify ONLY items where the Indian shop/merchant/brand/utility/rent context is clear from the narration, counterparty name, or UPI VPA handle.

STRICT RULES:
1. Allowed categories ONLY: ${Array.from(ALLOWED_AI_CATEGORIES).join(", ")}.
2. ZERO GUESSING ON PLAIN PEOPLE: If a transaction is only a personal name + P2P UPI handle (e.g. "Suresh Sharma" / "rahul@okicici") with NO shop/business/medical/rent/utility cue, keep category as "Person-to-Person" with low confidence (<= 0.65).
3. If the narration/VPA shows an Indian local business, retail store, medical store, fuel bunk, cafe, salon, hardware, utility, or recognizable brand abbreviation, pick the exact category and provide a clean title in "merchant_name" (e.g. "Sri Balaji Medicals", "Shell Fuel").
4. Return strict JSON: {"items":[{"id":0,"category":"...","merchant_name":"...","confidence":0.85}]}.

Transactions:
${JSON.stringify(batch)}`;

  for (const model of GEMINI_MODELS) {
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${apiKey}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: AbortSignal.timeout(9000),
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: {
              temperature: 0.1,
              maxOutputTokens: 1200,
              responseMimeType: "application/json",
            },
          }),
        }
      );

      if (!res.ok) {
        if (res.status === 429 || res.status >= 500) continue;
        return [];
      }

      const payload = await res.json();
      const rawText = payload?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (typeof rawText !== "string" || !rawText.trim()) continue;

      const parsedJson = extractJsonObject(rawText);
      const validated = EnrichResponseSchema.safeParse(parsedJson);
      if (validated.success) {
        return validated.data.items;
      }
    } catch {
      continue;
    }
  }

  return [];
}

/**
 * Enriches ambiguous imported bank/Gmail debit transactions using Gemini AI
 * while preserving deterministic matches, user rules, and family attributions.
 * Fails open gracefully if GEMINI_API_KEY is missing or the API is unavailable.
 */
export async function enrichAmbiguousTransactions<T extends EnrichableTransaction>(
  transactions: T[],
  options?: { apiKey?: string; maxBatches?: number }
): Promise<T[]> {
  if (!Array.isArray(transactions) || transactions.length === 0) {
    return transactions;
  }

  const apiKey = (options?.apiKey ?? process.env.GEMINI_API_KEY ?? "").trim();
  if (!apiKey) {
    return transactions;
  }

  // Group ambiguous transaction indices by normalized narration/VPA signature
  const signatureGroups = new Map<string, number[]>();
  for (let i = 0; i < transactions.length; i++) {
    const tx = transactions[i];
    if (!isAmbiguousTransaction(tx)) continue;
    const sig = buildDedupSignature(tx);
    const existing = signatureGroups.get(sig);
    if (existing) {
      existing.push(i);
    } else {
      signatureGroups.set(sig, [i]);
    }
  }

  if (signatureGroups.size === 0) {
    return transactions;
  }

  const batchSize = 25;
  const maxBatches = options?.maxBatches ?? 2;
  const signatures = Array.from(signatureGroups.entries()).slice(0, batchSize * maxBatches);
  const cloned = transactions.map((t) => ({ ...t }));

  for (let offset = 0; offset < signatures.length; offset += batchSize) {
    const slice = signatures.slice(offset, offset + batchSize);
    const promptBatch = slice.map(([, indices], localIdx) => {
      const rep = cloned[indices[0]];
      return {
        id: localIdx,
        narration: String(rep.normalized_narration || rep.original_narration || "").slice(0, 140),
        counterparty: String(rep.counterparty_name || "").slice(0, 60),
        vpa: String(rep.counterparty_identifier || "").slice(0, 60),
        amount: Number(rep.amount) || 0,
        currentCategory: String(rep.category || "Other Expense"),
      };
    });

    try {
      const results = await classifyBatchWithGemini(promptBatch, apiKey);
      for (const item of results) {
        if (item.id < 0 || item.id >= slice.length) continue;
        const conf = Number(item.confidence ?? 0);
        if (!Number.isFinite(conf) || conf < 0.76) continue;

        const rawCat = item.category.trim();
        if (rawCat.toLowerCase() === "person-to-person") continue;

        const normalizedCat = ALLOWED_AI_CATEGORIES.has(rawCat)
          ? rawCat
          : normalizeCategoryName(rawCat);

        if (
          !ALLOWED_AI_CATEGORIES.has(normalizedCat) ||
          normalizedCat === "Other & Contingency" ||
          normalizedCat === "Person-to-Person"
        ) {
          continue;
        }

        const [, targetIndices] = slice[item.id];
        const cleanMerchant = item.merchant_name?.trim();
        const cappedConf = Number(Math.min(0.9, Math.max(0.76, conf)).toFixed(4));

        for (const txIdx of targetIndices) {
          const target = cloned[txIdx];
          target.category = normalizedCat;
          target.merchant_category = normalizedCat;
          if (cleanMerchant && cleanMerchant.length >= 2) {
            target.merchant_name = cleanMerchant;
          }
          if (String(target.counterparty_type || "").toUpperCase() === "UNKNOWN" || !target.counterparty_type) {
            target.counterparty_type = "MERCHANT";
          }
          target.classification_confidence = cappedConf;
          target.classification_reason = "AI_ENRICHMENT:GEMINI";
        }
      }
    } catch (err) {
      logger.warn("Non-blocking AI transaction enrichment skipped", "StatementEnricher", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return cloned;
}
