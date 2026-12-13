import { z } from "zod";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { apiError, apiSuccess } from "@/utils/apiResponse";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { formatTransactionDisplay } from "@/utils/transactionDisplay";
import { normalizeCategoryName } from "@/utils/categoryTaxonomy";
import { getSignedNetExpenseAmount, parseExpenseSemantics } from "@/utils/transactionSemantics";
import { isFamilyTransfer } from "@/utils/expenseFilter";
import { logger } from "@/utils/logger";

export interface MerchantSummaryItem {
  key: string;
  displayName: string;
  rawTitles: string[];
  count: number;
  totalSpent: number;
  lastDate: string;
  topCategory: string;
  categories: Array<{ category: string; amount: number; count: number }>;
}

const MergeMerchantsSchema = z.object({
  sourceMerchants: z.array(z.string().trim().min(1).max(160)).min(1).max(50),
  targetName: z.string().trim().min(1, "Target merchant name is required").max(120),
  targetCategory: z.string().trim().min(1).max(80).optional().nullable(),
  saveRule: z.boolean().optional().default(false),
  rulePattern: z.string().trim().max(100).optional().nullable(),
});

interface ExpenseRowLite {
  id: string;
  title: string;
  amount: number | string;
  category: string;
  expense_date: string;
  notes?: string | null;
  tags?: string[] | null;
}

function resolveCanonicalMerchantDisplay(row: ExpenseRowLite): string {
  const formatted = formatTransactionDisplay({
    title: row.title,
    notes: row.notes,
    category: row.category || "Expense",
    tags: row.tags || [],
    direction: "DEBIT",
  });
  return (formatted.displayTitle || row.title || "Unknown Merchant").trim();
}

export function aggregateMerchantsFromExpenses(rows: ExpenseRowLite[]): MerchantSummaryItem[] {
  const groups = new Map<
    string,
    {
      displayName: string;
      rawTitles: Set<string>;
      count: number;
      totalSpent: number;
      lastDate: string;
      categoryMap: Map<string, { amount: number; count: number }>;
    }
  >();

  for (const row of rows) {
    if (isFamilyTransfer(row)) continue;
    const sem = parseExpenseSemantics(row);
    if (sem.excludeFromCashflow) continue;

    const netAmt = Math.max(0, getSignedNetExpenseAmount(row));
    const displayName = resolveCanonicalMerchantDisplay(row);
    const key = displayName.toLowerCase().replace(/\s+/g, " ").trim();
    if (!key) continue;

    let entry = groups.get(key);
    if (!entry) {
      entry = {
        displayName,
        rawTitles: new Set<string>(),
        count: 0,
        totalSpent: 0,
        lastDate: row.expense_date || "",
        categoryMap: new Map(),
      };
      groups.set(key, entry);
    }

    if (row.title?.trim()) entry.rawTitles.add(row.title.trim());
    entry.count += 1;
    entry.totalSpent = Math.round((entry.totalSpent + netAmt) * 100) / 100;
    if (row.expense_date && (!entry.lastDate || row.expense_date > entry.lastDate)) {
      entry.lastDate = row.expense_date;
    }

    const cat = normalizeCategoryName(row.category || "Other & Contingency");
    const catStat = entry.categoryMap.get(cat) || { amount: 0, count: 0 };
    catStat.amount = Math.round((catStat.amount + netAmt) * 100) / 100;
    catStat.count += 1;
    entry.categoryMap.set(cat, catStat);
  }

  const list: MerchantSummaryItem[] = [];
  for (const [key, g] of groups.entries()) {
    const categories = Array.from(g.categoryMap.entries())
      .map(([category, st]) => ({ category, amount: st.amount, count: st.count }))
      .sort((a, b) => b.amount - a.amount || b.count - a.count);

    list.push({
      key,
      displayName: g.displayName,
      rawTitles: Array.from(g.rawTitles).slice(0, 8),
      count: g.count,
      totalSpent: g.totalSpent,
      lastDate: g.lastDate,
      topCategory: categories[0]?.category || "Other & Contingency",
      categories,
    });
  }

  return list.sort((a, b) => b.totalSpent - a.totalSpent || b.count - a.count);
}

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60 },
  handler: async ({ userId, req }) => {
    const { data, error } = await supabaseAdmin
      .from("expenses")
      .select("id, title, amount, category, expense_date, notes, tags")
      .eq("user_id", userId!)
      .order("expense_date", { ascending: false })
      .limit(2000);

    if (error) {
      logger.error("Failed to aggregate merchants", "MerchantsAPI", error, { userId });
      return apiError("Failed to fetch merchant directory.", "DATABASE_ERROR", 500, undefined, req);
    }

    const merchants = aggregateMerchantsFromExpenses((data || []) as ExpenseRowLite[]);
    return apiSuccess(
      {
        merchants,
        totalMerchants: merchants.length,
        totalTransactions: merchants.reduce((s, m) => s + m.count, 0),
      },
      undefined,
      200,
      req
    );
  },
});

export const POST = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true },
  schema: MergeMerchantsSchema,
  handler: async ({ userId, body, req }) => {
    const sourceKeySet = new Set(
      body.sourceMerchants.map((s) => s.toLowerCase().replace(/\s+/g, " ").trim()).filter(Boolean)
    );
    const normalizedTargetCat = body.targetCategory
      ? normalizeCategoryName(body.targetCategory)
      : null;

    const { data: rows, error: fetchErr } = await supabaseAdmin
      .from("expenses")
      .select("id, title, amount, category, expense_date, notes, tags")
      .eq("user_id", userId!)
      .limit(2500);

    if (fetchErr) {
      logger.error("Failed to load expenses for merchant merge", "MerchantsAPI", fetchErr, { userId });
      return apiError("Failed to load expenses for merge.", "DATABASE_ERROR", 500, undefined, req);
    }

    const matchingIds: string[] = [];
    for (const row of (rows || []) as ExpenseRowLite[]) {
      const rawKey = (row.title || "").toLowerCase().replace(/\s+/g, " ").trim();
      const displayKey = resolveCanonicalMerchantDisplay(row).toLowerCase().replace(/\s+/g, " ").trim();
      if (sourceKeySet.has(rawKey) || sourceKeySet.has(displayKey)) {
        matchingIds.push(row.id);
      }
    }

    let updatedCount = 0;
    if (matchingIds.length > 0) {
      const patchPayload: Record<string, unknown> = {
        title: body.targetName,
      };
      if (normalizedTargetCat) {
        patchPayload.category = normalizedTargetCat;
      }

      // Chunk IN filter to stay within PostgREST URL limits
      const CHUNK = 150;
      for (let i = 0; i < matchingIds.length; i += CHUNK) {
        const slice = matchingIds.slice(i, i + CHUNK);
        const { error: updErr } = await supabaseAdmin
          .from("expenses")
          .update(patchPayload)
          .eq("user_id", userId!)
          .in("id", slice);
        if (updErr) {
          logger.error("Failed updating merged expenses", "MerchantsAPI", updErr, { userId });
          return apiError("Failed to merge merchant expenses.", "DATABASE_ERROR", 500, undefined, req);
        }
        updatedCount += slice.length;
      }
    }

    let ruleSaved = false;
    if (body.saveRule && normalizedTargetCat) {
      const pattern = (body.rulePattern || body.sourceMerchants[0] || body.targetName).trim();
      if (pattern.length >= 2) {
        const { error: ruleErr } = await supabaseAdmin
          .from("user_classification_rules")
          .upsert(
            {
              user_id: userId!,
              match_field: "NARATION_CONTAINS",
              match_pattern: pattern.slice(0, 100),
              assigned_category: normalizedTargetCat,
              assigned_type: "EXPENSE",
              updated_at: new Date().toISOString(),
            },
            { onConflict: "user_id,match_field,match_pattern" }
          );
        ruleSaved = !ruleErr;
      }
    }

    await invalidateUserCaches(userId, [
      "EXPENSES",
      "BUDGETS",
      "LEDGER",
      "ANALYTICS",
    ]);

    return apiSuccess(
      {
        updatedCount,
        targetName: body.targetName,
        targetCategory: normalizedTargetCat,
        ruleSaved,
      },
      undefined,
      200,
      req
    );
  },
});
