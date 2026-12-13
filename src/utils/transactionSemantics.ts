import { normalizeCategoryName } from "@/utils/categoryTaxonomy";

export interface ExpenseSplitItem {
  category: string;
  amount: number;
  note?: string;
}

export interface ExpenseSemanticInput {
  amount: number | string;
  category?: string | null;
  title?: string | null;
  notes?: string | null;
  tags?: string[] | null;
  splits?: ExpenseSplitItem[] | null;
  refund_amount?: number | string | null;
  refund_income_id?: string | null;
  excluded_from_cashflow?: boolean | null;
  transaction_type?: string | null;
  transfer_id?: string | null;
}

export interface ParsedExpenseSemantics {
  grossAmount: number;
  refundAmount: number;
  refundIncomeId: string | null;
  netAmount: number;
  excludeFromCashflow: boolean;
  splits: ExpenseSplitItem[];
  hasSplits: boolean;
  hasRefund: boolean;
}

export interface CategoryAllocation {
  category: string;
  amount: number;
}

export const EXCLUDE_CASHFLOW_TAG = "exclude_cashflow";
export const REFUND_AMOUNT_TAG_PREFIX = "refund:";
export const REFUND_INCOME_TAG_PREFIX = "refund_income:";
export const SPLIT_TAG_PREFIX = "split:";

function roundMoney2(val: unknown): number {
  const num = Number(val);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 100) / 100;
}

export function isSemanticSystemTag(tag: string): boolean {
  const clean = String(tag || "").trim();
  return (
    clean === EXCLUDE_CASHFLOW_TAG ||
    clean.startsWith(REFUND_AMOUNT_TAG_PREFIX) ||
    clean.startsWith(REFUND_INCOME_TAG_PREFIX) ||
    clean.startsWith(SPLIT_TAG_PREFIX)
  );
}

/**
 * Strips split/refund/exclusion metadata tags when presenting editable tags.
 */
export function stripSemanticTags(tags?: string[] | null): string[] {
  if (!Array.isArray(tags)) return [];
  return tags
    .map((t) => String(t || "").trim())
    .filter((t) => Boolean(t) && !isSemanticSystemTag(t));
}

function parseSplitsFromTag(rawTag: string): ExpenseSplitItem[] {
  const payload = rawTag.slice(SPLIT_TAG_PREFIX.length);
  if (!payload) return [];
  try {
    const decoded = decodeURIComponent(payload);
    const parsed = JSON.parse(decoded);
    if (!Array.isArray(parsed)) return [];
    const result: ExpenseSplitItem[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const obj = item as { c?: unknown; category?: unknown; a?: unknown; amount?: unknown; n?: unknown; note?: unknown };
      const rawCat = String(obj.category ?? obj.c ?? "").trim();
      const rawAmt = roundMoney2(obj.amount ?? obj.a);
      if (!rawCat || rawAmt <= 0) continue;
      const note = typeof (obj.note ?? obj.n) === "string" ? String(obj.note ?? obj.n).trim() : undefined;
      result.push({
        category: normalizeCategoryName(rawCat),
        amount: rawAmt,
        ...(note ? { note } : {}),
      });
    }
    return result;
  } catch {
    return [];
  }
}

export function normalizeSplitItems(splits?: ExpenseSplitItem[] | null): ExpenseSplitItem[] {
  if (!Array.isArray(splits)) return [];
  return splits
    .map((s) => ({
      category: normalizeCategoryName(String(s.category || "").trim()),
      amount: roundMoney2(s.amount),
      ...(s.note?.trim() ? { note: s.note.trim() } : {}),
    }))
    .filter((s) => Boolean(s.category) && s.amount > 0);
}

/**
 * Parses split allocations, refund offsets, and cashflow exclusions from either
 * dedicated DB columns or structured tags (backward-compatible zero-migration fallback).
 */
export function parseExpenseSemantics(item: ExpenseSemanticInput): ParsedExpenseSemantics {
  const rawGross = roundMoney2(item.amount);
  const grossAmount = rawGross;
  const tags = Array.isArray(item.tags) ? item.tags.map((t) => String(t || "").trim()) : [];

  let excludeFromCashflow = Boolean(item.excluded_from_cashflow);
  if (!excludeFromCashflow) {
    excludeFromCashflow = tags.includes(EXCLUDE_CASHFLOW_TAG);
  }

  let refundAmount = item.refund_amount !== undefined && item.refund_amount !== null
    ? Math.max(0, roundMoney2(item.refund_amount))
    : 0;
  if (refundAmount === 0) {
    const refundTag = tags.find((t) => t.startsWith(REFUND_AMOUNT_TAG_PREFIX));
    if (refundTag) {
      const parsedRefund = roundMoney2(refundTag.slice(REFUND_AMOUNT_TAG_PREFIX.length));
      if (parsedRefund > 0) refundAmount = parsedRefund;
    }
  }
  if (grossAmount > 0 && refundAmount > grossAmount) {
    refundAmount = grossAmount;
  }

  let refundIncomeId: string | null = item.refund_income_id ? String(item.refund_income_id) : null;
  if (!refundIncomeId) {
    const incTag = tags.find((t) => t.startsWith(REFUND_INCOME_TAG_PREFIX));
    if (incTag) {
      const id = incTag.slice(REFUND_INCOME_TAG_PREFIX.length).trim();
      if (id) refundIncomeId = id;
    }
  }

  let splits = normalizeSplitItems(item.splits);
  if (splits.length === 0) {
    const splitTag = tags.find((t) => t.startsWith(SPLIT_TAG_PREFIX));
    if (splitTag) {
      splits = parseSplitsFromTag(splitTag);
    }
  }

  const netAmount = excludeFromCashflow
    ? 0
    : grossAmount < 0
    ? grossAmount
    : Math.max(0, roundMoney2(grossAmount - refundAmount));

  return {
    grossAmount,
    refundAmount,
    refundIncomeId,
    netAmount,
    excludeFromCashflow,
    splits,
    hasSplits: splits.length > 0,
    hasRefund: refundAmount > 0,
  };
}

/**
 * Serializes semantic options back into clean `tags` array while preserving user tags
 * and other internal tags (e.g., `statement_import`, `family_member:*`).
 */
export function buildTagsWithSemantics(
  existingTags: string[] | null | undefined,
  options: {
    excludeFromCashflow?: boolean;
    refundAmount?: number | null;
    refundIncomeId?: string | null;
    splits?: ExpenseSplitItem[] | null;
  }
): string[] {
  const cleanBase = stripSemanticTags(existingTags);
  const next = [...cleanBase];

  if (options.excludeFromCashflow) {
    next.push(EXCLUDE_CASHFLOW_TAG);
  }

  const cleanRefund = roundMoney2(options.refundAmount);
  if (cleanRefund > 0) {
    next.push(`${REFUND_AMOUNT_TAG_PREFIX}${cleanRefund}`);
  }

  if (options.refundIncomeId && options.refundIncomeId.trim()) {
    next.push(`${REFUND_INCOME_TAG_PREFIX}${options.refundIncomeId.trim()}`);
  }

  const cleanSplits = normalizeSplitItems(options.splits);
  if (cleanSplits.length > 0) {
    const compact = cleanSplits.map((s) => ({
      c: s.category,
      a: s.amount,
      ...(s.note ? { n: s.note } : {}),
    }));
    next.push(`${SPLIT_TAG_PREFIX}${encodeURIComponent(JSON.stringify(compact))}`);
  }

  return Array.from(new Set(next));
}

const LEGACY_REFUND_TITLE_RE = /\b(refund|cashback|reversal)\b/;
const LEGACY_FEE_TITLE_RE = /\b(fee|charge|penalty)\b/;

/**
 * Signed net expense amount used consistently across Analytics, Dashboard, Budgets, and Expenses.
 * Returns 0 when excluded from cashflow.
 */
export function getSignedNetExpenseAmount(item: ExpenseSemanticInput): number {
  const sem = parseExpenseSemantics(item);
  if (sem.excludeFromCashflow) return 0;
  if (sem.grossAmount < 0) return sem.grossAmount;
  if (sem.hasRefund) return sem.netAmount;

  const text = `${item.category || ""} ${item.title || ""}`.toLowerCase();
  if (LEGACY_REFUND_TITLE_RE.test(text) && !LEGACY_FEE_TITLE_RE.test(text)) {
    return -sem.grossAmount;
  }
  return sem.grossAmount;
}

/**
 * Expands an expense into its effective category allocations (net of refund, split-aware).
 * Excluded items return an empty list so they never pollute budgets or category burn.
 */
export function expandExpenseCategoryAllocations(item: ExpenseSemanticInput): CategoryAllocation[] {
  const sem = parseExpenseSemantics(item);
  if (sem.excludeFromCashflow) return [];

  const signedNet = getSignedNetExpenseAmount(item);
  if (signedNet === 0) return [];

  if (!sem.hasSplits || signedNet < 0 || sem.grossAmount <= 0) {
    return [
      {
        category: normalizeCategoryName(item.category || "General") || "General",
        amount: signedNet,
      },
    ];
  }

  const splitSum = sem.splits.reduce((acc, s) => acc + s.amount, 0);
  if (splitSum <= 0) {
    return [
      {
        category: normalizeCategoryName(item.category || "General") || "General",
        amount: signedNet,
      },
    ];
  }

  const ratio = signedNet / splitSum;
  const allocations: CategoryAllocation[] = [];
  let allocatedSoFar = 0;

  sem.splits.forEach((split, idx) => {
    const isLast = idx === sem.splits.length - 1;
    const share = isLast
      ? Math.max(0, roundMoney2(signedNet - allocatedSoFar))
      : Math.max(0, roundMoney2(split.amount * ratio));
    allocatedSoFar = roundMoney2(allocatedSoFar + share);
    if (share > 0) {
      allocations.push({
        category: normalizeCategoryName(split.category),
        amount: share,
      });
    }
  });

  // Merge duplicate split categories (e.g., two split lines in the same category)
  const merged = new Map<string, number>();
  for (const alloc of allocations) {
    merged.set(alloc.category, roundMoney2((merged.get(alloc.category) || 0) + alloc.amount));
  }
  return Array.from(merged.entries()).map(([category, amount]) => ({ category, amount }));
}
