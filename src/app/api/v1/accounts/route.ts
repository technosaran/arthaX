import { z } from "zod";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { apiError, apiSuccess } from "@/utils/apiResponse";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { coalesceInFlight } from "@/utils/coalesce";
import { getTenantVersionedCache, setTenantVersionedCache } from "@/utils/tenantCache";
import { logger } from "@/utils/logger";
import { backfillUnallocatedGmailAlerts } from "@/utils/gmail/unallocatedBackfill";
import type { CachedGmailAccount } from "@/utils/gmail/types";
import {
  getUserAccountCreditMetaMap,
  isMissingColumnError,
  mergeAccountRowWithCreditMeta,
  setAccountCreditMetaFallback,
} from "@/lib/backend/accountCreditMeta";

const CreateAccountSchema = z.object({
  name: z.string().trim().min(1, "Account name is required").max(120),
  type: z.string().trim().min(1, "Account type is required").max(60),
  classification: z.enum(["asset", "liability"]).default("asset"),
  balance: z.number().finite().min(0, "Initial balance must be non-negative"),
  last_four: z
    .string()
    .trim()
    .regex(/^(?:\d{1,4}|CASH)$/, "last_four must be 1 to 4 digits or CASH")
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
});

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 120, windowSeconds: 60 },
  handler: async ({ userId, query, req }) => {
    const bypassCache = query.get("refresh") === "true";
    const cacheLookup = await getTenantVersionedCache<Array<Record<string, unknown>>>(
      userId!,
      "accounts",
      "list",
      {
        bypassCache,
        validate: (val): val is Array<Record<string, unknown>> => Array.isArray(val),
      }
    );

    if (!bypassCache && cacheLookup.hit && cacheLookup.data) {
      return apiSuccess(cacheLookup.data, { cached: true }, 200, req);
    }

    const result = await coalesceInFlight(
      bypassCache ? `${cacheLookup.coalesceKey}:refresh` : cacheLookup.coalesceKey,
      async () => {
        const accRes = await supabaseAdmin
          .from("accounts")
          .select("*")
          .eq("user_id", userId!)
          .order("created_at", { ascending: true });

        if (accRes.error) {
          logger.error("Failed to load accounts", "AccountsAPI", accRes.error, { userId });
          return { error: true as const };
        }

        const rows = (accRes.data || []) as Array<Record<string, unknown>>;
        // Skip Redis fallback GET when accounts table already returns the DB credit_limit column
        const needsCreditMetaFallback = rows.some(
          (row) => !Object.prototype.hasOwnProperty.call(row, "credit_limit")
        );
        const metaMap = needsCreditMetaFallback ? await getUserAccountCreditMetaMap(userId!) : {};

        const merged = rows.map((row) =>
          mergeAccountRowWithCreditMeta(row, metaMap[String(row.id)])
        );
        return { error: false as const, merged };
      }
    );

    if (result.error) {
      return apiError("Failed to load accounts.", "DATABASE_ERROR", 500, undefined, req);
    }

    setTenantVersionedCache(
      userId!,
      "accounts",
      "list",
      cacheLookup.version,
      cacheLookup.cacheKey,
      result.merged,
      { ttlSeconds: 120 }
    );
    return apiSuccess(result.merged, undefined, 200, req);
  },
});

export const POST = createApiRoute({
  auth: "required",
  rateLimit: { limit: 40, windowSeconds: 60, failClosed: true },
  idempotent: true,
  schema: CreateAccountSchema,
  handler: async ({ userId, body, req }) => {
    const baseInsert = {
      user_id: userId!,
      name: body.name,
      type: body.type,
      classification: body.classification,
      balance: body.balance,
      last_four: body.last_four || null,
    };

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

    let inserted: Record<string, unknown> | null = null;
    let insertErr: { code?: string; message?: string } | null = null;

    const fullAttempt = await supabaseAdmin
      .from("accounts")
      .insert([{ ...baseInsert, ...ccPatch }])
      .select("*")
      .single();

    if (fullAttempt.error && isMissingColumnError(fullAttempt.error)) {
      const baseAttempt = await supabaseAdmin
        .from("accounts")
        .insert([baseInsert])
        .select("id, user_id, name, type, classification, balance, last_four, created_at")
        .single();
      inserted = (baseAttempt.data as Record<string, unknown>) || null;
      insertErr = baseAttempt.error;
    } else {
      inserted = (fullAttempt.data as Record<string, unknown>) || null;
      insertErr = fullAttempt.error;
    }

    if (insertErr || !inserted) {
      logger.error("Failed to create account", "AccountsAPI", insertErr, { userId });
      return apiError("Failed to create account.", "DATABASE_ERROR", 500, undefined, req);
    }

    const accountId = String(inserted.id || "");
    if (hasCcPatch && accountId) {
      await setAccountCreditMetaFallback(userId!, accountId, ccPatch);
    }

    const merged = mergeAccountRowWithCreditMeta(inserted, hasCcPatch ? ccPatch : undefined);

    let backfilledCount = 0;
    try {
      const { data: userAccounts } = await supabaseAdmin
        .from("accounts")
        .select("id, name, type, last_four, classification")
        .eq("user_id", userId!);
      if (Array.isArray(userAccounts) && userAccounts.length > 0) {
        const bf = await backfillUnallocatedGmailAlerts({
          userId: userId!,
          accounts: userAccounts as CachedGmailAccount[],
        });
        backfilledCount = bf.linkedExpenses + bf.linkedIncome;
      }
    } catch {
      // Non-fatal alert backfill
    }

    await invalidateUserCaches(userId, [
      "ACCOUNTS",
      "TRANSFERS",
      "PORTFOLIO",
      "LEDGER",
      "ANALYTICS",
      ...(backfilledCount > 0 ? (["EXPENSES", "INCOME"] as const) : []),
    ]);

    return apiSuccess({ account: merged }, undefined, 201, req);
  },
});
