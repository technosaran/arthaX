import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { apiError, apiNotFound, apiSuccess, safeServerErrorMessage } from "@/utils/apiResponse";
import { isProductionOrPreviewEnv } from "@/utils/crypto";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { getProtectedAccountReason } from "@/utils/accountGuards";
import { roundMoney, subMoney } from "@/utils/money";
import { logger } from "@/utils/logger";
import { isMissingRpcError } from "@/utils/supabaseErrors";
import {
  deleteAccountCreditMetaFallback,
  getUserAccountCreditMetaMap,
  isMissingColumnError,
  mergeAccountRowWithCreditMeta,
  setAccountCreditMetaFallback,
} from "@/lib/backend/accountCreditMeta";

const AccountIdParamSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, "Invalid account ID");

const AccountPatchSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    type: z.string().trim().min(1).max(60).optional(),
    classification: z.enum(["asset", "liability"]).optional(),
    balance: z.number().finite().optional(),
    last_four: z
      .string()
      .trim()
      .regex(/^\d{1,4}$/, "last_four must be 1 to 4 digits")
      .optional()
      .nullable(),
    credit_limit: z.number().finite().min(0).max(1_000_000_000).optional().nullable(),
    billing_cycle_day: z.number().int().min(1).max(31).optional().nullable(),
    payment_due_day: z.number().int().min(1).max(31).optional().nullable(),
    reward_points: z.number().int().min(0).max(100_000_000).optional().nullable(),
    apr_pct: z.number().finite().min(0).max(100).optional().nullable(),
    min_due_pct: z.number().finite().min(0).max(100).optional().nullable(),
    min_due_floor: z.number().finite().min(0).max(1_000_000).optional().nullable(),
    annual_fee: z.number().finite().min(0).max(1_000_000).optional().nullable(),
    late_fee: z.number().finite().min(0).max(1_000_000).optional().nullable(),
    fee_waiver_spend: z.number().finite().min(0).max(100_000_000).optional().nullable(),
    reward_point_value_inr: z.number().finite().min(0).max(1000).optional().nullable(),
    utilization_alert_pct: z.number().finite().min(1).max(100).optional().nullable(),
    nominee_name: z.string().trim().max(120).optional().nullable(),
    nominee_relation: z.string().trim().max(60).optional().nullable(),
    balance_adjustment: z
      .object({
        operation: z.enum(["credit", "debit", "set"]),
        amount: z.number().finite().min(0).max(1_000_000_000),
      })
      .optional(),
  })
  .refine((v) => Object.values(v).some((val) => val !== undefined), {
    message: "At least one account field must be provided.",
  });

interface AccountInspection {
  account: {
    id: string;
    name: string;
    type: string;
    balance: number;
    last_four: string | null;
  };
  linkedTransfersCount: number;
  linkedStatementsCount: number;
}

async function inspectAccountAndLinks(
  userId: string,
  rawId: string | undefined,
  req: NextRequest,
  requestId: string
): Promise<{ data?: AccountInspection; errorResponse?: NextResponse }> {
  const idCheck = AccountIdParamSchema.safeParse(rawId);
  if (!idCheck.success) {
    return {
      errorResponse: apiError("Invalid account ID.", "VALIDATION_ERROR", 422, idCheck.error.format(), req),
    };
  }

  const accountId = idCheck.data;

  const { data: account, error: fetchErr } = await supabaseAdmin
    .from("accounts")
    .select("id, name, type, balance, last_four")
    .eq("id", accountId)
    .eq("user_id", userId)
    .maybeSingle();

  if (fetchErr) {
    logger.error("Failed to fetch account details", "AccountsAPI", fetchErr, {
      userId,
      accountId,
      requestId,
    });
    return {
      errorResponse: apiError(
        safeServerErrorMessage(fetchErr, "Failed to inspect account."),
        "DATABASE_ERROR",
        500,
        undefined,
        req
      ),
    };
  }

  if (!account) {
    return {
      errorResponse: apiNotFound("Account card not found or already removed.", req),
    };
  }

  const protectedReason = getProtectedAccountReason(account);
  if (protectedReason) {
    return {
      errorResponse: apiError(protectedReason, "PROTECTED_ACCOUNT", 400, undefined, req),
    };
  }

  const [transfersCountRes, statementsCountRes] = await Promise.all([
    supabaseAdmin
      .from("transfers")
      .select("id", { count: "exact", head: true })
      .eq("user_id", userId)
      .or(`from_account_id.eq.${accountId},to_account_id.eq.${accountId}`),
    supabaseAdmin
      .from("bank_statements")
      .select("id", { count: "exact", head: true })
      .eq("user_id", userId)
      .eq("account_id", accountId),
  ]);

  if (transfersCountRes.error) {
    logger.error("Failed to check linked transfers", "AccountByIdAPI", { error: transfersCountRes.error.message });
    return {
      errorResponse: apiError(
        "Failed to check linked transfers.",
        "DATABASE_ERROR",
        500,
        undefined,
        req
      ),
    };
  }
  if (statementsCountRes.error) {
    logger.error("Failed to check linked statements", "AccountByIdAPI", { error: statementsCountRes.error.message });
    return {
      errorResponse: apiError(
        "Failed to check linked statements.",
        "DATABASE_ERROR",
        500,
        undefined,
        req
      ),
    };
  }

  return {
    data: {
      account: {
        id: account.id,
        name: account.name,
        type: account.type,
        balance: Number(account.balance) || 0,
        last_four: account.last_four ?? null,
      },
      linkedTransfersCount: transfersCountRes.count ?? 0,
      linkedStatementsCount: statementsCountRes.count ?? 0,
    },
  };
}

export const GET = createApiRoute<unknown, { id: string }>({
  auth: "required",
  rateLimit: { limit: 120, windowSeconds: 60 },
  handler: async ({ req, userId, params, requestId }) => {
    const inspected = await inspectAccountAndLinks(userId!, params?.id, req, requestId);
    if (inspected.errorResponse) return inspected.errorResponse;

    const { account, linkedTransfersCount, linkedStatementsCount } = inspected.data!;
    return apiSuccess(
      {
        accountId: account.id,
        accountName: account.name,
        linkedTransfersCount,
        linkedStatementsCount,
      },
      undefined,
      200,
      req
    );
  },
});

export const DELETE = createApiRoute<unknown, { id: string }>({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60, failClosed: true },
  handler: async ({ req, userId, params, query, requestId }) => {
    const inspected = await inspectAccountAndLinks(userId!, params?.id, req, requestId);
    if (inspected.errorResponse) return inspected.errorResponse;

    const { account, linkedTransfersCount, linkedStatementsCount } = inspected.data!;
    const accountId = account.id;
    const force = query.get("force") === "true";

    if ((linkedTransfersCount > 0 || linkedStatementsCount > 0) && !force) {
      const parts: string[] = [];
      if (linkedTransfersCount > 0) {
        parts.push(
          `${linkedTransfersCount} internal transfer ${linkedTransfersCount === 1 ? "record" : "records"}`
        );
      }
      if (linkedStatementsCount > 0) {
        parts.push(
          `${linkedStatementsCount} imported bank ${linkedStatementsCount === 1 ? "statement" : "statements"}`
        );
      }

      return apiError(
        `Cannot remove "${account.name}" without confirmation because it is linked to ${parts.join(" and ")}.`,
        "LINKED_RECORDS_EXIST",
        409,
        {
          accountId,
          accountName: account.name,
          linkedTransfersCount,
          linkedStatementsCount,
        },
        req
      );
    }

    // 4. Attempt single-transaction atomic deletion via PostgreSQL RPC
    let clearedTransfers = linkedTransfersCount;
    let clearedStatements = linkedStatementsCount;
    let deletedViaRpc = false;

    try {
      const rpcRes = await supabaseAdmin.rpc("fn_delete_account_atomic", {
        p_user_id: userId!,
        p_account_id: accountId,
        p_clear_transfers: force,
      });

      const rpcData = rpcRes?.data;
      const rpcError = rpcRes?.error;

      if (!rpcError && rpcData?.success) {
        deletedViaRpc = true;
        clearedTransfers = Number(rpcData.cleared_transfers ?? linkedTransfersCount);
        clearedStatements = Number(rpcData.cleared_statements ?? linkedStatementsCount);
      } else if (rpcError && !isMissingRpcError(rpcError)) {
        logger.error("Atomic account deletion RPC failed", "AccountsAPI", rpcError, {
          userId,
          accountId,
          requestId,
        });
        const status = rpcError.code === "23503" ? 409 : rpcError.code === "22023" ? 400 : 500;
        return apiError(
          isProductionOrPreviewEnv() ? "Failed to remove account card." : rpcError.message || "Failed to remove account card.",
          "DATABASE_ERROR",
          status,
          undefined,
          req
        );
      }
    } catch (rpcInvokeErr) {
      logger.info("fn_delete_account_atomic RPC unavailable, using fallback deletion", "AccountsAPI", {
        userId,
        accountId,
        requestId,
        error: rpcInvokeErr instanceof Error ? rpcInvokeErr.message : String(rpcInvokeErr),
      });
    }

    // 5. Fallback deletion path when atomic RPC migration is not yet applied (non-prod only)
    if (!deletedViaRpc) {
      const isProd = isProductionOrPreviewEnv();
      if (isProd) {
        return apiError(
          "Atomic account deletion service is currently unavailable. Please retry.",
          "SERVICE_UNAVAILABLE",
          503,
          undefined,
          req
        );
      }
      if (linkedTransfersCount > 0) {
        const { error: trDelErr } = await supabaseAdmin
          .from("transfers")
          .delete()
          .eq("user_id", userId!)
          .or(`from_account_id.eq.${accountId},to_account_id.eq.${accountId}`);

        if (trDelErr) {
          logger.error("Failed to clear linked transfers before account delete", "AccountsAPI", trDelErr, {
            userId,
            accountId,
            requestId,
          });
          return apiError(
            isProductionOrPreviewEnv() ? "Failed to clear linked transfer records." : trDelErr.message || "Failed to clear linked transfer records.",
            "DATABASE_ERROR",
            500,
            undefined,
            req
          );
        }
      }

      const { data: deletedAcc, error: accDelErr } = await supabaseAdmin
        .from("accounts")
        .delete()
        .eq("id", accountId)
        .eq("user_id", userId!)
        .select("id")
        .maybeSingle();

      if (accDelErr) {
        logger.error("Failed to delete account row", "AccountsAPI", accDelErr, {
          userId,
          accountId,
          requestId,
        });
        const status = accDelErr.code === "23503" ? 409 : 500;
        return apiError(
          isProductionOrPreviewEnv() ? "Could not remove the card." : accDelErr.message || "Could not remove the card.",
          "DATABASE_ERROR",
          status,
          undefined,
          req
        );
      }

      if (!deletedAcc) {
        return apiNotFound("Account card not found or already removed.", req);
      }

      // Non-blocking audit log
      try {
        await supabaseAdmin.from("financial_audit_logs").insert({
          user_id: userId!,
          entity_type: "account",
          entity_id: accountId,
          action: "DELETE",
          delta_amount: Number(account.balance) || 0,
          old_state: {
            name: account.name,
            type: account.type,
            balance: account.balance,
            cleared_transfers: clearedTransfers,
            cascaded_statements: clearedStatements,
          },
          performed_by: userId!,
        });
      } catch (auditErr) {
        logger.warn("Non-blocking audit log insert failed during account deletion", "AccountsAPI", {
          userId,
          accountId,
          error: auditErr instanceof Error ? auditErr.message : String(auditErr),
        });
      }
    }

    // 6. Purge affected server-side Redis caches & fallback credit card metadata
    await deleteAccountCreditMetaFallback(userId!, accountId);
    await invalidateUserCaches(userId, [
      "ACCOUNTS",
      "TRANSFERS",
      "PORTFOLIO",
      "LEDGER",
      "EXPENSES",
      "INCOME",
      "ANALYTICS",
    ]);

    return apiSuccess(
      {
        deletedAccountId: accountId,
        accountName: account.name,
        clearedTransfers,
        clearedStatements,
      },
      undefined,
      200,
      req
    );
  },
});

export const PATCH = createApiRoute<z.infer<typeof AccountPatchSchema>, { id: string }>({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60, failClosed: true },
  schema: AccountPatchSchema,
  handler: async ({ req, userId, params, body, requestId }) => {
    const idCheck = AccountIdParamSchema.safeParse(params?.id);
    if (!idCheck.success) {
      return apiError("Invalid account ID.", "VALIDATION_ERROR", 422, idCheck.error.format(), req);
    }
    const accountId = idCheck.data;

    const { data: existing, error: fetchErr } = await supabaseAdmin
      .from("accounts")
      .select("id, name, type, classification, balance, last_four")
      .eq("id", accountId)
      .eq("user_id", userId!)
      .maybeSingle();

    if (fetchErr) {
      logger.error("Failed to fetch account for update", "AccountsAPI", fetchErr, {
        userId,
        accountId,
        requestId,
      });
      return apiError("Failed to inspect account.", "DATABASE_ERROR", 500, undefined, req);
    }
    if (!existing) {
      return apiNotFound("Account not found.", req);
    }

    const baseUpdates: Record<string, unknown> = {
      updated_at: new Date().toISOString(),
    };
    if (body.name !== undefined) baseUpdates.name = body.name;
    if (body.type !== undefined) baseUpdates.type = body.type;
    if (body.classification !== undefined) baseUpdates.classification = body.classification;
    if (body.balance_adjustment !== undefined) {
      const currentBal = Number(existing.balance) || 0;
      const effectiveClassification = body.classification ?? existing.classification;
      const isLiability = effectiveClassification === "liability";
      const adjAmt = body.balance_adjustment.amount;
      if (body.balance_adjustment.operation === "credit") {
        baseUpdates.balance = isLiability
          ? Math.max(0, roundMoney(currentBal - adjAmt))
          : roundMoney(currentBal + adjAmt);
      } else if (body.balance_adjustment.operation === "debit") {
        baseUpdates.balance = isLiability
          ? roundMoney(currentBal + adjAmt)
          : Math.max(0, roundMoney(currentBal - adjAmt));
      } else {
        baseUpdates.balance = roundMoney(adjAmt);
      }
    } else if (body.balance !== undefined) {
      baseUpdates.balance = body.balance;
    }
    if (body.last_four !== undefined) baseUpdates.last_four = body.last_four;

    const ccPatch = {
      ...(body.credit_limit !== undefined ? { credit_limit: body.credit_limit } : {}),
      ...(body.billing_cycle_day !== undefined ? { billing_cycle_day: body.billing_cycle_day } : {}),
      ...(body.payment_due_day !== undefined ? { payment_due_day: body.payment_due_day } : {}),
      ...(body.reward_points !== undefined ? { reward_points: body.reward_points } : {}),
      ...(body.apr_pct !== undefined ? { apr_pct: body.apr_pct } : {}),
      ...(body.min_due_pct !== undefined ? { min_due_pct: body.min_due_pct } : {}),
      ...(body.min_due_floor !== undefined ? { min_due_floor: body.min_due_floor } : {}),
      ...(body.annual_fee !== undefined ? { annual_fee: body.annual_fee } : {}),
      ...(body.late_fee !== undefined ? { late_fee: body.late_fee } : {}),
      ...(body.fee_waiver_spend !== undefined ? { fee_waiver_spend: body.fee_waiver_spend } : {}),
      ...(body.reward_point_value_inr !== undefined ? { reward_point_value_inr: body.reward_point_value_inr } : {}),
      ...(body.utilization_alert_pct !== undefined ? { utilization_alert_pct: body.utilization_alert_pct } : {}),
      ...(body.nominee_name !== undefined ? { nominee_name: body.nominee_name } : {}),
      ...(body.nominee_relation !== undefined ? { nominee_relation: body.nominee_relation } : {}),
    };
    const hasCcPatch = Object.keys(ccPatch).length > 0;

    let updated: Record<string, unknown> | null = null;
    let updateErr: { code?: string; message?: string } | null = null;

    const fullUpdates = { ...baseUpdates, ...ccPatch };
    const fullAttempt = await supabaseAdmin
      .from("accounts")
      .update(fullUpdates)
      .eq("id", accountId)
      .eq("user_id", userId!)
      .select("*")
      .single();

    if (fullAttempt.error && isMissingColumnError(fullAttempt.error)) {
      const baseAttempt = await supabaseAdmin
        .from("accounts")
        .update(baseUpdates)
        .eq("id", accountId)
        .eq("user_id", userId!)
        .select("id, name, type, classification, balance, last_four, updated_at")
        .single();
      updated = (baseAttempt.data as Record<string, unknown>) || null;
      updateErr = baseAttempt.error;
    } else {
      updated = (fullAttempt.data as Record<string, unknown>) || null;
      updateErr = fullAttempt.error;
    }

    if (updateErr || !updated) {
      logger.error("Failed to update account", "AccountsAPI", updateErr, {
        userId,
        accountId,
        requestId,
      });
      return apiError("Failed to update account.", "DATABASE_ERROR", 500, undefined, req);
    }

    const postUpdateTasks: Promise<unknown>[] = [
      invalidateUserCaches(userId, [
        "ACCOUNTS",
        "TRANSFERS",
        "PORTFOLIO",
        "LEDGER",
        "ANALYTICS",
      ]),
    ];

    if (hasCcPatch) {
      await setAccountCreditMetaFallback(userId!, accountId, ccPatch);
    }
    const needsCreditMetaFallback =
      hasCcPatch || !Object.prototype.hasOwnProperty.call(updated, "credit_limit");
    const metaMap = needsCreditMetaFallback ? await getUserAccountCreditMetaMap(userId!) : {};
    const mergedAccount = mergeAccountRowWithCreditMeta(updated, metaMap[accountId]);

    const oldBal = Number(existing.balance) || 0;
    const newBal =
      baseUpdates.balance !== undefined ? Number(baseUpdates.balance) : oldBal;
    postUpdateTasks.push(
      Promise.resolve(
        supabaseAdmin.from("financial_audit_logs").insert({
          user_id: userId!,
          entity_type: "account",
          entity_id: accountId,
          action: "UPDATE",
          delta_amount: subMoney(newBal, oldBal),
          old_state: existing,
          new_state: mergedAccount,
          performed_by: userId!,
        })
      ).catch(() => {
        // Non-blocking audit log
      })
    );

    await Promise.allSettled(postUpdateTasks);

    return apiSuccess({ account: mergedAccount }, undefined, 200, req);
  },
});
