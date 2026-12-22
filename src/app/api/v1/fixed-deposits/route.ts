import { z } from "zod";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiError, apiNotFound, apiSuccess } from "@/utils/apiResponse";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { isValidUuid } from "@/lib/backend/queryParams";
import { roundMoney, sumMoney } from "@/utils/money";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import {
  calculateFdMaturityTS,
  calculateFdPrematureWithdrawalTS,
  compoundingPeriodsPerYear,
} from "@/lib/engine/fixedIncomeEngine";
import { isMissingRelationError } from "@/utils/supabaseErrors";
import { coalesceInFlight } from "@/utils/coalesce";
import { getTenantVersionedCache, setTenantVersionedCache } from "@/utils/tenantCache";

const CreateFdSchema = z.object({
  bank_name: z.string().trim().min(1).max(160),
  deposit_name: z.string().trim().max(160).default(""),
  principal_amount: z.number().finite().positive(),
  interest_rate_pct: z.number().finite().min(0).max(50),
  compounding_frequency: z.enum(["MONTHLY", "QUARTERLY", "HALF_YEARLY", "ANNUAL"]).default("QUARTERLY"),
  payout_method: z.enum(["CUMULATIVE", "MONTHLY_PAYOUT", "QUARTERLY_PAYOUT", "ANNUAL_PAYOUT"]).default("CUMULATIVE"),
  start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  maturity_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  maturity_amount: z.number().finite().nonnegative().nullable().optional(),
  premature_penalty_pct: z.number().finite().min(0).max(10).default(1),
  tds_deducted: z.number().finite().nonnegative().default(0),
  auto_renew: z.boolean().default(false),
  status: z.enum(["ACTIVE", "MATURED", "PREMATURELY_CLOSED"]).default("ACTIVE"),
  linked_account_id: z.string().uuid().nullable().optional(),
  nominee_name: z.string().trim().max(120).nullable().optional(),
  nominee_relation: z.string().trim().max(60).nullable().optional(),
  notes: z.string().max(500).nullable().optional(),
});

const UpdateFdSchema = CreateFdSchema.partial().extend({
  id: z.string().uuid(),
});

function enrichFdRow(fd: Record<string, unknown>) {
  const principal = Number(fd.principal_amount ?? 0) || 0;
  const rate = Number(fd.interest_rate_pct ?? 0) || 0;
  const penalty = Number(fd.premature_penalty_pct ?? 1) || 0;
  const startMs = Date.parse(String(fd.start_date || ""));
  const matMs = Date.parse(String(fd.maturity_date || ""));
  const nowMs = Date.now();

  const totalDays =
    Number.isFinite(startMs) && Number.isFinite(matMs) && matMs > startMs
      ? Math.max(1, Math.round((matMs - startMs) / 86_400_000))
      : 365;
  const elapsedDays =
    Number.isFinite(startMs)
      ? Math.max(0, Math.min(totalDays, Math.round((nowMs - startMs) / 86_400_000)))
      : 0;
  const daysToMaturity = Number.isFinite(matMs) ? Math.round((matMs - nowMs) / 86_400_000) : null;
  const periods = compoundingPeriodsPerYear(String(fd.compounding_frequency || "QUARTERLY"));
  const payoutMethod = String(fd.payout_method || "CUMULATIVE").toUpperCase();

  const matProj = calculateFdMaturityTS(principal, rate, totalDays, periods, null, 0, payoutMethod);
  const premature = calculateFdPrematureWithdrawalTS({
    principal,
    contractedRatePct: rate,
    penaltyPct: penalty,
    elapsedDays,
    totalTenureDays: totalDays,
    compoundingFrequency: periods,
    payoutMethod,
  });

  const storedMatAmt = Number(fd.maturity_amount ?? 0) || 0;
  const effectiveMaturityAmt = storedMatAmt > 0 ? storedMatAmt : matProj.maturity_value;
  const projectedInterest =
    payoutMethod === "CUMULATIVE"
      ? roundMoney(Math.max(0, effectiveMaturityAmt - principal))
      : matProj.interest_earned;

  return {
    ...fd,
    computed_maturity_amount: effectiveMaturityAmt,
    projected_interest_earned: projectedInterest,
    periodic_payout_amount: matProj.periodic_payout_amount ?? 0,
    compounding_applied: payoutMethod === "CUMULATIVE",
    current_accrued_value:
      payoutMethod === "CUMULATIVE" && elapsedDays > 0
        ? calculateFdMaturityTS(principal, rate, elapsedDays, periods, null, 0, "CUMULATIVE").maturity_value
        : roundMoney(principal),
    days_to_maturity: daysToMaturity,
    premature_withdrawal_estimate: premature,
  };
}

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60, keyPrefix: "fd_get" },
  handler: async ({ userId, query, req }) => {
    const bypassCache = query.get("refresh") === "true";
    const cacheLookup = await getTenantVersionedCache<Record<string, unknown>>(
      userId!,
      "fixed_deposits",
      "list",
      { bypassCache }
    );
    if (!bypassCache && cacheLookup.hit && cacheLookup.data) {
      return apiSuccess(cacheLookup.data, { cached: true }, 200, req);
    }

    const resData = await coalesceInFlight(
      bypassCache ? `${cacheLookup.coalesceKey}:refresh` : cacheLookup.coalesceKey,
      async (): Promise<
        | { ok: true; payload: Record<string, unknown> }
        | { ok: false; errorStatus: 500 | 503; code: "SCHEMA_MIGRATION_PENDING" | "DATABASE_ERROR"; message: string }
      > => {
        const { data, error } = await supabaseAdmin
          .from("fixed_deposits")
          .select("*")
          .eq("user_id", userId!)
          .order("maturity_date", { ascending: true });

        if (error) {
          if (isMissingRelationError(error)) {
            return {
              ok: false,
              errorStatus: 503,
              code: "SCHEMA_MIGRATION_PENDING",
              message: "Fixed deposits schema migration has not been installed on this database yet.",
            };
          }
          return {
            ok: false,
            errorStatus: 500,
            code: "DATABASE_ERROR",
            message: "Failed to fetch fixed deposits.",
          };
        }

        const enriched = (data || []).map((row) => enrichFdRow(row as Record<string, unknown>));
        const active = enriched.filter(
          (f) => String((f as Record<string, unknown>).status || "ACTIVE") === "ACTIVE"
        );

        return {
          ok: true,
          payload: {
            fixedDeposits: enriched,
            summary: {
              totalPrincipal: sumMoney(active.map((f) => roundMoney(Number((f as Record<string, unknown>).principal_amount) || 0))),
              unlinkedPrincipal: sumMoney(
                active
                  .filter((f) => !(f as Record<string, unknown>).linked_account_id)
                  .map((f) => roundMoney(Number((f as Record<string, unknown>).principal_amount) || 0))
              ),
              totalAccruedValue: sumMoney(active.map((f) => roundMoney(f.current_accrued_value || 0))),
              totalMaturityValue: sumMoney(active.map((f) => roundMoney(f.computed_maturity_amount || 0))),
              activeCount: active.length,
              maturingWithin60d: active.filter(
                (f) => f.days_to_maturity !== null && f.days_to_maturity >= 0 && f.days_to_maturity <= 60
              ).length,
            },
          },
        };
      }
    );

    if (!resData.ok) {
      return apiError(resData.message, resData.code, resData.errorStatus, undefined, req);
    }

    setTenantVersionedCache(
      userId!,
      "fixed_deposits",
      "list",
      cacheLookup.version,
      cacheLookup.cacheKey,
      resData.payload,
      { ttlSeconds: 120 }
    );
    return apiSuccess(resData.payload, undefined, 200, req);
  },
});

export const POST = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true, keyPrefix: "fd_post" },
  idempotent: true,
  schema: CreateFdSchema,
  handler: async ({ userId, body, req }) => {
    if (body.maturity_date < body.start_date) {
      return apiError("Maturity date cannot precede start date.", "VALIDATION_ERROR", 400, undefined, req);
    }
    if (body.linked_account_id) {
      const { data: acc } = await supabaseAdmin
        .from("accounts")
        .select("id")
        .eq("id", body.linked_account_id)
        .eq("user_id", userId!)
        .maybeSingle();
      if (!acc) {
        return apiError("Linked account not found.", "NOT_FOUND", 404, undefined, req);
      }
    }

    const totalDays = Math.max(
      1,
      Math.round((Date.parse(body.maturity_date) - Date.parse(body.start_date)) / 86_400_000)
    );
    const computedMaturity =
      body.maturity_amount ??
      calculateFdMaturityTS(
        body.principal_amount,
        body.interest_rate_pct,
        totalDays,
        compoundingPeriodsPerYear(body.compounding_frequency),
        null,
        0,
        body.payout_method
      ).maturity_value;

    const { data, error } = await supabaseAdmin
      .from("fixed_deposits")
      .insert({
        ...body,
        maturity_amount: computedMaturity,
        user_id: userId!,
      })
      .select("*")
      .single();

    if (error) {
      return apiError("Failed to create fixed deposit.", "DATABASE_ERROR", 500, undefined, req);
    }

    await invalidateUserCaches(userId!, ["FIXED_DEPOSITS", "ANALYTICS", "PORTFOLIO"]);
    return apiSuccess({ item: enrichFdRow(data as Record<string, unknown>) }, undefined, 201, req);
  },
});

export const PATCH = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true, keyPrefix: "fd_patch" },
  schema: UpdateFdSchema,
  handler: async ({ userId, body, req }) => {
    const { id, ...updates } = body;
    if (updates.linked_account_id) {
      const { data: acc } = await supabaseAdmin
        .from("accounts")
        .select("id")
        .eq("id", updates.linked_account_id)
        .eq("user_id", userId!)
        .maybeSingle();
      if (!acc) {
        return apiError("Linked account not found.", "NOT_FOUND", 404, undefined, req);
      }
    }

    const { data: existing, error: fetchError } = await supabaseAdmin
      .from("fixed_deposits")
      .select("*")
      .eq("id", id)
      .eq("user_id", userId!)
      .maybeSingle();

    if (fetchError) {
      return apiError("Failed to fetch fixed deposit.", "DATABASE_ERROR", 500, undefined, req);
    }
    if (!existing) {
      return apiNotFound("Fixed deposit not found.", req);
    }

    const nextStartDate = String(updates.start_date ?? existing.start_date ?? "");
    const nextMaturityDate = String(updates.maturity_date ?? existing.maturity_date ?? "");
    if (nextMaturityDate && nextStartDate && nextMaturityDate < nextStartDate) {
      return apiError("Maturity date cannot precede start date.", "VALIDATION_ERROR", 400, undefined, req);
    }

    const termFieldChanged =
      updates.principal_amount !== undefined ||
      updates.interest_rate_pct !== undefined ||
      updates.compounding_frequency !== undefined ||
      updates.payout_method !== undefined ||
      updates.start_date !== undefined ||
      updates.maturity_date !== undefined;

    let resolvedMaturityAmount = updates.maturity_amount;
    if (termFieldChanged && updates.maturity_amount === undefined && nextStartDate && nextMaturityDate) {
      const totalDays = Math.max(
        1,
        Math.round((Date.parse(nextMaturityDate) - Date.parse(nextStartDate)) / 86_400_000)
      );
      resolvedMaturityAmount = calculateFdMaturityTS(
        Number(updates.principal_amount ?? existing.principal_amount ?? 0),
        Number(updates.interest_rate_pct ?? existing.interest_rate_pct ?? 0),
        totalDays,
        compoundingPeriodsPerYear(
          String(updates.compounding_frequency ?? existing.compounding_frequency ?? "QUARTERLY")
        ),
        null,
        0,
        String(updates.payout_method ?? existing.payout_method ?? "CUMULATIVE")
      ).maturity_value;
    }

    const { data, error } = await supabaseAdmin
      .from("fixed_deposits")
      .update({
        ...updates,
        ...(resolvedMaturityAmount !== undefined ? { maturity_amount: resolvedMaturityAmount } : {}),
        updated_at: new Date().toISOString(),
      })
      .eq("id", id)
      .eq("user_id", userId!)
      .select("*")
      .maybeSingle();

    if (error) {
      return apiError("Failed to update fixed deposit.", "DATABASE_ERROR", 500, undefined, req);
    }
    if (!data) {
      return apiNotFound("Fixed deposit not found.", req);
    }

    await invalidateUserCaches(userId!, ["FIXED_DEPOSITS", "ANALYTICS", "PORTFOLIO"]);
    return apiSuccess({ item: enrichFdRow(data as Record<string, unknown>) }, undefined, 200, req);
  },
});

export const DELETE = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true, keyPrefix: "fd_delete" },
  handler: async ({ userId, req }) => {
    const { searchParams } = new URL(req.url);
    const id = searchParams.get("id");
    if (!id || !isValidUuid(id)) {
      return apiError("Valid UUID id is required.", "VALIDATION_ERROR", 400, undefined, req);
    }

    const { error } = await supabaseAdmin.from("fixed_deposits").delete().eq("id", id).eq("user_id", userId!);
    if (error) {
      return apiError("Failed to delete fixed deposit.", "DATABASE_ERROR", 500, undefined, req);
    }

    await invalidateUserCaches(userId!, ["FIXED_DEPOSITS", "ANALYTICS", "PORTFOLIO"]);
    return apiSuccess({ deleted: true, id }, undefined, 200, req);
  },
});
