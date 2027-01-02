import { supabaseAdmin } from "@/utils/supabase/admin";
import { apiSuccess, apiError, apiNotFound, safeServerErrorMessage } from "@/utils/apiResponse";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { fetchUserFamilyMembers } from "@/lib/backend/classificationContext";
import { syncFamilyMemberCurrentSpending, type FamilySpendingSyncResult } from "@/lib/backend/familySpending";
import { resolveFamilyExpenseAttribution } from "@/utils/familyMatcher";
import { isFamilyTransfer } from "@/utils/expenseFilter";
import { buildTagsWithSemantics, ExpenseSplitItem } from "@/utils/transactionSemantics";
import { fetchAllPagedRows, getMonthBounds, isValidUuid, parseIntParam, parseMonthParam } from "@/lib/backend/queryParams";
import { isBeforeLaunchCutoff } from "@/utils/launchCutoff";
import { logger } from "@/utils/logger";
import { getLocalDateString } from "@/utils/monthUtils";
import {
  postExpenseJournal,
  postIncomeJournal,
  postReversalJournalForSource,
} from "@/lib/backend/ledgerJournal";
import { z } from "zod";

function isExpensePotentiallyFamily(row: {
  category?: string | null;
  title?: string | null;
  notes?: string | null;
  tags?: string[] | null;
}): boolean {
  return isFamilyTransfer(row);
}

async function fetchExistingExpenseFamilyFlag(expenseId: string, userId: string): Promise<boolean> {
  try {
    const { data, error } = await supabaseAdmin
      .from("expenses")
      .select("category, title, notes, tags")
      .eq("id", expenseId)
      .eq("user_id", userId)
      .maybeSingle();
    if (error || !data) return false;
    return isExpensePotentiallyFamily(
      data as { category?: string | null; title?: string | null; notes?: string | null; tags?: string[] | null }
    );
  } catch {
    return false;
  }
}

async function validateRefundIncomeOwnership(
  refundIncomeId: string | null | undefined,
  userId: string
): Promise<boolean> {
  if (!refundIncomeId) return true;
  const { data, error } = await supabaseAdmin
    .from("income")
    .select("id")
    .eq("id", refundIncomeId)
    .eq("user_id", userId)
    .maybeSingle();
  return !error && Boolean(data);
}

const ExpenseSplitSchema = z.object({
  category: z.string().min(1).max(80),
  amount: z.number().positive(),
  note: z.string().max(120).optional(),
});

const TransactionSchema = z.object({
  type: z.enum(["expense", "income"]),
  title: z.string().min(1, "Title is required").max(150),
  amount: z.number().positive("Amount must be strictly greater than 0"),
  category: z.string().min(1, "Category is required"),
  account_id: z.string().uuid().optional().nullable(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be YYYY-MM-DD"),
  frequency: z.string().default("Monthly"), // for income
  notes: z.string().max(500).optional().nullable(),
  tags: z.array(z.string()).default([]),
  exclude_from_cashflow: z.boolean().optional(),
  refund_amount: z.number().min(0).optional().nullable(),
  refund_income_id: z.string().uuid().optional().nullable(),
  splits: z.array(ExpenseSplitSchema).max(20).optional().nullable(),
});

const TransactionUpdateSchema = TransactionSchema.extend({
  id: z.string().uuid("Invalid transaction UUID"),
});

export const GET = createApiRoute({
  rateLimit: { limit: 120, windowSeconds: 60 },
  handler: async ({ userId, query, req }) => {
    const type = query.get("type") || "all"; // 'all' | 'expense' | 'income'
    if (!["all", "expense", "income"].includes(type)) {
      return apiError("Invalid type parameter. Expected all, expense, or income.", "VALIDATION_ERROR", 400, undefined, req);
    }

    const monthCheck = parseMonthParam(query.get("month"));
    if (!monthCheck.valid) {
      return apiError("Invalid month format. Expected YYYY-MM.", "VALIDATION_ERROR", 400, undefined, req);
    }
    const month = monthCheck.value;

    const accountId = query.get("account_id")?.trim() || null;
    if (accountId && !isValidUuid(accountId)) {
      return apiError("Invalid account_id UUID.", "VALIDATION_ERROR", 400, undefined, req);
    }

    const category = query.get("category");
    const rawSearch = query.get("search");
    const cleanedSearch = rawSearch ? rawSearch.replace(/[,()%"']/g, " ").trim() : null;
    const search = cleanedSearch ? cleanedSearch.replace(/[\\%_]/g, "\\$&") : null;
    const limit = parseIntParam(query.get("limit"), 50, 1, 100);
    const includeFamily = query.get("include_family") === "true";
    const excludeFamily =
      query.get("exclude_family") === "true" || (type === "expense" && !includeFamily);
    const rawCursor = query.get("cursor")?.trim() || null;
    let cursorDate: string | null = null;
    let cursorId: string | null = null;
    if (rawCursor) {
      const [cDate, cId] = rawCursor.split("|");
      if (!cDate || !/^\d{4}-\d{2}-\d{2}$/.test(cDate)) {
        return apiError("Invalid cursor format. Expected YYYY-MM-DD|uuid.", "VALIDATION_ERROR", 400, undefined, req);
      }
      if (cId && !isValidUuid(cId)) {
        return apiError("Invalid cursor UUID.", "VALIDATION_ERROR", 400, undefined, req);
      }
      cursorDate = cDate;
      cursorId = cId || null;
    }

    const maxPage = type === "all" ? Math.max(1, Math.floor(1000 / limit)) : 10000;
    const page = cursorDate ? 1 : parseIntParam(query.get("page"), 1, 1, maxPage);
    const offset = cursorDate ? 0 : (page - 1) * limit;

    type SupabaseListResult = { data: Record<string, unknown>[] | null; count: number | null; error: { message: string } | null };
    type EarliestDateResult = { data: Record<string, unknown> | null; error: { message: string } | null };
    let expensesPromise: Promise<SupabaseListResult> = Promise.resolve({ data: [], count: 0, error: null });
    let incomePromise: Promise<SupabaseListResult> = Promise.resolve({ data: [], count: 0, error: null });
    let earliestExpensePromise: Promise<EarliestDateResult> = Promise.resolve({ data: null, error: null });
    let earliestIncomePromise: Promise<EarliestDateResult> = Promise.resolve({ data: null, error: null });

    if (type === "all" || type === "expense") {
      const buildExpQuery = (selectCols: string, countOpt?: { count: "exact" }) => {
        let q = supabaseAdmin
          .from("expenses")
          .select(selectCols, countOpt)
          .eq("user_id", userId!)
          .order("expense_date", { ascending: false })
          .order("id", { ascending: false });

        if (month) {
          const { start, nextMonthStart } = getMonthBounds(month);
          q = q.gte("expense_date", start).lt("expense_date", nextMonthStart);
        }
        if (cursorDate) {
          q = cursorId
            ? q.or(`expense_date.lt.${cursorDate},and(expense_date.eq.${cursorDate},id.lt.${cursorId})`)
            : q.lt("expense_date", cursorDate);
        }
        if (accountId) q = q.eq("account_id", accountId);
        if (category) q = q.eq("category", category);
        if (search) q = q.ilike("title", `%${search}%`);
        return q;
      };

      if (!excludeFamily) {
        const expQuery = buildExpQuery(
          "*, account:accounts(name, type, last_four, classification)",
          cursorDate ? undefined : { count: "exact" }
        );
        const queryStart = cursorDate || type === "all" ? 0 : offset;
        const queryEnd = cursorDate ? limit : offset + limit - 1;
        expensesPromise = expQuery.range(queryStart, queryEnd) as unknown as Promise<SupabaseListResult>;
      } else {
        expensesPromise = (async (): Promise<SupabaseListResult> => {
          const batchSize = Math.max(limit + 1, 100);
          const targetNeeded = cursorDate || type === "all" ? limit + 1 : offset + limit + 1;
          const filteredRows: Record<string, unknown>[] = [];
          let scanOffset = 0;
          let exhausted = false;
          const maxScanPages = 25;

          for (let scanPage = 0; scanPage < maxScanPages; scanPage++) {
            const batchQuery = buildExpQuery("*, account:accounts(name, type, last_four, classification)") as unknown as {
              range?: (from: number, to: number) => PromiseLike<SupabaseListResult>;
            } & PromiseLike<SupabaseListResult>;
            const res =
              typeof batchQuery.range === "function"
                ? await batchQuery.range(scanOffset, scanOffset + batchSize - 1)
                : await batchQuery;
            if (res.error) {
              return { data: null, count: null, error: res.error };
            }
            const batch = Array.isArray(res.data) ? res.data : [];
            for (const row of batch) {
              if (!isExpensePotentiallyFamily(row)) {
                filteredRows.push(row);
              }
            }
            scanOffset += batch.length;
            if (typeof batchQuery.range !== "function" || batch.length < batchSize) {
              exhausted = true;
              break;
            }
            if (filteredRows.length >= targetNeeded) {
              break;
            }
          }

          let nonFamilyTotal: number | null = null;
          if (!cursorDate) {
            if (exhausted) {
              nonFamilyTotal = filteredRows.length;
            } else {
              const allLightRes = await fetchAllPagedRows<Record<string, unknown>>(() =>
                buildExpQuery("id, category, title, notes, tags")
              );
              if (allLightRes.error) {
                return { data: null, count: null, error: allLightRes.error };
              }
              nonFamilyTotal = (allLightRes.data || []).filter((r) => !isExpensePotentiallyFamily(r)).length;
            }
          }

          const sliceStart = cursorDate || type === "all" ? 0 : offset;
          const sliceEnd = cursorDate
            ? limit + 1
            : type === "all"
            ? offset + limit
            : sliceStart + limit;
          return {
            data: filteredRows.slice(sliceStart, sliceEnd),
            count: nonFamilyTotal,
            error: null,
          };
        })();
      }

      if (!cursorDate) {
        let earliestExpQ = supabaseAdmin
          .from("expenses")
          .select("expense_date, category, title, notes, tags")
          .eq("user_id", userId!)
          .order("expense_date", { ascending: true })
          .limit(1);
        if (accountId) earliestExpQ = earliestExpQ.eq("account_id", accountId);
        if (!excludeFamily) {
          earliestExpensePromise = earliestExpQ.maybeSingle() as unknown as Promise<EarliestDateResult>;
        } else {
          earliestExpensePromise = (async (): Promise<EarliestDateResult> => {
            const firstRes = (await earliestExpQ.maybeSingle()) as unknown as EarliestDateResult;
            if (firstRes.error || !firstRes.data || !isExpensePotentiallyFamily(firstRes.data)) {
              return firstRes;
            }
            const pagedEarliest = await fetchAllPagedRows<Record<string, unknown>>(() => {
              let q = supabaseAdmin
                .from("expenses")
                .select("id, expense_date, category, title, notes, tags")
                .eq("user_id", userId!)
                .order("expense_date", { ascending: true })
                .order("id", { ascending: true });
              if (accountId) q = q.eq("account_id", accountId);
              return q;
            });
            if (pagedEarliest.error) {
              return { data: null, error: pagedEarliest.error };
            }
            const firstNonFamily = (pagedEarliest.data || []).find((r) => !isExpensePotentiallyFamily(r)) || null;
            return { data: firstNonFamily, error: null };
          })();
        }
      }
    }

    if (type === "all" || type === "income") {
      let incQuery = supabaseAdmin
        .from("income")
        .select("*, account:accounts(name, type, last_four, classification)", cursorDate ? undefined : { count: "exact" })
        .eq("user_id", userId!)
        .order("received_date", { ascending: false })
        .order("id", { ascending: false });

      if (month) {
        const { start, nextMonthStart } = getMonthBounds(month);
        incQuery = incQuery.gte("received_date", start).lt("received_date", nextMonthStart);
      }
      if (cursorDate) {
        incQuery = cursorId
          ? incQuery.or(`received_date.lt.${cursorDate},and(received_date.eq.${cursorDate},id.lt.${cursorId})`)
          : incQuery.lt("received_date", cursorDate);
      }
      if (accountId) incQuery = incQuery.eq("account_id", accountId);
      if (category) incQuery = incQuery.eq("category", category);
      if (search) incQuery = incQuery.ilike("title", `%${search}%`);

      const queryStart = cursorDate || type === "all" ? 0 : offset;
      const queryEnd = cursorDate ? limit : offset + limit - 1;
      incomePromise = incQuery.range(queryStart, queryEnd) as unknown as Promise<SupabaseListResult>;

      if (!cursorDate) {
        let earliestIncQ = supabaseAdmin
          .from("income")
          .select("received_date")
          .eq("user_id", userId!)
          .order("received_date", { ascending: true })
          .limit(1);
        if (accountId) earliestIncQ = earliestIncQ.eq("account_id", accountId);
        earliestIncomePromise = earliestIncQ.maybeSingle() as unknown as Promise<EarliestDateResult>;
      }
    }

    const [expRes, incRes, earliestExpRes, earliestIncRes] = await Promise.all([
      expensesPromise,
      incomePromise,
      earliestExpensePromise,
      earliestIncomePromise,
    ]);

    if (expRes.error) {
      logger.error("Failed to fetch expenses", "TransactionsAPI", { error: expRes.error.message });
      return apiError("Failed to fetch expenses.", "INTERNAL_SERVER_ERROR", 500, undefined, req);
    }
    if (incRes.error) {
      logger.error("Failed to fetch income", "TransactionsAPI", { error: incRes.error.message });
      return apiError("Failed to fetch income.", "INTERNAL_SERVER_ERROR", 500, undefined, req);
    }

    const unifiedList = [
      ...(expRes.data || []).map((e) => ({
        ...e,
        entryType: "expense" as const,
        date: e.expense_date,
      })),
      ...(incRes.data || []).map((i) => ({
        ...i,
        entryType: "income" as const,
        date: i.received_date,
      })),
    ];

    unifiedList.sort((a, b) => {
      const diff = new Date(String(b.date)).getTime() - new Date(String(a.date)).getTime();
      if (diff !== 0) return diff;
      return String((b as { id?: unknown }).id || "").localeCompare(String((a as { id?: unknown }).id || ""));
    });

    const paginatedItems = cursorDate
      ? unifiedList.slice(0, limit)
      : type === "all"
      ? unifiedList.slice(offset, offset + limit)
      : unifiedList;

    const lastItem = paginatedItems[paginatedItems.length - 1] as { date?: unknown; id?: unknown } | undefined;
    const hasMore = cursorDate
      ? unifiedList.length > limit
      : (expRes.count || 0) + (incRes.count || 0) > offset + paginatedItems.length;
    const nextCursor =
      hasMore && lastItem?.date && lastItem?.id ? `${String(lastItem.date).slice(0, 10)}|${String(lastItem.id)}` : null;

    const earliestMonths = [
      earliestExpRes.data?.expense_date ? String(earliestExpRes.data.expense_date).slice(0, 7) : null,
      earliestIncRes.data?.received_date ? String(earliestIncRes.data.received_date).slice(0, 7) : null,
    ].filter((m): m is string => Boolean(m && /^\d{4}-\d{2}$/.test(m)));
    earliestMonths.sort();
    const earliestMonth = earliestMonths[0] ?? null;

    return apiSuccess(
      paginatedItems,
      {
        page,
        limit,
        ...(cursorDate ? {} : { total: (expRes.count || 0) + (incRes.count || 0), earliestMonth }),
        ...(nextCursor ? { nextCursor } : {}),
      },
      200,
      req
    );
  },
});

export const POST = createApiRoute({
  rateLimit: { limit: 60, windowSeconds: 60, failClosed: true },
  idempotent: true,
  schema: TransactionSchema,
  handler: async ({ userId, body, req }) => {
    const data = body;
    if (isBeforeLaunchCutoff(data.date)) {
      return apiError("Transactions prior to January 1, 2027 are not permitted (live launch cutoff).", "VALIDATION_ERROR", 400, undefined, req);
    }
    let rpcResponse: unknown;

    let matchedFamilyMember = false;
    if (data.type === "expense") {
      if (data.refund_income_id) {
        const ownsRefundIncome = await validateRefundIncomeOwnership(data.refund_income_id, userId!);
        if (!ownsRefundIncome) {
          return apiError("Referenced refund_income_id does not belong to your workspace.", "VALIDATION_ERROR", 422, undefined, req);
        }
      }
      const familyMembers = await fetchUserFamilyMembers(userId!).catch(() => []);
      const semanticTags =
        data.exclude_from_cashflow !== undefined ||
        data.refund_amount !== undefined ||
        data.refund_income_id !== undefined ||
        data.splits !== undefined
          ? buildTagsWithSemantics(data.tags || [], {
              excludeFromCashflow: Boolean(data.exclude_from_cashflow),
              refundAmount: data.refund_amount ?? 0,
              refundIncomeId: data.refund_income_id ?? null,
              splits: (data.splits as ExpenseSplitItem[] | undefined) ?? null,
            })
          : data.tags || [];

      const familyAttr = resolveFamilyExpenseAttribution({
        members: familyMembers,
        title: data.title,
        category: data.category,
        notes: data.notes,
        tags: semanticTags,
      });
      matchedFamilyMember = Boolean(familyAttr.matchedMember);

      const { data: result, error: rpcErr } = await supabaseAdmin.rpc("fn_record_expense_atomic", {
        p_user_id: userId!,
        p_title: familyAttr.title,
        p_amount: data.amount,
        p_category: familyAttr.category,
        p_account_id: data.account_id || null,
        p_expense_date: data.date,
        p_notes: data.notes || null,
        p_tags: familyAttr.tags,
      });
      if (rpcErr) {
        logger.error("Failed to record expense RPC", "TransactionsAPI", { error: rpcErr.message });
        return apiError("Failed to record expense.", "INTERNAL_SERVER_ERROR", 500, undefined, req);
      }
      const createdExpenseId = (result as { expense_id?: string } | null)?.expense_id;
      const hasSemanticColumns =
        data.exclude_from_cashflow !== undefined ||
        data.refund_amount !== undefined ||
        data.refund_income_id !== undefined ||
        data.splits !== undefined;
      if (createdExpenseId && hasSemanticColumns) {
        const { error: semanticErr } = await supabaseAdmin
          .from("expenses")
          .update({
            excluded_from_cashflow: Boolean(data.exclude_from_cashflow),
            refund_amount: data.refund_amount ?? 0,
            refund_income_id: data.refund_income_id ?? null,
            splits: data.splits ?? null,
          })
          .eq("id", createdExpenseId)
          .eq("user_id", userId!);
        if (semanticErr) {
          try {
            await supabaseAdmin.rpc("fn_delete_expense_atomic", {
              p_expense_id: createdExpenseId,
              p_user_id: userId!,
            });
          } catch {}
          logger.error("Failed persisting expense semantic attributes", "TransactionsAPI", semanticErr, {
            userId,
            expenseId: createdExpenseId,
          });
          return apiError("Failed to persist expense metadata.", "DATABASE_ERROR", 500, undefined, req);
        }
      }
      if (createdExpenseId) {
        await postExpenseJournal({
          userId: userId!,
          expenseId: createdExpenseId,
          accountId: data.account_id || null,
          amount: data.amount,
          date: data.date,
          title: data.title,
          category: data.category,
        }).catch(() => {});
      }
      rpcResponse = result;
    } else {
      const { data: result, error: rpcErr } = await supabaseAdmin.rpc("fn_record_income_atomic", {
        p_user_id: userId!,
        p_title: data.title,
        p_amount: data.amount,
        p_category: data.category,
        p_frequency: data.frequency || "Monthly",
        p_account_id: data.account_id || null,
        p_received_date: data.date,
        p_notes: data.notes || null,
        p_tags: data.tags || [],
      });
      if (rpcErr) {
        logger.error("Failed to record income RPC", "TransactionsAPI", { error: rpcErr.message });
        return apiError("Failed to record income.", "INTERNAL_SERVER_ERROR", 500, undefined, req);
      }
      const createdIncomeId = (result as { income_id?: string } | null)?.income_id;
      if (createdIncomeId) {
        await postIncomeJournal({
          userId: userId!,
          incomeId: createdIncomeId,
          accountId: data.account_id || null,
          amount: data.amount,
          date: data.date,
          title: data.title,
          category: data.category,
        }).catch(() => {});
      }
      rpcResponse = result;
    }

    const monthPrefix = data.date.slice(0, 7);
    const shouldSyncFamily =
      data.type === "expense" &&
      (matchedFamilyMember ||
        isExpensePotentiallyFamily({
          title: data.title,
          category: data.category,
          notes: data.notes,
          tags: data.tags,
        }));

    let spendingSync: { status: "synced"; month: string } | { status: "failed"; error: string } | undefined;
    if (shouldSyncFamily) {
      const syncResult: FamilySpendingSyncResult = await syncFamilyMemberCurrentSpending(userId!);
      if (!syncResult.ok) {
        logger.warn("Family spending sync failed after transaction creation", "TransactionsAPI", {
          userId,
          error: syncResult.error.message,
        });
        spendingSync = {
          status: "failed",
          error: safeServerErrorMessage(syncResult.error, "Family spending sync failed."),
        };
      } else {
        spendingSync = { status: "synced", month: syncResult.month };
      }
    }

    await invalidateUserCaches(
      userId,
      [
        "EXPENSES",
        "INCOME",
        "ACCOUNTS",
        "PORTFOLIO",
        "LEDGER",
        "BUDGETS",
        "ANALYTICS",
        ...(shouldSyncFamily ? ["FAMILY_MEMBERS" as const] : []),
      ],
      { monthPrefix }
    );

    const payload =
      spendingSync && rpcResponse && typeof rpcResponse === "object"
        ? { ...(rpcResponse as Record<string, unknown>), spending_sync: spendingSync }
        : rpcResponse;

    return apiSuccess(payload, undefined, 201, req);
  },
});

export const DELETE = createApiRoute({
  rateLimit: { limit: 60, windowSeconds: 60, failClosed: true },
  handler: async ({ userId, query, req }) => {
    const id = query.get("id");
    const type = query.get("type"); // 'expense' | 'income'

    if (!id || !isValidUuid(id) || !type || !["expense", "income"].includes(type)) {
      return apiError("Missing or invalid id / type parameters", "BAD_REQUEST", 400, undefined, req);
    }

    let result: unknown;
    let deletedWasFamily = false;
    if (type === "expense") {
      deletedWasFamily = await fetchExistingExpenseFamilyFlag(id, userId!);
      const { data: rpcResult, error: rpcErr } = await supabaseAdmin.rpc("fn_delete_expense_atomic", {
        p_expense_id: id,
        p_user_id: userId!,
      });
      if (rpcErr) {
        const errMsgLower = (rpcErr.message || "").toLowerCase();
        if (rpcErr.code === "P0002" || errMsgLower.includes("not found or unauthorized")) {
          return apiNotFound("Transaction not found or already deleted.", req);
        }
        logger.error("Failed to delete expense RPC", "TransactionsAPI", { error: rpcErr.message });
        return apiError("Failed to delete expense.", "INTERNAL_SERVER_ERROR", 500, undefined, req);
      }
      result = rpcResult;
    } else {
      const { data: rpcResult, error: rpcErr } = await supabaseAdmin.rpc("fn_delete_income_atomic", {
        p_income_id: id,
        p_user_id: userId!,
      });
      if (rpcErr) {
        const errMsgLower = (rpcErr.message || "").toLowerCase();
        if (rpcErr.code === "P0002" || errMsgLower.includes("not found or unauthorized")) {
          return apiNotFound("Transaction not found or already deleted.", req);
        }
        logger.error("Failed to delete income RPC", "TransactionsAPI", { error: rpcErr.message });
        return apiError("Failed to delete income.", "INTERNAL_SERVER_ERROR", 500, undefined, req);
      }
      result = rpcResult;
    }

    if (
      !result ||
      (typeof result === "object" && "success" in result && (result as { success?: boolean }).success === false)
    ) {
      return apiNotFound("Transaction not found or already deleted.", req);
    }

    const resultObj = (typeof result === "object" && result !== null ? result : {}) as Record<string, unknown>;
    const rawDate = resultObj.expense_date ?? resultObj.received_date ?? resultObj.date;
    const reversalDate =
      typeof rawDate === "string" && /^\d{4}-\d{2}-\d{2}/.test(rawDate)
        ? rawDate.slice(0, 10)
        : getLocalDateString(new Date(), "Asia/Kolkata");
    await postReversalJournalForSource({
      userId: userId!,
      sourceTable: type === "expense" ? "expenses" : "income",
      sourceId: id,
      reversalDate,
      reason: "transaction_deleted",
      idempotencySuffix: `del_${id}`,
    }).catch(() => {});
    const monthPrefix =
      typeof rawDate === "string" && /^\d{4}-\d{2}/.test(rawDate) ? rawDate.slice(0, 7) : undefined;

    let spendingSync: { status: "synced"; month: string } | { status: "failed"; error: string } | undefined;
    if (type === "expense" && deletedWasFamily) {
      const syncResult = await syncFamilyMemberCurrentSpending(userId!);
      if (!syncResult.ok) {
        logger.warn("Family spending sync failed after transaction deletion", "TransactionsAPI", {
          userId,
          error: syncResult.error.message,
        });
        spendingSync = {
          status: "failed",
          error: safeServerErrorMessage(syncResult.error, "Family spending sync failed."),
        };
      } else {
        spendingSync = { status: "synced", month: syncResult.month };
      }
    }

    await invalidateUserCaches(
      userId,
      [
        "EXPENSES",
        "INCOME",
        "ACCOUNTS",
        "PORTFOLIO",
        "LEDGER",
        "BUDGETS",
        "ANALYTICS",
        ...(deletedWasFamily ? ["FAMILY_MEMBERS" as const] : []),
      ],
      monthPrefix ? { monthPrefix } : undefined
    );

    const deletePayload =
      spendingSync && typeof result === "object" && result !== null
        ? { ...resultObj, spending_sync: spendingSync }
        : result;

    return apiSuccess(deletePayload, undefined, 200, req);
  },
});

export const PATCH = createApiRoute({
  rateLimit: { limit: 60, windowSeconds: 60, failClosed: true },
  idempotent: true,
  schema: TransactionUpdateSchema,
  handler: async ({ userId, body, req }) => {
    if (isBeforeLaunchCutoff(body.date)) {
      return apiError("Transactions prior to January 1, 2027 are not permitted (live launch cutoff).", "VALIDATION_ERROR", 400, undefined, req);
    }
    let result: unknown;
    let rpcErr: { code?: string; message?: string } | null = null;
    let shouldSyncFamilyAfterPatch = false;

    if (body.type === "expense") {
      if (body.refund_income_id) {
        const ownsRefundIncome = await validateRefundIncomeOwnership(body.refund_income_id, userId!);
        if (!ownsRefundIncome) {
          return apiError("Referenced refund_income_id does not belong to your workspace.", "VALIDATION_ERROR", 422, undefined, req);
        }
      }
      const semanticTags =
        body.exclude_from_cashflow !== undefined ||
        body.refund_amount !== undefined ||
        body.refund_income_id !== undefined ||
        body.splits !== undefined
          ? buildTagsWithSemantics(body.tags || [], {
              excludeFromCashflow: Boolean(body.exclude_from_cashflow),
              refundAmount: body.refund_amount ?? 0,
              refundIncomeId: body.refund_income_id ?? null,
              splits: (body.splits as ExpenseSplitItem[] | undefined) ?? null,
            })
          : body.tags || [];

      const newIsFamily = isExpensePotentiallyFamily({
        category: body.category,
        title: body.title,
        notes: body.notes,
        tags: semanticTags,
      });
      const prevWasFamily = newIsFamily ? true : await fetchExistingExpenseFamilyFlag(body.id, userId!);
      shouldSyncFamilyAfterPatch = newIsFamily || prevWasFamily;

      const res = await supabaseAdmin.rpc("fn_update_expense_atomic", {
        p_expense_id: body.id,
        p_user_id: userId!,
        p_title: body.title,
        p_amount: body.amount,
        p_category: body.category,
        p_account_id: body.account_id || null,
        p_expense_date: body.date,
        p_notes: body.notes || null,
        p_tags: semanticTags,
      });
      result = res.data;
      rpcErr = res.error;
      const hasSemanticColumns =
        body.exclude_from_cashflow !== undefined ||
        body.refund_amount !== undefined ||
        body.refund_income_id !== undefined ||
        body.splits !== undefined;
      if (!rpcErr && hasSemanticColumns) {
        const semanticPatch: Record<string, unknown> = {};
        if (body.exclude_from_cashflow !== undefined) {
          semanticPatch.excluded_from_cashflow = Boolean(body.exclude_from_cashflow);
        }
        if (body.refund_amount !== undefined) {
          semanticPatch.refund_amount = body.refund_amount ?? 0;
        }
        if (body.refund_income_id !== undefined) {
          semanticPatch.refund_income_id = body.refund_income_id ?? null;
        }
        if (body.splits !== undefined) {
          semanticPatch.splits = body.splits ?? null;
        }
        const { error: semanticErr } = await supabaseAdmin
          .from("expenses")
          .update(semanticPatch)
          .eq("id", body.id)
          .eq("user_id", userId!);
        if (semanticErr) {
          logger.error("Failed updating expense semantic attributes", "TransactionsAPI", semanticErr, {
            userId,
            expenseId: body.id,
          });
          return apiError("Failed to update expense metadata.", "DATABASE_ERROR", 500, undefined, req);
        }
      }
    } else {
      const res = await supabaseAdmin.rpc("fn_update_income_atomic", {
        p_income_id: body.id,
        p_user_id: userId!,
        p_title: body.title,
        p_amount: body.amount,
        p_category: body.category,
        p_frequency: body.frequency || "Monthly",
        p_account_id: body.account_id || null,
        p_received_date: body.date,
        p_notes: body.notes || null,
        p_tags: body.tags || [],
      });
      result = res.data;
      rpcErr = res.error;
    }

    if (rpcErr) {
      const errMsgLower = (rpcErr.message || "").toLowerCase();
      if (rpcErr.code === "P0002" || errMsgLower.includes("not found or unauthorized")) {
        return apiNotFound("Transaction not found or unauthorized.", req);
      }
      logger.error("Failed to update transaction RPC", "TransactionsAPI", { error: rpcErr.message });
      return apiError("Failed to update transaction.", "INTERNAL_SERVER_ERROR", 500, undefined, req);
    }

    if (
      !result ||
      (typeof result === "object" && "success" in result && (result as { success?: boolean }).success === false)
    ) {
      return apiNotFound("Transaction not found or unauthorized.", req);
    }

    const patchNonce = req.headers.get("idempotency-key")?.trim() || crypto.randomUUID();
    await postReversalJournalForSource({
      userId: userId!,
      sourceTable: body.type === "expense" ? "expenses" : "income",
      sourceId: body.id,
      reversalDate: body.date,
      reason: "transaction_adjusted",
      idempotencySuffix: `adj_rev_${patchNonce}`,
    }).catch(() => {});
    if (body.type === "expense") {
      await postExpenseJournal({
        userId: userId!,
        expenseId: body.id,
        accountId: body.account_id || null,
        amount: body.amount,
        date: body.date,
        title: body.title,
        category: body.category,
        entryType: "ADJUSTMENT",
        idempotencySuffix: `adj_${patchNonce}`,
      }).catch(() => {});
    } else {
      await postIncomeJournal({
        userId: userId!,
        incomeId: body.id,
        accountId: body.account_id || null,
        amount: body.amount,
        date: body.date,
        title: body.title,
        category: body.category,
        entryType: "ADJUSTMENT",
        idempotencySuffix: `adj_${patchNonce}`,
      }).catch(() => {});
    }

    const monthPrefix = body.date.slice(0, 7);
    let spendingSync: { status: "synced"; month: string } | { status: "failed"; error: string } | undefined;
    if (shouldSyncFamilyAfterPatch) {
      const syncResult = await syncFamilyMemberCurrentSpending(userId!);
      if (!syncResult.ok) {
        logger.warn("Family spending sync failed after transaction update", "TransactionsAPI", {
          userId,
          error: syncResult.error.message,
        });
        spendingSync = {
          status: "failed",
          error: safeServerErrorMessage(syncResult.error, "Family spending sync failed."),
        };
      } else {
        spendingSync = { status: "synced", month: syncResult.month };
      }
    }

    await invalidateUserCaches(
      userId,
      [
        "EXPENSES",
        "INCOME",
        "ACCOUNTS",
        "PORTFOLIO",
        "LEDGER",
        "BUDGETS",
        "ANALYTICS",
        ...(shouldSyncFamilyAfterPatch ? ["FAMILY_MEMBERS" as const] : []),
      ],
      { monthPrefix }
    );

    const patchPayload =
      spendingSync && typeof result === "object" && result !== null
        ? { ...(result as Record<string, unknown>), spending_sync: spendingSync }
        : result;

    return apiSuccess(patchPayload, undefined, 200, req);
  },
});
