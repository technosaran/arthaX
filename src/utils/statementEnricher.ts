import { z } from "zod";
import { GEMINI_MODELS } from "@/utils/gemini";
import { MASTER_EXPENSE_CATEGORY_SET, normalizeCategoryName } from "@/utils/categoryTaxonomy";
import { inferExpenseCategory } from "@/utils/expenseParser";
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

const ALLOWED_AI_CATEGORIES = new Set<string>([
  ...MASTER_EXPENSE_CATEGORY_SET,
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

const GATEWAY_PREFIX_RE =
  /^(?:RAZORPAY|RZPX|RZP|PAYU|PYU|PAYTM|CASHFREE|CF|BHARATPE|PINELABS|INSTAMOJO|INM|JUSPAY|STRIPE|GPAY|PP)\s*[*:/-]\s*/i;

const LOCAL_BUSINESS_PATTERNS: Array<{ pattern: RegExp; category: string }> = [
  {
    category: "Health & Medical",
    pattern: /(?:\b(PHARMACY|CHEMIST|CHEMISTS|MEDICALS?|MEDICOS|MEDICINE|DISPENSARY|HOSPITAL|HOSP|HOSPI|CLINIC|DIAGNOSTIC|PATHOLOGY|LABS?|DENTAL|OPTICALS?|DOCTOR|HEALTHCARE|LAB\s*TEST|SAKTHI\s+AMMA|SRI\s+SAKTH|NARAYANI|KAUVERY|NETHRALAYA|SCANS?|MRI|X[-\s]?RAY|ULTRASOUND|SURGICALS?|MEDICARE|LIFECARE|CONSULTATION|OPD)\b|\bM\s*\/?\s*S\.?\s+[A-Z0-9\s]{3,}\b(?:HEA|HEAL|HOSP)\b)/i,
  },
  {
    category: "Groceries & Essentials",
    pattern: /\b(KIRANA|SUPERMARKET|SUPER\s*MART|SUPER\s*STORE|SUPMKT|PROVISION|GENERAL\s*STORE|DEPARTMENTAL|DAIRY|MILK|VEGETABLE|VEGGIES|FRUITS|BAKERY\s*MART|CHICKEN|POULTRY|BROILERS|MUTTON|MEAT|FISH|RATION|BAZAAR)\b/i,
  },
  {
    category: "Food & Dining",
    pattern: /\b(RESTAURANT|CAFE|COFFEE|BAKERY|BAKES|SWEETS|DHABA|CANTEEN|CATERERS|BIRYANI|PIZZA|HOTEL|DINING|TIFFIN|SNACKS|JUICE|TEA\s*STALL|CHAI|FOOD\s*COURT|ICE\s*CREAM|MESS|BHAVAN|DARSHINI|UDUPI)\b/i,
  },
  {
    category: "Transport & Fuel",
    pattern: /\b(PETROL|DIESEL|FUEL|FILLING\s*STATION|PUMP|BUNK|CNG|EV\s*CHARGING|FASTAG|TOLL|PARKING)\b/i,
  },
  {
    category: "Vehicle & Servicing",
    pattern: /\b(GARAGE|AUTO\s*CARE|CAR\s*WASH|CAR\s*SERVICE|BIKE\s*SERVICE|TYRES?|MOTORS|AUTOMOBILES|SPARES)\b/i,
  },
  {
    category: "Beauty & Skincare",
    pattern: /\b(COSMETICS|SKINCARE|MAKEUP|BEAUTY\s*STORE|BEAUTY\s*PARLOUR|PERFUMES?|FRAGRANCE)\b/i,
  },
  {
    category: "Personal Care & Grooming",
    pattern: /\b(SALON|SALOON|BARBER|PARLOUR|PARLOR|SPA|GROOMING|HAIR\s*CUT)\b/i,
  },
  {
    category: "Home & Maintenance",
    pattern: /\b(HARDWARE|PLUMBER|PLUMBING|ELECTRICIAN|CARPENTER|PAINTS|CLEANING|LAUNDRY|DRY\s*CLEAN|FURNITURE|PEST\s*CONTROL)\b/i,
  },
  {
    category: "Fitness & Sports",
    pattern: /\b(GYM|FITNESS|YOGA|SPORTS\s*COMPLEX|BADMINTON|SWIMMING)\b/i,
  },
  {
    category: "Pet Care & Vet",
    pattern: /\b(VET|VETERINARY|PET\s*CARE|PET\s*SHOP|PET\s*FOOD)\b/i,
  },
  {
    category: "Alcohol & Nightlife",
    pattern: /\b(WINES?|LIQUOR|BREWERY|MICROBREWERY|SPIRITS|NIGHTCLUB)\b/i,
  },
  {
    category: "Office & Coworking",
    pattern: /\b(COWORKING|CO-WORKING|WORKSPACE)\b/i,
  },
  {
    category: "Charity & Community",
    pattern: /\b(DONATION|CHARITY|NGO|TEMPLE|GURUDWARA|CHURCH|RELIEF\s*FUND)\b/i,
  },
  {
    category: "Books & Courses",
    pattern: /\b(BOOK\s*STORE|BOOK\s*DEPOT|BOOKS|STATIONERY|XEROX|PRINT\s*SHOP)\b/i,
  },
  {
    category: "Electronics & Gadgets",
    pattern: /\b(ELECTRONICS|MOBILE\s*SHOP|COMPUTER|LAPTOP|ACCESSORIES)\b/i,
  },
  {
    category: "Shopping & Lifestyle",
    pattern: /\b(GARMENTS|TEXTILES|APPAREL|FOOTWEAR|TAILORS|EMPORIUM|JEWELLERS|JEWELERS|COURIER|COLLECTION)\b/i,
  },
];

// Bounded process-level cache for Gemini enrichment results to avoid repeat API calls for identical merchants
const ENRICHMENT_CACHE = new Map<
  string,
  { category: string; merchant_name?: string | null; confidence: number; expiresAt: number }
>();
const ENRICHMENT_CACHE_MAX = 1000;
const ENRICHMENT_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

export function clearEnrichmentCache(): void {
  ENRICHMENT_CACHE.clear();
}

function getCachedEnrichment(sig: string) {
  const entry = ENRICHMENT_CACHE.get(sig);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    ENRICHMENT_CACHE.delete(sig);
    return null;
  }
  return entry;
}

function setCachedEnrichment(
  sig: string,
  val: { category: string; merchant_name?: string | null; confidence: number }
) {
  if (ENRICHMENT_CACHE.size >= ENRICHMENT_CACHE_MAX) {
    const firstKey = ENRICHMENT_CACHE.keys().next().value;
    if (firstKey) ENRICHMENT_CACHE.delete(firstKey);
  }
  ENRICHMENT_CACHE.set(sig, { ...val, expiresAt: Date.now() + ENRICHMENT_CACHE_TTL_MS });
}

export function isAmbiguousTransaction(tx: EnrichableTransaction): boolean {
  if (String(tx.direction || "").toUpperCase() !== "DEBIT") return false;
  if (tx.is_transfer) return false;
  if (String(tx.counterparty_type || "").toUpperCase() === "FAMILY_MEMBER") return false;
  if (String(tx.classification_reason || "").startsWith("USER_RULE:")) return false;

  const cat = String(tx.category || "").trim().toLowerCase();
  const titleOrMerchant = `${tx.merchant_name || ""} ${tx.counterparty_name || ""}`.trim();
  const rawNarr = `${tx.original_narration || ""} ${tx.normalized_narration || ""}`.trim();
  if (
    (/atm\s+withdrawal/i.test(titleOrMerchant) || cat === "cash & atm") &&
    /\b(?:POS|ECOM|PURCHASE|SWIPE|DEBIT\s*CARD|HOSPITAL|HOSP|HEALTH|PHARM|CLINIC|DIAG|M\s*\/?\s*S\b)\b/i.test(rawNarr)
  ) {
    return true;
  }
  const conf = Number(tx.classification_confidence ?? 0.5);
  return AMBIGUOUS_CATEGORIES.has(cat) || conf < 0.72;
}

const TITLE_ACRONYMS = new Set([
  "SBI", "HDFC", "ICICI", "AXIS", "KFC", "PVR", "LIC", "ATM", "DTH", "EMI",
  "ACT", "LPG", "SMS", "GST", "BSNL", "BPCL", "HPCL", "IOCL", "NGO", "AC",
  "RO", "EV", "OTT", "AI", "IT", "HP", "LG", "HP", "MTR", "CCD",
]);

const TRANSFER_OR_POS_PREFIX_RE =
  /^(?:(?:TO|BY)\s+TRANSFER|WDL\s+TFR|DEP\s+TFR|BY\s+ATM\s+CARD|ATM\s*[-/\s]*(?:POS|WDL|CARD)?|ATW|POS\s+PURCHASE|POS|ECOM|DEBIT\s*CARD|CARD\s+PURCHASE|PURCHASE|UPI|\d{6,20})(?:[-\s/]+|$)/i;

const POS_SUFFIX_EXPANSIONS: Record<string, string> = {
  HEA: "Health",
  HEAL: "Health",
  HOSP: "Hospital",
  HOSPI: "Hospital",
  PHARM: "Pharmacy",
  DIAG: "Diagnostics",
  SUPMKT: "Supermarket",
  RESTR: "Restaurant",
  TRVL: "Travels",
};

function formatCleanBusinessTitle(raw: string): string | undefined {
  let stripped = raw
    .replace(GATEWAY_PREFIX_RE, "")
    .replace(/\b\d{6,}\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  while (TRANSFER_OR_POS_PREFIX_RE.test(stripped)) {
    stripped = stripped.replace(TRANSFER_OR_POS_PREFIX_RE, "").trim();
  }
  stripped = stripped
    .replace(/\b(?:POS|ECOM|PURCHASE|ATM\s+POS|ATM\s+WDL|BY\s+ATM\s+CARD|ATM)\b(?=\s+(?:\d{6,}|M\s*\/?\s*S\.?|[A-Z]{2,}))/gi, " ")
    .replace(/^M\s*\/?\s*S\.?\s+/i, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!stripped || stripped.length < 2) return undefined;
  if (/^(?:razorpay|payu|cashfree|paytm|phonepe|gpay|bharatpe|billdesk|atm\s+withdrawal)$/i.test(stripped)) {
    return undefined;
  }
  const words = stripped.replace(/\s+/g, " ").split(" ").filter(Boolean);
  if (words.length >= 2) {
    const tail = words[words.length - 1].toUpperCase().replace(/[^A-Z]/g, "");
    if (POS_SUFFIX_EXPANSIONS[tail]) {
      words[words.length - 1] = POS_SUFFIX_EXPANSIONS[tail];
    }
  }
  return words
    .map((w) => {
      const up = w.toUpperCase();
      if (TITLE_ACRONYMS.has(up)) return up;
      return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
    })
    .join(" ");
}

/**
 * Tier 0 deterministic Indian local-business & gateway-stripped enrichment (0ms, zero external calls).
 * Never guesses on plain personal names or P2P VPAs.
 */
function resolveDeterministicLocalEnrichment(
  tx: EnrichableTransaction
): { category: string; merchant_name?: string; confidence: number } | null {
  const narr = String(tx.normalized_narration || tx.original_narration || "").trim();
  const rawCp = String(tx.counterparty_name || tx.merchant_name || "").trim();
  const cp = /^atm\s+(?:cash\s+)?withdrawal$/i.test(rawCp) ? "" : rawCp;
  const vpa = String(tx.counterparty_identifier || "").trim();
  const combined = `${cp} ${narr}`.trim();
  if (!combined) return null;

  // Never override plain P2P people unless explicit business keyword exists
  const cleanCp = cp.replace(GATEWAY_PREFIX_RE, "").trim();
  const titleCandidate = cp && !/^(?:TO|BY)\s+TRANSFER|^(?:WDL|DEP)\s+TFR|\b(?:POS|ATM)\b/i.test(cp) ? cp : (narr || cp);
  const inferred = inferExpenseCategory(`${cleanCp} ${narr.replace(GATEWAY_PREFIX_RE, " ")}`);
  if (inferred !== "Other & Contingency") {
    return {
      category: inferred,
      merchant_name: formatCleanBusinessTitle(titleCandidate),
      confidence: 0.87,
    };
  }

  for (const rule of LOCAL_BUSINESS_PATTERNS) {
    if (rule.pattern.test(combined) || (vpa && rule.pattern.test(vpa.replace(/[._@-]/g, " ")))) {
      return {
        category: rule.category,
        merchant_name: formatCleanBusinessTitle(titleCandidate),
        confidence: 0.86,
      };
    }
  }

  return null;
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
3. If the narration/VPA shows an Indian local business, retail store, medical store, hospital (including truncated POS names like "M S SRI SAKTHI AMMA HEA"), fuel bunk, cafe, salon, hardware, utility, or recognizable brand abbreviation, pick the exact category and provide a clean expanded title in "merchant_name" (e.g. "Sri Sakthi Amma Health", "Sri Balaji Medicals", "Shell Fuel").
4. Return strict JSON: {"items":[{"id":0,"category":"...","merchant_name":"...","confidence":0.85}]}.

Transactions:
${JSON.stringify(batch)}`;

  for (const model of GEMINI_MODELS) {
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey,
          },
          signal: AbortSignal.timeout(9000),
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: {
              temperature: 0.1,
              maxOutputTokens: 1400,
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

function applyEnrichmentToIndices<T extends EnrichableTransaction>(
  cloned: T[],
  indices: number[],
  category: string,
  merchantName: string | null | undefined,
  confidence: number,
  reason: string
) {
  const cleanMerchant = merchantName?.trim();
  for (const txIdx of indices) {
    const target = cloned[txIdx];
    target.category = category;
    target.merchant_category = category;
    if (cleanMerchant && cleanMerchant.length >= 2) {
      target.merchant_name = cleanMerchant;
    }
    if (String(target.counterparty_type || "").toUpperCase() === "UNKNOWN" || !target.counterparty_type) {
      target.counterparty_type = "MERCHANT";
    }
    target.classification_confidence = confidence;
    target.classification_reason = reason;
  }
}

/**
 * Enriches ambiguous imported bank/Gmail debit transactions using:
 *  1) Deterministic Indian local-business & gateway-prefix resolver (instant, offline-capable)
 *  2) Cached / concurrent Gemini AI batching (bounded concurrency)
 * Preserves deterministic matches, user rules, plain P2P people, and family attributions.
 */
export async function enrichAmbiguousTransactions<T extends EnrichableTransaction>(
  transactions: T[],
  options?: { apiKey?: string; maxBatches?: number; concurrency?: number }
): Promise<T[]> {
  if (!Array.isArray(transactions) || transactions.length === 0) {
    return transactions;
  }

  const cloned = transactions.map((t) => ({ ...t }));
  const signatureGroups = new Map<string, number[]>();

  for (let i = 0; i < cloned.length; i++) {
    const tx = cloned[i];
    if (!isAmbiguousTransaction(tx)) continue;

    // Tier 0: Instant deterministic Indian local-business / gateway-stripped match
    const det = resolveDeterministicLocalEnrichment(tx);
    if (det) {
      applyEnrichmentToIndices(
        cloned,
        [i],
        det.category,
        det.merchant_name,
        det.confidence,
        "DETERMINISTIC_LOCAL_ENRICHMENT"
      );
      continue;
    }

    const sig = buildDedupSignature(tx);
    const cached = getCachedEnrichment(sig);
    if (cached) {
      applyEnrichmentToIndices(
        cloned,
        [i],
        cached.category,
        cached.merchant_name,
        cached.confidence,
        "AI_ENRICHMENT:GEMINI"
      );
      continue;
    }

    const existing = signatureGroups.get(sig);
    if (existing) {
      existing.push(i);
    } else {
      signatureGroups.set(sig, [i]);
    }
  }

  if (signatureGroups.size === 0) {
    return cloned;
  }

  const apiKey = (options?.apiKey ?? process.env.GEMINI_API_KEY ?? "").trim();
  if (!apiKey) {
    return cloned;
  }

  const batchSize = 25;
  const maxBatches = options?.maxBatches ?? 4;
  const concurrency = Math.max(1, Math.min(4, options?.concurrency ?? 3));
  const signatures = Array.from(signatureGroups.entries()).slice(0, batchSize * maxBatches);

  const slices: Array<Array<[string, number[]]>> = [];
  for (let offset = 0; offset < signatures.length; offset += batchSize) {
    slices.push(signatures.slice(offset, offset + batchSize));
  }

  for (let i = 0; i < slices.length; i += concurrency) {
    const wave = slices.slice(i, i + concurrency);
    await Promise.allSettled(
      wave.map(async (slice) => {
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

            const [sig, targetIndices] = slice[item.id];
            const cleanMerchant = item.merchant_name?.trim();
            const cappedConf = Number(Math.min(0.9, Math.max(0.76, conf)).toFixed(4));

            setCachedEnrichment(sig, {
              category: normalizedCat,
              merchant_name: cleanMerchant,
              confidence: cappedConf,
            });
            applyEnrichmentToIndices(
              cloned,
              targetIndices,
              normalizedCat,
              cleanMerchant,
              cappedConf,
              "AI_ENRICHMENT:GEMINI"
            );
          }
        } catch (err) {
          logger.warn("Non-blocking AI transaction enrichment skipped", "StatementEnricher", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      })
    );
  }

  return cloned;
}
