import { z } from "zod";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { apiError, apiNotFound, apiSuccess } from "@/utils/apiResponse";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { getMonthBounds, isValidUuid, parseIntParam, parseMonthParam } from "@/lib/backend/queryParams";
import { getLocalDateString } from "@/utils/monthUtils";
import { isBeforeLaunchCutoff } from "@/utils/launchCutoff";
import { postReversalJournalForSource, postTransferJournal } from "@/lib/backend/ledgerJournal";
import { logger } from "@/utils/logger";

const CreateTransferSchema = z
  .object({
    from_account_id: z.string().uuid("Invalid source account UUID"),
    to_account_id: z.string().uuid("Invalid destination account UUID"),
    amount: z.number().positive("Transfer amount must be greater than 0"),
    transfer_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "transfer_date must be YYYY-MM-DD").optional(),
    notes: z.string().max(500).optional().nullable(),
  })
  .refine((v) => v.from_account_id !== v.to_account_id, {
    message: "Source and destination accounts cannot be identical.",
  });

export const GET = createApiRoute({
  rateLimit: { limit: 120, windowSeconds: 60 },
  handler: async ({ userId, query, req }) => {
    const monthCheck = parseMonthParam(query.get("month"));
    if (!monthCheck.valid) {
      return apiError("Invalid month format. Expected YYYY-MM.", "VALIDATION_ERROR", 400, undefined, req);
    }
    const accountId = query.get("account_id")?.trim() || null;
    if (accountId && !isValidUuid(accountId)) {
      return apiError("Invalid account_id UUID.", "VALIDATION_ERROR", 400, undefined, req);
    }
    const limit = parseIntParam(query.get("limit"), 50, 1, 200);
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
    const reconciliation: null = null;

    let q = supabaseAdmin
      .from("transfers")
      .select("*")
      .eq("user_id", userId!)
      .order("transfer_date", { ascending: false })
      .order("id", { ascending: false })
      .limit(limit + 1);

    if (monthCheck.value) {
      const { start, nextMonthStart } = getMonthBounds(monthCheck.value);
      q = q.gte("transfer_date", start).lt("transfer_date", nextMonthStart);
    }
    if (cursorDate) {
      q = cursorId
        ? q.or(`transfer_date.lt.${cursorDate},and(transfer_date.eq.${cursorDate},id.lt.${cursorId})`)
        : q.lt("transfer_date", cursorDate);
    }
    if (accountId) {
      q = q.or(`from_account_id.eq.${accountId},to_account_id.eq.${accountId}`);
    }

    let earliestTrQ = supabaseAdmin
      .from("transfers")
      .select("transfer_date")
      .eq("user_id", userId!)
      .order("transfer_date", { ascending: true })
      .limit(1);
    if (accountId) {
      earliestTrQ = earliestTrQ.or(`from_account_id.eq.${accountId},to_account_id.eq.${accountId}`);
    }

    const [transfersRes, accountsRes, earliestTrRes] = await Promise.all([
      q,
      supabaseAdmin.from("accounts").select("id, name, type, last_four, classification").eq("user_id", userId!),
      cursorDate
        ? Promise.resolve({ data: null, error: null })
        : earliestTrQ.maybeSingle(),
    ]);

    if (transfersRes.error) {
      logger.error("Failed to list transfers", "TransfersAPI", { error: transfersRes.error.message });
      return apiError("Failed to fetch transfers.", "DATABASE_ERROR", 500, undefined, req);
    }

    const rawTransfers = transfersRes.data || [];
    const hasMore = rawTransfers.length > limit;
    const pagedTransfers = hasMore ? rawTransfers.slice(0, limit) : rawTransfers;
    const lastTr = pagedTransfers[pagedTransfers.length - 1] as { transfer_date?: string; id?: string } | undefined;
    const nextCursor =
      hasMore && lastTr?.transfer_date && lastTr?.id
        ? `${String(lastTr.transfer_date).slice(0, 10)}|${String(lastTr.id)}`
        : null;

    const rawEarliestTransfer = (earliestTrRes as { data?: { transfer_date?: string } | null })?.data?.transfer_date;
    const earliestMonth =
      rawEarliestTransfer && /^\d{4}-\d{2}/.test(String(rawEarliestTransfer))
        ? String(rawEarliestTransfer).slice(0, 7)
        : null;

    const accountMap = new Map((accountsRes.data || []).map((a) => [a.id, a]));
    const transfers = pagedTransfers.map((tr) => ({
      ...tr,
      from_account: accountMap.get(tr.from_account_id) || null,
      to_account: accountMap.get(tr.to_account_id) || null,
    }));

    const meta =
      nextCursor || !cursorDate
        ? {
            ...(nextCursor ? { nextCursor } : {}),
            ...(!cursorDate ? { earliestMonth } : {}),
          }
        : undefined;

    return apiSuccess(
      { transfers, count: transfers.length, ...(reconciliation ? { reconciliation } : {}) },
      meta,
      200,
      req
    );
  },
});

export const POST = createApiRoute({
  rateLimit: { limit: 60, windowSeconds: 60, failClosed: true },
  idempotent: true,
  schema: CreateTransferSchema,
  handler: async ({ userId, body, req }) => {
    const transferDate = body.transfer_date || getLocalDateString(new Date(), "Asia/Kolkata");
    if (isBeforeLaunchCutoff(transferDate)) {
      return apiError("Transfers prior to January 1, 2027 are not permitted (live launch cutoff).", "VALIDATION_ERROR", 400, undefined, req);
    }

    const { data: result, error: rpcErr } = await supabaseAdmin.rpc("fn_record_transfer_atomic", {
      p_user_id: userId!,
      p_from_account_id: body.from_account_id,
      p_to_account_id: body.to_account_id,
      p_amount: body.amount,
      p_transfer_date: transferDate,
      p_notes: body.notes || null,
    });

    if (rpcErr) {
      const msg = (rpcErr.message || "").toLowerCase();
      if (rpcErr.code === "P0002" || msg.includes("not found") || msg.includes("unauthorized")) {
        return apiNotFound("Source or destination account not found.", req);
      }
      if (msg.includes("insufficient") || msg.includes("same account")) {
        const safeValidationMsg = msg.includes("same account")
          ? "Source and destination accounts must be distinct."
          : "Insufficient account balance for this transfer.";
        return apiError(safeValidationMsg, "VALIDATION_ERROR", 422, undefined, req);
      }
      logger.error("Failed to record transfer RPC", "TransfersAPI", { error: rpcErr.message });
      return apiError("Failed to record transfer.", "DATABASE_ERROR", 500, undefined, req);
    }

    const transferId = (result as { transfer_id?: string; id?: string } | null)?.transfer_id ?? (result as { id?: string } | null)?.id;
    if (transferId) {
      await postTransferJournal({
        userId: userId!,
        transferId: String(transferId),
        fromAccountId: body.from_account_id,
        toAccountId: body.to_account_id,
        amount: body.amount,
        date: transferDate,
        notes: body.notes,
      }).catch(() => {});
    }

    await invalidateUserCaches(
      userId,
      ["ACCOUNTS", "TRANSFERS", "LEDGER", "PORTFOLIO", "ANALYTICS"],
      { monthPrefix: transferDate.slice(0, 7) }
    );

    return apiSuccess(result, undefined, 201, req);
  },
});

export const DELETE = createApiRoute({
  rateLimit: { limit: 60, windowSeconds: 60, failClosed: true },
  handler: async ({ userId, query, req }) => {
    const id = query.get("id");
    if (!id || !isValidUuid(id)) {
      return apiError("Missing or invalid transfer id UUID.", "VALIDATION_ERROR", 400, undefined, req);
    }

    const { data: result, error: rpcErr } = await supabaseAdmin.rpc("fn_delete_transfer_atomic", {
      p_transfer_id: id,
      p_user_id: userId!,
    });

    if (rpcErr) {
      const msg = (rpcErr.message || "").toLowerCase();
      if (rpcErr.code === "P0002" || msg.includes("not found") || msg.includes("unauthorized")) {
        return apiNotFound("Transfer not found or already deleted.", req);
      }
      logger.error("Failed to reverse transfer RPC", "TransfersAPI", { error: rpcErr.message });
      return apiError("Failed to delete transfer.", "DATABASE_ERROR", 500, undefined, req);
    }

    if (
      !result ||
      (typeof result === "object" && "success" in result && (result as { success?: boolean }).success === false)
    ) {
      return apiNotFound("Transfer not found or already deleted.", req);
    }

    const resultObj = (typeof result === "object" && result !== null ? result : {}) as Record<string, unknown>;
    const rawDate = resultObj.transfer_date ?? resultObj.date;
    const reversalDate =
      typeof rawDate === "string" && /^\d{4}-\d{2}-\d{2}/.test(rawDate)
        ? rawDate.slice(0, 10)
        : getLocalDateString(new Date(), "Asia/Kolkata");
    await postReversalJournalForSource({
      userId: userId!,
      sourceTable: "transfers",
      sourceId: id,
      reversalDate,
      reason: "transfer_deleted",
      idempotencySuffix: `del_${id}`,
    }).catch(() => {});
    const monthPrefix =
      typeof rawDate === "string" && /^\d{4}-\d{2}/.test(rawDate) ? rawDate.slice(0, 7) : undefined;

    await invalidateUserCaches(
      userId,
      ["ACCOUNTS", "TRANSFERS", "LEDGER", "PORTFOLIO", "ANALYTICS"],
      monthPrefix ? { monthPrefix } : undefined
    );
    return apiSuccess(result, undefined, 200, req);
  },
});
