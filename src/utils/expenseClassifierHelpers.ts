export interface ClassifiableExpenseLike {
  id: string;
  title: string;
  amount: number;
  category: string;
  expense_date: string;
  notes?: string | null;
}

export interface RuleSuggestion {
  matchField: "UPI_VPA" | "NARATION_CONTAINS";
  matchPattern: string;
  displayLabel: string;
}

export interface RecurringReviewCandidate {
  key: string;
  displayName: string;
  matchField: "UPI_VPA" | "NARATION_CONTAINS";
  matchPattern: string;
  count: number;
  monthsCount: number;
  typicalAmount: number;
  totalAmount: number;
  suggestedCategory: string;
  expenseIds: string[];
}

const NEEDS_REVIEW_CATEGORIES = new Set([
  "",
  "other expense",
  "other inflow",
  "person-to-person",
  "other & contingency",
  "payment gateway",
  "unknown",
  "uncategorized",
  "other",
]);

const EMAIL_DOMAINS = new Set([
  "gmail.com",
  "yahoo.com",
  "yahoo.co.in",
  "outlook.com",
  "hotmail.com",
  "icloud.com",
  "protonmail.com",
  "live.com",
]);

const GENERIC_TITLES = new Set([
  "bank debit",
  "other expense",
  "person-to-person",
  "upi transfer",
  "upi payment",
  "debit",
  "expense",
  "unknown",
  "payment",
  "transfer",
]);

export function isNeedsReviewExpense(expense: { category?: string | null }): boolean {
  const cat = String(expense.category || "").trim().toLowerCase();
  return NEEDS_REVIEW_CATEGORIES.has(cat);
}

export const isNeedsReviewTransaction = isNeedsReviewExpense;

export function extractUpiVpaFromText(text: string | null | undefined): string | null {
  if (!text) return null;
  const matches = text.match(/[a-zA-Z0-9._+-]{2,64}@[a-zA-Z0-9.-]{2,32}/g);
  if (!matches) return null;

  for (const raw of matches) {
    const lower = raw.toLowerCase();
    const domain = lower.split("@")[1] || "";
    if (!EMAIL_DOMAINS.has(domain)) {
      return lower;
    }
  }
  return null;
}

function cleanPayeeLabel(rawTitle: string): string {
  return rawTitle
    .replace(/^money sent to\s+/i, "")
    .replace(/^via\s+/i, "")
    .replace(/[\s,]+(?:cr|dr)\.?$/i, "")
    .replace(/\b\d{6,}\b/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

const RAW_NARRATION_BOILERPLATE = new Set([
  "WDL", "TFR", "DEP", "UPI", "DR", "CR", "NEFT", "IMPS", "RTGS", "ACH", "NACH",
  "ECS", "POS", "ATM", "CHQ", "CLG", "INT", "BY", "TO", "FROM", "TRANSFER",
  "SELF", "PAYMENT", "BANK", "STATEMENT", "IMPORT", "VIA", "INB", "P2P", "P2M",
  "P2A", "CASH", "CSH", "CDM",
]);

function extractNarrationSegmentFallback(notes: string): string | null {
  const strippedPrefix = notes.replace(/^(?:bank\s+)?statement\s+import:\s*/i, "").trim();
  if (!strippedPrefix) return null;
  const parts = strippedPrefix
    .split(/[\/|]+/)
    .map((p) => p.replace(/[\s,]+(?:cr|dr)\.?$/i, "").trim())
    .filter(Boolean);

  for (let i = parts.length - 1; i >= 0; i--) {
    const seg = parts[i];
    if (/^[A-Z]{4}0[A-Z0-9]{6}$/i.test(seg)) continue; // IFSC
    if (/^\d+$/.test(seg)) continue; // pure RRN/numeric ref
    if (seg.includes("@")) continue;
    const cleaned = seg.replace(/\s+/g, " ").trim();
    const upperTokens = cleaned.toUpperCase().split(/\s+/).filter(Boolean);
    const nonBoilerplate = upperTokens.filter((t) => !RAW_NARRATION_BOILERPLATE.has(t));
    if (cleaned.length >= 3 && cleaned.length <= 60 && nonBoilerplate.length > 0) {
      return cleaned;
    }
  }
  return null;
}

export function extractRuleSuggestionFromExpense(expense: {
  title?: string | null;
  notes?: string | null;
}): RuleSuggestion | null {
  const rawNotes = String(expense.notes || "");
  const combinedText = `${rawNotes} ${expense.title || ""}`;
  const vpa = extractUpiVpaFromText(combinedText);
  const cleanedTitle = cleanPayeeLabel(String(expense.title || ""));

  if (vpa) {
    const label =
      cleanedTitle && !GENERIC_TITLES.has(cleanedTitle.toLowerCase())
        ? cleanedTitle
        : vpa;
    return {
      matchField: "UPI_VPA",
      matchPattern: vpa,
      displayLabel: label,
    };
  }

  const hasValidCleanedTitle =
    cleanedTitle.length >= 3 &&
    cleanedTitle.length <= 80 &&
    !GENERIC_TITLES.has(cleanedTitle.toLowerCase());

  if (hasValidCleanedTitle) {
    const isStatementNotes = /^(?:bank\s+)?statement\s+import:/i.test(rawNotes.trim());
    if (!isStatementNotes || rawNotes.toLowerCase().includes(cleanedTitle.toLowerCase())) {
      return {
        matchField: "NARATION_CONTAINS",
        matchPattern: cleanedTitle,
        displayLabel: cleanedTitle,
      };
    }
  }

  const narrationSegment = rawNotes ? extractNarrationSegmentFallback(rawNotes) : null;
  if (narrationSegment) {
    return {
      matchField: "NARATION_CONTAINS",
      matchPattern: narrationSegment,
      displayLabel: hasValidCleanedTitle ? cleanedTitle : narrationSegment,
    };
  }

  if (hasValidCleanedTitle) {
    return {
      matchField: "NARATION_CONTAINS",
      matchPattern: cleanedTitle,
      displayLabel: cleanedTitle,
    };
  }

  return null;
}

export const extractRuleSuggestionFromTransaction = extractRuleSuggestionFromExpense;

function inferRecurringCategory(
  items: ClassifiableExpenseLike[],
  typicalAmount: number,
  amountsVaryWidely: boolean
): string {
  const textBlob = items
    .map((i) => `${i.title || ""} ${i.notes || ""}`.toLowerCase())
    .join(" ");

  if (/\b(rent|flat|house|pg|hostel|landlord|society|maint)\b/.test(textBlob)) {
    return "Housing & Rent";
  }
  if (/\b(netflix|spotify|hotstar|prime|youtube|icloud|google one|chatgpt|claude|cursor|github|subscription|ott)\b/.test(textBlob)) {
    return "Subscriptions & SaaS";
  }
  if (/\b(airtel|jio|vi|bsnl|broadband|fibernet|wifi|electricity|bescom|water|gas|dth|recharge|postpaid)\b/.test(textBlob)) {
    return "Utilities & Bills";
  }
  if (/\b(gym|cult|fitness|yoga|pilates|badminton)\b/.test(textBlob)) {
    return "Fitness & Sports";
  }
  if (/\b(maid|cook|driver|nanny|housekeep|clean|laundry|ironing)\b/.test(textBlob)) {
    return "Home & Maintenance";
  }
  if (/\b(tuition|school|college|coaching|classes|academy|music)\b/.test(textBlob)) {
    return "Education & Learning";
  }
  if (/\b(insurance|lic|policy|premium)\b/.test(textBlob)) {
    return "Insurance & Protection";
  }
  if (/\b(parking|car wash|bike wash|cab|auto|commute)\b/.test(textBlob)) {
    return "Transport & Fuel";
  }

  const days = items
    .map((i) => {
      const parts = (i.expense_date || "").split("-");
      return parts.length === 3 ? parseInt(parts[2], 10) : NaN;
    })
    .filter((d) => Number.isFinite(d) && d >= 1 && d <= 31);

  const avgDay = days.length > 0 ? days.reduce((s, d) => s + d, 0) / days.length : 15;

  if (!amountsVaryWidely && typicalAmount >= 3000 && avgDay <= 12) {
    return "Housing & Rent";
  }

  if (!amountsVaryWidely && typicalAmount >= 500 && typicalAmount < 3000 && avgDay <= 12) {
    return "Home & Maintenance";
  }

  if (amountsVaryWidely) {
    return "Groceries & Essentials";
  }

  return "Utilities & Bills";
}

/**
 * Detects recurring payees among expenses that still need categorization review
 * (e.g. monthly rent paid to a person's UPI, or frequent visits to an unnamed local shop).
 */
export function detectRecurringReviewCandidates(
  expenses: ClassifiableExpenseLike[]
): RecurringReviewCandidate[] {
  const reviewItems = expenses.filter(isNeedsReviewExpense);
  if (reviewItems.length < 2) return [];

  const groups = new Map<
    string,
    {
      matchField: "UPI_VPA" | "NARATION_CONTAINS";
      matchPattern: string;
      displayName: string;
      items: ClassifiableExpenseLike[];
    }
  >();

  for (const item of reviewItems) {
    const suggestion = extractRuleSuggestionFromExpense(item);
    if (!suggestion) continue;

    const groupKey = `${suggestion.matchField}:${suggestion.matchPattern.toLowerCase()}`;
    const existing = groups.get(groupKey);
    if (existing) {
      existing.items.push(item);
    } else {
      groups.set(groupKey, {
        matchField: suggestion.matchField,
        matchPattern: suggestion.matchPattern,
        displayName: suggestion.displayLabel,
        items: [item],
      });
    }
  }

  const candidates: RecurringReviewCandidate[] = [];

  for (const [key, group] of groups.entries()) {
    if (group.items.length < 2) continue;

    const months = new Set(
      group.items
        .map((i) => (i.expense_date || "").slice(0, 7))
        .filter((m) => /^\d{4}-\d{2}$/.test(m))
    );

    // Require recurrence across at least 2 distinct months (or >=3 visits to the same local shop)
    if (months.size < 2 && group.items.length < 3) continue;

    const amounts = group.items.map((i) => Number(i.amount) || 0).filter((a) => a > 0);
    if (amounts.length === 0) continue;

    const totalAmount = amounts.reduce((s, a) => s + a, 0);
    const sorted = [...amounts].sort((a, b) => a - b);
    const medianAmount = sorted[Math.floor(sorted.length / 2)];
    const minAmt = sorted[0];
    const maxAmt = sorted[sorted.length - 1];
    const amountsVaryWidely = medianAmount > 0 ? (maxAmt - minAmt) / medianAmount > 0.2 : false;

    candidates.push({
      key,
      displayName: group.displayName,
      matchField: group.matchField,
      matchPattern: group.matchPattern,
      count: group.items.length,
      monthsCount: months.size,
      typicalAmount: Math.round(medianAmount),
      totalAmount: Math.round(totalAmount),
      suggestedCategory: inferRecurringCategory(group.items, medianAmount, amountsVaryWidely),
      expenseIds: group.items.map((i) => i.id),
    });
  }

  return candidates.sort((a, b) => b.totalAmount - a.totalAmount).slice(0, 8);
}
